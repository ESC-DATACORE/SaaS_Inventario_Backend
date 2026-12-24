// backend/src/services/onlinePayments/onlinePayment.service.js
//
// Pagos en línea con Wompi sobre las ventas (traído de SaaS Acueductos, Fase
// 3, y adaptado a Pitbox). Cada empresa configura SU cuenta Wompi y la cuenta
// bancaria donde Wompi le deposita. El cliente paga el saldo de una factura o
// remisión desde /pagar/:share_token (enlace del correo de la factura, de
// WhatsApp o del documento público) y el pago entra solo a la venta.
//
// Reglas:
//   - Referencia única por intento (<número del documento>-<secuencia>);
//     monto en centavos.
//   - Un solo camino para aplicar resultados (webhook, conciliación, regreso
//     del cliente): applyGatewayResult(). Idempotente: la fila se bloquea FOR
//     UPDATE y un estado final no se vuelve a aplicar.
//   - APPROVED registra el abono como el pago manual (sales.controller.js#
//     registerPayment): recibo REC-, payment_history, paid_amount/estado,
//     reparto en las remisiones de una factura agrupada y asiento del abono
//     después del commit, contra la cuenta bancaria configurada. No se liga a
//     la caja: la plata no pasa por el cajón.
//   - Si el cliente pagó más que el saldo (alguien abonó mientras tanto), el
//     excedente queda como anticipo del cliente.
'use strict';

const { Op } = require('sequelize');
const crypto = require('crypto');
const { sequelize } = require('../../config/database');
const logger = require('../../config/logger');
const { encryptToken, decryptToken } = require('../../utils/metaTokenCrypto');
const { saleBalance, salePaymentStatus } = require('../../utils/saleAmounts');
const { frontendBaseUrl } = require('../../utils/publicBaseUrl');
const { WompiGateway, GatewayError } = require('./wompiGateway');

const PROVIDER = 'wompi';
const WOMPI_REQUIRED = ['public_key', 'private_key', 'events_secret', 'integrity_secret'];
const PROVIDER_PREFIX = {
  public_key: /^pub_(test|prod)_/,
  private_key: /^prv_(test|prod)_/,
  events_secret: /^(test|prod)_events_/,
  integrity_secret: /^(test|prod)_integrity_/,
};
const KEY_LABELS = {
  public_key: 'llave pública', private_key: 'llave privada', events_secret: 'secreto de eventos', integrity_secret: 'secreto de integridad',
};
const modeOf = (v) => (/(^|_)test_/.test(v) ? 'test' : /(^|_)prod_/.test(v) ? 'prod' : null);

const httpError = (status, message) => Object.assign(new Error(message), { status, httpStatus: status });

const models = () => require('../../models');

// ───────────────────────────────────────────────────────────── configuración

const KEY_PREFIX_RE = /^((pub|prv)_(test|prod)_|(test|prod)_(events|integrity)_)/;
function mask(value) {
  const v = String(value || '');
  const prefix = (v.match(KEY_PREFIX_RE) || [''])[0];
  if (v.length - prefix.length <= 6) return `${prefix}••••`;
  return `${prefix}••••${v.slice(-4)}`;
}

const encryptJson = (obj) => encryptToken(JSON.stringify(obj));
const decryptJson = (stored) => JSON.parse(decryptToken(stored));

/** Vista segura de la configuración: nunca incluye secretos. */
function publicView(row) {
  if (!row) return { provider: PROVIDER, configured: false, is_active: false, test_mode: true, masked_credentials: null, settings: {} };
  return {
    id: row.id,
    provider: row.provider,
    configured: !!row.credentials_encrypted,
    is_active: row.is_active,
    test_mode: row.test_mode,
    masked_credentials: row.masked_credentials || null,
    settings: row.settings || {},
    updated_at: row.updated_at || row.updatedAt,
  };
}

async function getConfig(tenantId, transaction) {
  return models().PaymentProvider.findOne({ where: { tenant_id: tenantId, provider: PROVIDER }, transaction });
}

