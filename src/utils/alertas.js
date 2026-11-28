// src/utils/alertas.js
//
// Sistema de alertas para eventos de seguridad.
//
// Envía notificaciones detalladas por WhatsApp (CallMeBot) y/o Telegram
// cuando ocurre algo relevante.
//
// Configuración en .env (todas opcionales: si faltan, no se envía nada):
//
//   # Telegram (recomendado)
//   ALERTA_TELEGRAM_TOKEN=1234567890:AAH...
//   ALERTA_TELEGRAM_CHAT_ID=6959800373
//
//   # WhatsApp via CallMeBot
//   ALERTA_WHATSAPP_TELEFONO=59171234567
//   ALERTA_WHATSAPP_APIKEY=123456
//
//   # Umbrales
//   ALERTA_FALLOS_LOGIN=10
//   ALERTA_ERRORES_500=5
//   ALERTA_MINUTOS_ANTISPAM=15

const https = require('https');

// ============================================
// CONFIGURACIÓN
// ============================================
const MINUTOS_ANTISPAM = Number(process.env.ALERTA_MINUTOS_ANTISPAM) || 15;
const VENTANA_ANTISPAM_MS = MINUTOS_ANTISPAM * 60 * 1000;

// ============================================
// ANTI-SPAM
// ============================================
const ultimaAlerta = new Map();

const yaEnviada = (clave) => {
  const ahora = Date.now();
  const previa = ultimaAlerta.get(clave);

  if (previa && ahora - previa < VENTANA_ANTISPAM_MS) {
    return true;
  }

  ultimaAlerta.set(clave, ahora);
  return false;
};

// ============================================
// UTILIDADES DE FORMATO
// ============================================

/** Formatea una fecha ISO a hora local legible: "28/11/2026 15:07:22" */
const fmtFecha = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);

  const dos = (n) => String(n).padStart(2, '0');

  return (
    `${dos(d.getDate())}/${dos(d.getMonth() + 1)}/${d.getFullYear()} ` +
    `${dos(d.getHours())}:${dos(d.getMinutes())}:${dos(d.getSeconds())}`
  );
};

/** Obtiene la IP pública del servidor (para el reporte). */
const ipServidor = () => {
  try {
    const os = require('os');
    const todas = [];

    for (const [nombre, ifaces] of Object.entries(os.networkInterfaces())) {
      for (const i of ifaces || []) {
        if (i.family === 'IPv4' && !i.internal) {
          todas.push({ iface: nombre, ip: i.address });
        }
      }
    }

    return todas.length ? todas.map((t) => `${t.ip} (${t.iface})`).join(', ') : 'desconocida';
  } catch {
    return 'desconocida';
  }
};

/** Bloque de contexto del servidor que se añade a cada alerta. */
const contexto = () => {
  const uptimeSeg = Math.floor(process.uptime());
  const h = Math.floor(uptimeSeg / 3600);
  const m = Math.floor((uptimeSeg % 3600) / 60);

  return [
    '',
    '─────────────────',
    `🖥️ Servidor: ${require('os').hostname()}`,
    `🌐 IP local: ${ipServidor()}`,
    `⏱️ Activo: ${h}h ${m}m`,
    `🕐 ${fmtFecha(new Date().toISOString())}`
  ].join('\n');
};

// ============================================
// ENVÍO HTTP
// ============================================
const peticionHttps = (url) => {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: 8000 }, (res) => {
      let datos = '';
      res.on('data', (c) => (datos += c));
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, datos }));
    });

    req.on('error', (e) => resolve({ ok: false, datos: e.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, datos: 'timeout' });
    });
  });
};

// ============================================
// CANALES
// ============================================
const enviarWhatsApp = async (mensaje) => {
  const telefono = process.env.ALERTA_WHATSAPP_TELEFONO;
  const apikey = process.env.ALERTA_WHATSAPP_APIKEY;

  if (!telefono || !apikey) {
    return { ok: false, omitido: true, canal: 'whatsapp', motivo: 'no configurado' };
  }

  const url =
    'https://api.callmebot.com/whatsapp.php' +
    `?phone=${encodeURIComponent(telefono)}` +
    `&text=${encodeURIComponent(mensaje)}` +
    `&apikey=${encodeURIComponent(apikey)}`;

  const r = await peticionHttps(url);

  if (!r.ok) console.warn('⚠️  [alertas] WhatsApp falló:', r.datos);

  return { ok: r.ok, canal: 'whatsapp', detalle: r.ok ? null : r.datos };
};

const enviarTelegram = async (mensaje) => {
  const token = process.env.ALERTA_TELEGRAM_TOKEN;
  const chatId = process.env.ALERTA_TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    return { ok: false, omitido: true, canal: 'telegram', motivo: 'no configurado' };
  }

  const url =
    `https://api.telegram.org/bot${token}/sendMessage` +
    `?chat_id=${encodeURIComponent(chatId)}` +
    `&text=${encodeURIComponent(mensaje)}` +
    '&parse_mode=HTML' +
    '&disable_web_page_preview=true';

  const r = await peticionHttps(url);

  if (!r.ok) console.warn('⚠️  [alertas] Telegram falló:', r.datos);

  return { ok: r.ok, canal: 'telegram', detalle: r.ok ? null : r.datos };
};

