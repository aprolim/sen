// src/models/MetricaServidor.js
//
// Snapshot de métricas del servidor cada 5 minutos.
//
// Cada documento resume la actividad de esa ventana: peticiones, errores,
// memoria, rutas y orígenes más visitados, IPs más activas.
//
// Volumen: 288 documentos/día (1 cada 5 min) ≈ 26.000/año.
// Con TTL de 90 días se mantienen ~26.000 en todo momento.

const mongoose = require('mongoose');

const metricaServidorSchema = new mongoose.Schema(
  {
    // ============================================
    // VENTANA
    // ============================================
    /** Inicio de la ventana (redondeado a múltiplos de 5 min). */
    ventana: { type: Date, required: true, index: true },

    /** Duración real de la ventana en segundos (normalmente 300). */
    duracionSeg: { type: Number, default: 300 },

    // ============================================
    // TRÁFICO
    // ============================================
    peticiones: { type: Number, default: 0 },
    peticionesAuth: { type: Number, default: 0 },
    errores5xx: { type: Number, default: 0 },
    errores4xx: { type: Number, default: 0 },

    /** Peticiones por minuto dentro de la ventana (para el pico). */
    picoPorMinuto: { type: Number, default: 0 },

    /** Latencia media de respuesta en ms (si se pudo medir). */
    latenciaMediaMs: { type: Number, default: null },
    latenciaMaxMs: { type: Number, default: null },

    // ============================================
    // DESGLOSE
    // ============================================
    porMetodo: {
      GET: { type: Number, default: 0 },
      POST: { type: Number, default: 0 },
      PUT: { type: Number, default: 0 },
      PATCH: { type: Number, default: 0 },
      DELETE: { type: Number, default: 0 },
      otro: { type: Number, default: 0 }
    },

    porStatus: [
      {
        _id: false,
        codigo: Number,
        cantidad: Number
      }
    ],

    /** Rutas más pedidas en la ventana (máximo 15). */
    topRutas: [
      {
        _id: false,
        ruta: String,
        cantidad: Number
      }
    ],

    /** Orígenes (CORS/referer) que más consultaron (máximo 10). */
    topOrigenes: [
      {
        _id: false,
        origen: String,
        cantidad: Number
      }
    ],

    /** IPs con más peticiones (máximo 10). Se guardan truncadas. */
    topIPs: [
      {
        _id: false,
        ip: String,
        cantidad: Number,
        pais: String
      }
    ],

    /** User-agents más frecuentes (máximo 5), agrupados por navegador. */
    topUserAgents: [
      {
        _id: false,
        ua: String,
        cantidad: Number
      }
    ],

    // ============================================
    // RECURSOS
    // ============================================
    memoriaMB: {
      rss: { type: Number, default: 0 },
      heapUsed: { type: Number, default: 0 },
      heapTotal: { type: Number, default: 0 }
    },

    cpuPorcentaje: { type: Number, default: null },
    cargaSistema: { type: Number, default: null },
    uptimeSeg: { type: Number, default: null },

    // ============================================
    // ESTADO
    // ============================================
    databaseConectado: { type: Boolean, default: true },
    reiniciadoEnVentana: { type: Boolean, default: false }
  },
  {
    timestamps: true,
    collection: 'metricaServidor'
  }
);

// ============================================
// ÍNDICES
// ============================================
metricaServidorSchema.index({ ventana: 1 }, { unique: true });

// TTL: borra automáticamente los documentos de más de 90 días.
// MongoDB se encarga cada ~60 segundos.
metricaServidorSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 90 * 24 * 60 * 60, name: 'ttl_90_dias' }
);

// Para consultas por rango de fechas de forma eficiente
metricaServidorSchema.index({ ventana: -1, peticiones: -1 });

module.exports = mongoose.model('MetricaServidor', metricaServidorSchema);
