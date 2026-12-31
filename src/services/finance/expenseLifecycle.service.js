// backend/src/services/finance/expenseLifecycle.service.js
//
// Anulación de gastos y efecto de las Notas de Ajuste del Documento Soporte.
//
// Anular: el gasto se conserva (número, Documento Soporte, notas) con
// status 'voided' y deja de contar en totales, cuentas por pagar, caja e
// informes. Se reversan sus asientos: el del gasto, los de sus pagos y los de
// sus notas de ajuste. Sirve para el gasto registrado dos veces o por error.
//
// Notas de Ajuste: antes eran solo documento fiscal y el gasto seguía sumando
// por el valor original. Al quedar aceptada, expenses.adjusted_amount se
// recalcula (crédito resta, débito suma) y se genera su asiento.

'use strict';

const logger = require('../../config/logger');
const { expensePaymentStatus } = require('../../utils/expenseAmounts');

const httpError = (message, status = 400) => Object.assign(new Error(message), { status, statusCode: status });
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** Notas de ajuste aceptadas de los Documentos Soporte del gasto. */
async function acceptedAdjustments(tenantId, expenseId, transaction) {
  const { SupportDocument, SupportDocumentAdjustment } = require('../../models');
  const docs = await SupportDocument.findAll({ where: { tenant_id: tenantId, expense_id: expenseId }, attributes: ['id'], transaction });
  if (!docs.length) return [];
  return SupportDocumentAdjustment.findAll({
    where: { tenant_id: tenantId, support_document_id: docs.map((d) => d.id), dian_status: 'accepted' },
    transaction,
  });
}

const netOf = (adjustments) => round2(adjustments.reduce(
  (s, a) => s + (a.adjustment_type === 'credit' ? 1 : -1) * Number(a.total_amount || 0), 0,
));

/**
 * Lo que impide anular. Devuelve el mensaje o null.
 * - Flete de una compra: está dentro del costo del inventario.
 * - Documento Soporte en trámite, o aceptado sin Nota de Ajuste crédito por el total.
 * - Pagos en una caja ya cerrada: ese cierre no se reescribe.
 */
async function voidBlocker(expense, transaction) {
  const { SupportDocument, CashSession } = require('../../models');
  if (expense.status === 'voided') return 'El gasto ya está anulado.';
  if (expense.purchase_id) {
    return 'Este gasto es el flete de una compra ya recibida y está incluido en el costo de sus productos: no se puede anular.';
  }
  const docs = await SupportDocument.findAll({
    where: { tenant_id: expense.tenant_id, expense_id: expense.id },
    attributes: ['support_document_number', 'dian_status'],
    transaction,
  });
  if (docs.some((d) => ['pending', 'sending'].includes(d.dian_status))) {
    return 'El gasto tiene un Documento Soporte en trámite ante la DIAN: consulta su estado antes de anularlo.';
  }
  const accepted = docs.find((d) => d.dian_status === 'accepted');
  if (accepted) {
    const credit = netOf(await acceptedAdjustments(expense.tenant_id, expense.id, transaction));
    if (credit < Number(expense.total_amount || 0) - 0.01) {
      return `El gasto tiene el Documento Soporte ${accepted.support_document_number || ''} aceptado por la DIAN. `
        + 'Para anularlo, primero emite una Nota de Ajuste crédito por el valor total y espera a que la DIAN la acepte.';
    }
  }
  const sessionIds = [...new Set((expense.payment_history || []).map((p) => p?.cash_session_id).filter(Boolean))];
  if (sessionIds.length) {
    const closed = await CashSession.count({ where: { id: sessionIds, status: 'closed' }, transaction });
    if (closed) {
      return 'Un pago de este gasto está en una caja que ya se cerró: ese cierre no se puede cambiar. '
        + 'Si el dinero se devolvió, regístralo como ingreso en la caja abierta.';
    }
  }
  return null;
}

/**
 * Anula el gasto y reversa sus asientos (gasto, pagos y notas de ajuste).
 * @returns {Promise<{ expense: object, accountingErrors: string[] }>}
 */
