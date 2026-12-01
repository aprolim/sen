// src/utils/pdfPreview.js
//
// Genera una imagen de previsualización a partir de la primera página de un PDF.
//
// Usa ghostscript (comando `gs`), instalado en el sistema:
//   sudo apt install ghostscript
//
// Por qué ghostscript:
//   - Es una sola dependencia ligera
//   - Muy rápido incluso con PDFs grandes
//   - Disponible en todos los Ubuntu/Debian
//
// Flujo:
//   1. Recibe la ruta absoluta del PDF
//   2. Ejecuta `gs` para renderizar la primera página a PNG
//   3. Redimensiona con sharp si la imagen es muy grande
//   4. Devuelve la ruta relativa de la imagen generada
//
// Si ghostscript no está disponible, devuelve null sin romper la subida:
// el PDF se guarda igual, solo queda sin previsualización.

const { execFile } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');

const ejecutar = promisify(execFile);

// ============================================
// CONFIGURACIÓN
// ============================================
const GS_TIMEOUT_MS = Number(process.env.PDF_PREVIEW_TIMEOUT_MS) || 30000;
const ANCHO_MAXIMO = 1200;
const CALIDAD = 85;

// Caché: ¿ghostscript está instalado?
let gsDisponible = null;

/**
 * Comprueba si ghostscript está disponible.
 * El resultado se cachea para no ejecutar `which` en cada subida.
 */
const verificarGhostscript = async () => {
  if (gsDisponible !== null) return gsDisponible;

  try {
    await ejecutar('which', ['gs'], { timeout: 3000 });
    gsDisponible = true;
  } catch {
    try {
      await ejecutar('gs', ['--version'], { timeout: 3000 });
      gsDisponible = true;
    } catch {
      gsDisponible = false;
      console.warn(
        '⚠️  [pdfPreview] ghostscript no está instalado. ' +
        'Las previsualizaciones de PDF no se generarán.\n' +
        '   Instalar con: sudo apt install ghostscript'
      );
    }
  }

  return gsDisponible;
};

/**
 * Genera la imagen PNG de la primera página de un PDF.
 *
 * @param {string} rutaPdf       Ruta absoluta del PDF
 * @param {string} rutaSalida    Ruta absoluta donde dejar el PNG
 * @returns {Promise<{ok: boolean, motivo?: string, ancho?: number, alto?: number}>}
 */
const generarPreview = async (rutaPdf, rutaSalida) => {
  // ¿Existe ghostscript?
  const disponible = await verificarGhostscript();
  if (!disponible) {
    return { ok: false, motivo: 'ghostscript no instalado' };
  }

  // ¿Existe el PDF?
  try {
    await fs.access(rutaPdf);
  } catch {
    return { ok: false, motivo: 'el PDF no existe' };
  }

  // Asegurar carpeta de destino
  await fs.mkdir(path.dirname(rutaSalida), { recursive: true });

  try {
    // gs renderiza a 150 DPI con fondo blanco.
    // -dFirstPage=1 -dLastPage=1 → solo la primera página
    await ejecutar(
      'gs',
      [
        '-q',
        '-dNOPAUSE',
        '-dBATCH',
        '-dSAFER',
        '-sDEVICE=png16m',
        '-r150',
        '-dFirstPage=1',
        '-dLastPage=1',
        '-dTextAlphaBits=4',
        '-dGraphicsAlphaBits=4',
        '-sBackgroundColor=white',
        `-sOutputFile=${rutaSalida}`,
        rutaPdf
      ],
      { timeout: GS_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }
    );

    // Verificar que se creó el archivo
    const stats = await fs.stat(rutaSalida);
    if (stats.size === 0) {
      await fs.unlink(rutaSalida).catch(() => {});
      return { ok: false, motivo: 'ghostscript generó un archivo vacío' };
    }

    // Redimensionar con sharp si es necesario (para no servir PNGs de 5 MB)
    let ancho = null;
    let alto = null;

    try {
      const sharp = require('sharp');
      const meta = await sharp(rutaSalida).metadata();

      if (meta.width && meta.width > ANCHO_MAXIMO) {
        const buffer = await sharp(rutaSalida)
          .resize({ width: ANCHO_MAXIMO, withoutEnlargement: true })
          .png({ compressionLevel: 9, quality: CALIDAD })
          .toBuffer();

        await fs.writeFile(rutaSalida, buffer);

        const nuevoMeta = await sharp(rutaSalida).metadata();
        ancho = nuevoMeta.width;
        alto = nuevoMeta.height;
      } else {
        ancho = meta.width;
        alto = meta.height;
      }
    } catch (e) {
      // sharp es opcional: si falla, se deja la imagen como la generó gs
      console.warn('⚠️  [pdfPreview] sharp no pudo optimizar:', e.message);
      try {
        const sharp2 = require('sharp');
        const m = await sharp2(rutaSalida).metadata();
        ancho = m.width;
        alto = m.height;
      } catch { /* ignorar */ }
    }

    return { ok: true, ancho, alto };
  } catch (error) {
    // Limpiar archivo parcial
    await fs.unlink(rutaSalida).catch(() => {});

    // Mensajes de error típicos de ghostscript
    let motivo = error.message;

    if (/timeout/i.test(motivo)) {
      motivo = `el PDF tardó más de ${GS_TIMEOUT_MS / 1000}s en procesarse`;
    } else if (/may not be an actual PDF|not a PDF/i.test(motivo)) {
      motivo = 'el archivo no es un PDF válido';
    } else if (/protected|encrypted/i.test(motivo)) {
      motivo = 'el PDF está protegido con contraseña';
    }

    console.warn('⚠️  [pdfPreview] No se pudo generar la imagen:', motivo);
    return { ok: false, motivo };
  }
};

