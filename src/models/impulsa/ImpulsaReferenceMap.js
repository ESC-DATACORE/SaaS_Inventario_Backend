// backend/src/models/impulsa/ImpulsaReferenceMap.js
//
// Homologación de un código de Impulsa (CodReferenciaServicio) con un
// producto o servicio de Pitbox. Se resuelve una vez por código: por SKU igual
// ('auto_sku'), a mano en la bandeja ('manual') o creando el producto con el
// código de Impulsa como SKU ('created').
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const ImpulsaReferenceMap = sequelize.define('ImpulsaReferenceMap', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  impulsa_code: { type: DataTypes.STRING(60), allowNull: false },
  product_id: { type: DataTypes.UUID, allowNull: false },
  item_type: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [['repuesto', 'servicio', 'mano_obra']] } },
  source: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'manual', validate: { isIn: [['auto_sku', 'manual', 'created']] } },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, {
  tableName: 'impulsa_reference_map',
  timestamps: true,
  underscored: true,
});

module.exports = ImpulsaReferenceMap;
