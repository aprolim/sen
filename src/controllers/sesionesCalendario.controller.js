// src/controllers/sesionesCalendario.controller.js
//
// CRUD del calendario de sesiones camarales.
//
// Estados de una sesión (el mismo documento evoluciona):
//   1. solo-pdf    → días antes: convocatoria/orden del día
//   2. en-vivo     → el día: transmisión por YouTube
//   3. video-pdf   → después: grabación + PDF final
//
// La imagen de previsualización del PDF se genera automáticamente
// con ghostscript al subirlo.

const path = require('path');
const fs = require('fs');

const SesionCalendario = require('../models/SesionCalendario');
const { generarPreviewYGuardar, eliminarPreview } = require('../utils/pdfPreview');

// ============================================
// RUTAS DE ALMACENAMIENTO
// ============================================
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const CARPETA_PDFS = path.join(PUBLIC_DIR, 'sesiones', 'pdfs');
const CARPETA_PREVIEWS = path.join(PUBLIC_DIR, 'sesiones', 'previews');

// Prefijos de URL pública
const URL_PDFS = '/sesiones/pdfs';
const URL_PREVIEWS = '/sesiones/previews';

// ============================================
// HELPERS
// ============================================

/** Valida que sea un ID de Mongo correcto. */
const idValido = (id) => /^[a-f0-9]{24}$/i.test(String(id || ''));

/** Genera un nombre de archivo seguro a partir del nombre original. */
const slugArchivo = (nombre) =>
  String(nombre || 'archivo')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'archivo';

/** Extrae el ID de una URL de YouTube (varias formas). */
const extraerYoutubeId = (url) => {
  if (!url) return null;

  const patrones = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/live\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/,
    /^([a-zA-Z0-9_-]{11})$/
  ];

  for (const p of patrones) {
    const m = String(url).match(p);
    if (m) return m[1];
  }

  return null;
};

/** Normaliza la URL de YouTube a formato embed. */
const normalizarYoutubeUrl = (url) => {
  if (!url) return null;

  const id = extraerYoutubeId(url);
  if (!id) return null;

  return `https://www.youtube.com/embed/${id}`;
};

/** Normaliza una fecha a medianoche UTC (evita desfases por zona horaria). */
const normalizarFecha = (fecha) => {
  if (!fecha) return null;

  const d = new Date(fecha);
  if (isNaN(d.getTime())) return null;

  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

/** Construye la respuesta pública de un listado. */
const formatearListado = (sesiones) =>
  sesiones.map((s) => (typeof s.publico === 'function' ? s.publico() : s));

// ============================================
// ENDPOINTS PÚBLICOS
// ============================================

/**
 * GET /api/sesiones/calendario
 *
 * Listado para el calendario público. Sin autenticación.
 *
 * Query:
 *   desde   : YYYY-MM-DD (por defecto: inicio del mes actual)
 *   hasta   : YYYY-MM-DD (por defecto: fin del mes siguiente)
 *   todos   : true para devolver todo el histórico
 */
const getCalendarioPublico = async (req, res) => {
  try {
    const { desde, hasta, todos } = req.query;

    const filtro = {
      eliminado: false,
      esActivo: true
    };

    if (todos !== 'true') {
      if (desde || hasta) {
        filtro.fecha = {};
        if (desde) filtro.fecha.$gte = normalizarFecha(desde);
        if (hasta) filtro.fecha.$lte = normalizarFecha(hasta);
      } else {
        // Por defecto: 1 mes atrás y 2 adelante
        const ahora = new Date();
        filtro.fecha = {
          $gte: new Date(Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth() - 1, 1)),
          $lte: new Date(Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth() + 3, 0))
        };
      }
    }

    const sesiones = await SesionCalendario.find(filtro)
      .sort({ fecha: 1 })
      .lean({ virtuals: true });

    // Reconstruir con los virtuals (lean no los calcula)
    const datos = sesiones.map((s) => {
      const doc = new SesionCalendario(s);
      return doc.publico();
    });

    // Sesión en vivo (si hay alguna)
    const enVivo = datos.find((d) => d.isLive && d.youtubeUrl) || null;

    res.json({
      success: true,
      total: datos.length,
      enVivo: enVivo
        ? {
            id: enVivo.id,
            titulo: enVivo.titulo,
            youtubeId: enVivo.youtubeId,
            youtubeUrl: enVivo.youtubeUrl,
            fecha: enVivo.fecha
          }
        : null,
      sesiones: datos
    });
  } catch (error) {
    console.error('❌ [calendario.getCalendarioPublico]', error);
    res.status(500).json({
      success: false,
      message: 'Error al obtener el calendario'
    });
  }
};

