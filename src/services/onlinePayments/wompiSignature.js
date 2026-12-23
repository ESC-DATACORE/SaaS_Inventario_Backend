// Firmas de Wompi (traído de SaaS Acueductos, Fase 3; docs.wompi.co).
//
// 1) FIRMA DE INTEGRIDAD (checkout/widget y creación de transacciones): SHA-256 simple (NO es HMAC) de
//      referencia + monto_en_centavos + moneda [+ fecha_de_expiración ISO-8601 si se usa] + secreto_de_integridad
//    Orden y algoritmo según docs.wompi.co (Widget & Checkout Web, "Paso 3: genera una firma de integridad").
//    El ejemplo de esa página (sk8-438k4-xmxm392-sn2m + 2490000 + COP + secreto → 37c84077…3bf5) se reproduce y
//    está fijado como vector en fase3.billing.test.js.
// 2) CHECKSUM DE EVENTOS (webhook transaction.updated): SHA-256 de los valores de los campos listados en
//    signature.properties (rutas dentro de `data`, en ese orden) + signature.timestamp + secreto_de_eventos.
//    Llega en signature.checksum y en el header X-Event-Checksum.
const crypto = require('crypto');

const sha256Hex = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function integritySignature({ reference, amountInCents, currency = 'COP', expirationTime, integritySecret }) {
  if (!reference || amountInCents === undefined || amountInCents === null || !integritySecret) {
    throw new Error('integritySignature requiere reference, amountInCents e integritySecret');
  }
  return sha256Hex(`${reference}${amountInCents}${currency}${expirationTime || ''}${integritySecret}`);
}

const getPath = (obj, dotted) => dotted.split('.').reduce((acc, k) => (acc === undefined || acc === null ? undefined : acc[k]), obj);

/** Checksum esperado para un evento. Devuelve null si el evento no trae la estructura de firma. */
function eventChecksum(event, eventsSecret) {
  const sig = event && event.signature;
  if (!sig || !Array.isArray(sig.properties) || !sig.properties.length || event.timestamp === undefined || !eventsSecret) return null;
  let concat = '';
  for (const prop of sig.properties) {
    const v = getPath(event.data, prop);
    if (v === undefined || v === null) return null; // propiedad ausente: no se firma con huecos
    concat += String(v);
  }
  return sha256Hex(`${concat}${event.timestamp}${eventsSecret}`);
}

/** Comparación en tiempo constante (hex, longitudes distintas = falso sin lanzar). */
function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a.toLowerCase(), 'utf8');
  const bb = Buffer.from(b.toLowerCase(), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Verifica un evento. headerChecksum (X-Event-Checksum) es opcional; si viene debe coincidir con el del cuerpo.
 * @returns {boolean}
 */
function verifyEvent(event, eventsSecret, headerChecksum) {
  const expected = eventChecksum(event, eventsSecret);
  if (!expected) return false;
  if (!safeEqualHex(expected, event.signature.checksum)) return false;
  if (headerChecksum && !safeEqualHex(expected, String(headerChecksum))) return false;
  return true;
}

module.exports = { sha256Hex, integritySignature, eventChecksum, verifyEvent, safeEqualHex };