/**
 * Envía una alerta por todos los canales configurados.
 */
const enviar = async (titulo, cuerpo, clave = 'general', urgente = true) => {
  if (!urgente && yaEnviada(clave)) {
    console.log(`🔕 [alertas] "${clave}" enviada hace poco, se omite`);
    return { enviadas: [], omitida: true };
  }

  const mensaje = `${titulo}\n\n${cuerpo}${contexto()}`;

  const resultados = await Promise.allSettled([
    enviarWhatsApp(mensaje),
    enviarTelegram(mensaje)
  ]);

  const enviadas = resultados
    .map((r) => (r.status === 'fulfilled' ? r.value : null))
    .filter((r) => r && r.ok);

  if (enviadas.length > 0) {
    console.log(`📣 [alertas] Enviada por: ${enviadas.map((e) => e.canal).join(', ')}`);
  } else {
    console.warn('⚠️  [alertas] No se pudo enviar por ningún canal');
  }

  return { enviadas, omitida: false, mensaje };
};

// ============================================
// ALERTAS ESPECÍFICAS Y DETALLADAS
// ============================================

/**
 * Ataque al login del CMS.
 *
 * @param {object} info
 *   ip, usuario, email, fallos, ventanaMin, rutasAtacadas, userAgent,
 *   ipBloqueada, totalGlobal
 */
const alertarLoginSospechoso = async (info) => {
  const {
    ip,
    usuario,
    email,
    fallos,
    ventanaMin,
    rutasAtacadas = [],
    userAgent,
    totalGlobal
  } = info;

  const cuerpo = [
    '🚨 <b>INTENTOS FALLIDOS DE LOGIN</b>',
    '',
    `📍 <b>IP atacante:</b> ${ip}`,
    `👤 <b>Usuario probado:</b> ${usuario || email || 'desconocido'}`,
    `🔢 <b>Intentos:</b> ${fallos}`,
    `⏱️ <b>Ventana:</b> los últimos ${ventanaMin} minutos`,
    rutasAtacadas.length ? `🎯 <b>Rutas:</b> ${rutasAtacadas.join(', ')}` : null,
    userAgent ? `🖥️ <b>Navegador:</b> ${String(userAgent).slice(0, 120)}` : null,
    totalGlobal != null ? `📊 <b>Fallos totales del sistema:</b> ${totalGlobal}` : null,
    '',
    '🔧 <b>Qué hacer:</b>',
    `   1. Ver : sudo grep "${ip}" /var/log/nginx/access.log`,
    ip ? `   2. Bloquear: sudo ufw deny from ${ip} to any` : null,
    '   3. Cambiar contraseñas de usuarios con roles críticos'
  ]
    .filter((l) => l !== null)
    .join('\n');

  return enviar('🔴 Ataque detectado — Login del CMS', cuerpo, `login-${ip}`);
};

/**
 * Intentos SSH fallidos.
 */
const alertarSSH = (info) => {
  const { ip, cantidad, usuario, ultimoIntento } = info;

  const cuerpo = [
    '🚨 <b>INTENTOS SSH FALLIDOS</b>',
    '',
    `📍 <b>IP atacante:</b> ${ip || 'varias'}`,
    `👤 <b>Usuario probado:</b> ${usuario || 'root/admin'}`,
    `🔢 <b>Intentos nuevos:</b> ${cantidad}`,
    ultimoIntento ? `🕐 <b>Último intento:</b> ${ultimoIntento}` : null,
    '',
    '🔧 <b>Qué hacer:</b>',
    `   1. Ver detalle: sudo grep "${ip}" /var/log/auth.log | tail -20`,
    ip ? `   2. Bloquear: sudo ufw deny from ${ip} to any` : null,
    '   3. Instalar fail2ban si aún no lo tienes'
  ]
    .filter((l) => l !== null)
    .join('\n');

  return enviar('🔴 Ataque detectado — SSH', cuerpo, `ssh-${ip || 'varias'}`);
};

/**
 * Errores 500 repetidos.
 */
const alertarErroresAPI = (info) => {
  const { cantidad, ruta, ventanaMin, ultimoError } = info;

  const cuerpo = [
    '🟡 <b>ERRORES DEL SERVIDOR</b>',
    '',
    `🔢 <b>Cantidad:</b> ${cantidad} errores 5xx`,
    `⏱️ <b>Ventana:</b> ${ventanaMin} minutos`,
    ruta ? `🎯 <b>Ruta afectada:</b> ${ruta}` : null,
    ultimoError ? `💬 <b>Último mensaje:</b> ${String(ultimoError).slice(0, 200)}` : null,
    '',
    '🔧 <b>Qué revisar:</b>',
    '   pm2 logs sen --lines 50 --nostream',
    '   Verificar conexión a MongoDB'
  ]
    .filter((l) => l !== null)
    .join('\n');

  return enviar('🟡 Errores en el API', cuerpo, 'errores-500', false);
};

