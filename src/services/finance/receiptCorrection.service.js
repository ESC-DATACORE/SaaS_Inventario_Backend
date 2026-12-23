// backend/src/services/finance/receiptCorrection.service.js
//
// Editar o anular un recibo de caja ya emitido (solo administrador). El recibo
// conserva su número: se corrige el pago al que respalda (payment_history de
// la venta o de la OT), el saldo del documento y la contabilidad.
//
// Contabilidad:
//  - Abono a OT (work_order_payment) y abono a venta (payment) tienen asiento
//    propio por payment_id: se reversa (borrador → anulado; contabilizado →
//    asiento de reversión) y se genera de nuevo con los datos corregidos.
//  - Cobro al confirmar la venta (in_sale_entry): va dentro del asiento de la
//    venta, que no se rehace; se agrega un ajuste (generateReceiptCorrectionEntry).
//
// No se puede corregir: un recibo anulado, el abono de una OT ya facturada
// (pasó a la venta), una venta cancelada ni un pago en un periodo cerrado.
// Una caja ya cerrada sí se puede: su cuadre guardado no cambia y la
// corrección queda en el asiento y en el historial del recibo.
const { sequelize } = require('../../config/database');
const { Op } = require('sequelize');
const logger = require('../../config/logger');
const { saleBalance, salePaymentStatus, round2 } = require('../../utils/saleAmounts');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const LEGACY_CONFIRM_NOTE = 'Pago registrado al confirmar la venta';

const isInSaleEntry = (p) => Boolean(p.in_sale_entry) || p.notes === LEGACY_CONFIRM_NOTE;

/**
 * @param {object} args
 * @param {'edit'|'void'} args.action
 * @param {object} [args.changes] { amount, method, bank_account_id, cash_box_id }
 * @param {string} args.reason obligatorio
 * @returns {{ receipt, accounting: { ok: boolean, message?: string } }}
 */
async function correctReceipt({ tenantId, receiptId, userId, action, changes = {}, reason }) {
  const { Receipt, Sale, WorkOrder, CashSession } = require('../../models');
  if (!['edit', 'void'].includes(action)) throw httpError(400, 'Acción no válida');
  if (!String(reason || '').trim()) throw httpError(400, 'El motivo es obligatorio');
  reason = String(reason).trim().slice(0, 300);

  const transaction = await sequelize.transaction();
  let ctx;
  try {
    const receipt = await Receipt.findOne({ where: { id: receiptId, tenant_id: tenantId }, lock: transaction.LOCK.UPDATE, transaction });
    if (!receipt) throw httpError(404, 'Recibo no encontrado');
    if (receipt.status !== 'active') throw httpError(400, 'El recibo ya está anulado');

    const { assertPeriodOpen } = require('../accounting/journalEntry.service');
    await assertPeriodOpen(tenantId, receipt.payment_date, transaction);

    const isOrder = receipt.source_type === 'work_order';
    const Model = isOrder ? WorkOrder : Sale;
    const doc = await Model.findOne({ where: { id: receipt.source_id, tenant_id: tenantId }, lock: transaction.LOCK.UPDATE, transaction });
    if (!doc) throw httpError(404, isOrder ? 'La orden del recibo no existe' : 'La venta del recibo no existe');

    const history = Array.isArray(doc.payment_history) ? doc.payment_history : [];
    const index = history.findIndex((p) => p.payment_id === receipt.payment_id);
    if (index < 0) throw httpError(400, 'No se encontró el pago del recibo en el documento');
    const oldPayment = history[index];

    if (isOrder) {
      if (doc.status === 'cancelado') throw httpError(400, 'La orden está cancelada');
      if (doc.sale_id) throw httpError(400, `La orden ${doc.order_number} ya se facturó y el abono pasó a la factura: corrige el cobro desde la venta.`);
      if (Number(oldPayment.moved_to_advance_amount || 0) > 0) throw httpError(400, 'Este abono ya se trasladó a un anticipo del cliente: no se puede corregir desde el recibo.');
    } else {
      if (doc.status === 'cancelled') throw httpError(400, 'La venta está anulada');
      if (oldPayment.source && oldPayment.source !== 'payment') throw httpError(400, 'Este pago no se registró en caja (anticipo, retención, abono de la orden o pago en línea): no se corrige desde el recibo.');
    }

    // Asiento propio del pago: si hay más de uno vigente (p. ej. reapertura por
    // factura anulada), no se adivina cuál corregir.
    const { JournalEntry } = require('../../models');
    const inSaleEntry = !isOrder && isInSaleEntry(oldPayment);
    const ownSourceType = isOrder ? 'work_order_payment' : 'payment';
    if (!inSaleEntry) {
      const live = await JournalEntry.count({
        where: { tenant_id: tenantId, source_type: ownSourceType, source_id: receipt.payment_id, status: { [Op.ne]: 'voided' }, reversed_by_entry_id: null },
        transaction,
      });
      if (live > 1) throw httpError(400, 'Este pago tiene varios asientos vigentes: corrígelo desde Contabilidad.');
    }

    // Pago nuevo
    let newPayment = null;
    if (action === 'edit') {
      const amount = round2(changes.amount ?? oldPayment.amount);
      if (!(amount > 0)) throw httpError(400, 'El valor debe ser mayor a 0');
      const method = String(changes.method || oldPayment.method || '').trim();
      if (!method) throw httpError(400, 'El medio de pago es obligatorio');

      // Tope: lo que el documento admite sin este pago.
      const oldAmount = round2(oldPayment.amount);
      let max;
      if (isOrder) {
        const total = Number(doc.total_amount || 0);
        max = total > 0 ? round2(total - (Number(doc.paid_amount || 0) - oldAmount)) : Infinity;
      } else {
        max = round2(oldAmount + saleBalance(doc));
      }
      if (amount > max + 0.005) throw httpError(400, `El valor supera el saldo del documento: máximo ${max.toLocaleString('es-CO')}`);

      const { resolveSelectedBankAccountId } = require('../accounting/bankAccountSelection');
      const { resolveCashBoxId, saleConcept } = require('./cashBox.service');
      const bankAccountId = await resolveSelectedBankAccountId(tenantId, changes.bank_account_id || null, method, transaction);
      const branchId = receipt.branch_id || oldPayment.branch_id || null;
      const cashBoxId = await resolveCashBoxId({
        tenantId, branchId, method,
        concept: isOrder ? 'taller' : await saleConcept(doc, transaction),
        requestedId: changes.cash_box_id || null,
        transaction,
      });
      newPayment = { ...oldPayment, amount, method, bank_account_id: bankAccountId, cash_box_id: cashBoxId };
      const same = amount === oldAmount && method === oldPayment.method
        && (bankAccountId || null) === (oldPayment.bank_account_id || null)
        && (cashBoxId || null) === (oldPayment.cash_box_id || null);
      if (same) throw httpError(400, 'No hay cambios para guardar');
    }

    // Documento
    const newHistory = newPayment
      ? history.map((p, i) => (i === index ? newPayment : p))
      : history.filter((_, i) => i !== index);
    const paid = round2(Number(doc.paid_amount || 0) - Number(oldPayment.amount || 0) + Number(newPayment?.amount || 0));
    if (isOrder) {
      const total = Number(doc.total_amount || 0);
      const payment_status = total > 0 && paid >= total - 0.005 ? 'paid' : (paid > 0 ? 'partial' : 'pending');
      await doc.update({ payment_history: newHistory, paid_amount: paid, payment_status }, { transaction });
    } else {
      await doc.update({ payment_history: newHistory, paid_amount: paid, payment_status: salePaymentStatus(doc, paid) }, { transaction });
      if (doc.invoiced_in_sale_id) {
        await require('../sales/remisionInvoicing.service').syncConsolidatedInvoice(doc.invoiced_in_sale_id, transaction);
      }
    }

    // Recibo
    const snapshot = (p) => p && ({ amount: round2(p.amount), method: p.method || null, bank_account_id: p.bank_account_id || null, cash_box_id: p.cash_box_id || null });
    let closedSession = false;
    if (receipt.cash_session_id) {
      const session = await CashSession.findByPk(receipt.cash_session_id, { attributes: ['status'], transaction });
      closedSession = session?.status === 'closed';
    }
    const correction = {
      at: new Date().toISOString(),
      user_id: userId,
      action,
      reason,
      before: snapshot(oldPayment),
      after: snapshot(newPayment),
      closed_session: closedSession,
    };
    await receipt.update({
      ...(newPayment
        ? { amount: newPayment.amount, method: newPayment.method, cash_box_id: newPayment.cash_box_id || null }
        : { status: 'voided', voided_at: new Date(), voided_reason: reason }),
      correction_history: [...(receipt.correction_history || []), correction],
    }, { transaction });

    await transaction.commit();
    ctx = { receipt, doc, isOrder, inSaleEntry, ownSourceType, oldPayment, newPayment, correction };
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    throw error;
  }

  const accounting = await correctAccounting(ctx, tenantId, userId, reason);
  return { receipt: ctx.receipt, correction: ctx.correction, accounting };
}

