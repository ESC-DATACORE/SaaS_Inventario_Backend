// Envíos Pitbox → Impulsa (services/impulsa/outbox.service.js): payload de la
// referencia y de la existencia, tarifa de IVA desde Catálogos, qué cambio
// encola qué, y despacho con reintentos.
const mockRows = [];
const mockProducts = new Map();
const mockQueries = [];
let mockConfigs = [];

jest.mock('../config/database', () => ({
  sequelize: {
    query: jest.fn(async (sql, opts) => { mockQueries.push({ sql, ...opts }); }),
    literal: (x) => x,
  },
}));
jest.mock('../config/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../models', () => ({
  ImpulsaTenantConfig: { findAll: jest.fn(async () => mockConfigs) },
  ImpulsaOutbox: { findAll: jest.fn(async () => mockRows) },
  Product: { findOne: jest.fn(async ({ where }) => mockProducts.get(where.id) || null) },
}));

const svc = require('../services/impulsa/outbox.service');

const CATALOGS = {
  Exitoso: true,
  TarifasIva: [
    { ID: 1, Nombre: 'IVA 19', Porcentaje: 19 },
    { ID: 2, Nombre: 'RETEFUENTE 4', Porcentaje: 4 },
    { ID: 3, Nombre: 'EXENTO', Porcentaje: 0 },
    { ID: 4, Nombre: 'IMPOCONSUMO 8', Porcentaje: 8 },
    { ID: 5, Nombre: 'IVA 5', Porcentaje: 5 },
  ],
};
const cfg = { tenant_id: 't1', establishment_code: 'DM03', impulsa_default_bodega: '01', sync_refs: true, sync_stock: true, sync_prices: false, sync_cost: false, price_list_map: {} };
const product = (over = {}) => ({
  id: 'p1', tenant_id: 't1', sku: 'ACE001', name: 'ACEITE 20W50', barcode: null, product_type: 'simple', is_labor: false,
  has_tax: true, tax_percentage: 19, is_active: true, min_stock: 2, max_stock: 20, track_inventory: true,
  current_stock: 7, available_stock: 7, sale_price: 50000, average_cost: 30000, ...over,
});
const row = (over = {}) => {
  const r = { id: `r${Math.random()}`, kind: 'reference', entity_id: 'p1', attempts: 0, status: 'pending', ...over };
  r.update = jest.fn(async (patch) => Object.assign(r, patch));
  return r;
};

beforeEach(() => {
  mockRows.length = 0; mockProducts.clear(); mockQueries.length = 0; mockConfigs = [];
  svc.invalidateConfigCache();
});

test('tarifa de IVA por porcentaje; 0 = exento; sin coincidencia = null', () => {
  expect(svc.resolveIvaTariffId(CATALOGS, 19)).toBe(1);
  expect(svc.resolveIvaTariffId(CATALOGS, 5)).toBe(5);
  expect(svc.resolveIvaTariffId(CATALOGS, 0)).toBe(3);
  expect(svc.resolveIvaTariffId(CATALOGS, 8)).toBeNull(); // el 8 es impoconsumo, no IVA
  expect(svc.resolveIvaTariffId({ Datos: { TarifasIva: CATALOGS.TarifasIva } }, 19)).toBe(1);
});

test('payload de la referencia: PLU nunca vacío, retención/impoconsumo exentos, sin precio ni costo si están apagados', () => {
  const p = svc.buildReferencePayload(product(), cfg, CATALOGS);
  expect(p).toMatchObject({
    Codigo: 'ACE001', CodigoAlterno: 'ACE001', PLU: 'ACE001', Nombre: 'ACEITE 20W50', CodigoGrupo: '001',
    IDTarifaIva: 1, IDTarifaRetencion: 3, IDTarifaImpoconsumo: 3, EsServicio: false, Activo: true, StockMinimo: 2, StockMaximo: 20,
  });
  expect(p.Precios).toBeUndefined();
  expect(p.Costo).toBeUndefined();
  const svcLine = svc.buildReferencePayload(product({ product_type: 'service', is_labor: true, has_tax: false, name: 'X'.repeat(150) }), cfg, CATALOGS);
  expect(svcLine).toMatchObject({ EsServicio: true, CodigoGrupo: '002', IDTarifaIva: 3 });
  expect(svcLine.Nombre).toHaveLength(100);
});

test('precio y costo solo con sync_prices / sync_cost', () => {
  const p = svc.buildReferencePayload(product(), { ...cfg, sync_prices: true, sync_cost: true, price_list_map: { default: 2 } }, CATALOGS);
  expect(p.Precios).toEqual([{ IDListaPrecios: 2, ValorUnitario: 50000 }]);
  expect(p.Costo).toBe(30000);
});

test('IVA que no existe en Impulsa = error de configuración', () => {
  expect(() => svc.buildReferencePayload(product({ tax_percentage: 16 }), cfg, CATALOGS)).toThrow(svc.PayloadError);
});

test('existencia: valor absoluto, nunca negativo, en la bodega configurada', () => {
  expect(svc.buildStockPayload(product({ available_stock: 4 }), cfg)).toEqual({ CodigoReferencia: 'ACE001', CodigoBodega: '01', ExistenciaReferencia: 4 });
  expect(svc.buildStockPayload(product({ available_stock: -3 }), cfg).ExistenciaReferencia).toBe(0);
  expect(() => svc.buildStockPayload(product(), { ...cfg, impulsa_default_bodega: null })).toThrow(/bodega/);
});