async function assertBankAccount(tenantId, bankAccountId) {
  const { BankAccount } = models();
  const bank = bankAccountId && await BankAccount.findOne({ where: { id: bankAccountId, tenant_id: tenantId, is_active: true }, attributes: ['id', 'chart_of_account_id'] });
  if (!bank) throw httpError(400, 'Elige la cuenta bancaria donde Wompi deposita los pagos');
  if (!bank.chart_of_account_id) throw httpError(400, 'La cuenta bancaria elegida no tiene cuenta contable asignada');
  return bank;
}

/**
 * Guarda las llaves (cifradas). Las omitidas conservan el valor guardado (se
 * puede cambiar solo la cuenta bancaria o el modo sin reenviar secretos). El
 * modo debe coincidir con el prefijo de las llaves (pub_test_ ↔ pruebas).
 */
async function saveWompiConfig(tenantId, input = {}) {
  const { PaymentProvider } = models();
  const existing = await getConfig(tenantId);
  const current = existing?.credentials_encrypted ? decryptJson(existing.credentials_encrypted) : {};
  const next = { ...current };
  for (const k of WOMPI_REQUIRED) {
    const v = typeof input[k] === 'string' ? input[k].trim() : '';
    if (v) next[k] = v;
  }
  const missing = WOMPI_REQUIRED.filter((k) => !next[k]);
  if (missing.length) throw httpError(400, `Faltan datos de Wompi: ${missing.map((k) => KEY_LABELS[k]).join(', ')}`);
  for (const k of WOMPI_REQUIRED) {
    if (!PROVIDER_PREFIX[k].test(next[k])) throw httpError(400, `La ${KEY_LABELS[k]} no tiene el formato de Wompi`);
  }
  const testMode = modeOf(next.public_key) !== 'prod';
  const wanted = testMode ? 'test' : 'prod';
  const mismatched = WOMPI_REQUIRED.filter((k) => modeOf(next[k]) !== wanted);
  if (mismatched.length) {
    throw httpError(400, `Las llaves mezclan pruebas y producción: revisa ${mismatched.map((k) => KEY_LABELS[k]).join(', ')}`);
  }

  const settings = { ...(existing?.settings || {}) };
  if (input.bank_account_id !== undefined) settings.bank_account_id = input.bank_account_id || null;
  await assertBankAccount(tenantId, settings.bank_account_id);

  const values = {
    tenant_id: tenantId,
    provider: PROVIDER,
    test_mode: testMode,
    is_active: input.is_active === undefined ? (existing ? existing.is_active : true) : !!input.is_active,
    credentials_encrypted: encryptJson(next),
    masked_credentials: Object.fromEntries(WOMPI_REQUIRED.map((k) => [k, mask(next[k])])),
    settings,
  };
  return existing ? existing.update(values) : PaymentProvider.create(values);
}

async function setActive(tenantId, isActive) {
  const row = await getConfig(tenantId);
  if (!row) throw httpError(404, 'Wompi no está configurado');
  if (isActive) await assertBankAccount(tenantId, row.settings?.bank_account_id);
  return row.update({ is_active: !!isActive });
}

async function deleteConfig(tenantId) {
  const row = await getConfig(tenantId);
  if (!row) return false;
  await row.destroy();
  return true;
}

/** Gateway listo (credenciales descifradas). `requireActive` falla si la empresa lo desactivó. */
async function loadGateway(tenantId, { requireActive = true, fetchImpl } = {}) {
  const row = await getConfig(tenantId);
  if (!row || !row.credentials_encrypted) throw new GatewayError('Los pagos en línea no están configurados para esta empresa', { httpStatus: 409, code: 'PROVIDER_NOT_CONFIGURED' });
  if (requireActive && !row.is_active) throw new GatewayError('Los pagos en línea están desactivados para esta empresa', { httpStatus: 409, code: 'PROVIDER_INACTIVE' });
  return { gateway: new WompiGateway({ credentials: decryptJson(row.credentials_encrypted), testMode: row.test_mode, fetchImpl }), row };
}

/** ¿La empresa cobra en línea? (para mostrar el botón / poner el enlace). Nunca lanza. */
async function isOnlinePaymentAvailable(tenantId) {
  try {
    const row = await getConfig(tenantId);
    return !!(row && row.credentials_encrypted && row.is_active && row.settings?.bank_account_id);
  } catch (err) {
    // Tabla aún no migrada en este schema, etc.: simplemente no hay pago en línea.
    return false;
  }
}

