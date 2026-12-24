// Saldo de cartera neto de devoluciones (utils/saleAmounts.js) y código DIAN
// del medio de pago con las etiquetas en español que guardan las pantallas.
const { saleBalance, salePaymentStatus, saleCollectibleTotal } = require('../utils/saleAmounts');
const { dianPaymentMeans } = require('../services/sales/paymentTerms.service');

describe('saleAmounts', () => {
  test('sin devoluciones el saldo es total - pagado', () => {
    expect(saleBalance({ total_amount: '100000', paid_amount: '40000' })).toBe(60000);
  });

  test('la devolución aprobada baja el saldo', () => {
    const sale = { total_amount: 100000, paid_amount: 40000, returned_amount: 30000 };
    expect(saleCollectibleTotal(sale)).toBe(70000);
    expect(saleBalance(sale)).toBe(30000);
    expect(salePaymentStatus(sale)).toBe('partial');
  });

  test('si la devolución cubre todo lo pendiente la venta queda saldada', () => {
    const sale = { total_amount: 100000, paid_amount: 40000, returned_amount: 60000 };
    expect(saleBalance(sale)).toBe(0);
    expect(salePaymentStatus(sale)).toBe('paid');
  });

  test('venta a crédito devuelta parcialmente sin pagos sigue pendiente', () => {
    const sale = { total_amount: 100000, paid_amount: 0, returned_amount: 25000 };
    expect(saleBalance(sale)).toBe(75000);
    expect(salePaymentStatus(sale)).toBe('pending');
  });

  test('el saldo nunca es negativo', () => {
    expect(saleBalance({ total_amount: 100, paid_amount: 100, returned_amount: 50 })).toBe(0);
  });
});

describe('dianPaymentMeans: medio de pago', () => {
  const code = (payment_method) => dianPaymentMeans({ payment_form: 'contado', payment_method }).paymentMethod;

  test.each([
    ['Efectivo', '10'],
    ['Cheque', '20'],
    ['Transferencia', '47'],
    ['Transferencia Bancaria', '47'],
    ['transfer', '47'],
    ['Tarjeta de Crédito', '48'],
    ['Tarjeta de Débito', '49'],
    ['mixto', 'ZZZ'],
  ])('%s → %s', (method, expected) => {
    expect(code(method)).toBe(expected);
  });
});

describe('resolvePaymentTerms: vencimiento en día colombiano', () => {
  const { resolvePaymentTerms, toDateOnly } = require('../services/sales/paymentTerms.service');

  test('sale_date guardado como medianoche es ese día (no el anterior)', () => {
    // timestamp sin zona '2026-12-23 00:00:00' llega como medianoche UTC
    const base = new Date('2026-12-23T00:00:00.000Z');
    expect(toDateOnly(base)).toBe('2026-12-23');
    expect(resolvePaymentTerms({ total: 100, settled: 0, baseDate: base, creditDays: 0 }).due_date).toBe('2026-12-23');
    expect(resolvePaymentTerms({ total: 100, settled: 0, baseDate: base, creditDays: 30 }).due_date).toBe('2027-01-22');
  });

  test('un instante de la noche colombiana sigue siendo el día colombiano', () => {
    // 23/12 8:30 p. m. en Colombia = 24/12 01:30 UTC
    expect(toDateOnly(new Date('2026-12-24T01:30:00Z'))).toBe('2026-12-23');
    expect(toDateOnly('2026-12-23')).toBe('2026-12-23');
  });
});
