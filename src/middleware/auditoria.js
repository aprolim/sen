// src/middleware/auditoria.js
//
// Bitácora de auditoría formal con cadena de hashes verificable.
//
// REGISTRA:
//   - Autenticaciones (éxito y fallo)
//   - Escrituras (POST/PUT/PATCH/DELETE)
//   - Errores 4xx y 5xx
//   - Accesos a rutas de administración
//
// NO REGISTRA:
//   - GET públicos exitosos (van a las métricas agregadas)
//
// INTEGRIDAD:
//   Cada registro encadena el hash del anterior:
//     hash = sha256(hashAnterior + datosDelRegistro)
//   Si alguien altera o borra un registro, la verificación lo detecta.

const crypto = require('crypto');

const { RegistroAcceso } = require('../models/RegistroAcceso');

// ============================================
// ESTADO DE LA CADENA
// ============================================
let ultimoHash = null;
let ultimaSecuencia = 0;
let inicializado = false;

// Cola para serializar las escrituras y no romper la cadena
let cola = Promise.resolve();

// Rutas que siempre se auditan
const RUTAS_ADMIN = [
  '/api/auth',
  '/api/users',
  '/api/sistema',
  '/api/legislativos',
  '/api/auditoria',
  '/api/marco-normativo',
  '/api/pleno-camaral'
];

// Rutas que nunca generan registro extra (ya son públicas y masivas)
const RUTAS_EXCLUIDAS = [
  '/api/health',
  '/api/publico',
  '/favicon.ico',
  '/robots.txt'
];

// ============================================
// HELPERS
// ============================================

/** Quita el prefijo IPv6 de una IPv4 mapeada. */
const normalizarIP = (ip) => {
  if (!ip) return 'desconocida';
  return String(ip).replace(/^::ffff:/, '');
};

/** Enmascara el último octeto: 186.121.212.177 → 186.121.212.* */
const enmascararIP = (ip) => {
  const s = normalizarIP(ip);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    const p = s.split('.');
    return `${p[0]}.${p[1]}.${p[2]}.*`;
  }
  if (s.includes(':')) {
    const p = s.split(':').filter(Boolean);
    return p.length > 1 ? `${p.slice(0, -1).join(':')}:*` : s;
  }
  return s;
};