// ──────────────────────────────────────────────────────── ventas que se pagan

const NOT_PAYABLE_TYPES = ['cotizacion', 'nota_credito', 'nota_debito'];

/** Documentos que reciben el pago: la venta, o sus remisiones con saldo si es factura agrupada. */
async function payableTargets(sale, transaction, { lock = false } = {}) {
  if (sale.is_consolidated_invoice) {
    const invoicing = require('../sales/remisionInvoicing.service');
    if (lock) return invoicing.lockPendingRemisiones(sale.id, sale.tenant_id, transaction);
    const { Sale } = models();
    return Sale.findAll({ where: { tenant_id: sale.tenant_id, invoiced_in_sale_id: sale.id, status: { [Op.notIn]: ['draft', 'cancelled'] } }, order: [['created_at', 'ASC']], transaction });
  }
  return [sale];
}

/** Saldo que se puede pagar en línea, o un motivo para no ofrecer el pago. */
async function payableBalance(sale, transaction) {
  if (!sale) return { amount: 0, reason: 'not_found' };
  if (NOT_PAYABLE_TYPES.includes(sale.document_type)) return { amount: 0, reason: 'not_payable_type' };
  if (['draft', 'cancelled'].includes(sale.status)) return { amount: 0, reason: 'not_payable_status' };
  const targets = await payableTargets(sale, transaction);
  const amount = Math.round(targets.reduce((s, t) => s + saleBalance(t), 0) * 100) / 100;
  return amount > 0 ? { amount, reason: null } : { amount: 0, reason: 'paid' };
}

/** Enlace de pago (/pagar/:share_token). Genera el share_token si la venta no lo tiene. */
async function salePayUrl(sale) {
  if (!sale.share_token) await sale.update({ share_token: crypto.randomUUID() });
  return `${frontendBaseUrl('')}/pagar/${sale.share_token}`;
}

/**
 * Enlace de pago para el correo o WhatsApp, solo si la empresa cobra en línea
 * y la venta tiene saldo. null en cualquier otro caso (nunca lanza).
 */
async function payUrlIfPayable(sale) {
  try {
    if (!(await isOnlinePaymentAvailable(sale.tenant_id))) return null;
    const { amount } = await payableBalance(sale);
    if (!(amount > 0)) return null;
    return await salePayUrl(sale);
  } catch (err) {
    logger.warn(`[wompi] No se pudo armar el enlace de pago de ${sale.sale_number}: ${err.message}`);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────── checkout

const cleanRef = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 60);

async function nextReference(sale) {
  const { PaymentGatewayTransaction } = models();
  const used = await PaymentGatewayTransaction.count({ where: { provider: PROVIDER, sale_id: sale.id } });
  return `${cleanRef(sale.dian_invoice_number || sale.sale_number || sale.id)}-${used + 1}`;
}

const digits = (v) => String(v || '').replace(/\D/g, '');

/** Crea el intento de pago del saldo de la venta y devuelve la URL del checkout de Wompi. */
async function createSaleCheckout({ tenantId, saleId, redirectUrl, fetchImpl }) {
  const { Sale, PaymentGatewayTransaction } = models();
  const sale = await Sale.findOne({ where: { id: saleId, tenant_id: tenantId } });
  if (!sale) throw httpError(404, 'Documento no encontrado');
  const { amount, reason } = await payableBalance(sale);
  if (!(amount > 0)) {
    throw httpError(400, reason === 'paid' ? 'Este documento ya está pagado' : 'Este documento no admite pagos en línea');
  }
  const { gateway } = await loadGateway(tenantId, { fetchImpl });
  const phone = digits(sale.customer_phone).slice(-10);
  const payer = {
    email: sale.customer_email || undefined,
    fullName: sale.customer_name || undefined,
    phone: phone.length === 10 ? phone : undefined,
  };
  const amountInCents = String(Math.round(amount * 100));

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const reference = await nextReference(sale);
    try {
      const checkout = gateway.createCheckout({ reference, amountInCents, currency: 'COP', redirectUrl, customer: payer });
      const tx = await PaymentGatewayTransaction.create({
        tenant_id: tenantId,
        provider: PROVIDER,
        reference,
        amount,
        currency: 'COP',
        status: 'pending',
        sale_id: sale.id,
        customer_id: sale.customer_id || null,
        checkout_url: checkout.checkoutUrl,
      });
      markPendingCheckout();
      return { transaction: tx, checkout, sale };
    } catch (err) {
      if (err.name === 'SequelizeUniqueConstraintError') continue; // carrera por la secuencia
      throw err;
    }
  }
  throw httpError(409, 'No se pudo generar una referencia de pago única');
}

