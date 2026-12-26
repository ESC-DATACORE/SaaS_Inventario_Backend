// backend/src/services/sales/saleWhatsApp.service.js
//
// WhatsApp de una venta (cotización, factura, remisión): mismo mensaje para el
// botón "Enviar por WhatsApp" (sales.controller.sendWhatsApp) y para el envío
// automático al emitir (autoSendSaleDocument).
//
// Con pago en línea activo y saldo por pagar va el enlace de pago: en el texto
// y, fuera de la ventana de 24 h, con la plantilla "Enlace de pago en línea"
// si la empresa la asignó (si no, la de factura o remisión, cuya página
// también tiene el botón Pagar en línea).
'use strict';

const crypto = require('crypto');
const logger = require('../../config/logger');
const { backendBaseUrl, frontendBaseUrl } = require('../../utils/publicBaseUrl');
const { deliverWhatsApp } = require('../whatsappDelivery');
const { eventTemplate, greetingName } = require('../waEventTemplates');
const { getCustomerWhatsappNumber } = require('../../utils/customerWhatsappPhone');

const TYPES = { factura: 'Factura', remision: 'Remisión', cotizacion: 'Cotización' };
const CONSUMIDOR_FINAL = '222222222222';
const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

/** Link público que ve el cliente (QuotePublicPage). */
function publicDocumentUrl(frontendUrl, isQuote, token) {
  return `${frontendUrl}/${isQuote ? 'cotizacion' : 'documento'}/${token}`;
}

const money = (v) => `$${Number(v || 0).toLocaleString('es-CO')}`;

async function loadSale(tenantId, saleId) {
  const { Sale, Customer, SaleItem, Product } = require('../../models');
  return Sale.findOne({
    where: { id: saleId, tenant_id: tenantId },
    include: [
      { model: Customer, as: 'customer' },
      { model: SaleItem, as: 'items', include: [{ model: Product, as: 'product' }] },
    ],
  });
}

/**
 * Arma y envía el WhatsApp de la venta.
 * @returns {Promise<{ sent, pdfUrl }>} `sent` es lo que devuelve deliverWhatsApp.
 */
async function sendSaleDocument({ tenantId, saleId, userId = null, req = null, allowWaLink = true, sale = null }) {
  const { Tenant } = require('../../models');
  sale = sale || await loadSale(tenantId, saleId);
  if (!sale) throw httpError(404, 'Venta no encontrada');
  const customerPhone = getCustomerWhatsappNumber(sale.customer) || sale.customer_phone;
  if (!customerPhone) throw httpError(400, 'El cliente no tiene número de teléfono registrado.', 'NO_PHONE');
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw httpError(404, 'Tenant no encontrado');

  const docLabel = TYPES[sale.document_type] || 'Cotización';
  const isQuote = sale.document_type === 'cotizacion';

  // Token persistente: se genera una vez y se reutiliza siempre.
  let token = sale.share_token;
  const updates = {};
  if (!token) {
    token = crypto.randomUUID();
    updates.share_token = token;
  }
  // La cotización pasa a "enviada" la primera vez que se comparte.
  if (isQuote && (!sale.quote_status || sale.quote_status === 'borrador')) updates.quote_status = 'enviada';
  if (Object.keys(updates).length) await sale.update(updates);

  const pdfUrl = `${backendBaseUrl(req)}/api/public/pdf/${token}`;
  const documentUrl = publicDocumentUrl(frontendBaseUrl(''), isQuote, token);
  const number = isQuote ? sale.sale_number : (sale.dian_invoice_number || sale.sale_number);
  const total = money(sale.total_amount);
  const name = greetingName(sale.customer);

  let body;
  let template;
  if (isQuote) {
    body = `Hola! Aquí tienes tu ${docLabel} *${number}* de *${tenant.company_name}*.\nTotal: *${total}*\n\n📄 Revisa y aprueba tu cotización aquí:\n${documentUrl}\n\nCualquier duda estamos a tu servicio. 😊`;
    template = eventTemplate(tenant, 'sale_quote', [name, number, total], token);
  } else {
    const payments = require('../onlinePayments/onlinePayment.service');
    const payUrl = await payments.payUrlIfPayable(sale);
    const payLine = payUrl ? `\n\n💳 Paga en línea (tarjeta, PSE, Nequi):\n${payUrl}` : '';
    body = `Hola! Aquí tienes tu ${docLabel} *${number}* de *${tenant.company_name}*.\nTotal: *${total}*\n\n📄 Consulta tu documento aquí:\n${documentUrl}${payLine}\n\nCualquier duda estamos a tu servicio. 😊`;
    if (payUrl) {
      const { amount } = await payments.payableBalance(sale);
      template = eventTemplate(tenant, 'sale_payment_link', [name, number, money(amount)], token);
    }
    template = template || eventTemplate(tenant, 'sale_document', [name, docLabel, number, total], token);
  }

  const sent = await deliverWhatsApp({ tenantId, to: customerPhone, body, template, userId, allowWaLink });
  return { sent, pdfUrl };
}

/** ¿La empresa tiene activo el envío automático al emitir? */
function autoSendEnabled(tenant) {
  return tenant?.business_config?.whatsapp_auto_send_documents === true;
}

/**
 * Envío automático al emitir (factura aceptada por la DIAN o remisión
 * confirmada). Nunca lanza: lo que falle queda en sales.wa_auto_error.
 * Una sola vez por venta (wa_auto_sent_at se marca antes de enviar).
 */
async function autoSendSaleDocument(tenantId, saleId) {
  const { Sale, Tenant } = require('../../models');
  try {
    const tenant = await Tenant.findByPk(tenantId, { attributes: ['id', 'business_config'] });
    if (!autoSendEnabled(tenant)) return { skipped: 'disabled' };
    const sale = await loadSale(tenantId, saleId);
    if (!sale || !['factura', 'remision'].includes(sale.document_type)) return { skipped: 'type' };
    if (!(Number(sale.total_amount) > 0)) return { skipped: 'zero' };
    const taxId = String(sale.customer?.tax_id || sale.customer_tax_id || '').replace(/\D/g, '');
    if (!sale.customer_id || taxId === CONSUMIDOR_FINAL) return { skipped: 'consumidor_final' };
    if (!(getCustomerWhatsappNumber(sale.customer) || sale.customer_phone)) return { skipped: 'no_phone' };

    // Reclama el envío: si la DIAN reintenta la aceptación o dos procesos
    // corren a la vez, solo uno envía.
    const [claimed] = await Sale.update(
      { wa_auto_sent_at: new Date(), wa_auto_error: null },
      { where: { id: saleId, tenant_id: tenantId, wa_auto_sent_at: null } },
    );
    if (!claimed) return { skipped: 'already_sent' };

    try {
      const { sent } = await sendSaleDocument({ tenantId, saleId, sale, allowWaLink: false });
      logger.info(`[WA auto] ${sale.sale_number} enviado por ${sent.channel}`);
      return { sent: true };
    } catch (err) {
      const detail = err.fallbackDetail || err.message;
      await Sale.update({ wa_auto_error: String(detail).slice(0, 1000) }, { where: { id: saleId, tenant_id: tenantId } });
      logger.warn(`[WA auto] ${sale.sale_number} no salió por WhatsApp: ${detail}`);
      return { sent: false, error: detail };
    }
  } catch (err) {
    logger.warn(`[WA auto] venta ${saleId}: ${err.message}`);
    return { sent: false, error: err.message };
  }
}

module.exports = { sendSaleDocument, autoSendSaleDocument, autoSendEnabled, publicDocumentUrl };
