// src/middleware/activityMonitor.js
//
// Registra la actividad del API para exponerla en /api/health y en
// /api/sistema/actividad.
//
// Qué recoge:
//   - Marcas de tiempo: última petición, último acceso con token, última
//     escritura, último error 5xx.
//   - Contadores: totales, autenticadas, errores, por método HTTP.
//   - Rutas más solicitadas (top 10, sin query string).
//   - Pico de peticiones por minuto.
//   - Orígenes (CORS) que más consultan.
//
// Qué NO recoge:
//   - IPs concretas (se guardan solo agregados y solo para el panel privado).
//   - Bodies, headers de autorización ni contraseñas.

// ============================================
// ESTADO EN MEMORIA
// ============================================
const estado = {
  // Marcas de tiempo
  ultimaPeticion: null,
  ultimoAccesoAutenticado: null,
  ultimaEscritura: null,
  ultimoError: null,
  arranque: new Date().toISOString(),

  // Contadores simples
  totalPeticiones: 0,
  peticionesAutenticadas: 0,
  errores: 0,
  errores4xx: 0,

  // Desglose
  porMetodo: { GET: 0, POST: 0, PUT: 0, PATCH: 0, DELETE: 0, otro: 0 },
  porStatus: {}, // { "200": 1234, "404": 12, ... }
  rutas: {}, // { "/api/pleno-camaral/publico": 321 }
  origenes: {}, // { "https://senado.gob.bo": 500 }

  // Bucket por minuto para calcular el pico
  minutoActual: { clave: null, cantidad: 0 },
  picoPorMinuto: 0,
  picoPorMinutoHora: null
};

// Rutas que NO cuentan como actividad (evitan auto-renovarse)
const RUTAS_IGNORADAS = ['/api/health', '/favicon.ico', '/robots.txt'];

const debeIgnorar = (req) =>
  RUTAS_IGNORADAS.some((r) => req.path === r || req.path.startsWith(r + '/'));

/** Clave de minuto actual: "2026-11-28T15:07" */
const claveMinuto = () => new Date().toISOString().slice(0, 16);

/** Incrementa un contador en un objeto, limitando el tamaño del mapa. */
const incrementar = (obj, clave, maxClaves = 200) => {
  obj[clave] = (obj[clave] || 0) + 1;

  // Evitar crecimiento ilimitado: si hay demasiadas claves, se descartan
  // las que tengan menor cuenta.
  const claves = Object.keys(obj);
  if (claves.length > maxClaves) {
    claves
      .sort((a, b) => obj[a] - obj[b])
      .slice(0, claves.length - maxClaves)
      .forEach((k) => delete obj[k]);
  }
};

/**
 * Middleware: registra cada petición.
 */
const activityMonitor = (req, res, next) => {
  if (debeIgnorar(req)) return next();

  const ahora = new Date().toISOString();

  // --- Marcas de tiempo ---
  estado.ultimaPeticion = ahora;
  estado.totalPeticiones += 1;

  // --- Bucket por minuto / pico ---
  const min = claveMinuto();
  if (estado.minutoActual.clave !== min) {
    estado.minutoActual = { clave: min, cantidad: 0 };
  }
  estado.minutoActual.cantidad += 1;

  if (estado.minutoActual.cantidad > estado.picoPorMinuto) {
    estado.picoPorMinuto = estado.minutoActual.cantidad;
    estado.picoPorMinutoHora = min;
  }

  // --- Método ---
  const metodo = req.method.toUpperCase();
  if (estado.porMetodo[metodo] !== undefined) {
    estado.porMetodo[metodo] += 1;
  } else {
    estado.porMetodo.otro += 1;
  }

  // --- Acceso autenticado ---
  const tieneToken =
    typeof req.headers.authorization === 'string' &&
    req.headers.authorization.startsWith('Bearer ');

  if (tieneToken) {
    estado.ultimoAccesoAutenticado = ahora;
    estado.peticionesAutenticadas += 1;
  }

  // --- Origen (CORS) ---
  const origen = req.headers.origin || req.headers.referer;
  if (origen) {
    try {
      incrementar(estado.origenes, new URL(origen).origin, 50);
    } catch {
      incrementar(estado.origenes, String(origen).slice(0, 60), 50);
    }
  }

  // --- Ruta (sin query string para no fragmentar) ---
  const ruta = (req.baseUrl || '') + (req.path || '');
  if (ruta) incrementar(estado.rutas, ruta.slice(0, 120), 200);

  // --- Al terminar la respuesta ---
  res.on('finish', () => {
    const status = res.statusCode;

    incrementar(estado.porStatus, String(status), 60);

    const esEscritura = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    if (esEscritura && status >= 200 && status < 300) {
      estado.ultimaEscritura = new Date().toISOString();
    }

    if (status >= 500) {
      estado.errores += 1;
      estado.ultimoError = new Date().toISOString();
    } else if (status >= 400) {
      estado.errores4xx += 1;
    }
  });

  next();
};

