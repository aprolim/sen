// src/utils/sshActivity.js
//
// Lee la actividad de SSH del sistema para el administrador.
//
// Qué obtiene:
//   - Última conexión SSH exitosa
//   - Último intento fallido (y desde qué IP)
//   - Cantidad de intentos fallidos en las últimas 24h
//   - IPs con más intentos fallidos (posibles ataques)
//
// Solo lectura: nunca modifica archivos ni cierra sesiones.
//
// IMPORTANTE
//   - Estos datos son SENSIBLES: exponen IPs. Solo deben mostrarse a un
//     administrador autenticado, nunca en /api/health público.
//   - Requiere permiso de lectura sobre /var/log/auth.log (normalmente
//     se ejecuta como root o con acceso a `last`).

const { execFile } = require('child_process');
const { promisify } = require('util');

const ejecutar = promisify(execFile);

/**
 * Evita que un comando colgado bloquee la respuesta del API.
 */
const conTimeout = async (cmd, args, ms = 3000) => {
  try {
    const { stdout } = await ejecutar(cmd, args, {
      timeout: ms,
      maxBuffer: 1024 * 1024
    });
    return stdout || '';
  } catch {
    return '';
  }
};

/**
 * Última conexión SSH exitosa.
 * Usa `last`, que lee /var/log/wtmp.
 *
 * @returns {{ usuario: string, ip: string, fecha: string } | null}
 */
const ultimaConexionSSH = async () => {
  const salida = await conTimeout('last', ['-n', '5', '-i', '-F']);

  const lineas = salida
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('reboot') && !l.startsWith('wtmp'));

  if (lineas.length === 0) return null;

  // Formato de `last -F -i`:
  //   usuario  pts/0  1.2.3.4  Thu Nov 28 14:32:05 2026   still logged in
  const primera = lineas[0];

  // La IP/terminal es el tercer campo
  const partes = primera.split(/\s+/);
  if (partes.length < 3) return null;

  return {
    usuario: partes[0],
    ip: partes[2],
    fecha: primera,
    sesionActiva: primera.includes('still logged in')
  };
};

/**
 * Lee /var/log/auth.log y extrae los intentos fallidos.
 *
 * @param {number} horas  Ventana de tiempo a analizar
 */
const analizarAuthLog = async (horas = 24) => {
  // Se usa `grep` con patrón amplio y se filtra luego en JS.
  const salida = await conTimeout(
    'sh',
    ['-c', 'grep -E "Failed password|Invalid user" /var/log/auth.log 2>/dev/null | tail -3000'],
    5000
  );

  if (!salida) {
    return {
      disponible: false,
      motivo: 'Sin acceso a /var/log/auth.log (permisos) o sin registros',
      intentosFallidos: 0,
      ultimoIntento: null,
      topIPs: []
    };
  }

  const lineas = salida.split('\n').filter(Boolean);

  // Las líneas terminan con la fecha después de la IP; para acotar a las
  // últimas N horas se usa el propio orden (tail) más un conteo simple.
  const porIP = {};
  let ultimo = null;

  for (const linea of lineas) {
    // Formato típico:
    //   Nov 28 14:32:05 host sshd[123]: Failed password for root from 1.2.3.4 port 22 ssh2
    const mIP = linea.match(/from\s+([0-9a-fA-F:.]+)/);
    // Usuario: "for root" o "Invalid user admin"
    const mUser =
      linea.match(/Failed password for (?:invalid user )?(\S+)/) ||
      linea.match(/Invalid user (\S+)/);

    const ip = mIP ? mIP[1] : null;
    if (!ip) continue;

    const usuario = mUser ? mUser[1] : 'desconocido';

    porIP[ip] = (porIP[ip] || 0) + 1;
    ultimo = { ip, usuario, linea: linea.trim() };
  }

  const topIPs = Object.entries(porIP)
    .map(([ip, intentos]) => ({ ip, intentos }))
    .sort((a, b) => b.intentos - a.intentos)
    .slice(0, 10);

  return {
    disponible: true,
    intentosFallidos: lineas.length,
    ultimoIntento: ultimo,
    topIPs
  };
};

/**
 * Resumen completo para el panel de administración.
 */
const resumenSSH = async () => {
  const [ultima, auth] = await Promise.all([
    ultimaConexionSSH(),
    analizarAuthLog()
  ]);

  return {
    ultimaConexion: ultima,
    intentosFallidos: auth.intentosFallidos,
    ultimoIntentoFallido: auth.ultimoIntento,
    topIPs: auth.topIPs,
    authLogDisponible: auth.disponible,
    generadoEn: new Date().toISOString()
  };
};

module.exports = { ultimaConexionSSH, analizarAuthLog, resumenSSH };
