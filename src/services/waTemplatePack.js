// backend/src/services/waTemplatePack.js
//
// Plantillas estándar de Pitbox: se crean por la API de Meta en la cuenta de
// WhatsApp (WABA) de cada empresa, solo las de los módulos que tiene, y cuando
// Meta las aprueba quedan asignadas solas a su envío.
//
// Cada plantilla calza con lo que espera su envío: variables del cuerpo en el
// mismo orden que waEventTemplates.EVENTS[evento].bodyVars y, si el envío
// lleva enlace, botón "Visitar sitio web" con URL terminada en {path}{{1}}.
// Los textos no nombran a Pitbox: el cliente final ve el nombre de la empresa
// (nombre visible del número).
//
// Destinos:
//   { event }                      → tenants.business_config.whatsapp_templates[evento]
//   { config: 'vehicle_reminders' } → business_config.vehicle_reminders.whatsapp_template
//   { config: 'otp' }              → business_config.otp.whatsapp_template (autenticación)

const logger = require('../config/logger') || console;
const metaClient = require('./meta/metaClient');
const { EVENTS, checkTemplate, getEventTemplate, setEventTemplate } = require('./waEventTemplates');
const { frontendBaseUrl } = require('../utils/publicBaseUrl');

const LANGUAGE = 'es';

const APPT_EX = ['Laura', '15 de enero a las 9:00 a. m.', 'ABC123'];
const OC_APPT_EX = ['Laura', '15 de enero a las 9:00 a. m.', 'Sede Norte'];

