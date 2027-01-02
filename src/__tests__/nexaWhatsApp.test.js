// Nexa atendiendo clientes por WhatsApp: configuración, estado por conversación,
// consultas limitadas al cliente del número y el ciclo de respuesta.
jest.mock('../config/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/billing/waUsage.service', () => ({
  nexaPlan: jest.fn(async () => ({ allowed: true, package_price: 60000, included: 300, excess_rate: 250 })),
  recordNexaConversation: jest.fn(async () => {}),
}));
jest.mock('../services/ai/aiClient', () => ({ chatCompletion: jest.fn() }));
jest.mock('../services/whatsappCloud.service', () => ({
  sendTextFromTenant: jest.fn(async () => ({})),
  isDemoMode: jest.fn(async () => false),
}));
jest.mock('../services/whatsappNotifications.socket', () => ({ emitWaTenant: jest.fn() }));
jest.mock('../utils/publicBaseUrl', () => ({ frontendBaseUrl: () => 'https://app.test', backendBaseUrl: () => 'https://api.test' }));
jest.mock('../services/onlinePayments/onlinePayment.service', () => ({ payUrlIfPayable: jest.fn(async () => 'https://app.test/pagar/tok') }));
jest.mock('../models', () => ({
  Tenant: { findByPk: jest.fn() },
  WaConversation: { findOne: jest.fn(), update: jest.fn(async () => [1]) },
  WaMessage: { findAll: jest.fn(), findOne: jest.fn() },
  Customer: { findAll: jest.fn(async () => []), findOne: jest.fn(async () => null) },
  Branch: { findAll: jest.fn(async () => []) },
  WorkOrder: { findAll: jest.fn(async () => []) },
  Vehicle: { findAll: jest.fn(async () => []), update: jest.fn() },
  Sale: { findAll: jest.fn(async () => []) },
  Product: { findAll: jest.fn(async () => []) },
}));

const models = require('../models');
const { chatCompletion } = require('../services/ai/aiClient');
const waCloud = require('../services/whatsappCloud.service');
const waUsage = require('../services/billing/waUsage.service');
const nexa = require('../services/ai/nexaWhatsApp');
const tools = require('../services/ai/nexaWhatsApp/customerTools');

const TENANT = 't1';
const SETTINGS = { enabled: true, mode: 'all', business_info: 'Lunes a sábado 8 a 6', share_prices: false, max_replies_per_day: 12, monthly_cap: 0, pause_hours: 12 };

function makeConv(extra = {}) {
  const conv = {
    id: 'c1', tenant_id: TENANT, wa_contact_phone: '573001112233', wa_contact_name: 'Ana', customer_id: null,
    ai_enabled: false, ai_pause_reason: null, ai_paused_until: null, ai_replies_day: null, ai_replies_count: 0,
    ai_billed_day: null, marks: [], internal_note: null, ...extra,
  };
  conv.update = jest.fn(async (v) => Object.assign(conv, v));
  conv.reload = jest.fn(async () => conv);
  return conv;
}

beforeEach(() => {
  jest.clearAllMocks();
  models.Tenant.findByPk.mockResolvedValue({ id: TENANT, company_name: 'Taller Uno', schema_name: null, business_config: { nexa_whatsapp: SETTINGS } });
});

describe('configuración y estado', () => {
  test('por defecto apagada, atiende todas, sin precios', () => {
    expect(nexa.mergeSettings(undefined)).toEqual({
      enabled: false, mode: 'all', business_info: '', share_prices: false, max_replies_per_day: 12, monthly_cap: 0, pause_hours: 12,
      sales_mode: true, lead_owner_user_id: null, followup_enabled: true, followup_hours: 3,
    });
  });

  test('modo "todas": activa salvo que se apague en esa conversación', () => {
    const s = { ...SETTINGS, mode: 'all' };
    expect(nexa.conversationActive(s, makeConv())).toBe(true);
    expect(nexa.conversationActive(s, makeConv({ ai_pause_reason: 'off' }))).toBe(false);
    expect(nexa.conversationActive({ ...s, enabled: false }, makeConv())).toBe(false);
  });

  test('modo "manual": solo las que se prendan', () => {
    const s = { ...SETTINGS, mode: 'manual' };
    expect(nexa.conversationActive(s, makeConv())).toBe(false);
    expect(nexa.conversationActive(s, makeConv({ ai_enabled: true }))).toBe(true);
  });

  test('estado para la bandeja con pausa vigente', () => {
    const until = new Date(Date.now() + 3600 * 1000);
    const st = nexa.conversationState(SETTINGS, makeConv({ ai_paused_until: until, ai_pause_reason: 'human' }));
    expect(st).toMatchObject({ available: true, active: true, paused: true, pause_reason: 'human' });
    expect(nexa.conversationState(SETTINGS, makeConv({ ai_paused_until: new Date(Date.now() - 1000) })).paused).toBe(false);
  });

  test('historial: cliente = user; asesor marcado; Nexa tal cual', () => {
    const t = nexa.transcript([
      { direction: 'in', type: 'text', body: 'Hola' },
      { direction: 'out', source: 'api', body: 'Buenas' },
      { direction: 'out', source: 'nexa', body: 'Te ayudo' },
      { direction: 'in', type: 'audio', body: null },
    ]);
    expect(t).toEqual([
      { role: 'user', content: 'Hola' },
      { role: 'assistant', content: '[Respuesta de un asesor de la empresa] Buenas' },
      { role: 'assistant', content: 'Te ayudo' },
      { role: 'user', content: '[El cliente envió: audio] [audio]' },
    ]);
  });

  test('las instrucciones llevan la información de la empresa y la regla de precios', () => {
    const p = nexa.systemPrompt({ tenant: { company_name: 'Taller Uno' }, settings: SETTINGS, branches: [], customerName: 'Ana', firstToday: true });
    expect(p).toMatch(/Lunes a sábado 8 a 6/);
    expect(p).toMatch(/No das precios/);
    expect(p).toMatch(/preséntate/);
    expect(p).toMatch(/Nunca des información de otras personas/);
  });
});

