// backend/src/services/billing/billingAccess.service.js
//
// Control de acceso por cartera: Pitbox se cobra desde una empresa de la
// plataforma (ESC DATACORE, configurable en platform_billing_config). Cada
// empresa cliente con el control activo se liga a su cliente en esa empresa y
// su acceso depende de las facturas que tenga sin pagar ahí:
//
//   - Cada factura tiene un "corte": el primer día de corte (ej. el 10) en o
//     después de su vencimiento.
//   - reminder_days antes del corte → aviso por correo y WhatsApp.
//   - Llega el corte sin pagar → 'warning': todo funciona, con aviso en pantalla.
//   - Pasan grace_days desde el corte → 'read_only': consulta y descarga, sin
//     crear ni modificar.
//   - suspend_after_invoices facturas vencidas (por defecto 2) → 'suspended':
//     solo estado de cuenta y pago.
//   - Al pagar (Wompi o abono manual) se vuelve a evaluar y se reactiva sola.
//
// El superadmin puede dar una prórroga (billing_grace_until): hasta esa fecha
// el estado no pasa de 'warning'.
'use strict';

const crypto = require('crypto');
const { Op, QueryTypes } = require('sequelize');
const { sequelize } = require('../../config/database');
const logger = require('../../config/logger');
const { runWithTenantSchema } = require('../../config/tenantContext');
const { coToday, coDay, fmtCoDate } = require('../../utils/colombiaTime');
const { saleBalance } = require('../../utils/saleAmounts');
const { frontendBaseUrl } = require('../../utils/publicBaseUrl');

const STATES = ['ok', 'warning', 'read_only', 'suspended'];
const NOT_PAYABLE_TYPES = ['cotizacion', 'nota_credito', 'nota_debito'];

const httpError = (status, message) => Object.assign(new Error(message), { status, httpStatus: status });
const models = () => require('../../models');

