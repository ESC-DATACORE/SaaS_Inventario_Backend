// backend/src/services/impulsa/outbox.service.js
//
// Pitbox → Impulsa: referencias y existencias (fase 2 del plan). Pitbox es el
// maestro del inventario.
//
//  1. Captura: un hook de Product (models/inventory/Product.js) encola
//     'reference' cuando cambia la ficha y 'stock' cuando cambian las
//     existencias, AL CONFIRMARSE la transacción (no se envía lo revertido).
//     Cubre ventas, compras, OT, traslados… porque todos actualizan el producto.
//     Lo que se salta el hook (UPDATE masivos) lo corrige la conciliación diaria.
//  2. Consolidación: un solo pendiente por producto y tipo (índice único
//     parcial); diez movimientos seguidos = un envío.
//  3. Despacho (job 'impulsa-outbox-dispatch'): arma el payload con los datos
//     ACTUALES del producto, una petición por referencia, con reintentos
//     (1, 5, 15, 60, 240 min…) y 'dead' tras MAX_ATTEMPTS.
//
// Existencia = valor absoluto (available_stock), no un delta: si Impulsa
// descuenta por su cuenta, el siguiente envío corrige la diferencia.
// Precio y costo van en el payload solo si sync_prices / sync_cost están
// activos (Impulsa todavía no los recibe: solicitudes A3/A4 a Auteco).

const { Op } = require('sequelize');
const logger = require('../../config/logger');
const { sequelize } = require('../../config/database');
const { getCurrentSchema, runWithTenantSchema } = require('../../config/tenantContext');

// Contrato observado en pruebas; Auteco debe confirmarlo para la credencial de Pitbox (A2).
const PATHS = { reference: 'Referencias/Actualizar', stock: 'ReferenciasPorBodega/Actualizar' };
const BACKOFF_MIN = [1, 5, 15, 60, 240, 720];
const MAX_ATTEMPTS = 8;
const PER_TENANT_PER_RUN = 40;

const REFERENCE_FIELDS = ['sku', 'name', 'barcode', 'product_type', 'is_labor', 'tax_percentage', 'has_tax', 'is_active', 'min_stock', 'max_stock', 'category_id'];
const PRICE_FIELDS = ['sale_price', 'base_price', 'price_includes_tax'];
const COST_FIELDS = ['average_cost'];
const STOCK_FIELDS = ['current_stock', 'available_stock', 'reserved_stock'];

// ── Configuración en caché (el hook corre en cada guardado de producto) ──

const CACHE_TTL_MS = 5 * 60 * 1000;
let cache = { at: 0, byTenant: new Map(), loading: null };

async function loadConfigs() {
  const { ImpulsaTenantConfig } = require('../../models');
  const rows = await ImpulsaTenantConfig.findAll({
    where: { enabled: true, [Op.or]: [{ sync_refs: true }, { sync_stock: true }] },
  });
  cache = { at: Date.now(), byTenant: new Map(rows.map((r) => [r.tenant_id, r])), loading: null };
  return cache.byTenant;
}

async function syncConfigs() {
  if (Date.now() - cache.at < CACHE_TTL_MS) return cache.byTenant;
  if (!cache.loading) cache.loading = loadConfigs().catch((err) => { cache.loading = null; throw err; });
  return cache.loading;
}

function invalidateConfigCache() {
  cache = { at: 0, byTenant: new Map(), loading: null };
}

/** Para shouldRun del job: sin empresas sincronizando, no hay nada que despachar. */
function hasSyncTenantsCached() {
  return Date.now() - cache.at >= CACHE_TTL_MS || cache.byTenant.size > 0;
}

// ── Encolar ──────────────────────────────────────────────────────────────

function tableName(schema) {
  const s = schema || 'public';
  if (!/^[a-z_][a-z0-9_]*$/i.test(s)) throw new Error(`Schema inválido: ${s}`);
  return `"${s}"."impulsa_outbox"`;
}

/**
 * Encola (o reactiva) un envío. Si ya hay uno pendiente o con error para el
 * mismo producto y tipo, lo deja listo para salir ya en vez de duplicarlo.
 */
