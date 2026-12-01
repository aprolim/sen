// src/models/RegistroAcceso.js
//
// Bitácora de auditoría formal: una entrada por petición relevante.
//
// DIFERENCIA con MetricaServidor:
//   MetricaServidor → agregados cada 5 min (para gráficos)
//   RegistroAcceso  → peticiones individuales (para auditoría)
//
// Para no saturar MongoDB se registran SOLO:
//   - Peticiones autenticadas (con token)
//   - Escrituras (POST/PUT/PATCH/DELETE)
//   - Errores 4xx y 5xx
//   - Accesos a rutas administrativas
//
// Se excluyen las peticiones GET públicas exitosas (el 90% del tráfico),
// que ya quedan contabilizadas en las métricas agregadas.
//
// Retención: 180 días (configurable vía TTL).
//
// ⚠️ CAMPOS DE INTEGRIDAD
//
// Cada registro incluye un hash encadenado (estilo blockchain ligero):
//   hashActual = sha256(hashAnterior + datosDelRegistro)
//
// Esto permite demostrar ante un auditor que la bitácora NO fue alterada:
// si alguien modifica o borra un registro, la cadena se rompe y se detecta
// con /api/sistema/auditoria/verificar-integridad.

const mongoose = require('mongoose');

const registroAccesoSchema = new mongoose.Schema(
  {
    // ============================================
    // CUÁNDO
    // ============================================
    fecha: {
      type: Date,
      default: Date.now,
      required: true,
      index: true
    },

    /** Fecha en la zona horaria del servidor, legible en reportes. */
    fechaLegible: { type: String },

    // ============================================
    // QUIÉN
    // ============================================
    ip: { type: String, required: true, index: true },
    ipForwarded: { type: String, default: null },
    ipCompleta: { type: String },

    /** Origen CORS o Referer de la petición. */
    origen: { type: String, default: null, index: true },

    /** User-Agent completo, tal cual lo envía el cliente. */
    userAgent: { type: String, default: null },

    /** Navegador y sistema detectados (para filtros rápidos). */
    navegador: { type: String, default: null },
    sistemaOperativo: { type: String, default: null },
    esBot: { type: Boolean, default: false, index: true },

    // --- Identidad autenticada ---
    autenticado: { type: Boolean, default: false, index: true },
    usuarioId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    usuarioEmail: { type: String, default: null, index: true },
    usuarioRol: { type: String, default: null },

    // ============================================
    // QUÉ
    // ============================================
    metodo: { type: String, required: true, index: true },
    ruta: { type: String, required: true, index: true },
    rutaCompleta: { type: String, default: null },
    query: { type: String, default: null },
    statusCode: { type: Number, required: true, index: true },
    duracionMs: { type: Number, default: null },

    /** Tamaño de la respuesta en bytes (para detectar exfiltración). */
    respuestaBytes: { type: Number, default: null },

    /** Content-Length de la petición (para detectar subidas grandes). */
    peticionBytes: { type: Number, default: null },

    // ============================================
    // CLASIFICACIÓN
    // ============================================
    categoria: {
      type: String,
      enum: [
        'login',           // autenticación
        'lectura',         // GET exitoso
        'escritura',       // POST/PUT/PATCH/DELETE exitoso
        'error-cliente',   // 4xx
        'error-servidor',  // 5xx
        'administracion'   // rutas /admin, /api/usuarios, /api/sistema
      ],
      required: true,
      index: true
    },

    resultado: {
      type: String,
      enum: ['exito', 'fallo', 'denegado', 'error'],
      default: 'exito',
      index: true
    },

    /** Motivo del fallo o denegación, si aplica. */
    motivo: { type: String, default: null },

    /**
     * Mensaje de error amigable.
     * NUNCA incluye stack traces ni datos internos (eso va a Anomalia).
     */
    mensaje: { type: String, default: null },

    // ============================================
    // CONTEXTO DE SEGURIDAD
    // ============================================
    /** Si la petición se hizo con token Bearer. */
    conToken: { type: Boolean, default: false },

    /** Si el rate limit bloqueó la petición. */
    bloqueadoPorRateLimit: { type: Boolean, default: false },

    /** ID de correlación para seguir una petición entre logs. */
    requestId: { type: String, default: null, index: true },

    // ============================================
    // INTEGRIDAD (cadena de hashes)
    // ============================================
    /** Hash del registro anterior en la cadena. */
    hashAnterior: { type: String, default: null, index: true },

    /** Hash de este registro: sha256(hashAnterior + datos). */
    hash: { type: String, required: true, index: true },

    /** Número de secuencia dentro de la cadena. */
    secuencia: { type: Number, required: true, index: true }
  },
  {
    timestamps: true,
    collection: 'registroAccesos'
  }
);

// ============================================
// ÍNDICES
// ============================================

// TTL: 180 días (requisito típico de auditoría: 6 meses)
registroAccesoSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 180 * 24 * 60 * 60, name: 'ttl_180_dias' }
);

// Consultas frecuentes de auditoría
registroAccesoSchema.index({ fecha: -1, categoria: 1 });
registroAccesoSchema.index({ usuarioEmail: 1, fecha: -1 });
registroAccesoSchema.index({ ip: 1, fecha: -1 });
registroAccesoSchema.index({ statusCode: 1, fecha: -1 });
registroAccesoSchema.index({ ip: 1, ipCompleta: 1 });
registroAccesoSchema.index({ secuencia: -1 });

// ============================================
// MÉTODOS
// ============================================

/**
 * Datos que entran en el hash. Cualquier cambio en estos campos rompe
 * la cadena y se detecta en la verificación de integridad.
 */
registroAccesoSchema.methods.datosParaHash = function () {
  return [
    this.secuencia,
    this.fecha ? this.fecha.toISOString() : '',
    this.ip,
    this.metodo,
    this.ruta,
    this.query || '',
    this.statusCode,
    this.categoria,
    this.resultado,
    this.usuarioEmail || '',
    this.origen || '',
    this.userAgent || ''
  ].join('|');
};

/** Resumen para listados del panel. */
registroAccesoSchema.methods.resumen = function () {
  return {
    id: this._id,
    fecha: this.fecha,
    fechaLegible: this.fechaLegible,
    ip: this.ip,
    origen: this.origen,
    metodo: this.metodo,
    ruta: this.ruta,
    statusCode: this.statusCode,
    categoria: this.categoria,
    resultado: this.resultado,
    usuarioEmail: this.usuarioEmail,
    autenticado: this.autenticado,
    duracionMs: this.duracionMs,
    secuencia: this.secuencia,
    hash: this.hash
  };
};

const RegistroAcceso = mongoose.model('RegistroAcceso', registroAccesoSchema);

module.exports = RegistroAcceso;
// Compatibilidad con el estilo { RegistroAcceso } usado en el middleware
module.exports.RegistroAcceso = RegistroAcceso;
