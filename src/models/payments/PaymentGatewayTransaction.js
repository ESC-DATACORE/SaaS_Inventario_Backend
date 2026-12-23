// backend/src/models/payments/PaymentGatewayTransaction.js
// Un intento de pago en línea (Wompi) del saldo de una venta. La referencia es
// única por intento; el webhook y la conciliación aplican el resultado por el
// mismo camino (services/onlinePayments/onlinePayment.service.js#applyGatewayResult).
// Migración 2026122303.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const FINAL_STATUSES = ['approved', 'declined', 'voided', 'error'];

const PaymentGatewayTransaction = sequelize.define('PaymentGatewayTransaction', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  provider: { type: DataTypes.STRING(30), allowNull: false },
  provider_transaction_id: { type: DataTypes.STRING(120), allowNull: true },
  reference: { type: DataTypes.STRING(120), allowNull: false },
  amount: { type: DataTypes.DECIMAL(18, 2), allowNull: false },
  currency: { type: DataTypes.STRING(3), allowNull: false, defaultValue: 'COP' },
  // pending | approved | declined | voided | error
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pending' },
  payment_method_type: { type: DataTypes.STRING(40), allowNull: true },
  sale_id: { type: DataTypes.UUID, allowNull: true },
  customer_id: { type: DataTypes.UUID, allowNull: true },
  // payment_id del abono en sales.payment_history (el primero si se repartió en remisiones)
  payment_id: { type: DataTypes.UUID, allowNull: true },
  receipt_numbers: { type: DataTypes.ARRAY(DataTypes.TEXT), allowNull: true },
  checkout_url: { type: DataTypes.TEXT, allowNull: true },
  raw_response: { type: DataTypes.JSONB, allowNull: true },
  status_message: { type: DataTypes.TEXT, allowNull: true },
  finalized_at: { type: DataTypes.DATE, allowNull: true },
  last_checked_at: { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'payment_gateway_transactions',
  underscored: true,
  timestamps: true,
  createdAt: 'created_at',
  updatedAt: 'updated_at',
});

PaymentGatewayTransaction.FINAL_STATUSES = FINAL_STATUSES;
PaymentGatewayTransaction.isFinal = (status) => FINAL_STATUSES.includes(status);

module.exports = PaymentGatewayTransaction;
