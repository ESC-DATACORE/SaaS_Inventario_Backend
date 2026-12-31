// backend/src/utils/expenseAmounts.js
//
// Lo que realmente se le debe al proveedor por un gasto: el total menos las
// retenciones que el tenant le practicó (esas se le deben a la DIAN). Mismo
// criterio que utils/purchaseAmounts.js. El asiento del gasto ya acredita
// expense_payable (o caja/bancos) solo por el neto; antes el registro de
// abonos permitía pagar el total bruto y dejaba 2335 con saldo negativo.

'use strict';

const { round2 } = require('./purchaseAmounts');

// Notas de Ajuste aceptadas de su Documento Soporte: crédito (> 0) baja lo
// que se debe, débito (< 0) lo sube. Columna expenses.adjusted_amount.
const adjustedOf = (expense) => Number(expense?.adjusted_amount || 0);

/** Total del gasto después de las Notas de Ajuste (lo que cuesta de verdad). */
function expenseEffectiveTotal(expense) {
  if (isVoidedExpense(expense)) return 0;
  return round2(Number(expense?.total_amount || 0) - adjustedOf(expense));
}

/** Neto a pagar al proveedor (total - retenciones - notas de ajuste). */
function expenseNetPayable(expense) {
  const total = Number(expense?.total_amount || 0);
  const retentions = Number(expense?.total_retentions || 0);
  return round2(Math.max(total - retentions - adjustedOf(expense), 0));
}

/** Lo pagado de más (p. ej. una nota crédito sobre un gasto ya pagado): saldo a favor. */
function expenseCreditBalance(expense) {
  if (isVoidedExpense(expense)) return 0;
  return round2(Math.max(Number(expense?.paid_amount || 0) - expenseNetPayable(expense), 0));
}

/** Gasto anulado: se conserva, pero no cuenta en ningún total. */
function isVoidedExpense(expense) {
  return expense?.status === 'voided';
}

/** Saldo pendiente con el proveedor (neto - pagado), nunca negativo. */
function expenseBalance(expense) {
  if (isVoidedExpense(expense)) return 0;
  return round2(Math.max(expenseNetPayable(expense) - Number(expense?.paid_amount || 0), 0));
}

/** 'pending' | 'partial' | 'paid' según lo pagado contra el neto. */
function expensePaymentStatus(expense, paidAmount) {
  const paid = Number(paidAmount ?? expense?.paid_amount ?? 0);
  const net = expenseNetPayable(expense);
  if (paid >= net - 0.01) return 'paid';
  if (paid > 0) return 'partial';
  return 'pending';
}

// Filtro Sequelize de los gastos que cuentan (excluye anulados).
const ACTIVE_EXPENSE_WHERE = { status: 'active' };

module.exports = {
  expenseNetPayable, expenseBalance, expensePaymentStatus,
  expenseEffectiveTotal, expenseCreditBalance, isVoidedExpense, ACTIVE_EXPENSE_WHERE,
};
