// Nexa como agente de ventas por WhatsApp: prospectos, cotización en borrador,
// marcas del chat y seguimiento único cuando el cliente deja de responder.
jest.mock('../config/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/billing/waUsage.service', () => ({
  nexaPlan: jest.fn(async () => ({ allowed: true })),
  recordNexaConversation: jest.fn(async () => {}),
}));
jest.mock('../services/ai/aiClient', () => ({ chatCompletion: jest.fn() }));
jest.mock('../services/whatsappCloud.service', () => ({
  sendTextFromTenant: jest.fn(async () => ({})),
  isDemoMode: jest.fn(async () => false),
}));
jest.mock('../services/whatsappNotifications.socket', () => ({ emitWaTenant: jest.fn() }));
jest.mock('../utils/crmPipelineStages', () => ({
  loadStageMap: jest.fn(async () => ({})),
  keysByType: jest.fn(() => ['lead', 'contacted']),
  resolveEntryStageKey: jest.fn(() => 'lead'),
}));
jest.mock('../services/crmAutomationEngine', () => ({ applyOpportunityCreatedRules: jest.fn(async () => {}) }));
jest.mock('../controllers/sales/sales.controller', () => ({ create: jest.fn() }));
jest.mock('../services/ai/callControllerAsTool', () => ({ callControllerAsTool: jest.fn() }));
jest.mock('../models', () => ({
  Tenant: { findByPk: jest.fn() },
  WaConversation: { findOne: jest.fn(), update: jest.fn(async () => [1]) },
  WaMessage: { findAll: jest.fn(async () => []), findOne: jest.fn() },
  Customer: { findAll: jest.fn(async () => []), findOne: jest.fn(async () => null), create: jest.fn(async (v) => ({ id: 'newcus', ...v })) },
  Opportunity: { findOne: jest.fn(async () => null), create: jest.fn(async (v) => ({ id: 'deal1', ...v })) },
  CustomerInteraction: { create: jest.fn(async () => ({})) },
  Product: { findAll: jest.fn(async () => []) },
  User: { findOne: jest.fn(async () => ({ id: 'u1', role: 'admin' })) },
  Branch: { findAll: jest.fn(async () => []) },
}));

const models = require('../models');
const { callControllerAsTool } = require('../services/ai/callControllerAsTool');
const { chatCompletion } = require('../services/ai/aiClient');
const waCloud = require('../services/whatsappCloud.service');
const { emitWaTenant } = require('../services/whatsappNotifications.socket');
const sales = require('../services/ai/nexaWhatsApp/salesTools');
const nexa = require('../services/ai/nexaWhatsApp');

const TENANT = 't1';
const SETTINGS = { enabled: true, mode: 'all', sales_mode: true, lead_owner_user_id: 'owner1', followup_enabled: true, followup_hours: 3 };

function makeConv(extra = {}) {
  const conv = { id: 'c1', tenant_id: TENANT, wa_contact_phone: '573001112233', wa_contact_name: 'Ana', customer_id: null, marks: [], internal_note: null, ...extra };
  conv.update = jest.fn(async (v) => Object.assign(conv, v));
  return conv;
}
const makeCtx = (extra = {}) => ({ tenantId: TENANT, conv: makeConv(), customerIds: [], settings: SETTINGS, ...extra });

beforeEach(() => {
  jest.clearAllMocks();
  models.Tenant.findByPk.mockResolvedValue({ id: TENANT, company_name: 'Taller Uno', schema_name: null, business_config: { nexa_whatsapp: SETTINGS } });
});

describe('utilidades', () => {
  test('parte el nombre y el celular colombiano', () => {
    expect(sales.splitName('Ana')).toEqual({ first_name: 'Ana', last_name: '' });
    expect(sales.splitName('Ana María Gómez Ruiz')).toEqual({ first_name: 'Ana María', last_name: 'Gómez Ruiz' });
    expect(sales.phoneFields('+57 300 111 2233')).toEqual({ phone: '3001112233', mobile: '3001112233', mobile_country_code: '57' });
  });

  test('sin modo ventas no ofrece las herramientas de venta', () => {
    const names = (s) => nexa.toolsFor(s).definitions.map((d) => d.function.name);
    expect(names({ sales_mode: false })).not.toContain('registrar_prospecto');
    expect(names({ sales_mode: true })).toEqual(expect.arrayContaining(['registrar_prospecto', 'armar_cotizacion']));
  });
});

