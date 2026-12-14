// backend/src/routes/superadmin/impulsa.routes.js
//
// Configuración de la integración con Impulsa CRM (Auteco) por empresa.
// Montado en superadmin.routes.js como /api/superadmin/impulsa-config (ya
// pasa por authMiddleware, denyImpersonation, loadPlatformScope y el guard de
// empresas restringidas). Mismo criterio que /ensambladora-config: ningún GET
// devuelve un secreto completo.

const express = require('express');
const crypto = require('crypto');
const { checkPermission } = require('../../middleware/checkPermission');
const { tenantScopeWhere } = require('../../middleware/platformScope');
const { encryptToken } = require('../../utils/metaTokenCrypto');
const { invalidateModulesCache } = require('../../services/moduleAccess');
const { runWithTenantSchema } = require('../../config/tenantContext');
const { VEHICLE_TYPES } = require('../../constants/vehicleTypes');
const audit = require('../../utils/audit');

const router = express.Router();
const MODULE_KEY = 'impulsa';

function models() {
  return require('../../models');
}

function present(cfg, tenant) {
  if (!cfg) return null;
  return {
    tenant_id: cfg.tenant_id,
    tenant: tenant ? { id: tenant.id, company_name: tenant.company_name, business_name: tenant.business_name } : undefined,
    modulo_activo: tenant ? (tenant.modules_enabled || []).includes(MODULE_KEY) : undefined,
    enabled: cfg.enabled,
    establishment_code: cfg.establishment_code,
    company_nit: cfg.company_nit,
    ftp_enabled: cfg.ftp_enabled,
    ftp_host: cfg.ftp_host,
    ftp_port: cfg.ftp_port,
    ftp_protocol: cfg.ftp_protocol,
    ftp_user: cfg.ftp_user,
    ftp_password_set: !!cfg.ftp_password_enc,
    ftp_dir: cfg.ftp_dir,
    operator_user_id: cfg.operator_user_id,
    default_warehouse_id: cfg.default_warehouse_id,
    warehouse_map: cfg.warehouse_map || {},
    vehicle_type: cfg.vehicle_type,
    auto_invoice: cfg.auto_invoice,
    webhook_key: cfg.webhook_key,
    webhook_token_set: !!cfg.webhook_token_enc,
    sync_refs: cfg.sync_refs,
    sync_stock: cfg.sync_stock,
    sync_prices: cfg.sync_prices,
    sync_cost: cfg.sync_cost,
    impulsa_default_bodega: cfg.impulsa_default_bodega,
    last_ftp_poll_at: cfg.last_ftp_poll_at,
    last_ftp_ok_at: cfg.last_ftp_ok_at,
    last_error: cfg.last_error,
    last_error_at: cfg.last_error_at,
    updated_at: cfg.updated_at,
  };
}

async function loadTenant(req, res) {
  const { Tenant } = models();
  const tenant = await Tenant.findByPk(req.params.tenantId, { attributes: ['id', 'company_name', 'business_name', 'modules_enabled', 'schema_name'] });
  if (!tenant) res.status(404).json({ error: 'Empresa no encontrada' });
  return tenant;
}

/** GET /impulsa-config — empresas con la integración configurada. */
router.get('/', checkPermission('superadmin.view_all'), async (req, res) => {
  try {
    const { ImpulsaTenantConfig, Tenant } = models();
    const rows = await ImpulsaTenantConfig.findAll({
      where: tenantScopeWhere(req, 'tenant_id'),
      include: [{ model: Tenant, as: 'tenant', attributes: ['id', 'company_name', 'business_name', 'modules_enabled'] }],
      order: [['updated_at', 'DESC']],
    });
    const { apiSettings } = require('../../services/impulsa/impulsaApiClient');
    res.json({ success: true, data: rows.map((r) => present(r, r.tenant)), api_configured: apiSettings().configured });
  } catch (error) {
    console.error('Error listando configuraciones de Impulsa:', error);
    res.status(500).json({ error: 'Error al listar las configuraciones de Impulsa' });
  }
});

