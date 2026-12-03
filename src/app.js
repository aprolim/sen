// src/app.js
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const dotenv = require('dotenv');
const swaggerUi = require('swagger-ui-express');
const swaggerJsdoc = require('swagger-jsdoc');
const path = require('path');
const rateLimit = require('express-rate-limit');
const mongoSanitize = require('express-mongo-sanitize');
const xss = require('xss-clean');
const hpp = require('hpp');
const { activityMonitor, getResumenActividad } = require('./middleware/activityMonitor');
const { guardia } = require('./middleware/guardia');
const { auditoria } = require('./middleware/auditoria');

// Cargar variables de entorno
dotenv.config();

const app = express();

// ============================================
// 🔥 LÍMITE GLOBAL: 350 MB
// ============================================
const MAX_BODY_SIZE = '350mb';

// ============================================
// TRUST PROXY
// ============================================
if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
} else {
  app.set('trust proxy', true);
}

// ============================================
// CORS - Configuración
// ============================================
const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://localhost:3003',
  'http://10.0.0.20',
  'http://10.0.0.21',
  'http://10.0.0.22',
  'http://10.0.0.21:3000',
  'http://10.0.0.21:3001',
  'http://10.0.0.21:3002',
  'http://10.0.0.21:3003',
  'http://demopanel.senado.gob.bo',
  'http://senado.gob.bo',
  'http://www.senado.gob.bo',
  'http://demoback.senado.gob.bo',
  'https://senado.gob.bo',
  'https://www.senado.gob.bo',
  'https://demopanel.senado.gob.bo',
  'https://demoback.senado.gob.bo',
];

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin) return callback(null, true);

    if (allowedOrigins.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      // IMPORTANTE: NO lanzar error en preflight (OPTIONS).
      // Si se rechaza el preflight, el navegador cancela la petición con
      // "blocked by CORS policy" + net::ERR_FAILED y nunca se ve la causa real.
      // Respondiendo sin cabeceras CORS, el navegador solo bloquea el origen
      // ajeno y el backend queda protegido igual.
      console.log('❌ Origen bloqueado por CORS:', origin);
      callback(null, false);
    }
  },
  credentials: true,
  optionsSuccessStatus: 204,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Origin', 'X-Requested-With', 'Accept', 'Content-Length', 'X-File-Name'],
  exposedHeaders: ['Content-Length', 'Content-Range', 'X-Total-Count'],
  maxAge: 86400
};

app.use(cors(corsOptions));

// ============================================
// HELMET
// ============================================
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:", "http:", "*"],
      fontSrc: ["'self'"],
      connectSrc: ["'self'"],
      frameSrc: ["'none'"],
      objectSrc: ["'none'"],
    },
  },
  crossOriginResourcePolicy: { policy: "cross-origin" },
  crossOriginEmbedderPolicy: false,
  hsts: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true
  },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));

// ============================================
// MANEJO DE OPTIONS (preflight)
// ============================================
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Private-Network', 'true');

  if (req.method === 'OPTIONS') {
    console.log('📡 Preflight request de:', req.headers.origin);
    return res.sendStatus(204);
  }

  next();
});

// ============================================
// RATE LIMITING
// ============================================
const generalLimiter = rateLimit({
  windowMs: 2 * 60 * 1000,
  max: 40000,
  message: {
    success: false,
    message: 'Demasiadas peticiones desde esta IP. Intenta más tarde.'
  },
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: true }
});

const authLimiter = rateLimit({
  windowMs: 3 * 60 * 1000,
  max: 5,
  message: {
    success: false,
    message: 'Demasiados intentos de login. Intenta más tarde.'
  },
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: true }
});

// app.use(generalLimiter);

// ============================================
// PROTECCIÓN CONTRA INYECCIONES
// ============================================
app.use(mongoSanitize());
app.use(xss());
app.use(hpp());

// ============================================
// LOGGING
// ============================================
app.use(morgan('combined', {
  skip: (req, res) => req.path === '/api/health'
}));

// ============================================
// MONITOR DE ACTIVIDAD
// Registra marcas de tiempo (sin IPs ni rutas) para exponerlas
// de forma discreta en /api/health.
// ============================================
app.use(activityMonitor);

// ============================================
// GUARDIA DE SEGURIDAD
// Detecta ráfagas de fallos de autenticación y errores 500, y envía
// alertas por WhatsApp/Telegram. No bloquea: solo avisa.
// ============================================
app.use('/api', guardia);

