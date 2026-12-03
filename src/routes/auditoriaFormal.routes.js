// src/routes/auditoriaFormal.routes.js
//
// Endpoints de AUDITORÍA FORMAL.
//
// Diferencian de /api/sistema/metricas:
//   metricas  → agregados para gráficos
//   auditoria → registros individuales verificables para contraloría
//
// Todos requieren SUPER_ADMIN.
//
// Incluye:
//   - Consulta filtrada de la bitácora
//   - Exportación CSV y JSON para entregar a un auditor
//   - Verificación de integridad de la cadena de hashes
//   - Resumen ejecutivo del periodo

const express = require('express');
const router = express.Router();

const { authenticate, authorize } = require('../middleware/auth');
const RegistroAcceso = require('../models/RegistroAcceso');
const { verificarIntegridad, estado } = require('../middleware/auditoria');
// Escapado de regex: evita ReDoS y SyntaxError con entradas como "(a+)+" o "["
const { regexSeguroLimitado } = require('../utils/regexSeguro');

router.use(authenticate);
router.use(authorize('SUPER_ADMIN'));

// ============================================
// HELPERS
// ============================================

/** Convierte "7d" | "30d" | "24h" a fecha de inicio. */
const rangoAFecha = (rango) => {
  const valor = parseInt(rango, 10) || 7;
  const unidad = String(rango || '7d').replace(/[0-9]/g, '') || 'd';

  const ms =
    unidad === 'h' ? valor * 3600000 :
    unidad === 'd' ? valor * 86400000 :
    unidad === 'm' ? valor * 30 * 86400000 :
    7 * 86400000;

  return new Date(Date.now() - ms);
};

/** Construye el filtro según los parámetros de la query. */
const construirFiltro = (q) => {
  const filtro = {};

  if (q.desde || q.rango) {
    filtro.fecha = { $gte: q.desde ? new Date(q.desde) : rangoAFecha(q.rango) };
  }

  if (q.hasta) {
    filtro.fecha = filtro.fecha || {};
    filtro.fecha.$lte = new Date(q.hasta);
  }

  if (q.categoria) filtro.categoria = q.categoria;
  if (q.resultado) filtro.resultado = q.resultado;
  if (q.metodo) filtro.metodo = q.metodo.toUpperCase();
  // ⚠️ Estos tres vienen del query string: se escapan para evitar ReDoS.
  //    En `ip` se permite el comodín '*' que el usuario usa para buscar
  //    rangos ("192.168.*"); tras escapar, solo ese '*' se conserva.
  if (q.usuario) {
    const rx = regexSeguroLimitado(q.usuario, 100);
    if (rx) filtro.usuarioEmail = rx;
  }
  if (q.ip) {
    // Se escapan todos los metacaracteres y después se recupera el comodín
    // '*', que el auditor usa para buscar rangos ("192.168.*").
    const patron = String(q.ip)
      .trim()
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');

    if (patron) {
      try {
        filtro.ipCompleta = new RegExp(patron, 'i');
      } catch {
        /* patrón inválido: se ignora el filtro en lugar de romper */
      }
    }
  }
  if (q.ruta) {
    const rx = regexSeguroLimitado(q.ruta, 200);
    if (rx) filtro.ruta = rx;
  }
  if (q.status) filtro.statusCode = Number(q.status);
  if (q.esBot !== undefined) filtro.esBot = q.esBot === 'true';
  if (q.autenticado !== undefined) filtro.autenticado = q.autenticado === 'true';

  return filtro;
};

