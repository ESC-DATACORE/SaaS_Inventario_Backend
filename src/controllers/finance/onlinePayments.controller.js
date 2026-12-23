// backend/src/controllers/finance/onlinePayments.controller.js
// Pagos en línea con Wompi (services/onlinePayments/onlinePayment.service.js).
//   /api/online-payments/*        configuración (admin) y enlace de pago de una venta
//   /api/public/pay/:token/*      página pública /pagar/:token (sin sesión)
//   /api/webhooks/wompi/:slug     evento transaction.updated de Wompi
'use strict';

const logger = require('../../config/logger');
const svc = require('../../services/onlinePayments/onlinePayment.service');
const { GatewayError } = require('../../services/onlinePayments/wompiGateway');
const { backendBaseUrl, frontendBaseUrl } = require('../../utils/publicBaseUrl');

const send = (res, err, fallback) => {
  if (err instanceof GatewayError) return res.status(err.httpStatus || 400).json({ success: false, code: err.code, message: err.message });
  if (err.status && err.status < 500) return res.status(err.status).json({ success: false, message: err.message });
  logger.error(`[online-payments] ${fallback}:`, err);
  return res.status(500).json({ success: false, message: fallback });
};

const webhookUrlFor = (req, tenant) => `${backendBaseUrl(req)}/api/webhooks/wompi/${tenant.slug}`;

const TX_FIELDS = ['id', 'reference', 'amount', 'status', 'payment_method_type', 'provider_transaction_id', 'status_message', 'receipt_numbers', 'finalized_at', 'created_at'];
const txView = (tx) => Object.fromEntries(TX_FIELDS.map((k) => [k, tx[k] ?? tx.get?.(k) ?? null]));

async function tenantOf(req) {
  const { Tenant } = require('../../models');
  return req.tenant || Tenant.findByPk(req.tenant_id, { attributes: ['id', 'slug', 'company_name'] });
}

// ───────────────────────────────────────────────────── configuración (admin)

exports.getConfig = async (req, res) => {
  try {
    const row = await svc.getConfig(req.tenant_id);
    res.json({ success: true, data: { ...svc.publicView(row), webhook_url: webhookUrlFor(req, await tenantOf(req)) } });
  } catch (err) { send(res, err, 'Error al obtener la configuración de Wompi'); }
};

exports.saveConfig = async (req, res) => {
  try {
    const row = await svc.saveWompiConfig(req.tenant_id, req.body || {});
    res.json({ success: true, message: 'Configuración de Wompi guardada', data: { ...svc.publicView(row), webhook_url: webhookUrlFor(req, await tenantOf(req)) } });
  } catch (err) { send(res, err, 'Error al guardar la configuración de Wompi'); }
};

exports.setActive = async (req, res) => {
  try {
    const row = await svc.setActive(req.tenant_id, !!req.body?.is_active);
    res.json({ success: true, data: svc.publicView(row) });
  } catch (err) { send(res, err, 'Error al cambiar el estado de Wompi'); }
};

exports.deleteConfig = async (req, res) => {
  try {
    await svc.deleteConfig(req.tenant_id);
    res.json({ success: true, message: 'Configuración de Wompi eliminada' });
  } catch (err) { send(res, err, 'Error al eliminar la configuración de Wompi'); }
};

exports.testConnection = async (req, res) => {
  try {
    const { gateway } = await svc.loadGateway(req.tenant_id, { requireActive: false });
    res.json({ success: true, data: await gateway.testConnection() });
  } catch (err) { send(res, err, 'No se pudo probar la conexión con Wompi'); }
};

// ──────────────────────────────────────────────────── enlace de una venta

/** GET /online-payments/sales/:id — ¿se puede pagar en línea?, enlace e intentos. */
/** GET /online-payments/status — ¿la empresa cobra en línea? (cualquier rol: el modal de confirmar lo usa). */
exports.status = async (req, res) => {
  res.json({ success: true, data: { available: await svc.isOnlinePaymentAvailable(req.tenant_id) } });
};