describe('consultas del cliente', () => {
  test('sin cliente ligado al número no consulta nada', async () => {
    const r = await tools.TOOL_EXECUTORS.consultar_mis_ordenes({}, { tenantId: TENANT, customerIds: [], settings: SETTINGS });
    expect(r).toMatchObject({ success: false, sin_cliente: true });
    expect(models.WorkOrder.findAll).not.toHaveBeenCalled();
  });

  test('las OT se filtran por los clientes del número, nunca por lo que pida el modelo', async () => {
    models.WorkOrder.findAll.mockResolvedValue([{
      order_number: 'OT-1', status: 'en_proceso', total_amount: 150000, paid_amount: 0, share_token: 'tk',
      vehicle: { plate: 'ABC12D', brand: 'Yamaha', model: 'NMAX' }, received_at: '2026-12-30T15:00:00Z',
    }]);
    const r = await tools.TOOL_EXECUTORS.consultar_mis_ordenes({ customer_id: 'otro', placa: 'XYZ' }, { tenantId: TENANT, customerIds: ['cust-1'], settings: SETTINGS });
    const where = models.WorkOrder.findAll.mock.calls[0][0].where;
    expect(where.tenant_id).toBe(TENANT);
    const { Op } = require('sequelize');
    expect(where[Op.or]).toEqual([{ customer_id: ['cust-1'] }, { driver_customer_id: ['cust-1'] }]);
    expect(where.status[Op.notIn]).toEqual(['entregado', 'cancelado']);
    expect(r.ordenes[0]).toMatchObject({ numero: 'OT-1', estado: 'En proceso', valor_total: '$150.000', enlace: 'https://app.test/ot/tk' });
  });

  test('precios solo si la empresa lo permite', async () => {
    const off = await tools.TOOL_EXECUTORS.buscar_productos({ texto: 'aceite' }, { tenantId: TENANT, customerIds: [], settings: SETTINGS });
    expect(off.success).toBe(false);
    expect(models.Product.findAll).not.toHaveBeenCalled();
    models.Product.findAll.mockResolvedValue([{ name: 'Aceite 20W50', sale_price: 30000, has_tax: true, tax_percentage: 19, price_includes_tax: false, track_inventory: true, available_stock: 4 }]);
    const on = await tools.TOOL_EXECUTORS.buscar_productos({ texto: 'aceite' }, { tenantId: TENANT, customerIds: [], settings: { ...SETTINGS, share_prices: true } });
    expect(on.productos[0]).toMatchObject({ nombre: 'Aceite 20W50', precio_iva_incluido: '$35.700', disponibilidad: 'Disponible' });
  });
});

