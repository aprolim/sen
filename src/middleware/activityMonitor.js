// src/middleware/activityMonitor.js
//
// Registra la actividad del API para exponerla en /api/health y para que
// el colector la persista cada 5 minutos en MongoDB.
//
// Qué recoge por petición:
//   - Marca de tiempo, método, ruta, status
//   - IP del cliente (y X-Forwarded-For)
//   - Origen (CORS) y referer
//   - User-Agent agrupado por navegador/sistema
//   - Duración de la respuesta
//
// Qué NO recoge:
//   - Bodies, contraseñas ni tokens.
//
// Los mapas tienen límite de tamaño para evitar fugas de memoria.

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

  // Contadores
  totalPeticiones: 0,
  peticionesAutenticadas: 0,
  errores: 0,
  errores4xx: 0,

  // Desglose
  porMetodo: { GET: 0, POST: 0, PUT: 0, PATCH: 0, DELETE: 0, otro: 0 },
  porStatus: {},
  rutas: {},
  origenes: {},
  ips: {},
  userAgents: {},

  // Latencia
  latencias: [],
  latenciaMax: 0,

  // Bucket por minuto
  minutoActual: { clave: null, cantidad: 0 },
  picoPorMinuto: 0,
  picoPorMinutoHora: null
};

const MAX_LATENCIAS = 500;

const RUTAS_IGNORADAS = ['/api/health', '/favicon.ico', '/robots.txt'];

const debeIgnorar = (req) =>
  RUTAS_IGNORADAS.some((r) => req.path === r || req.path.startsWith(r + '/'));

const claveMinuto = () => new Date().toISOString().slice(0, 16);

/** Incrementa un contador limitando el número de claves. */
const incrementar = (obj, clave, maxClaves = 200) => {
  if (!clave) return;
  obj[clave] = (obj[clave] || 0) + 1;

  const claves = Object.keys(obj);
  if (claves.length > maxClaves) {
    claves
      .sort((a, b) => obj[a] - obj[b])
      .slice(0, claves.length - maxClaves)
      .forEach((k) => delete obj[k]);
  }
};

/** Quita el prefijo IPv6 de una IPv4 mapeada (::ffff:1.2.3.4). */
const normalizarIP = (ip) => {
  if (!ip) return null;
  return String(ip).replace(/^::ffff:/, '');
};

/** Agrupa el User-Agent en "Navegador / Sistema". */
const acortarUA = (ua) => {
  if (!ua) return 'desconocido';

  const s = String(ua);

  const navegador =
    /Edg\//.test(s) ? 'Edge' :
    /OPR\/|Opera/.test(s) ? 'Opera' :
    /Firefox\//.test(s) ? 'Firefox' :
    /Chrome\//.test(s) ? 'Chrome' :
    /Safari\//.test(s) ? 'Safari' :
    /curl\//.test(s) ? 'curl' :
    /PostmanRuntime/.test(s) ? 'Postman' :
    /bot|crawl|spider|slurp|scan/i.test(s) ? 'Bot' :
    'Otro';

  const sistema =
    /Windows/.test(s) ? 'Windows' :
    /Android/.test(s) ? 'Android' :
    /iPhone|iPad/.test(s) ? 'iOS' :
    /Mac OS X/.test(s) ? 'macOS' :
    /Linux/.test(s) ? 'Linux' :
    'otro';

  return `${navegador} / ${sistema}`;
};

/**
 * Middleware: registra cada petición.
 */