async function voidExpense({ tenantId, expenseId, userId, reason, req = null }) {
  const { sequelize } = require('../../config/database');
  const { Expense } = require('../../models');
  if (!reason || !String(reason).trim()) throw httpError('Escribe el motivo de la anulación.');

  const transaction = await sequelize.transaction();
  let expense;
  let adjustments = [];
  try {
    expense = await Expense.findOne({ where: { id: expenseId, tenant_id: tenantId }, lock: transaction.LOCK.UPDATE, transaction });
    if (!expense) throw httpError('Gasto no encontrado', 404);
    const blocker = await voidBlocker(expense, transaction);
    if (blocker) throw httpError(blocker);
    adjustments = await acceptedAdjustments(tenantId, expense.id, transaction);
    await expense.update({
      status: 'voided',
      voided_at: new Date(),
      voided_by: userId,
      void_reason: String(reason).trim().slice(0, 1000),
    }, { transaction });
    await transaction.commit();
  } catch (e) {
    if (!transaction.finished) await transaction.rollback();
    throw e;
  }

  // Asientos: borrador → se anula; contabilizado → asiento de reversión.
  const { reverseSourceEntries } = require('../accounting/autoEntries.service');
  const why = `Gasto ${expense.expense_number || ''} anulado: ${expense.void_reason}`.trim();
  const accountingErrors = [];
  const reverse = async (type, id) => {
    try {
      await reverseSourceEntries(type, id, tenantId, userId, why, { rethrow: true });
    } catch (err) {
      accountingErrors.push(err.message);
      logger.warn(`[accounting] No se reversó ${type} ${id} del gasto ${expense.expense_number}: ${err.message}`);
    }
  };
  await reverse('expense', expense.id);
  await reverse('expense_payment', expense.id);
  for (const a of adjustments) await reverse('expense_adjustment', a.id);

  require('../../utils/audit')({
    user_id: userId, tenant_id: tenantId, action: 'EXPENSE_VOID', entity: 'expense', entity_id: expense.id,
    changes: { expense_number: expense.expense_number, reason: expense.void_reason, total_amount: expense.total_amount, paid_amount: expense.paid_amount },
    req,
  });
  return { expense, accountingErrors };
}

/**
 * Recalcula adjusted_amount del gasto con sus notas aceptadas y, si la nota
 * dada es nueva, genera su asiento. Se llama al aceptar la DIAN una nota.
 */
async function applyExpenseAdjustment(adjustmentId, userId = null) {
  const { SupportDocument, SupportDocumentAdjustment, Expense, JournalEntry } = require('../../models');
  const adjustment = await SupportDocumentAdjustment.findByPk(adjustmentId);
  if (!adjustment || adjustment.dian_status !== 'accepted') return null;
  const doc = await SupportDocument.findOne({ where: { id: adjustment.support_document_id, tenant_id: adjustment.tenant_id } });
  if (!doc?.expense_id) return null; // nota de una compra: la maneja la devolución
  const expense = await Expense.findOne({ where: { id: doc.expense_id, tenant_id: adjustment.tenant_id } });
  if (!expense) return null;

  const adjusted = netOf(await acceptedAdjustments(adjustment.tenant_id, expense.id));
  await expense.update({
    adjusted_amount: adjusted,
    payment_status: expensePaymentStatus({ ...expense.get(), adjusted_amount: adjusted }),
  });

  if (expense.status === 'voided') return expense;
  const exists = await JournalEntry.count({
    where: { tenant_id: adjustment.tenant_id, source_type: 'expense_adjustment', source_id: adjustment.id },
  });
  if (!exists) {
    const { generateExpenseAdjustmentEntry } = require('../accounting/autoEntries.service');
    await generateExpenseAdjustmentEntry(expense, adjustment, adjustment.tenant_id, userId || adjustment.created_by || expense.created_by);
  }
  return expense;
}

module.exports = { voidExpense, voidBlocker, applyExpenseAdjustment, acceptedAdjustments };
