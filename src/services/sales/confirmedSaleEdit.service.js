// backend/src/services/sales/confirmedSaleEdit.service.js
//
// Edición de los ítems de una venta YA CONFIRMADA (remisión, o factura que la
// DIAN rechazó). Al guardar:
//   1. se devuelve al inventario lo que la venta tiene afuera hoy (neto de sus
//      movimientos: salidas menos reversos), a la bodega y costo de salida;
//   2. se reemplazan los ítems (misma lógica que el borrador, en update());
//   3. se vuelven a sacar del inventario los ítems nuevos al promedio vigente;
//   4. después del commit, se reversa el asiento de la venta y se genera uno
//      nuevo con los ítems nuevos (los cobros al confirmar van dentro de ese
//      asiento, ver salePaymentsForEntry; los abonos tienen el suyo y no cambian).
//
// Lo que no se puede editar así (y el motivo que ve el usuario) lo decide
// confirmedSaleEditBlocker: factura aceptada o en curso en la DIAN (se corrige
// con nota crédito/débito), remisión ya facturada, devoluciones, notas,
// ingresos diferidos, períodos contables cerrados.
'use strict';

const { Op } = require('sequelize');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const round4 = (n) => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;

// Estados DIAN de una factura que todavía se puede corregir: la DIAN no la
// tiene como válida.
const EDITABLE_INVOICE_DIAN_STATUSES = ['rejected'];