const activityMonitor = (req, res, next) => {
  if (debeIgnorar(req)) return next();

  const inicio = Date.now();
  const ahora = new Date().toISOString();

  estado.ultimaPeticion = ahora;
  estado.totalPeticiones += 1;

  // Pico por minuto
  const min = claveMinuto();
  if (estado.minutoActual.clave !== min) {
    estado.minutoActual = { clave: min, cantidad: 0 };
  }
  estado.minutoActual.cantidad += 1;

  if (estado.minutoActual.cantidad > estado.picoPorMinuto) {
    estado.picoPorMinuto = estado.minutoActual.cantidad;
    estado.picoPorMinutoHora = min;
  }

  // Método
  const metodo = (req.method || 'GET').toUpperCase();
  if (estado.porMetodo[metodo] !== undefined) {
    estado.porMetodo[metodo] += 1;
  } else {
    estado.porMetodo.otro += 1;
  }

  // Autenticación
  const tieneToken =
    typeof req.headers.authorization === 'string' &&
    req.headers.authorization.startsWith('Bearer ');

  if (tieneToken) {
    estado.ultimoAccesoAutenticado = ahora;
    estado.peticionesAutenticadas += 1;
  }

  // IP
  const ip = normalizarIP(
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.ip ||
    req.socket?.remoteAddress
  );

  if (ip) incrementar(estado.ips, ip, 300);

  // Origen / Referer
  const origen = req.headers.origin || req.headers.referer;
  if (origen) {
    try {
      incrementar(estado.origenes, new URL(origen).origin, 50);
    } catch {
      incrementar(estado.origenes, String(origen).slice(0, 80), 50);
    }
  }

  // User-Agent agrupado
  incrementar(estado.userAgents, acortarUA(req.headers['user-agent']), 20);

  // Ruta sin query string
  const ruta = (req.baseUrl || '') + (req.path || '');
  if (ruta) incrementar(estado.rutas, ruta.slice(0, 120), 200);

  // Al terminar
  res.on('finish', () => {
    const status = res.statusCode;
    const duracion = Date.now() - inicio;

    incrementar(estado.porStatus, String(status), 60);

    estado.latencias.push(duracion);
    if (estado.latencias.length > MAX_LATENCIAS) estado.latencias.shift();
    if (duracion > estado.latenciaMax) estado.latenciaMax = duracion;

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

/** Top N de un mapa de contadores. */
const top = (obj, n = 10) =>
  Object.entries(obj)
    .map(([clave, valor]) => ({ clave, valor }))
    .sort((a, b) => b.valor - a.valor)
    .slice(0, n);

const latenciaPromedio = () => {
  if (estado.latencias.length === 0) return null;
  const suma = estado.latencias.reduce((a, b) => a + b, 0);
  return Math.round(suma / estado.latencias.length);
};

/**
 * Resumen para /api/health (público).
 * Sin IPs, sin rutas, sin orígenes.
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
    status: 'operational',
    service: 'senado-api',
    version: require('../../package.json').version || '1.0.0',

    serverTime: new Date().toISOString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    startedAt: estado.arranque,
    uptime: `${dias}d ${horas}h ${minutos}m ${segundos}s`,
    uptimeSegundos: uptimeSeg,

    lastSync: estado.ultimaPeticion,
    lastAuth: estado.ultimoAccesoAutenticado,
    lastWrite: estado.ultimaEscritura,
    lastError: estado.ultimoError,

    metrics: {
      total: estado.totalPeticiones,
      auth: estado.peticionesAutenticadas,
      errors: estado.errores,
      errors4xx: estado.errores4xx,
      peakPerMinute: estado.picoPorMinuto,
      peakAt: estado.picoPorMinutoHora,
      latenciaMediaMs: latenciaPromedio(),
      latenciaMaxMs: estado.latenciaMax || null
    },

    byMethod: { ...estado.porMetodo },

    // Nota: se omite deliberadamente `pid`, `platform` y `node version`.
    // Un endpoint público no debe revelar la versión exacta de Node: un
    // atacante sabría qué vulnerabilidades aplicar. Esos datos siguen
    // disponibles en /api/sistema/actividad (SUPER_ADMIN).
    runtime: {
      memoryMB: {
        rss: aMB(memoria.rss),
        heapUsed: aMB(memoria.heapUsed),
        heapTotal: aMB(memoria.heapTotal)
      }
    }
  };
};

/**
 * Detalle ampliado para /api/sistema/actividad (SUPER_ADMIN).
 *
 * Aquí SÍ se incluyen datos que no van en el health público:
 * versiones del runtime, PID, rutas, orígenes, IPs y user-agents.
 */
const getDetalleActividad = () => {
  const memoria = process.memoryUsage();

  return {
    ...getResumenActividad(),

    // Datos de infraestructura: solo para administradores
    infraestructura: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      pid: process.pid,
      memoriaDetalle: {
        rssMB: Math.round(memoria.rss / 1024 / 1024),
        heapUsedMB: Math.round(memoria.heapUsed / 1024 / 1024),
        heapTotalMB: Math.round(memoria.heapTotal / 1024 / 1024),
        externalMB: Math.round(memoria.external / 1024 / 1024)
      },
      baseDeDatos: (() => {
        try {
          const mongoose = require('mongoose');
          return {
            conectado: mongoose.connection.readyState === 1,
            host: mongoose.connection.host || null,
            puerto: mongoose.connection.port || null,
            nombre: mongoose.connection.name || null
          };
        } catch {
          return null;
        }
      })()
    },

    topRoutes: top(estado.rutas, 15),
    topOrigins: top(estado.origenes, 10),
    topIPs: top(estado.ips, 10),
    topUserAgents: top(estado.userAgents, 5),
    byStatus: top(estado.porStatus, 15)
  };
};

/** Reinicia los contadores. */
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
  estado.ips = {};
  estado.userAgents = {};
  estado.latencias = [];
  estado.latenciaMax = 0;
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
