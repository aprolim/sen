// src/routes/metricas.routes.js
//
// Endpoints de métricas históricas para el panel del CMS.
//
// Todos requieren SUPER_ADMIN: exponen IPs, orígenes y rutas.

const express = require('express');
const router = express.Router();

const { authenticate, authorize } = require('../middleware/auth');
const MetricaServidor = require('../models/MetricaServidor');
const Anomalia = require('../models/Anomalia');
const colector = require('../utils/colectorMetricas');

router.use(authenticate);
router.use(authorize('SUPER_ADMIN'));

// ============================================
// HELPERS
// ============================================

/** Convierte "24h", "7d", "30d", "90d" a fecha de inicio. */
const rangoAFecha = (rango) => {
  const ahora = new Date();
  const valor = parseInt(rango, 10) || 24;
  const unidad = (rango || '').replace(/[0-9]/g, '') || 'h';

  const ms =
    unidad === 'm' ? valor * 60 * 1000 :
    unidad === 'h' ? valor * 60 * 60 * 1000 :
    unidad === 'd' ? valor * 24 * 60 * 60 * 1000 :
    unidad === 'w' ? valor * 7 * 24 * 60 * 60 * 1000 :
    24 * 60 * 60 * 1000;

  return new Date(ahora.getTime() - ms);
};

/**
 * GET /api/sistema/metricas/serie?rango=24h&agrupar=hora
 *
 * Serie temporal para dibujar gráficos.
 *   rango   : 1h | 6h | 24h | 7d | 30d | 90d
 *   agrupar : minuto | hora | dia   (por defecto se elige según el rango)
 */
