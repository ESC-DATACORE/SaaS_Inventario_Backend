// Cajas por sede: elección de la caja por concepto y control por fecha de la caja.
const { pickBox, defaultBox, isCashMethod, resolveCashBoxId, expectedByBox } = require('../services/finance/cashBox.service');
const { isStaleSession, staleSessionMessage, todayCo } = require('../services/finance/cashSession.service');

const SUR = 'sede-sur';
const boxes = [
  { id: 'general', branch_id: SUR, name: 'Caja general', concepts: ['taller', 'ventas'], is_default: true },
  { id: 'motos', branch_id: SUR, name: 'Caja motos', concepts: ['vehiculos'], is_default: false },
  { id: 'menor', branch_id: null, name: 'Caja menor', concepts: ['gastos'], is_default: false },
];

describe('cajas: elección por concepto', () => {
  test('cada concepto va a la caja que lo recibe', () => {
    expect(pickBox(boxes, SUR, 'vehiculos').id).toBe('motos');
    expect(pickBox(boxes, SUR, 'taller').id).toBe('general');
    expect(pickBox(boxes, SUR, 'gastos').id).toBe('menor');
  });

  test('un concepto que ninguna caja recibe va a la caja por defecto', () => {
    expect(pickBox(boxes, SUR, 'anticipos').id).toBe('general');
    expect(pickBox(boxes, SUR, null).id).toBe('general');
  });

  test('sin caja marcada por defecto, la primera', () => {
    expect(defaultBox(boxes.map((b) => ({ ...b, is_default: false })), SUR).id).toBe('general');
  });

  test('solo el efectivo tiene caja; la caja elegida manda si es de la sede', async () => {
    expect(isCashMethod('Efectivo')).toBe(true);
    expect(isCashMethod('cash')).toBe(true);
    expect(isCashMethod('transfer')).toBe(false);
    expect(await resolveCashBoxId({ method: 'transfer', concept: 'taller', boxes })).toBeNull();
    expect(await resolveCashBoxId({ branchId: SUR, method: 'cash', concept: 'taller', requestedId: 'motos', boxes })).toBe('motos');
    expect(await resolveCashBoxId({ branchId: SUR, method: 'cash', concept: 'taller', requestedId: 'otra-empresa', boxes })).toBe('general');
    expect(await resolveCashBoxId({ branchId: SUR, method: 'cash', concept: 'x', boxes: [] })).toBeNull();
  });
});

describe('cajas: control por fecha', () => {
  test('una caja abierta de un día anterior está vencida', () => {
    expect(isStaleSession({ status: 'open', session_date: '2020-01-01' })).toBe(true);
    expect(isStaleSession({ status: 'open', session_date: todayCo() })).toBe(false);
    expect(isStaleSession({ status: 'closed', session_date: '2020-01-01' })).toBe(false);
    expect(staleSessionMessage({ session_date: '2026-12-21' })).toContain('21/12/2026');
  });
});

describe('cajas: esperado por caja', () => {
  test('la base no entra al esperado de ninguna caja (regla nueva)', async () => {
    jest.resetModules();
    jest.doMock('../models', () => ({ CashBox: { findAll: async () => boxes } }));
    const svc = require('../services/finance/cashBox.service');
    const norm = (m) => (['cash', 'efectivo'].includes(String(m).toLowerCase()) ? 'efectivo' : 'otro');
    const r = await svc.expectedByBox(
      { tenant_id: 't', branch_id: SUR, opening_amount: 100000, opening_by_box: { general: 100000 } },
      [{ method: 'cash', direction: 'in', amount: 50000 }],
      norm,
    );
    expect(r.amounts).toEqual({ general: 50000, motos: 0, menor: 0 });
    expect(svc.countedOpening({ opening_amount: 100000 })).toBe(0);
    expect(svc.countedOpening({ opening_amount: 100000, opening_in_count: true })).toBe(100000);
    jest.dontMock('../models');
  });

  test('cajas antiguas: base a la caja por defecto, movimientos en efectivo a su caja, sin caja a la por defecto', async () => {
    jest.resetModules();
    jest.doMock('../models', () => ({ CashBox: { findAll: async () => boxes } }));
    const svc = require('../services/finance/cashBox.service');
    const norm = (m) => (['cash', 'efectivo'].includes(String(m).toLowerCase()) ? 'efectivo' : 'otro');
    const r = await svc.expectedByBox(
      { tenant_id: 't', branch_id: SUR, opening_amount: 100000, opening_in_count: true },
      [
        { method: 'cash', direction: 'in', amount: 9000000, cash_box_id: 'motos' },
        { method: 'cash', direction: 'in', amount: 50000 },
        { method: 'cash', direction: 'out', amount: 20000, cash_box_id: 'menor' },
        { method: 'transfer', direction: 'in', amount: 70000, cash_box_id: 'motos' },
      ],
      norm,
    );
    expect(r.amounts).toEqual({ general: 150000, motos: 9000000, menor: -20000 });
    jest.dontMock('../models');
  });
});

describe('cajas: venta de vehículos por categoría', () => {
  const cats = {
    motos: { id: 'motos', parent_id: null, is_vehicle: true },
    scooters: { id: 'scooters', parent_id: 'motos', is_vehicle: false },
    repuestos: { id: 'repuestos', parent_id: null, is_vehicle: false },
  };
  const load = (productCategory) => {
    jest.resetModules();
    jest.doMock('../models', () => ({
      SaleItem: { findAll: async () => [{ id: 'i1', product_id: 'p1', vehicle_details: null, product: { product_type: 'simple' } }] },
      Product: { findAll: async () => [{ id: 'p1', product_type: 'simple', category_id: productCategory }] },
      Category: { findAll: async ({ where }) => [].concat(where.id).map((id) => cats[id]).filter(Boolean) },
      WorkOrder: { count: async () => 0 },
    }));
    return require('../services/finance/cashBox.service');
  };
  afterEach(() => jest.dontMock('../models'));

  test('producto normal de una categoría marcada como vehículos → vehiculos', async () => {
    expect(await load('motos').saleConcept({ id: 's1' })).toBe('vehiculos');
  });
  test('subcategoría de una categoría de vehículos → vehiculos', async () => {
    expect(await load('scooters').saleConcept({ id: 's1' })).toBe('vehiculos');
  });
  test('categoría normal → ventas', async () => {
    expect(await load('repuestos').saleConcept({ id: 's1' })).toBe('ventas');
  });
});
