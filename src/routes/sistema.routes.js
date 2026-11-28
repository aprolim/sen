// src/routes/sistema.routes.js
//
// Endpoints de diagnóstico del SISTEMA (no de la aplicación de senadores).
//
// ⚠️ Todos requieren autenticación y rol SUPER_ADMIN, porque exponen datos
// sensibles: IPs de acceso, rutas, usuarios y posibles ataques.

const express = require('express');
const router = express.Router();

const { authenticate, authorize } = require('../middleware/auth');
const { resumenSSH } = require('../utils/sshActivity');
const vigilanteSSH = require('../utils/vigilanteSSH');
const {
  getDetalleActividad,
  reiniciarContadores
} = require('../middleware/activityMonitor');
const { getEstadoGuardia } = require('../middleware/guardia');
const { alertarPrueba } = require('../utils/alertas');

// Todas las rutas de este router requieren super administrador
router.use(authenticate);
router.use(authorize('SUPER_ADMIN'));

/**
 * GET /api/sistema/actividad
 *
 * Detalle completo: tiempos, contadores, métodos, rutas más pedidas,
 * orígenes y estado del proceso.
 */
router.get('/actividad', (req, res) => {
  res.json({
    success: true,
    data: getDetalleActividad()
  });
});

/**
 * GET /api/sistema/seguridad
 *
 * Estado de la guardia: IPs con fallos recientes, errores 500,
 * umbrales y canales de alerta configurados.
 */
router.get('/seguridad', (req, res) => {
  res.json({
    success: true,
    data: getEstadoGuardia()
  });
});

/**
 * GET /api/sistema/resumen
 *
 * Todo junto: actividad + seguridad + SSH en una sola llamada.
 * Es el endpoint que conviene consultar para revisar el estado general.
 */
router.get('/resumen', async (req, res) => {
  try {
    const [ssh] = await Promise.all([resumenSSH()]);

    res.json({
      success: true,
      generadoEn: new Date().toISOString(),
      actividad: getDetalleActividad(),
      seguridad: getEstadoGuardia(),
      ssh
    });
  } catch (error) {
    console.error('❌ [sistema/resumen]', error);
    res.status(500).json({
      success: false,
      message: 'Error construyendo el resumen'
    });
  }
});

/**
 * POST /api/sistema/probar-alerta
 *
 * Envía una alerta de prueba por los canales configurados.
 */
router.post('/probar-alerta', async (req, res) => {
  try {
    const resultado = await alertarPrueba();

    res.json({
      success: true,
      message: resultado.enviadas.length
        ? `Alerta enviada por: ${resultado.enviadas.map((e) => e.canal).join(', ')}`
        : 'No hay canales configurados (revisa ALERTA_* en .env)',
      data: resultado
    });
  } catch (error) {
    console.error('❌ [sistema/probar-alerta]', error);
    res.status(500).json({
      success: false,
      message: 'No se pudo enviar la alerta de prueba'
    });
  }
});

/**
 * POST /api/sistema/reiniciar-contadores
 *
 * Pone a cero los contadores de actividad (útil tras un despliegue).
 */
router.post('/reiniciar-contadores', (req, res) => {
  reiniciarContadores();
  res.json({ success: true, message: 'Contadores reiniciados' });
});

/**
 * GET /api/sistema/ssh
 *
 * Última conexión SSH exitosa + intentos fallidos + IPs más activas.
 * Incluye el estado del vigilante automático.
 */
router.get('/ssh', async (req, res) => {
  try {
    const datos = await resumenSSH();
    res.json({
      success: true,
      data: {
        ...datos,
        vigilante: vigilanteSSH.estado()
      }
    });
  } catch (error) {
    console.error('❌ [sistema/ssh]', error);
    res.status(500).json({
      success: false,
      message: 'No se pudo leer la actividad SSH del servidor'
    });
  }
});

/**
 * POST /api/sistema/ssh/revisar
 *
 * Fuerza una revisión inmediata del auth.log y devuelve las novedades.
 * Útil para probar que la vigilancia funciona sin esperar al intervalo.
 */
router.post('/ssh/revisar', async (req, res) => {
  try {
    const resultado = await vigilanteSSH.revisar({ forzar: true });
    res.json({
      success: true,
      message: resultado.ok
        ? `Revisado: ${resultado.fallidos} fallidos, ${resultado.logins} logins, ${resultado.alertas} alerta(s)`
        : `No se pudo leer el log: ${resultado.motivo}`,
      data: resultado
    });
  } catch (error) {
    console.error('❌ [sistema/ssh/revisar]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