const PACK = [
  // ── Taller
  {
    key: 'quote_ot', target: { event: 'quote_ot' }, name: 'pitbox_cotizacion_orden',
    body: 'Hola {{1}}, la cotización de la orden de trabajo {{2}} para tu vehículo {{3}} está lista. Revísala y apruébala en el siguiente enlace.',
    example: ['Laura', 'OT-000123', 'Yamaha NMAX ABC123'], button: 'Ver cotización',
  },
  {
    key: 'work_order_status', target: { event: 'work_order_status' }, name: 'pitbox_estado_orden',
    body: 'Hola {{1}}, hay una actualización en tu orden de trabajo {{2}}. Consulta el estado en el siguiente enlace.',
    example: ['Laura', 'OT-000123'], button: 'Ver orden',
  },
  {
    key: 'reception', target: { event: 'reception' }, name: 'pitbox_recepcion_vehiculo',
    body: 'Hola {{1}}, recibimos tu vehículo con la orden de trabajo {{2}}, placa {{3}}. Consulta el acta de ingreso aquí: {{4}} Gracias por tu confianza.',
    example: ['Laura', 'OT-000123', 'ABC123', 'https://pitbox.esc-datacore.com/ot/ejemplo'],
  },
  {
    // v1 (pitbox_hoja_vida_vehiculo) Meta la pasó a marketing por "y más":
    // esta la reemplaza en el envío al aprobarse (replaces).
    key: 'vehicle_portal', target: { event: 'vehicle_portal' }, name: 'pitbox_hoja_vida_vehiculo_v2',
    replaces: ['pitbox_hoja_vida_vehiculo'],
    body: 'Hola {{1}}, te enviamos el enlace a la hoja de vida del vehículo de placa {{2}}, con los servicios realizados y los documentos registrados en nuestro taller.',
    example: ['Laura', 'ABC123'], button: 'Ver hoja de vida',
  },
  {
    key: 'inspection_certificate', target: { event: 'inspection_certificate' }, name: 'pitbox_certificado_peritaje',
    body: 'Hola {{1}}, el certificado del peritaje {{2}} del vehículo de placa {{3}} está disponible. Descárgalo en el siguiente enlace.',
    example: ['Laura', 'PER-000045', 'ABC123'], button: 'Ver certificado',
  },
  {
    key: 'vehicle_document_reminder', module: 'workshop', group: 'Taller', label: 'Vencimiento de SOAT y técnico-mecánica',
    target: { config: 'vehicle_reminders' }, name: 'pitbox_vencimiento_documento',
    body: 'Hola {{1}}, te recordamos que el {{2}} de tu vehículo de placa {{3}} vence el {{4}}. Si ya lo renovaste, no tengas en cuenta este mensaje.',
    example: ['Laura', 'SOAT', 'ABC123', '15 de enero de 2027'],
  },
  {
    key: 'appointment_confirmacion', target: { event: 'appointment_confirmacion' }, name: 'pitbox_cita_confirmada',
    body: 'Hola {{1}}, tu cita quedó confirmada para el {{2}} para el vehículo de placa {{3}}. Si necesitas cambiarla, responde este mensaje.',
    example: APPT_EX,
  },
  {
    key: 'appointment_recordatorio', target: { event: 'appointment_recordatorio' }, name: 'pitbox_cita_recordatorio',
    body: 'Hola {{1}}, te recordamos tu cita del {{2}} para el vehículo de placa {{3}}. Si no puedes asistir, responde este mensaje para reprogramarla.',
    example: APPT_EX,
  },
  {
    key: 'appointment_reagendamiento', target: { event: 'appointment_reagendamiento' }, name: 'pitbox_cita_reagendada',
    body: 'Hola {{1}}, tu cita fue reprogramada para el {{2}}, vehículo de placa {{3}}. Si tienes alguna duda, responde este mensaje.',
    example: APPT_EX,
  },
  {
    key: 'appointment_cancelacion', target: { event: 'appointment_cancelacion' }, name: 'pitbox_cita_cancelada',
    body: 'Hola {{1}}, tu cita del {{2}} para el vehículo de placa {{3}} fue cancelada. Si deseas agendar una nueva, responde este mensaje.',
    example: APPT_EX,
  },
  // ── Ventas
  {
    key: 'sale_quote', target: { event: 'sale_quote' }, name: 'pitbox_cotizacion_venta',
    body: 'Hola {{1}}, te enviamos la cotización {{2}} por un total de {{3}}. Puedes revisarla en el siguiente enlace.',
    example: ['Laura', 'COT-000210', '$ 350.000'], button: 'Ver cotización',
  },
  {
    key: 'sale_document', target: { event: 'sale_document' }, name: 'pitbox_documento_venta',
    body: 'Hola {{1}}, te enviamos tu {{2}} número {{3}} por un total de {{4}}. Puedes consultar y descargar el documento en el siguiente enlace.',
    example: ['Laura', 'factura electrónica', 'FE-1050', '$ 350.000'], button: 'Ver documento',
  },
  {
    key: 'sale_payment_link', target: { event: 'sale_payment_link' }, name: 'pitbox_enlace_pago',
    body: 'Hola {{1}}, puedes pagar en línea tu documento {{2}}. Saldo pendiente: {{3}}. Paga con tarjeta, PSE o Nequi en el siguiente enlace.',
    example: ['Laura', 'FE-1050', '$ 350.000'], button: 'Pagar',
  },
  {
    key: 'account_statement', target: { event: 'account_statement' }, name: 'pitbox_aviso_cobro',
    body: 'Hola {{1}}, tu cuenta tiene un saldo pendiente de {{2}} con fecha de corte {{3}}. Consulta tu estado de cuenta y paga en línea con tarjeta, PSE o Nequi en el siguiente enlace.',
    example: ['Motos del Norte SAS', '$ 149.000', '10/01/2027'], button: 'Ver estado de cuenta',
  },
  // ── Consultorio oftálmico
  {
    key: 'oc_appointment_confirmacion', target: { event: 'oc_appointment_confirmacion' }, name: 'pitbox_consulta_confirmada',
    body: 'Hola {{1}}, tu cita quedó confirmada para el {{2}} en la sede {{3}}. Si necesitas cambiarla, responde este mensaje.',
    example: OC_APPT_EX,
  },
  {
    key: 'oc_appointment_recordatorio', target: { event: 'oc_appointment_recordatorio' }, name: 'pitbox_consulta_recordatorio',
    body: 'Hola {{1}}, te recordamos tu cita del {{2}} en la sede {{3}}. Si no puedes asistir, responde este mensaje para reprogramarla.',
    example: OC_APPT_EX,
  },
  {
    key: 'oc_appointment_reagendamiento', target: { event: 'oc_appointment_reagendamiento' }, name: 'pitbox_consulta_reagendada',
    body: 'Hola {{1}}, tu cita fue reprogramada para el {{2}} en la sede {{3}}. Si tienes alguna duda, responde este mensaje.',
    example: OC_APPT_EX,
  },
  {
    key: 'oc_appointment_agendada', target: { event: 'oc_appointment_agendada' }, name: 'pitbox_consulta_agendada',
    body: 'Hola {{1}}, recibimos tu solicitud de cita para el {{2}} en la sede {{3}}. Si necesitas cambiarla, responde este mensaje.',
    example: OC_APPT_EX,
  },
  {
    key: 'oc_appointment_cancelacion', target: { event: 'oc_appointment_cancelacion' }, name: 'pitbox_consulta_cancelada',
    body: 'Hola {{1}}, tu cita del {{2}} en la sede {{3}} fue cancelada. Si deseas agendar una nueva, responde este mensaje.',
    example: OC_APPT_EX,
  },
  {
    key: 'oc_rx_control', target: { event: 'oc_rx_control' }, name: 'pitbox_control_formula',
    body: 'Hola {{1}}, tu fórmula vence el {{2}}. Te recomendamos agendar tu control en la sede {{3}}; responde este mensaje para programarlo.',
    example: ['Laura', '15 de enero de 2027', 'Sede Norte'],
  },
  // ── Óptica
  {
    key: 'oo_order_ready', target: { event: 'oo_order_ready' }, name: 'pitbox_gafas_listas',
    body: 'Hola {{1}}, tus gafas del pedido {{2}} están listas para recoger en la sede {{3}}. Consulta el detalle en el siguiente enlace.',
    example: ['Laura', 'PED-000088', 'Sede Norte'], button: 'Ver pedido',
  },
  // ── Todas las empresas: código de verificación (habeas data, acta de ingreso)
  {
    key: 'otp_code', module: null, group: 'General', label: 'Código de verificación (datos personales)',
    target: { config: 'otp' }, name: 'pitbox_codigo_verificacion', category: 'AUTHENTICATION',
  },
];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** Datos del envío al que va la plantilla (grupo, nombre, módulo, ruta del enlace). */
function specOf(item) {
  const ev = item.target.event ? EVENTS[item.target.event] : null;
  return {
    group: item.group || ev?.group || 'General',
    label: item.label || ev?.label || item.key,
    module: item.module !== undefined ? item.module : ev?.module || null,
    path: ev?.path || null,
  };
}

