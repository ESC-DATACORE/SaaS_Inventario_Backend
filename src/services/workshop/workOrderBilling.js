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

module.exports = { billingCustomerId, billingCustomer, billedToWhere };
