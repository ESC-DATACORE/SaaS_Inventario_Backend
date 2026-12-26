// backend/src/services/waTemplateEditor.js
//
// Plantillas de WhatsApp creadas por la empresa desde Pitbox (Configuración →
// WhatsApp → Nueva plantilla). Se validan con las reglas de Meta antes de
// mandarlas a aprobación, para que el rechazo no llegue días después por algo
// que se podía avisar al escribir. Categorías: Utilidad y Marketing (la de
// Autenticación es solo la fija del código de verificación, waTemplatePack).
//
// Encabezado con imagen: Meta pide un "handle" del archivo de ejemplo al crear
// y la imagen real en CADA envío. Por eso la imagen también se guarda en
// Cloudinary y su URL queda en wa_templates.header_media_url; al enviar,
// withTemplateHeader() la agrega sola (campañas, chat y envíos automáticos).
const { v2: cloudinary } = require('cloudinary');
const logger = require('../config/logger') || console;
const metaClient = require('./meta/metaClient');

const CATEGORIES = ['UTILITY', 'MARKETING'];
const LANGUAGES = ['es', 'es_CO', 'en_US'];
const IMAGE_TYPES = ['image/jpeg', 'image/png'];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const LIMITS = { name: 512, header: 60, body: 1024, footer: 60, buttonText: 25, buttons: 10, url: 2, phone: 1 };

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** "Promoción de Navidad 2026" → "promocion_de_navidad_2026" (formato que exige Meta). */
function normalizeTemplateName(name) {
  return String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, LIMITS.name);
}

const varNumbers = (text) => [...String(text || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
const hasNamedVars = (text) => /\{\{\s*[^\d\s}][^}]*\}\}/.test(String(text || ''));

/** Errores de las variables {{n}} de un texto (cuerpo o encabezado). */
function variableErrors(text, label, examples, { max = Infinity, edges = true } = {}) {
  const errors = [];
  if (hasNamedVars(text)) errors.push(`${label}: usa variables numeradas ({{1}}, {{2}}…), no con nombre.`);
  const nums = varNumbers(text);
  const distinct = [...new Set(nums)].sort((a, b) => a - b);
  if (distinct.length > max) errors.push(`${label}: admite máximo ${max} variable${max === 1 ? '' : 's'}.`);
  if (distinct.some((n, i) => n !== i + 1)) errors.push(`${label}: las variables deben ir en orden desde {{1}} sin saltar números.`);
  if (nums.length !== distinct.length) errors.push(`${label}: cada variable debe aparecer una sola vez.`);
  const trimmed = String(text || '').trim();
  if (edges && distinct.length && (/^\{\{\s*\d+\s*\}\}/.test(trimmed) || /\{\{\s*\d+\s*\}\}[.!?¡¿]*$/.test(trimmed))) {
    errors.push(`${label}: no puede empezar ni terminar con una variable.`);
  }
  if (/\}\}\s*\{\{/.test(trimmed)) errors.push(`${label}: dos variables seguidas necesitan texto entre ellas.`);
  const ex = Array.isArray(examples) ? examples : [];
  distinct.forEach((n) => {
    if (!String(ex[n - 1] || '').trim()) errors.push(`${label}: falta el ejemplo de {{${n}}} (Meta lo pide para revisar la plantilla).`);
  });
  return { errors, count: distinct.length };
}

/**
 * Valida el formulario del editor y devuelve la plantilla lista para Meta.
 * `headerHandle` solo se necesita (y se exige) con encabezado de imagen.
 * @returns {{ errors: string[], template: object|null, name: string }}
 */
