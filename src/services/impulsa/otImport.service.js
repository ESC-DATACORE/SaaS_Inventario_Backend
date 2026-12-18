// backend/src/services/impulsa/otImport.service.js
//
// Convierte un archivo de OT de Impulsa (impulsa_inbound_documents, source
// 'ftp_ot') en cliente + vehículo + OT espejo de Pitbox, y opcionalmente la
// factura. Ver "00 - Documentación/Plan_Integracion_Impulsa.md" §6 Fase 1.
//
// Reglas:
//  - Cada archivo es la foto completa de la OT. Si hay varios pendientes de la
//    misma OT se procesa solo el más reciente; los anteriores quedan 'superseded'.
//  - Las líneas de la OT espejo se REEMPLAZAN con las del archivo (se reversa el
//    inventario de las anteriores, igual que al quitar un ítem a mano).
//  - Los valores de Impulsa vienen con IVA incluido; el % de IVA sale del
//    producto de Pitbox (TarifaIVA del archivo no es confiable).
//  - Todo o nada: si algo bloquea (referencia sin homologar, sin stock, OT ya
//    facturada que cambió...), no se toca nada y el documento queda
//    'needs_review' con los motivos. Las advertencias no bloquean.
//
// Debe correr dentro del contexto de schema del tenant (runWithTenantSchema).

const { Op, fn, col, where: sqlWhere } = require('sequelize');
const logger = require('../../config/logger');
const { sequelize } = require('../../config/database');
const { calculateNitDv } = require('../../utils/nitDv');
const { normalizeOt, linesSignature, ImpulsaPayloadError } = require('./otPayload');

const SOURCE = 'impulsa';

const blocking = (type, message, extra = {}) => ({ type, severity: 'blocking', message, ...extra });
const warning = (type, message, extra = {}) => ({ type, severity: 'warning', message, ...extra });

class BlockedError extends Error {
  constructor(reasons) {
    super(reasons.map((r) => r.message).join(' · '));
    this.reasons = reasons;
  }
}

function models() {
  return require('../../models');
}

/** Usuario a cuyo nombre quedan OT, movimientos y factura: el configurado o el primer admin activo. */
async function resolveOperatorUserId(cfg, tenantId, transaction) {
  const { User } = models();
  if (cfg?.operator_user_id) {
    const u = await User.findOne({ where: { id: cfg.operator_user_id, tenant_id: tenantId, is_active: true }, attributes: ['id'], transaction });
    if (u) return u.id;
  }
  const admin = await User.findOne({
    where: { tenant_id: tenantId, is_active: true, role: { [Op.in]: ['admin', 'super_admin'] } },
    order: [['created_at', 'ASC']],
    attributes: ['id'],
    transaction,
  });
  return admin?.id || null;
}

// ── Cliente ──────────────────────────────────────────────────────────────

// Documento sin DV ni separadores, igual que la llave de la importación de
// terceros (thirdPartyImport.service.js#docKey): "900.123.456-7" → "900123456".
const taxIdKeySql = () => fn('regexp_replace', fn('upper', fn('split_part', col('tax_id'), '-', 1)), '[^0-9A-Z]', '', 'g');