async function enqueue(tenantId, kind, productId, { transaction, schema = getCurrentSchema() } = {}) {
  await sequelize.query(`
    INSERT INTO ${tableName(schema)} (id, tenant_id, kind, entity_id, dedupe_key, status, attempts, next_attempt_at, created_at, updated_at)
    VALUES (gen_random_uuid(), :tenantId, :kind, :productId, :key, 'pending', 0, NOW(), NOW(), NOW())
    ON CONFLICT (tenant_id, dedupe_key) WHERE status IN ('pending', 'error')
    DO UPDATE SET status = 'pending', attempts = 0, next_attempt_at = NOW(), last_error = NULL, updated_at = NOW()
  `, { replacements: { tenantId, kind, productId, key: `${kind}:${productId}` }, transaction });
}

/** Hook de Product (afterCreate / afterUpdate). Nunca lanza: no puede tumbar un guardado. */
async function onProductSaved(product, options = {}, { created = false } = {}) {
  try {
    const configs = await syncConfigs();
    const cfg = configs.get(product.tenant_id);
    if (!cfg) return;

    const changed = created ? null : new Set(product.changed() || []);
    const touched = (fields) => created || fields.some((f) => changed.has(f));
    const kinds = [];
    if (cfg.sync_refs && (touched(REFERENCE_FIELDS) || (cfg.sync_prices && touched(PRICE_FIELDS)) || (cfg.sync_cost && touched(COST_FIELDS)))) kinds.push('reference');
    if (cfg.sync_stock && product.track_inventory && touched(STOCK_FIELDS)) kinds.push('stock');
    if (!kinds.length) return;

    const schema = getCurrentSchema();
    const run = () => runWithTenantSchema(schema, () => Promise.all(kinds.map((k) => enqueue(product.tenant_id, k, product.id, { schema }))))
      .catch((err) => logger.warn(`[impulsa-outbox] No se pudo encolar ${kinds.join(',')} de ${product.sku}: ${err.message}`));
    if (options.transaction) options.transaction.afterCommit(run);
    else setImmediate(run);
  } catch (err) {
    logger.warn(`[impulsa-outbox] Hook de producto: ${err.message}`);
  }
}

/** Encola todos los productos activos de la empresa (carga inicial / reenvío). */
async function enqueueFullCatalog(tenantId, { refs = true, stock = true } = {}) {
  const { Product } = require('../../models');
  const products = await Product.findAll({ where: { tenant_id: tenantId, is_active: true }, attributes: ['id', 'track_inventory'] });
  let count = 0;
  for (const p of products) {
    /* eslint-disable no-await-in-loop */
    if (refs) { await enqueue(tenantId, 'reference', p.id); count += 1; }
    if (stock && p.track_inventory) { await enqueue(tenantId, 'stock', p.id); count += 1; }
    /* eslint-enable no-await-in-loop */
  }
  return { products: products.length, queued: count };
}

// ── Payloads ─────────────────────────────────────────────────────────────

const catalogCache = new Map(); // establishment → { at, data }
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

async function getCatalogsCached(cfg, client) {
  const key = cfg.establishment_code;
  const hit = catalogCache.get(key);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.data;
  const data = await client.getCatalogs(cfg);
  catalogCache.set(key, { at: Date.now(), data });
  return data;
}

const listOf = (catalogs, name) => {
  const v = catalogs?.[name] ?? catalogs?.Datos?.[name] ?? catalogs?.Resultado?.[name];
  return Array.isArray(v) ? v : [];
};
const numberIn = (o, keys) => {
  for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && Number.isFinite(Number(o[k]))) return Number(o[k]);
  return null;
};
const idOf = (o) => o?.ID ?? o?.Id ?? o?.IDTarifa ?? o?.Codigo ?? null;
const nameOf = (o) => String(o?.Nombre ?? o?.Descripcion ?? '').toUpperCase();

/**
 * IDTarifaIva para un % de IVA, buscado en el catálogo de Impulsa. El 0 se
 * busca como "EXENTO"/"EXCLUIDO". Si no aparece, es un error de configuración
 * (mejor no enviar que enviar con la tarifa equivocada).
 */
