// backend/src/services/finance/cashBox.service.js
//
// Cajas por sede (caja general, caja menor, caja de ventas de motos…). El
// efectivo de cada cobro o pago entra/sale de una caja:
//   1. la que eligió el usuario (cash_box_id), si es válida para la sede;
//   2. si no, la primera caja de la sede que recibe ese concepto;
//   3. si no, la caja por defecto de la sede.
// Sin cajas configuradas todo sigue como antes (cash_box_id null → cuenta de
// caja mapeada en Contabilidad). Solo aplica al efectivo: tarjeta y
// transferencia van a bancos.
const { Op } = require('sequelize');

// Conceptos que puede recibir una caja.
const CONCEPTS = {
  taller: 'Taller (órdenes de trabajo y sus facturas)',
  vehiculos: 'Venta de vehículos',
  ventas: 'Ventas de mostrador (repuestos y demás)',
  anticipos: 'Anticipos de clientes',
  gastos: 'Gastos',
  compras: 'Pagos a proveedores',
};

const isCashMethod = (method) => {
  const m = String(method || '').toLowerCase().trim();
  return ['efectivo', 'cash', 'contado'].includes(m);
};

// Cajas activas que sirven en la sede (las de la sede y las de todas las sedes).
async function boxesForBranch(tenantId, branchId, transaction) {
  const { CashBox } = require('../../models');
  const where = { tenant_id: tenantId, is_active: true };
  where[Op.or] = branchId ? [{ branch_id: branchId }, { branch_id: null }] : [{ branch_id: null }];
  return CashBox.findAll({ where, order: [['sort_order', 'ASC'], ['name', 'ASC']], transaction });
}

// Caja por defecto de la sede: la marcada (la de la sede antes que la global);
// si ninguna está marcada, la primera.
function defaultBox(boxes, branchId) {
  const marked = boxes.filter((b) => b.is_default);
  return marked.find((b) => b.branch_id === branchId) || marked[0] || boxes[0] || null;
}

function pickBox(boxes, branchId, concept) {
  if (!boxes.length) return null;
  const byConcept = concept
    ? boxes.filter((b) => (b.concepts || []).includes(concept))
    : [];
  return byConcept.find((b) => b.branch_id === branchId) || byConcept[0] || defaultBox(boxes, branchId);
}

/**
 * Caja de un movimiento en efectivo. Devuelve el id o null (no es efectivo, o
 * la sede no tiene cajas).
 * @param {object} p
 * @param {string} p.tenantId
 * @param {string} p.branchId
 * @param {string} p.method      medio de pago
 * @param {string} [p.concept]   taller | vehiculos | ventas | anticipos | gastos | compras
 * @param {string} [p.requestedId] caja elegida por el usuario
 */
async function resolveCashBoxId({ tenantId, branchId, method, concept, requestedId, transaction, boxes }) {
  if (!isCashMethod(method)) return null;
  const list = boxes || await boxesForBranch(tenantId, branchId, transaction);
  if (!list.length) return null;
  if (requestedId) {
    const chosen = list.find((b) => b.id === requestedId);
    if (chosen) return chosen.id;
  }
  return pickBox(list, branchId, concept)?.id || null;
}

// Concepto de un cobro de venta: vehículos si la venta lleva un vehículo;
// taller si la venta salió de una OT; si no, ventas de mostrador.
/**
 * ¿Alguna de estas categorías (o una de sus categorías padre) está marcada
 * como de vehículos? Sube hasta 5 niveles.
 */
async function inVehicleCategory(categoryIds, transaction) {
  const { Category } = require('../../models');
  let ids = [...new Set((categoryIds || []).filter(Boolean))];
  const seen = new Set();
  for (let level = 0; ids.length && level < 5; level += 1) {
    ids.forEach((id) => seen.add(id));
    const cats = await Category.findAll({ where: { id: ids }, attributes: ['id', 'parent_id', 'is_vehicle'], transaction });
    if (cats.some((c) => c.is_vehicle)) return true;
    ids = [...new Set(cats.map((c) => c.parent_id).filter((id) => id && !seen.has(id)))];
  }
  return false;
}

async function saleConcept(sale, transaction) {
  if (!sale) return 'ventas';
  const models = require('../../models');
  const items = sale.items || sale.SaleItems || await models.SaleItem.findAll({
    where: { sale_id: sale.id },
    attributes: ['id', 'product_id', 'vehicle_details'],
    include: [{ model: models.Product, as: 'product', attributes: ['id', 'product_type'] }],
    transaction,
  });
  let hasVehicle = items.some((i) => i.vehicle_details || i.product?.product_type === 'vehicle');
  if (!hasVehicle) {
    const ids = [...new Set(items.map((i) => i.product_id).filter(Boolean))];
    if (ids.length) {
      const products = await models.Product.findAll({ where: { id: ids }, attributes: ['id', 'product_type', 'category_id'], transaction });
      hasVehicle = products.some((p) => p.product_type === 'vehicle')
        || await inVehicleCategory(products.map((p) => p.category_id), transaction);
    }
  }
  if (hasVehicle) return 'vehiculos';
  if (sale.converted_to_work_order_id) return 'taller';
  const fromOrder = await models.WorkOrder.count({
    where: { [Op.or]: [{ sale_id: sale.id }, { third_party_sale_id: sale.id }] },
    transaction,
  }).catch(() => 0);
  return fromOrder ? 'taller' : 'ventas';
}

/**
 * Efectivo esperado por caja de una sesión: base por caja (la base sin
 * desglose va a la caja por defecto) + entradas - salidas en efectivo. Los
 * movimientos sin caja (de antes de configurar cajas) van a la por defecto.
 * Devuelve null si la sede no tiene cajas.
 */
async function expectedByBox(session, transactions, normalizeMethod) {
  const boxes = await boxesForBranch(session.tenant_id, session.branch_id);
  if (!boxes.length) return null;
  const def = defaultBox(boxes, session.branch_id);
  const out = {};
  boxes.forEach((b) => { out[b.id] = 0; });
  const opening = session.opening_by_box && typeof session.opening_by_box === 'object' ? session.opening_by_box : null;
  if (!session.opening_in_count) {
    // La base es informativa: no entra al esperado de ninguna caja.
  } else if (opening) {
    Object.entries(opening).forEach(([id, v]) => { if (id in out) out[id] += Number(v) || 0; else out[def.id] += Number(v) || 0; });
  } else {
    out[def.id] += Number(session.opening_amount) || 0;
  }
  transactions.forEach((t) => {
    if (normalizeMethod(t.method) !== 'efectivo') return;
    const id = t.cash_box_id && t.cash_box_id in out ? t.cash_box_id : def.id;
    out[id] += t.direction === 'in' ? t.amount : -t.amount;
  });
  Object.keys(out).forEach((k) => { out[k] = Math.round(out[k] * 100) / 100; });
  return { amounts: out, boxes: boxes.map((b) => ({ id: b.id, name: b.name, box_type: b.box_type, is_default: b.id === def.id })) };
}

/**
 * Parte de la base de apertura que suma al esperado de efectivo: toda, en las
 * cajas de antes del cambio (opening_in_count); nada, desde entonces.
 */
function countedOpening(session) {
  return session && session.opening_in_count ? Number(session.opening_amount) || 0 : 0;
}

module.exports = {
  countedOpening,
  CONCEPTS, isCashMethod, boxesForBranch, defaultBox, pickBox, resolveCashBoxId, saleConcept, expectedByBox,
};