/**
 * Acceso desde una IP nunca vista.
 */
const alertarIPNueva = (info) => {
  const { ip, email, rol, fecha } = info;

  const cuerpo = [
    '🟡 <b>ACCESO DESDE IP NUEVA</b>',
    '',
    `👤 <b>Usuario:</b> ${email}`,
    rol ? `🎭 <b>Rol:</b> ${rol}` : null,
    `📍 <b>IP:</b> ${ip}`,
    fecha ? `🕐 <b>Hora:</b> ${fecha}` : null,
    '',
    '⚠️ Si <b>no fuiste tú</b>, cambia la contraseña inmediatamente.'
  ]
    .filter((l) => l !== null)
    .join('\n');

  return enviar('🟡 Acceso desde IP nueva', cuerpo, `ipnueva-${ip}`, false);
};

/**
 * El servicio se cayó o no responde.
 */
const alertarServicioCaido = (motivo) => {
  const cuerpo = [
    '🔴 <b>EL SERVICIO NO RESPONDE</b>',
    '',
    `💬 <b>Motivo:</b> ${motivo}`,
    '',
    '🔧 <b>Qué hacer:</b>',
    '   pm2 list',
    '   pm2 logs sen --lines 50 --nostream',
    '   pm2 restart sen --update-env'
  ].join('\n');

  return enviar('🔴 SERVICIO CAÍDO', cuerpo, 'servicio-caido', false);
};

/**
 * Resumen periódico (para el vigilante cada X horas).
 */
const alertarResumenPeriodico = (info) => {
  const {
    peticiones,
    autenticadas,
    errores,
    erroresAuth,
    ipsSospechosas,
    intentosSSH,
    topRutas
  } = info;

  const cuerpo = [
    '📊 <b>RESUMEN DE SEGURIDAD</b>',
    '',
    `📈 <b>Peticiones:</b> ${peticiones}`,
    `🔐 <b>Con token:</b> ${autenticadas}`,
    `❌ <b>Errores 5xx:</b> ${errores}`,
    `🚫 <b>Fallos de auth:</b> ${erroresAuth}`,
    intentosSSH != null ? `🖥️ <b>Intentos SSH fallidos:</b> ${intentosSSH}` : null,
    '',
    ipsSospechosas?.length
      ? `⚠️ <b>IPs sospechosas (${ipsSospechosas.length}):</b>\n` +
        ipsSospechosas
          .slice(0, 5)
          .map((s) => `   • ${s.ip} — ${s.fallos} fallos`)
          .join('\n')
      : '✅ Sin IPs sospechosas',
    topRutas?.length
      ? `\n🔥 <b>Rutas más pedidas:</b>\n` +
        topRutas
          .slice(0, 5)
          .map((r) => `   • ${r.clave} — ${r.valor}`)
          .join('\n')
      : null
  ]
    .filter((l) => l !== null)
    .join('\n');

  return enviar('📊 Resumen de seguridad', cuerpo, 'resumen-periodico', false);
};

/**
 * Prueba de configuración.
 */
const alertarPrueba = () => {
  const canales = [];

  if (process.env.ALERTA_TELEGRAM_TOKEN && process.env.ALERTA_TELEGRAM_CHAT_ID) {
    canales.push('✅ Telegram');
  } else {
    canales.push('❌ Telegram (sin configurar)');
  }

  if (process.env.ALERTA_WHATSAPP_TELEFONO && process.env.ALERTA_WHATSAPP_APIKEY) {
    canales.push('✅ WhatsApp');
  } else {
    canales.push('❌ WhatsApp (sin configurar)');
  }

  const cuerpo = [
    '✅ <b>PRUEBA DE ALERTAS</b>',
    '',
    'Si recibes este mensaje, las notificaciones funcionan.',
    '',
    '<b>Canales configurados:</b>',
    ...canales,
    '',
    '<b>Umbrales activos:</b>',
    `   • Fallos de login: ${process.env.ALERTA_FALLOS_LOGIN || 10} en 5 min`,
    `   • Errores 500: ${process.env.ALERTA_ERRORES_500 || 5} en 5 min`,
    `   • Anti-spam: ${MINUTOS_ANTISPAM} min por IP`
  ].join('\n');

  return enviar('✅ Prueba de alerta', cuerpo, 'prueba-' + Date.now(), true);
};

module.exports = {
  enviar,
  enviarWhatsApp,
  enviarTelegram,
  alertarLoginSospechoso,
  alertarSSH,
  alertarErroresAPI,
  alertarIPNueva,
  alertarServicioCaido,
  alertarResumenPeriodico,
  alertarPrueba,
  fmtFecha
};