async function resolveCustomer(n, { tenantId, transaction, reasons }) {
  const { Customer } = models();
  const c = n.customer;

  if (c.isCompany && c.dv) {
    const expected = calculateNitDv(c.taxId);
    if (expected !== null && expected !== c.dv) {
      reasons.push(warning('dv_mismatch', `El DV del NIT ${c.taxId} en Impulsa es ${c.dv}, pero el calculado es ${expected}. Revisa el documento del cliente.`));
    }
  }

  let customer = await Customer.findOne({
    where: { tenant_id: tenantId, [Op.and]: [sqlWhere(taxIdKeySql(), c.taxId)] },
    order: [['is_active', 'DESC'], ['updated_at', 'DESC']],
    transaction,
  });

  if (customer) {
    // No se pisa lo que ya tiene el cliente: solo se completan vacíos.
    const fill = {};
    if (!customer.email && c.email) fill.email = c.email;
    if (!customer.mobile && !customer.phone && c.phone) fill.mobile = c.phone;
    if (!customer.address && c.address) fill.address = c.address;
    if (Object.keys(fill).length) await customer.update(fill, { transaction });
    return { customer, created: false };
  }

  const { pendingFields } = require('../accounting/thirdPartySetup.service');
  customer = await Customer.create({
    tenant_id: tenantId,
    customer_type: c.isCompany ? 'company' : 'individual',
    document_type: c.documentType,
    tax_id: c.taxId,
    first_name: c.isCompany ? c.businessName : (c.firstName || c.businessName),
    last_name: c.isCompany ? null : (c.lastName || null),
    business_name: c.isCompany ? c.businessName : null,
    email: c.email,
    mobile: c.phone,
    address: c.address,
    city_code: c.cityCode,
    city: c.cityName,
    state: c.deptName,
    payment_terms: c.paymentTerms,
    notes: 'Creado por la integración con Impulsa',
    ...pendingFields(),
  }, { transaction });

  if (c.flags.granContribuyente || c.flags.autoRetenedor) {
    const marks = [c.flags.granContribuyente && 'gran contribuyente', c.flags.autoRetenedor && 'autorretenedor'].filter(Boolean).join(' y ');
    reasons.push(warning('customer_tax_flags', `En Impulsa el cliente figura como ${marks}: revisa sus retenciones en la ficha.`));
  }
  return { customer, created: true };
}

// ── Vehículo ─────────────────────────────────────────────────────────────

async function resolveVehicle(n, { tenantId, cfg, customer, transaction, reasons }) {
  const { Vehicle } = models();
  const { findVehicleByPlate, cleanPlate } = require('../workshop/vehiclePlate.service');
  const v = n.vehicle;

  let vehicle = await findVehicleByPlate(tenantId, v.plate, { transaction });
  if (vehicle) {
    if (vehicle.customer_id && vehicle.customer_id !== customer.id) {
      reasons.push(warning('vehicle_owner_differs', `La placa ${v.plate} está registrada a otro cliente en Pitbox. La OT queda a nombre del cliente de Impulsa; el propietario no se cambió.`));
    }
    const fill = {};
    if (!vehicle.customer_id) fill.customer_id = customer.id;
    if (!vehicle.vin && v.vin) fill.vin = v.vin;
    if (!vehicle.engine_number && v.engineNumber) fill.engine_number = v.engineNumber;
    if (!vehicle.brand && v.brand) fill.brand = v.brand;
    if (!vehicle.model && v.model) fill.model = v.model;
    if (!vehicle.year && v.year) fill.year = v.year;
    if (!vehicle.color && v.color) fill.color = v.color;
    if (Object.keys(fill).length) await vehicle.update(fill, { transaction });
    return { vehicle, created: false };
  }

  vehicle = await Vehicle.create({
    tenant_id: tenantId,
    customer_id: customer.id,
    plate: cleanPlate(v.plate),
    vehicle_type: cfg.vehicle_type || 'motocicleta',
    brand: v.brand,
    model: v.model,
    year: v.year,
    color: v.color,
    vin: v.vin,
    engine_number: v.engineNumber,
    current_mileage: n.mileage || null,
  }, { transaction });
  return { vehicle, created: true };
}

// ── Líneas ───────────────────────────────────────────────────────────────

/**
 * Resuelve cada línea a un producto de Pitbox: primero el mapeo guardado y,
 * si no hay, un producto con SKU igual al código (y deja el mapeo 'auto_sku').
 */
