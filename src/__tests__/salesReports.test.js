// Informe de ventas y comisión de vendedores (services/sales/salesReports.service.js):
// base sin IVA, notas crédito/devoluciones que restan y facturas consolidadas
// que no se cuentan dos veces.
jest.mock('../config/database', () => ({ sequelize: { query: jest.fn(), define: jest.fn(() => ({})) } }));
jest.mock('../config/tenantContext', () => ({ getCurrentSchema: () => 'public' }));

const {
  docNetBase, isCounted, splitByLineType, buildDocRow, sumRows, buildSellerCommissions, dateReplacements, normalizePeriod,
} = require('../services/sales/salesReports.service');

const sale = (data) => ({
  source: 'sale', status: 'completed', doc_type: 'factura', subtotal: 0, discount_amount: 0,
  global_discount_amount: 0, tax_amount: 0, total_amount: 0, paid_amount: 0, returned_amount: 0,
  inc_amount: 0, base_product: 0, base_service: 0, base_free: 0, cost: 0,
  seller_id: 'u1', seller_name: 'Ana', doc_date: '2026-12-10T15:00:00.000Z', ...data,
});

describe('docNetBase', () => {
  test('factura sin descuento global: el subtotal (sin IVA)', () => {
    expect(docNetBase(sale({ subtotal: 1000, tax_amount: 190, total_amount: 1190 }))).toBe(1000);
  });

  test('descuento global (después de impuestos): resta solo su parte sin IVA', () => {
    // total antes del descuento 1190; descuento 119 (10 %) -> sin IVA 100.
    expect(docNetBase(sale({ subtotal: 1000, tax_amount: 190, global_discount_amount: 119, total_amount: 1071 }))).toBe(900);
  });

  test('devolución: total menos IVA', () => {
    expect(docNetBase({ source: 'return', total_amount: 238, tax_amount: 38 })).toBe(200);
  });
});

describe('isCounted', () => {
  test('factura consolidada no cuenta (su ingreso está en las remisiones)', () => {
    expect(isCounted({ doc_type: 'factura', status: 'completed', is_consolidated_invoice: true })).toBe(false);
    expect(isCounted({ doc_type: 'remision', status: 'completed', invoiced_in_sale_id: 'c1' })).toBe(true);
  });

  test('con remisiones ocultas cuenta la consolidada y no la remisión agrupada', () => {
    const opts = { countConsolidated: true };
    expect(isCounted({ doc_type: 'factura', status: 'completed', is_consolidated_invoice: true }, opts)).toBe(true);
    expect(isCounted({ doc_type: 'remision', status: 'completed', invoiced_in_sale_id: 'c1' }, opts)).toBe(false);
  });

  test('nota crédito que anula una consolidada no resta; la de una devolución sí', () => {
    expect(isCounted({ doc_type: 'nota_credito', status: 'completed', ref_is_consolidated: true, from_return: false })).toBe(false);
    expect(isCounted({ doc_type: 'nota_credito', status: 'completed', ref_is_consolidated: true, from_return: true })).toBe(true);
  });

  test('anuladas y notas rechazadas por la DIAN no cuentan', () => {
    expect(isCounted({ doc_type: 'factura', status: 'cancelled' })).toBe(false);
    expect(isCounted({ doc_type: 'nota_credito', status: 'completed', dian_status: 'rejected' })).toBe(false);
  });
});

describe('splitByLineType', () => {
  test('reparte en proporción y la suma da la base', () => {
    const out = splitByLineType(900, { product: 600, service: 400, free_line: 0 });
    expect(out).toEqual({ product: 540, service: 360, free_line: 0 });
  });

  test('sin líneas: todo a otros', () => {
    expect(splitByLineType(100, {})).toEqual({ product: 0, service: 0, free_line: 100 });
  });

  test('redondeo: el último tipo absorbe la diferencia', () => {
    const out = splitByLineType(100, { product: 1, service: 1, free_line: 1 });
    expect(out.product + out.service + out.free_line).toBeCloseTo(100, 2);
  });
});

describe('buildDocRow', () => {
  test('nota crédito con signo negativo y sin saldo', () => {
    const row = buildDocRow(sale({ doc_type: 'nota_credito', subtotal: 200, tax_amount: 38, total_amount: 238, base_product: 200 }));
    expect(row).toMatchObject({ sign: -1, net: -200, iva: -38, total: -238, balance: 0, counted: true });
    expect(row.by_type.product).toBe(-200);
  });

  test('factura: columnas que cuadran con el total y utilidad sobre la base', () => {
    const row = buildDocRow(sale({
      subtotal: 900, discount_amount: 100, tax_amount: 171, total_amount: 1071, paid_amount: 500,
      base_product: 500, base_service: 400, cost: 300,
    }));
    expect(row.subtotal - row.discount + row.iva + row.other_taxes).toBeCloseTo(row.total, 2);
    expect(row).toMatchObject({ net: 900, cost: 300, profit: 600, balance: 571 });
    expect(row.by_type).toEqual({ product: 500, service: 400, free_line: 0 });
  });

  test('día colombiano del documento (instante después de las 7 p. m.)', () => {
    expect(buildDocRow(sale({ doc_date: '2026-12-19T01:30:00.000Z' })).day).toBe('2026-12-18');
    expect(buildDocRow(sale({ doc_date: '2026-12-19T00:00:00.000Z' })).day).toBe('2026-12-19');
  });
});

