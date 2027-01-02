// backend/src/services/ai/nexaWhatsApp/salesTools.js
//
// Nexa como agente de ventas por WhatsApp (se activan con settings.sales_mode):
//
//   registrar_prospecto  el que escribe no es cliente: se crea como prospecto
//                        con el celular de la conversación, se liga el chat y
//                        se abre un negocio en el CRM (origen whatsapp) con el
//                        resumen de lo que busca. Si ya es cliente, solo se
//                        abre (o se actualiza) el negocio.
//   armar_cotizacion     cotización en BORRADOR con los productos que pidió, a
//                        nombre del asesor del negocio, para que la revise y
//                        la envíe. Nexa nunca le manda precios definitivos.
//
// Seguridad: el celular y el cliente salen siempre de la conversación. Un
// documento (cédula/NIT) que ya pertenece a otro cliente NO liga el chat a
// ese cliente (cualquiera podría escribir la cédula de otro): se crea el
// prospecto sin documento y se deja la nota para que el asesor lo revise.
'use strict';

const { Op } = require('sequelize');
const logger = require('../../../config/logger');

const DEDUP_DAYS = 30; // un negocio abierto de WhatsApp de este cliente en los últimos N días se reutiliza

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'registrar_prospecto',
      description: 'Registra a la persona como prospecto y abre un negocio para que un asesor le haga seguimiento. Úsala cuando ya sepas su nombre y qué necesita (producto, servicio, vehículo). Si ya es cliente, igual sirve para abrir el negocio.',
      parameters: {
        type: 'object',
        properties: {
          nombre: { type: 'string', description: 'Nombre completo o razón social, tal como lo dio.' },
          necesidad: { type: 'string', description: 'Resumen corto de lo que busca o necesita (para el asesor).' },
          correo: { type: 'string', description: 'Correo, si lo dio.' },
          documento: { type: 'string', description: 'Cédula o NIT, si lo dio (solo números).' },
          valor_estimado: { type: 'number', description: 'Valor aproximado de lo que quiere comprar en pesos, si se puede calcular con los precios encontrados.' },
        },
        required: ['nombre', 'necesidad'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'armar_cotizacion',
      description: 'Deja una cotización en borrador con los productos que el cliente quiere, para que un asesor la revise y se la envíe. Primero busca los productos para tener su código, y registra al prospecto si no es cliente.',
      parameters: {
        type: 'object',
        properties: {
          productos: {
            type: 'array',
            description: 'Productos con el código que devolvió la búsqueda y la cantidad.',
            items: {
              type: 'object',
              properties: { codigo: { type: 'string' }, cantidad: { type: 'number' } },
              required: ['codigo', 'cantidad'],
            },
          },
          nota: { type: 'string', description: 'Detalle para el asesor (vehículo, urgencia, lo que pidió el cliente).' },
        },
        required: ['productos'],
      },
    },
  },
];

function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { first_name: parts[0] || 'Prospecto WhatsApp', last_name: '' };
  if (parts.length === 2) return { first_name: parts[0], last_name: parts[1] };
  return { first_name: parts.slice(0, parts.length - 2).join(' '), last_name: parts.slice(-2).join(' ') };
}

function phoneFields(waPhone) {
  const digits = String(waPhone || '').replace(/\D/g, '');
  if (/^57\d{10}$/.test(digits)) return { phone: digits.slice(2), mobile: digits.slice(2), mobile_country_code: '57' };
  return { phone: digits };
}

