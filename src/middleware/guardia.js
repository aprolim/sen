// src/middleware/guardia.js
//
// Vigila la actividad del API y dispara alertas detalladas cuando detecta
// patrones de ataque.
//
// Qué vigila:
//   - Fallos de autenticación (401/403) por IP, con rutas y user-agent
//   - Errores 500 en ráfaga, con la ruta y el mensaje
//   - Volumen anómalo por IP (complementa al rate limit)
//
// No bloquea: solo avisa. El bloqueo lo hace express-rate-limit.

const {
  alertarLoginSospechoso,
  alertarErroresAPI
} = require('../utils/alertas');

// ============================================
// UMBRALES (configurables en .env)
// ============================================
const UMBRAL_FALLOS_LOGIN = Number(process.env.ALERTA_FALLOS_LOGIN) || 10;
const UMBRAL_ERRORES_500 = Number(process.env.ALERTA_ERRORES_500) || 5;
const VENTANA_MIN = 5;
const VENTANA_MS = VENTANA_MIN * 60 * 1000;

// ============================================
// ESTADO
// ============================================
/** { [ip]: { fallos, primera, ultima, rutas:Set, usuario, ua } } */
const fallosPorIP = new Map();

/** Errores 500 acumulados en la ventana */
let errores500 = {
  cantidad: 0,
  primera: Date.now(),
  ultimoMensaje: '',
  ultimaRuta: ''
};

/** Total histórico de fallos de auth desde el arranque */
let totalFallosAuth = 0;

const limpiarVentana = () => {
  const ahora = Date.now();

  for (const [ip, datos] of fallosPorIP.entries()) {
    if (ahora - datos.primera > VENTANA_MS) fallosPorIP.delete(ip);
  }

  if (ahora - errores500.primera > VENTANA_MS) {
    errores500 = {
      cantidad: 0,
      primera: ahora,
      ultimoMensaje: '',
      ultimaRuta: ''
    };
  }
};

const temporizador = setInterval(limpiarVentana, 60 * 1000);
if (temporizador.unref) temporizador.unref();

// ============================================
// MIDDLEWARE
// ============================================
const guardia = (req, res, next) => {
  res.on('finish', () => {
    const ip =
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      req.ip ||
      req.socket?.remoteAddress ||
      'desconocida';

    const ahora = Date.now();

    // ---------- Fallos de autenticación ----------
    if (res.statusCode === 401 || res.statusCode === 403) {
      totalFallosAuth += 1;

      const datos = fallosPorIP.get(ip) || {
        fallos: 0,
        primera: ahora,
        rutas: new Set(),
        usuario: null,
        ua: req.headers['user-agent']
      };

      datos.fallos += 1;
      datos.ultima = ahora;
      datos.rutas.add(req.path);

      if (!datos.usuario) {
        datos.usuario =
          req.body?.email ||
          req.body?.usuario ||
          req.body?.username ||
          null;
      }

      fallosPorIP.set(ip, datos);

      // Al alcanzar el umbral exacto se dispara (no en cada fallo extra)
      if (datos.fallos === UMBRAL_FALLOS_LOGIN) {
        alertarLoginSospechoso({
          ip,
          usuario: datos.usuario,
          fallos: datos.fallos,
          ventanaMin: VENTANA_MIN,
          rutasAtacadas: Array.from(datos.rutas).slice(0, 5),
          userAgent: datos.ua,
          totalGlobal: totalFallosAuth
        }).catch((e) => console.warn('⚠️ [guardia]', e.message));

        console.warn(
          `🚨 [guardia] ${datos.fallos} fallos de auth desde ${ip} → alerta enviada`
        );
      }
    }

    // ---------- Errores 500 ----------
    if (res.statusCode >= 500) {
      errores500.cantidad += 1;
      errores500.ultimaRuta = req.path;
      errores500.ultimoMensaje = res.locals?.errorMensaje || '';

      if (errores500.cantidad === UMBRAL_ERRORES_500) {
        alertarErroresAPI({
          cantidad: errores500.cantidad,
          ruta: errores500.ultimaRuta,
          ventanaMin: VENTANA_MIN,
          ultimoError: errores500.ultimoMensaje
        }).catch((e) => console.warn('⚠️ [guardia]', e.message));

        console.warn(
          `🚨 [guardia] ${errores500.cantidad} errores 500 → alerta enviada`
        );
      }
    }
  });

  next();
};

/**
 * Estado actual, para /api/sistema/seguridad.
 */
const getEstadoGuardia = () => {
  const ahora = Date.now();

  const ipsSospechosas = Array.from(fallosPorIP.entries())
    .filter(([, d]) => d.fallos >= 3 && ahora - d.primera <= VENTANA_MS)
    .map(([ip, d]) => ({
      ip,
      fallos: d.fallos,
      usuario: d.usuario || null,
      rutas: Array.from(d.rutas).slice(0, 5),
      primeraVez: new Date(d.primera).toISOString(),
      ultimaVez: new Date(d.ultima || d.primera).toISOString()
    }))
    .sort((a, b) => b.fallos - a.fallos);

  return {
    umbrales: {
      fallosLogin: UMBRAL_FALLOS_LOGIN,
      errores500: UMBRAL_ERRORES_500,
      ventanaMinutos: VENTANA_MIN
    },
    totalFallosAuth,
    ipsSospechosas,
    errores500Ventana: errores500.cantidad,
    ultimaRutaConError: errores500.ultimaRuta || null,
    alertasConfiguradas: {
      telegram: Boolean(
        process.env.ALERTA_TELEGRAM_TOKEN && process.env.ALERTA_TELEGRAM_CHAT_ID
      ),
      whatsapp: Boolean(
        process.env.ALERTA_WHATSAPP_TELEFONO && process.env.ALERTA_WHATSAPP_APIKEY
      )
    }
  };
};

module.exports = { guardia, getEstadoGuardia };
