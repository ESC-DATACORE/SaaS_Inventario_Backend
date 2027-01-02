// backend/src/services/billing/waUsage.service.js
//
// Consumo de WhatsApp de cada empresa y su cobro desde la empresa que factura
// Pitbox (ESC DATACORE, platform_billing_config.billing_tenant_id).
//
//   1. Medición: el webhook de estados de Meta trae `pricing` en cada mensaje
//      (billable + category). Cada mensaje cobrado suma 1 en
//      public.wa_usage_daily (empresa, número, día Colombia, categoría). El
//      mensaje se marca en wa_messages.pricing_category, así un estado repetido
//      no lo cuenta dos veces.
//   2. Cobro: la facturación recurrente (sales/recurringInvoices.service) con
//      wa_usage_mode 'include' u 'only' "reclama" el consumo sin facturar hasta
//      el día anterior al período (claimUsage): las filas quedan con billing_id
//      y ya no entran en otra factura. Si la venta no se pudo crear, se
//      devuelven (releaseUsage).
//   3. Margen: marginReport compara lo cobrado con lo que Meta factura
//      (pricing_analytics por número) a la TRM del mes, con el sobrecosto
//      (IVA de servicios digitales, diferencia cambiaria) de la configuración.
//   4. Nexa en WhatsApp (services/ai/nexaWhatsApp): cada conversación que Nexa
//      atiende en un día suma 1 en wa_usage_daily con category 'nexa' (aparte
//      de las categorías de Meta). Se cobra por mes: un paquete que incluye N
//      conversaciones + las adicionales a una tarifa (nexaLinesForClaim). Si un
//      mes se factura en dos cortes, el paquete no se repite y lo incluido se
//      descuenta una sola vez.
'use strict';

const { Op, QueryTypes } = require('sequelize');
const { sequelize } = require('../../config/database');
const logger = require('../../config/logger');
const { runWithTenantSchema } = require('../../config/tenantContext');
const { coToday } = require('../../utils/colombiaTime');

const httpError = (status, message) => Object.assign(new Error(message), { status, httpStatus: status });

const CATEGORIES = ['utility', 'marketing', 'authentication', 'service'];
const CATEGORY_LABELS = { utility: 'Utilidad', marketing: 'Marketing', authentication: 'Autenticación', service: 'Servicio' };

// Tarifas en COP por mensaje cobrado por Meta (ver conversación dic-26: dólar
// "pesimista" de $5.000 + 19 % IVA + 5 % diferencia cambiaria).
const DEFAULT_WA_USAGE = Object.freeze({
  rates: { utility: 15, marketing: 120, authentication: 15, service: 15 },
  products: {},
  min_margin_pct: 40,
  cost_overhead_pct: 25,
});

// Nexa atendiendo clientes por WhatsApp. Costo de IA estimado por conversación
// (varias respuestas, Groq): ~$60; con el respaldo de Claude, ~$300.
const NEXA_CATEGORY = 'nexa';
const DEFAULT_NEXA_PLAN = Object.freeze({
  package_price: 60000,  // COP al mes
  included: 300,         // conversaciones incluidas en el paquete
  excess_rate: 250,      // COP por conversación adicional
});

/** Categoría de precio de Meta → la nuestra (marketing_lite → marketing, authentication_international → authentication…). */
function normalizeCategory(category) {
  const c = String(category || '').toLowerCase();
  return CATEGORIES.find((k) => c.startsWith(k)) || 'utility';
}