async function resolveLines(n, { tenantId, transaction, reasons }) {
  const { ImpulsaReferenceMap, Product } = models();
  const { workOrderItemTypeForProduct } = require('../../controllers/workshop/workOrders.controller');

  const codes = [...new Set(n.lines.map((l) => l.code).filter(Boolean))];
  const maps = codes.length
    ? await ImpulsaReferenceMap.findAll({
      where: { tenant_id: tenantId, impulsa_code: codes },
      include: [{ model: Product, as: 'product', required: false }],
      transaction,
    })
    : [];
  const byCode = new Map(maps.filter((m) => m.product).map((m) => [m.impulsa_code, m]));

  const resolved = [];
  for (const line of n.lines) {
    if (!line.code) {
      reasons.push(blocking('line_without_code', `La línea ${line.item} ("${line.description}") no trae código de referencia.`));
      continue;
    }
    if (line.quantity <= 0) {
      if (line.lineTotal !== 0) reasons.push(blocking('invalid_quantity', `La línea ${line.item} (${line.code}) tiene cantidad ${line.quantity}.`));
      continue;
    }
    if (line.discount) {
      // No se sabe aún si viene en % o en $ (Plan §7.1): mejor no facturar mal.
      reasons.push(blocking('line_discount', `La línea ${line.code} trae descuento (${line.discount}). Los descuentos por línea de Impulsa todavía no se interpretan: revisa la OT.`, { code: line.code }));
      continue;
    }

    let map = byCode.get(line.code);
    if (!map) {
      // eslint-disable-next-line no-await-in-loop -- pocas líneas por OT
      const product = await Product.findOne({
        where: { tenant_id: tenantId, [Op.and]: [sqlWhere(fn('upper', col('sku')), line.code)] },
        order: [['is_active', 'DESC']],
        transaction,
      });
      if (product) {
        // eslint-disable-next-line no-await-in-loop
        const [created] = await ImpulsaReferenceMap.findOrCreate({
          where: { tenant_id: tenantId, impulsa_code: line.code },
          defaults: { product_id: product.id, item_type: workOrderItemTypeForProduct(product), source: 'auto_sku' },
          transaction,
        });
        created.product = product;
        map = created;
        byCode.set(line.code, map);
      }
    }

    if (!map) {
      if (line.lineTotal === 0) {
        // Líneas informativas en $0 (ej. "RECEPCION VEHICULO"): no se cobran.
        reasons.push(warning('zero_line_skipped', `La línea ${line.code} ("${line.description}") vale $0 y no está homologada: no se pasó a la OT.`, { code: line.code }));
        continue;
      }
      reasons.push(blocking('unmapped_ref', `La referencia ${line.code} ("${line.description}") no está homologada con un producto de Pitbox.`, {
        code: line.code, description: line.description, unit_price: line.unitPrice,
      }));
      continue;
    }

    resolved.push({ line, product: map.product, itemType: map.item_type });
  }
  return resolved;
}

function resolveWarehouseId(n, resolved, cfg, reasons) {
  const map = cfg.warehouse_map || {};
  const parts = resolved.filter((r) => r.itemType === 'repuesto');
  const codes = [...new Set(parts.map((r) => r.line.warehouseCode).filter(Boolean))];
  const ids = [...new Set(codes.map((c) => map[c]).filter(Boolean))];
  if (ids.length > 1) {
    reasons.push(warning('multiple_warehouses', `Los repuestos vienen de varias bodegas de Impulsa (${codes.join(', ')}); todos se descontaron de la bodega de la OT.`));
  }
  const unmapped = codes.filter((c) => !map[c]);
  if (unmapped.length && cfg.default_warehouse_id && Object.keys(map).length) {
    reasons.push(warning('unmapped_warehouse', `Bodega de Impulsa sin homologar (${unmapped.join(', ')}): se usó la bodega por defecto.`));
  }
  const warehouseId = ids[0] || cfg.default_warehouse_id || null;
  if (!warehouseId && parts.length) {
    reasons.push(blocking('no_warehouse', 'La integración no tiene bodega configurada para descontar los repuestos.'));
  }
  return warehouseId;
}

// ── OT espejo ────────────────────────────────────────────────────────────

async function lastAppliedSignature(orderId, { transaction, excludeId }) {
  const { ImpulsaInboundDocument } = models();
  const last = await ImpulsaInboundDocument.findOne({
    where: { work_order_id: orderId, status: 'processed', id: { [Op.ne]: excludeId } },
    order: [['processed_at', 'DESC']],
    transaction,
  });
  if (!last) return null;
  try {
    return linesSignature(normalizeOt(last.payload, { fileName: last.file_name }).lines);
  } catch {
    return null;
  }
}