// ============================================
// AUDITORÍA FORMAL
// Bitácora con cadena de hashes verificable.
// Registra autenticaciones, escrituras, errores y accesos admin.
// ============================================
app.use('/api', auditoria);

// ============================================
// 🔥 BODY PARSERS - LÍMITE 350 MB
// ============================================
app.use(express.json({
  limit: MAX_BODY_SIZE,
  verify: (req, res, buf) => {
    try {
      JSON.parse(buf);
    } catch (e) {
      throw new Error('JSON inválido');
    }
  }
}));

app.use(express.urlencoded({
  extended: true,
  limit: MAX_BODY_SIZE
}));

// ============================================
// SERVIR ARCHIVOS ESTÁTICOS
// ============================================

// 1. Uploads (imágenes y PDFs)
app.use('/uploads', (req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, OPTIONS, HEAD');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Range');
  res.header('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
  res.header('Cross-Origin-Resource-Policy', 'cross-origin');
  res.header('Accept-Ranges', 'bytes');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
}, express.static(path.join(__dirname, '..', 'uploads'), {
  setHeaders: (res, filepath) => {
    if (filepath.match(/\.(jpg|jpeg|png|gif|webp)$/)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
    if (filepath.match(/\.pdf$/)) {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
  }
}));

// 2. Senadores
app.use('/senadores', express.static(path.join(__dirname, '..', 'public', 'senadores'), {
  setHeaders: (res, filepath) => {
    if (filepath.match(/\.(jpg|jpeg|png|gif|webp)$/)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
  }
}));

// 3. PDFs y previews de las sesiones camarales
//
//   /sesiones/pdfs/*.pdf      → documento de la sesión
//   /sesiones/previews/*.png  → imagen generada del PDF
//
// Las imágenes llevan caché larga; los PDFs, media, porque un mismo nombre
// puede reemplazarse cuando llega el acta final.
app.use('/sesiones', express.static(path.join(__dirname, '..', 'public', 'sesiones'), {
  setHeaders: (res, filepath) => {
    if (filepath.match(/\.(png|jpg|jpeg|webp|gif)$/)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000');
    } else if (filepath.match(/\.pdf$/)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Content-Type', 'application/pdf');
    }
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  }
}));

// 4. Servir toda la carpeta public (para otros assets)
app.use('/public', express.static(path.join(__dirname, '..', 'public'), {
  setHeaders: (res, filepath) => {
    if (filepath.match(/\.(jpg|jpeg|png|gif|webp|svg)$/)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
  }
}));

// ============================================
// HEADERS ADICIONALES
// ============================================
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');

  if (req.path.includes('/api/auth') || req.path.includes('/api/users')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }

  next();
});

// ============================================
// SWAGGER
// ============================================
console.log('\n🔧 Configurando Swagger...');

const swaggerOptions = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Senado de Bolivia API',
      version: '1.0.0',
      description: 'API Segura para el portal del Senado de Bolivia',
    },
    servers: [{ url: `http://${process.env.HOST || 'localhost'}:${process.env.PORT || 3000}` }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
  },
  apis: [path.join(__dirname, 'controllers/*.js')],
};

const swaggerSpec = swaggerJsdoc(swaggerOptions);
app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
  docExpansion: 'none',
  swaggerOptions: {
    validatorUrl: null,
    displayRequestDuration: true,
  },
}));

// ============================================
// IMPORTAR RUTAS
// ============================================
const authRoutes = require('./routes/auth.routes');
const usersRoutes = require('./routes/users.routes');
const contentRoutes = require('./routes/content.routes');
const legisladoresRoutes = require('./routes/legisladores.routes');
const tabsRoutes = require('./routes/tabs.routes');
const iconsRoutes = require('./routes/icons.routes');
const sesionesRoutes = require('./routes/sesiones.routes');
const comunicadosRoutes = require('./routes/comunicados.routes');
const avisosRoutes = require('./routes/avisos.routes');
const auditoriaRoutes = require('./routes/auditoria.routes');
const documentosLegislativosRoutes = require('./routes/documentosLegislativos.routes');
const legislativosCatalogosRoutes = require('./routes/legislativosCatalogos.routes');
const catalogosRoutes = require('./routes/catalogos.routes');
const tiposDestinatarioRoutes = require('./routes/tiposDestinatario.routes'); // 🔥 NUEVO
const marcoNormativoRoutes = require('./routes/marcoNormativo.routes'); // 🔥 NUEVO
const plenoCamaralRoutes = require('./routes/plenoCamaral.routes'); // 🔥 NUEVO
const sistemaRoutes = require('./routes/sistema.routes'); // 🔥 diagnóstico del servidor
const metricasRoutes = require('./routes/metricas.routes'); // 🔥 métricas históricas
const publicoRoutes = require('./routes/publico.routes'); // 🔥 métricas públicas (sin login)
const auditoriaFormalRoutes = require('./routes/auditoriaFormal.routes'); // 🔥 auditoría formal
const sesionesCalendarioRoutes = require('./routes/sesionesCalendario.routes'); // 🔥 calendario de sesiones