describe('ciclo de respuesta', () => {
  const inbound = { id: 'm1', direction: 'in', type: 'text', body: '¿En qué va mi moto?', created_at: new Date() };

  test('responde, cuenta la conversación del día para el cobro una sola vez', async () => {
    const conv = makeConv();
    models.WaConversation.findOne.mockResolvedValue(conv);
    models.WaMessage.findAll.mockResolvedValue([inbound]);
    models.WaMessage.findOne.mockResolvedValue({ id: 'm1', direction: 'in' });
    chatCompletion.mockResolvedValueOnce({ content: 'Hola Ana, soy Nexa. Tu moto está en proceso.' });

    const r = await nexa.processConversation(TENANT, 'c1');
    expect(r).toMatchObject({ replied: true });
    expect(waCloud.sendTextFromTenant).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT, to: '573001112233', source: 'nexa' }));
    expect(conv.update).toHaveBeenCalledWith(expect.objectContaining({ ai_replies_count: 1 }));
    expect(waUsage.recordNexaConversation).toHaveBeenCalledTimes(1);

    // Mismo día, ya contada: el UPDATE condicional no cambia filas → no se cobra otra vez.
    models.WaConversation.update.mockImplementation(async (v) => ('ai_billed_day' in v ? [0] : [1]));
    models.WaMessage.findOne.mockResolvedValue({ id: 'm1', direction: 'in' });
    chatCompletion.mockResolvedValueOnce({ content: 'Otra respuesta' });
    await nexa.processConversation(TENANT, 'c1');
    expect(waUsage.recordNexaConversation).toHaveBeenCalledTimes(1);
    models.WaConversation.update.mockImplementation(async () => [1]);
  });

  test('en pausa (escribió un asesor) no responde', async () => {
    models.WaConversation.findOne.mockResolvedValue(makeConv({ ai_paused_until: new Date(Date.now() + 3600e3), ai_pause_reason: 'human' }));
    expect(await nexa.processConversation(TENANT, 'c1')).toEqual({ skipped: 'paused' });
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  test('empresa sin Nexa habilitada por Pitbox: no hace nada', async () => {
    waUsage.nexaPlan.mockResolvedValueOnce({ allowed: false });
    expect(await nexa.processConversation(TENANT, 'c1')).toEqual({ skipped: 'not_allowed' });
    expect(models.WaConversation.findOne).not.toHaveBeenCalled();
  });

  test('si un asesor respondió mientras Nexa pensaba, no se cruza', async () => {
    models.WaConversation.findOne.mockResolvedValue(makeConv());
    models.WaMessage.findAll.mockResolvedValue([inbound]);
    models.WaMessage.findOne.mockResolvedValue({ id: 'm2', direction: 'out' });
    chatCompletion.mockResolvedValueOnce({ content: 'Respuesta' });
    expect(await nexa.processConversation(TENANT, 'c1')).toEqual({ skipped: 'answered_meanwhile' });
    expect(waCloud.sendTextFromTenant).not.toHaveBeenCalled();
  });

  test('el cliente pide una persona: responde, pausa y marca para el equipo', async () => {
    const conv = makeConv();
    models.WaConversation.findOne.mockResolvedValue(conv);
    models.WaMessage.findAll.mockResolvedValue([{ ...inbound, body: 'Quiero hablar con alguien' }]);
    models.WaMessage.findOne.mockResolvedValue({ id: 'm1', direction: 'in' });
    chatCompletion
      .mockResolvedValueOnce({ content: null, tool_calls: [{ id: 'x1', function: { name: 'pasar_a_asesor', arguments: '{"motivo":"quiere hablar con una persona"}' } }] })
      .mockResolvedValueOnce({ content: 'Listo, un asesor te escribe pronto.' });
    const r = await nexa.processConversation(TENANT, 'c1');
    expect(r).toMatchObject({ replied: true, handoff: 'requested' });
    expect(conv.ai_pause_reason).toBe('handoff');
    expect(conv.priority).toBe('high');
    expect(conv.marks).toContain('needs_human');
    expect(conv.internal_note).toMatch(/quiere hablar con una persona/);
  });

  test('tope de respuestas del día: pasa a un asesor sin llamar a la IA', async () => {
    const { coToday } = require('../utils/colombiaTime');
    const conv = makeConv({ ai_replies_day: coToday(), ai_replies_count: 12 });
    models.WaConversation.findOne.mockResolvedValue(conv);
    models.WaMessage.findAll.mockResolvedValue([inbound]);
    const r = await nexa.processConversation(TENANT, 'c1');
    expect(r).toEqual({ handoff: 'limit' });
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(conv.ai_pause_reason).toBe('handoff');
  });

  test('si la IA no responde: avisa al cliente, pasa a asesor y no cobra', async () => {
    const conv = makeConv();
    models.WaConversation.findOne.mockResolvedValue(conv);
    models.WaMessage.findAll.mockResolvedValue([inbound]);
    chatCompletion.mockRejectedValueOnce(new Error('Invalid API Key'));
    const r = await nexa.processConversation(TENANT, 'c1');
    expect(r).toEqual({ handoff: 'ai_error' });
    expect(waCloud.sendTextFromTenant).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringMatching(/asesor/), source: 'nexa' }));
    expect(conv.ai_pause_reason).toBe('handoff');
    expect(waUsage.recordNexaConversation).not.toHaveBeenCalled();
  });
});
