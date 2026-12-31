const { lineAmounts, parseDiscountPct } = require('../services/workshop/workOrderLines');

describe('descuento por línea en la OT', () => {
  test('sin descuento da lo mismo que antes (IVA encima, incluido y exento)', () => {
    expect(lineAmounts({ qty: 2, price: 50000, taxPct: 19 })).toEqual({ subtotal: 100000, tax_amount: 19000, total: 119000, discount_percentage: 0, discount_amount: 0 });
    expect(lineAmounts({ qty: 1, price: 119000, taxPct: 19, includesTax: true })).toMatchObject({ subtotal: 100000, tax_amount: 19000, total: 119000 });
    expect(lineAmounts({ qty: 3, price: 1000, taxPct: 19, hasTax: false })).toMatchObject({ subtotal: 3000, tax_amount: 0, total: 3000 });
  });

  test('IVA encima: el descuento baja la base y el IVA se calcula sobre lo neto', () => {
    expect(lineAmounts({ qty: 2, price: 50000, taxPct: 19, discountPct: 10 }))
      .toEqual({ subtotal: 90000, tax_amount: 17100, total: 107100, discount_percentage: 10, discount_amount: 10000 });
  });

  test('precio con IVA incluido: descuento sobre el precio y el IVA se extrae de lo que queda (como en Ventas)', () => {
    const r = lineAmounts({ qty: 1, price: 119000, taxPct: 19, includesTax: true, discountPct: 10 });
    expect(r.discount_amount).toBe(11900);
    expect(r.subtotal + r.tax_amount).toBe(107100);
    expect(r.subtotal).toBe(90000);
  });

  test('100 % deja la línea en cero', () => {
    expect(lineAmounts({ qty: 1, price: 30000, taxPct: 19, discountPct: 100 })).toMatchObject({ subtotal: 0, tax_amount: 0, total: 0, discount_amount: 30000 });
  });

  test('valida el porcentaje', () => {
    expect(parseDiscountPct(undefined)).toBe(0);
    expect(parseDiscountPct('')).toBe(0);
    expect(parseDiscountPct('12.5')).toBe(12.5);
    expect(() => parseDiscountPct(120)).toThrow('entre 0 y 100');
    expect(() => parseDiscountPct(-1)).toThrow('entre 0 y 100');
    expect(() => parseDiscountPct('abc')).toThrow();
  });
});