describe('hook de producto', () => {
  const saved = (changed, over = {}) => ({ ...product(over), changed: () => changed });
  const afterCommit = () => { const fns = []; return { fns, t: { afterCommit: (fn) => fns.push(fn) } }; };

  test('cambio de existencias → stock; cambio de nombre → reference; al confirmar la transacción', async () => {
    mockConfigs = [cfg];
    const tx = afterCommit();
    await svc.onProductSaved(saved(['current_stock', 'available_stock']), { transaction: tx.t });
    await svc.onProductSaved(saved(['name']), { transaction: tx.t });
    expect(mockQueries).toHaveLength(0); // nada antes del commit
    await Promise.all(tx.fns.map((f) => f()));
    expect(mockQueries.map((q) => q.replacements.key)).toEqual(['stock:p1', 'reference:p1']);
    expect(mockQueries[0].sql).toMatch(/ON CONFLICT \(tenant_id, dedupe_key\) WHERE status IN \('pending', 'error'\)/);
  });

  test('cambios que no le importan a Impulsa no encolan; tampoco empresas sin sincronización', async () => {
    mockConfigs = [cfg];
    const tx = afterCommit();
    await svc.onProductSaved(saved(['location_id', 'description']), { transaction: tx.t });
    await svc.onProductSaved({ ...saved(['name']), tenant_id: 'otra' }, { transaction: tx.t });
    expect(tx.fns).toHaveLength(0);
  });

  test('servicio sin inventario: no se envían existencias', async () => {
    mockConfigs = [cfg];
    const tx = afterCommit();
    await svc.onProductSaved(saved(['current_stock'], { track_inventory: false }), { transaction: tx.t });
    expect(tx.fns).toHaveLength(0);
  });

  test('el hook nunca lanza', async () => {
    const { ImpulsaTenantConfig } = require('../models');
    ImpulsaTenantConfig.findAll.mockRejectedValueOnce(new Error('BD caída'));
    await expect(svc.onProductSaved(saved(['name']), {})).resolves.toBeUndefined();
  });
});

describe('despacho', () => {
  const client = (impl) => ({ getCatalogs: jest.fn(async () => CATALOGS), request: jest.fn(impl) });

  test('envía la referencia y la existencia; guarda payload y respuesta', async () => {
    mockProducts.set('p1', product());
    const a = row({ kind: 'reference' }); const b = row({ kind: 'stock' });
    mockRows.push(a, b);
    const c = client(async () => ({ Exitoso: true, RegistrosAfectados: 1 }));
    const stats = await svc.dispatchTenant(cfg, { client: c });
    expect(stats).toMatchObject({ sent: 2 });
    expect(c.request.mock.calls.map((x) => x[2])).toEqual([svc.PATHS.reference, svc.PATHS.stock]);
    expect(a.status).toBe('sent');
    expect(b.payload).toEqual({ CodigoReferencia: 'ACE001', CodigoBodega: '01', ExistenciaReferencia: 7 });
  });

  test('error de Impulsa: reintento con espera creciente; al tope queda dead', async () => {
    mockProducts.set('p1', product());
    const a = row({ kind: 'stock', attempts: 0 });
    const z = row({ kind: 'stock', entity_id: 'p1', attempts: svc.MAX_ATTEMPTS - 1 });
    mockRows.push(a, z);
    const err = Object.assign(new Error('Referencia no existe'), { code: 'rejected' });
    const stats = await svc.dispatchTenant(cfg, { client: client(async () => { throw err; }) });
    expect(stats).toMatchObject({ failed: 1, dead: 1 });
    expect(a.status).toBe('error');
    expect(a.next_attempt_at.getTime()).toBeGreaterThan(Date.now());
    expect(z.status).toBe('dead');
  });

  test('sin credencial: no gasta intentos y corta', async () => {
    mockProducts.set('p1', product());
    const a = row({ kind: 'stock' }); const b = row({ kind: 'stock' });
    mockRows.push(a, b);
    const c = client(async () => { throw Object.assign(new Error('no configurada'), { code: 'not_configured' }); });
    await svc.dispatchTenant(cfg, { client: c });
    expect(a.attempts).toBe(0);
    expect(a.status).toBe('pending');
    expect(c.request).toHaveBeenCalledTimes(1);
  });

  test('IVA sin tarifa en Impulsa: dead de una (no sirve reintentar)', async () => {
    mockProducts.set('p1', product({ tax_percentage: 16 }));
    const a = row({ kind: 'reference' });
    mockRows.push(a);
    await svc.dispatchTenant(cfg, { client: client(async () => ({ Exitoso: true })) });
    expect(a.status).toBe('dead');
    expect(a.last_error).toMatch(/16%/);
  });

  test('producto borrado: dead', async () => {
    const a = row({ kind: 'reference', entity_id: 'nada' });
    mockRows.push(a);
    await svc.dispatchTenant(cfg, { client: client(async () => ({})) });
    expect(a.status).toBe('dead');
  });
});
