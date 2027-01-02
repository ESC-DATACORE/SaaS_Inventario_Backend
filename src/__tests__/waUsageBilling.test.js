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
    sequelize.query.mockResolvedValueOnce([]).mockResolvedValueOnce([]); // Meta, Nexa
    expect(await waUsage.claimUsage({ tenantId: CLIENT, billingTenantId: BILLER, usageTo: '2026-11-30' })).toBeNull();
    expect(sequelize.query).toHaveBeenCalledTimes(2);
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
      .mockResolvedValueOnce([]) // Nexa: nada
      .mockResolvedValueOnce([{ id: 'bill-1' }])
      .mockResolvedValueOnce([]);
    const claim = await waUsage.claimUsage({ tenantId: CLIENT, billingTenantId: BILLER, usageTo: '2026-11-30' });
    expect(claim).toMatchObject({ id: 'bill-1', total: 4980, messages: 304, usage_from: '2026-11-02', usage_to: '2026-11-30' });
    expect(waUsage.saleItemsForClaim(claim)).toEqual([
      { product_id: 'p-util', item_type: 'service', quantity: 300, unit_price: 15, discount_percentage: 0 },
      { product_id: 'p-mkt', item_type: 'service', quantity: 4, unit_price: 120, discount_percentage: 0 },
    ]);
    const [markSql, markOpts] = sequelize.query.mock.calls[3];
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
    sequelize.query.mockResolvedValueOnce([]).mockResolvedValueOnce([]); // nada pendiente (Meta, Nexa)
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
      .mockResolvedValueOnce([]) // Nexa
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
    expect(sequelize.query.mock.calls[4][1].replacements).toEqual({ id: 'bill-2', saleId: 'sale-9' });
  });

  test('si la venta no se crea, el consumo vuelve a quedar sin facturar', async () => {
    const r = run();
    models.RecurringInvoiceRun.findOrCreate.mockResolvedValue([r]);
    sequelize.query
      .mockResolvedValueOnce([{ category: 'utility', messages: 100, first_day: '2026-11-05' }])
      .mockResolvedValueOnce([]) // Nexa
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

describe('Nexa en WhatsApp: paquete + adicionales', () => {
  const plan = { package_price: 60000, included: 300, excess_rate: 250 };

  test('primer corte del mes: paquete + lo que pase de lo incluido', () => {
    const lines = waUsage.nexaLines([{ month: '2026-12', pending: 320, billed: 0 }], plan);
    expect(lines.map((l) => [l.category, l.messages, l.amount])).toEqual([['nexa_package', 1, 60000], ['nexa_extra', 20, 5000]]);
  });

  test('dentro de lo incluido: solo el paquete', () => {
    const lines = waUsage.nexaLines([{ month: '2026-12', pending: 40, billed: 0 }], plan);
    expect(lines.map((l) => l.category)).toEqual(['nexa_package']);
  });

  test('segundo corte del mismo mes: sin paquete otra vez y lo incluido se descuenta una sola vez', () => {
    // Ya se facturaron 250 (paquete cobrado); ahora llegan 100 más: 50 dentro, 50 adicionales.
    const lines = waUsage.nexaLines([{ month: '2026-12', pending: 100, billed: 250 }], plan);
    expect(lines.map((l) => [l.category, l.messages, l.amount])).toEqual([['nexa_extra', 50, 12500]]);
    // Ya pasado de lo incluido antes: todo es adicional.
    expect(waUsage.nexaLines([{ month: '2026-12', pending: 10, billed: 320 }], plan).map((l) => l.messages)).toEqual([10]);
    // Aún dentro de lo incluido: nada que cobrar.
    expect(waUsage.nexaLines([{ month: '2026-12', pending: 10, billed: 100 }], plan)).toEqual([]);
  });

  test('varios meses en un corte: un paquete por mes, en orden', () => {
    const lines = waUsage.nexaLines([
      { month: '2026-12', pending: 5, billed: 0 },
      { month: '2026-11', pending: 310, billed: 0 },
    ], plan);
    expect(lines.map((l) => [l.month, l.category, l.messages])).toEqual([
      ['2026-11', 'nexa_package', 1], ['2026-11', 'nexa_extra', 10], ['2026-12', 'nexa_package', 1],
    ]);
  });

  test('plan propio de la empresa encima del general', () => {
    const cfg = waUsage.mergeConfig({ nexa: { package_price: 50000, tenants: { [CLIENT]: { allowed: true, included: 1000 } } } });
    expect(waUsage.nexaPlanFor(cfg, CLIENT)).toMatchObject({ allowed: true, package_price: 50000, included: 1000, excess_rate: 250, custom: true });
    expect(waUsage.nexaPlanFor(cfg, 'otra')).toMatchObject({ allowed: false, included: 300, custom: false });
  });

  test('cada conversación atendida suma 1 en la categoría nexa (no se vuelve "utilidad")', async () => {
    await waUsage.recordNexaConversation({ tenantId: CLIENT, at: '2026-12-02T15:00:00Z' });
    expect(sequelize.query.mock.calls[0][1].replacements).toMatchObject({ tenantId: CLIENT, category: 'nexa', day: '2026-12-02' });
  });

  test('claimUsage cobra Nexa con sus productos y lo anota en la factura', async () => {
    billing.getConfig.mockResolvedValue({
      billing_tenant_id: BILLER,
      wa_usage: { products: {}, nexa: { product_package: 'p-nexa', product_excess: 'p-nexa-extra', tenants: { [CLIENT]: { allowed: true } } } },
    });
    sequelize.query
      .mockResolvedValueOnce([]) // Meta: nada
      .mockResolvedValueOnce([{ month: '2026-11', pending: 305, billed: 0, first_day: '2026-11-03' }])
      .mockResolvedValueOnce([{ id: 'bill-n' }])
      .mockResolvedValueOnce([]);
    const claim = await waUsage.claimUsage({ tenantId: CLIENT, billingTenantId: BILLER, usageTo: '2026-11-30' });
    expect(claim).toMatchObject({ id: 'bill-n', total: 61250, nexa_conversations: 305, usage_from: '2026-11-03' });
    expect(waUsage.saleItemsForClaim(claim)).toEqual([
      { product_id: 'p-nexa', item_type: 'service', quantity: 1, unit_price: 60000, discount_percentage: 0 },
      { product_id: 'p-nexa-extra', item_type: 'service', quantity: 5, unit_price: 250, discount_percentage: 0 },
    ]);
    expect(waUsage.usageNote(claim)).toBe('Nexa en WhatsApp: 305 conversaciones atendidas hasta el 30/11/2026 (paquete 11/2026, 5 adicionales en 11/2026).');
  });

  test('sin producto de Nexa: error claro y nada se reserva', async () => {
    sequelize.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ month: '2026-11', pending: 10, billed: 0, first_day: '2026-11-03' }]);
    await expect(waUsage.claimUsage({ tenantId: CLIENT, billingTenantId: BILLER, usageTo: '2026-11-30' }))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/Nexa/) });
    expect(sequelize.query).toHaveBeenCalledTimes(2);
  });

  test('"solo consumo" con Nexa dentro del paquete ya cobrado: se cuenta y no se factura', async () => {
    const r = { status: 'processing', sale_id: null, update: jest.fn(function (v) { Object.assign(this, v); }) };
    models.RecurringInvoiceRun.findOrCreate.mockResolvedValue([r]);
    models.User.findOne.mockResolvedValue({ id: 'u1', role: 'admin' });
    models.Tenant.findOne.mockResolvedValue({ id: CLIENT, company_name: 'Taller B' });
    billing.getConfig.mockResolvedValue({
      billing_tenant_id: BILLER,
      wa_usage: { products: {}, nexa: { product_package: 'p-nexa' } },
    });
    sequelize.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ month: '2026-11', pending: 20, billed: 100, first_day: '2026-11-20' }])
      .mockResolvedValueOnce([{ id: 'bill-z' }])
      .mockResolvedValueOnce([]);
    const out = await recurring.issuePeriod(BILLER, {
      id: 'c2', customer_id: 'cust-1', name: 'Consumo', items: [], frequency_months: 1, credit_days: 30, wa_usage_mode: 'only', notes: null,
    }, '2026-12-01');
    expect(out.status).toBe('skipped');
    expect(salesController.create).not.toHaveBeenCalled();
    expect(sequelize.query.mock.calls.some(([sql]) => /DELETE FROM public.wa_usage_daily/.test(sql))).toBe(false);
  });
});
