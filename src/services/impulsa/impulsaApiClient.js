// backend/src/services/impulsa/impulsaApiClient.js
//
// Cliente de la API de inventario de Impulsa (referencias y existencias).
//
// La credencial es GENERAL de la plataforma (la emite Auteco para Pitbox), no
// de cada concesionario: vive solo en variables de entorno
// (IMPULSA_INV_API_URL, IMPULSA_INV_API_TOKEN). Lo único que separa a un
// concesionario de otro es X-Cod-Establecimiento, que sale SIEMPRE de la
// configuración de la empresa (impulsa_tenant_configs, editable solo por el
// superadmin), nunca de la petición del usuario.
//
// Impulsa responde HTTP 200 aunque la operación falle: hay que revisar
// `Exitoso` en el cuerpo.

const DEFAULT_TIMEOUT_MS = 20000;

class ImpulsaApiError extends Error {
  constructor(message, { code = 'api_error', status = null, body = null } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.body = body;
  }
}

function apiSettings() {
  const baseUrl = (process.env.IMPULSA_INV_API_URL || '').trim().replace(/\/+$/, '');
  const token = (process.env.IMPULSA_INV_API_TOKEN || '').trim();
  return { baseUrl, token, configured: !!(baseUrl && token) };
}

async function request(cfg, method, path, body, { timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  const { baseUrl, token, configured } = apiSettings();
  if (!configured) {
    throw new ImpulsaApiError('La API de inventario de Impulsa no está configurada en la plataforma (IMPULSA_INV_API_URL / IMPULSA_INV_API_TOKEN).', { code: 'not_configured' });
  }
  if (!cfg?.establishment_code) {
    throw new ImpulsaApiError('La empresa no tiene código de establecimiento de Impulsa.', { code: 'no_establishment' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(`${baseUrl}/${path.replace(/^\/+/, '')}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Cod-Establecimiento': cfg.establishment_code,
        ...(cfg.company_nit ? { 'X-Nit-Compania': cfg.company_nit } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    throw new ImpulsaApiError(err.name === 'AbortError' ? 'Impulsa no respondió a tiempo' : `No se pudo conectar con Impulsa: ${err.message}`, { code: 'network' });
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* respuesta no JSON */ }

  if (res.status === 401 || res.status === 403) {
    throw new ImpulsaApiError('Impulsa rechazó la credencial o el establecimiento', { code: 'unauthorized', status: res.status, body: json || text });
  }
  if (res.status === 429) {
    throw new ImpulsaApiError('Impulsa limitó las peticiones (429)', { code: 'rate_limited', status: 429, body: json || text });
  }
  if (!res.ok) {
    throw new ImpulsaApiError(`Impulsa respondió ${res.status}`, { status: res.status, body: json || text });
  }
  if (json && json.Exitoso === false) {
    const msg = json.MensajeUsuario || json.Error?.MensajeUsuario || json.Error?.Mensaje || json.Mensaje || 'Impulsa rechazó la operación';
    throw new ImpulsaApiError(msg, { code: 'rejected', status: res.status, body: json });
  }
  return json;
}

/** Catálogos (grupos, líneas, secciones, tarifas de IVA). Sirve de prueba de conexión. */
function getCatalogs(cfg, opts) {
  return request(cfg, 'GET', 'Catalogos', null, opts);
}

module.exports = { request, getCatalogs, apiSettings, ImpulsaApiError };
