// backend/src/models/impulsa/ImpulsaInboundDocument.js
//
// Lo que llega de Impulsa, guardado crudo antes de procesarlo: el archivo de
// OT que deja el evento por FTP (una foto completa de la OT por cada cambio de
// estado) y, en la fase 3, los Negocios/Actas por HTTP. El procesador
// (services/impulsa/otImport.service.js) lo convierte en cliente, vehículo y
// OT espejo; si algo no se puede resolver solo, queda en 'needs_review' con
// los motivos para la bandeja de revisión.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const STATUSES = ['pending', 'needs_review', 'processed', 'superseded', 'error', 'discarded'];

const ImpulsaInboundDocument = sequelize.define('ImpulsaInboundDocument', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  source: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [['ftp_ot', 'http_negocio', 'http_acta']] } },
  external_id: { type: DataTypes.STRING(60), allowNull: true },
  file_name: { type: DataTypes.STRING(255), allowNull: true },
  file_hash: { type: DataTypes.STRING(64), allowNull: false },
  remote_mtime: { type: DataTypes.DATE, allowNull: true },
  payload: { type: DataTypes.JSONB, allowNull: false },
  status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'pending', validate: { isIn: [STATUSES] } },
  // [{ type, severity: 'blocking'|'warning', message, code?, ... }]
  review_reasons: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
  work_order_id: { type: DataTypes.UUID, allowNull: true },
  sale_id: { type: DataTypes.UUID, allowNull: true },
  customer_id: { type: DataTypes.UUID, allowNull: true },
  vehicle_id: { type: DataTypes.UUID, allowNull: true },
  attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  last_error: { type: DataTypes.TEXT, allowNull: true },
  processed_at: { type: DataTypes.DATE, allowNull: true },
  processed_by: { type: DataTypes.UUID, allowNull: true },
  // Firma de las líneas que este documento dejó en la venta (Negocio/Acta).
  applied_signature: { type: DataTypes.STRING(64), allowNull: true },
}, {
  tableName: 'impulsa_inbound_documents',
  timestamps: true,
  underscored: true,
});

ImpulsaInboundDocument.STATUSES = STATUSES;
module.exports = ImpulsaInboundDocument;
