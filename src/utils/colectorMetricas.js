// src/utils/colectorMetricas.js
//
// Guarda un snapshot de métricas en MongoDB cada 5 minutos.
//
// Cómo funciona:
//   1. activityMonitor acumula los datos de la ventana en memoria.
//   2. Cada 5 minutos este colector "vacía" la ventana y la persiste.
//   3. Los contadores se reinician para la siguiente ventana.
//
// Resiliencia:
//   - Si MongoDB falla, se reintenta en la siguiente ventana (no se pierde
//     el proceso, solo esa ventana).
//   - El cierre limpio (SIGINT/SIGTERM) guarda la ventana parcial.
//
// Configuración en .env:
//   METRICAS_ACTIVA=true          (default true)
//   METRICAS_INTERVALO_MIN=5      (default 5)

const { getDetalleActividad, reiniciarContadores } = require('../middleware/activityMonitor');

const INTERVALO_MIN = Number(process.env.METRICAS_INTERVALO_MIN) || 5;
const INTERVALO_MS = INTERVALO_MIN * 60 * 1000;

let temporizador = null;
let guardadas = 0;
let fallidas = 0;
let ultimaGuardada = null;
let ultimoError = null;

/** Snapshot previo, para detectar diferencias. */
let snapshotAnterior = null;

/**
 * Redondea una fecha al inicio de la ventana actual.
 * Con intervalo 5: 14:07 → 14:05
 */
const inicioVentana = (fecha = new Date()) => {
  const d = new Date(fecha);
  const min = d.getMinutes();
  const bloque = Math.floor(min / INTERVALO_MIN) * INTERVALO_MIN;

  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    d.getHours(),
    bloque,
    0,
    0
  );
};

/**
 * Toma el snapshot actual y lo persiste.
 */
const guardarVentana = async () => {
  try {
    const MetricaServidor = require('../models/MetricaServidor');
    const mongoose = require('mongoose');

    // Si Mongo no está conectado, se omite esta ventana
    if (mongoose.connection.readyState !== 1) {
      console.warn('⚠️  [metricas] MongoDB no conectado, se omite la ventana');
      fallidas += 1;
      return null;
    }

    const detalle = getDetalleActividad();
    const ventana = inicioVentana();

    // Los contadores son acumulados desde el arranque; para la ventana se
    // calcula la diferencia con el snapshot anterior.
    const actual = {
      total: detalle.metrics.total,
      auth: detalle.metrics.auth,
      errors: detalle.metrics.errors,
      errors4xx: detalle.metrics.errors4xx
    };

    let delta;
    let reiniciado = false;

    if (!snapshotAnterior || actual.total < snapshotAnterior.total) {
      // El proceso se reinició: el delta es el acumulado actual
      delta = actual;
      reiniciado = Boolean(snapshotAnterior);
    } else {
      delta = {
        total: actual.total - snapshotAnterior.total,
        auth: actual.auth - snapshotAnterior.auth,
        errors: actual.errors - snapshotAnterior.errors,
        errors4xx: actual.errors4xx - snapshotAnterior.errors4xx
      };
    }

    snapshotAnterior = actual;

    // Si la ventana no tuvo tráfico, no se guarda (evita llenar de ceros)
    if (delta.total === 0 && !reiniciado) {
      console.log(`📊 [metricas] Ventana ${ventana.toISOString()} sin actividad, se omite`);
      return null;
    }

    const segundos = Math.max(
      1,
      Math.round((Date.now() - ventana.getTime()) / 1000)
    );

    // Top de rutas/orígenes/IPs de la ventana
    const topRutas = (detalle.topRoutes || []).slice(0, 15).map((r) => ({
      ruta: r.clave,
      cantidad: r.valor
    }));

    const topOrigenes = (detalle.topOrigins || []).slice(0, 10).map((o) => ({
      origen: o.clave,
      cantidad: o.valor
    }));

    const porStatus = (detalle.byStatus || []).slice(0, 15).map((s) => ({
      codigo: Number(s.clave),
      cantidad: s.valor
    }));

    const doc = {
      ventana,
      duracionSeg: segundos,
      peticiones: delta.total,
      peticionesAuth: delta.auth,
      errores5xx: delta.errors,
      errores4xx: delta.errors4xx,
      picoPorMinuto: detalle.metrics.peakPerMinute || 0,
      porMetodo: detalle.byMethod,
      porStatus,
      topRutas,
      topOrigenes,
      topIPs: (detalle.topIPs || []).slice(0, 10).map((i) => ({
        ip: i.clave,
        cantidad: i.valor
      })),

      topUserAgents: (detalle.topUserAgents || []).slice(0, 5).map((u) => ({
        ua: u.clave,
        cantidad: u.valor
      })),

      // Latencia media de la ventana
      latenciaMediaMs: detalle.metrics?.latenciaMediaMs ?? null,
      latenciaMaxMs: detalle.metrics?.latenciaMaxMs ?? null,
      memoriaMB: detalle.runtime?.memoryMB || { rss: 0, heapUsed: 0, heapTotal: 0 },
      uptimeSeg: detalle.uptimeSegundos || 0,
      databaseConectado: true,
      reiniciadoEnVentana: reiniciado
    };

    // upsert para evitar duplicados si se ejecuta dos veces la misma ventana
    await MetricaServidor.findOneAndUpdate(
      { ventana },
      { $set: doc },
      { upsert: true, new: true }
    );

    guardadas += 1;
    ultimaGuardada = new Date().toISOString();
    ultimoError = null;

    console.log(
      `📊 [metricas] Guardada ventana ${ventana.toISOString()}: ` +
        `${delta.total} peticiones, ${delta.errors4xx} 4xx, ${delta.errors} 5xx`
    );

    return doc;
  } catch (error) {
    fallidas += 1;
    ultimoError = error.message;
    console.error('❌ [metricas] Error guardando la ventana:', error.message);
    return null;
  }
};

/**
 * Arranca el colector periódico.
 */
const iniciar = () => {
  if (temporizador) return;

  console.log(
    `📊 [metricas] Colector activo: guarda cada ${INTERVALO_MIN} min (retención 90 días)`
  );

  // Se alinea al inicio de la ventana para que los timestamps sean limpios.
  // Primera ejecución en el próximo múltiplo del intervalo.
  const ahora = new Date();
  const minutosRestantes =
    INTERVALO_MIN - (ahora.getMinutes() % INTERVALO_MIN);
  const msHastaInicio = minutosRestantes * 60 * 1000 - ahora.getSeconds() * 1000;

  setTimeout(() => {
    guardarVentana().catch(() => {});
    temporizador = setInterval(() => {
      guardarVentana().catch(() => {});
    }, INTERVALO_MS);
    if (temporizador.unref) temporizador.unref();
  }, msHastaInicio);

  // El timeout inicial no debe mantener vivo el proceso
  // (setTimeout no tiene unref en todos los runtimes, pero se limpia solo)
};

const detener = () => {
  if (temporizador) {
    clearInterval(temporizador);
    temporizador = null;
  }
};

/**
 * Guarda la ventana parcial al apagar el proceso, para no perder datos.
 */
const guardarAlSalir = async () => {
  try {
    await guardarVentana();
  } catch {
    // nunca debe impedir el cierre
  }
};

const estado = () => ({
  activo: Boolean(temporizador),
  intervaloMinutos: INTERVALO_MIN,
  ventanasGuardadas: guardadas,
  ventanasFallidas: fallidas,
  ultimaGuardada,
  ultimoError
});

module.exports = {
  iniciar,
  detener,
  guardarVentana,
  guardarAlSalir,
  estado,
  inicioVentana
};