// Contabilidad, después del commit (los generadores abren su propia transacción).
async function correctAccounting({ receipt, doc, isOrder, inSaleEntry, ownSourceType, oldPayment, newPayment }, tenantId, userId, reason) {
  const auto = require('../accounting/autoEntries.service');
  const label = `${newPayment ? 'Corrección' : 'Anulación'} del recibo ${receipt.receipt_number}: ${reason}`;
  try {
    if (inSaleEntry) {
      const { JournalEntry } = require('../../models');
      const saleEntry = await JournalEntry.findOne({
        where: { tenant_id: tenantId, source_type: 'sale', source_id: doc.id, status: { [Op.ne]: 'voided' } },
        attributes: ['id'],
      });
      // Sin asiento de la venta (mapeo sin configurar) no hay nada que ajustar.
      if (saleEntry) {
        await auto.generateReceiptCorrectionEntry(
          { oldPayment, newPayment, sale: doc, receiptNumber: receipt.receipt_number, reason },
          tenantId, userId, { rethrow: true },
        );
      }
      return { ok: true };
    }

    const { JournalEntry } = require('../../models');
    const { reverseEntry } = require('../accounting/journalEntry.service');
    const live = await JournalEntry.findAll({
      where: { tenant_id: tenantId, source_type: ownSourceType, source_id: receipt.payment_id, status: { [Op.ne]: 'voided' }, reversed_by_entry_id: null },
    });
    for (const entry of live) {
      const t = await sequelize.transaction();
      try {
        await reverseEntry(entry.id, tenantId, userId, label.slice(0, 250), t);
        await t.commit();
      } catch (err) {
        await t.rollback();
        throw err;
      }
    }
    if (newPayment) {
      const payment = { ...newPayment, payment_id: receipt.payment_id, branch_id: newPayment.branch_id || receipt.branch_id };
      if (isOrder) await auto.generateWorkOrderPaymentEntry(payment, doc, tenantId, userId, { rethrow: true });
      else await auto.generatePaymentEntry(payment, doc, tenantId, userId, { rethrow: true });
    }
    return { ok: true };
  } catch (err) {
    logger.warn(`[accounting] Corrección del recibo ${receipt.receipt_number}: ${err.message}`);
    return { ok: false, message: `El recibo se corrigió, pero el asiento no: ${err.message}. Revísalo en Contabilidad.` };
  }
}

module.exports = { correctReceipt };
