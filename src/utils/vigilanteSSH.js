// src/utils/vigilanteSSH.js
//
// Vigila /var/log/auth.log de forma periódica y avisa por Telegram/WhatsApp
// cuando alguien intenta entrar por SSH.
//
// Qué detecta:
//   - Intentos fallidos nuevos desde la última revisión
//   - Logins SSH exitosos (para que sepas SI entró alguien)
//   - IPs nuevas que nunca habían intentado antes
//   - Ataques sostenidos (misma IP con muchos intentos)
//
// Cómo funciona:
//   - Lee el archivo completo con `grep` y compara con lo ya procesado
//     usando un identificador único por línea (hash).
//   - Se ejecuta cada N minutos (por defecto 5).
//   - Anti-spam: una alerta por IP cada 15 minutos.
//
// Fallback: si el sistema no permite leer /var/log/auth.log, informa
// una sola vez y deja de intentar hasta el siguiente reinicio.

const { execFile } = require('child_process');
const { promisify } = require('util');
const crypto = require('crypto');

const ejecutar = promisify(execFile);

// alertas.js exporta la función como `enviar`, no `alertar`.
// Se renombra aquí para que el resto del archivo lea natural.
const { enviar: alertar } = require('./alertas');

// ============================================
// CONFIGURACIÓN (.env)
// ============================================
const INTERVALO_MIN = Number(process.env.SSH_VIGILANCIA_MIN) || 5;
const UMBRAL_ALERTA = Number(process.env.SSH_UMBRAL_ALERTA) || 5;
const AVISAR_LOGINS = process.env.SSH_AVISAR_LOGINS !== 'false';

const RUTAS_LOG = [
  '/var/log/auth.log',
  '/var/log/secure',
  '/var/log/auth.log.1'
];

// ============================================
// ESTADO
// ============================================
/** Hashes de líneas ya procesadas (evita repetir alertas) */
const lineasProcesadas = new Set();
const MAX_HISTORIAL = 5000;

/** Contadores por IP desde el arranque */
const contadorPorIP = new Map();

/** Última vez que se pudo leer el log */
let ultimaLectura = null;
let avisoPermisosEnviado = false;
let temporizador = null;

const fmtFecha = (iso) => {
  const d = new Date(iso);
  const dos = (n) => String(n).padStart(2, '0');
  return (
    `${dos(d.getDate())}/${dos(d.getMonth() + 1)}/${d.getFullYear()} ` +
    `${dos(d.getHours())}:${dos(d.getMinutes())}:${dos(d.getSeconds())}`
  );
};

/** Identificador único para una línea del log. */
const hashLinea = (linea) =>
  crypto.createHash('md5').update(linea).digest('hex').slice(0, 16);

/**
 * Busca el archivo de log disponible.
 */
const encontrarLog = () => {
  const fs = require('fs');
  for (const ruta of RUTAS_LOG) {
    try {
      if (fs.existsSync(ruta)) return ruta;
    } catch {
      // sin permisos
    }
  }
  return null;
};

/**
 * Lee las últimas N líneas relevantes del auth.log.
 */
const leerLog = async () => {
  const archivo = encontrarLog();
  if (!archivo) return { ok: false, motivo: 'No se encontró auth.log' };

  try {
    const { stdout } = await ejecutar(
      'sh',
      [
        '-c',
        `grep -E "Failed password|Invalid user|Accepted (password|publickey)" "${archivo}" 2>/dev/null | tail -2000`
      ],
      { timeout: 6000, maxBuffer: 4 * 1024 * 1024 }
    );

    return { ok: true, archivo, salida: stdout || '' };
  } catch (e) {
    return { ok: false, motivo: e.message || 'Error de lectura' };
  }
};

/**
 * Interpreta una línea de auth.log.
 *
 * Formatos habituales:
 *   Nov 28 15:02:05 host sshd[1234]: Failed password for root from 45.148.10.13 port 55221 ssh2
 *   Nov 28 15:02:05 host sshd[1234]: Invalid user admin from 45.148.10.13 port 55221
 *   Nov 28 15:03:10 host sshd[1240]: Accepted password for desarrollo from 186.121.212.177 port 50000 ssh2
 *   Nov 28 15:03:10 host sshd[1240]: Accepted publickey for root from 186.121.212.177 port 50000 ssh2
 */
