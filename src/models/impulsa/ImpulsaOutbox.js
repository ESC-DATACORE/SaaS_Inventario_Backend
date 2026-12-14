// backend/src/models/impulsa/ImpulsaOutbox.js
//
// Envíos pendientes de Pitbox a Impulsa (referencias, existencias y, cuando
// Auteco lo habilite, precio y costo). Un solo pendiente por dedupe_key: los
// cambios seguidos de un mismo producto se consolidan en un envío.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const ImpulsaOutbox = sequelize.define('ImpulsaOutbox', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  kind: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [['reference', 'stock', 'price', 'cost']] } },
  entity_id: { type: DataTypes.UUID, allowNull: false },
  dedupe_key: { type: DataTypes.STRING(160), allowNull: false },
  payload: { type: DataTypes.JSONB, allowNull: true },
  status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'pending', validate: { isIn: [['pending', 'sent', 'error', 'dead']] } },
  attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  next_attempt_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  last_error: { type: DataTypes.TEXT, allowNull: true },
  response: { type: DataTypes.JSONB, allowNull: true },
  sent_at: { type: DataTypes.DATE, allowNull: true },
}, {
  tableName: 'impulsa_outbox',
  timestamps: true,
  underscored: true,
});

module.exports = ImpulsaOutbox;
