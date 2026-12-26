// Envío automático de facturas/remisiones por WhatsApp al emitir.
jest.mock('../config/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models', () => ({
  Tenant: { findByPk: jest.fn() },
  Sale: { findOne: jest.fn(), update: jest.fn() },
  Customer: {}, SaleItem: {}, Product: {},
}));
jest.mock('../services/whatsappDelivery', () => ({ deliverWhatsApp: jest.fn() }));
jest.mock('../services/waEventTemplates', () => ({
  eventTemplate: jest.fn((tenant, event, values, token) => (tenant.business_config?.whatsapp_templates?.[event] ? { event, values, token } : null)),
  greetingName: () => 'Ana',
}));
jest.mock('../services/onlinePayments/onlinePayment.service', () => ({
  payUrlIfPayable: jest.fn(), payableBalance: jest.fn(),
}));

const { Tenant, Sale } = require('../models');
const { deliverWhatsApp } = require('../services/whatsappDelivery');
const payments = require('../services/onlinePayments/onlinePayment.service');
const { autoSendSaleDocument, sendSaleDocument } = require('../services/sales/saleWhatsApp.service');

const TENANT = {
  id: 't1', company_name: 'Taller', business_config: {
    whatsapp_auto_send_documents: true,
    whatsapp_templates: { sale_document: { name: 'doc' }, sale_payment_link: { name: 'pago' } },
  },
};
const sale = (over = {}) => ({
  id: 's1', tenant_id: 't1', document_type: 'factura', total_amount: 50000, sale_number: 'FV-1', dian_invoice_number: 'ZM100',
  share_token: 'tok', customer_id: 'c1', customer: { tax_id: '900123456', mobile: '3001234567' }, update: jest.fn(), ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  Tenant.findByPk.mockResolvedValue(TENANT);
  Sale.update.mockResolvedValue([1]);
  deliverWhatsApp.mockResolvedValue({ channel: 'cloud_api' });
  payments.payUrlIfPayable.mockResolvedValue(null);
});

test('apagado: no envía nada', async () => {
  Tenant.findByPk.mockResolvedValue({ ...TENANT, business_config: {} });
  expect(await autoSendSaleDocument('t1', 's1')).toEqual({ skipped: 'disabled' });
  expect(deliverWhatsApp).not.toHaveBeenCalled();
});

test('CONSUMIDOR FINAL no recibe el envío automático', async () => {
  Sale.findOne.mockResolvedValue(sale({ customer: { tax_id: '222222222222', mobile: '3001234567' } }));
  expect(await autoSendSaleDocument('t1', 's1')).toEqual({ skipped: 'consumidor_final' });
});

test('ya enviada (la DIAN reintentó la aceptación): no repite', async () => {
  Sale.findOne.mockResolvedValue(sale());
  Sale.update.mockResolvedValueOnce([0]);
  expect(await autoSendSaleDocument('t1', 's1')).toEqual({ skipped: 'already_sent' });
  expect(deliverWhatsApp).not.toHaveBeenCalled();
});

test('envía sin caer a wa.me, con el número DIAN', async () => {
  Sale.findOne.mockResolvedValue(sale());
  expect(await autoSendSaleDocument('t1', 's1')).toEqual({ sent: true });
  const call = deliverWhatsApp.mock.calls[0][0];
  expect(call.allowWaLink).toBe(false);
  expect(call.template).toMatchObject({ event: 'sale_document', values: ['Ana', 'Factura', 'ZM100', '$50.000'], token: 'tok' });
});

test('con saldo y pago en línea usa la plantilla del enlace de pago', async () => {
  Sale.findOne.mockResolvedValue(sale());
  payments.payUrlIfPayable.mockResolvedValue('https://app/pagar/tok');
  payments.payableBalance.mockResolvedValue({ amount: 30000 });
  await sendSaleDocument({ tenantId: 't1', saleId: 's1' });
  const call = deliverWhatsApp.mock.calls[0][0];
  expect(call.template).toMatchObject({ event: 'sale_payment_link', values: ['Ana', 'ZM100', '$30.000'] });
  expect(call.body).toMatch(/Paga en línea/);
});

test('si falla, queda el motivo en la venta', async () => {
  Sale.findOne.mockResolvedValue(sale());
  deliverWhatsApp.mockRejectedValue(Object.assign(new Error('x'), { fallbackDetail: '(#131042) payment issue' }));
  expect(await autoSendSaleDocument('t1', 's1')).toEqual({ sent: false, error: '(#131042) payment issue' });
  expect(Sale.update).toHaveBeenLastCalledWith({ wa_auto_error: '(#131042) payment issue' }, { where: { id: 's1', tenant_id: 't1' } });
});
