// backend/src/services/impulsa/negocioImport.service.js
//
// Fase 3 del plan (§6): Negocios y Actas de entrega que Impulsa envía por HTTP
// (impulsa_inbound_documents, source 'http_negocio' / 'http_acta') → VENTA EN
// BORRADOR de Pitbox, que una persona revisa y emite como factura (no se
// factura sola: es la venta de un vehículo).
//
// La venta es función del último Negocio procesado + la última Acta procesada
// de ese negocio: cada documento que llega la vuelve a armar completa.
//   Negocio → cliente (propietario) + líneas: vehículo (CodigoVehiculo),
//             repuestos (Codigo) y vueltas de tránsito (CodigoItem). Todos los
//             códigos se homologan con impulsa_reference_map, como en la OT.
//   Acta    → placa: crea o completa el vehículo (motor, serie, color del
//             negocio) y la pone en la venta; agrega matrícula y SOAT si el
//             negocio no los traía en sus vueltas; enlace del acta en las notas.
//
// Ingresos para terceros (matrícula, SOAT, vueltas): se facturan con el
// producto homologado, que debe ser un servicio sin IVA con su cuenta de
// ingresos apuntando a la 2815 (ingresos recibidos para terceros). Si no lo
// es, el documento se procesa con una advertencia para revisarlo.
//
// Mientras la venta esté en borrador se rehace con cada versión que cambie
// algo; ya emitida, un cambio queda "por revisar" (no se toca una factura).
// Se crea solo con el negocio aprobado (CodigoEstado AP).
//
// Debe correr dentro del contexto de schema del tenant (runWithTenantSchema).

const { Op } = require('sequelize');
const logger = require('../../config/logger');
const { sequelize } = require('../../config/database');
const { ImpulsaPayloadError } = require('./otPayload');
const { normalizeNegocio, normalizeActa, draftSignature, ACTA_CODES, round2 } = require('./negocioPayload');

const SALE_SOURCE = 'impulsa_negocio';
const APPROVED_STATES = new Set(['AP']);

const blocking = (type, message, extra = {}) => ({ type, severity: 'blocking', message, ...extra });
const warning = (type, message, extra = {}) => ({ type, severity: 'warning', message, ...extra });
const fmtMoney = (n) => `$${Math.round(n).toLocaleString('es-CO')}`;

function models() {
  return require('../../models');
}

function otImport() {
  return require('./otImport.service');
}

function invokeController(controllerFn, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(body) { resolve({ statusCode: this.statusCode, body }); },
      setHeader() {},
      send(body) { resolve({ statusCode: this.statusCode, body }); },
    };
    Promise.resolve(controllerFn(req, res)).catch((err) => resolve({ statusCode: 500, body: { success: false, message: err.message } }));
  });
}

// ── Lecturas ─────────────────────────────────────────────────────────────

async function findSale(tenantId, negocioId, transaction) {
  const { Sale } = models();
  return Sale.findOne({ where: { tenant_id: tenantId, external_source: SALE_SOURCE, external_id: String(negocioId) }, transaction });
}

/** Último documento procesado de un tipo para el negocio (el Acta guarda IDNegocio en el payload). */
async function latestProcessed(tenantId, source, negocioId, { transaction, excludeId } = {}) {
  const { ImpulsaInboundDocument } = models();
  const where = { tenant_id: tenantId, source, status: 'processed' };
  if (source === 'http_negocio') where.external_id = String(negocioId);
  else where.payload = { IDNegocio: String(negocioId) };
  if (excludeId) where.id = { [Op.ne]: excludeId };
  return ImpulsaInboundDocument.findOne({ where, order: [['processed_at', 'DESC'], ['created_at', 'DESC']], transaction });
}

async function lastAppliedSignature(tenantId, saleId, { transaction, excludeId }) {
  const { ImpulsaInboundDocument } = models();
  const last = await ImpulsaInboundDocument.findOne({
    where: { tenant_id: tenantId, sale_id: saleId, status: 'processed', applied_signature: { [Op.ne]: null }, id: { [Op.ne]: excludeId } },
    order: [['processed_at', 'DESC']],
    attributes: ['applied_signature'],
    transaction,
  });
  return last?.applied_signature || null;
}

// ── Armado de la venta ───────────────────────────────────────────────────