/** GET /impulsa-config/tenants-disponibles — selector para agregar una empresa. */
router.get('/tenants-disponibles', checkPermission('superadmin.view_all'), async (req, res) => {
  try {
    const { Tenant } = models();
    const tenants = await Tenant.findAll({
      where: tenantScopeWhere(req),
      attributes: ['id', 'company_name', 'business_name'],
      order: [['company_name', 'ASC']],
    });
    res.json({ success: true, tenants });
  } catch (error) {
    console.error('Error listando empresas:', error);
    res.status(500).json({ error: 'Error al listar empresas' });
  }
});

/** GET /impulsa-config/:tenantId — configuración + usuarios y bodegas de la empresa para los selectores. */
router.get('/:tenantId', checkPermission('superadmin.view_all'), async (req, res) => {
  try {
    const tenant = await loadTenant(req, res);
    if (!tenant) return;
    const { ImpulsaTenantConfig, User, Warehouse } = models();
    const cfg = await ImpulsaTenantConfig.findOne({ where: { tenant_id: tenant.id } });
    const users = await User.findAll({
      where: { tenant_id: tenant.id, is_active: true },
      attributes: ['id', 'first_name', 'last_name', 'email', 'role'],
      order: [['first_name', 'ASC']],
    });
    const warehouses = await runWithTenantSchema(tenant.schema_name || null, () => Warehouse.findAll({
      where: { tenant_id: tenant.id, is_active: true },
      attributes: ['id', 'name', 'code', 'is_default'],
      order: [['is_default', 'DESC'], ['name', 'ASC']],
    }));
    res.json({
      success: true,
      data: present(cfg, tenant),
      tenant: { id: tenant.id, company_name: tenant.company_name, modulo_activo: (tenant.modules_enabled || []).includes(MODULE_KEY) },
      users,
      warehouses,
      vehicle_types: VEHICLE_TYPES,
    });
  } catch (error) {
    console.error('Error leyendo configuración de Impulsa:', error);
    res.status(500).json({ error: 'Error al leer la configuración de Impulsa' });
  }
});

/**
 * PUT /impulsa-config/:tenantId — crea o actualiza. Los secretos solo se
 * reemplazan si llegan (ftp_password vacío = conservar el actual).
 */