function buildCustomTemplate(input = {}, { headerHandle = null } = {}) {
  const errors = [];
  const name = normalizeTemplateName(input.name);
  if (!name) errors.push('Escribe un nombre para la plantilla.');
  const category = String(input.category || '').toUpperCase();
  if (!CATEGORIES.includes(category)) errors.push('La categoría debe ser Utilidad o Marketing.');
  const language = input.language || 'es';
  if (!LANGUAGES.includes(language)) errors.push('Idioma no soportado.');

  const components = [];

  // Encabezado
  const header = input.header || {};
  const headerType = header.type || 'none';
  if (headerType === 'text') {
    const text = String(header.text || '').trim();
    if (!text) errors.push('Encabezado: escribe el texto o quítalo.');
    if (text.length > LIMITS.header) errors.push(`Encabezado: máximo ${LIMITS.header} caracteres.`);
    if (/[\n*_~]/.test(text)) errors.push('Encabezado: sin saltos de línea ni formato (*, _, ~).');
    const v = variableErrors(text, 'Encabezado', [header.example], { max: 1, edges: false });
    errors.push(...v.errors);
    if (text) {
      components.push({
        type: 'HEADER',
        format: 'TEXT',
        text,
        ...(v.count ? { example: { header_text: [String(header.example).trim()] } } : {}),
      });
    }
  } else if (headerType === 'image') {
    if (headerHandle) components.push({ type: 'HEADER', format: 'IMAGE', example: { header_handle: [headerHandle] } });
  } else if (headerType !== 'none') {
    errors.push('Encabezado: tipo no soportado.');
  }

  // Cuerpo
  const bodyText = String(input.body?.text || '').trim();
  if (!bodyText) errors.push('Escribe el mensaje (cuerpo).');
  if (bodyText.length > LIMITS.body) errors.push(`Cuerpo: máximo ${LIMITS.body} caracteres.`);
  if (/\n{3,}/.test(bodyText)) errors.push('Cuerpo: máximo una línea en blanco seguida.');
  const bodyVars = variableErrors(bodyText, 'Cuerpo', input.body?.examples);
  errors.push(...bodyVars.errors);
  if (bodyText) {
    components.push({
      type: 'BODY',
      text: bodyText,
      ...(bodyVars.count ? { example: { body_text: [input.body.examples.slice(0, bodyVars.count).map((e) => String(e).trim())] } } : {}),
    });
  }

  // Pie
  const footer = String(input.footer || '').trim();
  if (footer) {
    if (footer.length > LIMITS.footer) errors.push(`Pie: máximo ${LIMITS.footer} caracteres.`);
    if (/\{\{/.test(footer)) errors.push('Pie: no admite variables.');
    components.push({ type: 'FOOTER', text: footer });
  }

  // Botones: respuestas rápidas primero y luego los de acción (Meta no deja mezclarlos).
  const raw = Array.isArray(input.buttons) ? input.buttons : [];
  if (raw.length > LIMITS.buttons) errors.push(`Máximo ${LIMITS.buttons} botones.`);
  const quick = [];
  const cta = [];
  raw.forEach((b, i) => {
    const label = `Botón ${i + 1}`;
    const text = String(b?.text || '').trim();
    if (!text) errors.push(`${label}: escribe el texto del botón.`);
    if (text.length > LIMITS.buttonText) errors.push(`${label}: máximo ${LIMITS.buttonText} caracteres.`);
    const type = String(b?.type || '').toUpperCase();
    if (type === 'QUICK_REPLY') {
      quick.push({ type, text });
    } else if (type === 'URL') {
      const url = String(b.url || '').trim();
      if (!/^https?:\/\/[^\s]+$/i.test(url.replace(/\{\{1\}\}$/, 'x'))) errors.push(`${label}: el enlace debe empezar por https:// y no tener espacios.`);
      const vars = varNumbers(url);
      const dynamic = vars.length > 0;
      if (dynamic && (vars.length > 1 || vars[0] !== 1 || !/\{\{1\}\}$/.test(url))) {
        errors.push(`${label}: el enlace solo admite una variable {{1}}, al final.`);
      }
      const example = String(b.example || '').trim();
      if (dynamic && !example) errors.push(`${label}: escribe un ejemplo de lo que va en {{1}}.`);
      cta.push({ type, text, url, ...(dynamic && example ? { example: [url.replace('{{1}}', example)] } : {}) });
    } else if (type === 'PHONE_NUMBER') {
      const phone = String(b.phone_number || '').replace(/[^\d+]/g, '');
      if (!/^\+?\d{8,15}$/.test(phone)) errors.push(`${label}: número de teléfono no válido (con indicativo, p. ej. +573001234567).`);
      cta.push({ type, text, phone_number: phone.startsWith('+') ? phone : `+${phone}` });
    } else {
      errors.push(`${label}: tipo de botón no soportado.`);
    }
  });
  if (cta.filter((b) => b.type === 'URL').length > LIMITS.url) errors.push(`Máximo ${LIMITS.url} botones de enlace.`);
  if (cta.filter((b) => b.type === 'PHONE_NUMBER').length > LIMITS.phone) errors.push('Máximo 1 botón de llamada.');
  const buttons = [...quick, ...cta];
  if (buttons.length) components.push({ type: 'BUTTONS', buttons });

  return {
    name,
    errors,
    template: errors.length ? null : { name, language, category, components },
  };
}

/**
 * Componentes de envío con la imagen del encabezado agregada, si la plantilla
 * la lleva y el llamador no la mandó. `row` es la fila de wa_templates.
 */
function withHeaderImage(row, components = []) {
  const header = (row?.components_schema || []).find((c) => String(c?.type).toUpperCase() === 'HEADER');
  if (!header || String(header.format).toUpperCase() !== 'IMAGE' || !row.header_media_url) return components;
  if (components.some((c) => String(c?.type).toLowerCase() === 'header')) return components;
  return [{ type: 'header', parameters: [{ type: 'image', image: { link: row.header_media_url } }] }, ...components];
}

async function uploadHeaderImageToCloudinary(tenantId, file) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true,
  });
  const result = await new Promise((resolve, reject) => {
    cloudinary.uploader.upload_stream(
      { folder: 'wa-templates', public_id: `tpl-${tenantId}-${Date.now()}`, resource_type: 'image' },
      (error, res) => (error ? reject(error) : resolve(res)),
    ).end(file.buffer);
  });
  return result.secure_url;
}