/** Plantillas del paquete que le corresponden a una empresa según sus módulos. */
function packFor(modules) {
  const have = new Set(modules || []);
  return PACK.filter((item) => {
    const { module } = specOf(item);
    return !module || have.has(module);
  });
}

/** Cuerpo de la petición a Meta (POST /{waba}/message_templates). */
function buildMetaTemplate(item, baseUrl = frontendBaseUrl()) {
  if (item.category === 'AUTHENTICATION') {
    return {
      name: item.name,
      language: LANGUAGE,
      category: 'AUTHENTICATION',
      components: [
        { type: 'BODY', add_security_recommendation: true },
        { type: 'FOOTER', code_expiration_minutes: 10 },
        { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'Copiar código' }] },
      ],
    };
  }
  const { path } = specOf(item);
  const components = [{ type: 'BODY', text: item.body, example: { body_text: [item.example] } }];
  if (path) {
    const base = String(baseUrl).replace(/\/+$/, '');
    components.push({
      type: 'BUTTONS',
      buttons: [{ type: 'URL', text: item.button || 'Ver detalle', url: `${base}${path}{{1}}`, example: [`${base}${path}ejemplo123`] }],
    });
  }
  return { name: item.name, language: LANGUAGE, category: 'UTILITY', components };
}

// ── Asignación ────────────────────────────────────────────────────────────

