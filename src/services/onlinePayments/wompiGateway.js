// backend/src/services/onlinePayments/wompiGateway.js
// Proveedor Wompi (Colombia), traído de SaaS Acueductos (Fase 3). Una
// instancia por empresa: cada una usa su propia cuenta Wompi.
// Credenciales: { public_key, private_key, events_secret, integrity_secret }.
//
// Estado normalizado: 'pending' | 'approved' | 'declined' | 'voided' | 'error'.
// Transacción normalizada:
//   { providerTransactionId, reference, status, amountInCents, currency, paymentMethodType, statusMessage, raw }
'use strict';

const { integritySignature, verifyEvent } = require('./wompiSignature');

const SANDBOX_API = 'https://sandbox.wompi.co/v1';
const PRODUCTION_API = 'https://production.wompi.co/v1';
const CHECKOUT_URL = 'https://checkout.wompi.co/p/';

class GatewayError extends Error {
  constructor(message, { httpStatus = 400, code = 'GATEWAY_ERROR' } = {}) {
    super(message);
    this.name = 'GatewayError';
    this.httpStatus = httpStatus;
    this.code = code;
  }
}

const STATUS_MAP = { PENDING: 'pending', APPROVED: 'approved', DECLINED: 'declined', VOIDED: 'voided', ERROR: 'error' };
const normalizeStatus = (s) => STATUS_MAP[String(s || '').toUpperCase()] || 'pending';

function normalizeTransaction(t, raw) {
  if (!t || !t.id) return null;
  return {
    providerTransactionId: String(t.id),
    reference: t.reference,
    status: normalizeStatus(t.status),
    amountInCents: Number(t.amount_in_cents),
    currency: t.currency || 'COP',
    paymentMethodType: t.payment_method_type || null,
    statusMessage: t.status_message || null,
    raw: raw || t,
  };
}