async function applyToWorkOrder(n, doc, ctx) {
  const { WorkOrder, WorkOrderItem } = models();
  const wo = require('../../controllers/workshop/workOrders.controller');
  const { tenantId, transaction, reasons, cfg, userId, customer, vehicle } = ctx;
  const signature = linesSignature(n.lines);
  const throwIfBlocked = () => {
    const blockers = reasons.filter((r) => r.severity === 'blocking');
    if (blockers.length) throw new BlockedError(blockers);
  };

  let order = await WorkOrder.findOne({
    where: { tenant_id: tenantId, external_source: SOURCE, external_id: n.externalId },
    lock: transaction.LOCK.UPDATE,
    transaction,
  });

  if (order) {
    const unchanged = (await lastAppliedSignature(order.id, { transaction, excludeId: doc.id })) === signature;
    if (order.sale_id && !unchanged) {
      throw new BlockedError([blocking('changed_after_invoice',
        `La OT ${order.order_number} ya está facturada en Pitbox y en Impulsa cambió. Decide si haces nota crédito/débito o descartas este archivo.`)]);
    }
    const header = { external_synced_at: new Date() };
    if (n.status) header.external_status = n.status;
    if (!order.sale_id) {
      if (n.mileage) header.mileage_in = n.mileage;
      if (n.notes) header.problem_description = n.notes;
    }
    if (unchanged || order.sale_id) {
      // Mismas líneas (el evento se disparó otra vez): solo el encabezado.
      await order.update(header, { transaction });
      return { order, changed: false };
    }
    if (order.status === 'cancelado') {
      throw new BlockedError([blocking('order_cancelled', `La OT ${order.order_number} está cancelada en Pitbox y llegó un cambio desde Impulsa.`)]);
    }

    const resolved = await resolveLines(n, ctx);
    const warehouseId = resolveWarehouseId(n, resolved, cfg, reasons);
    throwIfBlocked();
    await order.update({ ...header, ...(warehouseId ? { warehouse_id: warehouseId } : {}) }, { transaction });
    const current = await WorkOrderItem.findAll({ where: { work_order_id: order.id }, transaction });
    for (const item of current) {
      // eslint-disable-next-line no-await-in-loop -- reversa el inventario ítem por ítem
      await wo.destroyItemRestoringStock(item, transaction);
    }
    return addLines(order, resolved, ctx);
  }

  const resolved = await resolveLines(n, ctx);
  const warehouseId = resolveWarehouseId(n, resolved, cfg, reasons);
  throwIfBlocked();
  order = await wo.createWorkOrderCore({
    tenant_id: tenantId,
    user_id: userId,
    branch_id: null,
    data: {
      vehicle_id: vehicle.id,
      customer_id: customer.id,
      warehouse_id: warehouseId,
      mileage_in: n.mileage,
      problem_description: n.notes,
      notes: `OT de Impulsa #${n.externalId}${n.orderTypeCode ? ` (tipo ${n.orderTypeCode})` : ''}`,
    },
    transaction,
  });
  await order.update({
    external_source: SOURCE,
    external_id: n.externalId,
    external_status: n.status,
    external_synced_at: new Date(),
    ...(n.date && !Number.isNaN(n.date.getTime()) ? { received_at: n.date } : {}),
  }, { transaction });
  return addLines(order, resolved, ctx);
}

async function addLines(order, resolved, { tenantId, transaction, userId }) {
  const wo = require('../../controllers/workshop/workOrders.controller');
  const stockReasons = [];
  for (const { line, product, itemType } of resolved) {
    try {
      // eslint-disable-next-line no-await-in-loop -- el orden de las líneas importa para el stock
      await wo.createCatalogItem({
        order,
        tenant_id: tenantId,
        user_id: userId,
        product_id: product.id,
        item_type: itemType,
        qty: line.quantity,
        unit_price: line.unitPrice,
        tax_percentage: undefined,
        technician_id: null,
        requiresApproval: false,
        priceIncludesTaxOverride: true,
        transaction,
      });
    } catch (err) {
      if (!(err instanceof wo.WorkOrderItemError)) throw err;
      stockReasons.push(blocking(/stock/i.test(err.message) ? 'insufficient_stock' : 'item_error', `${line.code}: ${err.message}`, { code: line.code }));
    }
  }
  if (stockReasons.length) throw new BlockedError(stockReasons);

  await wo.recalcOrderTotals(order, transaction);
  return { order, changed: true };
}