/** YYYY-MM-DD en Colombia de un timestamp de Meta (segundos) o fecha. */
function coDayOf(at) {
  const ms = typeof at === 'number' || /^\d+$/.test(String(at || '')) ? Number(at) * 1000 : new Date(at || Date.now()).getTime();
  const d = new Date((Number.isFinite(ms) ? ms : Date.now()) - 5 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

// ───────────────────────────────────────────────────────── configuración

function mergeNexa(raw) {
  const n = raw && typeof raw === 'object' ? raw : {};
  const tenants = {};
  for (const [id, t] of Object.entries(n.tenants || {})) {
    if (!t || typeof t !== 'object') continue;
    tenants[id] = {
      allowed: t.allowed === true,
      package_price: t.package_price ?? null,
      included: t.included ?? null,
      excess_rate: t.excess_rate ?? null,
    };
  }
  return {
    package_price: n.package_price ?? DEFAULT_NEXA_PLAN.package_price,
    included: n.included ?? DEFAULT_NEXA_PLAN.included,
    excess_rate: n.excess_rate ?? DEFAULT_NEXA_PLAN.excess_rate,
    product_package: n.product_package || null,
    product_excess: n.product_excess || null,
    tenants,
  };
}

function mergeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  return {
    rates: { ...DEFAULT_WA_USAGE.rates, ...(cfg.rates || {}) },
    products: { ...(cfg.products || {}) },
    min_margin_pct: cfg.min_margin_pct ?? DEFAULT_WA_USAGE.min_margin_pct,
    cost_overhead_pct: cfg.cost_overhead_pct ?? DEFAULT_WA_USAGE.cost_overhead_pct,
    nexa: mergeNexa(cfg.nexa),
  };
}

/** Plan de Nexa de una empresa: el general con lo que Superadmin le cambió. */
function nexaPlanFor(cfg, tenantId) {
  const n = cfg.nexa || mergeNexa(null);
  const t = n.tenants?.[tenantId] || {};
  const pick = (k) => (t[k] !== null && t[k] !== undefined ? Number(t[k]) : Number(n[k]));
  return {
    allowed: t.allowed === true,
    package_price: pick('package_price'),
    included: pick('included'),
    excess_rate: pick('excess_rate'),
    custom: ['package_price', 'included', 'excess_rate'].some((k) => t[k] !== null && t[k] !== undefined),
  };
}

async function getWaUsageConfig() {
  const billing = require('./billingAccess.service');
  const cfg = await billing.getConfig();
  return { ...mergeConfig(cfg.wa_usage), billing_tenant_id: cfg.billing_tenant_id || null };
}

function numIn(v, min, max, label) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw httpError(400, `${label} debe estar entre ${min} y ${max}.`);
  return n;
}

async function saveWaUsageConfig(input = {}) {
  const current = await getWaUsageConfig();
  const next = mergeConfig({
    rates: Object.fromEntries(CATEGORIES.map((k) => [k, numIn(input.rates?.[k] ?? current.rates[k], 0, 100000, `La tarifa de ${CATEGORY_LABELS[k]}`)])),
    products: Object.fromEntries(CATEGORIES.map((k) => [k, (input.products?.[k] !== undefined ? input.products[k] : current.products[k]) || null]).filter(([, v]) => v)),
    min_margin_pct: numIn(input.min_margin_pct ?? current.min_margin_pct, 0, 95, 'El margen mínimo'),
    cost_overhead_pct: numIn(input.cost_overhead_pct ?? current.cost_overhead_pct, 0, 200, 'El sobrecosto'),
    nexa: {
      ...current.nexa,
      package_price: numIn(input.nexa?.package_price ?? current.nexa.package_price, 0, 100000000, 'El valor del paquete de Nexa'),
      included: Math.round(numIn(input.nexa?.included ?? current.nexa.included, 0, 1000000, 'Las conversaciones incluidas')),
      excess_rate: numIn(input.nexa?.excess_rate ?? current.nexa.excess_rate, 0, 1000000, 'El valor de la conversación adicional'),
      product_package: (input.nexa?.product_package !== undefined ? input.nexa.product_package : current.nexa.product_package) || null,
      product_excess: (input.nexa?.product_excess !== undefined ? input.nexa.product_excess : current.nexa.product_excess) || null,
    },
  });
  const ids = [...Object.values(next.products), next.nexa.product_package, next.nexa.product_excess].filter(Boolean);
  if (ids.length) {
    if (!current.billing_tenant_id) throw httpError(400, 'Elige primero la empresa que factura (Control de acceso por cartera).');
    const found = await inBillingTenant(current.billing_tenant_id, async (tenantId) => {
      const { Product } = require('../../models');
      return Product.findAll({ where: { id: ids, tenant_id: tenantId }, attributes: ['id'] });
    });
    const missing = ids.filter((id) => !found.some((p) => p.id === id));
    if (missing.length) throw httpError(400, 'Uno de los productos elegidos no existe en la empresa que factura.');
  }
  await sequelize.query('UPDATE public.platform_billing_config SET wa_usage = :wa::jsonb, updated_at = NOW() WHERE id = 1',
    { replacements: { wa: JSON.stringify(next) } });
  return getWaUsageConfig();
}