// ─────────────────────────────────────────────── registrar el abono en la venta

const METHOD_BY_TYPE = { CARD: 'Tarjeta' };
const PAYMENT_TYPE_LABELS = {
  CARD: 'tarjeta', PSE: 'PSE', NEQUI: 'Nequi', BANCOLOMBIA_TRANSFER: 'Botón Bancolombia', BANCOLOMBIA_QR: 'QR Bancolombia',
  BANCOLOMBIA_COLLECT: 'corresponsal Bancolombia', DAVIPLATA: 'Daviplata', PCOL: 'Puntos Colombia', SU_PLUS: 'SU+ Pay',
};

/**
 * Registra el pago aprobado en la venta, dentro de la transacción `t`.
 * Devuelve { applied: [{ target, payment_id, amount, receipt }], advance, afterCommit }.
 */
async function registerOnlineSalePayment({ tx, sale, bankAccountId, paymentMethodType }, t) {
  const { Receipt, Branch } = models();
  const { generateReceiptNumber } = require('../finance/receiptNumber.service');
  const method = METHOD_BY_TYPE[paymentMethodType] || 'Transferencia';
  const via = PAYMENT_TYPE_LABELS[paymentMethodType] || paymentMethodType || 'en línea';
  const notes = `Pago en línea Wompi (${via}) — ref. ${tx.reference}`;
  const date = new Date();
  const tenantId = tx.tenant_id;

  let branchId = sale.branch_id;
  if (!branchId) {
    const branch = await Branch.findOne({ where: { tenant_id: tenantId }, order: [['created_at', 'ASC']], attributes: ['id'], transaction: t });
    branchId = branch?.id || null;
  }

  const blocked = ['draft', 'cancelled'].includes(sale.status);
  const targets = blocked ? [] : await payableTargets(sale, t, { lock: true });
  let toApply = Math.round(Number(tx.amount) * 100) / 100;
  const applied = [];
  for (const target of targets) {
    if (toApply <= 0) break;
    const amount = Math.round(Math.min(toApply, saleBalance(target)) * 100) / 100;
    if (amount <= 0) continue;
    toApply = Math.round((toApply - amount) * 100) / 100;
    const paid_amount = Math.round((Number(target.paid_amount || 0) + amount) * 100) / 100;
    const payment_id = crypto.randomUUID();
    const receipt_number = await generateReceiptNumber(tenantId, t);
    const receipt = await Receipt.create({
      tenant_id: tenantId,
      branch_id: target.branch_id || branchId,
      receipt_number,
      source_type: 'sale',
      source_id: target.id,
      payment_id,
      cash_session_id: null,
      cash_box_id: null,
      amount,
      method,
      payment_date: date,
      reference: target.id === sale.id ? sale.sale_number : `${target.sale_number} (factura ${sale.sale_number})`,
      customer_name: target.customer_name,
      created_by: null,
    }, { transaction: t });
    await target.update({
      paid_amount,
      payment_status: salePaymentStatus(target, paid_amount),
      payment_method: target.payment_method || method,
      payment_history: [...(target.payment_history || []), {
        payment_id,
        date,
        amount,
        method,
        bank_account_id: bankAccountId,
        user_id: null,
        notes,
        cash_session_id: null,
        cash_box_id: null,
        branch_id: target.branch_id || branchId,
        receipt_number,
        source: 'wompi',
        gateway_reference: tx.reference,
        gateway_transaction_id: tx.provider_transaction_id || null,
      }],
    }, { transaction: t });
    applied.push({ target, payment_id, amount, receipt });
  }

  const consolidatedId = sale.is_consolidated_invoice ? sale.id : sale.invoiced_in_sale_id;
  if (applied.length && consolidatedId) {
    await require('../sales/remisionInvoicing.service').syncConsolidatedInvoice(consolidatedId, t);
  }

  // Lo que sobró (el saldo bajó mientras el cliente pagaba): anticipo a favor.
  let advance = null;
  if (toApply >= 0.01 && sale.customer_id) {
    const { createCustomerAdvanceRecord } = require('../finance/customerAdvance.service');
    advance = await createCustomerAdvanceRecord({
      tenantId,
      branchId,
      userId: null,
      customerId: sale.customer_id,
      amount: toApply,
      method,
      bankAccountId,
      receivedDate: date,
      referenceNote: `Excedente del pago en línea de ${sale.sale_number} (Wompi ${tx.reference})`,
    }, t);
    toApply = 0;
  }

  const afterCommit = () => {
    setImmediate(async () => {
      const { generatePaymentEntry } = require('../accounting/autoEntries.service');
      for (const a of applied) {
        try {
          await generatePaymentEntry({ payment_id: a.payment_id, amount: a.amount, method, date, bank_account_id: bankAccountId }, a.target, tenantId, null);
        } catch (err) {
          logger.warn(`[wompi] Error generando asiento del abono en línea (venta ${a.target.id}): ${err.message}`);
        }
      }
    });
    if (advance) require('../finance/customerAdvance.service').afterAdvanceCommitted(advance, tenantId, null);
    // Cobro del servicio Pitbox: el pago reactiva de inmediato a la empresa cliente.
    require('../billing/billingAccess.service').onCustomerPayment(tenantId, sale.customer_id);
  };
  return { applied, advance, unapplied: toApply, afterCommit };
}