// ── Orquestación ─────────────────────────────────────────────────────────

/**
 * Procesa un documento. Devuelve el documento actualizado. Nunca lanza por
 * problemas de datos (quedan en el documento); sí por errores de infraestructura.
 */
async function processDocument(docId, { tenantId, userId: forcedUserId = null } = {}) {
  const { ImpulsaInboundDocument, ImpulsaTenantConfig } = models();
  const doc = await ImpulsaInboundDocument.findOne({ where: { id: docId, tenant_id: tenantId } });
  if (!doc) throw Object.assign(new Error('Documento no encontrado'), { status: 404 });
  if (doc.source !== 'ftp_ot') throw Object.assign(new Error('Este tipo de documento todavía no se procesa'), { status: 400 });
  if (['processed', 'superseded', 'discarded'].includes(doc.status)) return doc;

  let n;
  try {
    n = normalizeOt(doc.payload, { fileName: doc.file_name });
  } catch (err) {
    if (!(err instanceof ImpulsaPayloadError)) throw err;
    await doc.update({ status: 'error', last_error: err.message, attempts: doc.attempts + 1 });
    return doc;
  }

  // Solo la versión más reciente de la OT: si hay una más nueva (pendiente o ya
  // procesada), esta ya no aplica.
  const newer = await ImpulsaInboundDocument.findOne({
    where: {
      tenant_id: tenantId,
      source: 'ftp_ot',
      external_id: n.externalId,
      id: { [Op.ne]: doc.id },
      status: { [Op.in]: ['pending', 'needs_review', 'processed', 'error'] },
      [Op.or]: [
        { remote_mtime: { [Op.gt]: doc.remote_mtime || new Date(0) } },
        { remote_mtime: doc.remote_mtime || new Date(0), created_at: { [Op.gt]: doc.created_at } },
      ],
    },
    attributes: ['id'],
  });
  if (newer) {
    await doc.update({ status: 'superseded', processed_at: new Date() });
    return doc;
  }

  const cfg = await ImpulsaTenantConfig.findOne({ where: { tenant_id: tenantId } });
  if (!cfg) throw Object.assign(new Error('La empresa no tiene configurada la integración con Impulsa'), { status: 400 });

  const reasons = [];
  const transaction = await sequelize.transaction();
  let result;
  let customerCreated = null;
  try {
    const userId = forcedUserId || await resolveOperatorUserId(cfg, tenantId, transaction);
    if (!userId) throw new BlockedError([blocking('no_operator', 'La integración no tiene usuario operador (ni hay un administrador activo).')]);
    const ctx = { tenantId, transaction, reasons, cfg, userId };
    const { customer, created } = await resolveCustomer(n, ctx);
    if (created) customerCreated = customer;
    const { vehicle } = await resolveVehicle(n, { ...ctx, customer });
    result = await applyToWorkOrder(n, doc, { ...ctx, customer, vehicle });

    // Las versiones anteriores de esta OT que seguían pendientes ya no aplican.
    await ImpulsaInboundDocument.update(
      { status: 'superseded', processed_at: new Date() },
      { where: { tenant_id: tenantId, source: 'ftp_ot', external_id: n.externalId, id: { [Op.ne]: doc.id }, status: { [Op.in]: ['pending', 'needs_review', 'error'] } }, transaction },
    );
    await doc.update({
      status: 'processed',
      review_reasons: reasons,
      work_order_id: result.order.id,
      customer_id: customer.id,
      vehicle_id: vehicle.id,
      sale_id: result.order.sale_id || null,
      external_id: n.externalId,
      attempts: doc.attempts + 1,
      last_error: null,
      processed_at: new Date(),
      processed_by: forcedUserId,
    }, { transaction });
    await transaction.commit();
    result.userId = userId;
  } catch (err) {
    if (!transaction.finished) await transaction.rollback();
    if (err instanceof BlockedError) {
      const all = [...err.reasons, ...reasons.filter((r) => r.severity === 'warning')];
      await doc.update({ status: 'needs_review', review_reasons: all, external_id: n.externalId, attempts: doc.attempts + 1, last_error: null });
      return doc;
    }
    logger.error(`[impulsa] Error procesando documento ${doc.id}: ${err.message}`);
    await doc.update({ status: 'error', last_error: err.message.slice(0, 2000), external_id: n.externalId, attempts: doc.attempts + 1 });
    return doc;
  }

  if (customerCreated) {
    const { notifyNewThirdParty } = require('../accounting/thirdPartySetup.service');
    notifyNewThirdParty(tenantId, 'customer', customerCreated, { creatorName: 'Integración Impulsa' }).catch(() => {});
  }

  if (cfg.auto_invoice && result.changed !== false && !result.order.sale_id) {
    await autoInvoice(doc, result.order, { tenantId, userId: result.userId });
  }
  return doc;
}

