// backend/src/models/payments/PaymentProvider.js
// Pasarela de pagos en línea de la empresa (Wompi). Llaves cifradas con
// utils/metaTokenCrypto.js; nunca se devuelven, solo masked_credentials.
// Migración 2026122303. Ver services/onlinePayments/onlinePayment.service.js.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const PaymentProvider = sequelize.define('PaymentProvider', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  provider: { type: DataTypes.STRING(30), allowNull: false },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  test_mode: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  credentials_encrypted: { type: DataTypes.TEXT, allowNull: true },
  masked_credentials: { type: DataTypes.JSONB, allowNull: true },
  // { bank_account_id } cuenta donde Wompi deposita (el abono se contabiliza ahí)
  settings: { type: DataTypes.JSONB, allowNull: true },
}, {
  tableName: 'payment_providers',
  underscored: true,
  timestamps: true,
  createdAt: 'created_at',
  updatedAt: 'updated_at',
});

module.exports = PaymentProvider;
