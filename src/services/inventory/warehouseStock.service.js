// backend/src/services/inventory/warehouseStock.service.js
//
// Existencias por bodega de un grupo de productos, calculadas al vuelo desde
// el kardex (inventory_movements). products.current_stock sigue siendo el
// saldo de toda la empresa; esto lo reparte entre bodegas.
//
// Mismo criterio que el kardex general con filtro de bodega
// (inventoryReport.service):
//  - Cada movimiento suma (in) o resta (out) en su bodega.
//  - Movimientos sin bodega y el "saldo sin documento" (current_stock − neto de
//    todos los movimientos: datos migrados o cargados sin kardex) se ubican en
//    la bodega del producto o, si no tiene, en la bodega por defecto.
//  Así la suma de las bodegas da siempre current_stock.
//
// No se usa la tabla product_warehouse_stock: nunca se mantuvo al día.
const { sequelize } = require('../../config/database');
const { QueryTypes } = require('sequelize');
const { getCurrentSchema } = require('../../config/tenantContext');

const schema = () => getCurrentSchema() || 'public';
const round4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000 + 0;

async function tenantWarehouses(tenantId, transaction) {
  return sequelize.query(`
    SELECT w.id, w.name, w.branch_id, w.is_active, b.name AS branch_name
    FROM "${schema()}"."warehouses" w
    LEFT JOIN "${schema()}"."branches" b ON b.id = w.branch_id
    WHERE w.tenant_id = :tenantId
    ORDER BY w.is_default DESC NULLS LAST, w.is_main DESC NULLS LAST, w.created_at ASC`, {
    replacements: { tenantId }, type: QueryTypes.SELECT, transaction,
  });
}

/**
 * @param {string} tenantId
 * @param {Array<{id, current_stock, warehouse_id, product_type, track_inventory}>} products
 * @param {{ branchId?: string|null, onlyMultiWarehouse?: boolean }} opts
 *   branchId: sede activa del usuario; marca sus bodegas con `here`.
 *   onlyMultiWarehouse: devolver null si la empresa tiene una sola bodega
 *   activa (no hay nada que repartir; ahorra la consulta en los listados).
 * @returns {Promise<Map<string, {warehouses: Array, here_qty: number|null, other_qty: number}>|null>}
 */
async function stockByWarehouse(tenantId, products, { branchId = null, onlyMultiWarehouse = false, transaction, warehouses: known } = {}) {
  if (!tenantId || !products?.length) return new Map();
  const warehouses = known || await tenantWarehouses(tenantId, transaction);
  const active = warehouses.filter((w) => w.is_active);
  if (onlyMultiWarehouse && active.length <= 1) return null;
  const byId = new Map(warehouses.map((w) => [w.id, w]));
  const defaultWarehouseId = warehouses[0]?.id || null;

  const stocked = products.filter((p) => p.product_type !== 'service' && p.track_inventory !== false);
  const ids = stocked.map((p) => p.id);
  const rows = ids.length ? await sequelize.query(`
    SELECT m.product_id, m.warehouse_id,
      SUM(CASE m.direction WHEN 'in' THEN m.quantity WHEN 'out' THEN -m.quantity ELSE 0 END) AS qty
    FROM "${schema()}"."inventory_movements" m
    WHERE m.tenant_id = :tenantId AND m.product_id IN (:ids)
    GROUP BY m.product_id, m.warehouse_id`, {
    replacements: { tenantId, ids }, type: QueryTypes.SELECT, transaction,
  }) : [];
  const moves = new Map();
  for (const r of rows) {
    if (!moves.has(r.product_id)) moves.set(r.product_id, []);
    moves.get(r.product_id).push(r);
  }

  const result = new Map();
  for (const p of stocked) {
    const home = (p.warehouse_id && byId.has(p.warehouse_id)) ? p.warehouse_id : defaultWarehouseId;
    const qtyBy = new Map();
    let netAll = 0;
    for (const r of moves.get(p.id) || []) {
      const q = Number(r.qty) || 0;
      netAll += q;
      const wid = (r.warehouse_id && byId.has(r.warehouse_id)) ? r.warehouse_id : home;
      qtyBy.set(wid, (qtyBy.get(wid) || 0) + q);
    }
    const undoc = (Number(p.current_stock) || 0) - netAll;
    if (home && Math.abs(undoc) > 0.0001) qtyBy.set(home, (qtyBy.get(home) || 0) + undoc);

    // Todas las bodegas activas (aunque estén en 0) y las inactivas con saldo.
    const list = warehouses
      .filter((w) => w.is_active || Math.abs(qtyBy.get(w.id) || 0) > 0.0001)
      .map((w) => ({
        warehouse_id: w.id,
        warehouse_name: w.name,
        branch_id: w.branch_id,
        branch_name: w.branch_name || null,
        is_active: w.is_active,
        here: Boolean(branchId && w.branch_id === branchId),
        qty: round4(qtyBy.get(w.id) || 0),
      }));
    const hereQty = branchId ? round4(list.filter((w) => w.here).reduce((s, w) => s + w.qty, 0)) : null;
    const otherQty = round4(list.filter((w) => !w.here).reduce((s, w) => s + w.qty, 0));
    result.set(p.id, { warehouses: list, here_qty: hereQty, other_qty: otherQty });
  }
  return result;
}

// ── Validación de existencias por bodega ─────────────────────────────────────
//
// Solo en empresas con más de una bodega activa (con una sola, la validación
// de siempre contra current_stock ya es la de la bodega). Solo productos que
// controlan inventario y NO permiten stock negativo.

