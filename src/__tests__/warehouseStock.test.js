// Existencias por bodega calculadas desde el kardex (warehouseStock.service).
const mockQuery = jest.fn();
jest.mock('../config/database', () => ({ sequelize: { query: (...a) => mockQuery(...a) } }));
jest.mock('../config/tenantContext', () => ({ getCurrentSchema: () => 'tenant_x' }));

const { stockByWarehouse, stockForCount } = require('../services/inventory/warehouseStock.service');

const SUR = 'w-sur';
const NORTE = 'w-norte';
const WAREHOUSES = [
  { id: SUR, name: 'Bodega Sur', branch_id: 'b-sur', branch_name: 'Sede Sur', is_active: true },
  { id: NORTE, name: 'Bodega Norte', branch_id: 'b-norte', branch_name: 'Sede Norte', is_active: true },
];

function mockDb(warehouses, moves) {
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql) => (sql.includes('"warehouses" w') ? warehouses : moves));
}

describe('stockByWarehouse', () => {
  test('reparte el stock por bodega y la suma da el total de la empresa', async () => {
    mockDb(WAREHOUSES, [
      { product_id: 'p1', warehouse_id: SUR, qty: '1' },
      { product_id: 'p1', warehouse_id: NORTE, qty: '2' },
    ]);
    const r = (await stockByWarehouse('t', [{ id: 'p1', current_stock: '3', warehouse_id: null }], { branchId: 'b-norte' })).get('p1');
    expect(r.warehouses.map((w) => [w.warehouse_id, w.qty, w.here])).toEqual([[SUR, 1, false], [NORTE, 2, true]]);
    expect(r.here_qty).toBe(2);
    expect(r.other_qty).toBe(1);
  });

  test('el saldo sin documento y los movimientos sin bodega van a la bodega del producto', async () => {
    mockDb(WAREHOUSES, [
      { product_id: 'p1', warehouse_id: SUR, qty: '2' },
      { product_id: 'p1', warehouse_id: null, qty: '1' },
    ]);
    // current 10 = 2 (Sur) + 1 (sin bodega → Norte) + 7 sin documento (→ Norte)
    const r = (await stockByWarehouse('t', [{ id: 'p1', current_stock: '10', warehouse_id: NORTE }])).get('p1');
    expect(r.warehouses.find((w) => w.warehouse_id === SUR).qty).toBe(2);
    expect(r.warehouses.find((w) => w.warehouse_id === NORTE).qty).toBe(8);
    expect(r.here_qty).toBeNull();
  });

  test('sin bodega propia, el saldo sin documento va a la bodega por defecto (la primera)', async () => {
    mockDb(WAREHOUSES, []);
    const r = (await stockByWarehouse('t', [{ id: 'p1', current_stock: '4', warehouse_id: null }])).get('p1');
    expect(r.warehouses.find((w) => w.warehouse_id === SUR).qty).toBe(4);
  });

  test('una sola bodega activa con onlyMultiWarehouse devuelve null sin consultar movimientos', async () => {
    mockDb([WAREHOUSES[0], { ...WAREHOUSES[1], is_active: false }], []);
    const r = await stockByWarehouse('t', [{ id: 'p1', current_stock: '4' }], { onlyMultiWarehouse: true });
    expect(r).toBeNull();
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  test('servicios y productos sin control de inventario no se reparten', async () => {
    mockDb(WAREHOUSES, []);
    const r = await stockByWarehouse('t', [
      { id: 's1', product_type: 'service', current_stock: '0' },
      { id: 'p2', track_inventory: false, current_stock: '0' },
    ]);
    expect(r.size).toBe(0);
  });
});

describe('warehouseShortages / assertWarehouseStock', () => {
  const { warehouseShortages, assertWarehouseStock } = require('../services/inventory/warehouseStock.service');
  const product = { id: 'p1', name: 'Filtro', sku: 'F1', current_stock: '3', warehouse_id: null, track_inventory: true, allow_negative_stock: false };

  test('falta en la bodega pedida aunque el total alcance, y dice dónde hay', async () => {
    mockDb(WAREHOUSES, [
      { product_id: 'p1', warehouse_id: SUR, qty: '3' },
    ]);
    const s = await warehouseShortages('t', [{ product, warehouse_id: NORTE, quantity: 1 }]);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ warehouse_id: NORTE, available_here: 0, requested: 1 });
    expect(s[0].elsewhere).toEqual([expect.objectContaining({ warehouse_id: SUR, qty: 3 })]);
  });

  test('suma varias líneas del mismo producto y bodega', async () => {
    mockDb(WAREHOUSES, [{ product_id: 'p1', warehouse_id: NORTE, qty: '2' }, { product_id: 'p1', warehouse_id: SUR, qty: '1' }]);
    const ok = await warehouseShortages('t', [{ product, warehouse_id: NORTE, quantity: 1 }, { product, warehouse_id: NORTE, quantity: 1 }]);
    expect(ok).toHaveLength(0);
    const short = await warehouseShortages('t', [{ product, warehouse_id: NORTE, quantity: 2 }, { product, warehouse_id: NORTE, quantity: 1 }]);
    expect(short[0].requested).toBe(3);
  });

  test('stock negativo permitido o una sola bodega: no valida', async () => {
    mockDb(WAREHOUSES, [{ product_id: 'p1', warehouse_id: SUR, qty: '3' }]);
    expect(await warehouseShortages('t', [{ product: { ...product, allow_negative_stock: true }, warehouse_id: NORTE, quantity: 1 }])).toHaveLength(0);
    mockDb([WAREHOUSES[0]], []);
    expect(await warehouseShortages('t', [{ product, warehouse_id: SUR, quantity: 9 }])).toHaveLength(0);
  });

  test('assertWarehouseStock lanza 400 con mensaje "Stock insuficiente…"', async () => {
    mockDb(WAREHOUSES, [{ product_id: 'p1', warehouse_id: SUR, qty: '3' }]);
    await expect(assertWarehouseStock('t', [{ product, warehouse_id: NORTE, quantity: 1 }]))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^Stock insuficiente.*Bodega Norte.*Bodega Sur: 3/) });
  });
});

describe('stockForCount (inventario físico por bodega)', () => {
  const P = { id: 'p1', current_stock: '10', warehouse_id: NORTE };

  test('conteo por bodega con varias bodegas: stock de esa bodega, no el total', async () => {
    mockDb(WAREHOUSES, [{ product_id: 'p1', warehouse_id: SUR, qty: '3' }]);
    expect((await stockForCount('t', SUR, [P])).get('p1')).toBe(3);
    expect((await stockForCount('t', NORTE, [P])).get('p1')).toBe(7);
  });

  test('sin bodega en el conteo o con una sola bodega activa: el total de la empresa', async () => {
    mockDb(WAREHOUSES, [{ product_id: 'p1', warehouse_id: SUR, qty: '3' }]);
    expect((await stockForCount('t', null, [P])).get('p1')).toBe(10);
    mockDb([WAREHOUSES[0], { ...WAREHOUSES[1], is_active: false }], []);
    expect((await stockForCount('t', SUR, [P])).get('p1')).toBe(10);
  });
});
