// backend/src/controllers/billing/billingAccess.controller.js
//
// Control de acceso por cartera (services/billing/billingAccess.service.js):
//   - Empresa (/api/billing-access): estado y estado de cuenta. Siempre
//     disponible, aun en solo lectura o suspendida (ver accessBlock).
//   - Público (/api/public/statement/:token): el enlace de los avisos.
//   - Superadmin (/api/superadmin/billing-access): regla global y control por empresa.
'use strict';

const svc = require('../../services/billing/billingAccess.service');
const logger = require('../../config/logger');
const audit = require('../../utils/audit');

const fail = (res, err, label) => {
  const status = err.httpStatus || err.status || 500;
  if (status >= 500) logger.error(`[billing-access] ${label}: ${err.stack || err.message}`);
  return res.status(status).json({ success: false, message: status >= 500 ? 'No se pudo completar la operación.' : err.message });
};

// ─────────────────────────────────────────────────────────────── empresa

async function status(req, res) {
  try {
    const t = req.tenant;
    const cfg = await svc.getConfig();
    const enabled = !!(cfg.is_active && t?.billing_control_enabled);
    res.json({ success: true, data: {
      enabled,
      state: enabled ? (t.billing_access_state || 'ok') : 'ok',
      detail: enabled ? t.billing_state_detail : null,
    } });
  } catch (err) { fail(res, err, 'status'); }
}

async function statement(req, res) {
  try {
    res.json({ success: true, data: await svc.getStatement(req.tenant) });
  } catch (err) { fail(res, err, 'statement'); }
}

async function refresh(req, res) {
  try {
    await svc.evaluateTenant(req.tenant_id, { notify: false });
    const { Tenant } = require('../../models');
    res.json({ success: true, data: await svc.getStatement(await Tenant.findByPk(req.tenant_id)) });
  } catch (err) { fail(res, err, 'refresh'); }
}

// ─────────────────────────────────────────────────────────────── público

async function publicStatement(req, res) {
  try {
    const tenant = await svc.tenantByStatementToken(req.params.token);
    if (!tenant) return res.status(404).json({ success: false, message: 'Enlace no válido.' });
    res.json({ success: true, data: await svc.getStatement(tenant) });
  } catch (err) { fail(res, err, 'publicStatement'); }
}

async function publicRefresh(req, res) {
  try {
    const tenant = await svc.tenantByStatementToken(req.params.token);
    if (!tenant) return res.status(404).json({ success: false, message: 'Enlace no válido.' });
    await svc.evaluateTenant(tenant.id, { notify: false });
    await tenant.reload();
    res.json({ success: true, data: await svc.getStatement(tenant) });
  } catch (err) { fail(res, err, 'publicRefresh'); }
}

// ──────────────────────────────────────────────────────────── superadmin

async function getConfig(req, res) {
  try {
    const { Tenant } = require('../../models');
    const { tenantScopeWhere } = require('../../middleware/platformScope');
    const cfg = await svc.getConfig();
    const tenants = await Tenant.findAll({
      where: tenantScopeWhere(req),
      attributes: ['id', 'slug', 'company_name', 'business_name', 'tax_id', 'is_active', 'billing_control_enabled',
        'billing_customer_id', 'billing_cut_day', 'billing_grace_until', 'billing_access_state', 'billing_state_detail',
        'billing_state_checked_at', 'billing_statement_token'],
      order: [['company_name', 'ASC']],
    });
    const list = [];
    for (const t of tenants) {
      list.push({
        ...t.get({ plain: true }),
        statement_url: t.billing_statement_token ? svc.statementUrl(t.billing_statement_token) : null,
        customer: t.billing_customer_id ? await svc.describeCustomer(t.billing_customer_id).catch(() => null) : null,
      });
    }
    res.json({ success: true, data: { config: cfg, tenants: list } });
  } catch (err) { fail(res, err, 'getConfig'); }
}

