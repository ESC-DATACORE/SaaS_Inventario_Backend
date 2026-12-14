// backend/src/routes/impulsaWebhook.routes.js
//
// POST /api/webhooks/impulsa/:webhookKey — evento "Enviar a mi CRM" de Impulsa
// (Negocios y Actas de entrega). Sin JWT: la empresa se resuelve por la llave
// de la URL y se valida el token Bearer (cifrado en impulsa_tenant_configs).
// Guarda el crudo en impulsa_inbound_documents, responde enseguida con el
// objeto `Resultado` que espera Impulsa y después lo procesa (venta en
// borrador, services/impulsa/negocioImport.service.js). Si el proceso falla,
// el documento queda en la bandeja; Impulsa no tiene que reenviar.

const express = require('express');
const crypto = require('crypto');
const logger = require('../config/logger');
const { decryptToken } = require('../utils/metaTokenCrypto');

const router = express.Router();
const MAX_BYTES = 1024 * 1024;

const ok = { Exitoso: true, CantidadPaginas: 0, Error: null };
const fail = (msg) => ({ Exitoso: false, CantidadPaginas: 0, Error: { MensajeUsuario: msg } });

function sameSecret(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/** Negocio trae ID + IDCotizacion; el Acta, IDNegocio + Placa. */
function classify(body) {
  if (body && body.IDNegocio !== undefined && ('Placa' in body || 'RutaActa' in body)) {
    return { source: 'http_acta', externalId: `${body.IDNegocio}${body.Consecutivo ? `-${body.Consecutivo}` : ''}` };
  }
  if (body && body.ID !== undefined && ('IDCotizacion' in body || 'TotalVehiculo' in body)) {
    return { source: 'http_negocio', externalId: String(body.ID) };
  }
  return null;
}

router.post('/:webhookKey', async (req, res) => {
  try {
    if (Number(req.headers['content-length'] || 0) > MAX_BYTES) return res.status(413).json(fail('Payload demasiado grande'));

    const { ImpulsaTenantConfig, Tenant, ImpulsaInboundDocument } = require('../models');
    const cfg = await ImpulsaTenantConfig.findOne({
      where: { webhook_key: String(req.params.webhookKey || '').slice(0, 64) },
      include: [{ model: Tenant, as: 'tenant', attributes: ['id', 'schema_name', 'is_active'] }],
    });
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    let expected = null;
    try { expected = cfg ? decryptToken(cfg.webhook_token_enc) : null; } catch { expected = null; }
    // Misma respuesta para llave inexistente y token errado (no revelar cuál falló).
    if (!cfg || !cfg.tenant?.is_active || !sameSecret(token, expected)) return res.status(401).json(fail('No autorizado'));
    if (!cfg.enabled) return res.status(403).json(fail('Integración desactivada'));

    const body = req.body;
    const kind = classify(body);
    if (!kind) return res.status(400).json(fail('Tipo de evento no reconocido (se esperaba Negocio o Acta de entrega)'));

    const raw = JSON.stringify(body);
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    const { runWithTenantSchema } = require('../config/tenantContext');
    const schema = cfg.tenant.schema_name || null;
    const docId = await runWithTenantSchema(schema, async () => {
      const exists = await ImpulsaInboundDocument.findOne({ where: { tenant_id: cfg.tenant_id, file_hash: hash }, attributes: ['id'] });
      if (exists) return null;
      const created = await ImpulsaInboundDocument.create({
        tenant_id: cfg.tenant_id,
        source: kind.source,
        external_id: kind.externalId.slice(0, 60),
        file_name: null,
        file_hash: hash,
        remote_mtime: new Date(),
        payload: body,
        status: 'pending',
      });
      return created.id;
    });
    res.json(ok);
    if (docId) {
      setImmediate(() => {
        const { processDocument } = require('../services/impulsa/inbound.service');
        runWithTenantSchema(schema, () => processDocument(docId, { tenantId: cfg.tenant_id }))
          .catch((err) => logger.error(`[impulsa-webhook] Procesando ${docId}: ${err.message}`));
      });
    }
    return undefined;
  } catch (error) {
    logger.error('[impulsa-webhook] Error:', error);
    return res.status(500).json(fail('Error interno'));
  }
});

module.exports = router;
module.exports.classify = classify;
