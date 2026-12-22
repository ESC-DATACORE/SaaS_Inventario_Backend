// src/utils/publicBaseUrl.js
//
// URL absoluta del backend para armar enlaces públicos (PDF compartido,
// archivos subidos, media de WhatsApp).
//
// BACKEND_URL a veces se configura sin protocolo
// ("saasinventariobackend-production.up.railway.app"). Un href así es
// RELATIVO: el navegador lo pega detrás de la ruta actual
// (/documento/saasinventario.../api/public/pdf/...) y la SPA cae al
// dashboard. Por eso se normaliza siempre: protocolo, sin "/" ni "/api" final.

function normalizeBaseUrl(raw) {
  let url = String(raw || '').split(',')[0].trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) {
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url);
    url = `${isLocal ? 'http' : 'https'}://${url}`;
  }
  return url.replace(/\/+$/, '').replace(/\/api$/i, '');
}

/** BACKEND_URL normalizada; si falta, se reconstruye del request o localhost. */
function backendBaseUrl(req) {
  const fromEnv = normalizeBaseUrl(process.env.BACKEND_URL);
  if (fromEnv) return fromEnv;
  if (req && typeof req.get === 'function' && req.get('host')) {
    const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
    return normalizeBaseUrl(`${proto}://${req.get('host')}`);
  }
  return `http://localhost:${process.env.PORT || 5001}`;
}

/**
 * FRONTEND_URL normalizada para enlaces que abre el cliente (QR del
 * desprendible, /ot/:token, portal, peritaje…). En producción FRONTEND_URL
 * puede traer varios orígenes separados por coma (también sirve para CORS):
 * pegarla tal cual dejaba "https://app,https://otro/ot/x" y el lector de QR
 * solo tomaba el primer dominio → abría la raíz (landing). Se toma el primero,
 * con protocolo y sin "/" final.
 */
function frontendBaseUrl(fallback = 'http://localhost:5173') {
  return normalizeBaseUrl(process.env.FRONTEND_URL) || fallback;
}

module.exports = { normalizeBaseUrl, backendBaseUrl, frontendBaseUrl };
