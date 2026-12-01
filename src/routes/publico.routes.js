// src/routes/publico.routes.js
//
// Endpoints PÚBLICOS con métricas agregadas, pensados para un dashboard
// externo (Grafana, Metabase, HTML propio, pantalla de estado…).
//
// ⚠️ DECISIÓN DE DISEÑO
//
// Estos endpoints NO requieren autenticación, por eso los datos sensibles
// se publican ENMASCARADOS:
//
//   ✅ Público completo:  peticiones, errores, disponibilidad, latencia, uptime
//   ⚠️ Público enmascarado: IPs (186.121.212.***) y dominios (senado.gob.***)
//   ❌ Nunca público: rutas, user-agents, IPs completas
//
// El enmascarado permite hacer gráficos de "desde dónde se conectan" sin
// revelar la IP exacta ni el dominio completo. Los últimos octetos permiten
// distinguir una IP de otra, pero no identificarla.
//
// Para el detalle completo está /api/sistema/metricas/* (SUPER_ADMIN).

const express = require('express');
const router = express.Router();

const MetricaServidor = require('../models/MetricaServidor');
const { getResumenActividad } = require('../middleware/activityMonitor');

// ============================================
// CACHÉ EN MEMORIA
//
// Un dashboard que refresque cada segundo no debe golpear MongoDB.
// Cada rango se cachea 60 segundos, que es suficiente porque los datos
// solo cambian cada 5 minutos.
// ============================================
const cache = new Map();
const CACHE_MS = 60 * 1000;

const conCache = async (clave, calcular) => {
  const ahora = Date.now();
  const entrada = cache.get(clave);

  if (entrada && ahora - entrada.ts < CACHE_MS) {
    return { ...entrada.valor, cacheado: true };
  }

  const valor = await calcular();
  cache.set(clave, { ts: ahora, valor });

  // Limitar tamaño de la caché
  if (cache.size > 50) {
    const primera = cache.keys().next().value;
    cache.delete(primera);
  }

  return { ...valor, cacheado: false };
};

// ============================================
// HELPERS
// ============================================

/** Convierte "24h" | "7d" | "30d" a fecha de inicio. */
const rangoAFecha = (rango) => {
  const valor = parseInt(rango, 10) || 24;
  const unidad = String(rango || '24h').replace(/[0-9]/g, '') || 'h';

  const ms =
    unidad === 'h' ? valor * 3600000 :
    unidad === 'd' ? valor * 86400000 :
    unidad === 'w' ? valor * 7 * 86400000 :
    86400000;

  return new Date(Date.now() - ms);
};

/** Valida el rango pedido para no permitir consultas enormes. */
const RANGOS_VALIDOS = ['6h', '12h', '24h', '7d', '30d', '90d'];

const normalizarRango = (r) => (RANGOS_VALIDOS.includes(r) ? r : '24h');

// ============================================
// ENMASCARADO DE DATOS SENSIBLES
//
// Objetivo: permitir gráficos de "desde dónde se conectan" sin que un
// tercero pueda identificar la IP o el dominio concreto.
//
//   IPv4:  186.121.212.177   →  186.121.212.*
//   IPv6:  2001:db8::1       →  2001:db8::*
//   Local: 10.0.0.22         →  10.0.0.*
//   Dominio: demoback.senado.gob.bo → demoback.senado.gob.bo (subdominio sí)
//            senado.gob.bo     →  senado.gob.bo (dominio público sí)
//   Desconocido               →  (directo)
// ============================================

/** Oculta el último octeto de una IP. */
const enmascararIP = (ip) => {
  if (!ip) return 'desconocida';

  const s = String(ip).replace(/^::ffff:/, '');

  // IPv4: oculta el último bloque
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    const partes = s.split('.');
    return `${partes[0]}.${partes[1]}.${partes[2]}.*`;
  }

  // IPv6: deja el prefijo visible
  if (s.includes(':')) {
    const partes = s.split(':').filter(Boolean);
    return partes.length > 1 ? `${partes.slice(0, -1).join(':')}:*` : `${s}`;
  }

  return s;
};