const fmtQty = (n) => Number(n || 0).toLocaleString('es-CO', { maximumFractionDigits: 4 });

/**
 * Faltantes por bodega de un grupo de salidas.
 * @param {string} tenantId
 * @param {Array<{product, warehouse_id, quantity}>} requests  product = instancia/objeto con
 *   id, name, sku, current_stock, warehouse_id, product_type, track_inventory, allow_negative_stock
 *   (leído ANTES de aplicar estas salidas). Varias líneas del mismo producto y bodega se suman.
 * @returns {Promise<Array<{product_id, sku, name, warehouse_id, warehouse_name, available_here, requested, elsewhere: Array<{warehouse_id, warehouse_name, branch_name, qty}>}>>}
 */
async function warehouseShortages(tenantId, requests, { transaction } = {}) {
  const relevant = (requests || []).filter(({ product, warehouse_id, quantity }) => product && warehouse_id
    && product.product_type !== 'service' && product.track_inventory !== false && !product.allow_negative_stock
    && Number(quantity) > 0);
  if (!relevant.length) return [];
  const warehouses = await tenantWarehouses(tenantId, transaction);
  if (warehouses.filter((w) => w.is_active).length <= 1) return [];

  const wanted = new Map(); // `${product}|${warehouse}` -> { product, warehouse_id, qty }
  for (const r of relevant) {
    const key = `${r.product.id}|${r.warehouse_id}`;
    const cur = wanted.get(key) || { product: r.product, warehouse_id: r.warehouse_id, qty: 0 };
    cur.qty += Number(r.quantity) || 0;
    wanted.set(key, cur);
  }
  const products = [...new Map(relevant.map((r) => [r.product.id, r.product])).values()]
    .map((p) => (typeof p.get === 'function' ? p.get({ plain: true }) : p));
  const byWh = await stockByWarehouse(tenantId, products, { transaction, warehouses });

  const shortages = [];
  for (const { product, warehouse_id, qty } of wanted.values()) {
    const entry = byWh.get(product.id);
    if (!entry) continue;
    const here = entry.warehouses.find((w) => w.warehouse_id === warehouse_id);
    const have = here ? here.qty : 0;
    if (have + 0.0001 >= qty) continue;
    shortages.push({
      product_id: product.id,
      sku: product.sku,
      name: product.name,
      warehouse_id,
      warehouse_name: here?.warehouse_name || warehouses.find((w) => w.id === warehouse_id)?.name || 'la bodega',
      available_here: have,
      requested: round4(qty),
      elsewhere: entry.warehouses
        .filter((w) => w.warehouse_id !== warehouse_id && w.qty > 0.0001)
        .map((w) => ({ warehouse_id: w.warehouse_id, warehouse_name: w.warehouse_name, branch_name: w.branch_name, qty: w.qty })),
    });
  }
  return shortages;
}

function shortageLine(s) {
  const other = s.elsewhere.length
    ? ` (hay en ${s.elsewhere.map((w) => `${w.warehouse_name}: ${fmtQty(w.qty)}`).join(', ')}; haz un traslado)`
    : '';
  return `${s.name}: en ${s.warehouse_name} hay ${fmtQty(s.available_here)}, se piden ${fmtQty(s.requested)}${other}`;
}

function shortageMessage(shortages) {
  return `Stock insuficiente en la bodega: ${shortages.map(shortageLine).join(' · ')}`;
}

/** Lanza un error 400 si alguna salida deja una bodega en negativo. */
async function assertWarehouseStock(tenantId, requests, opts = {}) {
  const shortages = await warehouseShortages(tenantId, requests, opts);
  if (!shortages.length) return;
  const err = new Error(shortageMessage(shortages));
  err.status = 400;
  err.extra = { stock_errors: shortages.map((s) => ({ ...s, available_stock: s.available_here, scope: 'warehouse' })) };
  throw err;
}

// Razones de salida que se validan por bodega (salidas "operativas"). Las
// reversiones/correcciones (anular compra, revertir devolución…) no: deshacen
// algo que ya entró y bloquearlas dejaría documentos sin poder corregir.
const GUARDED_OUT_REASONS = new Set(['sale', 'taller_repuesto', 'internal_consumption', 'transfer_send', 'adjustment_out']);

/**
 * Stock contra el que se compara un conteo físico: el de la bodega del conteo
 * cuando la empresa tiene más de una bodega activa; si no (o el conteo no es
 * por bodega), current_stock de toda la empresa.
 * @param {Array<{id, current_stock, warehouse_id, product_type, track_inventory}>} products
 * @returns {Promise<Map<string, number>>} product_id -> cantidad
 */
async function stockForCount(tenantId, warehouseId, products, { transaction } = {}) {
  const plain = (products || []).map((p) => (typeof p.get === 'function' ? p.get({ plain: true }) : p));
  const global = new Map(plain.map((p) => [p.id, Number(p.current_stock) || 0]));
  if (!warehouseId || !plain.length) return global;
  const warehouses = await tenantWarehouses(tenantId, transaction);
  if (warehouses.filter((w) => w.is_active).length <= 1) return global;
  const byWh = await stockByWarehouse(tenantId, plain, { transaction, warehouses });
  const out = new Map();
  for (const p of plain) {
    const entry = byWh.get(p.id);
    const w = entry?.warehouses.find((x) => x.warehouse_id === warehouseId);
    out.set(p.id, entry ? (w ? w.qty : 0) : global.get(p.id));
  }
  return out;
}

module.exports = { stockByWarehouse, stockForCount, warehouseShortages, assertWarehouseStock, shortageMessage, GUARDED_OUT_REASONS };