// ─────────────────────────────────────────── aplicar resultado (único camino)

/**
 * Aplica el estado normalizado de Wompi a UNA transacción local. Idempotente.
 * @returns {{ outcome: 'applied'|'updated'|'duplicate'|'ignored'|'mismatch', transaction }}
 */
async function applyGatewayResult(localTxId, result, { source = 'webhook' } = {}) {
  const { PaymentGatewayTransaction, Sale } = models();
  let afterCommit = null;
  const out = await sequelize.transaction(async (t) => {
    const tx = await PaymentGatewayTransaction.findByPk(localTxId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!tx) throw httpError(404, 'Transacción de pago no encontrada');
    const now = new Date();

    // El evento debe corresponder a la transacción local (referencia, monto y moneda).
    const expectedCents = String(Math.round(Number(tx.amount) * 100));
    if (result.reference !== tx.reference || String(result.amountInCents) !== expectedCents || (result.currency || 'COP') !== tx.currency) {
      if (!PaymentGatewayTransaction.isFinal(tx.status)) {
        await tx.update({ status: 'error', status_message: 'No coinciden monto, moneda o referencia con Wompi', raw_response: result.raw, finalized_at: now, last_checked_at: now }, { transaction: t });
      }
      return { outcome: 'mismatch', transaction: tx };
    }
    if (PaymentGatewayTransaction.isFinal(tx.status)) {
      return { outcome: result.status === tx.status ? 'duplicate' : 'ignored', transaction: tx };
    }

    const patch = {
      provider_transaction_id: result.providerTransactionId || tx.provider_transaction_id,
      payment_method_type: result.paymentMethodType || tx.payment_method_type,
      status_message: result.statusMessage || null,
      raw_response: result.raw || null,
      last_checked_at: now,
    };
    if (result.status === 'pending') {
      await tx.update(patch, { transaction: t });
      return { outcome: 'updated', transaction: tx };
    }
    patch.status = result.status;
    patch.finalized_at = now;
    if (result.status !== 'approved') {
      await tx.update(patch, { transaction: t });
      return { outcome: 'updated', transaction: tx };
    }

    // APPROVED → abono en la venta
    tx.provider_transaction_id = patch.provider_transaction_id;
    const sale = tx.sale_id ? await Sale.findOne({ where: { id: tx.sale_id, tenant_id: tx.tenant_id }, transaction: t, lock: t.LOCK.UPDATE }) : null;
    const config = await getConfig(tx.tenant_id, t);
    const bankAccountId = config?.settings?.bank_account_id || null;
    if (!sale) {
      patch.status_message = 'Pago aprobado sin documento: regístrelo a mano';
      await tx.update(patch, { transaction: t });
      return { outcome: 'applied', transaction: tx };
    }
    const reg = await registerOnlineSalePayment({ tx, sale, bankAccountId, paymentMethodType: patch.payment_method_type }, t);
    afterCommit = reg.afterCommit;
    if (reg.unapplied >= 0.01) {
      patch.status_message = `Pago aprobado: $${reg.unapplied.toLocaleString('es-CO')} no se pudieron aplicar (documento sin saldo y sin cliente). Regístrelo a mano.`;
    } else if (reg.advance) {
      patch.status_message = `Excedente guardado como anticipo ${reg.advance.advance_number}`;
    }
    await tx.update({
      ...patch,
      payment_id: reg.applied[0]?.payment_id || null,
      receipt_numbers: reg.applied.map((a) => a.receipt.receipt_number),
    }, { transaction: t });
    logger.info(`[wompi] Pago aprobado ${tx.reference} (${source}) aplicado a ${sale.sale_number}: ${reg.applied.length} abono(s)`);
    return { outcome: 'applied', transaction: tx };
  });
  if (afterCommit) afterCommit();
  return out;
}