// Rate limiting específico
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);

// Rutas
app.use('/api/auth', authRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/content', contentRoutes);
app.use('/api/legisladores', legisladoresRoutes);
app.use('/api/tabs', tabsRoutes);
app.use('/api/icons', iconsRoutes);
// Calendario de sesiones camarales (público + admin).
// IMPORTANTE: debe ir ANTES de /api/sesiones, porque ese router tiene
// rutas con comodín (PUT/DELETE /:position) que capturarían /calendario.
app.use('/api/sesiones/calendario', sesionesCalendarioRoutes);

app.use('/api/sesiones', sesionesRoutes);
app.use('/api/comunicados', comunicadosRoutes);
app.use('/api/avisos', avisosRoutes);
app.use('/api/auditoria', auditoriaRoutes);

// Catálogos propios del módulo Legislación
app.use('/api/legislativos/catalogos', legislativosCatalogosRoutes);
app.use('/api/legislativos', documentosLegislativosRoutes);

app.use('/api/catalogos', catalogosRoutes);
app.use('/api/tipos-destinatario', tiposDestinatarioRoutes); // 🔥 NUEVO
app.use('/api/marco-normativo', marcoNormativoRoutes); // 🔥 NUEVO
app.use('/api/pleno-camaral', plenoCamaralRoutes); // 🔥 NUEVO

// Métricas históricas (solo SUPER_ADMIN): series, rutas, orígenes, anomalías
// Se registra ANTES que /api/sistema para que /api/sistema/metricas/*
// no sea capturado por el router general.
app.use('/api/sistema/metricas', metricasRoutes);

// Auditoría formal (solo SUPER_ADMIN): bitácora verificable + exportación
app.use('/api/sistema/auditoria', auditoriaFormalRoutes);

// Diagnóstico del sistema (solo SUPER_ADMIN): SSH, actividad, memoria
app.use('/api/sistema', sistemaRoutes);

// Métricas PÚBLICAS para dashboards externos (sin login).
// Solo datos agregados: nunca IPs, rutas ni orígenes.
app.use('/api/publico', publicoRoutes);

// ============================================
// RUTAS DEL SISTEMA
// ============================================
// CACHÉ DE LA ÚLTIMA CONEXIÓN SSH
//
// `last` tarda ~50ms y no conviene ejecutarlo en cada petición a /health.
// Se refresca como máximo una vez por minuto.
// ============================================
let cacheSSH = { valor: null, actualizado: 0 };
const CACHE_SSH_MS = 60 * 1000;

const puedeVerSSH = () => true; // el dato es público pero solo la fecha

const getUltimaSSHCacheado = async () => {
  const ahora = Date.now();

  if (ahora - cacheSSH.actualizado < CACHE_SSH_MS) {
    return cacheSSH.valor;
  }

  try {
    const { ultimaConexionSSHIso } = require('./utils/sshActivity');
    const valor = await ultimaConexionSSHIso();
    cacheSSH = { valor, actualizado: ahora };
    return valor;
  } catch {
    cacheSSH = { valor: null, actualizado: ahora };
    return null;
  }
};

// ============================================
/**
 * GET /api/health
 *
 * Diagnóstico público. Muestra el estado del servicio y la actividad
 * reciente con nombres neutros, sin exponer IPs ni rutas sensibles.
 *
 * Para el detalle completo (rutas, orígenes, IPs sospechosas) usar
 * GET /api/sistema/actividad y /api/sistema/seguridad con token SUPER_ADMIN.
 */
app.get('/api/health', async (req, res) => {
  const actividad = getResumenActividad();

  // Estado de la conexión a MongoDB (sin bloquear la respuesta)
  // Estado de la conexión a MongoDB.
  //
  // ⚠️ Solo se expone SI está conectado o no. El nombre de la base, el host
  // y los detalles del error se omiten a propósito: un endpoint público no
  // debe revelar la topología interna ni facilitar enumeración de datos.
  let mongo = { conectado: false, estado: 'desconocido' };

  try {
    const mongoose = require('mongoose');
    const st = mongoose.connection.readyState;
    const mapa = {
      0: 'desconectado',
      1: 'conectado',
      2: 'conectando',
      3: 'desconectando'
    };

    mongo.conectado = st === 1;
    mongo.estado = mapa[st] || 'desconocido';
  } catch (e) {
    mongo.estado = 'error';
  }

  // Última conexión SSH (solo la fecha; nunca usuario ni IP)
  const lastSSH = await getUltimaSSHCacheado();

  res.json({
    success: true,
    maxFileSize: '350 MB',
    ...actividad,
    // Última conexión SSH (solo fecha; sin usuario ni IP)
    lastSSH,
    database: mongo
  });
});

app.get('/api', (req, res) => {
  res.json({
    success: true,
    name: 'Senado de Bolivia API',
    version: '1.0.0',
    documentation: '/api/docs',
    requires_auth: true,
    maxFileSize: '350 MB'
  });
});

// ============================================
// AUDITORÍA Y LOGGING
// ============================================
app.use((req, res, next) => {
  const start = Date.now();

  res.on('finish', () => {
    const duration = Date.now() - start;
    const logData = {
      timestamp: new Date().toISOString(),
      method: req.method,
      path: req.path,
      ip: req.ip,
      statusCode: res.statusCode,
      duration: `${duration}ms`,
      userAgent: req.get('user-agent'),
    };

    if (req.path.includes('/api/auth') || res.statusCode >= 400) {
      console.log('🔐 AUDIT:', logData);
    }
  });

  next();
});

// ============================================
// 404
// ============================================
app.use('*', (req, res) => {
  console.warn(`⚠️  404: ${req.method} ${req.originalUrl} from ${req.ip}`);

  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  res.status(404).json({
    success: false,
    message: 'Recurso no encontrado',
  });
});

// ============================================
// 🔥 ERROR HANDLER CON CORS
// ============================================
app.use((err, req, res, next) => {
  console.error('🔥 ERROR:', {
    message: err.message,
    path: req.path,
    method: req.method,
    ip: req.ip,
    timestamp: new Date().toISOString(),
    stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
  });

  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Origin, X-Requested-With, Accept');

  let statusCode = 500;
  let message = 'Error interno del servidor';
  let code = 'SERVER_ERROR';

  if (err.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') {
      statusCode = 413;
      message = 'El archivo excede el tamaño máximo permitido (350 MB)';
      code = 'FILE_TOO_LARGE';
    } else {
      statusCode = 400;
      message = `Error al subir archivo: ${err.message}`;
      code = err.code;
    }
  }
  else if (err.name === 'ValidationError') {
    statusCode = 400;
    message = err.message;
    code = 'VALIDATION_ERROR';
  }
  else if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    message = 'Token inválido';
    code = 'INVALID_TOKEN';
  }
  else if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    message = 'Token expirado';
    code = 'TOKEN_EXPIRED';
  }
  else if (err.message && err.message.includes('CORS')) {
    statusCode = 403;
    message = 'Origen no permitido por CORS';
    code = 'CORS_ERROR';
  }
  else if (err.message && err.message.includes('rate limit')) {
    statusCode = 429;
    message = 'Demasiadas peticiones';
    code = 'RATE_LIMIT';
  }
  else if (err.message && err.message.includes('JSON inválido')) {
    statusCode = 400;
    message = 'JSON inválido en el body';
    code = 'INVALID_JSON';
  }
  else if (err.type === 'entity.too.large') {
    statusCode = 413;
    message = 'El body de la petición es demasiado grande (máx 350 MB)';
    code = 'PAYLOAD_TOO_LARGE';
  }

  res.status(statusCode).json({
    success: false,
    message: process.env.NODE_ENV === 'development' ? err.message : message,
    code: code,
    timestamp: new Date().toISOString(),
  });
});

