// Consumo de WhatsApp: medición, precio y cobro en la facturación recurrente.
jest.mock('../config/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../config/database', () => ({
  sequelize: { query: jest.fn(), transaction: jest.fn((fn) => fn({})) },
}));
jest.mock('../services/billing/billingAccess.service', () => ({ getConfig: jest.fn() }));
jest.mock('../models', () => ({
  Tenant: { findOne: jest.fn(), findByPk: jest.fn() },
  RecurringInvoiceRun: { findOrCreate: jest.fn() },
  Sale: { findByPk: jest.fn() },
  User: { findOne: jest.fn() },
  Product: { findAll: jest.fn() },
}));
jest.mock('../controllers/sales/sales.controller', () => ({ create: jest.fn(), confirm: jest.fn() }));

const { sequelize } = require('../config/database');
const billing = require('../services/billing/billingAccess.service');
const models = require('../models');
const salesController = require('../controllers/sales/sales.controller');
const waUsage = require('../services/billing/waUsage.service');
const recurring = require('../services/sales/recurringInvoices.service');

const BILLER = 'biller-1';
const CLIENT = 'client-1';

beforeEach(() => {
  jest.clearAllMocks();
  billing.getConfig.mockResolvedValue({
    billing_tenant_id: BILLER,
    wa_usage: { rates: { utility: 15, marketing: 120 }, products: { utility: 'p-util', marketing: 'p-mkt' } },
  });
});

describe('medición y precio', () => {
  test('categorías de Meta → las nuestras', () => {
    expect(waUsage.normalizeCategory('marketing_lite')).toBe('marketing');
    expect(waUsage.normalizeCategory('authentication_international')).toBe('authentication');
    expect(waUsage.normalizeCategory('UTILITY')).toBe('utility');
    expect(waUsage.normalizeCategory('referral_conversion')).toBe('utility');
  });

  test('el día es el de Colombia (UTC-5)', () => {
    // 2026-12-01 03:00 UTC = 2026-11-30 22:00 en Colombia
    expect(waUsage.coDayOf(String(Date.UTC(2026, 11, 1, 3) / 1000))).toBe('2026-11-30');
  });

  test('precio por categoría, sin líneas en cero', () => {
    const r = waUsage.priceUsage({ utility: 320, marketing: 10, service: 0 }, { utility: 15, marketing: 120, service: 15 });
    expect(r.lines.map((l) => [l.category, l.messages, l.amount])).toEqual([['utility', 320, 4800], ['marketing', 10, 1200]]);
    expect(r.total).toBe(6000);
    expect(r.messages).toBe(330);
  });

  test('configuración: tarifas por defecto y las guardadas encima', () => {
    const cfg = waUsage.mergeConfig({ rates: { marketing: 150 } });
    expect(cfg.rates).toMatchObject({ utility: 15, marketing: 150, authentication: 15, service: 15 });
    expect(cfg.min_margin_pct).toBe(40);
  });

  test('cada mensaje cobrado suma 1 en el consumo abierto del día', async () => {
    await waUsage.recordBillable({ tenantId: CLIENT, phoneNumberId: 'PN1', category: 'utility', at: String(Date.UTC(2026, 11, 2, 15) / 1000) });
    const [sql, opts] = sequelize.query.mock.calls[0];
    expect(sql).toMatch(/ON CONFLICT \(tenant_id, phone_number_id, day, category\) WHERE billing_id IS NULL/);
    expect(opts.replacements).toEqual({ tenantId: CLIENT, phone: 'PN1', day: '2026-12-02', category: 'utility' });
  });

  test('nota de la factura', () => {
    const note = waUsage.usageNote({ usage_from: '2026-11-01', usage_to: '2026-11-30', lines: [{ label: 'Utilidad', messages: 320 }] });
    expect(note).toBe('Consumo de WhatsApp del 01/11/2026 al 30/11/2026: 320 utilidad.');
  });
});

describe('claimUsage', () => {
  test('sin consumo pendiente no crea nada', async () => {
    sequelize.query.mockResolvedValueOnce([]);
    expect(await waUsage.claimUsage({ tenantId: CLIENT, billingTenantId: BILLER, usageTo: '2026-11-30' })).toBeNull();
    expect(sequelize.query).toHaveBeenCalledTimes(1);
  });

  test('falta el producto de una categoría: error claro y nada se reserva', async () => {
    billing.getConfig.mockResolvedValue({ billing_tenant_id: BILLER, wa_usage: { products: { utility: 'p-util' } } });
    sequelize.query.mockResolvedValueOnce([{ category: 'marketing', messages: 5, first_day: '2026-11-03' }]);
    await expect(waUsage.claimUsage({ tenantId: CLIENT, billingTenantId: BILLER, usageTo: '2026-11-30' }))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/Marketing/) });
    expect(sequelize.query).toHaveBeenCalledTimes(1);
  });

  test('reserva el consumo hasta la fecha y arma las líneas', async () => {
    sequelize.query
      .mockResolvedValueOnce([
        { category: 'utility', messages: 300, first_day: '2026-11-02' },
        { category: 'marketing', messages: 4, first_day: '2026-11-10' },
      ])
      .mockResolvedValueOnce([{ id: 'bill-1' }])
      .mockResolvedValueOnce([]);
    const claim = await waUsage.claimUsage({ tenantId: CLIENT, billingTenantId: BILLER, usageTo: '2026-11-30' });
    expect(claim).toMatchObject({ id: 'bill-1', total: 4980, messages: 304, usage_from: '2026-11-02', usage_to: '2026-11-30' });
    expect(waUsage.saleItemsForClaim(claim)).toEqual([
      { product_id: 'p-util', item_type: 'service', quantity: 300, unit_price: 15, discount_percentage: 0 },
      { product_id: 'p-mkt', item_type: 'service', quantity: 4, unit_price: 120, discount_percentage: 0 },
    ]);
    const [markSql, markOpts] = sequelize.query.mock.calls[2];
    expect(markSql).toMatch(/SET billing_id = :id/);
    expect(markOpts.replacements).toEqual({ id: 'bill-1', tenantId: CLIENT, usageTo: '2026-11-30' });
  });
});