// ──────────────────────────────────────────────────────────────────── webhook

/** Procesa un evento de Wompi YA dentro del schema de la empresa. Lanza GatewayError (401 firma inválida…). */
async function processWompiWebhook({ tenantId, body, headers }) {
  const { PaymentGatewayTransaction } = models();
  const { gateway } = await loadGateway(tenantId, { requireActive: false });
  const parsed = gateway.handleWebhook(body, headers);
  if (parsed.ignored) return { httpStatus: 200, body: { received: true, ignored: parsed.eventName } };
  const r = parsed.transaction;
  const local = await PaymentGatewayTransaction.findOne({ where: { provider: PROVIDER, reference: r.reference, tenant_id: tenantId } });
  if (!local) {
    // Pago que no nace de un enlace de Pitbox (p. ej. link manual en Wompi): se reconoce para que no reintente.
    logger.warn(`[wompi-webhook] referencia desconocida: ${r.reference}`);
    return { httpStatus: 200, body: { received: true, ignored: 'unknown_reference' } };
  }
  const res = await applyGatewayResult(local.id, r, { source: 'webhook' });
  return { httpStatus: 200, body: { received: true, outcome: res.outcome } };
}

// ─────────────────────────────────────────────────────────────── conciliación

/**
 * Consulta a Wompi el estado de una transacción local pendiente y lo aplica.
 * `providerTransactionIdHint`: el ?id= de la redirección; solo se usa si la
 * transacción remota tiene la MISMA referencia que la local.
 */
async function refreshTransaction(localTx, gateway, { providerTransactionIdHint = null, source = 'reconciliation' } = {}) {
  let remote = null;
  if (localTx.provider_transaction_id) {
    remote = await gateway.getTransaction(localTx.provider_transaction_id);
  } else {
    if (providerTransactionIdHint) {
      const hinted = await gateway.getTransaction(providerTransactionIdHint).catch((err) => {
        if (err instanceof GatewayError && err.httpStatus === 404) return null;
        throw err;
      });
      if (hinted && hinted.reference === localTx.reference) remote = hinted;
    }
    if (!remote) remote = await gateway.findTransactionByReference(localTx.reference);
  }
  await localTx.update({ last_checked_at: new Date() });
  if (!remote) return { outcome: 'not_found_in_gateway', transaction: localTx };
  return applyGatewayResult(localTx.id, remote, { source });
}

/**
 * Regreso del cliente desde Wompi (/pagar/:token?id=…): consulta la
 * transacción en Wompi y la aplica si sigue pendiente. Solo toca
 * transacciones de esta venta.
 */
