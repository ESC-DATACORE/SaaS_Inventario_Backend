// Montos del gasto con Notas de Ajuste y anulación (utils/expenseAmounts.js).
const {
  expenseNetPayable, expenseBalance, expensePaymentStatus,
  expenseEffectiveTotal, expenseCreditBalance, isVoidedExpense,
} = require('../utils/expenseAmounts');

describe('expenseAmounts', () => {
  test('sin notas ni retenciones: igual que antes', () => {
    const e = { total_amount: 100000, total_retentions: 0, paid_amount: 40000 };
    expect(expenseNetPayable(e)).toBe(100000);
    expect(expenseBalance(e)).toBe(60000);
    expect(expenseEffectiveTotal(e)).toBe(100000);
    expect(expensePaymentStatus(e)).toBe('partial');
  });

  test('nota crédito baja el total y lo que se debe', () => {
    const e = { total_amount: 200000, total_retentions: 0, paid_amount: 0, adjusted_amount: 50000 };
    expect(expenseEffectiveTotal(e)).toBe(150000);
    expect(expenseNetPayable(e)).toBe(150000);
    expect(expenseBalance(e)).toBe(150000);
  });

  test('nota crédito por el total sobre un gasto pagado: queda saldo a favor', () => {
    const e = { total_amount: 1500000, total_retentions: 0, paid_amount: 1500000, adjusted_amount: 1500000 };
    expect(expenseEffectiveTotal(e)).toBe(0);
    expect(expenseBalance(e)).toBe(0);
    expect(expenseCreditBalance(e)).toBe(1500000);
    expect(expensePaymentStatus(e)).toBe('paid');
  });

  test('nota débito sube lo que se debe', () => {
    const e = { total_amount: 100000, total_retentions: 4000, paid_amount: 96000, adjusted_amount: -10000 };
    expect(expenseNetPayable(e)).toBe(106000);
    expect(expenseBalance(e)).toBe(10000);
    expect(expensePaymentStatus(e)).toBe('partial');
  });

  test('anulado: no cuenta en nada', () => {
    const e = { status: 'voided', total_amount: 100000, paid_amount: 0, adjusted_amount: 0 };
    expect(isVoidedExpense(e)).toBe(true);
    expect(expenseEffectiveTotal(e)).toBe(0);
    expect(expenseBalance(e)).toBe(0);
    expect(expenseCreditBalance(e)).toBe(0);
  });
});
