// Corrección de compras y ventas ya confirmadas (cálculos puros).
jest.mock('../config/database', () => ({ sequelize: { literal: jest.fn((x) => x) } }));
jest.mock('../models', () => ({}));

const { correctedAverage } = require('../services/inventory/confirmedPurchaseEdit.service');
const { recomputeKardex } = require('../services/inventory/kardexRecalc.service');
const { paymentFieldsAfterEdit } = require('../services/sales/confirmedSaleEdit.service');

describe('correctedAverage (compra recibida corregida)', () => {
  test('queda como si la compra hubiera entrado con los valores nuevos', () => {
    // Antes: 10 a $100 + compra de 10 a $200 → 20 a $150.
    // Corrección: la compra era de 10 a $160 → 20 a $130.
    expect(correctedAverage(20, 150, 10, 2000, 10, 1600)).toBeCloseTo(130, 6);
  });

  test('cambia la cantidad: el stock final usa la nueva', () => {
    // 20 a $150 (10 de la compra a $200). La compra era de 6 a $200.
    // Queda 16: (3000 - 2000 + 1200) / 16 = 137.5
    expect(correctedAverage(20, 150, 10, 2000, 6, 1200)).toBeCloseTo(137.5, 6);
  });

  test('sin stock previo útil, el promedio es el costo de lo nuevo', () => {
    // Todo se vendió (stock 0): no hay valor que corregir.
    expect(correctedAverage(0, 150, 10, 2000, 10, 1600)).toBeCloseTo(160, 6);
  });

  test('si la compra se elimina toda y no entra nada, conserva el promedio', () => {
    expect(correctedAverage(10, 150, 10, 2000, 0, 0)).toBe(150);
  });

  test('el recálculo de kárdex trata el reverso como salida a su propio costo', () => {
    const { finalAvg, finalQty } = recomputeKardex([
      { id: 'a', movement_reason: 'purchase_receipt', direction: 'in', quantity: 10, unit_cost: 100 },
      { id: 'b', movement_reason: 'purchase_receipt', direction: 'in', quantity: 10, unit_cost: 200 },
      { id: 'c', movement_reason: 'purchase_receipt', direction: 'in', quantity: 10, unit_cost: 160 },
      { id: 'd', movement_reason: 'purchase_edit_reversal', direction: 'out', quantity: 10, unit_cost: 200 },
    ]);
    expect(finalQty).toBe(20);
    expect(finalAvg).toBeCloseTo(130, 4);
  });
});

describe('paymentFieldsAfterEdit (venta confirmada corregida)', () => {
  test('pagada de contado y sube el total: queda parcial y a crédito', () => {
    const sale = { paid_amount: 100000, returned_amount: 0, sale_date: '2026-12-01', payment_terms: 30 };
    const f = paymentFieldsAfterEdit(sale, 150000);
    expect(f.payment_status).toBe('partial');
    expect(f.payment_form).toBe('credito');
    expect(f.credit_days).toBe(30);
  });

  test('crédito sin abonos y baja el total: sigue pendiente', () => {
    const sale = { paid_amount: 0, returned_amount: 0, sale_date: '2026-12-01', credit_days: 15 };
    const f = paymentFieldsAfterEdit(sale, 80000);
    expect(f.payment_status).toBe('pending');
    expect(f.payment_form).toBe('credito');
    expect(f.credit_days).toBe(15);
  });

  test('lo pagado cubre el total nuevo: contado y pagada', () => {
    const sale = { paid_amount: 100000, returned_amount: 0, sale_date: '2026-12-01' };
    const f = paymentFieldsAfterEdit(sale, 100000);
    expect(f.payment_status).toBe('paid');
    expect(f.payment_form).toBe('contado');
  });
});
