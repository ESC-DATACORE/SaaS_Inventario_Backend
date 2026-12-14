// backend/src/models/impulsa/ImpulsaTenantConfig.js
//
// Configuración de la integración con Impulsa CRM (Auteco) de una empresa.
// Vive en `public` (PUBLIC_SCHEMA_MODELS): el job que lee el FTP y el webhook
// de Negocios/Actas la consultan antes de saber en qué schema trabajar.
// Los secretos (contraseña FTP, token del webhook) van cifrados con
// utils/metaTokenCrypto.js; nunca se devuelven completos en un GET.
// Ver migración 2026121201-impulsa-integration.js.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const ImpulsaTenantConfig = sequelize.define('ImpulsaTenantConfig', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false, unique: true },
  enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  // X-Cod-Establecimiento / X-Nit-Compania de la API de inventario. Solo los
  // edita el superadmin: el token de esa API es general de Impulsa y lo único
  // que separa a un concesionario de otro es este código.
  establishment_code: { type: DataTypes.STRING(30), allowNull: true },
  company_nit: { type: DataTypes.STRING(30), allowNull: true },
  ftp_enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  ftp_host: { type: DataTypes.STRING(255), allowNull: true },
  ftp_port: { type: DataTypes.INTEGER, allowNull: true },
  ftp_protocol: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ftp', validate: { isIn: [['ftp', 'ftps']] } },
  ftp_user: { type: DataTypes.STRING(120), allowNull: true },
  ftp_password_enc: { type: DataTypes.TEXT, allowNull: true },
  ftp_dir: { type: DataTypes.STRING(255), allowNull: false, defaultValue: '/' },
  // Usuario de la empresa a cuyo nombre quedan los movimientos de inventario,
  // la OT y la factura que crea la integración (no hay usuario en un job).
  operator_user_id: { type: DataTypes.UUID, allowNull: true },
  default_warehouse_id: { type: DataTypes.UUID, allowNull: true },
  // { "<CodBodega de Impulsa>": "<warehouse_id de Pitbox>" }
  warehouse_map: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  vehicle_type: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'motocicleta' },
  // Factura electrónica automática al llegar la OT. El archivo no trae el
  // estado: el evento de Impulsa debe filtrar por el estado de cobro.
  auto_invoice: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  webhook_key: { type: DataTypes.STRING(64), allowNull: true, unique: true },
  webhook_token_enc: { type: DataTypes.TEXT, allowNull: true },
  sync_refs: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  sync_stock: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  sync_prices: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  sync_cost: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  impulsa_default_bodega: { type: DataTypes.STRING(20), allowNull: true },
  price_list_map: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
  last_ftp_poll_at: { type: DataTypes.DATE, allowNull: true },
  last_ftp_ok_at: { type: DataTypes.DATE, allowNull: true },
  last_error: { type: DataTypes.TEXT, allowNull: true },
  last_error_at: { type: DataTypes.DATE, allowNull: true },
  updated_by: { type: DataTypes.UUID, allowNull: true },
}, {
  tableName: 'impulsa_tenant_configs',
  timestamps: true,
  underscored: true,
});

module.exports = ImpulsaTenantConfig;
