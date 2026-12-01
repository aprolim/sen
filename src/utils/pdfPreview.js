// src/utils/pdfPreview.js
//
// Genera una imagen de previsualización a partir de la primera página de un PDF.
//
// Usa ghostscript (comando `gs`), instalado en el sistema:
//   sudo apt install ghostscript
//
// ⚠️ IMPORTANTE — POR QUÉ SE PASA POR /tmp
//
// Ghostscript 10.x devuelve "Error: /undefinedfilename ... Permission denied"
// cuando intenta leer archivos de /var/www, aunque el archivo sea perfectamente
// legible y aunque se use -dNOSAFER. Es una restricción interna de su sandbox
// que cambió a partir de la 9.50.
//
// Verificado en producción:
//   gs ... /var/www/sen/public/sesiones/pdfs/x.pdf   → Permission denied
//   gs ... /tmp/x.pdf                                → funciona
//
// Por eso el flujo es:
//   1. Copiar el PDF a /tmp
//   2. Convertir allí
//   3. Mover el PNG resultante a la carpeta definitiva
//   4. Borrar los temporales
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

  // ============================================
  // RESTRICCIONES DE GHOSTSCRIPT 10.x — VERIFICADAS EN PRODUCCIÓN
  //
  // Problema: gs devuelve "Error: /undefinedfilename ...
  // Last OS error: Permission denied" en dos casos:
  //
  //   1. Al leer archivos de /var/www (aunque sean legibles)
  //   2. Al leer archivos en /tmp cuyo DUEÑO no es el usuario que
  //      ejecuta gs. Confirmado: mismo PDF, chown root:root → funciona,
  //      dueño "desarrollo" → falla.
  //
  // Solución: copiar el PDF a /tmp y cambiar el dueño al usuario
  // efectivo del proceso antes de llamar a gs. El chown requiere
  // privilegios (root), por eso se intenta y se ignora si falla.
  //
  // Si el chown no está permitido, se intenta igualmente: en setups
  // donde PM2 y gs corren con el mismo usuario, no es necesario.
  // ============================================
  const os = require('os');
  const TMP_DIR = os.tmpdir(); // /tmp en Linux

  // Usuario/grupo efectivo del proceso (normalmente root en producción)
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;

  const id = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
  const pdfTemporal = path.join(TMP_DIR, `preview-in-${id}.pdf`);
  const pngTemporal = path.join(TMP_DIR, `preview-out-${id}.png`);

  try {
    // 1. Copiar el PDF a /tmp
    await fs.copyFile(rutaPdf, pdfTemporal);

    // 2. Igualar el dueño con el usuario que ejecuta gs.
    //    Sin esto, gs 10.x rechaza el archivo cuando lo creó otro usuario.
    if (uid !== null) {
      try {
        await fs.chown(pdfTemporal, uid, gid);
      } catch (e) {
        // Sin privilegios no se puede; puede funcionar igual si gs corre
        // con el mismo usuario que Node.
        if (e.code !== 'EPERM' && e.code !== 'EACCES') {
          throw e;
        }
      }
    }

    // Carpeta temporal para el PNG, escribible por gs
    const dirPng = path.dirname(pngTemporal);
    if (uid !== null) {
      try {
        await fs.chmod(dirPng, 0o1777);
      } catch { /* ya suele ser 1777 */ }
    }

    // 3. Convertir
    await ejecutar(
      'gs',
      [
        '-q',
        '-dNOPAUSE',
        '-dBATCH',
        '-sDEVICE=png16m',
        '-r150',
        '-dFirstPage=1',
        '-dLastPage=1',
        '-dTextAlphaBits=4',
        '-dGraphicsAlphaBits=4',
        `-sOutputFile=${pngTemporal}`,
        pdfTemporal
      ],
      { timeout: GS_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }
    );

    // 4. Verificar que se generó
    const stats = await fs.stat(pngTemporal).catch(() => null);
    if (!stats || stats.size === 0) {
      return { ok: false, motivo: 'ghostscript generó un archivo vacío' };
    }

    // 5. Optimizar con sharp (opcional) y mover al destino final
    let ancho = null;
    let alto = null;

    try {
      const sharp = require('sharp');
      const meta = await sharp(pngTemporal).metadata();

      if (meta.width && meta.width > ANCHO_MAXIMO) {
        const buffer = await sharp(pngTemporal)
          .resize({ width: ANCHO_MAXIMO, withoutEnlargement: true })
          .png({ compressionLevel: 9, quality: CALIDAD })
          .toBuffer();

        await fs.writeFile(rutaSalida, buffer);
        ancho = ANCHO_MAXIMO;
        alto = meta.height
          ? Math.round((meta.height * ANCHO_MAXIMO) / meta.width)
          : null;
      } else {
        await fs.copyFile(pngTemporal, rutaSalida);
        ancho = meta.width || null;
        alto = meta.height || null;
      }
    } catch (e) {
      // sharp no disponible o falló: se mueve el PNG tal cual
      console.warn('⚠️  [pdfPreview] sharp no pudo optimizar:', e.message);
      await fs.copyFile(pngTemporal, rutaSalida);
    }

    return { ok: true, ancho, alto };
  } catch (error) {
    // Limpiar destino parcial
    await fs.unlink(rutaSalida).catch(() => {});

    let motivo = error.message;

    if (/timeout/i.test(motivo)) {
      motivo = `el PDF tardó más de ${GS_TIMEOUT_MS / 1000}s en procesarse`;
    } else if (/may not be an actual PDF|not a PDF/i.test(motivo)) {
      motivo = 'el archivo no es un PDF válido';
    } else if (/protected|encrypted|password/i.test(motivo)) {
      motivo = 'el PDF está protegido con contraseña';
    } else if (/undefinedfilename|Permission denied/i.test(motivo)) {
      motivo = 'ghostscript no pudo leer el archivo (comprueba permisos y /tmp)';
    }

    console.warn('⚠️  [pdfPreview] No se pudo generar la imagen:', motivo);
    return { ok: false, motivo };
  } finally {
    // Limpiar siempre los temporales, con o sin éxito
    await fs.unlink(pdfTemporal).catch(() => {});
    await fs.unlink(pngTemporal).catch(() => {});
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
