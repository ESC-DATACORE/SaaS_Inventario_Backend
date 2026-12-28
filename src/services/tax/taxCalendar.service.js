// backend/src/services/tax/taxCalendar.service.js
//
// Calendario tributario por empresa.
//  - Obligaciones NACIONALES (DIAN): se generan solas desde las reglas del
//    Decreto 2229 de 2023 (taxCalendarRules) con el NIT y la configuración de
//    la empresa, más las correcciones centrales del superadmin
//    (public.tax_calendar_overrides).
//  - Lo demás (ICA, retención de ICA, PILA, nómina electrónica, impuestos
//    municipales...) depende del municipio: lo carga cada empresa, con
//    repetición opcional.
//  - Cada vencimiento se marca presentado / pagado / no aplica, con número de
//    formulario. Recordatorio por correo 7 y 3 días antes y aviso si se vence
//    sin presentar (a administradores y contadores + correos adicionales).
'use strict';

const { QueryTypes } = require('sequelize');
const { sequelize } = require('../../config/database');
const { getCurrentSchema, runWithTenantSchema } = require('../../config/tenantContext');
const { coToday } = require('../../utils/colombiaTime');
const logger = require('../../config/logger');
const rules = require('./taxCalendarRules');

const schema = () => getCurrentSchema() || 'public';
const T = (name) => `"${schema()}"."${name}"`;
const q = (sql, replacements = {}, opts = {}) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, ...opts });
const exec = (sql, replacements = {}, opts = {}) => sequelize.query(sql, { replacements, ...opts });
const err = (statusCode, message) => Object.assign(new Error(message), { statusCode });

const STATUSES = ['pendiente', 'presentada', 'pagada', 'no_aplica'];
const RECURRENCES = { none: 0, monthly: 1, bimonthly: 2, quarterly: 3, four_monthly: 4, semiannual: 6, annual: 12 };
const REMIND_DAYS = [7, 3];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const dateStr = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86400000);
}
function addMonthsIso(isoDate, months) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

async function loadTenant(tenantId) {
  const [t] = await q(`SELECT id, company_name, tax_id, dian_config FROM public.tenants WHERE id = :tenantId`, { tenantId });
  if (!t) throw err(404, 'Empresa no encontrada');
  return t;
}

async function getSettingsRow(tenantId, transaction) {
  const [row] = await q(`SELECT * FROM ${T('tax_calendar_settings')} WHERE tenant_id = :tenantId`, { tenantId }, { transaction });
  return row || null;
}

/** Configuración guardada, o la sugerida si la empresa aún no la ha hecho. */
async function getSetup(tenantId) {
  const tenant = await loadTenant(tenantId);
  const row = await getSettingsRow(tenantId);
  const suggestion = rules.suggestSetup(tenant);
  const obligations = rules.OBLIGATION_CODES.map((code) => ({ code, label: rules.OBLIGATIONS[code].label, article: rules.OBLIGATIONS[code].article }));
  if (!row) return { configured: false, settings: { enabled: true, extra_emails: [], whatsapp_enabled: true, extra_phones: [], ...suggestion }, suggestion, obligations };
  return {
    configured: true,
    settings: {
      enabled: row.enabled,
      taxpayer_type: row.taxpayer_type,
      nit: row.nit || suggestion.nit,
      obligations: row.obligations || [],
      iva_periodicity: row.iva_periodicity,
      extra_emails: row.extra_emails || [],
      whatsapp_enabled: row.whatsapp_enabled !== false,
      extra_phones: row.extra_phones || [],
      configured_at: row.created_at,
    },
    suggestion,
    obligations,
  };
}

