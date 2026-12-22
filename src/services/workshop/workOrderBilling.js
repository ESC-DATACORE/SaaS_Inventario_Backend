// backend/src/services/workshop/workOrderBilling.js
//
// A nombre de quién se factura una OT, en este orden:
//  1. El tercero que paga (bill_to_customer_id), copiado del tipo de orden:
//     garantía que cobra la ensambladora (SYM), aseguradora, etc.
//  2. El conductor (driver_customer_id), si es distinto al propietario: es
//     quien trae el vehículo y paga.
//  3. El propietario del vehículo (customer_id).
// Se usa al generar el documento, al agrupar OT en una factura (mismo cliente
// a facturar) y al pasar abonos a anticipo.
const { Op } = require('sequelize');

function billingCustomerId(order) {
  return order?.bill_to_customer_id || order?.driver_customer_id || order?.customer_id || null;
}

// Ficha del cliente a facturar, si la OT se cargó con los includes
// `bill_to`, `customer` y `driver`.
function billingCustomer(order) {
  if (order?.bill_to_customer_id) return order.bill_to || null;
  return order?.driver_customer_id ? (order.driver || null) : (order?.customer || null);
}

// `where` de WorkOrder: OT que se facturan a este cliente.
function billedToWhere(customerId) {
  return {
    [Op.or]: [
      { bill_to_customer_id: customerId },
      { bill_to_customer_id: null, driver_customer_id: customerId },
      { bill_to_customer_id: null, driver_customer_id: null, customer_id: customerId },
    ],
  };
}

// ── Cobro dividido ───────────────────────────────────────────────────────────
// En una OT con tercero, cada línea la paga el tercero o el cliente (quien
// trae el vehículo: conductor o propietario). Primero el ajuste de la línea
// (work_order_items.paid_by); si no tiene, la regla del tipo de orden
// (third_party_scope): 'all' todo al tercero, 'labor' mano de obra, servicios
// y líneas libres al tercero y repuestos al cliente, 'parts' al revés.
// Sin tercero en la OT, todo lo paga el cliente.
const THIRD_PARTY_SCOPES = ['all', 'labor', 'parts'];
const isPart = (item) => item?.item_type === 'repuesto';

function itemPayer(item, order, orderType) {
  if (!order?.bill_to_customer_id) return 'customer';
  if (item?.paid_by === 'customer' || item?.paid_by === 'third_party') return item.paid_by;
  return defaultPayer(item, orderType);
}

// Lo que propone la regla del tipo (sin el ajuste de la línea).
function defaultPayer(item, orderType) {
  const scope = THIRD_PARTY_SCOPES.includes(orderType?.third_party_scope) ? orderType.third_party_scope : 'all';
  if (scope === 'labor') return isPart(item) ? 'customer' : 'third_party';
  if (scope === 'parts') return isPart(item) ? 'third_party' : 'customer';
  return 'third_party';
}

// Reparte las líneas de la OT entre los dos pagadores.
function splitItemsByPayer(items, order, orderType) {
  const thirdParty = [];
  const customer = [];
  for (const item of items || []) (itemPayer(item, order, orderType) === 'third_party' ? thirdParty : customer).push(item);
  return { thirdParty, customer };
}

// Cliente que paga su parte en un cobro dividido: el conductor si lo hay,
// si no el propietario (nunca el tercero).
function ownCustomerId(order) {
  return order?.driver_customer_id || order?.customer_id || null;
}
function ownCustomer(order) {
  return order?.driver_customer_id ? (order.driver || null) : (order?.customer || null);
}

module.exports = {
  billingCustomerId, billingCustomer, billedToWhere,
  THIRD_PARTY_SCOPES, itemPayer, defaultPayer, splitItemsByPayer, ownCustomerId, ownCustomer,
};
