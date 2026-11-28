// src/config/mongoUri.js
//
// Devuelve la URI de MongoDB desde el .env, SIN fallback.
//
// Antes cada script hacía:
//   mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/senado_bolivia')
//
// Ese fallback es peligroso con autenticación activa: si la variable falta,
// el script intenta conectar sin credenciales y puede escribir en la base
// equivocada (o fallar con un error confuso de autenticación).
//
// Con esta función, un .env mal configurado falla de inmediato y con un
// mensaje claro, en lugar de conectarse en silencio sin usuario.

const dotenv = require('dotenv');

dotenv.config();

/**
 * @param {{ requireAuth?: boolean }} opciones
 *   requireAuth: si true, verifica que la URI incluya usuario:contraseña.
 */
const getMongoUri = (opciones = {}) => {
  const uri = process.env.MONGODB_URI;

  if (!uri || !uri.trim()) {
    console.error('\n❌ MONGODB_URI no está definida en el .env');
    console.error('   Formato esperado:');
    console.error('   MONGODB_URI=mongodb://USUARIO:CONTRASEÑA@localhost:27017/senado_bolivia?authSource=admin\n');
    process.exit(1);
  }

  // Verificación opcional de credenciales presentes
  if (opciones.requireAuth) {
    const trasProtocolo = uri.replace(/^mongodb(\+srv)?:\/\//, '');
    const tieneCredenciales = trasProtocolo.includes('@');
    if (!tieneCredenciales) {
      console.warn('\n⚠️  MONGODB_URI no incluye usuario:contraseña.');
      console.warn('   Si la base tiene autenticación activa, la conexión fallará.');
      console.warn('   Formato: mongodb://USUARIO:CONTRASEÑA@host:27017/base?authSource=admin\n');
    }
  }

  return uri;
};

module.exports = { getMongoUri };
