// src/routes/plenoCamaral.routes.js
const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const multer = require('multer');

const controller = require('../controllers/plenoCamaral.controller');
const { authenticate, authorize } = require('../middleware/auth');

console.log('✅ Cargando rutas de Pleno Camaral...');

// ============================================
// 📤 MULTER: almacenamiento temporal
//
// La foto se guarda primero en uploads/tmp y el controlador la mueve
// a public/senadores/... con el nombre definitivo.
// ============================================
const TMP_DIR = path.join(__dirname, '..', '..', 'uploads', 'tmp');
if (!fs.existsSync(TMP_DIR)) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
}

const imageFilter = (req, file, cb) => {
  const permitidos = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  if (permitidos.includes(file.mimetype)) return cb(null, true);
  cb(new Error('Solo se permiten imágenes (JPEG, PNG, WEBP, GIF).'), false);
};

const uploadTemp = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, TMP_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname) || '.png';
      cb(null, `tmp-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`);
    }
  }),
  fileFilter: imageFilter,
  // 20 MB: las fotos de cámara superan los 10 MB con frecuencia.
  // El controlador después la optimiza antes de guardarla en public/.
  limits: { fileSize: 20 * 1024 * 1024 }
});

// Envuelve multer para devolver JSON ante errores
const handleUpload = (req, res, next) => {
  uploadTemp.single('foto')(req, res, (err) => {
    if (!err) return next();

    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          message: 'La imagen excede el máximo de 20 MB'
        });
      }
      return res.status(400).json({
        success: false,
        message: `Error al subir la imagen: ${err.message}`
      });
    }

    return res.status(400).json({
      success: false,
      message: err.message || 'Error al procesar la imagen'
    });
  });
};

// ============================================
// 📢 PÚBLICO
//
// Devuelve el pleno completo en el MISMO formato que el antiguo
// data/senadores.js del frontend (titulares id 1..36 + suplentes id 37..71),
// para que hemiciclo y brigadas puedan consumirlo sin cambios de estructura.
//
// Va ANTES del router.use(authenticate).
// ============================================
router.get('/publico', controller.getPlenoPublico);

// ============================================
// 🆕 PÚBLICO - Conteos de trabajo legislativo de un senador
// GET /api/pleno-camaral/conteos/:slug
//
// Devuelve cuántos documentos de cada tipo tienen a ese senador como
// peticionario/proyectista. Lo usa el bloque de estadísticas del perfil.
// Va ANTES de router.use(authenticate).
// ============================================
router.get('/conteos/:slug', controller.getConteosPorSenador);

// ============================================
// 🔒 TODAS LAS DEMÁS RUTAS REQUIEREN AUTENTICACIÓN
// ============================================
router.use(authenticate);

// Resumen
router.get(
  '/resumen',
  authorize('SUPER_ADMIN', 'ADMIN', 'EDITOR'),
  controller.getResumen
);

// Listado
router.get(
  '/',
  authorize('SUPER_ADMIN', 'ADMIN', 'EDITOR'),
  controller.getSenadores
);

// Foto: va antes de '/:id' para no colisionar
router.post(
  '/:id/foto',
  authorize('SUPER_ADMIN', 'ADMIN', 'EDITOR'),
  handleUpload,
  controller.uploadFoto
);

router.delete(
  '/:id/foto',
  authorize('SUPER_ADMIN', 'ADMIN', 'EDITOR'),
  controller.eliminarFoto
);

// Detalle y actualización
router.get(
  '/:id',
  authorize('SUPER_ADMIN', 'ADMIN', 'EDITOR'),
  controller.getSenadorById
);

router.put(
  '/:id',
  authorize('SUPER_ADMIN', 'ADMIN', 'EDITOR'),
  controller.updateSenador
);

console.log('✅ Rutas de Pleno Camaral configuradas');

module.exports = router;