function configTemplate(tenant, config) {
  const bc = tenant.business_config || {};
  return { name: String(bc[config]?.whatsapp_template || '').trim(), language: bc[config]?.whatsapp_language || LANGUAGE };
}

async function setConfigTemplate(tenant, config, name) {
  const bc = tenant.business_config || {};
  await tenant.update({
    business_config: { ...bc, [config]: { ...(bc[config] || {}), whatsapp_template: name, whatsapp_language: LANGUAGE } },
  });
}

/** Plantilla que hoy usa el destino ({ name, language } o null). */
function currentAssignment(tenant, item) {
  if (item.target.event) return getEventTemplate(tenant, item.target.event);
  const cur = configTemplate(tenant, item.target.config);
  return cur.name ? cur : null;
}

/**
 * Asigna las plantillas del paquete ya aprobadas a los envíos que no tienen
 * una plantilla aprobada y vigente. Nunca reemplaza una elegida por la
 * empresa que siga aprobada. Debe correr con el schema del tenant activo.
 */
async function autoAssignPack(tenant, modules) {
  const { WaTemplate } = require('../models');
  const approved = await WaTemplate.findAll({ where: { tenant_id: tenant.id, status: 'APPROVED' } });
  const byKey = new Map(approved.map((t) => [`${t.name}|${t.language}`, t]));
  const assigned = [];
  for (const item of packFor(modules)) {
    const mine = byKey.get(`${item.name}|${LANGUAGE}`);
    if (!mine) continue;
    const cur = currentAssignment(tenant, item);
    // Ya tiene una aprobada, salvo que sea una versión anterior de esta del paquete.
    const legacy = cur && (item.replaces || []).includes(cur.name);
    if (cur && !legacy && byKey.has(`${cur.name}|${cur.language || LANGUAGE}`)) continue;
    try {
      if (item.target.event) {
        if (checkTemplate(item.target.event, mine).error) continue;
        await setEventTemplate(tenant, item.target.event, { name: mine.name, language: mine.language });
      } else {
        await setConfigTemplate(tenant, item.target.config, mine.name);
      }
      assigned.push(item.key);
    } catch (e) {
      logger.warn?.(`[WA pack] asignar ${item.name} tenant=${tenant.id}: ${e.message}`);
    }
  }
  return assigned;
}

// ── Estado y creación ───────────────────────────────────────────────────────

async function modulesOf(tenantId) {
  const { getEffectiveModulesForTenantId } = require('./moduleAccess');
  return getEffectiveModulesForTenantId(tenantId);
}

/** Estado del paquete para la pantalla (usa lo sincronizado; reasons = motivos de rechazo recién leídos). */
async function packStatus(tenant, modules, reasons = {}) {
  const { WaTemplate } = require('../models');
  const items = packFor(modules);
  const rows = await WaTemplate.findAll({ where: { tenant_id: tenant.id, language: LANGUAGE, name: items.map((i) => i.name) } });
  const byName = new Map(rows.map((r) => [r.name, r]));
  return items.map((item) => {
    const spec = specOf(item);
    const row = byName.get(item.name);
    const cur = currentAssignment(tenant, item);
    const status = row && row.status !== 'DELETED' ? row.status : null;
    return {
      key: item.key,
      group: spec.group,
      label: spec.label,
      name: item.name,
      category: item.category || 'UTILITY',
      body: item.body || 'Código de verificación con botón "Copiar código" (formato fijo de Meta).',
      button: spec.path ? item.button || 'Ver detalle' : null,
      status,
      reason: status === 'REJECTED' ? reasons[item.name] || null : null,
      in_use: !!(cur && cur.name === item.name),
      assigned_other: cur && cur.name !== item.name ? cur.name : null,
    };
  });
}