async function saveConfig(req, res) {
  try {
    const cfg = await svc.saveConfig(req.body || {});
    audit({ user_id: req.user?.id, action: 'billing_access.config', entity: 'platform_billing_config', changes: cfg, req });
    res.json({ success: true, data: cfg });
  } catch (err) { fail(res, err, 'saveConfig'); }
}

async function searchCustomers(req, res) {
  try {
    res.json({ success: true, data: await svc.searchBillingCustomers(req.query.q, req.query.tax_id) });
  } catch (err) { fail(res, err, 'searchCustomers'); }
}

async function saveTenant(req, res) {
  try {
    const result = await svc.saveTenantControl(req.params.tenantId, req.body || {});
    audit({ tenant_id: req.params.tenantId, user_id: req.user?.id, action: 'billing_access.tenant', entity: 'tenant', entity_id: req.params.tenantId, changes: { ...req.body, state: result?.state }, req });
    res.json({ success: true, data: result });
  } catch (err) { fail(res, err, 'saveTenant'); }
}

async function evaluateTenant(req, res) {
  try {
    res.json({ success: true, data: await svc.evaluateTenant(req.params.tenantId, { notify: !!req.body?.notify }) });
  } catch (err) { fail(res, err, 'evaluateTenant'); }
}

// ───────────────────────────────────────────── consumo de WhatsApp (superadmin)

const waUsage = () => require('../../services/billing/waUsage.service');

async function getWaUsage(req, res) {
  try {
    const cfg = await waUsage().getWaUsageConfig();
    res.json({ success: true, data: { config: cfg, products: await describeAll(cfg) } });
  } catch (err) { fail(res, err, 'getWaUsage'); }
}

async function saveWaUsage(req, res) {
  try {
    const cfg = await waUsage().saveWaUsageConfig(req.body || {});
    audit({ user_id: req.user?.id, action: 'billing_access.wa_usage', entity: 'platform_billing_config', changes: cfg, req });
    res.json({ success: true, data: { config: cfg, products: await describeAll(cfg) } });
  } catch (err) { fail(res, err, 'saveWaUsage'); }
}

/** Productos de Meta y de Nexa con su nombre, para la pantalla. */
function describeAll(cfg) {
  return waUsage().describeProducts({
    ...cfg.products,
    ...(cfg.nexa?.product_package ? { nexa_package: cfg.nexa.product_package } : {}),
    ...(cfg.nexa?.product_excess ? { nexa_excess: cfg.nexa.product_excess } : {}),
  });
}

/** PUT /wa-usage/nexa/:tenantId — habilitar Nexa en WhatsApp a una empresa y su plan. */
async function saveNexaTenant(req, res) {
  try {
    const plan = await waUsage().setNexaTenant(req.params.tenantId, req.body || {});
    audit({ user_id: req.user?.id, action: 'billing_access.nexa_tenant', entity: 'tenant', entity_id: req.params.tenantId, changes: plan, req });
    res.json({ success: true, data: plan });
  } catch (err) { fail(res, err, 'saveNexaTenant'); }
}

async function searchWaUsageProducts(req, res) {
  try {
    res.json({ success: true, data: await waUsage().searchBillingProducts(req.query.q) });
  } catch (err) { fail(res, err, 'searchWaUsageProducts'); }
}

async function waUsageMargin(req, res) {
  try {
    const { tenantScopeWhere } = require('../../middleware/platformScope');
    res.json({ success: true, data: await waUsage().marginReport(req.query.month || undefined, { tenantWhere: tenantScopeWhere(req) }) });
  } catch (err) { fail(res, err, 'waUsageMargin'); }
}

module.exports = {
  status, statement, refresh, publicStatement, publicRefresh, getConfig, saveConfig, searchCustomers, saveTenant, evaluateTenant,
  getWaUsage, saveWaUsage, searchWaUsageProducts, waUsageMargin, saveNexaTenant,
};