/**
 * GET /api/sesiones/calendario/en-vivo
 *
 * Solo el estado de la transmisión en directo.
 * Endpoint ligero para consultar cada 30 segundos.
 */
const getEstadoEnVivo = async (req, res) => {
  try {
    const sesion = await SesionCalendario.findOne({
      isLive: true,
      esActivo: true,
      eliminado: false,
      youtubeUrl: { $ne: null }
    })
      .sort({ fecha: -1 })
      .lean();

    if (!sesion) {
      return res.json({ success: true, enVivo: false, sesion: null });
    }

    const doc = new SesionCalendario(sesion);

    res.json({
      success: true,
      enVivo: true,
      sesion: doc.publico()
    });
  } catch (error) {
    console.error('❌ [calendario.getEstadoEnVivo]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/sesiones/calendario/:fecha
 *
 * Una sesión concreta por fecha (YYYY-MM-DD).
 */
const getSesionPorFecha = async (req, res) => {
  try {
    const fecha = normalizarFecha(req.params.fecha);

    if (!fecha) {
      return res.status(400).json({ success: false, message: 'Fecha inválida' });
    }

    const sesion = await SesionCalendario.findOne({
      fecha,
      eliminado: false,
      esActivo: true
    }).lean();

    if (!sesion) {
      return res.status(404).json({ success: false, message: 'No hay sesión en esa fecha' });
    }

    const doc = new SesionCalendario(sesion);
    res.json({ success: true, sesion: doc.publico() });
  } catch (error) {
    console.error('❌ [calendario.getSesionPorFecha]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ============================================
// ENDPOINTS ADMIN
// ============================================

/**
 * GET /api/sesiones/calendario/admin
 *
 * Listado completo para el CMS, con filtros y paginación.
 */
const getCalendarioAdmin = async (req, res) => {
  try {
    const filtro = { eliminado: false };

    if (req.query.estado) {
      if (req.query.estado === 'en-vivo') filtro.isLive = true;
      if (req.query.estado === 'solo-pdf') {
        filtro.isLive = false;
        filtro.pdf = { $ne: null };
        filtro.youtubeUrl = null;
      }
      if (req.query.estado === 'video-pdf') {
        filtro.isLive = false;
        filtro.pdf = { $ne: null };
        filtro.youtubeUrl = { $ne: null };
      }
    }

    if (req.query.activo !== undefined) {
      filtro.esActivo = req.query.activo === 'true';
    }

    if (req.query.desde || req.query.hasta) {
      filtro.fecha = {};
      if (req.query.desde) filtro.fecha.$gte = normalizarFecha(req.query.desde);
      if (req.query.hasta) filtro.fecha.$lte = normalizarFecha(req.query.hasta);
    }

    const pagina = Math.max(Number(req.query.pagina) || 1, 1);
    const limite = Math.min(Number(req.query.limite) || 50, 200);

    const [sesiones, total] = await Promise.all([
      SesionCalendario.find(filtro)
        .sort({ fecha: -1 })
        .skip((pagina - 1) * limite)
        .limit(limite)
        .lean(),
      SesionCalendario.countDocuments(filtro)
    ]);

    const datos = sesiones.map((s) => new SesionCalendario(s).publico());

    res.json({
      success: true,
      total,
      pagina,
      paginas: Math.ceil(total / limite),
      sesiones: datos
    });
  } catch (error) {
    console.error('❌ [calendario.getCalendarioAdmin]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/sesiones/calendario/admin/:id
 *
 * Detalle completo de una sesión para editar en el CMS.
 */
const getSesionAdmin = async (req, res) => {
  try {
    if (!idValido(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID inválido' });
    }

    const sesion = await SesionCalendario.findById(req.params.id).lean();

    if (!sesion) {
      return res.status(404).json({ success: false, message: 'Sesión no encontrada' });
    }

    const doc = new SesionCalendario(sesion);

    res.json({
      success: true,
      sesion: {
        ...doc.publico(),
        esActivo: sesion.esActivo,
        eliminado: sesion.eliminado,
        pdf: sesion.pdf,
        imagenPreview: sesion.imagenPreview,
        creadoPor: sesion.creadoPor,
        actualizadoPor: sesion.actualizadoPor,
        createdAt: sesion.createdAt,
        updatedAt: sesion.updatedAt
      }
    });
  } catch (error) {
    console.error('❌ [calendario.getSesionAdmin]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/sesiones/calendario
 *
 * Crea una sesión. Todos los campos son opcionales excepto la fecha.
 */
const crearSesion = async (req, res) => {
  try {
    const {
      fecha,
      numeroSesion,
      titulo,
      descripcion,
      tipo,
      hora,
      modalidad,
      youtubeUrl,
      esActivo
    } = req.body;

    const fechaNorm = normalizarFecha(fecha);
    if (!fechaNorm) {
      return res.status(400).json({
        success: false,
        message: 'La fecha es obligatoria y debe tener formato válido (YYYY-MM-DD)'
      });
    }

    // ¿Ya existe una sesión ese día?
    const existente = await SesionCalendario.findOne({
      fecha: fechaNorm,
      eliminado: false
    });

    if (existente) {
      return res.status(409).json({
        success: false,
        message: `Ya existe una sesión para el ${fechaNorm.toISOString().slice(0, 10)}`
      });
    }

    // YouTube: validar si viene
    let ytUrl = null;
    let ytId = null;

    if (youtubeUrl) {
      ytId = extraerYoutubeId(youtubeUrl);
      if (!ytId) {
        return res.status(400).json({
          success: false,
          message: 'La URL de YouTube no es válida o no se pudo extraer el ID'
        });
      }
      ytUrl = normalizarYoutubeUrl(youtubeUrl);
    }

    const sesion = await SesionCalendario.create({
      fecha: fechaNorm,
      numeroSesion: numeroSesion ? Number(numeroSesion) : null,
      titulo: titulo || 'Sesión Camaral',
      descripcion: descripcion || '',
      tipo: tipo || 'ordinaria',
      hora: hora || '',
      modalidad: modalidad || 'Salón de Sesiones',
      youtubeUrl: ytUrl,
      youtubeId: ytId,
      isLive: false,
      esActivo: esActivo !== false,
      creadoPor: req.user?._id || null,
      actualizadoPor: req.user?._id || null
    });

    console.log(`📅 [calendario] Sesión creada: ${sesion.fecha.toISOString().slice(0, 10)}`);

    res.status(201).json({
      success: true,
      message: 'Sesión creada',
      sesion: sesion.publico()
    });
  } catch (error) {
    console.error('❌ [calendario.crearSesion]', error);

    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'Ya existe una sesión para esa fecha'
      });
    }

    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /api/sesiones/calendario/:id
 *
 * Actualiza los datos de la sesión (sin tocar archivos ni live).
 */
const actualizarSesion = async (req, res) => {
  try {
    if (!idValido(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID inválido' });
    }

    const sesion = await SesionCalendario.findById(req.params.id);

    if (!sesion || sesion.eliminado) {
      return res.status(404).json({ success: false, message: 'Sesión no encontrada' });
    }

    const {
      fecha,
      numeroSesion,
      titulo,
      descripcion,
      tipo,
      hora,
      modalidad,
      youtubeUrl,
      esActivo
    } = req.body;

    // Fecha
    if (fecha !== undefined) {
      const fechaNorm = normalizarFecha(fecha);
      if (!fechaNorm) {
        return res.status(400).json({ success: false, message: 'Fecha inválida' });
      }

      if (fechaNorm.getTime() !== sesion.fecha.getTime()) {
        const ocupada = await SesionCalendario.findOne({
          fecha: fechaNorm,
          eliminado: false,
          _id: { $ne: sesion._id }
        });

        if (ocupada) {
          return res.status(409).json({
            success: false,
            message: `Ya existe otra sesión el ${fechaNorm.toISOString().slice(0, 10)}`
          });
        }
      }

      sesion.fecha = fechaNorm;
    }

    // YouTube
    if (youtubeUrl !== undefined) {
      if (youtubeUrl === null || youtubeUrl === '') {
        sesion.youtubeUrl = null;
        sesion.youtubeId = null;
        sesion.isLive = false; // sin video no puede estar en vivo
      } else {
        const ytId = extraerYoutubeId(youtubeUrl);
        if (!ytId) {
          return res.status(400).json({
            success: false,
            message: 'La URL de YouTube no es válida'
          });
        }
        sesion.youtubeUrl = normalizarYoutubeUrl(youtubeUrl);
        sesion.youtubeId = ytId;
      }
    }

    if (numeroSesion !== undefined) {
      sesion.numeroSesion = numeroSesion ? Number(numeroSesion) : null;
    }
    if (titulo !== undefined) sesion.titulo = titulo || 'Sesión Camaral';
    if (descripcion !== undefined) sesion.descripcion = String(descripcion).slice(0, 2000);
    if (tipo !== undefined) sesion.tipo = tipo;
    if (hora !== undefined) sesion.hora = hora;
    if (modalidad !== undefined) sesion.modalidad = modalidad;
    if (esActivo !== undefined) sesion.esActivo = Boolean(esActivo);

    sesion.actualizadoPor = req.user?._id || null;
    await sesion.save();

    console.log(`📅 [calendario] Sesión actualizada: ${sesion._id}`);

    res.json({
      success: true,
      message: 'Sesión actualizada',
      sesion: sesion.publico()
    });
  } catch (error) {
    console.error('❌ [calendario.actualizarSesion]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/sesiones/calendario/:id/pdf
 *
 * Sube o reemplaza el PDF de la sesión.
 * Genera automáticamente la imagen de previsualización.
 *
 * Al reemplazar el PDF se borra la imagen anterior.
 */
const subirPdf = async (req, res) => {
  const archivoTemporal = req.file ? req.file.path : null;

  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No se recibió ningún archivo'
      });
    }

    if (!idValido(req.params.id)) {
      fs.unlinkSync(archivoTemporal);
      return res.status(400).json({ success: false, message: 'ID inválido' });
    }

    const sesion = await SesionCalendario.findById(req.params.id);

    if (!sesion || sesion.eliminado) {
      fs.unlinkSync(archivoTemporal);
      return res.status(404).json({ success: false, message: 'Sesión no encontrada' });
    }

    // Extensiones permitidas
    const ext = path.extname(req.file.originalname).toLowerCase();
    if (ext !== '.pdf') {
      fs.unlinkSync(archivoTemporal);
      return res.status(400).json({
        success: false,
        message: 'Solo se permiten archivos PDF'
      });
    }

    // Preparar carpetas
    fs.mkdirSync(CARPETA_PDFS, { recursive: true });
    fs.mkdirSync(CARPETA_PREVIEWS, { recursive: true });

    const fechaStr = sesion.fecha.toISOString().slice(0, 10);
    const nombreBase = `${fechaStr}-${slugArchivo(req.file.originalname.replace(/\.pdf$/i, ''))}-${Date.now()}`;
    const nombrePdf = `${nombreBase}.pdf`;
    const destinoPdf = path.join(CARPETA_PDFS, nombrePdf);

    fs.renameSync(archivoTemporal, destinoPdf);

    const urlPdf = `${URL_PDFS}/${nombrePdf}`;

    // Guardar referencia anterior para limpiar
    const pdfAnterior = sesion.pdf;
    const previewAnterior = sesion.imagenPreview;

    // Delegar en el modelo
    // Generar preview (puede fallar sin romper la subida)
    const preview = await generarPreviewYGuardar(
      destinoPdf,
      CARPETA_PREVIEWS,
      nombreBase,
      URL_PREVIEWS
    );

    const { archivo } = req; // evitar shadowing

    sesion.pdf = {
      url: urlPdf,
      filename: nombrePdf,
      originalName: req.file.originalname,
      size: req.file.size,
      mimetype: 'application/pdf',
      subidoEn: new Date()
    };

    if (preview.ok) {
      sesion.imagenPreview = preview.data;
    } else {
      // Sin ghostscript o PDF inválido: se guarda el PDF sin preview
      sesion.imagenPreview = null;
      console.warn(
        `⚠️  [calendario] PDF guardado sin preview (${preview.motivo}): ${nombrePdf}`
      );
    }

    sesion.actualizadoPor = req.user?._id || null;
    await sesion.save();

    // Limpiar archivos anteriores (solo si estaban dentro de nuestras carpetas)
    if (pdfAnterior?.filename) {
      try {
        const rutaVieja = path.join(CARPETA_PDFS, pdfAnterior.filename);
        if (rutaVieja.startsWith(CARPETA_PDFS) && fs.existsSync(rutaVieja)) {
          fs.unlinkSync(rutaVieja);
        }
      } catch (e) {
        console.warn('⚠️  No se pudo borrar el PDF anterior:', e.message);
      }
    }

    if (previewAnterior?.filename) {
      eliminarPreview(previewAnterior.filename, CARPETA_PREVIEWS);
    }

    console.log(`📄 [calendario] PDF subido: ${nombrePdf}`);

    res.json({
      success: true,
      message: preview.ok
        ? 'PDF subido y preview generada'
        : 'PDF subido (sin preview: ' + preview.motivo + ')',
      sesion: sesion.publico(),
      pdf: sesion.pdf,
      imagenPreview: sesion.imagenPreview,
      previewGenerada: preview.ok,
      motivoSinPreview: preview.ok ? null : preview.motivo
    });
  } catch (error) {
    console.error('❌ [calendario.subirPdf]', error);

    if (archivoTemporal && fs.existsSync(archivoTemporal)) {
      try { fs.unlinkSync(archivoTemporal); } catch { /* ignorar */ }
    }

    res.status(500).json({
      success: false,
      message: `Error al subir el PDF: ${error.message}`
    });
  }
};

/**
 * DELETE /api/sesiones/calendario/:id/pdf
 *
 * Quita el PDF y su preview.
 */
const eliminarPdf = async (req, res) => {
  try {
    if (!idValido(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID inválido' });
    }

    const sesion = await SesionCalendario.findById(req.params.id);

    if (!sesion || sesion.eliminado) {
      return res.status(404).json({ success: false, message: 'Sesión no encontrada' });
    }

    const pdfAnterior = sesion.pdf;
    const previewAnterior = sesion.imagenPreview;

    sesion.pdf = null;
    sesion.imagenPreview = null;
    sesion.actualizadoPor = req.user?._id || null;
    await sesion.save();

    if (pdfAnterior?.filename) {
      try {
        const ruta = path.join(CARPETA_PDFS, pdfAnterior.filename);
        if (ruta.startsWith(CARPETA_PDFS) && fs.existsSync(ruta)) {
          fs.unlinkSync(ruta);
        }
      } catch (e) {
        console.warn('⚠️ ', e.message);
      }
    }

    if (previewAnterior?.filename) {
      eliminarPreview(previewAnterior.filename, CARPETA_PREVIEWS);
    }

    console.log(`🗑️  [calendario] PDF eliminado de la sesión ${sesion._id}`);

    res.json({
      success: true,
      message: 'PDF eliminado',
      sesion: sesion.publico()
    });
  } catch (error) {
    console.error('❌ [calendario.eliminarPdf]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PATCH /api/sesiones/calendario/:id/en-vivo
 *
 * Activa o desactiva la transmisión en directo.
 *
 * Reglas:
 *   - No se puede activar sin youtubeUrl
 *   - Solo puede haber UNA sesión en vivo a la vez: al activar una,
 *     se desactiva cualquier otra automáticamente
 */
const cambiarEnVivo = async (req, res) => {
  try {
    if (!idValido(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID inválido' });
    }

    const { activo } = req.body;

    if (typeof activo !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'El campo "activo" debe ser true o false'
      });
    }

    const sesion = await SesionCalendario.findById(req.params.id);

    if (!sesion || sesion.eliminado) {
      return res.status(404).json({ success: false, message: 'Sesión no encontrada' });
    }

    if (activo && !sesion.youtubeUrl) {
      return res.status(400).json({
        success: false,
        message: 'No se puede activar EN VIVO sin una URL de YouTube configurada'
      });
    }

    let desactivadas = 0;

    if (activo) {
      // Solo una sesión en vivo a la vez
      const resultado = await SesionCalendario.updateMany(
        { _id: { $ne: sesion._id }, isLive: true },
        { $set: { isLive: false, actualizadoPor: req.user?._id || null } }
      );

      desactivadas = resultado.modifiedCount || 0;
    }

    sesion.isLive = activo;
    sesion.actualizadoPor = req.user?._id || null;
    await sesion.save();

    console.log(
      activo
        ? `🔴 [calendario] EN VIVO activado: ${sesion.titulo}`
        : `⚪ [calendario] EN VIVO desactivado: ${sesion.titulo}`
    );

    res.json({
      success: true,
      message: activo
        ? `Transmisión activada${desactivadas ? ` (se desactivaron ${desactivadas} sesión(es) anterior(es))` : ''}`
        : 'Transmisión desactivada',
      sesion: sesion.publico(),
      desactivadas
    });
  } catch (error) {
    console.error('❌ [calendario.cambiarEnVivo]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * DELETE /api/sesiones/calendario/:id
 *
 * Borrado lógico (soft delete).
 */
const eliminarSesion = async (req, res) => {
  try {
    if (!idValido(req.params.id)) {
      return res.status(400).json({ success: false, message: 'ID inválido' });
    }

    const sesion = await SesionCalendario.findById(req.params.id);

    if (!sesion || sesion.eliminado) {
      return res.status(404).json({ success: false, message: 'Sesión no encontrada' });
    }

    sesion.eliminado = true;
    sesion.esActivo = false;
    sesion.isLive = false;
    sesion.eliminadoPor = req.user?._id || null;
    sesion.fechaEliminacion = new Date();
    await sesion.save();

    console.log(`🗑️  [calendario] Sesión eliminada: ${sesion._id}`);

    res.json({
      success: true,
      message: 'Sesión eliminada (los archivos permanecen en el servidor)'
    });
  } catch (error) {
    console.error('❌ [calendario.eliminarSesion]', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/sesiones/calendario/estado-previews
 *
 * Diagnóstico: ¿ghostscript está disponible?
 */
const getEstadoPreview = async (req, res) => {
  try {
    const { estado: estadoPreview } = require('../utils/pdfPreview');
    res.json({ success: true, ...(await estadoPreview()) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = {
  // Públicos
  getCalendarioPublico,
  getEstadoEnVivo,
  getSesionPorFecha,

  // Admin
  getCalendarioAdmin,
  getSesionAdmin,
  crearSesion,
  actualizarSesion,
  subirPdf,
  eliminarPdf,
  cambiarEnVivo,
  eliminarSesion,
  getEstadoPreview
};