describe('registrar_prospecto', () => {
  test('número nuevo: crea el prospecto con el celular del chat, liga el chat y abre el negocio', async () => {
    const ctx = makeCtx();
    const r = await sales.TOOL_EXECUTORS.registrar_prospecto({ nombre: 'Ana Gómez', necesidad: 'Kit de arrastre', correo: 'ANA@x.co', valor_estimado: 180000 }, ctx);
    expect(r).toMatchObject({ success: true, cliente_nuevo: true, negocio_nuevo: true });
    expect(models.Customer.create).toHaveBeenCalledWith(expect.objectContaining({
      tenant_id: TENANT, first_name: 'Ana', last_name: 'Gómez', mobile: '3001112233', email: 'ana@x.co', lifecycle_stage: 'prospecto', tax_id: null,
    }));
    expect(ctx.conv.update).toHaveBeenCalledWith({ customer_id: 'newcus' });
    expect(models.Opportunity.create).toHaveBeenCalledWith(expect.objectContaining({
      customer_id: 'newcus', source: 'whatsapp', stage: 'lead', owner_user_id: 'owner1', expected_value: 180000,
    }));
    expect(ctx.salesEvent[0].kind).toBe('lead');
    expect(ctx.markLead).toBe(true);
  });

  test('documento de otro cliente: NO liga el chat a ese cliente y deja la nota', async () => {
    models.Customer.findOne.mockResolvedValueOnce({ id: 'otro' });
    const ctx = makeCtx();
    await sales.TOOL_EXECUTORS.registrar_prospecto({ nombre: 'Ana', necesidad: 'llantas', documento: '1.020.304' }, ctx);
    expect(models.Customer.create).toHaveBeenCalledWith(expect.objectContaining({ tax_id: null }));
    expect(ctx.customerIds).toEqual(['newcus']);
    expect(models.CustomerInteraction.create.mock.calls[0][0].summary).toMatch(/1020304 ya está registrado/);
  });

  test('cliente conocido con negocio abierto: no crea cliente ni negocio repetido', async () => {
    models.Opportunity.findOne.mockResolvedValueOnce({ id: 'deal0', expected_value: 0, update: jest.fn() });
    const ctx = makeCtx({ customerIds: ['cus1'] });
    const r = await sales.TOOL_EXECUTORS.registrar_prospecto({ nombre: 'Ana', necesidad: 'frenos' }, ctx);
    expect(r).toMatchObject({ cliente_nuevo: false, negocio_nuevo: false });
    expect(models.Customer.create).not.toHaveBeenCalled();
    expect(models.Opportunity.create).not.toHaveBeenCalled();
  });

  test('sin nombre no registra', async () => {
    const r = await sales.TOOL_EXECUTORS.registrar_prospecto({ nombre: ' ', necesidad: 'x' }, makeCtx());
    expect(r.success).toBe(false);
    expect(models.Customer.create).not.toHaveBeenCalled();
  });
});

describe('armar_cotizacion', () => {
  test('sin cliente pide registrarlo primero', async () => {
    const r = await sales.TOOL_EXECUTORS.armar_cotizacion({ productos: [{ codigo: 'A1', cantidad: 1 }] }, makeCtx());
    expect(r.success).toBe(false);
    expect(callControllerAsTool).not.toHaveBeenCalled();
  });

  test('borrador de cotización con el precio del producto, a nombre del asesor y ligada al negocio', async () => {
    models.Product.findAll.mockResolvedValueOnce([{ id: 'p1', sku: 'A1', name: 'Kit', sale_price: null, base_price: 90000, product_type: 'product', is_labor: false }]);
    models.Opportunity.findOne.mockResolvedValueOnce({ id: 'deal1', owner_user_id: 'owner1' });
    callControllerAsTool.mockResolvedValueOnce({ success: true, data: { sale_number: 'COT-000010' } });
    const ctx = makeCtx({ customerIds: ['cus1'] });
    const r = await sales.TOOL_EXECUTORS.armar_cotizacion({ productos: [{ codigo: 'A1', cantidad: 2 }, { codigo: 'ZZ', cantidad: 1 }], nota: 'urgente' }, ctx);
    expect(r).toMatchObject({ success: true, cotizacion: 'COT-000010', productos_incluidos: 1, no_encontrados: ['ZZ'] });
    const [, baseReq, { body }] = callControllerAsTool.mock.calls[0];
    expect(baseReq).toMatchObject({ tenant_id: TENANT, user: { id: 'u1' } });
    expect(body).toMatchObject({ customer_id: 'cus1', document_type: 'cotizacion', opportunity_id: 'deal1' });
    expect(body.items).toEqual([expect.objectContaining({ product_id: 'p1', quantity: 2, unit_price: 90000, item_type: 'product' })]);
    expect(ctx.salesEvent[0]).toMatchObject({ kind: 'quote' });
  });

  test('códigos que no existen: no crea nada', async () => {
    const r = await sales.TOOL_EXECUTORS.armar_cotizacion({ productos: [{ codigo: 'NOPE', cantidad: 1 }] }, makeCtx({ customerIds: ['cus1'] }));
    expect(r.success).toBe(false);
    expect(callControllerAsTool).not.toHaveBeenCalled();
  });
});