const optNum = (v, min, max, label) => (v === null || v === undefined || v === '' ? null : numIn(v, min, max, label));

/**
 * Superadmin: habilita Nexa en WhatsApp a una empresa y, si quiere, le pone un
 * plan distinto al general (null = el general).
 */
async function setNexaTenant(tenantId, input = {}) {
  const { Tenant } = require('../../models');
  const t = await Tenant.findByPk(tenantId, { attributes: ['id'] });
  if (!t) throw httpError(404, 'Empresa no encontrada.');
  const current = await getWaUsageConfig();
  const prev = current.nexa.tenants[tenantId] || {};
  const entry = {
    allowed: input.allowed !== undefined ? input.allowed === true : prev.allowed === true,
    package_price: input.package_price !== undefined ? optNum(input.package_price, 0, 100000000, 'El valor del paquete') : (prev.package_price ?? null),
    included: input.included !== undefined ? optNum(input.included, 0, 1000000, 'Las conversaciones incluidas') : (prev.included ?? null),
    excess_rate: input.excess_rate !== undefined ? optNum(input.excess_rate, 0, 1000000, 'El valor de la conversación adicional') : (prev.excess_rate ?? null),
  };
  if (entry.included !== null) entry.included = Math.round(entry.included);
  const nexa = { ...current.nexa, tenants: { ...current.nexa.tenants, [tenantId]: entry } };
  const { billing_tenant_id: _b, ...stored } = current;
  await sequelize.query('UPDATE public.platform_billing_config SET wa_usage = :wa::jsonb, updated_at = NOW() WHERE id = 1',
    { replacements: { wa: JSON.stringify({ ...stored, nexa }) } });
  return nexaPlanFor({ nexa }, tenantId);
}

/** ¿Superadmin le habilitó Nexa en WhatsApp a esta empresa? + su plan. */
async function nexaPlan(tenantId) {
  return nexaPlanFor(await getWaUsageConfig(), tenantId);
}

async function inBillingTenant(billingTenantId, fn) {
  const { Tenant } = require('../../models');
  const t = await Tenant.findByPk(billingTenantId, { attributes: ['id', 'schema_name'] });
  if (!t) throw httpError(400, 'La empresa que factura no existe.');
  return t.schema_name ? runWithTenantSchema(t.schema_name, () => fn(t.id)) : fn(t.id);
}

/** Productos de la empresa que factura, para elegir con cuál se cobra cada categoría. */
async function searchBillingProducts(q) {
  const { billing_tenant_id: billingTenantId } = await getWaUsageConfig();
  if (!billingTenantId) throw httpError(400, 'Elige primero la empresa que factura (Control de acceso por cartera).');
  return inBillingTenant(billingTenantId, async (tenantId) => {
    const { Product } = require('../../models');
    const term = String(q || '').trim();
    const where = { tenant_id: tenantId, is_active: true };
    if (term) where[Op.or] = [{ name: { [Op.iLike]: `%${term}%` } }, { sku: { [Op.iLike]: `%${term}%` } }];
    const rows = await Product.findAll({ where, limit: 20, order: [['name', 'ASC']], attributes: ['id', 'name', 'sku', 'product_type'] });
    return rows.map((p) => ({ id: p.id, name: p.name, sku: p.sku, product_type: p.product_type }));
  });
}