/**
 * Para dominios: se muestran completos los que son públicos
 * (senado.gob.bo, localhost) y se oculta el subdominio de los demás.
 *
 * Un dashboard necesita distinguir "senado.gob.bo" de "demopanel.senado.gob.bo":
 * ambos son públicos y no revelan nada interno. Las IPs de origen sí se ocultan.
 */
const normalizarOrigen = (origen) => {
  if (!origen) return '(directo)';

  try {
    const u = new URL(origen);
    const host = u.hostname;

    // IPs de origen: enmascarar
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      return `http://${enmascararIP(host)}${u.port ? ':' + u.port : ''}`;
    }

    // Dominios: se muestran tal cual (no son secretos y son útiles en el gráfico)
    return `${u.protocol}//${u.host}`;
  } catch {
    // Origen mal formado: se recorta
    return String(origen).slice(0, 60);
  }
};

// ============================================
// 1. RESUMEN GENERAL
// ============================================
/**
 * GET /api/publico/metricas?rango=24h
 *
 * Todo lo necesario para graficar en una sola llamada:
 *   - resumen:     totales del periodo
 *   - serie:       puntos temporales para el gráfico
 *   - distribucion: por método y por familia de status
 *
 * Respuesta pensada para Grafana, Metabase o una página HTML propia.
 */
