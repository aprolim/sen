// src/utils/regexSeguro.js
//
// Utilidades para construir expresiones regulares a partir de texto que
// llega del usuario.
//
// POR QUÉ HACE FALTA
//   `new RegExp(req.query.q)` sin escapar permite dos ataques:
//
//   1. ReDoS (denial of service por regex):
//        ?q=(a+)+$
//      Un patrón así consume CPU sin límite y cuelga el proceso Node.
//
//   2. Excepción no capturada:
//        ?q=[
//      Lanza SyntaxError: Invalid regular expression, y si no está dentro
//      de un try/catch, tumba el request o el proceso entero.
//
// USO
//   const { regexSeguro, regexSeguroLimitado } = require('../utils/regexSeguro');
//
//   // Búsqueda "contiene"
//   const rx = regexSeguro(req.query.q);
//   filtros.nombre = rx;
//
//   // Igual, pero devuelve null si el patrón es demasiado largo
//   const rx2 = regexSeguroLimitado(req.query.q, 100);

/** Longitud máxima por defecto de un patrón de búsqueda. */
const LONGITUD_MAXIMA = 200;

/**
 * Escapa los caracteres especiales de regex.
 *
 * Convierte "P.L. N° 12/2025" en "P\.L\. N° 12\/2025" para que se busque
 * literalmente y no como patrón.
 *
 * @param {*} texto
 * @returns {string}
 */
const escaparRegex = (texto) => String(texto ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Construye un RegExp que busca `texto` literalmente (sin interpretar
 * caracteres especiales). Devuelve `null` si el texto está vacío.
 *
 * Nunca lanza: si la construcción fallara por algún motivo, devuelve null
 * en lugar de propagar la excepción.
 *
 * @param {*} texto            Texto a buscar
 * @param {string} [flags]     Flags de RegExp ('i' por defecto)
 * @returns {RegExp|null}
 */
const regexSeguro = (texto, flags = 'i') => {
  if (texto === undefined || texto === null) return null;

  const limpio = String(texto).trim();
  if (!limpio) return null;

  try {
    return new RegExp(escaparRegex(limpio), flags);
  } catch {
    return null;
  }
};

/**
 * Igual que `regexSeguro` pero rechaza patrones más largos que `maximo`.
 *
 * Protege contra entradas gigantes que, aun escapadas, harían que MongoDB
 * evalúe una expresión desproporcionada.
 *
 * @param {*} texto
 * @param {number} [maximo]
 * @param {string} [flags]
 * @returns {RegExp|null}
 */
const regexSeguroLimitado = (texto, maximo = LONGITUD_MAXIMA, flags = 'i') => {
  if (texto === undefined || texto === null) return null;

  const limpio = String(texto).trim();
  if (!limpio) return null;
  if (limpio.length > maximo) return null;

  try {
    return new RegExp(escaparRegex(limpio), flags);
  } catch {
    return null;
  }
};

module.exports = {
  escaparRegex,
  regexSeguro,
  regexSeguroLimitado,
  LONGITUD_MAXIMA
};