/** Nombres de los productos configurados (para la pantalla). */
async function describeProducts(products = {}) {
  const ids = Object.values(products).filter(Boolean);
  const { billing_tenant_id: billingTenantId } = await getWaUsageConfig();
  if (!ids.length || !billingTenantId) return {};
  const rows = await inBillingTenant(billingTenantId, async (tenantId) => {
    const { Product } = require('../../models');
    return Product.findAll({ where: { id: ids, tenant_id: tenantId }, attributes: ['id', 'name', 'sku'] });
  });
  const byId = new Map(rows.map((p) => [p.id, { id: p.id, name: p.name, sku: p.sku }]));
  return Object.fromEntries(Object.entries(products).map(([k, id]) => [k, byId.get(id) || null]));
}

// ──────────────────────────────────────────────────────────── medición

/** Suma un mensaje cobrado por Meta al consumo del día. */
async function recordBillable({ tenantId, phoneNumberId = '', category, at = null }) {
  if (!tenantId) return;
  await sequelize.query(`
    INSERT INTO public.wa_usage_daily (tenant_id, phone_number_id, day, category, messages)
    VALUES (:tenantId, :phone, :day, :category, 1)
    ON CONFLICT (tenant_id, phone_number_id, day, category) WHERE billing_id IS NULL
    DO UPDATE SET messages = public.wa_usage_daily.messages + 1, updated_at = NOW()`, {
    replacements: { tenantId, phone: String(phoneNumberId || ''), day: coDayOf(at), category: category === NEXA_CATEGORY ? NEXA_CATEGORY : normalizeCategory(category) },
  });
}

/** Una conversación atendida por Nexa (se llama una vez por conversación y día). */
async function recordNexaConversation({ tenantId, at = null }) {
  return recordBillable({ tenantId, phoneNumberId: '', category: NEXA_CATEGORY, at });
}

/**
 * Líneas del cobro de Nexa para el consumo pendiente, mes por mes.
 * @param {Array<{month, pending, billed}>} months  conversaciones sin facturar
 *        (pending) y ya facturadas antes (billed) de cada mes.
 */
function nexaLines(months, plan) {
  const lines = [];
  for (const { month, pending, billed } of [...months].sort((a, b) => a.month.localeCompare(b.month))) {
    const cur = Number(pending) || 0;
    const prev = Number(billed) || 0;
    if (cur <= 0) continue;
    const [y, m] = month.split('-');
    if (prev === 0) {
      lines.push({
        category: 'nexa_package', label: `Nexa WhatsApp ${m}/${y}`, month,
        messages: 1, rate: plan.package_price, amount: Math.round(plan.package_price * 100) / 100,
      });
    }
    const extra = Math.max(0, prev + cur - plan.included) - Math.max(0, prev - plan.included);
    if (extra > 0) {
      lines.push({
        category: 'nexa_extra', label: `Conversaciones adicionales Nexa ${m}/${y}`, month,
        messages: extra, rate: plan.excess_rate, amount: Math.round(extra * plan.excess_rate * 100) / 100,
      });
    }
  }
  return lines.filter((l) => l.amount > 0 || l.category === 'nexa_extra');
}

/** Valor de un conjunto de cantidades por categoría con las tarifas dadas. */
function priceUsage(counts, rates) {
  const lines = CATEGORIES.filter((k) => Number(counts[k]) > 0).map((k) => {
    const messages = Number(counts[k]);
    const rate = Number(rates[k]) || 0;
    return { category: k, label: CATEGORY_LABELS[k], messages, rate, amount: Math.round(messages * rate * 100) / 100 };
  });
  return { lines, total: lines.reduce((a, l) => a + l.amount, 0), messages: lines.reduce((a, l) => a + l.messages, 0) };
}