function resolveIvaTariffId(catalogs, pct) {
  const tariffs = listOf(catalogs, 'TarifasIva');
  const ivaOnly = tariffs.filter((t) => !/RETE|IMPOCONSUMO|INC\b/.test(nameOf(t)));
  if (!(pct > 0)) {
    const exento = ivaOnly.find((t) => /EXENT|EXCLU/.test(nameOf(t))) || ivaOnly.find((t) => numberIn(t, ['Porcentaje', 'Tarifa', 'Valor']) === 0);
    return exento ? idOf(exento) : null;
  }
  const match = ivaOnly.find((t) => numberIn(t, ['Porcentaje', 'Tarifa', 'Valor']) === Number(pct))
    || ivaOnly.find((t) => new RegExp(`\\b${Number(pct)}\\b`).test(nameOf(t)) && /IVA/.test(nameOf(t)));
  return match ? idOf(match) : null;
}

function resolveExentoId(catalogs) {
  const t = listOf(catalogs, 'TarifasIva').find((x) => /EXENT/.test(nameOf(x)));
  return t ? idOf(t) : null;
}

class PayloadError extends Error {}

function buildReferencePayload(product, cfg, catalogs) {
  const isService = product.product_type === 'service' || !!product.is_labor;
  const pct = product.has_tax === false ? 0 : Number(product.tax_percentage || 0);
  const ivaId = resolveIvaTariffId(catalogs, pct);
  if (ivaId === null) throw new PayloadError(`No se encontró en Impulsa una tarifa de IVA del ${pct}% (Catálogos).`);
  const exentoId = resolveExentoId(catalogs);

  const payload = {
    Codigo: product.sku,
    CodigoAlterno: product.sku,
    // Obligatorio en la pantalla de Impulsa: si llega vacío, la referencia no se puede editar allá.
    PLU: product.barcode || product.sku,
    Nombre: String(product.name || '').slice(0, 100),
    CodigoGrupo: isService ? '002' : '001',
    IDTarifaIva: ivaId,
    ...(exentoId !== null ? { IDTarifaRetencion: exentoId, IDTarifaImpoconsumo: exentoId } : {}),
    UnidadDeEmpaque: 'UND',
    UnidadesPorEmpaque: 1,
    EsServicio: isService,
    Activo: product.is_active !== false,
    ManejaSeriales: false,
    StockMinimo: Number(product.min_stock || 0),
    StockMaximo: Number(product.max_stock || 0),
  };

  if (cfg.sync_prices) {
    const price = Number(product.sale_price) || Number(product.base_price) || 0;
    const map = cfg.price_list_map || {};
    const listId = map.default ?? map['1'] ?? 1;
    payload.Precios = [{ IDListaPrecios: Number(listId), ValorUnitario: price }];
  }
  if (cfg.sync_cost) payload.Costo = Number(product.average_cost || 0);
  return payload;
}

function buildStockPayload(product, cfg) {
  if (!cfg.impulsa_default_bodega) throw new PayloadError('Falta la bodega de Impulsa para las existencias (configuración del superadmin).');
  return {
    CodigoReferencia: product.sku,
    CodigoBodega: cfg.impulsa_default_bodega,
    ExistenciaReferencia: Math.max(0, Number(product.available_stock ?? product.current_stock ?? 0)),
  };
}

// ── Despacho ─────────────────────────────────────────────────────────────

function backoffDate(attempts) {
  const min = BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)];
  return new Date(Date.now() + min * 60 * 1000);
}