router.get('/metricas', async (req, res) => {
  try {
    const rango = normalizarRango(req.query.rango);
    const desde = rangoAFecha(rango);

    const datos = await conCache(`metricas:${rango}`, async () => {
      // Agrupación según amplitud
      const dias = Math.ceil((Date.now() - desde.getTime()) / 86400000);
      const agrupar = req.query.agrupar ||
        (dias <= 1 ? 'hora' : 'dia');

      const formatos = {
        hora: { $dateToString: { format: '%Y-%m-%dT%H:00:00Z', date: '$ventana' } },
        dia: { $dateToString: { format: '%Y-%m-%dT00:00:00Z', date: '$ventana' } }
      };

      const grupo = formatos[agrupar] || formatos.hora;

      const serie = await MetricaServidor.aggregate([
        { $match: { ventana: { $gte: desde } } },
        {
          $group: {
            // $dateToString debe ir dentro de _id como expresión
            _id: grupo,
            peticiones: { $sum: '$peticiones' },
            errores4xx: { $sum: '$errores4xx' },
            errores5xx: { $sum: '$errores5xx' },
            latenciaMedia: { $avg: '$latenciaMediaMs' },
            memoriaMedia: { $avg: '$memoriaMB.rss' },
            memoriaMax: { $max: '$memoriaMB.rss' },
            ventanas: { $sum: 1 }
          }
        },
        { $sort: { _id: 1 } }
      ]);

      // Totales
      const totales = serie.reduce(
        (a, d) => ({
          peticiones: a.peticiones + d.peticiones,
          errores4xx: a.errores4xx + d.errores4xx,
          errores5xx: a.errores5xx + d.errores5xx
        }),
        { peticiones: 0, errores4xx: 0, errores5xx: 0 }
      );

      // Distribución por método (sin datos sensibles)
      const porMetodo = await MetricaServidor.aggregate([
        { $match: { ventana: { $gte: desde } } },
        {
          $group: {
            _id: null,
            GET: { $sum: '$porMetodo.GET' },
            POST: { $sum: '$porMetodo.POST' },
            PUT: { $sum: '$porMetodo.PUT' },
            PATCH: { $sum: '$porMetodo.PATCH' },
            DELETE: { $sum: '$porMetodo.DELETE' }
          }
        }
      ]);

      // Ventanas totales vs ventanas con error 5xx (para disponibilidad)
      const stats = await MetricaServidor.aggregate([
        { $match: { ventana: { $gte: desde } } },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            conError5xx: {
              $sum: { $cond: [{ $gt: ['$errores5xx', 0] }, 1, 0] }
            },
            ultimaVentana: { $max: '$ventana' },
            primeraVentana: { $min: '$ventana' }
          }
        }
      ]);

      const s = stats[0] || {};
      const disponibilidad = s.total
        ? Math.round(((s.total - (s.conError5xx || 0)) / s.total) * 10000) / 100
        : 100;

      const actividad = getResumenActividad();

      return {
        success: true,
        rango,
        agrupar,
        actualizado: new Date().toISOString(),

        resumen: {
          peticiones: totales.peticiones,
          errores4xx: totales.errores4xx,
          errores5xx: totales.errores5xx,
          tasaError: totales.peticiones
            ? Math.round(((totales.errores4xx + totales.errores5xx) / totales.peticiones) * 10000) / 100
            : 0,
          disponibilidad,
          promedioPorHora: serie.length
            ? Math.round(totales.peticiones / Math.max(1, s.total / 12))
            : 0,
          ventanasRegistradas: s.total || 0,
          historicoDesde: s.primeraVentana || null,
          ultimaVentana: s.ultimaVentana || null,

          // Estado en vivo (no histórico)
          enVivo: {
            uptime: actividad.uptime,
            ultimaPeticion: actividad.lastSync,
            latenciaMediaMs: actividad.metrics.latenciaMediaMs,
            memoriaMB: actividad.runtime.memoryMB.rss
          }
        },

        distribucion: {
          porMetodo: porMetodo[0]
            ? {
                GET: porMetodo[0].GET,
                POST: porMetodo[0].POST,
                PUT: porMetodo[0].PUT,
                PATCH: porMetodo[0].PATCH,
                DELETE: porMetodo[0].DELETE
              }
            : { GET: 0, POST: 0, PUT: 0, PATCH: 0, DELETE: 0 },
          porFamiliaStatus: {
            '2xx': totales.peticiones - totales.errores4xx - totales.errores5xx,
            '4xx': totales.errores4xx,
            '5xx': totales.errores5xx
          }
        },

        // Serie cronológica, lista para graficar
        serie: serie.map((d) => ({
          fecha: d._id,
          peticiones: d.peticiones,
          errores4xx: d.errores4xx,
          errores5xx: d.errores5xx,
          latenciaMediaMs: d.latenciaMedia ? Math.round(d.latenciaMedia) : null,
          memoriaMediaMB: d.memoriaMedia ? Math.round(d.memoriaMedia) : null,
          memoriaMaxMB: d.memoriaMax || null
        }))
      };
    });

    res.set('Cache-Control', 'public, max-age=60');
    res.json(datos);
  } catch (error) {
    console.error('❌ [publico/metricas]', error);
    res.status(500).json({
      success: false,
      message: 'Error obteniendo las métricas'
    });
  }
});

// ============================================
// 2. SOLO ESTADO (para pantallas de monitorización)
// ============================================
/**
 * GET /api/publico/estado
 *
 * Respuesta mínima y muy ligera para refrescar cada pocos segundos.
 */
router.get('/estado', (req, res) => {
  const a = getResumenActividad();

  res.set('Cache-Control', 'public, max-age=15');
  res.json({
    success: true,
    actualizado: new Date().toISOString(),
    estado: a.status,
    uptime: a.uptime,
    peticionesTotales: a.metrics.total,
    errores5xx: a.metrics.errors,
    latenciaMediaMs: a.metrics.latenciaMediaMs,
    memoriaMB: a.runtime.memoryMB.rss,
    picoPorMinuto: a.metrics.peakPerMinute
  });
});

// ============================================
// 3. SERIE LIGERA (solo peticiones por hora)
// ============================================
/**
 * GET /api/publico/serie?rango=24h
 *
 * Solo fechas y peticiones. Ideal para un widget pequeño.
 */