// Advertencias que no impiden facturar sola: las líneas informativas en $0
// (ej. "RECEPCION VEHICULO") llegan en todas las OT.
const HARMLESS_WARNINGS = new Set(['zero_line_skipped']);

/**
 * Factura electrónica automática de la OT espejo. Solo si no hubo otras
 * advertencias: ante cualquier duda, la factura la emite una persona.
 */
async function autoInvoice(doc, order, { tenantId, userId }) {
  if ((doc.review_reasons || []).some((r) => !HARMLESS_WARNINGS.has(r.type))) return;
  const { WorkOrder } = models();
  const fresh = await WorkOrder.findOne({ where: { id: order.id, tenant_id: tenantId } });
  if (!fresh || fresh.sale_id || !(Number(fresh.total_amount) > 0)) return;
  try {
    if (!['listo', 'por_retirar', 'entregado'].includes(fresh.status)) await fresh.update({ status: 'listo', completed_at: fresh.completed_at || new Date() });
    const { generateSaleCore } = require('../../controllers/workshop/workOrders.controller');
    const { status, body } = await generateSaleCore({
      user: { tenant_id: tenantId, id: userId },
      params: { id: fresh.id },
      body: { document_type: 'factura' },
      branch_id: null,
    });
    if (status === 201) {
      await doc.update({ sale_id: body.data.sale_id });
    } else {
      await doc.update({ review_reasons: [...(doc.review_reasons || []), warning('auto_invoice_failed', `No se pudo facturar automáticamente: ${body.message}`)] });
    }
  } catch (err) {
    logger.error(`[impulsa] Factura automática de la OT ${order.order_number} falló: ${err.message}`);
    await doc.update({ review_reasons: [...(doc.review_reasons || []), warning('auto_invoice_failed', `No se pudo facturar automáticamente: ${err.message}`)] });
  }
}

/** Procesa todo lo pendiente del tenant actual (más antiguo primero). */
async function processPending(tenantId, { limit = 100 } = {}) {
  const { ImpulsaInboundDocument } = models();
  const pending = await ImpulsaInboundDocument.findAll({
    where: { tenant_id: tenantId, source: 'ftp_ot', status: 'pending' },
    order: [['remote_mtime', 'DESC'], ['created_at', 'DESC']],
    attributes: ['id'],
    limit,
  });
  // Del más nuevo al más viejo: el primero de cada OT deja a los demás 'superseded'.
  const out = [];
  for (const { id } of pending) {
    // eslint-disable-next-line no-await-in-loop -- secuencial a propósito (inventario)
    out.push(await processDocument(id, { tenantId }));
  }
  return out;
}

module.exports = {
  processDocument,
  processPending,
  resolveOperatorUserId,
  resolveCustomer,
  resolveVehicle,
  resolveLines,
  BlockedError,
};