/** Factor precio-de-lista → total con impuestos del producto (IVA e INC), por unidad. */
function taxFactor(product, tenantTaxConfig) {
  const taxService = require('../taxService');
  const probe = taxService.calculateItemTaxes({ quantity: 1, unit_price: 1000000, discount_percentage: 0, tax_percentage: product.tax_percentage }, product, 'sale', tenantTaxConfig);
  return probe.total_line / 1000000 || 1;
}

/**
 * Convierte las líneas de Impulsa (con IVA incluido) en ítems de venta en la
 * convención de precio del producto, de modo que el total de la línea en
 * Pitbox sea el de Impulsa.
 */
function toSaleItems(resolved, tenantTaxConfig, reasons) {
  const items = [];
  for (const { line, product } of resolved) {
    const src = line.src;
    let gross = src.gross;
    if (src.total > gross + 1) {
      reasons.push(warning('line_total_mismatch', `En ${src.code} el total (${fmtMoney(src.total)}) es mayor que precio × cantidad (${fmtMoney(gross)}): se usó el total.`));
      gross = src.total;
    }
    if (gross <= 0) continue;
    const discountPct = src.total < gross ? Math.round((1 - src.total / gross) * 1e6) / 1e4 : 0;
    const unitWithTax = gross / src.quantity;
    const unitPrice = round2(unitWithTax / taxFactor(product, tenantTaxConfig));
    items.push({
      product_id: product.id,
      item_type: product.product_type === 'service' ? 'service' : 'product',
      quantity: src.quantity,
      unit_price: unitPrice,
      tax_percentage: product.tax_percentage,
      discount_percentage: discountPct,
      kind: src.kind,
    });
  }
  return items;
}

/** Revisión de las líneas de terceros: sin IVA y a una cuenta 2815. */
async function checkThirdPartyLines(resolved, { transaction, reasons }) {
  const { ChartOfAccount } = models();
  const third = resolved.filter((r) => ['transit', 'acta'].includes(r.line.src.kind));
  const accountIds = [...new Set(third.map((r) => r.product.revenue_account_id).filter(Boolean))];
  const accounts = accountIds.length
    ? await ChartOfAccount.findAll({ where: { id: accountIds }, attributes: ['id', 'code'], transaction })
    : [];
  const codeById = new Map(accounts.map((a) => [a.id, String(a.code || '')]));
  for (const { line, product } of third) {
    const taxed = product.has_tax !== false && Number(product.tax_percentage) > 0 && product.tax_config?.iva_status !== 'excluido';
    const acc = codeById.get(product.revenue_account_id) || '';
    if (taxed || !acc.startsWith('2815')) {
      const what = [taxed && 'cobra IVA', !acc.startsWith('2815') && 'su cuenta de ingresos no es una 2815 (ingresos recibidos para terceros)'].filter(Boolean).join(' y ');
      reasons.push(warning('third_party_product', `${line.src.description || line.src.code} es un cobro para terceros, pero el producto "${product.name}" ${what}. Revísalo en Inventario antes de emitir.`, { code: line.src.code }));
    }
  }
}