exports.saleInfo = async (req, res) => {
  try {
    const { Sale, PaymentGatewayTransaction } = require('../../models');
    const sale = await Sale.findOne({ where: { id: req.params.id, tenant_id: req.tenant_id } });
    if (!sale) return res.status(404).json({ success: false, message: 'Venta no encontrada' });
    const available = await svc.isOnlinePaymentAvailable(req.tenant_id);
    const { amount, reason } = await svc.payableBalance(sale);
    const transactions = available || (await svc.getConfig(req.tenant_id).catch(() => null))
      ? await PaymentGatewayTransaction.findAll({ where: { tenant_id: req.tenant_id, sale_id: sale.id }, order: [['created_at', 'DESC']], limit: 20 })
      : [];
    res.json({
      success: true,
      data: {
        available,
        balance: amount,
        reason,
        pay_url: available && amount > 0 ? await svc.salePayUrl(sale) : null,
        transactions: transactions.map(txView),
      },
    });
  } catch (err) { send(res, err, 'Error al consultar el pago en línea'); }
};

/** POST /online-payments/sales/:id/whatsapp — manda el enlace de pago al cliente. */
exports.sendSaleLinkWhatsApp = async (req, res) => {
  try {
    const { Sale, Customer, Tenant } = require('../../models');
    const { getCustomerWhatsappNumber } = require('../../utils/customerWhatsappPhone');
    const { deliverWhatsApp, waResponse } = require('../../services/whatsappDelivery');
    const { eventTemplate, greetingName } = require('../../services/waEventTemplates');
    const sale = await Sale.findOne({ where: { id: req.params.id, tenant_id: req.tenant_id }, include: [{ model: Customer, as: 'customer' }] });
    if (!sale) return res.status(404).json({ success: false, message: 'Venta no encontrada' });
    if (!(await svc.isOnlinePaymentAvailable(req.tenant_id))) return res.status(400).json({ success: false, message: 'Los pagos en línea no están activos. Configúralos en Ajustes → Pagos en línea (Wompi).' });
    const { amount } = await svc.payableBalance(sale);
    if (!(amount > 0)) return res.status(400).json({ success: false, message: 'Este documento no tiene saldo por pagar' });
    const to = getCustomerWhatsappNumber(sale.customer) || sale.customer_phone;
    if (!to) return res.status(400).json({ success: false, message: 'El cliente no tiene número de teléfono registrado.' });

    const tenant = await Tenant.findByPk(req.tenant_id);
    const payUrl = await svc.salePayUrl(sale);
    const docNumber = sale.dian_invoice_number || sale.sale_number;
    const balance = `$${Number(amount).toLocaleString('es-CO')}`;
    const body = `Hola! Puedes pagar tu documento *${docNumber}* de *${tenant.company_name}* en línea (tarjeta, PSE, Nequi…).\nSaldo: *${balance}*\n\n💳 Paga aquí:\n${payUrl}\n\nCualquier duda estamos a tu servicio. 😊`;
    // Fuera de la ventana de 24 h va la plantilla: la del enlace de pago si la empresa
    // la asignó; si no, la de factura/remisión (su página /documento tiene el botón Pagar).
    const name = greetingName(sale.customer);
    const TYPES = { factura: 'Factura', remision: 'Remisión' };
    const template = eventTemplate(tenant, 'sale_payment_link', [name, docNumber, balance], sale.share_token)
      || eventTemplate(tenant, 'sale_document', [name, TYPES[sale.document_type] || 'Documento', docNumber, balance], sale.share_token);
    const sent = await deliverWhatsApp({ tenantId: req.tenant_id, to, body, template, userId: req.user?.id || null });
    res.json({ success: true, ...waResponse(sent), pay_url: payUrl });
  } catch (err) { send(res, err, 'Error al enviar el enlace de pago por WhatsApp'); }
};

// ──────────────────────────────────────────────────────────── página pública

async function withPublicSale(req, res, fn) {
  const { resolveRecordSchemaByToken } = require('../../utils/publicTokenResolver');
  const { runWithTenantSchema } = require('../../config/tenantContext');
  const resolved = await resolveRecordSchemaByToken({ table: 'sales', column: 'share_token', token: req.params.token });
  if (!resolved) return res.status(404).json({ success: false, message: 'Enlace inválido o documento no encontrado' });
  return runWithTenantSchema(resolved.schemaName, async () => {
    const { Sale } = require('../../models');
    const sale = await Sale.findByPk(resolved.id);
    if (!sale) return res.status(404).json({ success: false, message: 'Documento no encontrado' });
    return fn(sale);
  });
}

