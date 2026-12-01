// src/scripts/migrarCalendario.js
//
// Migra las sesiones del calendario desde el archivo estático del frontend
// (`data/senadores.js`-style) a la colección `sesionesCalendario` en MongoDB.
//
// ORIGEN
//   El componente CalendarioActividades.vue tiene un array `sesionesMock`
//   hardcodeado. Este script lo lee del archivo de respaldo incluido en
//   src/scripts/data/calendario-historico.json.
//
// QUÉ HACE
//   - Crea una sesión por cada fecha del histórico.
//   - Asocia el número de sesión extraído del título ("Sesión Camaral 195ª").
//   - Si el PDF existe en public/sesiones/, lo copia a la estructura nueva
//     y genera su preview con ghostscript.
//
// QUÉ NO HACE
//   - No borra sesiones existentes en la base.
//   - Si una fecha ya existe, la omite (no la duplica).
//
// USO
//   node src/scripts/migrarCalendario.js            → simulación
//   node src/scripts/migrarCalendario.js --aplicar  → escribe en MongoDB

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const dotenv = require('dotenv');

dotenv.config();

const { getMongoUri } = require('../config/mongoUri');
const SesionCalendario = require('../models/SesionCalendario');
const { generarPreviewYGuardar } = require('../utils/pdfPreview');

const APLICAR = process.argv.includes('--aplicar');

// ============================================
// RUTAS
// ============================================
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const CARPETA_PDFS = path.join(PUBLIC_DIR, 'sesiones', 'pdfs');
const CARPETA_PREVIEWS = path.join(PUBLIC_DIR, 'sesiones', 'previews');

const URL_PDFS = '/sesiones/pdfs';
const URL_PREVIEWS = '/sesiones/previews';

const JSON_ORIGEN = path.join(__dirname, 'data', 'calendario-historico.json');

// ============================================
// HELPERS
// ============================================

/** Extrae el número de una frase: "Sesión Camaral 195ª" → 195 */
const extraerNumero = (titulo) => {
  const m = String(titulo || '').match(/(\d+)/);
  return m ? Number(m[1]) : null;
};