describe('buildSellerCommissions', () => {
  const rows = [
    // Ana: factura 1000 (600 repuestos + 400 mano de obra) + remisión 500 servicios
    sale({ id: 'f1', subtotal: 1000, tax_amount: 190, total_amount: 1190, base_product: 600, base_service: 400 }),
    sale({ id: 'r1', doc_type: 'remision', subtotal: 500, total_amount: 500, base_service: 500, invoiced_in_sale_id: 'c1' }),
    // Consolidada que agrupa r1: no se cuenta dos veces
    sale({ id: 'c1', subtotal: 500, total_amount: 500, base_service: 500, is_consolidated_invoice: true }),
    // Nota crédito de Ana: -200 repuestos
    sale({ id: 'n1', doc_type: 'nota_credito', subtotal: 200, tax_amount: 38, total_amount: 238, base_product: 200 }),
    // Devolución sin nota de Ana: -100 repuestos
    { source: 'return', id: 'd1', doc_type: 'devolucion', status: 'completed', total_amount: 119, tax_amount: 19, base_product: 100, seller_id: 'u1', seller_name: 'Ana', doc_date: '2026-12-11T15:00:00.000Z', cost: 50 },
    // Beto: factura 300 sin líneas (va a "otros")
    sale({ id: 'f2', seller_id: 'u2', seller_name: 'Beto', subtotal: 300, total_amount: 300 }),
    // Anulada: no cuenta
    sale({ id: 'f3', status: 'cancelled', subtotal: 9999, total_amount: 9999 }),
  ].map((r) => buildDocRow(r));

  test('total con IVA: facturado con IVA menos notas crédito y devoluciones', () => {
    const { sellers, summary } = buildSellerCommissions(rows, { pct: 2 });
    // Ana: 1190 + 500 − 238 − 119 (la consolidada no cuenta)
    expect(sellers.find((s) => s.seller_id === 'u1').total_with_tax).toBe(1333);
    expect(sellers.find((s) => s.seller_id === 'u2').total_with_tax).toBe(300);
    expect(summary.total_with_tax).toBe(1633);
    // IVA = total − base: Ana 1333 − 1200; la comisión sigue sobre la base
    expect(sellers.find((s) => s.seller_id === 'u1')).toMatchObject({ tax: 133, commission: 24 });
    expect(summary.tax).toBe(133);
    const nc = sellers.find((s) => s.seller_id === 'u1').details.find((d) => d.id === 'n1');
    expect(nc.total).toBe(-238);
    expect(nc.tax).toBe(-38);
  });

  test('base = facturado sin IVA − notas crédito − devoluciones, por vendedor', () => {
    const { sellers, summary } = buildSellerCommissions(rows, { pct: 2 });
    const ana = sellers.find((s) => s.seller_id === 'u1');
    expect(ana).toMatchObject({ invoiced: 1500, credits: 300, base: 1200, documents: 4, commission: 24 });
    expect(ana.by_type).toEqual({ product: 300, service: 900, free_line: 0 });
    const beto = sellers.find((s) => s.seller_id === 'u2');
    expect(beto).toMatchObject({ base: 300, commission: 6, by_type: { product: 0, service: 0, free_line: 300 } });
    expect(summary).toMatchObject({ base: 1500, commission: 30, documents: 5 });
    expect(sellers[0].seller_id).toBe('u1'); // ordenados por base
  });

  test('totales del informe excluyen consolidada y anulada', () => {
    const t = sumRows(rows);
    expect(t.documents).toBe(5);
    expect(t.net).toBe(1500);
  });
});

describe('fechas', () => {
  test('rango: días de calendario a medianoche UTC e instantes en hora Colombia', () => {
    expect(dateReplacements('2026-12-01', '2026-12-31')).toEqual({
      calStart: '2026-12-01T00:00:00.000Z',
      calEnd: '2026-12-31T00:00:00.000Z',
      instStart: '2026-12-01T05:00:00.000Z',
      instEnd: '2027-01-01T04:59:59.999Z',
    });
  });

  test('período invertido se ordena; inválido usa el mes en curso', () => {
    expect(normalizePeriod({ from_date: '2026-12-31', to_date: '2026-12-01' })).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    const p = normalizePeriod({ from_date: 'x' });
    expect(p.from).toMatch(/^\d{4}-\d{2}-01$/);
  });
});
