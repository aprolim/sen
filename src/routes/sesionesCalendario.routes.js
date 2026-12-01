// src/routes/sesionesCalendario.routes.js
//
// Rutas del calendario de sesiones camarales.
//
// Públicas (sin login):
//   GET  /api/sesiones/calendario
//   GET  /api/sesiones/calendario/en-vivo
//   GET  /api/sesiones/calendario/:fecha
//
// Admin (SUPER_ADMIN / ADMIN / EDITOR_SESIONES):
//   GET    /api/sesiones/calendario/admin
//   GET    /api/sesiones/calendario/admin/:id
//   POST   /api/sesiones/calendario
//   PUT    /api/sesiones/calendario/:id
//   POST   /api/sesiones/calendario/:id/pdf
//   DELETE /api/sesiones/calendario/:id/pdf
//   PATCH  /api/sesiones/calendario/:id/en-vivo
//   DELETE /api/sesiones/calendario/:id

const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const { authenticate, authorize } = require('../middleware/auth');
const ctrl = require('../controllers/sesionesCalendario.controller');

// ============================================
// MULTER: subida de PDF
// ============================================
const TMP_DIR = path.join(__dirname, '..', '..', 'uploads', 'tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, TMP_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.pdf';
    cb(null, `sesion-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
  }
});

const uploadPdf = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB por PDF de sesión
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === '.pdf' && file.mimetype === 'application/pdf') {
      return cb(null, true);
    }
    cb(new Error('Solo se permiten archivos PDF'));
  }
});

/** Envuelve multer para devolver JSON en errores. */
const handlePdf = (req, res, next) => {
  uploadPdf.single('archivo')(req, res, (err) => {
    if (err) {
      const mensaje =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'El PDF supera el límite de 100 MB'
          : err.message || 'Error al procesar el archivo';

      return res.status(400).json({ success: false, message: mensaje });
    }
    next();
  });
};

// ============================================
// RUTAS PÚBLICAS
// IMPORTANTE: deben ir ANTES de router.use(authenticate)
// ============================================

// Estado en vivo (debe ir antes de /:fecha o lo capturaría)
router.get('/en-vivo', ctrl.getEstadoEnVivo);

// Listado del calendario
router.get('/', ctrl.getCalendarioPublico);

// Una sesión por fecha (YYYY-MM-DD)
router.get('/:fecha', ctrl.getSesionPorFecha);

// ============================================
// RUTAS ADMIN (a partir de aquí, todo protegido)
// ============================================
router.use(authenticate);
router.use(authorize('SUPER_ADMIN', 'ADMIN', 'EDITOR_SESIONES'));

/** Helper: envuelve handlers async para capturar errores. */
const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// Listado admin
router.get('/admin/lista', wrap(ctrl.getCalendarioAdmin));

// Diagnóstico de ghostscript
router.get('/admin/estado-previews', wrap(ctrl.getEstadoPreview));

// Una sesión por ID
router.get('/admin/:id', wrap(ctrl.getSesionAdmin));

// Crear
router.post('/', wrap(ctrl.crearSesion));

// Actualizar datos
router.put('/:id', wrap(ctrl.actualizarSesion));

// PDF
router.post('/:id/pdf', handlePdf, wrap(ctrl.subirPdf));
router.delete('/:id/pdf', wrap(ctrl.eliminarPdf));

// En vivo
router.patch('/:id/en-vivo', wrap(ctrl.cambiarEnVivo));

// Eliminar (soft delete)
router.delete('/:id', wrap(ctrl.eliminarSesion));

module.exports = router;