/**
 * Genera la previsualización y devuelve los datos listos para guardar.
 *
 * @param {string} rutaPdfAbsoluta  Ruta absoluta del PDF subido
 * @param {string} carpetaPublica   Carpeta pública destino (ej: public/sesiones/previews)
 * @param {string} nombreBase       Nombre sin extensión (ej: sesion-195)
 * @param {string} prefijoUrl       Prefijo de la URL pública (ej: /sesiones/previews)
 * @returns {Promise<{ok: boolean, data?: object, motivo?: string}>}
 */
const generarPreviewYGuardar = async (
  rutaPdfAbsoluta,
  carpetaPublica,
  nombreBase,
  prefijoUrl
) => {
  const nombreArchivo = `${nombreBase}.png`;
  const rutaSalida = path.join(carpetaPublica, nombreArchivo);

  const resultado = await generarPreview(rutaPdfAbsoluta, rutaSalida);

  if (!resultado.ok) {
    return { ok: false, motivo: resultado.motivo };
  }

  return {
    ok: true,
    data: {
      url: `${prefijoUrl}/${nombreArchivo}`,
      filename: nombreArchivo,
      ancho: resultado.ancho,
      alto: resultado.alto,
      generadaEn: new Date()
    }
  };
};

/**
 * Elimina una imagen de previsualización del disco.
 * Nunca lanza: si no existe, no pasa nada.
 */
const eliminarPreview = (rutaRelativa, carpetaPublicaBase) => {
  try {
    if (!rutaRelativa) return;

    // Normalizar la ruta relativa (quitar el prefijo de URL si lo tiene)
    const nombreArchivo = path.basename(rutaRelativa);
    const rutaCompleta = path.join(carpetaPublicaBase, nombreArchivo);

    // Protección: solo borrar dentro de la carpeta de previews
    const normalizada = path.resolve(rutaCompleta);
    const base = path.resolve(carpetaPublicaBase);

    if (!normalizada.startsWith(base)) {
      console.warn('⚠️  [pdfPreview] Ruta fuera de la carpeta permitida:', rutaRelativa);
      return;
    }

    if (fsSync.existsSync(normalizada)) {
      fsSync.unlinkSync(normalizada);
    }
  } catch (error) {
    console.warn('⚠️  [pdfPreview] No se pudo borrar la preview:', error.message);
  }
};

/** Estado para diagnósticos. */
const estado = async () => ({
  ghostscriptDisponible: await verificarGhostscript(),
  anchoMaximo: ANCHO_MAXIMO,
  calidad: CALIDAD,
  timeoutMs: GS_TIMEOUT_MS
});

module.exports = {
  generarPreview,
  generarPreviewYGuardar,
  eliminarPreview,
  verificarGhostscript,
  estado
};
