// backend/src/services/impulsa/inbound.service.js
//
// Punto único para procesar lo que llega de Impulsa (impulsa_inbound_documents):
//   ftp_ot                  → OT espejo (otImport.service.js)
//   http_negocio / http_acta → venta en borrador (negocioImport.service.js)
// Los documentos de una empresa se procesan de a uno (cola en memoria por
// empresa): dos eventos seguidos del mismo negocio no crean dos ventas.
// Debe correr dentro del contexto de schema del tenant (runWithTenantSchema).

const { Op } = require('sequelize');
const logger = require('../../config/logger');

const HTTP_SOURCES = ['http_negocio', 'http_acta'];
const DONE = ['processed', 'superseded', 'discarded'];

const queues = new Map();
function serial(tenantId, fn) {
  const prev = queues.get(tenantId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(tenantId, next);
  next.finally(() => { if (queues.get(tenantId) === next) queues.delete(tenantId); }).catch(() => {});
  return next;
}

async function processDocument(docId, { tenantId, userId = null } = {}) {
  return serial(tenantId, async () => {
    const { ImpulsaInboundDocument } = require('../../models');
    const doc = await ImpulsaInboundDocument.findOne({ where: { id: docId, tenant_id: tenantId } });
    if (!doc) throw Object.assign(new Error('Documento no encontrado'), { status: 404 });
    if (doc.source === 'ftp_ot') return require('./otImport.service').processDocument(docId, { tenantId, userId });
    if (DONE.includes(doc.status)) return doc;
    return require('./negocioImport.service').processDocument(doc, { tenantId, userId });
  });
}

/** Negocios y actas pendientes (el más nuevo primero: deja a los viejos 'superseded'). */
async function processPendingHttp(tenantId, { limit = 100 } = {}) {
  const { ImpulsaInboundDocument } = require('../../models');
  const out = [];
  for (const source of HTTP_SOURCES) {
    // eslint-disable-next-line no-await-in-loop
    const pending = await ImpulsaInboundDocument.findAll({
      where: { tenant_id: tenantId, source, status: 'pending' },
      order: [['created_at', 'DESC']],
      attributes: ['id'],
      limit,
    });
    for (const { id } of pending) {
      // eslint-disable-next-line no-await-in-loop -- secuencial a propósito
      out.push(await processDocument(id, { tenantId }));
    }
  }
  return out;
}

/** Todo lo pendiente de la empresa: OT del FTP y eventos HTTP. */
async function processPending(tenantId) {
  const ot = await serial(tenantId, () => require('./otImport.service').processPending(tenantId));
  const http = await processPendingHttp(tenantId);
  return [...ot, ...http];
}

/**
 * Job de respaldo: eventos HTTP que quedaron pendientes (el webhook los
 * procesa al llegar; esto cubre un reinicio a mitad de camino). Solo toca los
 * que llevan más de 2 minutos esperando.
 */
async function processHttpBacklog() {
  const { ImpulsaTenantConfig, ImpulsaInboundDocument, Tenant } = require('../../models');
  const { runWithTenantSchema } = require('../../config/tenantContext');
  const configs = await ImpulsaTenantConfig.findAll({
    where: { enabled: true, webhook_key: { [Op.ne]: null } },
    include: [{ model: Tenant, as: 'tenant', attributes: ['id', 'schema_name', 'is_active'], where: { is_active: true } }],
  });
  let processed = 0;
  for (const cfg of configs) {
    try {
      // eslint-disable-next-line no-await-in-loop
      processed += await runWithTenantSchema(cfg.tenant.schema_name || null, async () => {
        const waiting = await ImpulsaInboundDocument.count({
          where: { tenant_id: cfg.tenant_id, source: HTTP_SOURCES, status: 'pending', created_at: { [Op.lt]: new Date(Date.now() - 2 * 60 * 1000) } },
        });
        if (!waiting) return 0;
        return (await processPendingHttp(cfg.tenant_id)).length;
      });
    } catch (err) {
      logger.warn(`[impulsa] Eventos pendientes de la empresa ${cfg.tenant_id}: ${err.message}`);
    }
  }
  return processed;
}

module.exports = { processDocument, processPending, processPendingHttp, processHttpBacklog, HTTP_SOURCES };