describe('facturación recurrente con consumo', () => {
  const run = () => ({ status: 'processing', sale_id: null, update: jest.fn(function (v) { Object.assign(this, v); }) });
  const contract = (mode, items = [{ product_id: 'p-plan', quantity: 1, unit_price: 100000 }]) => ({
    id: 'c1', customer_id: 'cust-1', name: 'Plan', items, frequency_months: 1, credit_days: 30, wa_usage_mode: mode, notes: null,
  });

  beforeEach(() => {
    models.User.findOne.mockResolvedValue({ id: 'u1', role: 'admin' });
    models.Tenant.findOne.mockResolvedValue({ id: CLIENT, company_name: 'Taller B' });
    models.Product.findAll.mockResolvedValue([{ id: 'p-plan', product_type: 'service' }]);
  });

  test('día anterior al período', () => {
    expect(recurring.dayBefore('2026-12-01')).toBe('2026-11-30');
  });

  test('"solo consumo" sin consumo: no factura y queda omitido', async () => {
    const r = run();
    models.RecurringInvoiceRun.findOrCreate.mockResolvedValue([r]);
    sequelize.query.mockResolvedValueOnce([]); // nada pendiente
    const out = await recurring.issuePeriod(BILLER, contract('only', []), '2026-12-01');
    expect(out.status).toBe('skipped');
    expect(r.status).toBe('skipped');
    expect(salesController.create).not.toHaveBeenCalled();
  });

  test('"incluir": suma las líneas del consumo y lo liga a la venta', async () => {
    const r = run();
    models.RecurringInvoiceRun.findOrCreate.mockResolvedValue([r]);
    sequelize.query
      .mockResolvedValueOnce([{ category: 'utility', messages: 100, first_day: '2026-11-05' }])
      .mockResolvedValueOnce([{ id: 'bill-2' }])
      .mockResolvedValueOnce([]) // marcar filas
      .mockResolvedValueOnce([]); // attachSale
    salesController.create.mockImplementation((req, res) => res.json({ success: true, data: { id: 'sale-9' } }));
    salesController.confirm.mockImplementation((req, res) => res.json({ success: true }));

    const out = await recurring.issuePeriod(BILLER, contract('include'), '2026-12-01');
    expect(out).toEqual({ status: 'issued', sale_id: 'sale-9' });
    const body = salesController.create.mock.calls[0][0].body;
    expect(body.items.map((i) => i.product_id)).toEqual(['p-plan', 'p-util']);
    expect(body.notes).toMatch(/Consumo de WhatsApp del 05\/11\/2026 al 30\/11\/2026: 100 utilidad/);
    expect(sequelize.query.mock.calls[3][1].replacements).toEqual({ id: 'bill-2', saleId: 'sale-9' });
  });

  test('si la venta no se crea, el consumo vuelve a quedar sin facturar', async () => {
    const r = run();
    models.RecurringInvoiceRun.findOrCreate.mockResolvedValue([r]);
    sequelize.query
      .mockResolvedValueOnce([{ category: 'utility', messages: 100, first_day: '2026-11-05' }])
      .mockResolvedValueOnce([{ id: 'bill-3' }])
      .mockResolvedValue([]);
    salesController.create.mockImplementation((req, res) => res.status(400).json({ success: false, message: 'Cliente sin ciudad' }));

    const out = await recurring.issuePeriod(BILLER, contract('include'), '2026-12-01');
    expect(out).toMatchObject({ status: 'failed', message: 'Cliente sin ciudad' });
    const release = sequelize.query.mock.calls.find(([sql]) => /DELETE FROM public.wa_usage_daily WHERE billing_id = :id/.test(sql));
    expect(release[1].replacements).toEqual({ id: 'bill-3' });
  });

  test('el consumo solo se cobra desde la empresa que factura Pitbox', async () => {
    const r = run();
    models.RecurringInvoiceRun.findOrCreate.mockResolvedValue([r]);
    const out = await recurring.issuePeriod('otra-empresa', contract('include'), '2026-12-01');
    expect(out).toMatchObject({ status: 'failed', message: expect.stringMatching(/empresa que cobra Pitbox/) });
    expect(salesController.create).not.toHaveBeenCalled();
  });
});