async function lookupForSale({ tenantId, saleId, providerTransactionId, fetchImpl }) {
  const { PaymentGatewayTransaction } = models();
  const { gateway } = await loadGateway(tenantId, { requireActive: false, fetchImpl });
  const remote = await gateway.getTransaction(providerTransactionId).catch((err) => {
    if (err instanceof GatewayError && err.httpStatus === 404) return null;
    throw err;
  });
  if (!remote) return null;
  const local = await PaymentGatewayTransaction.findOne({ where: { tenant_id: tenantId, provider: PROVIDER, reference: remote.reference, sale_id: saleId } });
  if (!local) return null;
  let outcome = 'final';
  if (!PaymentGatewayTransaction.isFinal(local.status)) outcome = (await applyGatewayResult(local.id, remote, { source: 'redirect' })).outcome;
  await local.reload();
  return { transaction: local, outcome };
}

const RECONCILE_MIN_AGE_MS = 2 * 60 * 1000; // dar tiempo al webhook antes de consultar
const RECONCILE_MAX_AGE_MS = 72 * 60 * 60 * 1000; // más viejas = checkout abandonado

async function reconcilePendingForCurrentTenant(tenantId, { fetchImpl, limit = 100 } = {}) {
  const { PaymentGatewayTransaction } = models();
  const rows = await PaymentGatewayTransaction.findAll({
    where: {
      tenant_id: tenantId,
      provider: PROVIDER,
      status: 'pending',
      created_at: { [Op.between]: [new Date(Date.now() - RECONCILE_MAX_AGE_MS), new Date(Date.now() - RECONCILE_MIN_AGE_MS)] },
    },
    order: [['created_at', 'ASC']],
    limit,
  });
  if (!rows.length) return { checked: 0, applied: 0, errors: 0 };
  const { gateway } = await loadGateway(tenantId, { requireActive: false, fetchImpl });
  const summary = { checked: 0, applied: 0, errors: 0 };
  for (const row of rows) {
    try {
      const r = await refreshTransaction(row, gateway);
      summary.checked += 1;
      if (r.outcome === 'applied') summary.applied += 1;
    } catch (err) {
      summary.errors += 1;
      logger.error(`[wompi-reconcile] ref=${row.reference}: ${err.message}`);
    }
  }
  return summary;
}

// El job frecuente solo toca la BD si este proceso creó un checkout en las
// últimas 72 h (Neon cobra cada despertar); una corrida diaria cubre el resto.
let lastCheckoutAt = 0;
function markPendingCheckout() { lastCheckoutAt = Date.now(); }
function hasRecentCheckout() { return Date.now() - lastCheckoutAt < RECONCILE_MAX_AGE_MS; }

/** Job: concilia las pendientes de todas las empresas con Wompi configurado. */
async function runReconciliation() {
  const { Tenant } = models();
  const { runWithTenantSchema } = require('../../config/tenantContext');
  const tenants = await Tenant.findAll({ attributes: ['id', 'schema_name', 'slug'] });
  const results = [];
  for (const tenant of tenants) {
    try {
      const summary = await runWithTenantSchema(tenant.schema_name || null, async () => {
        const row = await getConfig(tenant.id).catch(() => null);
        if (!row || !row.credentials_encrypted) return null;
        return reconcilePendingForCurrentTenant(tenant.id);
      });
      if (summary && summary.checked + summary.errors > 0) results.push({ tenant: tenant.slug, ...summary });
    } catch (err) {
      logger.error(`[wompi-reconcile] ${tenant.slug}: ${err.message}`);
    }
  }
  return results;
}

module.exports = {
  PROVIDER,
  publicView,
  getConfig,
  saveWompiConfig,
  setActive,
  deleteConfig,
  loadGateway,
  isOnlinePaymentAvailable,
  payableBalance,
  salePayUrl,
  payUrlIfPayable,
  createSaleCheckout,
  registerOnlineSalePayment,
  applyGatewayResult,
  processWompiWebhook,
  refreshTransaction,
  lookupForSale,
  reconcilePendingForCurrentTenant,
  runReconciliation,
  hasRecentCheckout,
  GatewayError,
  RECONCILE_MIN_AGE_MS,
  RECONCILE_MAX_AGE_MS,
};
