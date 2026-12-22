// backend/src/models/finance/CashBox.js
// Caja de una sede (caja general, caja menor, caja de ventas de motos…), con
// su subcuenta PUC y los conceptos cuyo efectivo recibe. Migración 2026122201.
// Ver services/finance/cashBox.service.js.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const CashBox = sequelize.define('CashBox', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  // null = sirve en todas las sedes
  branch_id: { type: DataTypes.UUID, allowNull: true },
  name: { type: DataTypes.STRING(100), allowNull: false },
  // general → subcuenta de 110505 Caja general; menor → de 110510 Cajas menores
  box_type: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'general', validate: { isIn: [['general', 'menor']] } },
  chart_of_account_id: { type: DataTypes.UUID, allowNull: false },
  // taller | vehiculos | ventas | anticipos | gastos | compras
  concepts: { type: DataTypes.ARRAY(DataTypes.TEXT), allowNull: false, defaultValue: [] },
  // Recibe lo que ninguna otra caja de la sede reclama (y la base de apertura).
  is_default: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, {
  tableName: 'cash_boxes',
  underscored: true,
  timestamps: true,
  createdAt: 'created_at',
  updatedAt: 'updated_at',
});

module.exports = CashBox;