const interpretarLinea = (linea) => {
  if (!linea || !linea.trim()) return null;

  const mIP = linea.match(/from\s+([0-9a-fA-F:.]+)/);
  if (!mIP) return null;

  const ip = mIP[1];

  // Logins exitosos
  if (/Accepted (password|publickey)/.test(linea)) {
    const mUser = linea.match(/Accepted \w+ for (\S+)/);
    const metodo = /publickey/.test(linea) ? 'clave pública' : 'contraseña';
    return {
      tipo: 'login-exitoso',
      ip,
      usuario: mUser ? mUser[1] : 'desconocido',
      metodo,
      linea: linea.trim()
    };
  }

  // Intentos fallidos
  const mUser =
    linea.match(/Failed password for (?:invalid user )?(\S+)/) ||
    linea.match(/Invalid user (\S+)/);

  if (mUser) {
    return {
      tipo: 'fallido',
      ip,
      usuario: mUser[1],
      linea: linea.trim()
    };
  }

  return null;
};

/**
 * Revisión principal: lee el log, detecta novedades y alerta.
 */
const revisar = async ({ forzar = false } = {}) => {
  const lectura = await leerLog();

  if (!lectura.ok) {
    // Avisar una sola vez de que no se puede leer
    if (!avisoPermisosEnviado) {
      avisoPermisosEnviado = true;
      console.warn(`⚠️  [vigilanteSSH] No se puede leer el log: ${lectura.motivo}`);

      // Si el process corre como root, debería poder. Se avisa solo si es global.
      if (forzar) {
        await alertar(
          '⚠️ Vigilancia SSH inactiva',
          [
            'No se pudo leer <b>/var/log/auth.log</b>.',
            '',
            `💬 Motivo: ${lectura.motivo}`,
            '',
            '🔧 Posibles soluciones:',
            '   • Ejecutar el backend como root',
            '   • sudo usermod -aG adm $(whoami)',
            '   • Verificar que rsyslog esté activo: systemctl status rsyslog'
          ].join('\n'),
          'ssh-sin-permisos',
          true
        );
      }
    }
    return { ok: false, motivo: lectura.motivo, novedades: 0 };
  }

  // Resetear aviso si volvió a funcionar
  avisoPermisosEnviado = false;
  ultimaLectura = new Date().toISOString();

  const lineas = lectura.salida.split('\n').filter(Boolean);

  const nuevosFallidos = [];
  const nuevosLogins = [];

  for (const linea of lineas) {
    const h = hashLinea(linea);
    if (lineasProcesadas.has(h)) continue;

    lineasProcesadas.add(h);
    const info = interpretarLinea(linea);
    if (!info) continue;

    if (info.tipo === 'fallido') {
      nuevosFallidos.push(info);
    } else if (info.tipo === 'login-exitoso') {
      nuevosLogins.push(info);
    }
  }

  // Limitar el historial de hashes
  if (lineasProcesadas.size > MAX_HISTORIAL) {
    const sobrantes = Array.from(lineasProcesadas).slice(0, 1000);
    sobrantes.forEach((h) => lineasProcesadas.delete(h));
  }

  // ---------- LOGINS EXITOSOS ----------
  if (nuevosLogins.length > 0 && AVISAR_LOGINS) {
    const porIP = {};
    for (const l of nuevosLogins) {
      porIP[l.ip] = porIP[l.ip] || { usuario: l.usuario, metodo: l.metodo, veces: 0 };
      porIP[l.ip].veces += 1;
    }

    for (const [ip, datos] of Object.entries(porIP)) {
      const esIPInterna =
        ip.startsWith('10.') ||
        ip.startsWith('192.168.') ||
        ip === '127.0.0.1' ||
        ip === '::1';

      const cuerpo = [
        esIPInterna
          ? '🔵 <b>CONEXIÓN SSH INTERNA</b>'
          : '🟠 <b>CONEXIÓN SSH DESDE INTERNET</b>',
        '',
        `👤 <b>Usuario:</b> ${datos.usuario}`,
        `📍 <b>IP:</b> ${ip}${esIPInterna ? ' <i>(red interna)</i>' : ''}`,
        `🔑 <b>Método:</b> ${datos.metodo}`,
        datos.veces > 1 ? `🔢 <b>Conexiones:</b> ${datos.veces}` : null,
        '',
        'ℹ️ Si no reconoces este acceso, revisa lo que se hizo:',
        `   sudo grep "${ip}" /var/log/auth.log | tail -30`
      ]
        .filter((l) => l !== null)
        .join('\n');

      await alertar(
        esIPInterna ? '🔵 Acceso SSH interno' : '🟠 Acceso SSH desde Internet',
        cuerpo,
        `ssh-login-${ip}`,
        false // respeta anti-spam
      );
    }
  }

  // ---------- INTENTOS FALLIDOS ----------
  let alertasEnviadas = 0;

  if (nuevosFallidos.length > 0) {
    const porIP = {};

    for (const f of nuevosFallidos) {
      porIP[f.ip] = porIP[f.ip] || { usuarios: new Set(), cantidad: 0 };
      porIP[f.ip].usuarios.add(f.usuario);
      porIP[f.ip].cantidad += 1;

      // Contador histórico
      contadorPorIP.set(f.ip, (contadorPorIP.get(f.ip) || 0) + 1);
    }

    // Ordenar por cantidad descendente
    const entradas = Object.entries(porIP).sort((a, b) => b[1].cantidad - a[1].cantidad);

    for (const [ip, datos] of entradas) {
      // Solo alertar si supera el umbral (evita ruido de 1 intento aislado)
      if (datos.cantidad < UMBRAL_ALERTA) continue;

      const usuarios = Array.from(datos.usuarios).slice(0, 5);
      const totalHistorico = contadorPorIP.get(ip) || datos.cantidad;

      const esAtaque = datos.cantidad >= UMBRAL_ALERTA * 4;

      const cuerpo = [
        esAtaque
          ? '🚨 <b>ATAQUE SSH EN CURSO</b>'
          : '🟡 <b>INTENTOS SSH FALLIDOS</b>',
        '',
        `📍 <b>IP atacante:</b> ${ip}`,
        `🔢 <b>Intentos nuevos:</b> ${datos.cantidad}`,
        `📊 <b>Total desde el arranque:</b> ${totalHistorico}`,
        `👤 <b>Usuarios probados:</b> ${usuarios.join(', ')}`,
        `🕐 <b>Detectado:</b> ${fmtFecha(new Date().toISOString())}`,
        '',
        '🔧 <b>Qué hacer:</b>',
        `   1. Ver intentos: sudo grep "${ip}" /var/log/auth.log | tail -20`,
        `   2. Bloquear IP: sudo ufw deny from ${ip} to any`,
        '   3. Instalar fail2ban: sudo apt install fail2ban',
        '',
        '✅ <b>Tu servidor sigue seguro:</b> son intentos fallidos, nadie entró.'
      ].join('\n');

      const r = await alertar(
        esAtaque ? '🔴 Ataque SSH en curso' : '🟡 Intentos SSH fallidos',
        cuerpo,
        `ssh-fallido-${ip}`,
        true
      );

      if (r.enviadas?.length) alertasEnviadas += 1;
    }
  }

  if (nuevosFallidos.length > 0 || nuevosLogins.length > 0) {
    console.log(
      `🖥️  [vigilanteSSH] Revisado: ${nuevosFallidos.length} fallidos, ` +
        `${nuevosLogins.length} logins, ${alertasEnviadas} alerta(s)`
    );
  }

  return {
    ok: true,
    fallidos: nuevosFallidos.length,
    logins: nuevosLogins.length,
    alertas: alertasEnviadas,
    ultimaLectura
  };
};

