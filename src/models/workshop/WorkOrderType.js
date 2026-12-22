// backend/src/models/workshop/WorkOrderType.js
// Tipo de orden de trabajo (migración 2026121802). Ver controllers/workshop/workOrderTypes.controller.js.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const WorkOrderType = sequelize.define('WorkOrderType', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  name: { type: DataTypes.STRING(60), allowNull: false },
  color: { type: DataTypes.STRING(20), allowNull: true },
  // false = se cierra sin factura/remisión; el costo de los repuestos va a cost_account_id.
  generates_invoice: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  show_customer_signature: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
  // Condiciones del servicio propias (orden de servicio impresa); NULL = las de la empresa.
  service_conditions: { type: DataTypes.TEXT, allowNull: true },
  cost_account_id: { type: DataTypes.UUID, allowNull: true },
  cost_third_party_id: { type: DataTypes.UUID, allowNull: true },
  // Cobro a un tercero (ej. garantía que paga la ensambladora): cada OT de este
  // tipo debe escoger a quién se cobra antes de facturar.
  bills_third_party: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  // Tercero sugerido (opcional): la OT lo trae puesto y se puede cambiar.
  bill_to_customer_id: { type: DataTypes.UUID, allowNull: true },
  // Qué paga el tercero por defecto (migración 2026122101): 'all' todo,
  // 'labor' mano de obra y servicios (los repuestos al cliente), 'parts' solo
  // repuestos. Cada línea de la OT lo puede cambiar (work_order_items.paid_by).
  third_party_scope: {
    type: DataTypes.STRING(20), allowNull: false, defaultValue: 'all',
    validate: { isIn: [['all', 'labor', 'parts']] },
  },
  sort_order: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  is_active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
}, {
  tableName: 'work_order_types',
  timestamps: true,
  underscored: true,
});

module.exports = WorkOrderType;