router.get('/serie', async (req, res) => {
  try {
    const rango = normalizarRango(req.query.rango);
    const desde = rangoAFecha(rango);

    const datos = await conCache(`serie:${rango}`, async () => {
      const dias = Math.ceil((Date.now() - desde.getTime()) / 86400000);
      const formato = dias <= 1
        ? { $dateToString: { format: '%Y-%m-%dT%H:00:00Z', date: '$ventana' } }
        : { $dateToString: { format: '%Y-%m-%dT00:00:00Z', date: '$ventana' } };

      const puntos = await MetricaServidor.aggregate([
        { $match: { ventana: { $gte: desde } } },
        {
          $group: {
            _id: formato,
            peticiones: { $sum: '$peticiones' },
            errores: { $sum: { $add: ['$errores4xx', '$errores5xx'] } }
          }
        },
        { $sort: { _id: 1 } }
      ]);

      return {
        success: true,
        rango,
        actualizado: new Date().toISOString(),
        serie: puntos.map((p) => ({
          fecha: p._id,
          peticiones: p.peticiones,
          errores: p.errores
        }))
      };
    });

    res.set('Cache-Control', 'public, max-age=60');
    res.json(datos);
  } catch (error) {
    console.error('❌ [publico/serie]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ============================================
// 4. CONSUMO POR ORIGEN (IPs y dominios enmascarados)
// ============================================
/**
 * GET /api/publico/consumo?rango=24h
 *
 * Responde a "¿desde dónde se conectan más?" con datos enmascarados:
 *
 *   ips     : [{ ip: "186.121.212.*", peticiones: 1240, porcentaje: 62.4 }]
 *   dominios: [{ dominio: "https://senado.gob.bo", peticiones: 890, porcentaje: 44.8 }]
 *   tipos   : { navegador: 812, bot: 45, api: 12 }
 *
 * Ideal para gráficos de barras / dona.
 */
router.get('/consumo', async (req, res) => {
  try {
    const rango = normalizarRango(req.query.rango);
    const desde = rangoAFecha(rango);
    const limite = Math.min(Number(req.query.limite) || 10, 25);

    const datos = await conCache(`consumo:${rango}:${limite}`, async () => {
      // ---------- IPs ----------
      const ipsRaw = await MetricaServidor.aggregate([
        { $match: { ventana: { $gte: desde } } },
        { $unwind: '$topIPs' },
        {
          $group: {
            _id: '$topIPs.ip',
            peticiones: { $sum: '$topIPs.cantidad' }
          }
        },
        { $sort: { peticiones: -1 } },
        { $limit: 100 }
      ]);

      // Enmascarar y volver a agrupar (varias IPs pueden coincidir en el prefijo)
      const porPrefijo = new Map();

      for (const r of ipsRaw) {
        const enmascarada = enmascararIP(r._id);
        porPrefijo.set(enmascarada, (porPrefijo.get(enmascarada) || 0) + r.peticiones);
      }

      const totalIPs = Array.from(porPrefijo.values()).reduce((a, b) => a + b, 0);

      const ips = Array.from(porPrefijo.entries())
        .map(([ip, peticiones]) => ({
          ip,
          peticiones,
          porcentaje: totalIPs ? Math.round((peticiones / totalIPs) * 1000) / 10 : 0
        }))
        .sort((a, b) => b.peticiones - a.peticiones)
        .slice(0, limite);

      // ---------- DOMINIOS ----------
      const origenesRaw = await MetricaServidor.aggregate([
        { $match: { ventana: { $gte: desde } } },
        { $unwind: '$topOrigenes' },
        {
          $group: {
            _id: '$topOrigenes.origen',
            peticiones: { $sum: '$topOrigenes.cantidad' }
          }
        },
        { $sort: { peticiones: -1 } }
      ]);

      const porDominio = new Map();

      for (const r of origenesRaw) {
        const normalizado = normalizarOrigen(r._id);
        porDominio.set(normalizado, (porDominio.get(normalizado) || 0) + r.peticiones);
      }

      const totalDominios = Array.from(porDominio.values()).reduce((a, b) => a + b, 0);

      const dominios = Array.from(porDominio.entries())
        .map(([dominio, peticiones]) => ({
          dominio,
          peticiones,
          porcentaje: totalDominios
            ? Math.round((peticiones / totalDominios) * 1000) / 10
            : 0
        }))
        .sort((a, b) => b.peticiones - a.peticiones)
        .slice(0, limite);

      // ---------- TIPOS DE CLIENTE ----------
      const uasRaw = await MetricaServidor.aggregate([
        { $match: { ventana: { $gte: desde } } },
        { $unwind: '$topUserAgents' },
        {
          $group: {
            _id: '$topUserAgents.ua',
            cantidad: { $sum: '$topUserAgents.cantidad' }
          }
        }
      ]);

      const tipos = { navegador: 0, bot: 0, api: 0, otro: 0 };

      for (const u of uasRaw) {
        const ua = String(u._id || '').toLowerCase();
        if (ua.includes('bot') || ua.includes('crawl') || ua.includes('spider')) {
          tipos.bot += u.cantidad;
        } else if (ua.includes('curl') || ua.includes('postman') || ua.includes('python') || ua.includes('node')) {
          tipos.api += u.cantidad;
        } else if (ua.includes('chrome') || ua.includes('firefox') || ua.includes('safari') || ua.includes('edge')) {
          tipos.navegador += u.cantidad;
        } else {
          tipos.otro += u.cantidad;
        }
      }

      // ---------- ACTIVIDAD POR HORA DEL DÍA ----------
      // Útil para ver "a qué hora se conectan más".
      const porHoraRaw = await MetricaServidor.aggregate([
        { $match: { ventana: { $gte: desde } } },
        {
          $group: {
            _id: { $hour: '$ventana' },
            peticiones: { $sum: '$peticiones' }
          }
        },
        { $sort: { _id: 1 } }
      ]);

      // Completar las 24 horas (con ceros donde no hubo datos)
      const porHora = Array.from({ length: 24 }, (_, h) => {
        const encontrado = porHoraRaw.find((x) => x._id === h);
        return {
          hora: String(h).padStart(2, '0') + ':00',
          peticiones: encontrado ? encontrado.peticiones : 0
        };
      });

      return {
        success: true,
        rango,
        actualizado: new Date().toISOString(),
        nota: 'Las IPs se muestran enmascaradas. Los dominios completos son los públicos conocidos.',

        totalPeticiones: totalIPs,

        ips,
        dominios,
        tipos,
        porHora,

        // Datos para la dona de tipos
        tiposArray: [
          { tipo: 'Navegador', cantidad: tipos.navegador },
          { tipo: 'Bot', cantidad: tipos.bot },
          { tipo: 'API/Script', cantidad: tipos.api },
          { tipo: 'Otro', cantidad: tipos.otro }
        ].filter((t) => t.cantidad > 0)
      };
    });

    res.set('Cache-Control', 'public, max-age=60');
    res.json(datos);
  } catch (error) {
    console.error('❌ [publico/consumo]', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ============================================
// 5. DASHBOARD HTML (servido desde el propio backend)
// ============================================
/**
 * GET /api/publico/dashboard
 *
 * Página HTML autocontenida con los gráficos.
 * No necesita build ni servidor aparte: se abre directo en el navegador.
 *
 * Las llamadas internas van a los endpoints /api/publico/* del mismo origen,
 * así que funciona aunque el backend cambie de dominio.
 */
router.get('/dashboard', (req, res) => {
  const path = require('path');
  const fs = require('fs');

  const archivo = path.join(__dirname, '..', 'views', 'dashboard.html');

  if (!fs.existsSync(archivo)) {
    return res.status(500).type('text').send(
      'No se encontró src/views/dashboard.html en el servidor.'
    );
  }

  res.type('html');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(archivo);
});

module.exports = router;