describe('seguimiento', () => {
  const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000);
  const setup = (convExtra, lastMsg) => {
    models.WaConversation.findOne.mockResolvedValue(makeConv({ marks: ['nexa_lead'], last_inbound_at: hoursAgo(4), ai_followup_at: null, ...convExtra }));
    // La consulta trae los más nuevos primero.
    models.WaMessage.findAll.mockResolvedValue([{ direction: 'out', source: 'nexa', body: 'Vale...', created_at: hoursAgo(3.5), ...lastMsg }, { direction: 'in', body: 'cuánto vale', created_at: hoursAgo(4) }]);
    models.WaMessage.findOne.mockResolvedValue(null);
  };

  test('el cliente dejó de responder a Nexa: envía un solo mensaje', async () => {
    setup();
    chatCompletion.mockResolvedValueOnce({ content: '¿Pudiste revisar el kit?' });
    const r = await nexa.sendFollowup(TENANT, 'c1');
    expect(r).toEqual({ sent: true });
    expect(models.WaConversation.update).toHaveBeenCalledWith({ ai_followup_at: expect.any(Date) }, expect.anything());
  });

  test('no escribe si el último mensaje es de un asesor, si no es chat de venta o si se cerró la ventana', async () => {
    setup({}, { source: 'app' });
    expect(await nexa.sendFollowup(TENANT, 'c1')).toEqual({ skipped: 'not_waiting' });
    setup({ marks: [] });
    expect(await nexa.sendFollowup(TENANT, 'c1')).toEqual({ skipped: 'not_sales' });
    setup({ last_inbound_at: hoursAgo(23.5) });
    expect(await nexa.sendFollowup(TENANT, 'c1')).toEqual({ skipped: 'window' });
    setup({ ai_followup_at: hoursAgo(1) });
    expect(await nexa.sendFollowup(TENANT, 'c1')).toEqual({ skipped: 'already' });
    expect(waCloud.sendTextFromTenant).not.toHaveBeenCalled();
  });

  test('otra réplica ya lo reclamó: no envía', async () => {
    setup();
    models.WaConversation.update.mockResolvedValueOnce([0]);
    expect(await nexa.sendFollowup(TENANT, 'c1')).toEqual({ skipped: 'claimed' });
    expect(waCloud.sendTextFromTenant).not.toHaveBeenCalled();
  });
});

describe('marcas y avisos del chat', () => {
  test('cotización: marca el chat, prioridad alta, nota interna y aviso al equipo', async () => {
    const conv = makeConv({ marks: ['vip'] });
    await nexa.applySalesEvents(TENANT, conv, { salesEvent: [{ kind: 'quote', text: 'Cotización COT-1 en borrador' }], markLead: true, customerIds: ['cus1'] });
    expect(conv.marks).toEqual(['vip', 'nexa_lead', 'quote_pending']);
    expect(conv.priority).toBe('high');
    expect(conv.internal_note).toMatch(/Cotización COT-1 en borrador/);
    expect(emitWaTenant).toHaveBeenCalledWith(TENANT, 'wa:nexa-handoff', expect.objectContaining({ kind: 'quote' }));
  });
});
