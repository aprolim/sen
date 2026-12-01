// src/models/Anomalia.js
//
// Registro detallado de eventos anómalos para análisis forense posterior.
//
// Se guardan SOLO las peticiones que merecen revisión:
//   - Errores 5xx (fallos del servidor)
//   - Errores 4xx repetidos por la misma IP
//   - Accesos desde IPs que intentan rutas inexistentes
//   - Intentos de autenticación fallidos
//
// Volumen esperado: decenas al día (no miles). Se conservan 180 días.

const mongoose = require('mongoose');

const anomaliaSchema = new mongoose.Schema(
  {
    // ============================================
    // CLASIFICACIÓN
    // ============================================
    tipo: {
      type: String,
      required: true,
      enum: [
        'error-servidor',      // 5xx
        'auth-fallida',        // 401/403
        'ruta-inexistente',    // 404 repetido
        'ip-sospechosa',       // muchas peticiones anómalas
        'origen-desconocido',  // CORS desde origen no listado
        'peticion-sospechosa'  // intento de inyección, path traversal…
      ],
      index: true
    },

    severidad: {
      type: String,
      enum: ['baja', 'media', 'alta', 'critica'],
      default: 'media',
      index: true
    },

    // ============================================
    // QUIÉN
    // ============================================
    ip: { type: String, index: true },
    ipForwarded: { type: String, default: null },
    origen: { type: String, default: null, index: true },
    referer: { type: String, default: null },
    userAgent: { type: String, default: null },

    // Usuario, si estaba autenticado
    usuarioId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    usuarioEmail: { type: String, default: null },

    // ============================================
    // QUÉ
    // ============================================
    metodo: { type: String, required: true },
    ruta: { type: String, required: true, index: true },
    query: { type: String, default: null },
    statusCode: { type: Number, index: true },

    // Cuerpo reducido y saneado (nunca contraseñas ni tokens)
    bodyResumen: { type: String, default: null },

    // Mensaje de error del servidor
    mensajeError: { type: String, default: null },
    stackResumen: { type: String, default: null },

    duracionMs: { type: Number, default: null },

    // ============================================
    // CONTEXTO
    // ============================================
    /** Número de veces que esta IP hizo algo parecido en la ventana. */
    repeticiones: { type: Number, default: 1 },

    /** Si ya se envió alerta por Telegram de este evento. */
    alertado: { type: Boolean, default: false },

    /** Notas que el administrador puede añadir al investigar. */
    nota: { type: String, default: null },

    /** Marca de revisión (para no volver a investigarlo). */
    revisado: { type: Boolean, default: false, index: true }
  },
  {
    timestamps: true,
    collection: 'anomalias'
  }
);

// ============================================
// ÍNDICES
// ============================================

// TTL: 180 días
anomaliaSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 180 * 24 * 60 * 60, name: 'ttl_180_dias' }
);

// Consultas típicas del panel
anomaliaSchema.index({ createdAt: -1, tipo: 1 });
anomaliaSchema.index({ ip: 1, createdAt: -1 });
anomaliaSchema.index({ tipo: 1, severidad: 1, createdAt: -1 });

// ============================================
// MÉTODOS
// ============================================

/** Devuelve un resumen compacto para listados. */
anomaliaSchema.methods.resumen = function () {
  return {
    id: this._id,
    fecha: this.createdAt,
    tipo: this.tipo,
    severidad: this.severidad,
    ip: this.ip,
    origen: this.origen,
    metodo: this.metodo,
    ruta: this.ruta,
    statusCode: this.statusCode,
    repeticiones: this.repeticiones,
    revisado: this.revisado
  };
};

module.exports = mongoose.model('Anomalia', anomaliaSchema);