// ────────────────────────────────────────────────────────────── fechas

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Primer día de corte en o después de `due` (YYYY-MM-DD). cutDay ≤ 28. */
function cutDateFor(due, cutDay) {
  const [y, m, d] = due.split('-').map(Number);
  const pad = (n) => String(n).padStart(2, '0');
  if (d <= cutDay) return `${y}-${pad(m)}-${pad(cutDay)}`;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${pad(nm)}-${pad(cutDay)}`;
}

// ──────────────────────────────────────────────────────── regla (pura)

/**
 * Estado de acceso a partir de las facturas sin pagar.
 * @param {object} p
 * @param {{due: string, balance: number}[]} p.unpaid  vencimiento YYYY-MM-DD y saldo
 * @param {string} p.today                             YYYY-MM-DD (Colombia)
 * @param {{cut_day, reminder_days, grace_days, suspend_after_invoices}} p.rule
 * @param {string|null} [p.graceUntil]                 prórroga del superadmin
 * @returns {{ state, overdue_count, total_due, overdue_due, oldest_cut, read_only_from,
 *             next_cut, notice: {kind, key, cut}|null }}
 */
function computeAccessState({ unpaid, today, rule, graceUntil = null }) {
  const items = unpaid
    .filter((u) => Number(u.balance) > 0 && u.due)
    .map((u) => ({ ...u, cut: cutDateFor(u.due, rule.cut_day) }))
    .sort((a, b) => a.cut.localeCompare(b.cut));
  const overdue = items.filter((u) => u.cut <= today);
  const upcoming = items.filter((u) => u.cut > today);
  const round = (n) => Math.round(n * 100) / 100;
  const total_due = round(items.reduce((s, u) => s + Number(u.balance), 0));
  const overdue_due = round(overdue.reduce((s, u) => s + Number(u.balance), 0));

  const oldest_cut = overdue[0]?.cut || null;
  const read_only_from = oldest_cut ? addDays(oldest_cut, rule.grace_days) : null;
  let state = 'ok';
  if (overdue.length) {
    const pastGrace = today >= read_only_from;
    if (pastGrace && overdue.length >= rule.suspend_after_invoices) state = 'suspended';
    else if (pastGrace) state = 'read_only';
    else state = 'warning';
  }
  const extended = !!(graceUntil && graceUntil >= today);
  if (extended && state !== 'ok') state = 'warning';

  const next_cut = upcoming[0]?.cut || null;
  // Aviso a enviar (una vez por clave): el recordatorio antes del corte o el
  // cambio a solo lectura / suspendida.
  let notice = null;
  if (state === 'suspended') notice = { kind: 'suspended', key: `susp:${overdue[overdue.length - 1].cut}`, cut: oldest_cut };
  else if (state === 'read_only') notice = { kind: 'read_only', key: `ro:${oldest_cut}`, cut: oldest_cut };
  else if (next_cut && addDays(next_cut, -rule.reminder_days) <= today) notice = { kind: 'reminder', key: `rem:${next_cut}`, cut: next_cut };

  return {
    state, overdue_count: overdue.length, total_due, overdue_due, oldest_cut, read_only_from, next_cut,
    grace_until: extended ? graceUntil : null, notice,
  };
}

// ───────────────────────────────────────────────── bloqueo (middleware)

// Rutas que siguen disponibles en solo lectura y suspendida.
const ALWAYS_ALLOWED = [/^\/api\/billing-access(\/|$)/, /^\/api\/auth(\/|$)/];
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Respuesta 402 si la empresa no puede hacer esta petición, o null. */
function accessBlock(tenant, req) {
  if (!tenant?.billing_control_enabled) return null;
  const state = tenant.billing_access_state;
  if (state !== 'read_only' && state !== 'suspended') return null;
  if (req.user?.impersonated_by) return null; // soporte entra siempre
  const path = (req.originalUrl || req.url || '').split('?')[0];
  if (ALWAYS_ALLOWED.some((re) => re.test(path))) return null;
  if (state === 'suspended') {
    return {
      success: false,
      code: 'BILLING_SUSPENDED',
      message: 'El acceso está suspendido por facturas vencidas. Paga en línea desde el estado de cuenta y el acceso se reactiva de inmediato.',
    };
  }
  if (READ_METHODS.has(String(req.method).toUpperCase())) return null;
  return {
    success: false,
    code: 'BILLING_READ_ONLY',
    message: 'Tu cuenta está en solo lectura por una factura vencida: puedes consultar y descargar, pero no crear ni modificar. Paga desde el estado de cuenta y se habilita de inmediato.',
  };
}

// ─────────────────────────────────────────────────────── configuración

const DEFAULT_CONFIG = { is_active: false, billing_tenant_id: null, cut_day: 10, reminder_days: 3, grace_days: 5, suspend_after_invoices: 2 };

async function getConfig() {
  try {
    const [row] = await sequelize.query('SELECT * FROM public.platform_billing_config WHERE id = 1', { type: QueryTypes.SELECT });
    return { ...DEFAULT_CONFIG, ...(row || {}) };
  } catch (err) {
    // Migración aún no corrida.
    return { ...DEFAULT_CONFIG };
  }
}

function intIn(v, min, max, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw httpError(400, `${label} debe ser un número entre ${min} y ${max}.`);
  return n;
}

async function saveConfig(input = {}) {
  const { Tenant } = models();
  const current = await getConfig();
  const next = {
    is_active: input.is_active !== undefined ? !!input.is_active : current.is_active,
    billing_tenant_id: input.billing_tenant_id !== undefined ? (input.billing_tenant_id || null) : current.billing_tenant_id,
    cut_day: intIn(input.cut_day ?? current.cut_day, 1, 28, 'El día de corte'),
    reminder_days: intIn(input.reminder_days ?? current.reminder_days, 0, 20, 'Los días de aviso'),
    grace_days: intIn(input.grace_days ?? current.grace_days, 0, 60, 'Los días con acceso completo'),
    suspend_after_invoices: intIn(input.suspend_after_invoices ?? current.suspend_after_invoices, 1, 12, 'Las facturas vencidas para suspender'),
  };
  if (next.billing_tenant_id) {
    const t = await Tenant.findByPk(next.billing_tenant_id, { attributes: ['id', 'schema_name'] });
    if (!t) throw httpError(400, 'La empresa que factura no existe.');
  }
  if (next.is_active && !next.billing_tenant_id) throw httpError(400, 'Elige la empresa que factura antes de activar el control.');
  await sequelize.query(`
    UPDATE public.platform_billing_config SET is_active = :is_active, billing_tenant_id = :billing_tenant_id,
      cut_day = :cut_day, reminder_days = :reminder_days, grace_days = :grace_days,
      suspend_after_invoices = :suspend_after_invoices, updated_at = NOW()
    WHERE id = 1`, { replacements: next });
  return getConfig();
}

function ruleFor(cfg, tenant) {
  return {
    cut_day: tenant?.billing_cut_day || cfg.cut_day,
    reminder_days: cfg.reminder_days,
    grace_days: cfg.grace_days,
    suspend_after_invoices: cfg.suspend_after_invoices,
  };
}

async function billingTenantOf(cfg) {
  if (!cfg.billing_tenant_id) return null;
  const { Tenant } = models();
  return Tenant.findByPk(cfg.billing_tenant_id);
}

/** Corre fn con el schema de la empresa que factura (o public si es legada). */
function inBillingSchema(billingTenant, fn) {
  return billingTenant.schema_name ? runWithTenantSchema(billingTenant.schema_name, fn) : fn();
}

// ─────────────────────────────────────────────────────── estado de cuenta

/** Facturas y remisiones con saldo del cliente en la empresa que factura. */
async function loadOpenDocuments(billingTenant, customerId, { withLinks = false } = {}) {
  return inBillingSchema(billingTenant, async () => {
    const { Sale } = models();
    const online = require('../onlinePayments/onlinePayment.service');
    const sales = await Sale.findAll({
      where: {
        tenant_id: billingTenant.id,
        customer_id: customerId,
        status: { [Op.notIn]: ['draft', 'cancelled'] },
        document_type: { [Op.notIn]: NOT_PAYABLE_TYPES },
        invoiced_in_sale_id: null,
      },
      order: [['sale_date', 'ASC']],
    });
    const canPay = withLinks && await online.isOnlinePaymentAvailable(billingTenant.id);
    const docs = [];
    for (const sale of sales) {
      const balance = sale.is_consolidated_invoice
        ? (await online.payableBalance(sale)).amount
        : Math.round(saleBalance(sale) * 100) / 100;
      if (!(balance > 0)) continue;
      const doc = {
        id: sale.id,
        number: sale.dian_invoice_number || sale.sale_number,
        document_type: sale.document_type,
        date: coDay(sale.sale_date),
        due: coDay(sale.due_date || sale.sale_date),
        total: Number(sale.total_amount),
        balance,
      };
      if (withLinks) {
        if (!sale.share_token) await sale.update({ share_token: crypto.randomUUID() });
        doc.view_url = `${frontendBaseUrl('')}/documento/${sale.share_token}`;
        doc.pay_url = canPay ? `${frontendBaseUrl('')}/pagar/${sale.share_token}` : null;
      }
      docs.push(doc);
    }
    return docs;
  });
}

async function ensureStatementToken(tenant) {
  if (tenant.billing_statement_token) return tenant.billing_statement_token;
  const token = crypto.randomBytes(24).toString('hex');
  const { Tenant } = models();
  await Tenant.update({ billing_statement_token: token }, { where: { id: tenant.id } });
  tenant.billing_statement_token = token;
  return token;
}

const statementUrl = (token) => `${frontendBaseUrl('')}/estado-cuenta/${token}`;

/** Estado de cuenta completo para la pantalla (empresa o enlace público). */
async function getStatement(tenant) {
  const cfg = await getConfig();
  const billingTenant = await billingTenantOf(cfg);
  const base = {
    enabled: !!(cfg.is_active && tenant.billing_control_enabled),
    state: tenant.billing_access_state || 'ok',
    company: tenant.business_name || tenant.company_name,
    biller: billingTenant ? (billingTenant.business_name || billingTenant.company_name) : null,
    documents: [],
  };
  if (!billingTenant || !tenant.billing_customer_id) return base;
  const docs = await loadOpenDocuments(billingTenant, tenant.billing_customer_id, { withLinks: true });
  const rule = ruleFor(cfg, tenant);
  const today = coToday();
  const result = computeAccessState({ unpaid: docs, today, rule, graceUntil: tenant.billing_grace_until });
  return {
    ...base,
    state: base.enabled ? result.state : 'ok',
    detail: summarize(result),
    rule,
    documents: docs.map((d) => {
      const cut = cutDateFor(d.due, rule.cut_day);
      return { ...d, cut, overdue: cut <= today };
    }),
  };
}

function summarize(r) {
  return {
    overdue_count: r.overdue_count, total_due: r.total_due, overdue_due: r.overdue_due,
    oldest_cut: r.oldest_cut, read_only_from: r.read_only_from, next_cut: r.next_cut, grace_until: r.grace_until,
  };
}

// ─────────────────────────────────────────────────────────── evaluación

/**
 * Recalcula y guarda el estado de una empresa. notify=true envía el aviso que
 * toque (una vez por clave).
 */
async function evaluateTenant(tenantId, { notify = true, cfg = null, billingTenant = null } = {}) {
  const { Tenant } = models();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) return null;
  cfg = cfg || await getConfig();
  billingTenant = billingTenant || await billingTenantOf(cfg);

  let state = 'ok';
  let detail = null;
  let result = null;
  if (cfg.is_active && billingTenant && tenant.billing_control_enabled && tenant.billing_customer_id) {
    const docs = await loadOpenDocuments(billingTenant, tenant.billing_customer_id);
    result = computeAccessState({ unpaid: docs, today: coToday(), rule: ruleFor(cfg, tenant), graceUntil: tenant.billing_grace_until });
    state = result.state;
    detail = summarize(result);
  }

  const previous = tenant.billing_access_state || 'ok';
  await Tenant.update(
    { billing_access_state: state, billing_state_detail: detail, billing_state_checked_at: new Date() },
    { where: { id: tenant.id } },
  );
  if (previous !== state) {
    logger.warn(`[billing-access] ${tenant.slug}: ${previous} → ${state}${detail ? ` (vencidas ${detail.overdue_count}, ${detail.overdue_due})` : ''}`);
  }

  let noticeSent = null;
  if (notify && result?.notice && result.notice.key !== tenant.billing_last_reminder_key) {
    try {
      noticeSent = await sendNotice({ tenant, billingTenant, result });
      await Tenant.update({ billing_last_reminder_key: result.notice.key }, { where: { id: tenant.id } });
    } catch (err) {
      logger.error(`[billing-access] No se pudo enviar el aviso a ${tenant.slug}: ${err.message}`);
    }
  }
  return { tenant_id: tenant.id, slug: tenant.slug, previous, state, detail, notice: noticeSent };
}

/** Corrida diaria: todas las empresas con el control activo (y limpia las que lo tenían y ya no). */
async function runAll({ notify = true } = {}) {
  const { Tenant } = models();
  const cfg = await getConfig();
  const billingTenant = await billingTenantOf(cfg);
  const tenants = await Tenant.findAll({
    where: { [Op.or]: [{ billing_control_enabled: true }, { billing_access_state: { [Op.ne]: 'ok' } }] },
    attributes: ['id'],
  });
  const results = [];
  for (const t of tenants) {
    try {
      results.push(await evaluateTenant(t.id, { notify, cfg, billingTenant }));
    } catch (err) {
      logger.error(`[billing-access] Error evaluando ${t.id}: ${err.message}`);
      results.push({ tenant_id: t.id, error: err.message });
    }
  }
  return results;
}

/**
 * Se llama después de registrar un abono en la empresa que factura: vuelve a
 * evaluar las empresas ligadas a ese cliente (reactivación inmediata). Nunca lanza.
 */
function onCustomerPayment(billingTenantId, customerId) {
  if (!billingTenantId || !customerId) return;
  setImmediate(async () => {
    try {
      const cfg = await getConfig();
      if (!cfg.is_active || cfg.billing_tenant_id !== billingTenantId) return;
      const { Tenant } = models();
      const linked = await Tenant.findAll({ where: { billing_customer_id: customerId, billing_control_enabled: true }, attributes: ['id'] });
      for (const t of linked) await evaluateTenant(t.id, { notify: false, cfg });
    } catch (err) {
      logger.warn(`[billing-access] Error reevaluando tras el pago del cliente ${customerId}: ${err.message}`);
    }
  });
}

// ─────────────────────────────────────────────────────────────── avisos

const money = (n) => `$ ${Math.round(Number(n) || 0).toLocaleString('es-CO')}`;

function noticeContent({ kind, companyName, biller, result, url, rule }) {
  const cut = fmtCoDate(result.notice.cut);
  const texts = {
    reminder: {
      subject: `Recordatorio de pago — ${biller}`,
      lead: `Te recordamos que el ${cut} es la fecha de corte de tu servicio Pitbox. Saldo pendiente: ${money(result.total_due)}.`,
      after: `Si llega el corte sin el pago, tendrás ${rule.grace_days} días más con todas las funciones; después la cuenta pasa a solo lectura.`,
    },
    read_only: {
      subject: `Tu cuenta Pitbox está en solo lectura — ${biller}`,
      lead: `Tu cuenta pasó a solo lectura por una factura vencida desde el ${cut}. Saldo vencido: ${money(result.overdue_due)}.`,
      after: 'Puedes consultar y descargar tu información, pero no crear ni modificar. Al pagar, el acceso se habilita de inmediato.',
    },
    suspended: {
      subject: `Tu cuenta Pitbox está suspendida — ${biller}`,
      lead: `Tu cuenta quedó suspendida porque tiene ${result.overdue_count} facturas vencidas. Saldo vencido: ${money(result.overdue_due)}.`,
      after: 'Al pagar en línea, el acceso se reactiva de inmediato.',
    },
  }[kind];
  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#1f2937">
      <h2 style="color:#111827;margin-bottom:8px">Hola, ${escapeHtml(companyName)}</h2>
      <p style="font-size:15px;line-height:1.5">${escapeHtml(texts.lead)}</p>
      <p style="font-size:14px;line-height:1.5;color:#4b5563">${escapeHtml(texts.after)}</p>
      <p style="margin:28px 0;text-align:center">
        <a href="${url}" style="background:#2563eb;color:#fff;text-decoration:none;padding:12px 26px;border-radius:8px;font-weight:bold;display:inline-block">Ver estado de cuenta y pagar</a>
      </p>
      <p style="font-size:12px;color:#6b7280">Puedes pagar con tarjeta, PSE o Nequi. Si ya pagaste, ignora este mensaje.<br>${escapeHtml(biller)}</p>
    </div>`;
  const whatsapp = `Hola ${companyName}. ${texts.lead} ${texts.after} Estado de cuenta y pago en línea: ${url}`;
  return { subject: texts.subject, html, whatsapp };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function sendNotice({ tenant, billingTenant, result }) {
  const { sendEmail } = require('../emailService');
  const { deliverWhatsApp } = require('../whatsappDelivery');
  const { eventTemplate } = require('../waEventTemplates');
  const { getCustomerWhatsappNumber } = require('../../utils/customerWhatsappPhone');
  const cfg = await getConfig();
  const token = await ensureStatementToken(tenant);
  const url = statementUrl(token);
  const customer = await inBillingSchema(billingTenant, () => models().Customer.findByPk(tenant.billing_customer_id));
  const companyName = tenant.business_name || tenant.company_name;
  const biller = billingTenant.business_name || billingTenant.company_name;
  const content = noticeContent({ kind: result.notice.kind, companyName, biller, result, url, rule: ruleFor(cfg, tenant) });
  const sent = { kind: result.notice.kind, email: [], whatsapp: null, errors: [] };

  const emails = [...new Set([customer?.email, tenant.email].filter(Boolean).map((e) => e.trim().toLowerCase()))];
  for (const to of emails) {
    try {
      await sendEmail({ to, subject: content.subject, html: content.html });
      sent.email.push(to);
    } catch (err) {
      sent.errors.push(`correo ${to}: ${err.message}`);
    }
  }

  const phone = getCustomerWhatsappNumber(customer) || tenant.phone;
  if (phone) {
    try {
      const amount = money(result.notice.kind === 'reminder' ? result.total_due : result.overdue_due);
      await deliverWhatsApp({
        tenantId: billingTenant.id,
        to: phone,
        body: content.whatsapp,
        allowWaLink: false,
        source: 'billing_access',
        template: eventTemplate(billingTenant, 'account_statement', [companyName, amount, fmtCoDate(result.notice.cut)], token),
      });
      sent.whatsapp = phone;
    } catch (err) {
      sent.errors.push(`WhatsApp ${phone}: ${err.message}`);
    }
  }
  logger.info(`[billing-access] Aviso ${result.notice.kind} a ${tenant.slug}: correo ${sent.email.join(', ') || '—'}, WhatsApp ${sent.whatsapp || '—'}${sent.errors.length ? ` (errores: ${sent.errors.join('; ')})` : ''}`);
  return sent;
}

// ─────────────────────────────────────────────── superadmin: ligar cliente

const digits = (v) => String(v || '').replace(/\D/g, '');
const nitBase = (v) => digits(String(v || '').split('-')[0]);

async function searchBillingCustomers(q, tenantTaxId = null) {
  const cfg = await getConfig();
  const billingTenant = await billingTenantOf(cfg);
  if (!billingTenant) throw httpError(400, 'Primero elige la empresa que factura.');
  return inBillingSchema(billingTenant, async () => {
    const { Customer } = models();
    const term = String(q || '').trim();
    const where = { tenant_id: billingTenant.id };
    if (term) {
      where[Op.or] = [
        { business_name: { [Op.iLike]: `%${term}%` } },
        { trade_name: { [Op.iLike]: `%${term}%` } },
        { first_name: { [Op.iLike]: `%${term}%` } },
        { tax_id: { [Op.iLike]: `%${digits(term) || term}%` } },
      ];
    } else if (tenantTaxId && nitBase(tenantTaxId)) {
      where.tax_id = { [Op.iLike]: `${nitBase(tenantTaxId)}%` };
    } else {
      return [];
    }
    const rows = await Customer.findAll({ where, limit: 20, order: [['business_name', 'ASC']] });
    return rows.map((c) => ({
      id: c.id,
      name: c.business_name || c.trade_name || [c.first_name, c.last_name].filter(Boolean).join(' '),
      tax_id: c.tax_id, email: c.email, mobile: c.mobile || c.phone,
    }));
  });
}

async function describeCustomer(customerId) {
  if (!customerId) return null;
  const cfg = await getConfig();
  const billingTenant = await billingTenantOf(cfg);
  if (!billingTenant) return null;
  const c = await inBillingSchema(billingTenant, () => models().Customer.findByPk(customerId));
  return c ? { id: c.id, name: c.business_name || c.trade_name || [c.first_name, c.last_name].filter(Boolean).join(' '), tax_id: c.tax_id, email: c.email } : null;
}

/** Guarda el control de una empresa y la reevalúa sin enviar avisos. */
async function saveTenantControl(tenantId, input = {}) {
  const { Tenant } = models();
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw httpError(404, 'Empresa no encontrada');
  const cfg = await getConfig();
  if (cfg.billing_tenant_id === tenant.id) throw httpError(400, 'La empresa que factura no puede controlarse a sí misma.');
  const patch = {};
  if (input.billing_control_enabled !== undefined) patch.billing_control_enabled = !!input.billing_control_enabled;
  if (input.billing_customer_id !== undefined) {
    patch.billing_customer_id = input.billing_customer_id || null;
    if (patch.billing_customer_id && !(await describeCustomer(patch.billing_customer_id))) {
      throw httpError(400, 'Ese cliente no existe en la empresa que factura.');
    }
  }
  if (input.billing_cut_day !== undefined) {
    patch.billing_cut_day = input.billing_cut_day === null || input.billing_cut_day === '' ? null : intIn(input.billing_cut_day, 1, 28, 'El día de corte');
  }
  if (input.billing_grace_until !== undefined) {
    const v = input.billing_grace_until || null;
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw httpError(400, 'Fecha de prórroga inválida.');
    patch.billing_grace_until = v;
  }
  const enabled = patch.billing_control_enabled ?? tenant.billing_control_enabled;
  const customer = patch.billing_customer_id !== undefined ? patch.billing_customer_id : tenant.billing_customer_id;
  if (enabled && !customer) throw httpError(400, 'Liga la empresa a su cliente en la empresa que factura antes de activar el control.');
  await Tenant.update(patch, { where: { id: tenant.id } });
  await ensureStatementToken(tenant);
  return evaluateTenant(tenant.id, { notify: false, cfg });
}

async function tenantByStatementToken(token) {
  if (!token || !/^[a-f0-9]{48}$/.test(token)) return null;
  const { Tenant } = models();
  return Tenant.findOne({ where: { billing_statement_token: token } });
}

module.exports = {
  STATES,
  cutDateFor,
  computeAccessState,
  accessBlock,
  getConfig,
  saveConfig,
  getStatement,
  evaluateTenant,
  runAll,
  onCustomerPayment,
  searchBillingCustomers,
  describeCustomer,
  saveTenantControl,
  ensureStatementToken,
  statementUrl,
  tenantByStatementToken,
  noticeContent,
};
