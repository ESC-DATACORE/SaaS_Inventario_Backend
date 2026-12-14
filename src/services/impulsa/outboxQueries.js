// backend/src/services/impulsa/outboxQueries.js
// Consultas del monitor de envíos a Impulsa (empresa y superadmin).
const { Op, fn, col } = require('sequelize');

async function outboxSummary(tenantId) {
  const { ImpulsaOutbox } = require('../../models');
  const rows = await ImpulsaOutbox.findAll({
    where: { tenant_id: tenantId },
    attributes: ['status', [fn('count', col('id')), 'n']],
    group: ['status'],
    raw: true,
  });
  const counts = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  const lastSent = await ImpulsaOutbox.max('sent_at', { where: { tenant_id: tenantId } });
  const { apiSettings } = require('./impulsaApiClient');
  return { counts, last_sent_at: lastSent || null, api_configured: apiSettings().configured };
}

/** Lista con el producto (sku, nombre) para la pantalla. */
async function listOutbox(tenantId, { status, offset, limit }) {
  const { ImpulsaOutbox, Product } = require('../../models');
  const where = { tenant_id: tenantId };
  if (status) where.status = String(status).split(',');
  const { rows, count } = await ImpulsaOutbox.findAndCountAll({
    where,
    order: [['updated_at', 'DESC']],
    offset,
    limit,
  });
  const ids = [...new Set(rows.map((r) => r.entity_id))];
  const products = ids.length ? await Product.findAll({ where: { id: { [Op.in]: ids }, tenant_id: tenantId }, attributes: ['id', 'sku', 'name'] }) : [];
  const byId = new Map(products.map((p) => [p.id, p]));
  return {
    rows: rows.map((r) => ({ ...r.get({ plain: true }), product: byId.get(r.entity_id) || null })),
    count,
  };
}

module.exports = { outboxSummary, listOutbox };