function dateOnly(value) {
  if (!value) return new Date().toISOString().slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/**
 * Motivo por el que una venta confirmada NO se puede editar, o null si se
 * puede. Las ventas en borrador no pasan por aquí (se editan siempre).
 */
async function confirmedSaleEditBlocker(sale, tenantId, transaction) {
  const { Sale, CustomerReturn, DeferredRevenue } = require('../../models');

  if (sale.status === 'cancelled') return 'La venta está anulada: no se puede editar.';
  if (sale.status === 'pending') {
    return 'Esta venta se generó desde una orden de trabajo: corrígela desde la OT (revertir la OT y editar sus ítems).';
  }
  if (sale.status !== 'completed') return 'Solo se pueden editar ventas en borrador o confirmadas.';
  if (['nota_credito', 'nota_debito', 'cotizacion'].includes(sale.document_type)) {
    return 'Este documento no se edita después de confirmado.';
  }
  if (sale.document_type === 'factura' && !EDITABLE_INVOICE_DIAN_STATUSES.includes(sale.dian_status)) {
    return sale.dian_status === 'accepted'
      ? 'La factura ya fue aceptada por la DIAN: corrígela con una nota crédito o débito.'
      : 'La factura ya se envió a la DIAN: espera la respuesta. Si la rechaza podrás editarla; si la acepta, se corrige con nota crédito o débito.';
  }
  if (sale.invoiced_in_sale_id) return 'Esta remisión ya está incluida en una factura: no se puede editar.';
  if (sale.is_consolidated_invoice) return 'Esta factura agrupa remisiones: no se puede editar.';
  if (Number(sale.returned_amount || 0) > 0) return 'La venta tiene devoluciones aprobadas: no se puede editar.';

  const [returns, notes, deferrals] = await Promise.all([
    CustomerReturn.count({ where: { tenant_id: tenantId, sale_id: sale.id, status: { [Op.notIn]: ['rejected', 'reversed'] } }, transaction }),
    Sale.count({ where: { tenant_id: tenantId, reference_sale_id: sale.id, status: { [Op.ne]: 'cancelled' } }, transaction }),
    DeferredRevenue.count({ where: { tenant_id: tenantId, sale_id: sale.id }, transaction }),
  ]);
  if (returns) return 'La venta tiene devoluciones registradas: no se puede editar.';
  if (notes) return 'La venta tiene notas crédito o débito: no se puede editar.';
  if (deferrals) return 'La venta tiene ingresos diferidos en causación: no se puede editar.';

  const { assertPeriodOpen } = require('../accounting/journalEntry.service');
  try {
    // El asiento nuevo va con la fecha de la venta; la reversión del
    // asiento ya aprobado, con la de hoy.
    await assertPeriodOpen(tenantId, `${dateOnly(sale.sale_date)}T12:00:00`, transaction);
    await assertPeriodOpen(tenantId, new Date(), transaction);
  } catch (err) {
    if (err.status === 400) return err.message;
    throw err;
  }
  return null;
}

/**
 * Lo que la venta tiene afuera del inventario hoy, por producto y bodega:
 * salidas menos entradas de sus propios movimientos (una venta ya editada
 * antes tiene salida + reverso + salida nueva).
 */
async function outstandingSaleStock(saleId, tenantId, transaction) {
  const { InventoryMovement } = require('../../models');
  const rows = await InventoryMovement.findAll({
    where: { tenant_id: tenantId, reference_type: 'sale', reference_id: saleId },
    attributes: ['product_id', 'warehouse_id', 'direction', 'quantity', 'total_cost'],
    transaction,
  });
  const byKey = new Map();
  for (const m of rows) {
    const key = `${m.product_id}|${m.warehouse_id || ''}`;
    const acc = byKey.get(key) || { product_id: m.product_id, warehouse_id: m.warehouse_id, quantity: 0, cost: 0 };
    const sign = m.direction === 'out' ? 1 : -1;
    acc.quantity += sign * Number(m.quantity || 0);
    acc.cost += sign * Number(m.total_cost || 0);
    byKey.set(key, acc);
  }
  return [...byKey.values()]
    .filter((r) => round4(r.quantity) > 0)
    .map((r) => ({
      product_id: r.product_id,
      warehouse_id: r.warehouse_id,
      quantity: round4(r.quantity),
      unit_cost: r.cost > 0 ? round2(r.cost / r.quantity) : 0,
    }));
}

/** Paso 1: devolver al inventario lo que la venta tiene afuera. */
async function returnSaleStock(sale, tenantId, userId, transaction) {
  const { createMovement } = require('../../controllers/inventory/movements.controller');
  const outstanding = await outstandingSaleStock(sale.id, tenantId, transaction);
  for (const line of outstanding) {
    await createMovement({
      tenant_id: tenantId, movement_type: 'entrada', movement_reason: 'sale_reversal',
      reference_type: 'sale', reference_id: sale.id, product_id: line.product_id,
      warehouse_id: line.warehouse_id, quantity: line.quantity, unit_cost: line.unit_cost,
      user_id: userId, movement_date: new Date().toISOString().slice(0, 10),
      notes: `Edición de la venta ${sale.sale_number}: se devuelve lo despachado antes del cambio`,
    }, transaction);
  }
  return outstanding;
}

class SaleEditError extends Error {
  constructor(message, extra = {}) {
    super(message);
    this.status = 400;
    this.extra = extra;
  }
}

/**
 * Paso 3: sacar del inventario los ítems nuevos (mismas reglas que
 * confirm(): ítems rechazados, servicios y líneas libres no mueven stock;
 * el costo es el promedio vigente y queda en el SaleItem).
 */
async function dispatchSaleStock(sale, tenantId, userId, transaction) {
  const { SaleItem, Product } = require('../../models');
  const { createMovement } = require('../../controllers/inventory/movements.controller');
  const { resolveUnitCost } = require('../../utils/costResolver');

  const items = await SaleItem.findAll({ where: { sale_id: sale.id }, transaction });
  const stockItems = items.filter((i) => i.approval_status !== 'rechazado'
    && i.item_type !== 'service' && i.item_type !== 'free_line' && i.product_id);
  if (!stockItems.length) return;

  const products = new Map((await Product.findAll({
    where: { id: [...new Set(stockItems.map((i) => i.product_id))], tenant_id: tenantId },
    transaction,
  })).map((p) => [p.id, p]));

  const tracked = stockItems.filter((i) => products.get(i.product_id)?.track_inventory);
  if (tracked.length && !sale.warehouse_id) {
    throw new SaleEditError('Esta venta tiene productos que descuentan inventario: selecciona una bodega.');
  }

  // Stock suficiente (ya con lo devuelto en el paso 1), igual que al confirmar.
  const needed = new Map();
  for (const i of tracked) needed.set(i.product_id, (needed.get(i.product_id) || 0) + Number(i.quantity || 0));
  const stockErrors = [];
  for (const [productId, qty] of needed) {
    const p = products.get(productId);
    if (p.allow_negative_stock) continue;
    const fresh = await Product.findByPk(productId, { attributes: ['current_stock'], transaction });
    if (Number(fresh.current_stock) < qty - 0.0001) {
      stockErrors.push({ product_id: productId, sku: p.sku, name: p.name, available_stock: Number(fresh.current_stock), requested: qty });
    }
  }
  if (stockErrors.length) {
    throw new SaleEditError(
      `Stock insuficiente en ${stockErrors.length} ítem(s): ${stockErrors.map((e) => `• ${e.name}: disponible ${e.available_stock}, solicitado ${e.requested}`).join(', ')}`,
      { stock_errors: stockErrors },
    );
  }

  for (const item of tracked) {
    const product = await Product.findByPk(item.product_id, { transaction });
    const cost = resolveUnitCost({ unit_price: item.unit_price }, product);
    if (Number(item.unit_cost || 0) !== cost) await item.update({ unit_cost: cost }, { transaction });
    await createMovement({
      tenant_id: tenantId, movement_type: 'salida', movement_reason: 'sale',
      reference_type: 'sale', reference_id: sale.id, product_id: item.product_id,
      warehouse_id: sale.warehouse_id, quantity: item.quantity, unit_cost: cost, user_id: userId,
      movement_date: new Date().toISOString().slice(0, 10),
      notes: `Venta ${sale.sale_number} (editada) - ${item.product_name}`,
    }, transaction);
  }
  return tracked.map((i) => i.product_id);
}

/**
 * Paso 4 (después del commit): reversar el asiento de la venta y generar el
 * nuevo. Secuencial: el nuevo no debe crearse si la reversión falló, o el
 * ingreso quedaría dos veces.
 */
async function repostSaleAccounting(saleId, tenantId, userId, reason) {
  const logger = require('../../config/logger');
  const { Sale, SaleItem, JournalEntry } = require('../../models');
  const { reverseSourceEntries, generateSaleEntry } = require('../accounting/autoEntries.service');
  try {
    const sale = await Sale.findByPk(saleId, { include: [{ model: SaleItem, as: 'items' }] });
    await reverseSourceEntries('sale', saleId, tenantId, userId, reason);
    const stillActive = await JournalEntry.count({
      where: { tenant_id: tenantId, source_type: 'sale', source_id: saleId, status: { [Op.ne]: 'voided' }, reversed_by_entry_id: null },
    });
    if (stillActive) {
      logger.warn(`[accounting] Venta ${saleId} editada: no se pudo reversar su asiento; no se genera el nuevo (revisar en Salud contable).`);
      return;
    }
    await generateSaleEntry(sale, sale.items, tenantId, userId);
  } catch (err) {
    logger.warn(`[accounting] Error regenerando el asiento de la venta editada ${saleId}: ${err.message}`);
  }
}

/** Campos de pago que cambian con el total nuevo (lo pagado no se toca). */
function paymentFieldsAfterEdit(sale, newTotal) {
  const { salePaymentStatus } = require('../../utils/saleAmounts');
  const { resolvePaymentTerms } = require('./paymentTerms.service');
  const probe = { total_amount: newTotal, returned_amount: sale.returned_amount };
  return {
    payment_status: salePaymentStatus(probe, sale.paid_amount),
    ...resolvePaymentTerms({
      total: newTotal,
      settled: Number(sale.paid_amount || 0),
      baseDate: sale.sale_date || new Date(),
      creditDays: sale.credit_days,
      dueDate: sale.due_date,
      paymentTerms: sale.payment_terms,
    }),
  };
}

module.exports = {
  confirmedSaleEditBlocker,
  outstandingSaleStock,
  returnSaleStock,
  dispatchSaleStock,
  repostSaleAccounting,
  paymentFieldsAfterEdit,
  SaleEditError,
  EDITABLE_INVOICE_DIAN_STATUSES,
};