const metaMessage = (e) => {
  const m = e.response?.data?.error;
  return m?.error_user_msg || m?.error_user_title || m?.message || e.message;
};

async function withTenantSchema(tenant, fn) {
  if (!tenant.schema_name) return fn();
  const { runWithTenantSchema } = require('../config/tenantContext');
  return runWithTenantSchema(tenant.schema_name, fn);
}

async function liveSender(tenant) {
  const waCloud = require('./whatsappCloud.service');
  const config = await waCloud.getTenantWaConfig(tenant.id);
  if (!config?.own_waba_id) throw httpError(400, 'Conecta WhatsApp antes de crear plantillas.');
  const token = await waCloud.resolveAccessToken(config);
  if (!token) throw httpError(400, 'El token de WhatsApp no está disponible. Reconecta WhatsApp.');
  return { config, token };
}

/** Crea la plantilla en Meta (queda En revisión) y la deja sincronizada en Pitbox. */
async function createCustomTemplate(tenant, input, file = null) {
  const { WaTemplate } = require('../models');
  const { Op } = require('sequelize');

  // Primero lo que no necesita a Meta, para no subir imágenes de un formulario inválido.
  const draft = buildCustomTemplate(input, { headerHandle: 'pendiente' });
  if (draft.errors.length) throw httpError(400, draft.errors.join(' '));
  const isImage = input.header?.type === 'image';
  if (isImage) {
    if (!file) throw httpError(400, 'Encabezado: sube la imagen.');
    if (!IMAGE_TYPES.includes(file.mimetype)) throw httpError(400, 'Encabezado: la imagen debe ser JPG o PNG.');
    if (file.size > MAX_IMAGE_BYTES) throw httpError(400, 'Encabezado: la imagen pesa más de 5 MB.');
  }

  const language = draft.template.language;
  const existing = await withTenantSchema(tenant, () => WaTemplate.findOne({
    where: { tenant_id: tenant.id, name: draft.name, language, status: { [Op.ne]: 'DELETED' } },
  }));
  if (existing) throw httpError(409, `Ya existe una plantilla "${draft.name}" en ese idioma. Usa otro nombre.`);

  const { config, token } = await liveSender(tenant);

  let headerHandle = null;
  let headerMediaUrl = null;
  if (isImage) {
    headerMediaUrl = await uploadHeaderImageToCloudinary(tenant.id, file);
    try {
      headerHandle = await metaClient.uploadTemplateHeaderHandle({
        accessToken: token, buffer: file.buffer, mimeType: file.mimetype, fileName: file.originalname || 'encabezado',
      });
    } catch (e) {
      throw httpError(502, `Meta no recibió la imagen: ${metaMessage(e)}`);
    }
  }

  const { template } = buildCustomTemplate(input, { headerHandle });
  let created;
  try {
    created = await metaClient.createMessageTemplate({ wabaId: config.own_waba_id, accessToken: token, template });
  } catch (e) {
    logger.warn(`[WA plantillas] tenant=${tenant.id} Meta rechazó crear ${template.name}: ${JSON.stringify(e.response?.data?.error || e.message)}`);
    throw httpError(400, `Meta no aceptó la plantilla: ${metaMessage(e)}`);
  }

  // Sincroniza para traer el estado real y guarda la imagen para los envíos.
  const waOps = require('./waCampaigns.service');
  await waOps.syncTemplatesForTenant(tenant.id);
  const row = await withTenantSchema(tenant, async () => {
    const found = await WaTemplate.findOne({ where: { tenant_id: tenant.id, name: template.name, language } });
    if (found && headerMediaUrl) await found.update({ header_media_url: headerMediaUrl });
    return found;
  });
  return { id: created?.id || null, status: created?.status || row?.status || 'PENDING', category: created?.category || template.category, template: row };
}