async function saveSetup(tenantId, userId, body = {}) {
  const taxpayerType = rules.TAXPAYER_TYPES.includes(body.taxpayer_type) ? body.taxpayer_type : null;
  if (!taxpayerType) throw err(400, 'Elige el tipo de contribuyente');
  const nit = rules.nitDigits(body.nit);
  if (nit.length < 5) throw err(400, 'Escribe el NIT sin dígito de verificación');
  const obligations = [...new Set((body.obligations || []).filter((c) => rules.OBLIGATION_CODES.includes(c)))];
  const ivaPeriodicity = body.iva_periodicity === 'bimestral' ? 'bimestral' : 'cuatrimestral';
  const extraEmails = [...new Set((Array.isArray(body.extra_emails) ? body.extra_emails : String(body.extra_emails || '').split(/[,;\s]+/))
    .map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  const bad = extraEmails.find((e) => !EMAIL_RE.test(e));
  if (bad) throw err(400, `Correo inválido: ${bad}`);
  const { normalizeWhatsAppPhone } = require('../../utils/customerWhatsappPhone');
  const rawPhones = (Array.isArray(body.extra_phones) ? body.extra_phones : String(body.extra_phones || '').split(/[,;\n]+/))
    .map((p) => String(p).trim()).filter(Boolean);
  const badPhone = rawPhones.find((p) => !normalizeWhatsAppPhone(p));
  if (badPhone) throw err(400, `Celular inválido: ${badPhone}`);
  const extraPhones = [...new Set(rawPhones.map((p) => normalizeWhatsAppPhone(p)))];

  await exec(`
    INSERT INTO ${T('tax_calendar_settings')} (tenant_id, enabled, taxpayer_type, nit, obligations, iva_periodicity, extra_emails, whatsapp_enabled, extra_phones, updated_by)
    VALUES (:tenantId, :enabled, :taxpayerType, :nit, ARRAY[:obligations]::text[], :ivaPeriodicity, ARRAY[:extraEmails]::text[], :whatsappEnabled, ARRAY[:extraPhones]::text[], :userId)
    ON CONFLICT (tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled, taxpayer_type = EXCLUDED.taxpayer_type, nit = EXCLUDED.nit,
      obligations = EXCLUDED.obligations, iva_periodicity = EXCLUDED.iva_periodicity, extra_emails = EXCLUDED.extra_emails,
      whatsapp_enabled = EXCLUDED.whatsapp_enabled, extra_phones = EXCLUDED.extra_phones,
      updated_by = EXCLUDED.updated_by, updated_at = now()`, {
    tenantId, enabled: body.enabled !== false, taxpayerType, nit,
    obligations: obligations.length ? obligations : [''], ivaPeriodicity,
    extraEmails: extraEmails.length ? extraEmails : [''], userId: userId || null,
    whatsappEnabled: body.whatsapp_enabled !== false, extraPhones: extraPhones.length ? extraPhones : [''],
  });
  // ARRAY[''] evita el array vacío sin tipo; se limpia aquí.
  await exec(`UPDATE ${T('tax_calendar_settings')} SET obligations = array_remove(obligations, ''), extra_emails = array_remove(extra_emails, ''), extra_phones = array_remove(extra_phones, '') WHERE tenant_id = :tenantId`, { tenantId });
  const year = Number(coToday().slice(0, 4));
  await syncYear(tenantId, year);
  return getSetup(tenantId);
}

/** Correcciones centrales del año (superadmin). */
async function loadOverrides(year) {
  const rows = await q(`SELECT * FROM public.tax_calendar_overrides WHERE year = :year`, { year }).catch(() => []);
  const map = new Map();
  for (const r of rows) map.set(`${r.obligation_code}|${r.variant}|${r.period_key}|${r.digit_key}`, dateStr(r.due_date));
  return map;
}
const overrideFor = (map, code, variant, periodKey, digitKey) =>
  map.get(`${code}|${variant || ''}|${periodKey}|${digitKey}`) || map.get(`${code}|${variant || ''}|${periodKey}|*`) || null;

/** Vencimientos DIAN de un año para una configuración (sin tocar la BD). */
function computeDianItems(settings, year, overrides) {
  const opts = { taxpayerType: settings.taxpayer_type, ivaPeriodicity: settings.iva_periodicity };
  const items = [];
  for (const code of settings.obligations || []) {
    if (!rules.OBLIGATION_CODES.includes(code)) continue;
    const variant = rules.variantOf(code, opts);
    for (const d of rules.dueDatesFor(code, year, settings.nit, opts)) {
      const fixed = overrides ? overrideFor(overrides, code, variant, d.period_key, d.digit_key) : null;
      const suffix = variant && code === 'iva' ? ` ${variant}` : '';
      items.push({
        obligation_code: code,
        name: `${rules.OBLIGATIONS[code].label}${suffix}`,
        period_key: d.period_key,
        period_label: d.period_label,
        due_date: fixed || d.due_date,
        overridden: !!fixed,
      });
    }
  }
  return items;
}

/**
 * Crea/actualiza los vencimientos DIAN que caen en `year`. Nunca cambia uno ya
 * presentado/pagado; quita los pendientes que ya no aplican (obligación
 * desmarcada o cambio de periodicidad).
 */
async function syncYear(tenantId, year) {
  const row = await getSettingsRow(tenantId);
  if (!row || !row.enabled) return { synced: 0 };
  const tenant = await loadTenant(tenantId);
  const settings = { ...row, nit: row.nit || rules.nitWithoutDv(tenant) };
  if (!rules.nitDigits(settings.nit)) return { synced: 0 };
  const items = computeDianItems(settings, year, await loadOverrides(year));
  await sequelize.transaction(async (transaction) => {
    for (const it of items) {
      await exec(`
        INSERT INTO ${T('tax_calendar_items')} (tenant_id, source, obligation_code, name, period_key, period_label, due_date)
        VALUES (:tenantId, 'dian', :code, :name, :periodKey, :periodLabel, :dueDate)
        ON CONFLICT (tenant_id, obligation_code, period_key) WHERE source = 'dian'
        DO UPDATE SET name = EXCLUDED.name, period_label = EXCLUDED.period_label,
          due_date = CASE WHEN ${T('tax_calendar_items')}.status = 'pendiente' THEN EXCLUDED.due_date ELSE ${T('tax_calendar_items')}.due_date END,
          reminded_7_at = CASE WHEN ${T('tax_calendar_items')}.due_date <> EXCLUDED.due_date AND ${T('tax_calendar_items')}.status = 'pendiente' THEN NULL ELSE ${T('tax_calendar_items')}.reminded_7_at END,
          reminded_3_at = CASE WHEN ${T('tax_calendar_items')}.due_date <> EXCLUDED.due_date AND ${T('tax_calendar_items')}.status = 'pendiente' THEN NULL ELSE ${T('tax_calendar_items')}.reminded_3_at END,
          updated_at = now()`, {
        tenantId, code: it.obligation_code, name: it.name, periodKey: it.period_key, periodLabel: it.period_label, dueDate: it.due_date,
      }, { transaction });
    }
    const keep = items.map((it) => `${it.obligation_code}|${it.period_key}`);
    await exec(`
      DELETE FROM ${T('tax_calendar_items')}
      WHERE tenant_id = :tenantId AND source = 'dian' AND status = 'pendiente'
        AND due_date BETWEEN :from AND :to
        AND (obligation_code || '|' || period_key) <> ALL(ARRAY[:keep]::text[])`, {
      tenantId, from: `${year}-01-01`, to: `${year}-12-31`, keep: keep.length ? keep : [''],
    }, { transaction });
  });
  return { synced: items.length };
}

function decorate(item, today, setupDate) {
  const due = dateStr(item.due_date);
  const daysLeft = daysBetween(today, due);
  let state = item.status;
  if (item.status === 'pendiente') {
    if (daysLeft < 0) state = setupDate && due < setupDate ? 'sin_registrar' : 'vencida';
    else if (daysLeft <= 7) state = 'por_vencer';
  }
  const meta = rules.OBLIGATIONS[item.obligation_code];
  return {
    ...item,
    due_date: due,
    presented_at: item.presented_at ? dateStr(item.presented_at) : null,
    paid_at: item.paid_at ? dateStr(item.paid_at) : null,
    amount: item.amount == null ? null : Number(item.amount),
    days_left: daysLeft,
    state,
    report_path: item.source === 'dian' ? meta?.report || null : null,
  };
}

async function listItems(tenantId, { year } = {}) {
  const y = Number(year) || Number(coToday().slice(0, 4));
  const row = await getSettingsRow(tenantId);
  if (row) await syncYear(tenantId, y);
  const items = await q(`
    SELECT * FROM ${T('tax_calendar_items')}
    WHERE tenant_id = :tenantId AND due_date BETWEEN :from AND :to
    ORDER BY due_date, source, name`, { tenantId, from: `${y}-01-01`, to: `${y}-12-31` });
  const today = coToday();
  const setupDate = row ? dateStr(row.created_at) : null;
  const rows = items.map((i) => decorate(i, today, setupDate));
  const summary = { vencidas: 0, por_vencer: 0, pendientes: 0, presentadas: 0, pagadas: 0, no_aplica: 0, sin_registrar: 0 };
  for (const r of rows) {
    if (r.state === 'vencida') summary.vencidas++;
    else if (r.state === 'por_vencer') summary.por_vencer++;
    else if (r.state === 'pendiente') summary.pendientes++;
    else if (r.state === 'presentada') summary.presentadas++;
    else if (r.state === 'pagada') summary.pagadas++;
    else if (r.state === 'no_aplica') summary.no_aplica++;
    else if (r.state === 'sin_registrar') summary.sin_registrar++;
  }
  return { year: y, configured: !!row, today, items: rows, summary };
}

/** Obligación propia de la empresa (municipal, PILA...), con repetición opcional. */
async function createCustom(tenantId, userId, body = {}) {
  const name = String(body.name || '').trim();
  if (!name) throw err(400, 'Escribe el nombre de la obligación');
  if (name.length > 150) throw err(400, 'El nombre es muy largo');
  const first = String(body.due_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(first)) throw err(400, 'Fecha de vencimiento inválida');
  const step = RECURRENCES[body.recurrence || 'none'];
  if (step === undefined) throw err(400, 'Repetición inválida');
  const count = step ? Math.min(Math.max(Number(body.occurrences) || 1, 1), 36) : 1;
  const code = String(body.obligation_code || 'custom').trim().slice(0, 40) || 'custom';
  const notes = body.notes ? String(body.notes).slice(0, 2000) : null;
  const created = [];
  await sequelize.transaction(async (transaction) => {
    const [{ gid }] = await q('SELECT gen_random_uuid() AS gid', {}, { transaction });
    for (let i = 0; i < count; i++) {
      const due = step ? addMonthsIso(first, step * i) : first;
      const [r] = await q(`
        INSERT INTO ${T('tax_calendar_items')} (tenant_id, source, obligation_code, name, period_key, period_label, due_date, notes, group_id, created_by, updated_by)
        VALUES (:tenantId, 'custom', :code, :name, :periodKey, :periodLabel, :due, :notes, :gid, :userId, :userId)
        RETURNING *`, {
        tenantId, code, name, periodKey: due, periodLabel: body.period_label ? String(body.period_label).slice(0, 120) : null,
        due, notes, gid: count > 1 ? gid : null, userId: userId || null,
      }, { transaction });
      created.push(r);
    }
  });
  return created.map((r) => decorate(r, coToday(), null));
}

async function updateItem(tenantId, userId, itemId, body = {}) {
  const [item] = await q(`SELECT * FROM ${T('tax_calendar_items')} WHERE id = :itemId AND tenant_id = :tenantId`, { itemId, tenantId });
  if (!item) throw err(404, 'Vencimiento no encontrado');
  const set = {};
  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) throw err(400, 'Estado inválido');
    set.status = body.status;
    const today = coToday();
    if (body.status === 'presentada' && !item.presented_at && body.presented_at === undefined) set.presented_at = today;
    if (body.status === 'pagada') {
      if (!item.presented_at && body.presented_at === undefined) set.presented_at = today;
      if (!item.paid_at && body.paid_at === undefined) set.paid_at = today;
    }
    if (body.status === 'pendiente') { set.presented_at = null; set.paid_at = null; }
  }
  for (const f of ['presented_at', 'paid_at']) {
    if (body[f] !== undefined) {
      const v = body[f] ? String(body[f]).slice(0, 10) : null;
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw err(400, 'Fecha inválida');
      set[f] = v;
    }
  }
  if (body.form_number !== undefined) set.form_number = body.form_number ? String(body.form_number).trim().slice(0, 60) : null;
  if (body.amount !== undefined) set.amount = body.amount === '' || body.amount == null ? null : Number(body.amount);
  if (set.amount != null && !Number.isFinite(set.amount)) throw err(400, 'Valor inválido');
  if (body.notes !== undefined) set.notes = body.notes ? String(body.notes).slice(0, 2000) : null;
  if (item.source === 'custom') {
    if (body.name !== undefined) {
      const n = String(body.name || '').trim();
      if (!n) throw err(400, 'Escribe el nombre de la obligación');
      set.name = n.slice(0, 150);
    }
    if (body.due_date !== undefined) {
      const d = String(body.due_date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw err(400, 'Fecha de vencimiento inválida');
      if (d !== dateStr(item.due_date)) Object.assign(set, { due_date: d, reminded_7_at: null, reminded_3_at: null, overdue_notified_at: null });
    }
    if (body.period_label !== undefined) set.period_label = body.period_label ? String(body.period_label).slice(0, 120) : null;
  } else if (body.due_date !== undefined || body.name !== undefined) {
    throw err(400, 'La fecha de una obligación DIAN la fija el decreto; si cambió, la corrige el administrador de Pitbox');
  }
  const keys = Object.keys(set);
  if (!keys.length) return decorate(item, coToday(), null);
  const [updated] = await q(`
    UPDATE ${T('tax_calendar_items')} SET ${keys.map((k) => `${k} = :${k}`).join(', ')}, updated_by = :userId, updated_at = now()
    WHERE id = :itemId AND tenant_id = :tenantId RETURNING *`, { ...set, itemId, tenantId, userId: userId || null });
  return decorate(updated, coToday(), null);
}

async function deleteItem(tenantId, itemId, { group = false } = {}) {
  const [item] = await q(`SELECT * FROM ${T('tax_calendar_items')} WHERE id = :itemId AND tenant_id = :tenantId`, { itemId, tenantId });
  if (!item) throw err(404, 'Vencimiento no encontrado');
  if (item.source !== 'custom') throw err(400, 'Las obligaciones DIAN no se eliminan: márcala como "No aplica" o desmárcala en la configuración');
  if (group && item.group_id) {
    // La serie desde esta fecha en adelante, solo las pendientes.
    const r = await q(`
      DELETE FROM ${T('tax_calendar_items')} WHERE tenant_id = :tenantId AND group_id = :gid AND due_date >= :due AND status = 'pendiente'
      RETURNING id`, { tenantId, gid: item.group_id, due: dateStr(item.due_date) });
    return { deleted: r.length };
  }
  await exec(`DELETE FROM ${T('tax_calendar_items')} WHERE id = :itemId AND tenant_id = :tenantId`, { itemId, tenantId });
  return { deleted: 1 };
}

// ── Recordatorios ────────────────────────────────────────────────────────────

async function recipientsFor(tenantId, settings) {
  const users = await q(`
    SELECT DISTINCT lower(email) AS email FROM public.users
    WHERE tenant_id = :tenantId AND is_active = true AND role IN ('admin', 'accountant')
      AND email IS NOT NULL AND email <> '' AND COALESCE(has_system_access, true) = true`, { tenantId });
  return [...new Set([...users.map((u) => u.email), ...(settings.extra_emails || [])])].filter((e) => EMAIL_RE.test(e));
}

function reminderEmail(tenant, groups, link) {
  const fmt = (iso) => {
    const [y, m, d] = iso.split('-');
    return `${Number(d)} de ${rules.MONTHS[Number(m) - 1].toLowerCase()} de ${y}`;
  };
  const row = (i) => `<tr>
    <td style="padding:6px 8px;border-bottom:1px solid #eee">${i.name}</td>
    <td style="padding:6px 8px;border-bottom:1px solid #eee">${i.period_label || ''}</td>
    <td style="padding:6px 8px;border-bottom:1px solid #eee;white-space:nowrap">${fmt(i.due_date)}</td></tr>`;
  const section = (title, color, list) => (list.length ? `
    <h3 style="color:${color};margin:18px 0 6px">${title}</h3>
    <table style="border-collapse:collapse;width:100%;font-size:14px">
      <tr style="background:#f5f5f5"><th align="left" style="padding:6px 8px">Obligación</th><th align="left" style="padding:6px 8px">Período</th><th align="left" style="padding:6px 8px">Vence</th></tr>
      ${list.map(row).join('')}
    </table>` : '');
  const total = groups.overdue.length + groups.soon3.length + groups.soon7.length;
  const subject = groups.overdue.length
    ? `⚠️ ${tenant.company_name}: ${groups.overdue.length} obligación(es) tributaria(s) vencida(s) sin presentar`
    : `Calendario tributario de ${tenant.company_name}: ${total} vencimiento(s) próximo(s)`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:640px;color:#222">
    <h2 style="margin:0 0 4px">Calendario tributario</h2>
    <p style="margin:0;color:#555">${tenant.company_name}</p>
    ${section('Vencidas sin marcar como presentadas', '#c62828', groups.overdue)}
    ${section('Vencen en los próximos 3 días', '#e65100', groups.soon3)}
    ${section('Vencen en los próximos 7 días', '#1565c0', groups.soon7)}
    <p style="margin-top:20px"><a href="${link}" style="background:#4f46e5;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">Abrir el calendario tributario</a></p>
    <p style="font-size:12px;color:#777">Cuando presentes una declaración, márcala en Pitbox para no recibir más avisos de ella.
    Las fechas DIAN se calculan con el Decreto 2229 de 2023 y el NIT de la empresa; confírmalas en el calendario oficial de la DIAN.</p>
  </div>`;
  return { subject, html };
}

// ── Aviso por WhatsApp ───────────────────────────────────────────────────────
// Sale por la línea de la empresa que factura el servicio (la misma del aviso
// de cobro), con la plantilla del evento tax_calendar_reminder; a admin y
// contador con celular + los celulares adicionales de la configuración.

async function phoneRecipientsFor(tenantId, settings) {
  const { normalizeWhatsAppPhone } = require('../../utils/customerWhatsappPhone');
  const users = await q(`
    SELECT first_name, phone FROM public.users
    WHERE tenant_id = :tenantId AND is_active = true AND role IN ('admin', 'accountant')
      AND phone IS NOT NULL AND phone <> '' AND COALESCE(has_system_access, true) = true
    ORDER BY role, created_at`, { tenantId });
  const byPhone = new Map();
  for (const u of users) {
    const phone = normalizeWhatsAppPhone(u.phone);
    if (phone && !byPhone.has(phone)) byPhone.set(phone, u.first_name || null);
  }
  for (const raw of settings.extra_phones || []) {
    const phone = normalizeWhatsAppPhone(raw);
    if (phone && !byPhone.has(phone)) byPhone.set(phone, null);
  }
  return [...byPhone].map(([phone, name]) => ({ phone, name }));
}

const SHORT_MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const WA_MAX_ITEMS = 5;

/**
 * Las obligaciones en una sola línea (Meta no admite saltos de línea en una
 * variable): vencidas primero, luego las más próximas; máximo 5 y "y N más".
 */
function whatsappSummary(groups) {
  const fmt = (iso) => `${Number(iso.slice(8, 10))} ${SHORT_MONTHS[Number(iso.slice(5, 7)) - 1]}`;
  const all = [
    ...groups.overdue.map((i) => ({ i, overdue: true })),
    ...[...groups.soon3, ...groups.soon7].sort((a, b) => a.due_date.localeCompare(b.due_date)).map((i) => ({ i, overdue: false })),
  ];
  const parts = all.slice(0, WA_MAX_ITEMS).map(({ i, overdue }) =>
    `${i.name}${i.period_label ? ` ${i.period_label}` : ''} (${overdue ? 'venció' : 'vence'} el ${fmt(i.due_date)})`);
  const rest = all.length - parts.length;
  return `${parts.join('; ')}${rest > 0 ? `; y ${rest} más` : ''}`.replace(/\s+/g, ' ').slice(0, 900);
}

async function sendWhatsAppReminders({ tenantId, tenant, settings, groups, link, deliver }) {
  if (settings.whatsapp_enabled === false) return { skipped: 'desactivado' };
  const recipients = await phoneRecipientsFor(tenantId, settings);
  if (!recipients.length) return { sent: 0, skipped: 'sin celulares' };
  const { getConfig } = require('../billing/billingAccess.service');
  const cfg = await getConfig();
  if (!cfg.billing_tenant_id) return { sent: 0, skipped: 'sin empresa que factura' };
  const [sender] = await q(`SELECT id, schema_name, business_config FROM public.tenants WHERE id = :id`, { id: cfg.billing_tenant_id });
  if (!sender) return { sent: 0, skipped: 'sin empresa que factura' };
  const { eventTemplate } = require('../waEventTemplates');
  const send = deliver || require('../whatsappDelivery').deliverWhatsApp;
  const summary = whatsappSummary(groups);
  const company = tenant.company_name;
  const sent = [];
  const errors = [];
  for (const r of recipients) {
    const name = r.name || 'equipo';
    const template = eventTemplate(sender, 'tax_calendar_reminder', [name, company, summary]);
    const body = `Hola ${name}. Calendario tributario de ${company}: ${summary}. Cuando presentes una declaración, márcala en Pitbox para no recibir más avisos: ${link}`;
    try {
      // Las conversaciones de WhatsApp viven en el schema de quien envía.
      await runWithTenantSchema(sender.schema_name || null, () => send({
        tenantId: sender.id, to: r.phone, body, template, allowWaLink: false, source: 'tax_calendar',
      }));
      sent.push(r.phone);
    } catch (e) {
      errors.push(`${r.phone}: ${e.fallbackDetail || e.message}`);
    }
  }
  if (errors.length) logger.warn(`[tax-calendar] WhatsApp tenant ${tenantId}: ${errors.join('; ')}`);
  return { sent: sent.length, errors: errors.length };
}

/** Recordatorios de una empresa (dentro de su schema). */
async function remindTenant(tenantId, { send, deliver } = {}) {
  const exists = await q(`SELECT to_regclass(:t) AS t`, { t: `${schema()}.tax_calendar_settings` });
  if (!exists[0]?.t) return { skipped: 'sin tablas' };
  const settings = await getSettingsRow(tenantId);
  if (!settings || !settings.enabled) return { skipped: 'sin configurar' };
  const today = coToday();
  const ahead = addMonthsIso(today, 0);
  const inWeek = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
  for (const y of new Set([Number(today.slice(0, 4)), Number(inWeek.slice(0, 4))])) await syncYear(tenantId, y);
  const setupDate = dateStr(settings.created_at);
  const items = await q(`
    SELECT * FROM ${T('tax_calendar_items')}
    WHERE tenant_id = :tenantId AND status = 'pendiente' AND due_date <= :inWeek
      AND (due_date >= :ahead OR (overdue_notified_at IS NULL AND due_date >= :setupDate AND due_date >= :since))`, {
    tenantId, inWeek, ahead, setupDate, since: addMonthsIso(today, -1),
  });
  const groups = { overdue: [], soon3: [], soon7: [] };
  const marks = [];
  for (const raw of items) {
    const i = { ...raw, due_date: dateStr(raw.due_date) };
    const days = daysBetween(today, i.due_date);
    if (days < 0) { groups.overdue.push(i); marks.push([i.id, 'overdue_notified_at']); }
    else if (days <= REMIND_DAYS[1] && !i.reminded_3_at) { groups.soon3.push(i); marks.push([i.id, 'reminded_3_at'], [i.id, 'reminded_7_at']); }
    else if (days <= REMIND_DAYS[0] && days > REMIND_DAYS[1] && !i.reminded_7_at) { groups.soon7.push(i); marks.push([i.id, 'reminded_7_at']); }
  }
  const total = groups.overdue.length + groups.soon3.length + groups.soon7.length;
  if (!total) return { sent: 0 };
  const tenant = await loadTenant(tenantId);
  const to = await recipientsFor(tenantId, settings);
  const { frontendBaseUrl } = require('../../utils/publicBaseUrl');
  const link = `${frontendBaseUrl()}/accounting/tax-calendar`;
  let emailed = false;
  let emailError = null;
  if (to.length) {
    const { subject, html } = reminderEmail(tenant, groups, link);
    const sendEmail = send || require('../emailService').sendEmail;
    try {
      const result = await sendEmail({ to: to.join(','), subject, html });
      if (result && result.success === false) throw new Error(result.error || 'No se pudo enviar el correo');
      emailed = true;
    } catch (e) {
      emailError = e;
    }
  }
  let whatsapp = { sent: 0 };
  try {
    whatsapp = await sendWhatsAppReminders({ tenantId, tenant, settings, groups, link, deliver });
  } catch (e) {
    logger.warn(`[tax-calendar] WhatsApp tenant ${tenantId}: ${e.message}`);
  }
  // Sin correo ni WhatsApp no se marca: mañana se vuelve a intentar.
  if (!emailed && !whatsapp.sent) {
    if (emailError) throw emailError;
    return { sent: 0, skipped: 'sin destinatarios' };
  }
  if (emailError) logger.warn(`[tax-calendar] correo tenant ${tenantId}: ${emailError.message}`);
  for (const [id, col] of marks) {
    await exec(`UPDATE ${T('tax_calendar_items')} SET ${col} = COALESCE(${col}, now()) WHERE id = :id`, { id });
  }
  return { sent: total, to: emailed ? to.length : 0, whatsapp: whatsapp.sent || 0 };
}

/** Job diario: todas las empresas activas. */
async function runReminders() {
  const tenants = await q(`SELECT id, schema_name FROM public.tenants WHERE is_active = true`);
  const results = [];
  for (const t of tenants) {
    try {
      const r = await runWithTenantSchema(t.schema_name || null, () => remindTenant(t.id));
      if (r.sent) results.push({ tenant: t.id, ...r });
    } catch (e) {
      logger.warn(`[tax-calendar] tenant ${t.id}: ${e.message}`);
    }
  }
  return results;
}

// ── Superadmin: vista central y correcciones ─────────────────────────────────

/**
 * Tabla del año: cada obligación/variante/período con la fecha por dígito
 * (0-9; personas naturales por parejas de dos dígitos) y las correcciones.
 */
async function centralPreview(year) {
  const y = Number(year) || Number(coToday().slice(0, 4));
  const overrides = await loadOverrides(y);
  const variants = [
    ['renta', 'pj', { taxpayerType: 'pj' }], ['renta', 'gc', { taxpayerType: 'gc' }],
    ['iva', 'bimestral', { ivaPeriodicity: 'bimestral' }], ['iva', 'cuatrimestral', { ivaPeriodicity: 'cuatrimestral' }],
    ['inc', null, {}], ['retencion', null, {}],
    ['simple_anticipos', null, {}], ['simple_anual', null, {}], ['simple_iva_anual', null, {}],
    ['activos_exterior', 'gc', { taxpayerType: 'gc' }], ['activos_exterior', 'pj', { taxpayerType: 'pj' }],
  ];
  const rows = [];
  for (const [code, variant, opts] of variants) {
    const byPeriod = new Map();
    for (let digit = 0; digit <= 9; digit++) {
      for (const d of rules.dueDatesFor(code, y, `90000000${digit}`, opts)) {
        if (!byPeriod.has(d.period_key)) byPeriod.set(d.period_key, { obligation_code: code, variant: variant || '', label: rules.OBLIGATIONS[code].label, period_key: d.period_key, period_label: d.period_label, dates: {} });
        const fixed = overrideFor(overrides, code, variant, d.period_key, String(digit));
        byPeriod.get(d.period_key).dates[digit] = { rule: d.due_date, override: fixed };
      }
    }
    rows.push(...byPeriod.values());
  }
  // Personas naturales (renta y activos en el exterior): por parejas de dígitos.
  const pn = [];
  for (let pair = 1; pair <= 50; pair++) {
    const two = String((pair * 2) % 100).padStart(2, '0');
    const [d] = rules.dueDatesFor('renta', y, `1000${two}`, { taxpayerType: 'pn' });
    pn.push({ digits: `${String(pair * 2 - 1).padStart(2, '0')}-${two}`, digit_key: two, rule: d.due_date, override: overrideFor(overrides, 'renta', 'pn', d.period_key, two) });
  }
  const list = await q(`SELECT * FROM public.tax_calendar_overrides WHERE year = :y ORDER BY obligation_code, period_key, digit_key`, { y }).catch(() => []);
  return { year: y, rows, personas_naturales: pn, overrides: list.map((o) => ({ ...o, due_date: dateStr(o.due_date) })) };
}

async function saveOverride(userId, body = {}) {
  const year = Number(body.year);
  if (!Number.isInteger(year) || year < 2024 || year > 2100) throw err(400, 'Año inválido');
  const code = String(body.obligation_code || '');
  if (!rules.OBLIGATION_CODES.includes(code)) throw err(400, 'Obligación inválida');
  const variant = String(body.variant || '');
  const periodKey = String(body.period_key || '').trim();
  if (!periodKey) throw err(400, 'Falta el período');
  const digitKey = String(body.digit_key ?? '*').trim() || '*';
  if (!/^(\*|\d{1,2})$/.test(digitKey)) throw err(400, 'Dígito inválido');
  const due = String(body.due_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) throw err(400, 'Fecha inválida');
  const [row] = await q(`
    INSERT INTO public.tax_calendar_overrides (year, obligation_code, variant, period_key, digit_key, due_date, note, created_by)
    VALUES (:year, :code, :variant, :periodKey, :digitKey, :due, :note, :userId)
    ON CONFLICT (year, obligation_code, variant, period_key, digit_key)
    DO UPDATE SET due_date = EXCLUDED.due_date, note = EXCLUDED.note, updated_at = now()
    RETURNING *`, { year, code, variant, periodKey, digitKey, due, note: body.note ? String(body.note).slice(0, 500) : null, userId: userId || null });
  return { ...row, due_date: dateStr(row.due_date) };
}

async function deleteOverride(id) {
  const r = await q(`DELETE FROM public.tax_calendar_overrides WHERE id = :id RETURNING id`, { id });
  if (!r.length) throw err(404, 'Corrección no encontrada');
  return { deleted: 1 };
}

module.exports = {
  getSetup, saveSetup, syncYear, listItems, createCustom, updateItem, deleteItem,
  remindTenant, runReminders, centralPreview, saveOverride, deleteOverride,
  computeDianItems, decorate, addMonthsIso, RECURRENCES, whatsappSummary,
};
