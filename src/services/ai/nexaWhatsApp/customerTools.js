// backend/src/services/ai/nexaWhatsApp/customerTools.js
//
// Consultas que Nexa puede hacer cuando atiende a un CLIENTE por WhatsApp.
//
// Seguridad: ninguna tool recibe identificadores del modelo. Todo se filtra por
// `ctx.customerIds`, que sale del número de WhatsApp de la conversación (y del
// cliente que el asesor le haya ligado), nunca de lo que escriba el cliente.
// Así, aunque alguien le pida a Nexa "la OT de la placa ABC123" de otra
// persona, la consulta no devuelve nada que no sea suyo.
//
// Todas corren dentro del schema del tenant (runWithTenantSchema en el
// llamador) y son solo de lectura, salvo generar el token del enlace público
// cuando el documento todavía no lo tiene (igual que al compartirlo).
'use strict';

const crypto = require('crypto');
const { Op, fn, col, where: sqlWhere } = require('sequelize');
const { frontendBaseUrl } = require('../../../utils/publicBaseUrl');
const { saleBalance } = require('../../../utils/saleAmounts');

const STATUS_LABELS = {
  recibido: 'Recibido (en diagnóstico)',
  en_proceso: 'En proceso',
  en_espera: 'En espera (repuestos o aprobación)',
  listo: 'Listo, pendiente de facturar y entregar',
  por_retirar: 'Listo para retirar',
  entregado: 'Entregado',
  cancelado: 'Cancelado',
};
const DOC_LABELS = { factura: 'Factura', remision: 'Remisión' };

const money = (v) => `$${Math.round(Number(v || 0)).toLocaleString('es-CO')}`;
const day = (d) => (d ? new Date(d).toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: 'numeric', month: 'short', year: 'numeric' }) : null);
const baseUrl = () => frontendBaseUrl('');

/** Clientes de la empresa que corresponden al número de WhatsApp (máx. 5). */
async function customersForPhone(tenantId, phone, linkedCustomerId = null) {
  const { Customer } = require('../../../models');
  const last10 = String(phone || '').replace(/\D/g, '').slice(-10);
  const ids = new Set(linkedCustomerId ? [linkedCustomerId] : []);
  if (last10.length === 10) {
    const rows = await Customer.findAll({
      where: {
        tenant_id: tenantId,
        [Op.or]: [
          sqlWhere(fn('regexp_replace', col('phone'), '\\D', '', 'g'), { [Op.like]: `%${last10}` }),
          sqlWhere(fn('regexp_replace', col('mobile'), '\\D', '', 'g'), { [Op.like]: `%${last10}` }),
        ],
      },
      attributes: ['id'],
      limit: 5,
    });
    rows.forEach((c) => ids.add(c.id));
  }
  return [...ids];
}

