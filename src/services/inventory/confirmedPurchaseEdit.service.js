// backend/src/services/inventory/confirmedPurchaseEdit.service.js
//
// Corrección de los ítems de una compra ya confirmada o recibida.
//
//  - Confirmada (sin recibir): no hay inventario ni asiento de la compra; solo
//    se reemplazan los ítems (los pagos ya hechos se conservan y el neto nuevo
//    no puede quedar por debajo de lo pagado).
//  - Recibida completa: además,
//      1. entra al inventario lo nuevo (al costo aterrizado, como al recibir) y
//         sale lo que había entrado con los ítems viejos (al costo con que
//         entró: 'purchase_edit_reversal', costo específico como una
//         devolución a proveedor);
//      2. el costo promedio queda como si la compra hubiera entrado con los
//         valores nuevos: (stock × promedio − viejo + nuevo) / stock final;
//      3. último costo y precio de venta se actualizan con las reglas de
//         siempre (el precio nunca baja solo);
//      4. después del commit se reversa el asiento de la compra y se genera
//         uno nuevo (los pagos tienen su propio asiento y no cambian).
//
// Lo que ya salió vendido antes de la corrección quedó con el costo de ese
// momento (igual que con una compra registrada tarde); el recálculo de
// kárdex (Inventario → Kárdex) lo puede corregir con vista previa.
'use strict';

const { Op } = require('sequelize');
const { coToday } = require('../../utils/colombiaTime');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const round4 = (n) => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;