/** Nombres de plantilla que usa algún envío de Pitbox (no se dejan borrar). */
function assignedNames(tenant) {
  const assigned = tenant.business_config?.whatsapp_templates || {};
  const names = new Set(Object.values(assigned).filter(Boolean).map((v) => v.name));
  const bc = tenant.business_config || {};
  if (bc.otp?.whatsapp_template) names.add(bc.otp.whatsapp_template);
  if (bc.vehicle_reminders?.whatsapp_template) names.add(bc.vehicle_reminders.whatsapp_template);
  return names;
}

/** Elimina la plantilla en Meta (todas sus traducciones) y la marca borrada en Pitbox. */
async function deleteCustomTemplate(tenant, name) {
  const { WaTemplate } = require('../models');
  if (!name) throw httpError(400, 'Falta el nombre de la plantilla.');
  if (assignedNames(tenant).has(name)) {
    throw httpError(409, 'Esta plantilla está asignada a un mensaje de Pitbox. Quítala de "Plantillas por mensaje" antes de eliminarla.');
  }
  const { config, token } = await liveSender(tenant);
  // La plantilla es de la cuenta de WhatsApp: otra empresa con un número de la
  // misma cuenta puede tenerla asignada.
  const { tenantsSharingWaba } = require('./waTemplatePack');
  const sharing = (await tenantsSharingWaba(config.own_waba_id)).filter((t) => t.id !== tenant.id);
  const user = sharing.find((t) => assignedNames(t).has(name));
  if (user) {
    throw httpError(409, `Esta plantilla la usa otra empresa que comparte la cuenta de WhatsApp (${user.company_name || 'otra empresa'}). Quítala allá antes de eliminarla.`);
  }
  try {
    await metaClient.deleteMessageTemplate({ wabaId: config.own_waba_id, accessToken: token, name });
  } catch (e) {
    throw httpError(400, `Meta no eliminó la plantilla: ${metaMessage(e)}`);
  }
  for (const t of [tenant, ...sharing]) {
    await withTenantSchema(t, () => WaTemplate.update(
      { status: 'DELETED', last_synced_at: new Date() },
      { where: { tenant_id: t.id, name } },
    ));
  }
  return { deleted: name };
}

module.exports = {
  normalizeTemplateName,
  buildCustomTemplate,
  withHeaderImage,
  createCustomTemplate,
  deleteCustomTemplate,
  CATEGORIES,
  LANGUAGES,
  LIMITS,
};