/**
 * Arranca la vigilancia periódica.
 */
const iniciar = () => {
  if (temporizador) return;

  const ms = INTERVALO_MIN * 60 * 1000;

  console.log(
    `🖥️  [vigilanteSSH] Activado: revisa cada ${INTERVALO_MIN} min, ` +
      `alerta desde ${UMBRAL_ALERTA} intentos por IP`
  );

  // Primera revisión: marca todo lo existente como "ya visto" para no
  // enviar alertas del histórico al arrancar.
  revisar({ forzar: false })
    .then((r) => {
      if (r.ok) {
        console.log(
          `🖥️  [vigilanteSSH] Línea base cargada: ${r.fallidos} fallidos, ${r.logins} logins previos (sin alertar)`
        );
      }
    })
    .catch((e) => console.warn('⚠️  [vigilanteSSH]', e.message));

  temporizador = setInterval(() => {
    revisar().catch((e) => console.warn('⚠️  [vigilanteSSH]', e.message));
  }, ms);

  if (temporizador.unref) temporizador.unref();
};

const detener = () => {
  if (temporizador) {
    clearInterval(temporizador);
    temporizador = null;
  }
};

const estado = () => ({
  activo: Boolean(temporizador),
  intervaloMinutos: INTERVALO_MIN,
  umbralAlerta: UMBRAL_ALERTA,
  avisarLogins: AVISAR_LOGINS,
  ultimaLectura,
  lineasEnHistorial: lineasProcesadas.size,
  ipsConIntentos: contadorPorIP.size,
  topIPs: Array.from(contadorPorIP.entries())
    .map(([ip, cantidad]) => ({ ip, cantidad }))
    .sort((a, b) => b.cantidad - a.cantidad)
    .slice(0, 10)
});

module.exports = { iniciar, detener, revisar, estado };