/** GET /api/public/pay/:token — datos para la página de pago. */
exports.publicInfo = async (req, res) => {
  try {
    await withPublicSale(req, res, async (sale) => {
      const { Tenant, PaymentGatewayTransaction } = require('../../models');
      const tenant = await Tenant.findByPk(sale.tenant_id);
      const contact = await require('../../utils/branchContact').tenantForBranch(tenant, sale.branch_id);
      const available = await svc.isOnlinePaymentAvailable(sale.tenant_id);
      const { amount, reason } = await svc.payableBalance(sale);
      const last = await PaymentGatewayTransaction.findOne({ where: { tenant_id: sale.tenant_id, sale_id: sale.id }, order: [['created_at', 'DESC']] }).catch(() => null);
      const config = available ? await svc.getConfig(sale.tenant_id) : null;
      res.json({
        success: true,
        data: {
          company_name: contact?.company_name || tenant?.company_name,
          logo_url: contact?.logo_url || tenant?.logo_url || null,
          company_phone: contact?.phone || null,
          document_type: sale.document_type,
          document_number: sale.dian_invoice_number || sale.sale_number,
          customer_name: sale.customer_name,
          sale_date: sale.sale_date,
          total: Number(sale.total_amount || 0),
          balance: amount,
          reason,
          available,
          test_mode: config ? config.test_mode : false,
          document_url: `${frontendBaseUrl('')}/documento/${sale.share_token}`,
          last_transaction: last ? { status: last.status, amount: Number(last.amount), reference: last.reference, finalized_at: last.finalized_at } : null,
        },
      });
    });
  } catch (err) { send(res, err, 'Error al consultar el documento'); }
};

/** POST /api/public/pay/:token/checkout — crea el intento y devuelve la URL de Wompi. */
exports.publicCheckout = async (req, res) => {
  try {
    await withPublicSale(req, res, async (sale) => {
      const redirectUrl = `${frontendBaseUrl('')}/pagar/${sale.share_token}`;
      const { checkout, transaction } = await svc.createSaleCheckout({ tenantId: sale.tenant_id, saleId: sale.id, redirectUrl });
      res.status(201).json({ success: true, data: { checkout_url: checkout.checkoutUrl, reference: transaction.reference, amount: Number(transaction.amount) } });
    });
  } catch (err) { send(res, err, 'No se pudo iniciar el pago'); }
};

/** POST /api/public/pay/:token/result { id } — el cliente volvió de Wompi con ?id=. */
exports.publicResult = async (req, res) => {
  try {
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    if (!id || id.length > 120) return res.status(400).json({ success: false, message: 'Falta el id de la transacción' });
    await withPublicSale(req, res, async (sale) => {
      const r = await svc.lookupForSale({ tenantId: sale.tenant_id, saleId: sale.id, providerTransactionId: id });
      if (!r) return res.status(404).json({ success: false, message: 'No encontramos ese pago para este documento' });
      await sale.reload();
      const { amount } = await svc.payableBalance(sale);
      res.json({
        success: true,
        data: {
          status: r.transaction.status,
          amount: Number(r.transaction.amount),
          reference: r.transaction.reference,
          payment_method_type: r.transaction.payment_method_type,
          status_message: r.transaction.status_message,
          balance: amount,
        },
      });
    });
  } catch (err) { send(res, err, 'No se pudo consultar el pago'); }
};

// ─────────────────────────────────────────────────────────────────── webhook

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/i;

/** POST /api/webhooks/wompi/:tenantSlug — se autentica con el checksum (secreto de eventos de la empresa). */
exports.webhook = async (req, res) => {
  const { tenantSlug } = req.params;
  try {
    if (!SLUG_RE.test(tenantSlug)) return res.status(404).json({ success: false });
    const { Tenant } = require('../../models');
    const { runWithTenantSchema } = require('../../config/tenantContext');
    const tenant = await Tenant.findOne({ where: { slug: tenantSlug }, attributes: ['id', 'slug', 'schema_name'] });
    if (!tenant) return res.status(404).json({ success: false });
    const out = await runWithTenantSchema(tenant.schema_name || null, () => svc.processWompiWebhook({ tenantId: tenant.id, body: req.body, headers: req.headers }));
    return res.status(out.httpStatus).json(out.body);
  } catch (err) {
    if (err instanceof GatewayError) {
      logger.warn(`[wompi-webhook] rechazado tenant=${tenantSlug} (${err.code}) ip=${req.ip}`);
      // Sin 200: Wompi reintenta (y la conciliación lo recoge cuando se corrija).
      return res.status(err.httpStatus).json({ success: false, code: err.code });
    }
    logger.error(`[wompi-webhook] error tenant=${tenantSlug}:`, err);
    return res.status(500).json({ success: false });
  }
};