function dateOnly(value) {
  if (!value) return coToday();
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/** Motivo por el que la compra confirmada/recibida NO se puede corregir, o null. */
async function confirmedPurchaseEditBlocker(purchase, tenantId, transaction) {
  const { SupplierReturn } = require('../../models');
  const SupportDocument = require('../../models/dian/SupportDocument');

  if (purchase.status === 'cancelled') return 'La compra está anulada: no se puede corregir.';
  if (purchase.status === 'partially_received') {
    return 'La compra tiene una recepción parcial: termina de recibirla para poder corregirla.';
  }
  if (!['confirmed', 'received'].includes(purchase.status)) return 'Solo se pueden corregir compras en borrador, confirmadas o recibidas.';
  if (Number(purchase.returned_amount || 0) > 0) return 'La compra tiene devoluciones a proveedor: no se puede corregir.';

  const [returns, supportDocs] = await Promise.all([
    SupplierReturn.count({ where: { tenant_id: tenantId, purchase_id: purchase.id, status: { [Op.notIn]: ['rejected', 'cancelled', 'reversed'] } }, transaction }),
    SupportDocument.count({ where: { tenant_id: tenantId, purchase_id: purchase.id, dian_status: { [Op.ne]: 'rejected' } }, transaction }),
  ]);
  if (returns) return 'La compra tiene devoluciones a proveedor registradas: no se puede corregir.';
  if (supportDocs) return 'La compra ya tiene documento soporte enviado a la DIAN: corrígela con una nota de ajuste.';

  if (purchase.status === 'received') {
    const { assertPeriodOpen } = require('../accounting/journalEntry.service');
    try {
      await assertPeriodOpen(tenantId, `${dateOnly(purchase.purchase_date)}T12:00:00`, transaction);
      for (const r of purchase.receipts || []) {
        if (r?.date) await assertPeriodOpen(tenantId, `${dateOnly(r.date)}T12:00:00`, transaction);
      }
      await assertPeriodOpen(tenantId, new Date(), transaction);
    } catch (err) {
      if (err.status === 400) return err.message;
      throw err;
    }
  }
  return null;
}

/**
 * Lo que la compra tiene dentro del inventario hoy, por producto: entradas
 * menos salidas de sus propios movimientos (una compra ya corregida antes
 * tiene entrada + reverso + entrada nueva).
 */
async function receivedPurchaseStock(purchaseId, tenantId, transaction) {
  const { InventoryMovement } = require('../../models');
  const rows = await InventoryMovement.findAll({
    where: { tenant_id: tenantId, reference_type: 'purchase', reference_id: purchaseId },
    attributes: ['product_id', 'warehouse_id', 'direction', 'quantity', 'total_cost'],
    transaction,
  });
  const byKey = new Map();
  for (const m of rows) {
    const key = `${m.product_id}|${m.warehouse_id || ''}`;
    const acc = byKey.get(key) || { product_id: m.product_id, warehouse_id: m.warehouse_id, quantity: 0, cost: 0 };
    const sign = m.direction === 'in' ? 1 : -1;
    acc.quantity += sign * Number(m.quantity || 0);
    acc.cost += sign * Number(m.total_cost || 0);
    byKey.set(key, acc);
  }
  return [...byKey.values()]
    .filter((r) => round4(r.quantity) > 0)
    .map((r) => ({ ...r, quantity: round4(r.quantity), cost: round2(r.cost), unit_cost: r.cost > 0 ? r.cost / r.quantity : 0 }));
}

/** Promedio después de cambiar `oldQ` unidades a `oldValue` por `newQ` a `newValue`. */
function correctedAverage(stock, average, oldQ, oldValue, newQ, newValue) {
  const finalStock = stock - oldQ + newQ;
  if (stock > 0 && finalStock > 0) {
    const value = stock * average - oldValue + newValue;
    if (value > 0) return value / finalStock;
  }
  if (newQ > 0) return newValue / newQ;
  return average;
}

/**
 * Pasos 1-3 para una compra recibida, ya con los ítems nuevos guardados (en
 * la misma transacción). Deja los ítems como recibidos completos y una sola
 * recepción que refleja la compra corregida.
 */
async function restockReceivedPurchase(purchase, tenantId, userId, transaction) {
  const { PurchaseItem, Product } = require('../../models/inventory');
  const { createMovementsBatch } = require('../../controllers/inventory/movements.controller');
  const { resolveLandedPurchaseUnitCost } = require('../../utils/costResolver');
  const { registerPurchaseCostsBatch } = require('./purchaseCost.service');
  const { purchaseIvaToCost } = require('../accounting/autoEntries.service');
  const { bulkUpdateById } = require('../../utils/bulkUpdate');

  const old = await receivedPurchaseStock(purchase.id, tenantId, transaction);
  const items = await PurchaseItem.findAll({ where: { purchase_id: purchase.id }, order: [['line_number', 'ASC']], transaction });
  const warehouseId = old[0]?.warehouse_id || purchase.warehouse_id;
  if (!warehouseId) {
    throw Object.assign(new Error('No se pudo determinar la bodega de la compra: asígnale una bodega.'), { statusCode: 400 });
  }

  const productIds = [...new Set([...old.map((o) => o.product_id), ...items.map((i) => i.product_id)])];
  const before = new Map((await Product.findAll({
    where: { id: productIds, tenant_id: tenantId },
    attributes: ['id', 'current_stock', 'average_cost', 'tax_config'],
    transaction,
  })).map((p) => [p.id, { stock: Number(p.current_stock || 0), average: Number(p.average_cost || 0), taxConfig: p.tax_config }]));

  const ivaToCostAll = await purchaseIvaToCost(purchase, tenantId);
  const movementDate = dateOnly(new Date());
  const incoming = [];
  for (const item of items) {
    const p = before.get(item.product_id);
    if (!p) continue;
    const cost = resolveLandedPurchaseUnitCost(item, purchase, { ivaToCost: ivaToCostAll || p.taxConfig?.iva_status === 'excluido' });
    incoming.push({ item, cost });
  }

  // Entradas primero: así la salida de lo viejo no deja el stock en negativo
  // cuando parte de la mercancía ya se vendió.
  const lines = [
    ...incoming.map(({ item, cost }) => ({
      tenant_id: tenantId, movement_type: 'entrada', movement_reason: 'purchase_receipt',
      reference_type: 'purchase', reference_id: purchase.id, product_id: item.product_id,
      warehouse_id: warehouseId, quantity: Number(item.quantity), unit_cost: cost, user_id: userId,
      movement_date: movementDate,
      notes: `Corrección de la compra ${purchase.purchase_number} - ${item.product_name}`,
    })),
    ...old.map((o) => ({
      tenant_id: tenantId, movement_type: 'salida', movement_reason: 'purchase_edit_reversal',
      reference_type: 'purchase', reference_id: purchase.id, product_id: o.product_id,
      warehouse_id: o.warehouse_id || warehouseId, quantity: o.quantity, unit_cost: round2(o.unit_cost), user_id: userId,
      movement_date: movementDate,
      notes: `Corrección de la compra ${purchase.purchase_number}: sale lo recibido antes del cambio`,
    })),
  ];
  const { products } = await createMovementsBatch(lines, transaction, { skipMissing: true });

  // Promedio corregido por producto (los movimientos no lo dejan bien: la
  // salida no toca el promedio).
  const averages = [];
  for (const id of productIds) {
    const p = before.get(id);
    const fresh = products.get(id);
    if (!p || !fresh) continue;
    const oldRows = old.filter((o) => o.product_id === id);
    const newRows = incoming.filter((n) => n.item.product_id === id);
    const avg = correctedAverage(
      p.stock, p.average,
      oldRows.reduce((s, o) => s + o.quantity, 0), oldRows.reduce((s, o) => s + o.cost, 0),
      newRows.reduce((s, n) => s + Number(n.item.quantity), 0), newRows.reduce((s, n) => s + Number(n.item.quantity) * n.cost, 0),
    );
    fresh.setDataValue('average_cost', round2(avg));
    averages.push({ id, average_cost: round2(avg) });
  }
  await bulkUpdateById(Product, averages, ['average_cost'], { transaction });

  // Último costo y precio de venta (el precio nunca baja solo).
  await registerPurchaseCostsBatch(
    incoming.filter(({ item }) => products.has(item.product_id)).map(({ item, cost }) => ({
      product: products.get(item.product_id),
      newCost: cost || Number(item.unit_cost) || 0,
      margin: item.profit_margin_pct != null && item.profit_margin_pct !== '' ? Number(item.profit_margin_pct) : null,
      salePrice: item.sale_price != null && Number(item.sale_price) > 0 ? Number(item.sale_price) : null,
    })),
    { tenant_id: tenantId, date: purchase.purchase_date, sourceType: 'purchase', sourceId: purchase.id, sourceNumber: purchase.purchase_number },
    transaction,
  );

  await bulkUpdateById(PurchaseItem, items.map((i) => ({ id: i.id, received_quantity: i.quantity })), ['received_quantity'], { transaction });

  const receipts = Array.isArray(purchase.receipts) ? purchase.receipts : [];
  const receipt = {
    id: require('crypto').randomUUID(),
    number: 1,
    date: receipts[0]?.date || dateOnly(purchase.purchase_date),
    user_id: userId,
    notes: `Compra corregida el ${movementDate}${receipts.length > 1 ? ` (reemplaza ${receipts.length} recepciones)` : ''}`,
    is_final: true,
    items: items.map((i) => ({ item_id: i.id, product_id: i.product_id, product_name: i.product_name, quantity: Number(i.quantity) })),
    amounts: null,
    journal_entry_id: null,
    pending_invoice: purchase.purchase_kind === 'order' && !purchase.invoice_number,
    edited_at: new Date().toISOString(),
  };
  await purchase.update({ receipts: [receipt] }, { transaction });
  return { productIds, receipt };
}

/**
 * Paso 4 (después del commit): reversar los asientos de la compra (de cada
 * recepción y del cruce de factura) y generar uno solo con los valores nuevos.
 */
async function repostPurchaseAccounting(purchaseId, tenantId, userId, reason) {
  const logger = require('../../config/logger');
  const { Purchase } = require('../../models/inventory');
  const { JournalEntry } = require('../../models');
  const { reverseSourceEntries, generatePurchaseEntry } = require('../accounting/autoEntries.service');
  try {
    await reverseSourceEntries('purchase', purchaseId, tenantId, userId, reason);
    const stillActive = await JournalEntry.count({
      where: { tenant_id: tenantId, source_type: 'purchase', source_id: purchaseId, status: { [Op.ne]: 'voided' }, reversed_by_entry_id: null },
    });
    if (stillActive) {
      logger.warn(`[accounting] Compra ${purchaseId} corregida: no se pudo reversar su asiento; no se genera el nuevo (revisar en Salud contable).`);
      return;
    }
    const purchase = await Purchase.findByPk(purchaseId);
    const pendingInvoice = purchase.purchase_kind === 'order' && !purchase.invoice_number;
    const entry = await generatePurchaseEntry(purchase, tenantId, userId, pendingInvoice ? { mode: 'receipt_only' } : {});
    if (entry?.id) {
      await purchase.update({
        receipts: (purchase.receipts || []).map((r, i) => (i === 0 ? { ...r, journal_entry_id: entry.id } : r)),
      });
    }
  } catch (err) {
    logger.warn(`[accounting] Error regenerando el asiento de la compra corregida ${purchaseId}: ${err.message}`);
  }
}

module.exports = {
  confirmedPurchaseEditBlocker,
  receivedPurchaseStock,
  correctedAverage,
  restockReceivedPurchase,
  repostPurchaseAccounting,
};
