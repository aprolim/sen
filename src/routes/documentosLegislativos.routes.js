// src/routes/documentosLegislativos.routes.js
const express = require('express');
const router = express.Router();
const controller = require('../controllers/documentosLegislativos.controller');
const { authenticate, authorize } = require('../middleware/auth');
const { uploadPDF: uploadPDFMiddleware, uploadImage: uploadImageMiddleware } = require('../middleware/upload');

console.log('✅ Cargando rutas de documentos legislativos...');

// ============================================
// 📢 RUTAS PÚBLICAS (sin autenticación)
// ============================================

// GET /api/legislativos/tipos → lista de tipos disponibles
router.get('/tipos', controller.getTiposDisponibles);

// GET /api/legislativos/marco-normativo → destacados + categorías para el visor
router.get('/marco-normativo', controller.getMarcoNormativo);

// 🔥 GET /api/legislativos/:tipo/peticionarios
// Sugerencias de personas únicas POR TIPO (para el datalist del frontend).
// Sirve para peticion-informe-escrito, peticion-informe-oral,
// minuta-comunicacion, homenaje-camaral, proyectos de ley, etc.
//
// En el portal estas sugerencias se muestran como "Proyectista" en
// proyectos de ley, minutas y homenajes, pero el dato es el mismo campo
// `peticionario` que ya existe en la base.
//
// Debe ir ANTES de '/:tipo' por claridad (aunque no colisiona).
router.get('/:tipo/peticionarios', controller.getPeticionariosPorTipo);

// GET /api/legislativos/:tipo → lista pública paginada
router.get('/:tipo', controller.getDocumentosPublicos);

// GET /api/legislativos/:tipo/stats → contadores para la home
router.get('/:tipo/stats', controller.getStats);

// GET /api/legislativos/:tipo/config → config del tipo para el CMS
router.get('/:tipo/config', controller.getConfigDelTipo);

// ============================================
// 🔒 RUTAS PROTEGIDAS (a partir de aquí)
// ============================================
router.use(authenticate);
router.use(
  authorize('SUPER_ADMIN', 'ADMIN', 'EDITOR', 'EDITOR_AUDITORIA')
);

// -------- Upload PDF --------
// POST /api/legislativos/:tipo/upload-pdf
router.post(
  '/:tipo/upload-pdf',
  uploadPDFMiddleware.single('pdf'),
  controller.uploadPDF
);

// -------- Upload Imagen de portada --------
// POST /api/legislativos/:tipo/upload-imagen
router.post(
  '/:tipo/upload-imagen',
  uploadImageMiddleware.single('imagen'),
  controller.uploadImagen
);

// -------- Listado admin --------
// GET /api/legislativos/:tipo/admin
router.get('/:tipo/admin', controller.getDocumentosAdmin);

// -------- Restaurar (solo SUPER_ADMIN) --------
// PATCH /api/legislativos/:tipo/:id/restore
router.patch(
  '/:tipo/:id/restore',
  authorize('SUPER_ADMIN'),
  controller.restoreDocumento
);

// -------- CRUD --------
// GET    /api/legislativos/:tipo/:id
router.get('/:tipo/:id', controller.getDocumentoById);

// POST   /api/legislativos/:tipo
router.post('/:tipo', controller.createDocumento);

// PUT    /api/legislativos/:tipo/:id
router.put('/:tipo/:id', controller.updateDocumento);

// DELETE /api/legislativos/:tipo/:id   → SOFT DELETE
router.delete('/:tipo/:id', controller.deleteDocumento);

console.log('✅ Rutas de documentos legislativos configuradas');

module.exports = router;