const cleanEmail = (v) => {
  const e = String(v || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e.slice(0, 255) : null;
};

/** Negocio abierto y reciente de WhatsApp del cliente (para no duplicar). */
async function openWhatsAppDeal(tenantId, customerId) {
  const { Opportunity } = require('../../../models');
  const { loadStageMap, keysByType } = require('../../../utils/crmPipelineStages');
  const openKeys = keysByType(await loadStageMap(tenantId), 'open');
  return Opportunity.findOne({
    where: {
      tenant_id: tenantId,
      customer_id: customerId,
      ...(openKeys.length ? { stage: openKeys } : {}),
      created_at: { [Op.gte]: new Date(Date.now() - DEDUP_DAYS * 86400 * 1000) },
    },
    order: [['created_at', 'DESC']],
  });
}

async function registrar_prospecto(args, ctx) {
  const { Customer, Opportunity, CustomerInteraction } = require('../../../models');
  const nombre = String(args.nombre || '').trim().slice(0, 200);
  const necesidad = String(args.necesidad || '').trim().slice(0, 1000);
  if (nombre.length < 2) return { success: false, message: 'Pídele su nombre al cliente antes de registrarlo.' };

  let customerId = ctx.customerIds[0] || null;
  let created = false;
  const notes = [];
  if (!customerId) {
    const doc = String(args.documento || '').replace(/\D/g, '').slice(0, 20) || null;
    let taxId = doc;
    if (doc) {
      const taken = await Customer.findOne({ where: { tenant_id: ctx.tenantId, tax_id: doc }, attributes: ['id'] });
      if (taken) {
        taxId = null;
        notes.push(`El documento ${doc} ya está registrado a otro cliente: verifica si es la misma persona antes de unirlos.`);
      }
    }
    const customer = await Customer.create({
      tenant_id: ctx.tenantId,
      customer_type: 'individual',
      ...splitName(nombre),
      ...phoneFields(ctx.conv.wa_contact_phone),
      email: cleanEmail(args.correo),
      tax_id: taxId,
      lifecycle_stage: 'prospecto',
      notes: 'Registrado por Nexa desde WhatsApp.',
      is_active: true,
    });
    customerId = customer.id;
    created = true;
    ctx.customerIds = [customer.id];
    await ctx.conv.update({ customer_id: customer.id });
  }

  let deal = await openWhatsAppDeal(ctx.tenantId, customerId);
  const isNewDeal = !deal;
  if (!deal) {
    const { loadStageMap, resolveEntryStageKey } = require('../../../utils/crmPipelineStages');
    deal = await Opportunity.create({
      tenant_id: ctx.tenantId,
      branch_id: null,
      customer_id: customerId,
      owner_user_id: ctx.settings.lead_owner_user_id || null,
      source: 'whatsapp',
      stage: resolveEntryStageKey(await loadStageMap(ctx.tenantId)),
      stage_changed_at: new Date(),
      expected_value: Number(args.valor_estimado) > 0 ? Math.round(Number(args.valor_estimado)) : null,
    });
    try {
      const { applyOpportunityCreatedRules } = require('../../crmAutomationEngine');
      await applyOpportunityCreatedRules(ctx.tenantId, deal);
    } catch (err) {
      logger.warn(`[nexa-wa] reglas del CRM al crear el negocio: ${err.message}`);
    }
  } else if (Number(args.valor_estimado) > 0 && !Number(deal.expected_value)) {
    await deal.update({ expected_value: Math.round(Number(args.valor_estimado)) });
  }

  await CustomerInteraction.create({
    tenant_id: ctx.tenantId,
    customer_id: customerId,
    user_id: null,
    type: 'whatsapp',
    summary: [`Nexa (WhatsApp): ${necesidad || 'consulta'}`, ...notes].join('\n').slice(0, 2000),
    outcome: 'positivo',
  }).catch((err) => logger.warn(`[nexa-wa] interacción del prospecto: ${err.message}`));

  ctx.salesEvent = ctx.salesEvent || [];
  ctx.salesEvent.push({ kind: 'lead', text: `${created ? 'Nuevo prospecto' : 'Negocio'} por WhatsApp: ${nombre} — ${necesidad}` });
  ctx.markLead = true;
  return {
    success: true,
    cliente_nuevo: created,
    negocio_nuevo: isNewDeal,
    message: 'Quedó registrado y un asesor puede hacerle seguimiento. No le digas al cliente que "lo registraste en el sistema"; sigue ayudándole.',
  };
}

async function resolveIssuer(tenantId, deal, settings) {
  const { User } = require('../../../models');
  const ids = [deal?.owner_user_id, settings.lead_owner_user_id].filter(Boolean);
  for (const id of ids) {
    const u = await User.findOne({ where: { id, tenant_id: tenantId, is_active: true }, attributes: ['id', 'role', 'first_name', 'last_name'] });
    if (u) return u;
  }
  return User.findOne({
    where: { tenant_id: tenantId, is_active: true, role: { [Op.in]: ['admin', 'manager'] } },
    order: [['created_at', 'ASC']],
    attributes: ['id', 'role', 'first_name', 'last_name'],
  });
}

async function armar_cotizacion(args, ctx) {
  if (!ctx.customerIds.length) {
    return { success: false, message: 'Primero registra al prospecto (nombre y qué necesita) y luego arma la cotización.' };
  }
  const { Product } = require('../../../models');
  const wanted = (Array.isArray(args.productos) ? args.productos : []).slice(0, 20)
    .map((p) => ({ codigo: String(p?.codigo || '').trim(), cantidad: Number(p?.cantidad) }))
    .filter((p) => p.codigo && p.cantidad > 0 && p.cantidad <= 10000);
  if (!wanted.length) return { success: false, message: 'Indica los productos (con el código de la búsqueda) y la cantidad.' };

  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const codes = wanted.map((w) => w.codigo);
  const products = await Product.findAll({
    where: {
      tenant_id: ctx.tenantId,
      is_active: true,
      [Op.or]: [{ sku: codes }, ...(codes.some((c) => uuidRe.test(c)) ? [{ id: codes.filter((c) => uuidRe.test(c)) }] : [])],
    },
    attributes: ['id', 'sku', 'name', 'sale_price', 'base_price', 'product_type', 'is_labor'],
  });
  const byCode = new Map();
  products.forEach((p) => { if (p.sku) byCode.set(p.sku, p); byCode.set(p.id, p); });
  const missing = wanted.filter((w) => !byCode.has(w.codigo)).map((w) => w.codigo);
  if (missing.length === wanted.length) return { success: false, message: 'No encontré esos productos: búscalos otra vez y usa el código que devuelve la búsqueda.' };

  const items = wanted.filter((w) => byCode.has(w.codigo)).map((w) => {
    const p = byCode.get(w.codigo);
    return {
      product_id: p.id,
      item_type: p.product_type === 'service' || p.is_labor ? 'service' : 'product',
      quantity: w.cantidad,
      unit_price: Number(p.sale_price) || Number(p.base_price) || 0,
      discount_percentage: 0,
    };
  });

  const customerId = ctx.customerIds[0];
  const deal = await openWhatsAppDeal(ctx.tenantId, customerId);
  const issuer = await resolveIssuer(ctx.tenantId, deal, ctx.settings);
  if (!issuer) return { success: false, message: 'No hay un asesor disponible para la cotización: pasa con un asesor.' };

  const salesController = require('../../../controllers/sales/sales.controller');
  const { callControllerAsTool } = require('../callControllerAsTool');
  const baseReq = { tenant_id: ctx.tenantId, user: { id: issuer.id, role: issuer.role, tenant_id: ctx.tenantId }, branch_id: null };
  const note = ['Cotización armada por Nexa desde WhatsApp: revisar precios y disponibilidad antes de enviarla.', args.nota ? `Cliente: ${String(args.nota).slice(0, 500)}` : null].filter(Boolean).join('\n');
  let created;
  try {
    created = await callControllerAsTool(salesController.create, baseReq, {
      body: { customer_id: customerId, items, document_type: 'cotizacion', notes: note, ...(deal ? { opportunity_id: deal.id } : {}) },
    });
  } catch (err) {
    logger.warn(`[nexa-wa] cotización: ${err.message}`);
    return { success: false, message: 'No se pudo armar la cotización: pasa con un asesor.' };
  }
  const quote = created?.data || {};
  ctx.salesEvent = ctx.salesEvent || [];
  ctx.salesEvent.push({ kind: 'quote', text: `Cotización ${quote.sale_number || ''} en borrador para revisar y enviar` });
  ctx.markLead = true;
  return {
    success: true,
    cotizacion: quote.sale_number || null,
    productos_incluidos: items.length,
    no_encontrados: missing,
    message: 'Quedó en borrador para que un asesor la revise y se la envíe en un momento. Díselo al cliente así, sin dar un total definitivo.',
  };
}

const TOOL_EXECUTORS = { registrar_prospecto, armar_cotizacion };

module.exports = { TOOL_DEFINITIONS, TOOL_EXECUTORS, splitName, phoneFields, openWhatsAppDeal };