/** Devuelve el top N de un mapa de contadores. */
const top = (obj, n = 10) =>
  Object.entries(obj)
    .map(([clave, valor]) => ({ clave, valor }))
    .sort((a, b) => b.valor - a.valor)
    .slice(0, n);

/**
 * Resumen para /api/health (público).
 *
 * Nombres neutros a propósito. NO incluye IPs ni rutas sensibles:
 * solo agregados que no ayudan a un atacante.
 */
const getResumenActividad = () => {
  const uptimeSeg = Math.floor(process.uptime());
  const dias = Math.floor(uptimeSeg / 86400);
  const horas = Math.floor((uptimeSeg % 86400) / 3600);
  const minutos = Math.floor((uptimeSeg % 3600) / 60);
  const segundos = uptimeSeg % 60;

  const memoria = process.memoryUsage();
  const aMB = (b) => Math.round(b / 1024 / 1024);

  return {
    // --- Identidad del servicio ---
    status: 'operational',
    service: 'senado-api',
    version: require('../../package.json').version || '1.0.0',

    // --- Tiempo ---
    serverTime: new Date().toISOString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    startedAt: estado.arranque,
    uptime: `${dias}d ${horas}h ${minutos}m ${segundos}s`,
    uptimeSegundos: uptimeSeg,

    // --- Actividad (nombres neutros) ---
    lastSync: estado.ultimaPeticion,
    lastAuth: estado.ultimoAccesoAutenticado,
    lastWrite: estado.ultimaEscritura,
    lastError: estado.ultimoError,

    // --- Contadores ---
    metrics: {
      total: estado.totalPeticiones,
      auth: estado.peticionesAutenticadas,
      errors: estado.errores,
      errors4xx: estado.errores4xx,
      peakPerMinute: estado.picoPorMinuto,
      peakAt: estado.picoPorMinutoHora
    },

    // --- Desglose por método ---
    byMethod: { ...estado.porMetodo },

    // --- Estado del proceso ---
    runtime: {
      node: process.version,
      platform: process.platform,
      pid: process.pid,
      memoryMB: {
        rss: aMB(memoria.rss),
        heapUsed: aMB(memoria.heapUsed),
        heapTotal: aMB(memoria.heapTotal)
      }
    }
  };
};

/**
 * Detalle ampliado para /api/sistema/actividad (solo SUPER_ADMIN).
 * Aquí sí se incluyen rutas y orígenes.
 */
const getDetalleActividad = () => {
  return {
    ...getResumenActividad(),
    topRoutes: top(estado.rutas, 15),
    topOrigins: top(estado.origenes, 10),
    byStatus: top(estado.porStatus, 15)
  };
};

/** Reinicia los contadores (útil tras un despliegue o mantenimiento). */
const reiniciarContadores = () => {
  estado.ultimaPeticion = null;
  estado.ultimoAccesoAutenticado = null;
  estado.ultimaEscritura = null;
  estado.ultimoError = null;
  estado.arranque = new Date().toISOString();
  estado.totalPeticiones = 0;
  estado.peticionesAutenticadas = 0;
  estado.errores = 0;
  estado.errores4xx = 0;
  estado.porMetodo = { GET: 0, POST: 0, PUT: 0, PATCH: 0, DELETE: 0, otro: 0 };
  estado.porStatus = {};
  estado.rutas = {};
  estado.origenes = {};
  estado.minutoActual = { clave: null, cantidad: 0 };
  estado.picoPorMinuto = 0;
  estado.picoPorMinutoHora = null;
};

module.exports = {
  activityMonitor,
  getResumenActividad,
  getDetalleActividad,
  reiniciarContadores,
  estado
};