router.get('/serie', async (req, res) => {
  try {
    const rango = req.query.rango || '24h';
    const desde = rangoAFecha(rango);

    // Agrupación automática según la amplitud del rango
    const dias = Math.ceil((Date.now() - desde.getTime()) / 86400000);
    let agrupar = req.query.agrupar;

    if (!agrupar) {
      agrupar = dias <= 1 ? 'hora' : dias <= 31 ? 'dia' : 'dia';
    }

    const formatos = {
      minuto: { $dateToString: { format: '%Y-%m-%dT%H:%M', date: '$ventana' } },
      hora: { $dateToString: { format: '%Y-%m-%dT%H:00', date: '$ventana' } },
      dia: { $dateToString: { format: '%Y-%m-%d', date: '$ventana' } }
    };

    const grupo = formatos[agrupar] || formatos.hora;

    const datos = await MetricaServidor.aggregate([
      { $match: { ventana: { $gte: desde } } },
      {
        $group: {
          _id: grupo,
          peticiones: { $sum: '$peticiones' },
          peticionesAuth: { $sum: '$peticionesAuth' },
          errores5xx: { $sum: '$errores5xx' },
          errores4xx: { $sum: '$errores4xx' },
          picoPorMinuto: { $max: '$picoPorMinuto' },
          rssPromedio: { $avg: '$memoriaMB.rss' },
          rssMax: { $max: '$memoriaMB.rss' },
          latenciaMedia: { $avg: '$latenciaMediaMs' },
          ventanas: { $sum: 1 }
        }
      },
      { $sort: { _id: 1 } }
    ]);

    // Totales del rango
    const totales = datos.reduce(
      (acc, d) => ({
        peticiones: acc.peticiones + d.peticiones,
        peticionesAuth: acc.peticionesAuth + d.peticionesAuth,
        errores5xx: acc.errores5xx + d.errores5xx,
        errores4xx: acc.errores4xx + d.errores4xx
      }),
      { peticiones: 0, peticionesAuth: 0, errores5xx: 0, errores4xx: 0 }
    );

    // Pico absoluto
    const pico = await MetricaServidor.findOne({ ventana: { $gte: desde } })
      .sort({ picoPorMinuto: -1 })
      .select('picoPorMinuto ventana')
      .lean();

    res.json({
      success: true,
      rango,
      agrupar,
      desde: desde.toISOString(),
      puntos: datos.length,
      totales,
      promedioPorPunto: datos.length
        ? Math.round(totales.peticiones / datos.length)
        : 0,
      pico: pico
        ? { valor: pico.picoPorMinuto, fecha: pico.ventana }
        : null,
      serie: datos.map((d) => ({
        fecha: d._id,
        peticiones: d.peticiones,
        auth: d.peticionesAuth,
        errores5xx: d.errores5xx,
        errores4xx: d.errores4xx,
        picoPorMinuto: d.picoPorMinuto,
        rssPromedio: Math.round(d.rssPromedio || 0),
        rssMax: d.rssMax || 0,
        latenciaMedia: Math.round(d.latenciaMedia || 0),
        ventanas: d.ventanas
      }))
    });
  } catch (error) {
    console.error('❌ [metricas/serie]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * GET /api/sistema/metricas/rutas?rango=24h
 *
 * Rutas más solicitadas en el periodo, sumando las ventanas.
 */
router.get('/rutas', async (req, res) => {
  try {
    const desde = rangoAFecha(req.query.rango || '24h');

    const datos = await MetricaServidor.aggregate([
      { $match: { ventana: { $gte: desde } } },
      { $unwind: '$topRutas' },
      {
        $group: {
          _id: '$topRutas.ruta',
          cantidad: { $sum: '$topRutas.cantidad' }
        }
      },
      { $sort: { cantidad: -1 } },
      { $limit: 30 }
    ]);

    res.json({
      success: true,
      rutas: datos.map((d) => ({ ruta: d._id, cantidad: d.cantidad }))
    });
  } catch (error) {
    console.error('❌ [metricas/rutas]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * GET /api/sistema/metricas/origenes?rango=24h
 *
 * Dominios/orígenes que más consultaron el API.
 */
router.get('/origenes', async (req, res) => {
  try {
    const desde = rangoAFecha(req.query.rango || '24h');

    const datos = await MetricaServidor.aggregate([
      { $match: { ventana: { $gte: desde } } },
      { $unwind: '$topOrigenes' },
      {
        $group: {
          _id: '$topOrigenes.origen',
          cantidad: { $sum: '$topOrigenes.cantidad' }
        }
      },
      { $sort: { cantidad: -1 } },
      { $limit: 20 }
    ]);

    res.json({
      success: true,
      origenes: datos.map((d) => ({ origen: d._id, cantidad: d.cantidad }))
    });
  } catch (error) {
    console.error('❌ [metricas/origenes]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * GET /api/sistema/metricas/ips?rango=24h
 *
 * IPs con más peticiones en el periodo.
 */
router.get('/ips', async (req, res) => {
  try {
    const desde = rangoAFecha(req.query.rango || '24h');

    const datos = await MetricaServidor.aggregate([
      { $match: { ventana: { $gte: desde } } },
      { $unwind: '$topIPs' },
      {
        $group: {
          _id: '$topIPs.ip',
          cantidad: { $sum: '$topIPs.cantidad' }
        }
      },
      { $sort: { cantidad: -1 } },
      { $limit: 30 }
    ]);

    res.json({
      success: true,
      ips: datos.map((d) => ({ ip: d._id, cantidad: d.cantidad }))
    });
  } catch (error) {
    console.error('❌ [metricas/ips]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * GET /api/sistema/metricas/resumen
 *
 * Tarjetas del panel: últimos 5 min, última hora, hoy, ayer.
 */
router.get('/resumen', async (req, res) => {
  try {
    const ahora = new Date();
    const hace5min = new Date(ahora.getTime() - 5 * 60 * 1000);
    const hace1h = new Date(ahora.getTime() - 60 * 60 * 1000);
    const inicioHoy = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate());
    const inicioAyer = new Date(inicioHoy.getTime() - 86400000);

    const sumar = async (desde, hasta = null) => {
      const match = { ventana: { $gte: desde } };
      if (hasta) match.ventana.$lt = hasta;

      const r = await MetricaServidor.aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            peticiones: { $sum: '$peticiones' },
            errores4xx: { $sum: '$errores4xx' },
            errores5xx: { $sum: '$errores5xx' },
            rssMax: { $max: '$memoriaMB.rss' },
            pico: { $max: '$picoPorMinuto' }
          }
        }
      ]);

      const d = r[0] || {};
      return {
        peticiones: d.peticiones || 0,
        errores4xx: d.errores4xx || 0,
        errores5xx: d.errores5xx || 0,
        rssMax: d.rssMax || 0,
        pico: d.pico || 0
      };
    };

    const [ultimos5, ultimaHora, hoy, ayer] = await Promise.all([
      sumar(hace5min),
      sumar(hace1h),
      sumar(inicioHoy),
      sumar(inicioAyer, inicioHoy)
    ]);

    const totalDocs = await MetricaServidor.estimatedDocumentCount();
    const primeraVentana = await MetricaServidor.findOne()
      .sort({ ventana: 1 })
      .select('ventana')
      .lean();

    res.json({
      success: true,
      datos: {
        ultimos5Min: ultimos5,
        ultimaHora,
        hoy,
        ayer,
        totalVentanas: totalDocs,
        historicoDesde: primeraVentana ? primeraVentana.ventana : null,
        colector: colector.estado()
      }
    });
  } catch (error) {
    console.error('❌ [metricas/resumen]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * GET /api/sistema/metricas/anomalias?rango=7d&tipo=error-servidor
 *
 * Eventos anómalos registrados (errores, auth fallida, rutas sospechosas).
 */
router.get('/anomalias', async (req, res) => {
  try {
    const desde = rangoAFecha(req.query.rango || '7d');
    const filtro = { createdAt: { $gte: desde } };

    if (req.query.tipo) filtro.tipo = req.query.tipo;
    if (req.query.severidad) filtro.severidad = req.query.severidad;
    if (req.query.revisado !== undefined) {
      filtro.revisado = req.query.revisado === 'true';
    }

    const limite = Math.min(Number(req.query.limite) || 100, 500);

    const [items, total, porTipo] = await Promise.all([
      Anomalia.find(filtro)
        .sort({ createdAt: -1 })
        .limit(limite)
        .select('-stackResumen -bodyResumen')
        .lean(),
      Anomalia.countDocuments(filtro),
      Anomalia.aggregate([
        { $match: { createdAt: { $gte: desde } } },
        { $group: { _id: { tipo: '$tipo', severidad: '$severidad' }, n: { $sum: 1 } } }
      ])
    ]);

    // Agrupar conteos por tipo
    const resumenTipo = {};
    for (const p of porTipo) {
      const t = p._id.tipo;
      resumenTipo[t] = resumenTipo[t] || { total: 0, porSeveridad: {} };
      resumenTipo[t].total += p.n;
      resumenTipo[t].porSeveridad[p._id.severidad] = p.n;
    }

    res.json({
      success: true,
      total,
      mostrados: items.length,
      resumenPorTipo: resumenTipo,
      anomalias: items
    });
  } catch (error) {
    console.error('❌ [metricas/anomalias]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * GET /api/sistema/metricas/anomalias/:id
 *
 * Detalle completo de una anomalía (incluye stack y body resumido).
 */
router.get('/anomalias/:id', async (req, res) => {
  try {
    const doc = await Anomalia.findById(req.params.id).lean();
    if (!doc) {
      return res.status(404).json({ success: false, message: 'No encontrada' });
    }
    res.json({ success: true, data: doc });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * PATCH /api/sistema/metricas/anomalias/:id
 *
 * Marca como revisada y/o añade una nota de investigación.
 */
router.patch('/anomalias/:id', async (req, res) => {
  try {
    const { revisado, nota } = req.body;
    const cambios = {};

    if (typeof revisado === 'boolean') cambios.revisado = revisado;
    if (typeof nota === 'string') cambios.nota = nota.slice(0, 2000);

    const doc = await Anomalia.findByIdAndUpdate(req.params.id, cambios, {
      new: true
    });

    if (!doc) {
      return res.status(404).json({ success: false, message: 'No encontrada' });
    }

    res.json({ success: true, data: doc });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

/**
 * POST /api/sistema/metricas/forzar
 *
 * Guarda la ventana actual inmediatamente (útil para probar).
 */
router.post('/forzar', async (req, res) => {
  try {
    const doc = await colector.guardarVentana();
    res.json({
      success: true,
      message: doc ? 'Ventana guardada' : 'Sin actividad en esta ventana',
      data: doc
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