router.put('/:tenantId', checkPermission('superadmin.manage_all'), async (req, res) => {
  try {
    const tenant = await loadTenant(req, res);
    if (!tenant) return;
    const { ImpulsaTenantConfig } = models();
    const b = req.body || {};

    if (b.ftp_protocol !== undefined && !['ftp', 'ftps'].includes(b.ftp_protocol)) {
      return res.status(400).json({ error: 'El protocolo del FTP debe ser ftp o ftps' });
    }
    if (b.vehicle_type !== undefined && !VEHICLE_TYPES.includes(b.vehicle_type)) {
      return res.status(400).json({ error: 'Tipo de vehículo inválido' });
    }
    if (b.ftp_port !== undefined && b.ftp_port !== null && b.ftp_port !== '' && !(Number(b.ftp_port) > 0 && Number(b.ftp_port) < 65536)) {
      return res.status(400).json({ error: 'Puerto del FTP inválido' });
    }
    if (b.warehouse_map !== undefined && (typeof b.warehouse_map !== 'object' || Array.isArray(b.warehouse_map))) {
      return res.status(400).json({ error: 'El mapeo de bodegas debe ser un objeto { código Impulsa: bodega }' });
    }

    const updates = { updated_by: req.user.id };
    const text = (v, max) => (v === null || v === undefined ? null : String(v).trim().slice(0, max) || null);
    if (b.enabled !== undefined) updates.enabled = !!b.enabled;
    if (b.establishment_code !== undefined) updates.establishment_code = text(b.establishment_code, 30);
    if (b.company_nit !== undefined) updates.company_nit = text(b.company_nit, 30);
    if (b.ftp_enabled !== undefined) updates.ftp_enabled = !!b.ftp_enabled;
    if (b.ftp_host !== undefined) updates.ftp_host = text(b.ftp_host, 255);
    if (b.ftp_port !== undefined) updates.ftp_port = b.ftp_port ? Number(b.ftp_port) : null;
    if (b.ftp_protocol !== undefined) updates.ftp_protocol = b.ftp_protocol;
    if (b.ftp_user !== undefined) updates.ftp_user = text(b.ftp_user, 120);
    if (b.ftp_password) updates.ftp_password_enc = encryptToken(String(b.ftp_password));
    if (b.ftp_dir !== undefined) updates.ftp_dir = text(b.ftp_dir, 255) || '/';
    if (b.operator_user_id !== undefined) updates.operator_user_id = b.operator_user_id || null;
    if (b.default_warehouse_id !== undefined) updates.default_warehouse_id = b.default_warehouse_id || null;
    if (b.warehouse_map !== undefined) {
      updates.warehouse_map = Object.fromEntries(Object.entries(b.warehouse_map)
        .map(([k, v]) => [String(k).trim(), v || null])
        .filter(([k, v]) => k && v));
    }
    if (b.vehicle_type !== undefined) updates.vehicle_type = b.vehicle_type;
    if (b.auto_invoice !== undefined) updates.auto_invoice = !!b.auto_invoice;
    if (b.impulsa_default_bodega !== undefined) updates.impulsa_default_bodega = text(b.impulsa_default_bodega, 20);
    for (const k of ['sync_refs', 'sync_stock', 'sync_prices', 'sync_cost']) {
      if (b[k] !== undefined) updates[k] = !!b[k];
    }

    if (updates.operator_user_id) {
      const { User } = models();
      const u = await User.findOne({ where: { id: updates.operator_user_id, tenant_id: tenant.id }, attributes: ['id'] });
      if (!u) return res.status(400).json({ error: 'El usuario operador no pertenece a esta empresa' });
    }

    let cfg = await ImpulsaTenantConfig.findOne({ where: { tenant_id: tenant.id } });
    if (cfg) await cfg.update(updates);
    else cfg = await ImpulsaTenantConfig.create({ tenant_id: tenant.id, ...updates });

    if (b.activar_modulo !== undefined) {
      const mods = new Set(tenant.modules_enabled || []);
      if (b.activar_modulo) mods.add(MODULE_KEY); else mods.delete(MODULE_KEY);
      await tenant.update({ modules_enabled: [...mods] });
      invalidateModulesCache(tenant.id);
    }
    if (cfg.enabled && cfg.ftp_enabled) require('../../services/impulsa/ftpPoll.service').markActive();
    require('../../services/impulsa/outbox.service').invalidateConfigCache();

    audit({
      tenant_id: tenant.id, user_id: req.user.id, req,
      action: 'superadmin.impulsa_config.update', entity: 'impulsa_tenant_config', entity_id: cfg.id,
      changes: { fields: Object.keys(updates).filter((k) => k !== 'updated_by') },
    }).catch(() => {});
    res.json({ success: true, message: 'Configuración guardada', data: present(cfg, tenant) });
  } catch (error) {
    console.error('Error guardando configuración de Impulsa:', error);
    res.status(500).json({ error: 'Error al guardar la configuración', details: error.message });
  }
});

/**
 * POST /impulsa-config/:tenantId/webhook-token — genera (o rota) la URL y el
 * token del webhook de Negocios/Actas. El token se muestra UNA sola vez.
 */
router.post('/:tenantId/webhook-token', checkPermission('superadmin.manage_all'), async (req, res) => {
  try {
    const tenant = await loadTenant(req, res);
    if (!tenant) return;
    const { ImpulsaTenantConfig } = models();
    let cfg = await ImpulsaTenantConfig.findOne({ where: { tenant_id: tenant.id } });
    if (!cfg) cfg = await ImpulsaTenantConfig.create({ tenant_id: tenant.id, updated_by: req.user.id });
    const token = crypto.randomBytes(32).toString('base64url');
    await cfg.update({
      webhook_key: cfg.webhook_key || crypto.randomBytes(16).toString('hex'),
      webhook_token_enc: encryptToken(token),
      updated_by: req.user.id,
    });
    res.json({ success: true, webhook_key: cfg.webhook_key, token });
  } catch (error) {
    console.error('Error generando token del webhook de Impulsa:', error);
    res.status(500).json({ error: 'Error al generar el token' });
  }
});

/** POST /impulsa-config/:tenantId/probar-ftp — entra al FTP y cuenta los archivos de OT. */
router.post('/:tenantId/probar-ftp', checkPermission('superadmin.manage_all'), async (req, res) => {
  try {
    const { ImpulsaTenantConfig } = models();
    const cfg = await ImpulsaTenantConfig.findOne({ where: { tenant_id: req.params.tenantId } });
    if (!cfg) return res.status(404).json({ error: 'Guarda primero la configuración' });
    const { testConnection } = require('../../services/impulsa/ftpPoll.service');
    const result = await testConnection(cfg);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(200).json({ success: false, ok: false, error: `No se pudo conectar al FTP: ${error.message}` });
  }
});