async function withTenantSchema(tenant, fn) {
  if (!tenant.schema_name) return fn();
  const { runWithTenantSchema } = require('../config/tenantContext');
  return runWithTenantSchema(tenant.schema_name, fn);
}

/** Sincroniza con Meta, asigna lo aprobado y devuelve el estado. */
async function refreshPack(tenant) {
  const waOps = require('./waCampaigns.service');
  const { remote } = await waOps.syncTemplatesForTenant(tenant.id);
  const reasons = Object.fromEntries((remote || [])
    .filter((t) => t.status === 'REJECTED' && t.rejected_reason && t.rejected_reason !== 'NONE')
    .map((t) => [t.name, t.rejected_reason]));
  const modules = await modulesOf(tenant.id);
  return withTenantSchema(tenant, async () => {
    const assigned = await autoAssignPack(tenant, modules);
    return { assigned, items: await packStatus(tenant, modules, reasons) };
  });
}

/**
 * Crea en Meta las plantillas del paquete que le faltan a la empresa (o que
 * Meta rechazó y se borraron), y deja todo sincronizado y asignado.
 */
async function createPack(tenant) {
  const waCloud = require('./whatsappCloud.service');
  const config = await waCloud.getTenantWaConfig(tenant.id);
  if (!config?.own_waba_id) throw httpError(400, 'Conecta WhatsApp antes de crear las plantillas.');
  const token = await waCloud.resolveAccessToken(config);
  if (!token) throw httpError(400, 'El token de WhatsApp no está disponible. Reconecta WhatsApp.');

  // Estado fresco de Meta para no crear repetidas.
  const before = await refreshPack(tenant);
  const created = [];
  const failed = [];
  for (const item of packFor(await modulesOf(tenant.id))) {
    const st = before.items.find((i) => i.key === item.key);
    if (st?.status) continue; // ya existe en Meta (en revisión, aprobada, rechazada…)
    try {
      await metaClient.createMessageTemplate({ wabaId: config.own_waba_id, accessToken: token, template: buildMetaTemplate(item) });
      created.push(item.key);
    } catch (e) {
      const meta = e.response?.data?.error;
      failed.push({ key: item.key, name: item.name, error: meta?.error_user_msg || meta?.message || e.message });
    }
  }
  const after = await refreshPack(tenant);
  return { created, failed, assigned: [...before.assigned, ...after.assigned], items: after.items };
}

/**
 * Empresas conectadas a la misma WABA (varias empresas pueden usar números
 * distintos de una misma cuenta de WhatsApp: las plantillas son de la cuenta
 * y las comparten).
 */
async function tenantsSharingWaba(wabaId) {
  if (!wabaId) return [];
  const { TenantMetaConfig, Tenant } = require('../models');
  const configs = await TenantMetaConfig.findAll({ where: { own_waba_id: String(wabaId), is_active: true } });
  const ids = [...new Set(configs.map((c) => c.tenant_id))];
  if (!ids.length) return [];
  return Tenant.findAll({ where: { id: ids } });
}

/** Webhook message_template_status_update: resincroniza y asigna en cada empresa de la WABA. */
async function onTemplateStatusUpdate(wabaId) {
  const tenants = await tenantsSharingWaba(wabaId);
  const results = [];
  for (const tenant of tenants) {
    try {
      results.push(await refreshPack(tenant));
    } catch (err) {
      logger.warn?.(`[WA plantillas] no se resincronizó ${tenant.id} (WABA ${wabaId}): ${err.message}`);
    }
  }
  return results;
}

module.exports = {
  PACK, LANGUAGE, packFor, specOf, buildMetaTemplate, autoAssignPack, packStatus, refreshPack, createPack, onTemplateStatusUpdate, tenantsSharingWaba,
};