function buildNotes(n, acta) {
  const v = n.vehicle;
  const rows = [
    `Negocio Impulsa #${n.externalId}${n.quoteId ? ` (cotización #${n.quoteId})` : ''}${n.advisor ? ` · Asesor: ${n.advisor}` : ''}`,
    `Vehículo: ${[v.brand, v.line || v.description, v.year, v.color].filter(Boolean).join(' ')}${v.engineNumber ? ` · Motor: ${v.engineNumber}` : ''}${v.vin ? ` · Serie: ${v.vin}` : ''}`,
    `Forma de pago en Impulsa: ${n.payment.cash ? 'Contado' : `${n.payment.sourceName || 'Crédito'}${n.payment.downPayment ? ` · cuota inicial ${fmtMoney(n.payment.downPayment)}` : ''}`}`,
  ];
  if (acta?.plate) rows.push(`Placa asignada: ${acta.plate}`);
  if (acta?.url) rows.push(`Acta de entrega: ${acta.url}`);
  return rows.join('\n');
}

/**
 * Arma la venta (sin escribirla): cliente, ítems y campos del vehículo.
 * Lanza BlockedError si algo impide armarla.
 */
async function buildDraft(n, acta, ctx) {
  const { tenantId, transaction, reasons } = ctx;
  const { resolveCustomer, resolveLines, BlockedError } = otImport();

  const { customer, created } = await resolveCustomer({ customer: n.owner }, ctx);

  const lines = n.lines.map((l) => ({ ...l }));
  if (acta && !acta.annulled) {
    // Matrícula y SOAT del acta, salvo que el negocio ya los cobre en sus vueltas.
    const transitText = n.lines.filter((l) => l.kind === 'transit').map((l) => `${l.transitCode} ${l.code} ${l.description}`.toUpperCase()).join(' ');
    if (acta.matricula > 0 && !/MATR|\bMAT\b/.test(transitText)) {
      lines.push({ kind: 'acta', code: ACTA_CODES.matricula, description: 'Matrícula (acta de entrega)', quantity: 1, gross: acta.matricula, total: acta.matricula });
    }
    if (acta.soat > 0 && !/SOAT|\bSOA\b/.test(transitText)) {
      lines.push({ kind: 'acta', code: ACTA_CODES.soat, description: 'SOAT (acta de entrega)', quantity: 1, gross: acta.soat, total: acta.soat });
    }
  }

  const pseudo = {
    lines: lines.map((l, i) => ({
      item: i + 1, code: l.code, description: l.description, quantity: l.quantity,
      lineTotal: l.total, unitPrice: l.quantity ? round2(l.total / l.quantity) : l.total, discount: 0, src: l,
    })),
  };
  const resolved = await resolveLines(pseudo, ctx);
  if (reasons.some((r) => r.severity === 'blocking')) throw new BlockedError(reasons.filter((r) => r.severity === 'blocking'));
  if (!resolved.some((r) => r.line.src.kind === 'vehicle') && n.lines.some((l) => l.kind === 'vehicle')) {
    throw new BlockedError([blocking('vehicle_line_missing', 'El negocio no tiene la línea del vehículo.')]);
  }

  await checkThirdPartyLines(resolved, ctx);

  const { Tenant } = models();
  const tenant = await Tenant.findByPk(tenantId, { attributes: ['tax_config'], transaction });
  const items = toSaleItems(resolved, tenant?.tax_config || {}, reasons);
  if (!items.length) throw new BlockedError([blocking('no_lines', 'El negocio no tiene líneas con valor para facturar.')]);

  const expected = round2(lines.reduce((s, l) => s + l.total, 0));
  if (n.declaredTotal && Math.abs(round2(n.lines.reduce((s, l) => s + l.total, 0)) - n.declaredTotal) > 1) {
    reasons.push(warning('total_mismatch', `La suma de las líneas del negocio no coincide con sus totales (${fmtMoney(n.declaredTotal)}). Revisa la venta antes de emitirla.`));
  }

  return {
    customer,
    customerCreated: created,
    customerId: customer.id,
    items,
    expectedTotal: expected,
    plate: acta?.plate || null,
    notes: buildNotes(n, acta),
  };
}

/** Crea o actualiza la venta en borrador. Corre fuera de la transacción (el controlador abre la suya). */
async function applyDraft(n, draft, { tenantId, userId, cfg, doc }) {
  const { Sale, User, Warehouse } = models();
  const salesController = require('../../controllers/sales/sales.controller');
  const user = await User.findOne({ where: { id: userId, tenant_id: tenantId }, attributes: ['id', 'role', 'tenant_id'] });
  const warehouse = cfg.default_warehouse_id
    ? await Warehouse.findOne({ where: { id: cfg.default_warehouse_id, tenant_id: tenantId }, attributes: ['id', 'branch_id'] })
    : null;

  const body = {
    customer_id: draft.customerId,
    warehouse_id: warehouse?.id || undefined,
    items: draft.items.map(({ kind, ...i }) => i),
    notes: draft.notes,
    vehicle_plate: draft.plate || undefined,
    vehicle_type: draft.plate ? (cfg.vehicle_type || 'motocicleta') : undefined,
    vehicle_brand: n.vehicle.brand || undefined,
    vehicle_model: n.vehicle.line || n.vehicle.description || undefined,
    vehicle_year: n.vehicle.year || undefined,
  };
  const baseReq = {
    tenant_id: tenantId,
    user: { id: user.id, role: user.role, tenant_id: tenantId },
    user_id: user.id,
    branch_id: warehouse?.branch_id || null,
    query: {},
    headers: {},
  };

  let sale = await findSale(tenantId, n.externalId);
  if (!sale) {
    const out = await invokeController(salesController.create, { ...baseReq, params: {}, body });
    if (!out.body?.success) throw new Error(out.body?.message || `No se pudo crear la venta (${out.statusCode})`);
    sale = await Sale.findOne({ where: { id: out.body.data.id, tenant_id: tenantId } });
    try {
      await sale.update({ external_source: SALE_SOURCE, external_id: n.externalId });
    } catch (err) {
      // Otro proceso (otra réplica) ya creó la venta de este negocio: se
      // borra el borrador recién creado para no dejar uno huérfano.
      await invokeController(salesController.delete, { ...baseReq, params: { id: sale.id }, body: {} });
      throw err;
    }
    return { sale, changed: true };
  }

  const out = await invokeController(salesController.update, { ...baseReq, params: { id: sale.id }, body });
  if (!out.body?.success) throw new Error(out.body?.message || `No se pudo actualizar la venta (${out.statusCode})`);
  await sale.reload();
  logger.info(`[impulsa] Venta ${sale.sale_number} actualizada desde el negocio ${n.externalId} (documento ${doc.id})`);
  return { sale, changed: true };
}

// ── Orquestación ─────────────────────────────────────────────────────────

async function markProcessed(doc, data) {
  await doc.update({ status: 'processed', attempts: doc.attempts + 1, last_error: null, processed_at: new Date(), ...data });
  return doc;
}

/**
 * Lleva la venta del negocio a lo que dicen `n` (negocio) y `acta`. Común a
 * los dos tipos de documento. `extra` agrega pasos dentro de la transacción
 * (el Acta crea el vehículo).
 */
async function syncSale(doc, n, acta, { tenantId, forcedUserId, extra }) {
  const { ImpulsaTenantConfig } = models();
  const { resolveOperatorUserId, BlockedError } = otImport();
  const cfg = await ImpulsaTenantConfig.findOne({ where: { tenant_id: tenantId } });
  if (!cfg) throw Object.assign(new Error('La empresa no tiene configurada la integración con Impulsa'), { status: 400 });

  const reasons = [];
  const sale = await findSale(tenantId, n.externalId);
  if (sale?.status === 'cancelled') {
    await doc.update({ status: 'needs_review', review_reasons: [blocking('sale_cancelled', `La venta ${sale.sale_number} de este negocio fue anulada en Pitbox. Si hay que facturarlo de nuevo, hazlo desde Ventas; luego descarta este documento.`)], attempts: doc.attempts + 1, last_error: null, sale_id: sale.id });
    return doc;
  }

  const transaction = await sequelize.transaction();
  let draft;
  let userId;
  let extraOut = {};
  try {
    userId = forcedUserId || await resolveOperatorUserId(cfg, tenantId, transaction);
    if (!userId) throw new BlockedError([blocking('no_operator', 'La integración no tiene usuario operador (ni hay un administrador activo).')]);
    const ctx = { tenantId, transaction, reasons, cfg, userId };
    draft = await buildDraft(n, acta, ctx);
    if (extra) extraOut = (await extra({ ...ctx, customer: draft.customer })) || {};
    await transaction.commit();
  } catch (err) {
    if (!transaction.finished) await transaction.rollback();
    if (err instanceof BlockedError) {
      const all = [...err.reasons, ...reasons.filter((r) => r.severity === 'warning')];
      await doc.update({ status: 'needs_review', review_reasons: all, attempts: doc.attempts + 1, last_error: null, sale_id: sale?.id || null });
      return doc;
    }
    throw err;
  }

  if (draft.customerCreated) {
    const { notifyNewThirdParty } = require('../accounting/thirdPartySetup.service');
    notifyNewThirdParty(tenantId, 'customer', draft.customer, { creatorName: 'Integración Impulsa' }).catch(() => {});
  }

  const signature = draftSignature(draft);
  const base = { review_reasons: reasons, customer_id: draft.customerId, applied_signature: signature, processed_by: forcedUserId, ...extraOut };

  if (sale) {
    const previous = await lastAppliedSignature(tenantId, sale.id, { excludeId: doc.id });
    if (previous === signature) return markProcessed(doc, { ...base, sale_id: sale.id });
    if (sale.status !== 'draft') {
      await doc.update({
        status: 'needs_review',
        review_reasons: [blocking('changed_after_invoice', `El negocio cambió en Impulsa, pero la venta ${sale.sale_number} ya se emitió. Haz el ajuste en Pitbox (nota crédito o débito) y descarta este documento.`), ...reasons],
        attempts: doc.attempts + 1,
        last_error: null,
        sale_id: sale.id,
        customer_id: draft.customerId,
      });
      return doc;
    }
  }

  const { sale: saved } = await applyDraft(n, draft, { tenantId, userId, cfg, doc });
  const diff = Math.abs(Number(saved.total_amount) - draft.expectedTotal);
  if (diff > Math.max(2, draft.items.length)) {
    reasons.push(warning('sale_total_differs', `El total de la venta (${fmtMoney(Number(saved.total_amount))}) no coincide con el de Impulsa (${fmtMoney(draft.expectedTotal)}). Revisa los productos homologados (tarifa de IVA) antes de emitir.`));
  }
  return markProcessed(doc, { ...base, review_reasons: reasons, sale_id: saved.id });
}

async function supersedeOlder(doc, where) {
  const { ImpulsaInboundDocument } = models();
  await ImpulsaInboundDocument.update(
    { status: 'superseded', processed_at: new Date() },
    { where: { ...where, tenant_id: doc.tenant_id, id: { [Op.ne]: doc.id }, status: { [Op.in]: ['pending', 'needs_review', 'error'] }, created_at: { [Op.lte]: doc.created_at } } },
  );
}

async function hasNewer(doc, where) {
  const { ImpulsaInboundDocument } = models();
  return !!(await ImpulsaInboundDocument.findOne({
    where: { ...where, tenant_id: doc.tenant_id, id: { [Op.ne]: doc.id }, status: { [Op.in]: ['pending', 'needs_review', 'processed', 'error'] }, created_at: { [Op.gt]: doc.created_at } },
    attributes: ['id'],
  }));
}

async function processNegocio(doc, { tenantId, forcedUserId }) {
  let n;
  try {
    n = normalizeNegocio(doc.payload);
  } catch (err) {
    if (!(err instanceof ImpulsaPayloadError)) throw err;
    await doc.update({ status: 'error', last_error: err.message, attempts: doc.attempts + 1 });
    return doc;
  }
  const same = { source: 'http_negocio', external_id: n.externalId };
  if (await hasNewer(doc, same)) {
    await doc.update({ status: 'superseded', processed_at: new Date() });
    return doc;
  }
  await supersedeOlder(doc, same);

  const sale = await findSale(tenantId, n.externalId);
  if (!sale && !APPROVED_STATES.has(n.statusCode)) {
    return markProcessed(doc, {
      review_reasons: [warning('not_approved', `El negocio llegó en estado "${n.statusName || n.statusCode || 'sin estado'}". La venta se crea cuando llegue aprobado.`)],
      processed_by: forcedUserId,
    });
  }
  if (/ANUL/i.test(n.statusName) || n.statusCode === 'AN') {
    await doc.update({
      status: 'needs_review',
      review_reasons: [blocking('negocio_annulled', `El negocio fue anulado en Impulsa. ${sale?.status === 'draft' ? `Elimina la venta en borrador ${sale.sale_number}` : `Revisa la venta ${sale?.sale_number || ''}`} y descarta este documento.`)],
      attempts: doc.attempts + 1,
      sale_id: sale?.id || null,
    });
    return doc;
  }

  const actaDoc = await latestProcessed(tenantId, 'http_acta', n.externalId);
  const acta = actaDoc ? normalizeActa(actaDoc.payload) : null;
  const out = await syncSale(doc, n, acta, { tenantId, forcedUserId });

  // Actas de este negocio que esperaban a que llegara.
  if (out.status === 'processed') await retryWaitingActas(tenantId, n.externalId);
  return out;
}

async function processActa(doc, { tenantId, forcedUserId }) {
  let a;
  try {
    a = normalizeActa(doc.payload);
  } catch (err) {
    if (!(err instanceof ImpulsaPayloadError)) throw err;
    await doc.update({ status: 'error', last_error: err.message, attempts: doc.attempts + 1 });
    return doc;
  }
  const same = { source: 'http_acta', payload: { IDNegocio: a.negocioId } };
  if (await hasNewer(doc, same)) {
    await doc.update({ status: 'superseded', processed_at: new Date() });
    return doc;
  }

  const negocioDoc = await latestProcessed(tenantId, 'http_negocio', a.negocioId);
  const sale = negocioDoc ? await findSale(tenantId, a.negocioId) : null;
  if (!negocioDoc || !sale) {
    await doc.update({
      status: 'needs_review',
      review_reasons: [blocking('negocio_missing', `Aún no se ha procesado el negocio #${a.negocioId} de esta acta. Se procesará sola cuando llegue el negocio aprobado.`)],
      attempts: doc.attempts + 1,
      last_error: null,
    });
    return doc;
  }
  await supersedeOlder(doc, same);

  if (a.annulled) {
    return markProcessed(doc, {
      review_reasons: [warning('acta_annulled', 'El acta llegó anulada: no se aplicó a la venta.')],
      sale_id: sale.id,
      processed_by: forcedUserId,
    });
  }

  const n = normalizeNegocio(negocioDoc.payload);
  const extra = async (ctx) => {
    if (!a.plate) return {};
    // Placa que en Pitbox ya es de otro cliente: no se le copian el motor y la
    // serie de la moto nueva (sería mezclar dos vehículos); que lo revise una persona.
    const { findVehicleByPlate } = require('../workshop/vehiclePlate.service');
    const existing = await findVehicleByPlate(tenantId, a.plate, { transaction: ctx.transaction });
    if (existing && existing.customer_id && existing.customer_id !== ctx.customer.id) {
      ctx.reasons.push(warning('vehicle_owner_differs', `La placa ${a.plate} ya está registrada en Pitbox a otro cliente: no se modificó ese vehículo. Revisa la placa del acta.`));
      return { vehicle_id: existing.id };
    }
    const { resolveVehicle } = otImport();
    const { vehicle } = await resolveVehicle({
      vehicle: {
        plate: a.plate,
        vin: n.vehicle.vin,
        engineNumber: n.vehicle.engineNumber,
        brand: n.vehicle.brand,
        model: n.vehicle.line || n.vehicle.description || null,
        year: n.vehicle.year,
        color: n.vehicle.color,
      },
      mileage: null,
    }, ctx);
    return { vehicle_id: vehicle.id };
  };
  const out = await syncSale(doc, n, a, { tenantId, forcedUserId, extra });
  if (out.status === 'processed' && !a.plate) {
    await out.update({ review_reasons: [...(out.review_reasons || []), warning('acta_without_plate', 'El acta no trae la placa todavía: el vehículo se registra cuando llegue con placa.')] });
  }
  return out;
}

async function retryWaitingActas(tenantId, negocioId) {
  const { ImpulsaInboundDocument } = models();
  const waiting = await ImpulsaInboundDocument.findAll({
    where: {
      tenant_id: tenantId,
      source: 'http_acta',
      status: { [Op.in]: ['needs_review', 'pending'] },
      payload: { IDNegocio: String(negocioId) },
    },
    order: [['created_at', 'DESC']],
    limit: 1,
  });
  for (const d of waiting) {
    const onlyWaiting = d.status === 'pending' || (d.review_reasons || []).every((r) => r.type === 'negocio_missing' || r.severity !== 'blocking');
    // eslint-disable-next-line no-await-in-loop
    if (onlyWaiting) await processActa(d, { tenantId, forcedUserId: null });
  }
}

async function processDocument(doc, { tenantId, userId = null }) {
  try {
    if (doc.source === 'http_negocio') return await processNegocio(doc, { tenantId, forcedUserId: userId });
    if (doc.source === 'http_acta') return await processActa(doc, { tenantId, forcedUserId: userId });
    throw new Error(`Tipo de documento no soportado: ${doc.source}`);
  } catch (err) {
    if (err.status) throw err;
    logger.error(`[impulsa] Error procesando documento ${doc.id}: ${err.message}`);
    await doc.update({ status: 'error', last_error: String(err.message).slice(0, 2000), attempts: doc.attempts + 1 });
    return doc;
  }
}

module.exports = {
  processDocument,
  SALE_SOURCE,
  APPROVED_STATES,
  // pruebas
  toSaleItems,
  buildNotes,
};