/** Consumo de una empresa en un mes (YYYY-MM), con valor estimado y cuánto ya se facturó. */
async function monthUsage(tenantId, month = coToday().slice(0, 7)) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw httpError(400, 'Mes inválido.');
  const rows = await sequelize.query(`
    SELECT category, SUM(messages)::int AS messages, SUM(CASE WHEN billing_id IS NULL THEN 0 ELSE messages END)::int AS billed
    FROM public.wa_usage_daily
    WHERE tenant_id = :tenantId AND to_char(day, 'YYYY-MM') = :month
    GROUP BY category`, { replacements: { tenantId, month }, type: QueryTypes.SELECT });
  const cfg = await getWaUsageConfig();
  const nexaRow = rows.find((r) => r.category === NEXA_CATEGORY);
  const metaRows = rows.filter((r) => r.category !== NEXA_CATEGORY);
  const counts = {};
  for (const r of metaRows) counts[normalizeCategory(r.category)] = (counts[normalizeCategory(r.category)] || 0) + Number(r.messages);
  const priced = priceUsage(counts, cfg.rates);
  return {
    month,
    ...priced,
    billed_messages: metaRows.reduce((a, r) => a + Number(r.billed), 0),
    // La empresa ve el valor solo si Pitbox se lo cobra (cliente ligado en la empresa que factura).
    rates: cfg.rates,
    nexa_conversations: Number(nexaRow?.messages || 0),
    nexa_plan: (({ allowed, package_price, included, excess_rate }) => ({ allowed, package_price, included, excess_rate }))(nexaPlanFor(cfg, tenantId)),
  };
}

// ─────────────────────────────────────────────────────────────── cobro

/** Empresa cliente ligada a un cliente de la empresa que factura. */
async function tenantForBillingCustomer(customerId) {
  const { Tenant } = require('../../models');
  return Tenant.findOne({ where: { billing_customer_id: customerId }, attributes: ['id', 'company_name'] });
}

/**
 * Reserva el consumo sin facturar de la empresa hasta `usageTo` (inclusive)
 * para una factura. Devuelve null si no hay consumo.
 * @returns {Promise<null|{ id, lines, total, messages, usage_from, usage_to }>}
 */
