// src/models/SesionCalendario.js
//
// Sesión del calendario camaral.
//
// Ciclo de vida de un registro (siempre es el MISMO documento que evoluciona):
//
//   1. SOLO PDF            (días antes de la sesión)
//      pdfUrl ✅  youtubeUrl ❌  isLive false
//      El frontend muestra la imagen generada de la primera página del PDF.
//
//   2. EN VIVO             (el día de la transmisión)
//      pdfUrl ✅  youtubeUrl ✅  isLive true
//      El frontend muestra el iframe del stream en directo.
//
//   3. VIDEO + PDF FINAL   (después de la sesión)
//      pdfUrl ✅ (PDF final, distinto del original)
//      youtubeUrl ✅ (grabación)  isLive false
//      El frontend muestra el video grabado y el PDF final.
//
// La imagen de previsualización se genera automáticamente a partir del PDF
// con ghostscript al subirlo (campo `imagenPreview`).

const mongoose = require('mongoose');

const archivoSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    filename: { type: String, required: true },
    originalName: { type: String, default: '' },
    size: { type: Number, default: 0 },
    mimetype: { type: String, default: 'application/pdf' },
    subidoEn: { type: Date, default: Date.now }
  },
  { _id: false }
);

const imagenSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    filename: { type: String, required: true },
    ancho: { type: Number, default: null },
    alto: { type: Number, default: null },
    generadaEn: { type: Date, default: Date.now }
  },
  { _id: false }
);

const sesionCalendarioSchema = new mongoose.Schema(
  {
    // ============================================
    // IDENTIFICACIÓN
    // ============================================
    /** Fecha de la sesión (sin hora). Es única: una sesión por día. */
    fecha: {
      type: Date,
      required: [true, 'La fecha es obligatoria'],
      index: true
    },

    /** Número de sesión camaral (ej: 195). */
    numeroSesion: {
      type: Number,
      default: null
    },

    titulo: {
      type: String,
      trim: true,
      default: 'Sesión Camaral'
    },

    descripcion: {
      type: String,
      trim: true,
      maxlength: [2000, 'La descripción no puede exceder 2000 caracteres'],
      default: ''
    },

    // ============================================
    // CLASIFICACIÓN
    // ============================================
    tipo: {
      type: String,
      enum: ['ordinaria', 'extraordinaria', 'especial'],
      default: 'ordinaria'
    },

    hora: {
      type: String,
      trim: true,
      default: ''
    },

    modalidad: {
      type: String,
      trim: true,
      default: 'Salón de Sesiones'
    },

    // ============================================
    // CONTENIDO AUDIOVISUAL
    // ============================================
    /**
     * PDF de la sesión.
     * - Antes del día: convocatoria / orden del día.
     * - Después: acta final o documento definitivo.
     * Puede reemplazarse; la imagen de preview se regenera.
     */
    pdf: {
      type: archivoSchema,
      default: null
    },

    /**
     * Imagen de previsualización del PDF.
     * Se genera automáticamente con ghostscript al subir el PDF.
     */
    imagenPreview: {
      type: imagenSchema,
      default: null
    },

    /** URL de YouTube (embed). Presente en los estados 2 y 3. */
    youtubeUrl: {
      type: String,
      trim: true,
      default: null
    },

    /** ID de YouTube extraído de la URL. */
    youtubeId: {
      type: String,
      trim: true,
      default: null
    },

    /** true solo mientras hay transmisión en directo (estado 2). */
    isLive: {
      type: Boolean,
      default: false,
      index: true
    },

    // ============================================
    // ESTADO
    // ============================================
    esActivo: {
      type: Boolean,
      default: true,
      index: true
    },

    eliminado: {
      type: Boolean,
      default: false,
      index: true
    },

    eliminadoPor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },

    fechaEliminacion: { type: Date, default: null },

    creadoPor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },

    actualizadoPor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    }
  },
  {
    timestamps: true,
    collection: 'sesionesCalendario'
  }
);

// ============================================
// ÍNDICES
// ============================================

// Una sola sesión activa por día
sesionCalendarioSchema.index(
  { fecha: 1 },
  {
    unique: true,
    partialFilterExpression: { eliminado: false },
    name: 'fecha_unique_si_no_eliminado'
  }
);

sesionCalendarioSchema.index({ fecha: -1, esActivo: 1 });
sesionCalendarioSchema.index({ isLive: 1, esActivo: 1 });

// ============================================
// MÉTODOS
// ============================================

/**
 * Determina el estado actual según los campos.
 * No se guarda en la base para que nunca quede desincronizado.
 */
sesionCalendarioSchema.virtual('estado').get(function () {
  if (this.eliminado) return 'eliminado';
  if (!this.esActivo) return 'inactivo';

  if (this.isLive && this.youtubeUrl) return 'en-vivo';

  if (this.youtubeUrl && this.pdf) return 'video-pdf';

  if (this.pdf && !this.youtubeUrl) return 'solo-pdf';

  if (this.youtubeUrl && !this.pdf) return 'solo-video';

  return 'vacio';
});

/** Etiqueta legible del estado, para el CMS. */
sesionCalendarioSchema.virtual('estadoLabel').get(function () {
  const etiquetas = {
    'en-vivo': 'EN VIVO',
    'video-pdf': 'Video + PDF',
    'solo-pdf': 'Solo PDF',
    'solo-video': 'Solo video',
    vacio: 'Sin contenido',
    inactivo: 'Inactivo',
    eliminado: 'Eliminado'
  };
  return etiquetas[this.estado] || 'Desconocido';
});

/** Formato plano para el frontend público. */
sesionCalendarioSchema.methods.publico = function () {
  return {
    id: this._id,
    fecha: this.fecha,
    numeroSesion: this.numeroSesion,
    titulo: this.titulo,
    descripcion: this.descripcion,
    tipo: this.tipo,
    hora: this.hora,
    modalidad: this.modalidad,

    estado: this.estado,
    estadoLabel: this.estadoLabel,

    pdfUrl: this.pdf ? this.pdf.url : null,
    pdfNombre: this.pdf ? this.pdf.originalName : null,
    imagenUrl: this.imagenPreview ? this.imagenPreview.url : null,

    youtubeUrl: this.youtubeUrl,
    youtubeId: this.youtubeId,
    isLive: this.isLive
  };
};

module.exports = mongoose.model('SesionCalendario', sesionCalendarioSchema);