/** POST /impulsa-config/:tenantId/probar-api — consulta Catalogos con el establecimiento de la empresa. */
router.post('/:tenantId/probar-api', checkPermission('superadmin.manage_all'), async (req, res) => {
  try {
    const { ImpulsaTenantConfig } = models();
    const cfg = await ImpulsaTenantConfig.findOne({ where: { tenant_id: req.params.tenantId } });
    if (!cfg) return res.status(404).json({ error: 'Guarda primero la configuración' });
    const { getCatalogs } = require('../../services/impulsa/impulsaApiClient');
    const data = await getCatalogs(cfg);
    const count = (k) => (Array.isArray(data?.[k]) ? data[k].length : Array.isArray(data?.Datos?.[k]) ? data.Datos[k].length : null);
    res.json({ success: true, ok: true, summary: { grupos: count('Grupos'), lineas: count('Lineas'), secciones: count('Secciones'), tarifas_iva: count('TarifasIva') } });
  } catch (error) {
    res.status(200).json({ success: false, ok: false, code: error.code, error: error.message });
  }
});

/** POST /impulsa-config/:tenantId/leer-ahora — lee el FTP y procesa ya, sin esperar el job. */
router.post('/:tenantId/leer-ahora', checkPermission('superadmin.manage_all'), async (req, res) => {
  try {
    const tenant = await loadTenant(req, res);
    if (!tenant) return;
    const { ImpulsaTenantConfig } = models();
    const cfg = await ImpulsaTenantConfig.findOne({ where: { tenant_id: tenant.id } });
    if (!cfg) return res.status(404).json({ error: 'Guarda primero la configuración' });
    const { fetchTenantFiles } = require('../../services/impulsa/ftpPoll.service');
    const { processPending } = require('../../services/impulsa/inbound.service');
    const startedAt = new Date();
    const result = await runWithTenantSchema(tenant.schema_name || null, async () => {
      const stats = await fetchTenantFiles(cfg);
      const docs = await processPending(tenant.id);
      const byStatus = docs.reduce((acc, d) => ({ ...acc, [d.status]: (acc[d.status] || 0) + 1 }), {});
      return { ...stats, processed: byStatus };
    });
    await cfg.update({ last_ftp_poll_at: startedAt, last_ftp_ok_at: new Date(), last_error: null, last_error_at: null });
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(200).json({ success: false, error: error.message });
  }
});

/**
 * POST /impulsa-config/:tenantId/enviar-catalogo — carga inicial: encola todos
 * los productos activos (referencia y, si maneja inventario, existencia).
 */
router.post('/:tenantId/enviar-catalogo', checkPermission('superadmin.manage_all'), async (req, res) => {
  try {
    const tenant = await loadTenant(req, res);
    if (!tenant) return;
    const { ImpulsaTenantConfig } = models();
    const cfg = await ImpulsaTenantConfig.findOne({ where: { tenant_id: tenant.id } });
    if (!cfg || (!cfg.sync_refs && !cfg.sync_stock)) return res.status(400).json({ error: 'Activa primero el envío de referencias o de existencias' });
    const { enqueueFullCatalog } = require('../../services/impulsa/outbox.service');
    const result = await runWithTenantSchema(tenant.schema_name || null, () => enqueueFullCatalog(tenant.id, { refs: cfg.sync_refs, stock: cfg.sync_stock }));
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Error encolando catálogo para Impulsa:', error);
    res.status(500).json({ error: 'Error al encolar el catálogo' });
  }
});

/** GET /impulsa-config/:tenantId/outbox — estado de los envíos a Impulsa. */
router.get('/:tenantId/outbox', checkPermission('superadmin.view_all'), async (req, res) => {
  try {
    const tenant = await loadTenant(req, res);
    if (!tenant) return;
    const { outboxSummary } = require('../../services/impulsa/outboxQueries');
    res.json({ success: true, ...(await runWithTenantSchema(tenant.schema_name || null, () => outboxSummary(tenant.id))) });
  } catch (error) {
    console.error('Error leyendo envíos a Impulsa:', error);
    res.status(500).json({ error: 'Error al leer los envíos' });
  }
});

module.exports = router;