async function claimUsage({ tenantId, billingTenantId, usageTo, recurringInvoiceId = null, periodDate = null }) {
  const cfg = await getWaUsageConfig();
  return sequelize.transaction(async (transaction) => {
    const pending = await sequelize.query(`
      SELECT category, SUM(messages)::int AS messages, MIN(day) AS first_day
      FROM public.wa_usage_daily
      WHERE tenant_id = :tenantId AND billing_id IS NULL AND day <= :usageTo AND category <> :nexa
      GROUP BY category`, { replacements: { tenantId, usageTo, nexa: NEXA_CATEGORY }, type: QueryTypes.SELECT, transaction });
    const counts = {};
    for (const r of pending) {
      const k = normalizeCategory(r.category);
      counts[k] = (counts[k] || 0) + Number(r.messages);
    }
    const priced = priceUsage(counts, cfg.rates);
    const noProduct = priced.lines.filter((l) => !cfg.products[l.category]);
    if (noProduct.length) {
      throw httpError(400, `Falta el producto para cobrar los mensajes de ${noProduct.map((l) => l.label).join(', ')} (Superadmin → Control de acceso por cartera → Consumo de WhatsApp).`);
    }
    const metaLines = priced.lines.map((l) => ({ ...l, product_id: cfg.products[l.category] }));

    // Nexa: por mes, contra lo que ya se facturó de ese mes en cortes anteriores.
    const nexaMonths = await sequelize.query(`
      SELECT to_char(day, 'YYYY-MM') AS month,
             SUM(CASE WHEN billing_id IS NULL AND day <= :usageTo THEN messages ELSE 0 END)::int AS pending,
             SUM(CASE WHEN billing_id IS NOT NULL THEN messages ELSE 0 END)::int AS billed,
             MIN(CASE WHEN billing_id IS NULL AND day <= :usageTo THEN day END) AS first_day
      FROM public.wa_usage_daily
      WHERE tenant_id = :tenantId AND category = :nexa
      GROUP BY 1`, { replacements: { tenantId, usageTo, nexa: NEXA_CATEGORY }, type: QueryTypes.SELECT, transaction });
    const nexaPending = nexaMonths.filter((r) => Number(r.pending) > 0);
    const nLines = nexaLines(nexaPending, nexaPlanFor(cfg, tenantId));
    if (nLines.length) {
      const missing = nLines.some((l) => (l.category === 'nexa_package' ? !cfg.nexa.product_package : !(cfg.nexa.product_excess || cfg.nexa.product_package)));
      if (missing) throw httpError(400, 'Falta el producto para cobrar Nexa en WhatsApp (Superadmin → Control de acceso por cartera → Consumo de WhatsApp).');
    }
    const nexaLinesWithProduct = nLines.map((l) => ({
      ...l, product_id: l.category === 'nexa_package' ? cfg.nexa.product_package : (cfg.nexa.product_excess || cfg.nexa.product_package),
    }));

    if (!metaLines.length && !nexaPending.length) return null;
    const lines = [...metaLines, ...nexaLinesWithProduct];
    const total = lines.reduce((a, l) => a + l.amount, 0);
    const usageFrom = [...pending.map((r) => r.first_day), ...nexaPending.map((r) => r.first_day)]
      .filter(Boolean).map((d) => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10)).sort()[0];

    const [billing] = await sequelize.query(`
      INSERT INTO public.wa_usage_billings (tenant_id, billing_tenant_id, recurring_invoice_id, period_date, usage_to, lines, total)
      VALUES (:tenantId, :billingTenantId, :recurringInvoiceId, :periodDate, :usageTo, :lines::jsonb, :total)
      RETURNING id`, {
      replacements: { tenantId, billingTenantId, recurringInvoiceId, periodDate, usageTo, lines: JSON.stringify(lines), total },
      type: QueryTypes.SELECT, transaction,
    });
    // Mismo filtro que la suma de arriba, dentro de la misma transacción: lo
    // que llegue después (otro día o el mismo, ya facturado) queda abierto.
    await sequelize.query(`
      UPDATE public.wa_usage_daily SET billing_id = :id, updated_at = NOW()
      WHERE tenant_id = :tenantId AND billing_id IS NULL AND day <= :usageTo`, {
      replacements: { id: billing.id, tenantId, usageTo }, transaction,
    });
    return {
      id: billing.id, lines, total, messages: priced.messages, usage_from: usageFrom, usage_to: usageTo,
      nexa_conversations: nexaPending.reduce((a, r) => a + Number(r.pending), 0),
    };
  });
}

/** La factura no se creó: el consumo vuelve a quedar sin facturar. */
async function releaseUsage(billingId) {
  if (!billingId) return;
  await sequelize.transaction(async (transaction) => {
    await sequelize.query(`
      WITH moved AS (
        DELETE FROM public.wa_usage_daily WHERE billing_id = :id
        RETURNING tenant_id, phone_number_id, day, category, messages
      )
      INSERT INTO public.wa_usage_daily (tenant_id, phone_number_id, day, category, messages)
      SELECT tenant_id, phone_number_id, day, category, messages FROM moved
      ON CONFLICT (tenant_id, phone_number_id, day, category) WHERE billing_id IS NULL
      DO UPDATE SET messages = public.wa_usage_daily.messages + EXCLUDED.messages, updated_at = NOW()`,
    { replacements: { id: billingId }, transaction });
    await sequelize.query('DELETE FROM public.wa_usage_billings WHERE id = :id', { replacements: { id: billingId }, transaction });
  });
}

async function attachSale(billingId, saleId) {
  await sequelize.query('UPDATE public.wa_usage_billings SET sale_id = :saleId WHERE id = :id', { replacements: { id: billingId, saleId } });
}

/** Consumo ya reservado para una venta (reintento de una factura en borrador). */
async function billingForSale(saleId) {
  const [row] = await sequelize.query('SELECT * FROM public.wa_usage_billings WHERE sale_id = :saleId LIMIT 1',
    { replacements: { saleId }, type: QueryTypes.SELECT });
  return row || null;
}

const fmtDay = (d) => { const [y, m, dd] = String(d).slice(0, 10).split('-'); return `${dd}/${m}/${y}`; };