async function ensureToken(instance) {
  if (instance.share_token) return instance.share_token;
  const token = crypto.randomUUID();
  await instance.update({ share_token: token });
  return token;
}

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'consultar_mis_ordenes',
      description: 'Órdenes de trabajo (OT) del cliente que escribe: vehículo, estado, fechas, valor, saldo y enlace para ver el detalle. Úsala cuando pregunte por su moto/carro/vehículo, en qué va, cuándo está listo o cuánto cuesta el arreglo.',
      parameters: {
        type: 'object',
        properties: {
          incluir_entregadas: { type: 'boolean', description: 'true para incluir también las ya entregadas o canceladas (historial).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultar_mis_vehiculos',
      description: 'Vehículos registrados a nombre del cliente: placa, marca, modelo, vencimiento de SOAT y revisión técnico-mecánica, y enlace a la hoja de vida del vehículo.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultar_mis_documentos',
      description: 'Facturas y remisiones del cliente: número, fecha, total, saldo pendiente, enlace del documento y enlace de pago en línea si aplica. Úsala cuando pregunte por su factura, cuánto debe o cómo pagar.',
      parameters: {
        type: 'object',
        properties: {
          solo_pendientes: { type: 'boolean', description: 'true para traer solo los documentos con saldo por pagar.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultar_mis_cotizaciones',
      description: 'Cotizaciones vigentes del cliente con su valor y el enlace para revisarlas y aprobarlas.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'buscar_productos',
      description: 'Busca productos o repuestos de la empresa: código, nombre, precio (IVA incluido, si la empresa permite darlo) y si hay disponibilidad. El código sirve para armar una cotización.',
      parameters: {
        type: 'object',
        properties: { texto: { type: 'string', description: 'Lo que busca el cliente (ej. "pastillas de freno NKD 125", "aceite 20W50").' } },
        required: ['texto'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pasar_a_asesor',
      description: 'Pasa la conversación a una persona del equipo y deja de responder. Úsala si el cliente pide hablar con alguien, está molesto, quiere negociar, agendar algo que no puedes resolver, o si no tienes la información para ayudarle.',
      parameters: {
        type: 'object',
        properties: {
          motivo: { type: 'string', description: 'Resumen corto de lo que necesita el cliente, para el asesor.' },
          quiere_comprar: { type: 'boolean', description: 'true si el cliente ya decidió comprar o pregunta cómo pagar / cuándo lo recoge.' },
        },
        required: ['motivo'],
      },
    },
  },
];

const needCustomer = (ctx) => (ctx.customerIds.length ? null : {
  success: false,
  sin_cliente: true,
  message: ctx.settings?.sales_mode
    ? 'Este número no está registrado como cliente: no tiene órdenes, facturas ni cotizaciones que consultar. Si escribió desde otro número, pídele que escriba desde el que dejó registrado. Si quiere comprar algo, ayúdale y regístralo como prospecto.'
    : 'Este número de WhatsApp no está registrado como cliente de la empresa: no se pueden consultar sus datos. Ofrécele pasar con un asesor o pídele que escriba desde el número que dejó registrado.',
});

async function consultar_mis_ordenes(args, ctx) {
  const missing = needCustomer(ctx);
  if (missing) return missing;
  const { WorkOrder, Vehicle } = require('../../../models');
  const where = {
    tenant_id: ctx.tenantId,
    [Op.or]: [{ customer_id: ctx.customerIds }, { driver_customer_id: ctx.customerIds }],
  };
  if (!args.incluir_entregadas) where.status = { [Op.notIn]: ['entregado', 'cancelado'] };
  const orders = await WorkOrder.findAll({
    where,
    include: [{ model: Vehicle, as: 'vehicle', attributes: ['plate', 'brand', 'model'] }],
    order: [['received_at', 'DESC'], ['created_at', 'DESC']],
    limit: args.incluir_entregadas ? 8 : 5,
  });
  const out = [];
  for (const o of orders) {
    const token = await ensureToken(o);
    const total = Number(o.total_amount || 0);
    out.push({
      numero: o.order_number,
      vehiculo: [o.vehicle?.plate, o.vehicle?.brand, o.vehicle?.model].filter(Boolean).join(' '),
      estado: STATUS_LABELS[o.status] || o.status,
      recibida: day(o.received_at),
      prometida_para: day(o.promised_at),
      entregada: day(o.delivered_at),
      trabajo_solicitado: o.problem_description ? String(o.problem_description).slice(0, 200) : null,
      valor_total: total > 0 ? money(total) : 'Aún sin valor (en diagnóstico o cotización)',
      abonado: Number(o.paid_amount || 0) > 0 ? money(o.paid_amount) : null,
      enlace: `${baseUrl()}/ot/${token}`,
    });
  }
  return { success: true, ordenes: out, total: out.length };
}

async function consultar_mis_vehiculos(_args, ctx) {
  const missing = needCustomer(ctx);
  if (missing) return missing;
  const { Vehicle } = require('../../../models');
  const rows = await Vehicle.findAll({
    where: { tenant_id: ctx.tenantId, customer_id: ctx.customerIds, is_active: true },
    order: [['created_at', 'DESC']],
    limit: 8,
  });
  const out = [];
  for (const v of rows) {
    if (!v.portal_token) {
      await Vehicle.update({ portal_token: crypto.randomUUID() }, { where: { id: v.id, tenant_id: ctx.tenantId, portal_token: null } });
      await v.reload({ attributes: ['id', 'portal_token'] });
    }
    out.push({
      placa: v.plate,
      vehiculo: [v.brand, v.model, v.year].filter(Boolean).join(' '),
      kilometraje: v.current_mileage ? Number(v.current_mileage).toLocaleString('es-CO') : null,
      soat_vence: day(v.soat_expiry),
      tecnomecanica_vence: day(v.tecnomecanica_expiry),
      hoja_de_vida: v.portal_token ? `${baseUrl()}/portal/vehiculo/${v.portal_token}` : null,
    });
  }
  return { success: true, vehiculos: out };
}

async function consultar_mis_documentos(args, ctx) {
  const missing = needCustomer(ctx);
  if (missing) return missing;
  const { Sale } = require('../../../models');
  const payments = require('../../onlinePayments/onlinePayment.service');
  const rows = await Sale.findAll({
    where: {
      tenant_id: ctx.tenantId,
      customer_id: ctx.customerIds,
      document_type: ['factura', 'remision'],
      status: ['pending', 'completed'],
      // Remisión ya incluida en una factura agrupada: se cobra en la factura.
      invoiced_in_sale_id: null,
    },
    order: [['created_at', 'DESC']],
    limit: 20,
  });
  const out = [];
  for (const s of rows) {
    const saldo = saleBalance(s);
    if (args.solo_pendientes && !(saldo > 0)) continue;
    const token = await ensureToken(s);
    out.push({
      tipo: DOC_LABELS[s.document_type] || s.document_type,
      numero: s.dian_invoice_number || s.sale_number,
      fecha: day(s.sale_date || s.created_at),
      total: money(s.total_amount),
      saldo_pendiente: saldo > 0 ? money(saldo) : 'Pagada',
      vence: saldo > 0 && s.due_date ? day(s.due_date) : null,
      enlace_documento: `${baseUrl()}/documento/${token}`,
      enlace_pago: saldo > 0 ? await payments.payUrlIfPayable(s) : null,
    });
    if (out.length >= 8) break;
  }
  return {
    success: true,
    documentos: out,
    nota: out.some((d) => d.saldo_pendiente !== 'Pagada' && !d.enlace_pago)
      ? 'Los documentos con saldo sin enlace de pago se pagan por los medios habituales de la empresa (si el cliente necesita los datos de pago, pasa con un asesor).'
      : undefined,
  };
}

async function consultar_mis_cotizaciones(_args, ctx) {
  const missing = needCustomer(ctx);
  if (missing) return missing;
  const { Sale } = require('../../../models');
  const rows = await Sale.findAll({
    where: {
      tenant_id: ctx.tenantId,
      customer_id: ctx.customerIds,
      document_type: 'cotizacion',
      quote_status: ['borrador', 'enviada', 'aprobada', 'parcial'],
    },
    order: [['created_at', 'DESC']],
    limit: 5,
  });
  const out = [];
  for (const q of rows) {
    if (q.quote_status === 'borrador') continue; // todavía no se la han enviado
    const token = await ensureToken(q);
    out.push({
      numero: q.sale_number,
      fecha: day(q.sale_date || q.created_at),
      total: money(q.total_amount),
      estado: q.quote_status === 'aprobada' ? 'Aprobada' : q.quote_status === 'parcial' ? 'Aprobada en parte' : 'Pendiente de aprobar',
      enlace: `${baseUrl()}/cotizacion/${token}`,
    });
  }
  return { success: true, cotizaciones: out };
}

async function buscar_productos(args, ctx) {
  if (!ctx.settings.share_prices && !ctx.settings.sales_mode) {
    return { success: false, message: 'La empresa no da precios ni disponibilidad por este medio: ofrece pasar con un asesor.' };
  }
  const showPrice = ctx.settings.share_prices;
  const term = String(args.texto || '').trim().slice(0, 80);
  if (term.length < 2) return { success: false, message: 'Pide al cliente más detalle de lo que busca.' };
  const { Product } = require('../../../models');
  const words = term.split(/\s+/).filter((w) => w.length >= 2).slice(0, 5);
  const rows = await Product.findAll({
    where: {
      tenant_id: ctx.tenantId,
      is_active: true,
      [Op.and]: words.map((w) => ({ [Op.or]: [{ name: { [Op.iLike]: `%${w}%` } }, { sku: { [Op.iLike]: `%${w}%` } }, { brand: { [Op.iLike]: `%${w}%` } }] })),
    },
    attributes: ['id', 'name', 'sku', 'brand', 'sale_price', 'base_price', 'has_tax', 'tax_percentage', 'price_includes_tax', 'track_inventory', 'available_stock', 'current_stock', 'product_type', 'is_labor'],
    order: [['name', 'ASC']],
    limit: 6,
  });
  return {
    success: true,
    productos: rows.map((p) => {
      // Mismo precio que usa Pitbox al vender: sale_price y, si está en cero, base_price.
      const base = Number(p.sale_price) || Number(p.base_price) || 0;
      const tax = p.has_tax ? Number(p.tax_percentage || 0) : 0;
      const price = p.price_includes_tax ? base : base * (1 + tax / 100);
      const stock = Number(p.available_stock ?? p.current_stock ?? 0);
      const isService = p.product_type === 'service' || p.is_labor;
      return {
        codigo: p.sku || p.id,
        nombre: p.name,
        marca: p.brand || null,
        precio_iva_incluido: !showPrice ? 'Lo confirma el asesor en la cotización' : (price > 0 ? money(price) : 'Consultar con un asesor'),
        disponibilidad: isService || !p.track_inventory ? 'Consultar' : (stock > 0 ? 'Disponible' : 'Agotado'),
      };
    }),
    nota: 'Precios de referencia; pueden cambiar. No confirmes apartados ni reservas: para eso, pasa con un asesor.',
  };
}

const TOOL_EXECUTORS = {
  consultar_mis_ordenes,
  consultar_mis_vehiculos,
  consultar_mis_documentos,
  consultar_mis_cotizaciones,
  buscar_productos,
  // pasar_a_asesor lo resuelve el agente (pausa + aviso al equipo).
};

module.exports = { TOOL_DEFINITIONS, TOOL_EXECUTORS, customersForPhone, STATUS_LABELS };