// ============================================
// INICIALIZACIÓN
// ============================================
const PORT = process.env.PORT || 3000;

const startServer = async () => {
  try {
    const requiredVars = ['JWT_SECRET', 'MONGODB_URI'];
    requiredVars.forEach(varName => {
      if (!process.env[varName]) {
        throw new Error(`Variable ${varName} no definida en .env`);
      }
    });

    if (process.env.JWT_SECRET.length < 32) {
      throw new Error('JWT_SECRET debe tener al menos 32 caracteres');
    }

    const connectDB = require('./config/database');
    await connectDB();

    app.listen(PORT, '0.0.0.0', () => {
      console.log('\n' + '═'.repeat(60));
      console.log('✅ SERVIDOR SEGURO INICIADO');
      console.log('═'.repeat(60));
      console.log(`🚀 URL Local:    http://localhost:${PORT}`);
      console.log(`📚 Documentación: http://localhost:${PORT}/api/docs`);
      console.log(`🔌 Health Check:  http://localhost:${PORT}/api/health`);
      console.log('═'.repeat(60));
      console.log('\n📦 MÓDULOS DISPONIBLES:');
      console.log('   • /api/auth');
      console.log('   • /api/users');
      console.log('   • /api/content');
      console.log('   • /api/legisladores');
      console.log('   • /api/tabs');
      console.log('   • /api/icons');
      console.log('   • /api/sesiones');
      console.log('   • /api/comunicados');
      console.log('   • /api/avisos');
      console.log('   • /api/auditoria');
      console.log('   • /api/legislativos');
      console.log('   • /api/legislativos/catalogos');
      console.log('   • /api/catalogos');
      console.log('   • /api/tipos-destinatario        🔥 NUEVO');
      console.log('   • /api/marco-normativo           🔥 NUEVO');
      console.log('   • /api/pleno-camaral             🔥 NUEVO');
      console.log('   • /api/sistema                   🔐 solo SUPER_ADMIN');
      console.log('═'.repeat(60) + '\n');

      // ============================================
      // AUDITORÍA FORMAL
      // Inicializa la cadena de hashes leyendo el último registro.
      // Sin esto, la primera entrada del arranque podría duplicar
      // una secuencia y romper la cadena.
      // ============================================
      try {
        const { inicializarCadena } = require('./middleware/auditoria');
        inicializarCadena()
          .then(() => console.log('📋 [auditoria] Cadena de hashes inicializada'))
          .catch((e) => console.warn('⚠️  Cadena de auditoría:', e.message));
      } catch (e) {
        console.warn('⚠️  No se pudo inicializar la cadena de auditoría:', e.message);
      }

      // ============================================
      // VIGILANTE SSH
      // Revisa /var/log/auth.log cada N minutos y avisa por
      // Telegram/WhatsApp: intentos fallidos y accesos exitosos.
      // ============================================
      if (process.env.SSH_VIGILANCIA_ACTIVA !== 'false') {
        try {
          const vigilanteSSH = require('./utils/vigilanteSSH');
          vigilanteSSH.iniciar();
        } catch (e) {
          console.warn('⚠️  No se pudo iniciar el vigilante SSH:', e.message);
        }
      } else {
        console.log('ℹ️  Vigilante SSH desactivado (SSH_VIGILANCIA_ACTIVA=false)');
      }

      // ============================================
      // COLECTOR DE MÉTRICAS
      // Guarda un snapshot en MongoDB cada 5 minutos para poder
      // dibujar gráficos históricos y analizar el tráfico.
      // ============================================
      if (process.env.METRICAS_ACTIVA !== 'false') {
        try {
          const colector = require('./utils/colectorMetricas');
          colector.iniciar();

          // Guardar la ventana parcial al apagar, para no perder datos
          const guardarSalida = async (senal) => {
            console.log(`\n📊 Guardando ventana de métricas antes de cerrar (${senal})...`);
            await colector.guardarAlSalir();
            process.exit(0);
          };

          process.once('SIGINT', () => guardarSalida('SIGINT'));
          process.once('SIGTERM', () => guardarSalida('SIGTERM'));
        } catch (e) {
          console.warn('⚠️  No se pudo iniciar el colector de métricas:', e.message);
        }
      } else {
        console.log('ℹ️  Colector de métricas desactivado (METRICAS_ACTIVA=false)');
      }
    });

  } catch (error) {
    console.error('\n❌ ERROR CRÍTICO:', error.message);
    process.exit(1);
  }
};

startServer();