/** Texto para las notas de la factura. */
function usageNote(claim) {
  const meta = claim.lines.filter((l) => !String(l.category).startsWith('nexa'));
  const nexa = claim.lines.filter((l) => String(l.category).startsWith('nexa'));
  const notes = [];
  if (meta.length) {
    const parts = meta.map((l) => `${l.messages} ${l.label.toLowerCase()}`).join(', ');
    notes.push(`Consumo de WhatsApp del ${fmtDay(claim.usage_from)} al ${fmtDay(claim.usage_to)}: ${parts}.`);
  }
  if (nexa.length || claim.nexa_conversations) {
    const mm = (month) => { const [y, m] = String(month || '').split('-'); return `${m}/${y}`; };
    const parts = nexa.map((l) => (l.category === 'nexa_package' ? `paquete ${mm(l.month)}` : `${l.messages} adicionales en ${mm(l.month)}`)).join(', ');
    notes.push(`Nexa en WhatsApp: ${claim.nexa_conversations || 0} conversaciones atendidas hasta el ${fmtDay(claim.usage_to)}${parts ? ` (${parts})` : ''}.`);
  }
  return notes.join('\n');
}

/** Líneas de venta (formato del controlador de ventas) del consumo reservado. */
function saleItemsForClaim(claim) {
  return claim.lines.filter((l) => Number(l.messages) > 0 && Number(l.amount) > 0).map((l) => ({
    product_id: l.product_id,
    item_type: 'service',
    quantity: l.messages,
    unit_price: l.rate,
    discount_percentage: 0,
  }));
}

// ────────────────────────────────────────────────────────────── margen

function monthBounds(month) {
  const [y, m] = month.split('-').map(Number);
  const start = Date.UTC(y, m - 1, 1, 5) / 1000; // 00:00 Colombia
  const end = Date.UTC(y, m, 1, 5) / 1000;
  const lastDay = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { start, end, lastDay };
}

/**
 * Margen del mes por empresa: lo cobrado (consumo × tarifa) contra lo que
 * Meta factura por sus números, a la TRM del mes con el sobrecosto configurado.
 */