class WompiGateway {
  /** @param {object} opts { credentials, testMode, fetchImpl?, timeoutMs? } (fetchImpl permite probar sin red) */
  constructor({ credentials, testMode = true, fetchImpl, timeoutMs = 15000 } = {}) {
    this.credentials = credentials || {};
    this.testMode = !!testMode;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    // Con un fetch inyectado (pruebas) nunca se sale por el servicio local.
    this.useProxy = !fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  get providerCode() { return 'wompi'; }
  get apiBase() { return this.testMode ? SANDBOX_API : PRODUCTION_API; }

  /**
   * El firewall de Wompi (CloudFront) bloquea las IP de Railway ("Request
   * blocked", 403). Como con la DIAN, si hay WOMPI_SERVICE_URL (o, si no,
   * DIAN_SERVICE_URL) la consulta sale por dian-service (/api/wompi/forward),
   * que corre en un equipo con IP permitida. Sin esas variables (desarrollo
   * local, pruebas con fetchImpl) se llama directo.
   */
  async _send(path, key, signal) {
    const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': 'Pitbox/1.0' };
    const { parseServiceUrls, callWithFailover } = require('../../utils/serviceUrls');
    const urls = this.useProxy ? parseServiceUrls(process.env.WOMPI_SERVICE_URL || process.env.DIAN_SERVICE_URL) : [];
    if (!urls.length) {
      const res = await this.fetch(`${this.apiBase}${path}`, { headers, signal });
      return { status: res.status, text: await res.text().catch(() => '') };
    }
    const apiKey = process.env.DIAN_API_KEY || 'pitbox-dian-2026';
    return callWithFailover(urls, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/wompi/forward`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({ environment: this.testMode ? 'sandbox' : 'production', path, authorization: headers.Authorization }),
        signal,
      });
      if (res.status === 404) throw new GatewayError('El servicio local (dian-service) está desactualizado: falta /api/wompi/forward. Actualícelo y reinícielo.', { httpStatus: 502, code: 'WOMPI_PROXY_OUTDATED' });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new GatewayError(`El servicio local (dian-service) no pudo consultar Wompi (HTTP ${res.status}): ${t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)}`, { httpStatus: 502, code: 'WOMPI_PROXY_ERROR' });
      }
      const data = await res.json();
      return { status: Number(data.statusCode), text: String(data.body || '') };
    }, require('../../config/logger'));
  }

  /** GET a la API. auth 'public' (comercio, transacción por id) o 'private' (búsqueda por referencia). */
  async _request(path, { auth = 'public' } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const key = auth === 'private' ? this.credentials.private_key : this.credentials.public_key;
    try {
      const sent = await this._send(path, key, ctrl.signal);
      const res = { ok: sent.status >= 200 && sent.status < 300, status: sent.status };
      const text = sent.text;
      let body = {};
      try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
      if (!res.ok) {
        // Lo que Wompi (o el firewall delante de su API) explica: un 403 de
        // CloudFront/WAF llega en HTML, uno de Wompi trae error.type/reason.
        const detail = body?.error?.reason || body?.error?.type || body?.message
          || String(text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
        require('../../config/logger').warn(`[wompi] ${this.apiBase}${path.split('?')[0]} → ${res.status} ${String(text).slice(0, 300)}`);
        throw new GatewayError(`Wompi respondió ${res.status}${detail ? `: ${detail}` : ''}`, { httpStatus: res.status === 404 ? 404 : 502, code: 'WOMPI_API_ERROR' });
      }
      return body;
    } catch (err) {
      if (err instanceof GatewayError) throw err;
      throw new GatewayError(`No se pudo consultar Wompi: ${err.name === 'AbortError' ? 'tiempo agotado' : err.message}`, { httpStatus: 502, code: 'WOMPI_UNREACHABLE' });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Checkout web (redirección). Monto en centavos; la firma de integridad la calcula el servidor. */
  createCheckout({ reference, amountInCents, currency = 'COP', redirectUrl, customer = {} }) {
    const { public_key: publicKey, integrity_secret: integritySecret } = this.credentials;
    if (!publicKey || !integritySecret) throw new GatewayError('Wompi no está configurado', { httpStatus: 409, code: 'PROVIDER_NOT_CONFIGURED' });
    const cents = String(amountInCents);
    if (!/^\d+$/.test(cents) || cents === '0') throw new GatewayError('Monto inválido para Wompi', { httpStatus: 400, code: 'INVALID_AMOUNT' });
    const signature = integritySignature({ reference, amountInCents: cents, currency, integritySecret });

    const params = {
      'public-key': publicKey,
      currency,
      'amount-in-cents': cents,
      reference,
      'signature:integrity': signature,
    };
    if (redirectUrl) params['redirect-url'] = redirectUrl;
    const cd = {
      'customer-data:email': customer.email,
      'customer-data:full-name': customer.fullName,
      'customer-data:phone-number': customer.phone,
      'customer-data:legal-id': customer.legalId,
      'customer-data:legal-id-type': customer.legalIdType,
    };
    for (const [k, v] of Object.entries(cd)) if (v) params[k] = String(v);
    return { checkoutUrl: `${CHECKOUT_URL}?${new URLSearchParams(params).toString()}`, testMode: this.testMode };
  }

  /** Verifica la firma del evento y lo normaliza. rawBody: Buffer | string | objeto ya parseado. */
  handleWebhook(rawBody, headers = {}) {
    let event = rawBody;
    if (Buffer.isBuffer(rawBody)) rawBody = rawBody.toString('utf8');
    if (typeof rawBody === 'string') {
      try { event = JSON.parse(rawBody); } catch { throw new GatewayError('Cuerpo del evento no es JSON', { httpStatus: 400, code: 'INVALID_BODY' }); }
    }
    if (!event || typeof event !== 'object') throw new GatewayError('Evento vacío', { httpStatus: 400, code: 'INVALID_BODY' });
    const header = headers['x-event-checksum'] || headers['X-Event-Checksum'];
    if (!verifyEvent(event, this.credentials.events_secret, header)) {
      throw new GatewayError('Firma del evento inválida', { httpStatus: 401, code: 'INVALID_SIGNATURE' });
    }
    if (event.event !== 'transaction.updated') return { ignored: true, eventName: event.event };
    const tx = normalizeTransaction(event.data && event.data.transaction, event);
    if (!tx) throw new GatewayError('Evento sin transacción', { httpStatus: 400, code: 'INVALID_BODY' });
    return { ignored: false, eventName: event.event, transaction: tx };
  }

  async getTransaction(providerTransactionId) {
    const body = await this._request(`/transactions/${encodeURIComponent(providerTransactionId)}`);
    return normalizeTransaction(body.data, body);
  }

  /** Busca por referencia (intentos que nunca llegaron por webhook). La más reciente o null. */
  async findTransactionByReference(reference) {
    const body = await this._request(`/transactions?reference=${encodeURIComponent(reference)}`, { auth: 'private' });
    const list = Array.isArray(body.data) ? body.data : [];
    if (!list.length) return null;
    const latest = [...list].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0];
    return normalizeTransaction(latest, body);
  }

  /** Prueba de conexión: la llave pública debe resolver el comercio. */
  async testConnection() {
    const body = await this._request(`/merchants/${encodeURIComponent(this.credentials.public_key)}`);
    return { ok: true, merchantName: body.data && body.data.name ? body.data.name : null };
  }
}

module.exports = { WompiGateway, GatewayError, normalizeTransaction, normalizeStatus, SANDBOX_API, PRODUCTION_API };