/** Escapa un valor para CSV. */
const csvEscape = (v) => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  if (/[",\n\r;]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
};

// ============================================
// 1. CONSULTA DE LA BITÁCORA
// ============================================
/**
 * GET /api/sistema/auditoria?rango=7d&categoria=login&resultado=fallo
 *
 * Registros individuales con filtros.
 */
router.get('/', async (req, res) => {
  try {
    const filtro = construirFiltro(req.query);
    const limite = Math.min(Number(req.query.limite) || 100, 500);
    const pagina = Math.max(Number(req.query.pagina) || 1, 1);

    const [items, total] = await Promise.all([
      RegistroAcceso.find(filtro)
        .sort({ secuencia: -1 })
        .skip((pagina - 1) * limite)
        .limit(limite)
        .lean(),
      RegistroAcceso.countDocuments(filtro)
    ]);

    res.json({
      success: true,
      filtros: req.query,
      total,
      pagina,
      paginas: Math.ceil(total / limite),
      mostrados: items.length,
      registros: items.map((r) => ({
        id: r._id,
        fecha: r.fecha,
        fechaLegible: r.fechaLegible,
        // En la consulta general se muestra la IP enmascarada.
        // Para la completa usar /api/sistema/auditoria/detalle/:id
        ip: r.ip,
        origen: r.origen,
        metodo: r.metodo,
        ruta: r.ruta,
        statusCode: r.statusCode,
        categoria: r.categoria,
        resultado: r.resultado,
        usuarioEmail: r.usuarioEmail,
        usuarioRol: r.usuarioRol,
        autenticado: r.autenticado,
        navegador: r.navegador,
        sistemaOperativo: r.sistemaOperativo,
        esBot: r.esBot,
        duracionMs: r.duracionMs,
        secuencia: r.secuencia,
        hash: r.hash
      }))
    });
  } catch (error) {
    console.error('❌ [auditoria]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ============================================
// 2. DETALLE COMPLETO DE UN REGISTRO
// ============================================
/**
 * GET /api/sistema/auditoria/detalle/:id
 *
 * Todos los campos, incluida la IP completa y el User-Agent íntegro.
 */
router.get('/detalle/:id', async (req, res) => {
  try {
    const doc = await RegistroAcceso.findById(req.params.id).lean();

    if (!doc) {
      return res.status(404).json({ success: false, message: 'Registro no encontrado' });
    }

    res.json({ success: true, data: doc });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// ============================================
// 3. VERIFICACIÓN DE INTEGRIDAD
// ============================================
/**
 * GET /api/sistema/auditoria/verificar?limite=0
 *
 * Recalcula la cadena de hashes y reporta cualquier alteración.
 * Es la prueba de que la bitácora no fue manipulada.
 */
router.get('/verificar', async (req, res) => {
  try {
    const limite = Number(req.query.limite) || 0;
    const resultado = await verificarIntegridad(limite);

    res.json({
      success: true,
      verificadoEn: new Date().toISOString(),
      ...resultado
    });
  } catch (error) {
    console.error('❌ [auditoria/verificar]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ============================================
// 4. RESUMEN EJECUTIVO
// ============================================
/**
 * GET /api/sistema/auditoria/resumen?rango=30d
 *
 * Cifras agregadas para el informe.
 */
router.get('/resumen', async (req, res) => {
  try {
    const desde = rangoAFecha(req.query.rango || '30d');
    const filtro = { fecha: { $gte: desde } };

    const [porCategoria, porResultado, topUsuarios, topIPs, topRutas, total, autores] =
      await Promise.all([
        RegistroAcceso.aggregate([
          { $match: filtro },
          { $group: { _id: '$categoria', n: { $sum: 1 } } },
          { $sort: { n: -1 } }
        ]),
        RegistroAcceso.aggregate([
          { $match: filtro },
          { $group: { _id: '$resultado', n: { $sum: 1 } } },
          { $sort: { n: -1 } }
        ]),
        RegistroAcceso.aggregate([
          { $match: { ...filtro, usuarioEmail: { $ne: null } } },
          { $group: { _id: '$usuarioEmail', n: { $sum: 1 }, rol: { $first: '$usuarioRol' } } },
          { $sort: { n: -1 } },
          { $limit: 10 }
        ]),
        RegistroAcceso.aggregate([
          { $match: filtro },
          { $group: { _id: '$ip', n: { $sum: 1 } } },
          { $sort: { n: -1 } },
          { $limit: 10 }
        ]),
        RegistroAcceso.aggregate([
          { $match: filtro },
          { $group: { _id: '$ruta', n: { $sum: 1 } } },
          { $sort: { n: -1 } },
          { $limit: 10 }
        ]),
        RegistroAcceso.countDocuments(filtro),
        RegistroAcceso.distinct('usuarioEmail', { ...filtro, usuarioEmail: { $ne: null } })
      ]);

    const formatear = (arr, campo) =>
      arr.reduce((acc, x) => { acc[x._id || 'sin-dato'] = x.n; return acc; }, {});

    res.json({
      success: true,
      rango: req.query.rango || '30d',
      desde: desde.toISOString(),
      generadoEn: new Date().toISOString(),

      totales: {
        registros: total,
        usuariosDistintos: autores.length
      },

      porCategoria: formatear(porCategoria),
      porResultado: formatear(porResultado),

      topUsuarios: topUsuarios.map((u) => ({
        email: u._id,
        rol: u.rol,
        acciones: u.n
      })),

      topIPs: topIPs.map((i) => ({ ip: i._id, cantidad: i.n })),
      topRutas: topRutas.map((r) => ({ ruta: r._id, cantidad: r.n })),

      integridad: estado()
    });
  } catch (error) {
    console.error('❌ [auditoria/resumen]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ============================================
// 5. EXPORTACIÓN CSV
// ============================================
/**
 * GET /api/sistema/auditoria/exportar.csv?rango=30d
 *
 * Descarga la bitácora en CSV para entregar a contraloría.
 * Incluye la IP completa y el hash de integridad.
 */
router.get('/exportar.csv', async (req, res) => {
  try {
    const filtro = construirFiltro(req.query);

    const registros = await RegistroAcceso.find(filtro)
      .sort({ secuencia: 1 })
      .lean();

    const cabecera = [
      'Secuencia',
      'Fecha_Hora',
      'IP_Completa',
      'IP_Enmascarada',
      'IP_Forwarded',
      'Origen',
      'Usuario',
      'Rol',
      'Autenticado',
      'Metodo',
      'Ruta',
      'Query',
      'Status',
      'Categoria',
      'Resultado',
      'Mensaje',
      'Duracion_ms',
      'Navegador',
      'Sistema_Operativo',
      'Es_Bot',
      'User_Agent',
      'Hash',
      'Hash_Anterior'
    ];

    const lineas = [cabecera.join(',')];

    for (const r of registros) {
      lineas.push([
        r.secuencia,
        r.fecha ? new Date(r.fecha).toISOString() : '',
        csvEscape(r.ipCompleta),
        csvEscape(r.ip),
        csvEscape(r.ipForwarded),
        csvEscape(r.origen),
        csvEscape(r.usuarioEmail),
        csvEscape(r.usuarioRol),
        r.autenticado ? 'SI' : 'NO',
        csvEscape(r.metodo),
        csvEscape(r.ruta),
        csvEscape(r.query),
        r.statusCode,
        csvEscape(r.categoria),
        csvEscape(r.resultado),
        csvEscape(r.mensaje),
        r.duracionMs,
        csvEscape(r.navegador),
        csvEscape(r.sistemaOperativo),
        r.esBot ? 'SI' : 'NO',
        csvEscape(r.userAgent),
        csvEscape(r.hash),
        csvEscape(r.hashAnterior)
      ].join(','));
    }

    const fecha = new Date().toISOString().slice(0, 10);
    const nombre = `auditoria-senado-${fecha}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);

    // BOM para que Excel abra el CSV con acentos correctos
    res.send('\uFEFF' + lineas.join('\r\n'));
  } catch (error) {
    console.error('❌ [auditoria/exportar.csv]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ============================================
// 6. EXPORTACIÓN JSON
// ============================================
/**
 * GET /api/sistema/auditoria/exportar.json?rango=30d
 *
 * Mismo contenido que el CSV pero en JSON estructurado,
 * con metadatos del periodo y verificación de integridad.
 */
router.get('/exportar.json', async (req, res) => {
  try {
    const filtro = construirFiltro(req.query);
    const registros = await RegistroAcceso.find(filtro).sort({ secuencia: 1 }).lean();

    const integridad = await verificarIntegridad(0);

    const fecha = new Date().toISOString().slice(0, 10);
    const nombre = `auditoria-senado-${fecha}.json`;

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);

    res.send(JSON.stringify({
      metadatos: {
        sistema: 'Senado de Bolivia - API',
        generadoEn: new Date().toISOString(),
        filtros: req.query,
        totalRegistros: registros.length,
        verificadoEn: integridad.verificadoEn || null
      },
      integridad: {
        ok: integridad.ok,
        mensaje: integridad.mensaje,
        primeraSecuencia: integridad.primeraSecuencia,
        ultimaSecuencia: integridad.ultimaSecuencia,
        roturas: integridad.roturas
      },
      registros
    }, null, 2));
  } catch (error) {
    console.error('❌ [auditoria/exportar.json]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