async function marginReport(month = coToday().slice(0, 7), { tenantWhere = {} } = {}) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw httpError(400, 'Mes inválido.');
  const { Tenant, TenantMetaConfig } = require('../../models');
  const cfg = await getWaUsageConfig();
  const { start, end, lastDay } = monthBounds(month);
  const today = coToday();
  const trmDay = lastDay < today ? lastDay : today;
  const trm = await require('../accounting/niifMeasurements.service').officialTrm(trmDay).catch(() => null);
  const warnings = [];
  if (!trm) warnings.push('No se pudo consultar la TRM oficial: el costo en pesos no se calculó.');

  const usage = await sequelize.query(`
    SELECT tenant_id, category, SUM(messages)::int AS messages
    FROM public.wa_usage_daily WHERE to_char(day, 'YYYY-MM') = :month
    GROUP BY tenant_id, category`, { replacements: { month }, type: QueryTypes.SELECT });

  const configs = await TenantMetaConfig.findAll({ where: { is_active: true }, attributes: ['tenant_id', 'own_waba_id', 'own_display_phone', 'own_access_token'] });
  const tenantIds = [...new Set([...usage.map((u) => u.tenant_id), ...configs.filter((c) => c.own_waba_id).map((c) => c.tenant_id)])];
  const tenants = tenantIds.length ? await Tenant.findAll({ where: { [Op.and]: [tenantWhere, { id: tenantIds }] }, attributes: ['id', 'company_name', 'billing_customer_id'] }) : [];

  // Costo de Meta por número (USD), una consulta por WABA.
  const costByPhone = new Map();
  const waCloud = require('../whatsappCloud.service');
  const metaClient = require('../meta/metaClient');
  const byWaba = new Map();
  for (const c of configs) if (c.own_waba_id && !byWaba.has(c.own_waba_id)) byWaba.set(c.own_waba_id, c);
  for (const [wabaId, c] of byWaba) {
    try {
      const token = await waCloud.resolveAccessToken(c);
      if (!token) throw new Error('sin token');
      const points = await metaClient.getPricingAnalytics({ wabaId, accessToken: token, start, end });
      for (const p of points) {
        const key = String(p.phone_number || '').replace(/\D/g, '');
        costByPhone.set(key, (costByPhone.get(key) || 0) + (Number(p.cost) || 0));
      }
    } catch (err) {
      const e = err.response?.data?.error;
      const why = e ? [e.message, e.error_user_msg, e.error_data?.details].filter(Boolean).join(' · ') : err.message;
      warnings.push(`No se pudo leer el costo de Meta de la cuenta ${wabaId}: ${why}`);
    }
  }

  const factor = 1 + Number(cfg.cost_overhead_pct || 0) / 100;
  const rows = tenants.map((t) => {
    const counts = {};
    const nexaConversations = usage.filter((x) => x.tenant_id === t.id && x.category === NEXA_CATEGORY)
      .reduce((a, u) => a + Number(u.messages), 0);
    for (const u of usage.filter((x) => x.tenant_id === t.id && x.category !== NEXA_CATEGORY)) {
      const k = normalizeCategory(u.category);
      counts[k] = (counts[k] || 0) + Number(u.messages);
    }
    const priced = priceUsage(counts, cfg.rates);
    // Solo es ingreso lo que se le cobra a alguien (empresa ligada a su cliente);
    // el consumo de la empresa que factura es costo propio.
    const billed = !!t.billing_customer_id;
    const revenue = billed ? priced.total : 0;
    const phone = String(configs.find((c) => c.tenant_id === t.id)?.own_display_phone || '').replace(/\D/g, '');
    const costUsd = phone ? (costByPhone.get(phone) || 0) : 0;
    const costCop = trm ? Math.round(costUsd * trm.rate * factor) : null;
    const marginPct = costCop != null && revenue > 0 ? Math.round(((revenue - costCop) / revenue) * 1000) / 10 : null;
    return {
      tenant_id: t.id,
      company_name: t.company_name,
      billed_to_customer: billed,
      phone: phone || null,
      messages: priced.messages,
      lines: priced.lines,
      revenue,
      meta_cost_usd: Math.round(costUsd * 10000) / 10000,
      meta_cost_cop: costCop,
      margin_pct: marginPct,
      below_min: marginPct != null && marginPct < Number(cfg.min_margin_pct),
      nexa_conversations: nexaConversations,
    };
  }).filter((r) => r.messages > 0 || r.meta_cost_usd > 0 || r.nexa_conversations > 0)
    .sort((a, b) => b.revenue - a.revenue);

  const total = (k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  const revenue = total('revenue');
  const costCop = trm ? total('meta_cost_cop') : null;
  return {
    month,
    trm: trm ? { rate: trm.rate, day: trmDay } : null,
    config: cfg,
    rows,
    totals: {
      messages: total('messages'),
      revenue,
      meta_cost_usd: Math.round(total('meta_cost_usd') * 10000) / 10000,
      meta_cost_cop: costCop,
      margin_pct: costCop != null && revenue > 0 ? Math.round(((revenue - costCop) / revenue) * 1000) / 10 : null,
    },
    warnings,
  };
}

module.exports = {
  CATEGORIES,
  CATEGORY_LABELS,
  DEFAULT_WA_USAGE,
  DEFAULT_NEXA_PLAN,
  NEXA_CATEGORY,
  nexaPlanFor,
  nexaPlan,
  setNexaTenant,
  nexaLines,
  recordNexaConversation,
  normalizeCategory,
  coDayOf,
  mergeConfig,
  getWaUsageConfig,
  saveWaUsageConfig,
  searchBillingProducts,
  describeProducts,
  recordBillable,
  priceUsage,
  monthUsage,
  tenantForBillingCustomer,
  claimUsage,
  releaseUsage,
  attachSale,
  billingForSale,
  usageNote,
  saleItemsForClaim,
  marginReport,
  monthBounds,
};