/** Normaliza "2026-10-14" a medianoche UTC. */
const normalizarFecha = (fecha) => {
  const d = new Date(fecha);
  if (isNaN(d.getTime())) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

/** Convierte el nombre a algo seguro para archivo. */
const slugArchivo = (nombre) =>
  String(nombre || 'archivo')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[ªº]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'archivo';

/**
 * Busca el PDF de origen en distintas carpetas posibles.
 * El frontend guarda los PDFs en public/sesiones/ y public/sesiones/YYYY/
 */
const buscarPdfOrigen = (pdfUrl) => {
  if (!pdfUrl) return null;

  // El pdfUrl viene como "/sesiones/Sesión Camaral 195ª.pdf"
  const nombre = path.basename(pdfUrl);
  const esImagen = /\.(png|jpe?g|webp)$/i.test(nombre);

  // Posibles ubicaciones
  const candidatas = [
    path.join(PUBLIC_DIR, pdfUrl.replace(/^\//, '')),      // public/sesiones/archivo.pdf
    path.join(PUBLIC_DIR, esImagen ? nombre : nombre),      // public/nombre
    path.join(CARPETA_PDFS, nombre)                         // ya migrado
  ];

  for (const c of candidatas) {
    if (fs.existsSync(c)) {
      return { ruta: c, esImagen };
    }
  }

  return null;
};

// ============================================
// MAIN
// ============================================
async function run() {
  console.log('\n' + '═'.repeat(70));
  console.log('📅 MIGRACIÓN DEL CALENDARIO DE SESIONES');
  console.log('═'.repeat(70));
  console.log(`   Modo: ${APLICAR ? 'APLICAR (escribe en la base)' : 'SIMULACIÓN (no escribe)'}`);

  if (!fs.existsSync(JSON_ORIGEN)) {
    console.error(`\n❌ No se encontró: ${JSON_ORIGEN}`);
    console.error('   Crea el archivo con el formato del ejemplo y vuelve a ejecutar.\n');
    process.exit(1);
  }

  console.log(`   Origen: ${JSON_ORIGEN}`);
  console.log('═'.repeat(70) + '\n');

  const datos = JSON.parse(fs.readFileSync(JSON_ORIGEN, 'utf8'));

  if (!Array.isArray(datos)) {
    console.error('❌ El JSON debe ser un array de sesiones');
    process.exit(1);
  }

  console.log(`📄 Sesiones en el JSON: ${datos.length}`);

  await mongoose.connect(getMongoUri());
  console.log(`🔌 MongoDB: ${mongoose.connection.name}\n`);

  const existentes = await SesionCalendario.countDocuments({ eliminado: false });
  console.log(`🗄️  Sesiones ya en la base: ${existentes}\n`);

  // Asegurar carpetas si se va a aplicar
  if (APLICAR) {
    fs.mkdirSync(CARPETA_PDFS, { recursive: true });
    fs.mkdirSync(CARPETA_PREVIEWS, { recursive: true });
  }

  let creadas = 0;
  let omitidas = 0;
  let conPdf = 0;
  let conPreview = 0;
  let conYoutube = 0;
  const errores = [];

  for (const item of datos) {
    const fecha = normalizarFecha(item.fecha);

    if (!fecha) {
      errores.push(`Fecha inválida: ${item.fecha}`);
      omitidas++;
      continue;
    }

    // ¿Ya existe?
    const yaExiste = await SesionCalendario.findOne({ fecha, eliminado: false });

    if (yaExiste) {
      omitidas++;
      console.log(`   ⏭️  ${item.fecha} ya existe, se omite`);
      continue;
    }

    const numero = item.numeroSesion || extraerNumero(item.titulo);

    // Preparar documento base
    const doc = {
      fecha,
      numeroSesion: numero,
      titulo: item.titulo || `Sesión Camaral ${numero || ''}`.trim(),
      descripcion: item.descripcion || '',
      tipo: item.tipo || 'ordinaria',
      hora: item.hora || '',
      modalidad: item.modalidad || 'Salón de Sesiones',
      youtubeUrl: item.youtubeUrl || null,
      youtubeId: item.youtubeId || null,
      isLive: false,
      esActivo: true
    };

    // Si trae YouTube, extraer el ID
    if (doc.youtubeUrl && !doc.youtubeId) {
      const m = doc.youtubeUrl.match(/([a-zA-Z0-9_-]{11})/);
      if (m) doc.youtubeId = m[1];
    }

    if (doc.youtubeId) conYoutube++;

    console.log(`\n   📅 ${item.fecha} | ${doc.titulo}`);

    // ---------- PDF ----------
    if (item.pdfUrl) {
      const origen = buscarPdfOrigen(item.pdfUrl);

      if (!origen) {
        console.log(`      ⚠️  PDF no encontrado: ${item.pdfUrl}`);
        errores.push(`PDF no encontrado: ${item.pdfUrl}`);
      } else {
        const nombreBase = `${item.fecha}-${slugArchivo(doc.titulo)}`;
        const ext = path.extname(origen.ruta).toLowerCase();

        if (origen.esImagen) {
          // Ya es una imagen: se usa como preview directamente
          const nombreImagen = `${nombreBase}${ext}`;
          const destino = path.join(CARPETA_PREVIEWS, nombreImagen);

          if (APLICAR) {
            fs.copyFileSync(origen.ruta, destino);
          }

          doc.imagenPreview = {
            url: `${URL_PREVIEWS}/${nombreImagen}`,
            filename: nombreImagen,
            generadaEn: new Date()
          };

          conPreview++;
          console.log(`      🖼️  Imagen copiada → ${nombreImagen}`);
        } else {
          // Es un PDF
          const nombrePdf = `${nombreBase}.pdf`;
          const destinoPdf = path.join(CARPETA_PDFS, nombrePdf);

          if (APLICAR) {
            fs.copyFileSync(origen.ruta, destinoPdf);
          }

          doc.pdf = {
            url: `${URL_PDFS}/${nombrePdf}`,
            filename: nombrePdf,
            originalName: path.basename(item.pdfUrl),
            size: fs.statSync(origen.ruta).size,
            mimetype: 'application/pdf',
            subidoEn: new Date()
          };

          conPdf++;
          console.log(`      📄 PDF copiado → ${nombrePdf}`);

          // Generar preview (solo si se aplica)
          if (APLICAR) {
            const preview = await generarPreviewYGuardar(
              destinoPdf,
              CARPETA_PREVIEWS,
              nombreBase,
              URL_PREVIEWS
            );

            if (preview.ok) {
              doc.imagenPreview = preview.data;
              conPreview++;
              console.log(`      🖼️  Preview generada → ${preview.data.filename}`);
            } else {
              console.log(`      ⚠️  Sin preview: ${preview.motivo}`);
              errores.push(`${item.fecha}: sin preview (${preview.motivo})`);
            }
          }
        }
      }
    }

    // ---------- Estado calculado ----------
    const estado = doc.isLive && doc.youtubeUrl ? 'en-vivo'
      : doc.youtubeUrl && doc.pdf ? 'video-pdf'
      : doc.pdf ? 'solo-pdf'
      : doc.youtubeUrl ? 'solo-video'
      : 'vacio';

    console.log(`      → estado: ${estado}`);

    // ---------- Guardar ----------
    if (APLICAR) {
      try {
        await SesionCalendario.create(doc);
        creadas++;
      } catch (e) {
        if (e.code === 11000) {
          omitidas++;
          console.log(`      ⏭️  Duplicada en la base`);
        } else {
          errores.push(`${item.fecha}: ${e.message}`);
          console.log(`      ❌ Error: ${e.message}`);
        }
      }
    } else {
      creadas++;
    }
  }

  // ============================================
  // RESUMEN
  // ============================================
  console.log('\n' + '─'.repeat(70));
  console.log(`✅ Sesiones ${APLICAR ? 'creadas' : 'a crear'}: ${creadas}`);
  console.log(`   Omitidas (ya existían)  : ${omitidas}`);
  console.log(`   Con PDF                 : ${conPdf}`);
  console.log(`   Con preview             : ${conPreview}`);
  console.log(`   Con YouTube             : ${conYoutube}`);
  console.log('─'.repeat(70));

  if (errores.length > 0) {
    console.log(`\n⚠️  ${errores.length} advertencia(s):`);
    errores.slice(0, 15).forEach((e) => console.log('   • ' + e));
    if (errores.length > 15) console.log(`   ... y ${errores.length - 15} más`);
  }

  console.log('\n' + '═'.repeat(70));
  if (!APLICAR) {
    console.log('ℹ️  SIMULACIÓN: no se escribió nada.');
    console.log('   Para aplicar:  node src/scripts/migrarCalendario.js --aplicar');
  } else {
    console.log('🎉 Migración completada. Revisa el CMS → Sesiones.');
  }
  console.log('═'.repeat(70) + '\n');

  await mongoose.disconnect();
  process.exit(0);
}

run().catch(async (error) => {
  console.error('\n❌ ERROR:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