/** Detecta navegador y sistema operativo del User-Agent. */
const analizarUA = (ua) => {
  if (!ua) return { navegador: 'desconocido', sistemaOperativo: 'desconocido', esBot: false };

  const s = String(ua);

  const esBot = /bot|crawl|spider|slurp|scrap|scan|headless|phantom/i.test(s);

  let navegador = 'Otro';
  if (/Edg\//.test(s)) navegador = 'Edge';
  else if (/OPR\/|Opera/.test(s)) navegador = 'Opera';
  else if (/Firefox\//.test(s)) navegador = 'Firefox';
  else if (/Chrome\//.test(s)) navegador = 'Chrome';
  else if (/Safari\//.test(s)) navegador = 'Safari';
  else if (/curl\//.test(s)) navegador = 'curl';
  else if (/Wget\//.test(s)) navegador = 'Wget';
  else if (/PostmanRuntime/.test(s)) navegador = 'Postman';
  else if (/python-requests|python\//i.test(s)) navegador = 'Python';
  else if (/node-fetch|axios|node\//i.test(s)) navegador = 'Node';
  else if (esBot) navegador = 'Bot';

  let sistemaOperativo = 'otro';
  if (/Windows NT/.test(s)) sistemaOperativo = 'Windows';
  else if (/Android/.test(s)) sistemaOperativo = 'Android';
  else if (/iPhone|iPad|iPod/.test(s)) sistemaOperativo = 'iOS';
  else if (/Mac OS X|Macintosh/.test(s)) sistemaOperativo = 'macOS';
  else if (/Linux/.test(s)) sistemaOperativo = 'Linux';

  return { navegador, sistemaOperativo, esBot };
};

/** Determina la categoría del registro según método, ruta y status. */
const clasificar = (metodo, ruta, status) => {
  if (ruta.startsWith('/api/auth')) {
    return { categoria: 'login', resultado: status < 400 ? 'exito' : 'fallo' };
  }

  if (status >= 500) return { categoria: 'error-servidor', resultado: 'error' };
  if (status === 401 || status === 403) return { categoria: 'error-cliente', resultado: 'denegado' };
  if (status >= 400) return { categoria: 'error-cliente', resultado: 'fallo' };

  if (RUTAS_ADMIN.some((r) => ruta.startsWith(r))) {
    return { categoria: 'administracion', resultado: 'exito' };
  }

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(metodo)) {
    return { categoria: 'escritura', resultado: 'exito' };
  }

  return { categoria: 'lectura', resultado: 'exito' };
};

/**
 * Decide si una petición debe registrarse.
 * Evita llenar la bitácora con GET públicos masivos.
 */
const debeRegistrar = (metodo, ruta, status, autenticado) => {
  if (RUTAS_EXCLUIDAS.some((r) => ruta.startsWith(r))) return false;

  // Autenticadas: siempre
  if (autenticado) return true;

  // Login: siempre
  if (ruta.startsWith('/api/auth')) return true;

  // Errores: siempre
  if (status >= 400) return true;

  // Escrituras: siempre
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(metodo)) return true;

  // Rutas de administración
  if (RUTAS_ADMIN.some((r) => ruta.startsWith(r))) return true;

  // El resto (GET públicos) solo va a métricas agregadas
  return false;
};

/**
 * Inicializa la cadena leyendo el último registro existente.
 * Se llama al arrancar el servidor y tras un error de escritura.
 */
const inicializarCadena = async () => {
  if (inicializado) return;

  try {
    const ultimo = await RegistroAcceso.findOne()
      .sort({ secuencia: -1 })
      .select('hash secuencia')
      .lean();

    if (ultimo) {
      ultimoHash = ultimo.hash;
      ultimaSecuencia = ultimo.secuencia;
    } else {
      // Génesis: primer registro de la cadena
      ultimoHash = 'GENESIS';
      ultimaSecuencia = 0;
    }

    inicializado = true;
  } catch (error) {
    // Si MongoDB no está listo, se reintenta en el próximo registro
    console.warn('⚠️  [auditoria] No se pudo inicializar la cadena:', error.message);
  }
};

/** Calcula el hash encadenado. */
const calcularHash = (datos, hashAnterior) => {
  return crypto
    .createHash('sha256')
    .update(`${hashAnterior}|${datos}`)
    .digest('hex');
};

/**
 * Escribe un registro respetando la cadena.
 * Se serializa con una cola para evitar condiciones de carrera.
 */
const escribirRegistro = (datos) => {
  cola = cola.then(async () => {
    try {
      if (!inicializado) await inicializarCadena();

      const secuencia = ultimaSecuencia + 1;
      const baseHash = `${secuencia}|${datos.fecha.toISOString()}|${datos.ip}|${datos.metodo}|${datos.ruta}|${datos.query || ''}|${datos.statusCode}|${datos.categoria}|${datos.resultado}|${datos.usuarioEmail || ''}|${datos.origen || ''}|${datos.userAgent || ''}`;

      const hash = calcularHash(baseHash, ultimoHash || 'GENESIS');

      await RegistroAcceso.create({
        ...datos,
        secuencia,
        hashAnterior: ultimoHash || 'GENESIS',
        hash
      });

      ultimoHash = hash;
      ultimaSecuencia = secuencia;
    } catch (error) {
      console.error('❌ [auditoria] No se pudo escribir el registro:', error.message);
      // Forzar reinicialización en el próximo intento
      inicializado = false;
    }
  });

  return cola;
};

// ============================================
// MIDDLEWARE
// ============================================

/**
 * Middleware de auditoría. Se registra en app.js.
 *
 * Adjunta req.usuario para que el gateway pueda leer la identidad
 * ya resuelta por el middleware de autenticación.
 */
const auditoria = (req, res, next) => {
  const inicio = Date.now();

  res.on('finish', () => {
    try {
      const status = res.statusCode;
      const ruta = (req.baseUrl || '') + (req.path || '');
      const metodo = (req.method || 'GET').toUpperCase();

      // Identidad: la pone el middleware de auth en req.user
      const user = req.user || null;
      const autenticado = Boolean(user);

      if (!debeRegistrar(metodo, ruta, status, autenticado)) return;

      const ipRaw =
        (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
        req.ip ||
        req.socket?.remoteAddress;

      const ipCompleta = normalizarIP(ipRaw);
      const ua = req.headers['user-agent'] || null;
      const analisisUA = analizarUA(ua);
      const clasificacion = clasificar(metodo, ruta, status);

      const fecha = new Date();

      // Mensaje amigable del error (sin datos internos)
      let mensaje = null;
      if (status >= 400) {
        const mensajes = {
          400: 'Petición inválida',
          401: 'No autenticado',
          403: 'Sin permisos',
          404: 'Recurso no encontrado',
          409: 'Conflicto de datos',
          413: 'Archivo demasiado grande',
          429: 'Demasiadas peticiones',
          500: 'Error interno del servidor',
          502: 'Servicio no disponible',
          503: 'Servicio temporalmente no disponible'
        };
        mensaje = mensajes[status] || `Error HTTP ${status}`;
      }

      escribirRegistro({
        fecha,
        fechaLegible: fecha.toLocaleString('es-BO', { timeZone: process.env.TZ || 'America/La_Paz' }),

        // IP enmascarada (para reportes) y completa (para auditoría)
        ip: enmascararIP(ipCompleta),
        ipCompleta,
        ipForwarded: req.headers['x-forwarded-for'] || null,

        origen: req.headers.origin || req.headers.referer || null,
        userAgent: ua,
        navegador: analisisUA.navegador,
        sistemaOperativo: analisisUA.sistemaOperativo,
        esBot: analisisUA.esBot,

        autenticado,
        usuarioId: user?._id || null,
        usuarioEmail: user?.email || null,
        usuarioRol: user?.role || null,

        metodo,
        ruta,
        rutaCompleta: req.originalUrl || ruta,
        query: Object.keys(req.query || {}).length
          ? JSON.stringify(req.query).slice(0, 500)
          : null,
        statusCode: status,
        duracionMs: Date.now() - inicio,

        peticionBytes: Number(req.headers['content-length']) || null,
        respuestaBytes: res.getHeader('content-length')
          ? Number(res.getHeader('content-length'))
          : null,

        categoria: clasificacion.categoria,
        resultado: clasificacion.resultado,
        mensaje,

        conToken:
          typeof req.headers.authorization === 'string' &&
          req.headers.authorization.startsWith('Bearer '),
        bloqueadoPorRateLimit: status === 429,

        requestId: req.id || null
      });
    } catch (error) {
      // La auditoría nunca debe tumbar la petición
      console.error('❌ [auditoria] Error preparando el registro:', error.message);
    }
  });

  next();
};

// ============================================
// VERIFICACIÓN DE INTEGRIDAD
// ============================================

/**
 * Verifica que la cadena de hashes no haya sido alterada.
 *
 * Recorre los registros en orden y recalcula cada hash.
 * Si un registro fue modificado o eliminado, la cadena se rompe.
 *
 * @param {number} limite  Máximo de registros a verificar (0 = todos)
 */
const verificarIntegridad = async (limite = 0) => {
  const RegistroAccesoModel = require('../models/RegistroAcceso');

  const filtro = limite > 0 ? { limiter: limite } : {};

  const registros = await RegistroAccesoModel.find({})
    .sort({ secuencia: 1 })
    .select('secuencia hash hashAnterior fecha ip metodo ruta query statusCode categoria resultado usuarioEmail origen userAgent')
    .limit(limite > 0 ? limite : 0)
    .lean();

  if (registros.length === 0) {
    return {
      ok: true,
      total: 0,
      mensaje: 'No hay registros en la bitácora'
    };
  }

  const roturas = [];
  let hashEsperado = 'GENESIS';
  let secuenciaEsperada = 1;

  for (const r of registros) {
    // La secuencia debe ser consecutiva
    if (r.secuencia !== secuenciaEsperada) {
      roturas.push({
        secuencia: r.secuencia,
        tipo: 'hueco',
        detalle: `Se esperaba la secuencia ${secuenciaEsperada} y se encontró ${r.secuencia}. Faltan registros.`
      });
    }

    // El hashAnterior debe coincidir con el hash del registro previo
    if (r.hashAnterior !== hashEsperado) {
      roturas.push({
        secuencia: r.secuencia,
        tipo: 'enlace-roto',
        detalle: 'El hashAnterior no coincide con el hash del registro previo.'
      });
    }

    // Recalcular el hash
    const baseHash = [
      r.secuencia,
      r.fecha ? new Date(r.fecha).toISOString() : '',
      r.ip,
      r.metodo,
      r.ruta,
      r.query || '',
      r.statusCode,
      r.categoria,
      r.resultado,
      r.usuarioEmail || '',
      r.origen || '',
      r.userAgent || ''
    ].join('|');

    const recalculado = calcularHash(baseHash, r.hashAnterior);

    if (recalculado !== r.hash) {
      roturas.push({
        secuencia: r.secuencia,
        tipo: 'contenido-alterado',
        detalle: 'El registro fue modificado después de escribirse.'
      });
    }

    hashEsperado = r.hash;
    secuenciaEsperada = r.secuencia + 1;
  }

  return {
    ok: roturas.length === 0,
    total: registros.length,
    primeraSecuencia: registros[0].secuencia,
    ultimaSecuencia: registros[registros.length - 1].secuencia,
    roturas: roturas.slice(0, 50),
    totalRoturas: roturas.length,
    mensaje: roturas.length === 0
      ? 'La bitácora es íntegra: ningún registro fue alterado ni eliminado.'
      : `Se detectaron ${roturas.length} problema(s) de integridad.`
  };
};

/** Estado interno (para diagnósticos). */
const estado = () => ({
  inicializado,
  ultimaSecuencia,
  ultimoHash,
  colaPendiente: false
});

module.exports = {
  auditoria,
  verificarIntegridad,
  inicializarCadena,
  estado,
  enmascararIP,
  normalizarIP,
  analizarUA,
  clasificar,
  debeRegistrar
};