/** Despacha lo vencido de una empresa. Corre dentro de su schema. */
async function dispatchTenant(cfg, { client = require('./impulsaApiClient'), limit = PER_TENANT_PER_RUN } = {}) {
  const { ImpulsaOutbox, Product } = require('../../models');
  const rows = await ImpulsaOutbox.findAll({
    where: { tenant_id: cfg.tenant_id, status: { [Op.in]: ['pending', 'error'] }, next_attempt_at: { [Op.lte]: new Date() } },
    // La referencia antes que su existencia: Impulsa no acepta existencias de un código que no conoce.
    order: [[sequelize.literal("CASE WHEN kind = 'reference' THEN 0 ELSE 1 END"), 'ASC'], ['next_attempt_at', 'ASC']],
    limit,
  });
  const stats = { sent: 0, failed: 0, dead: 0, skipped: 0 };
  if (!rows.length) return stats;

  let catalogs = null;
  for (const row of rows) {
    /* eslint-disable no-await-in-loop -- una petición a la vez (límite de uso de Impulsa) */
    const product = await Product.findOne({ where: { id: row.entity_id, tenant_id: cfg.tenant_id } });
    if (!product) {
      await row.update({ status: 'dead', last_error: 'El producto ya no existe' });
      stats.dead += 1;
      continue;
    }
    if (row.kind === 'stock' && !product.track_inventory) {
      await row.update({ status: 'sent', sent_at: new Date(), last_error: null, response: { omitido: 'no maneja inventario' } });
      stats.skipped += 1;
      continue;
    }
    try {
      let payload;
      if (row.kind === 'reference') {
        if (!catalogs) catalogs = await getCatalogsCached(cfg, client);
        payload = buildReferencePayload(product, cfg, catalogs);
      } else if (row.kind === 'stock') {
        payload = buildStockPayload(product, cfg);
      } else {
        throw new PayloadError(`Tipo de envío no soportado: ${row.kind}`);
      }
      const response = await client.request(cfg, 'POST', PATHS[row.kind], payload);
      await row.update({ status: 'sent', payload, response, sent_at: new Date(), last_error: null, attempts: row.attempts + 1 });
      stats.sent += 1;
    } catch (err) {
      // Sin credencial de plataforma o sin establecimiento: no se gastan intentos.
      if (err.code === 'not_configured' || err.code === 'no_establishment') {
        await row.update({ last_error: err.message });
        stats.skipped += rows.length;
        break;
      }
      const attempts = row.attempts + 1;
      const dead = attempts >= MAX_ATTEMPTS || err instanceof PayloadError;
      await row.update({
        status: dead ? 'dead' : 'error',
        attempts,
        next_attempt_at: backoffDate(attempts),
        last_error: String(err.message).slice(0, 2000),
        response: err.body && typeof err.body === 'object' ? err.body : null,
      });
      if (dead) stats.dead += 1; else stats.failed += 1;
      // Credencial rechazada o límite de uso: no insistir con el resto en esta corrida.
      if (err.code === 'unauthorized' || err.code === 'rate_limited') break;
    }
    /* eslint-enable no-await-in-loop */
  }
  return stats;
}

/** Job: todas las empresas que sincronizan. */
async function dispatchAll() {
  const { apiSettings } = require('./impulsaApiClient');
  if (!apiSettings().configured) return [];
  const { Tenant } = require('../../models');
  const configs = await loadConfigs();
  const out = [];
  for (const cfg of configs.values()) {
    /* eslint-disable no-await-in-loop */
    const tenant = await Tenant.findByPk(cfg.tenant_id, { attributes: ['id', 'schema_name', 'is_active'] });
    if (!tenant?.is_active) continue;
    try {
      const stats = await runWithTenantSchema(tenant.schema_name || null, () => dispatchTenant(cfg));
      out.push({ tenant_id: cfg.tenant_id, ...stats });
    } catch (err) {
      logger.warn(`[impulsa-outbox] Empresa ${cfg.tenant_id}: ${err.message}`);
      out.push({ tenant_id: cfg.tenant_id, error: err.message });
    }
    /* eslint-enable no-await-in-loop */
  }
  return out;
}

/**
 * Conciliación diaria: reencola las existencias de todos los productos con
 * inventario (cubre lo que no pasa por el hook, como la carga masiva por SQL).
 * Los que no cambiaron igual se envían: es el valor absoluto, idempotente.
 */
async function reconcileStockAll() {
  const { apiSettings } = require('./impulsaApiClient');
  if (!apiSettings().configured) return [];
  const { Tenant } = require('../../models');
  const configs = await loadConfigs();
  const out = [];
  for (const cfg of configs.values()) {
    if (!cfg.sync_stock) continue;
    /* eslint-disable no-await-in-loop */
    const tenant = await Tenant.findByPk(cfg.tenant_id, { attributes: ['id', 'schema_name', 'is_active'] });
    if (!tenant?.is_active) continue;
    const r = await runWithTenantSchema(tenant.schema_name || null, () => enqueueFullCatalog(cfg.tenant_id, { refs: false, stock: true }));
    out.push({ tenant_id: cfg.tenant_id, ...r });
    /* eslint-enable no-await-in-loop */
  }
  return out;
}

module.exports = {
  onProductSaved,
  enqueue,
  enqueueFullCatalog,
  dispatchTenant,
  dispatchAll,
  reconcileStockAll,
  buildReferencePayload,
  buildStockPayload,
  resolveIvaTariffId,
  invalidateConfigCache,
  hasSyncTenantsCached,
  PayloadError,
  PATHS,
  MAX_ATTEMPTS,
};
