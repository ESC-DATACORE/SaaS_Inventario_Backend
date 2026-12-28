jest.mock('../models', () => ({ WaTemplate: { findAll: jest.fn(), findOne: jest.fn() } }));
const { WaTemplate } = require('../models');
const { PACK, packFor, buildMetaTemplate, autoAssignPack, specOf } = require('../services/waTemplatePack');
const { EVENTS, checkTemplate } = require('../services/waEventTemplates');

// Lo que devuelve Meta al sincronizar una plantilla creada con buildMetaTemplate.
const asSynced = (tpl, status = 'APPROVED') => ({
  name: tpl.name, language: tpl.language, status, category: tpl.category, components_schema: tpl.components,
});

describe('paquete de plantillas de Pitbox', () => {
  test('cada plantilla de envío pasa la validación de su evento', () => {
    for (const item of PACK.filter((i) => i.target.event)) {
      const tpl = buildMetaTemplate(item, 'https://app.test');
      expect(checkTemplate(item.target.event, asSynced(tpl))).toEqual(expect.not.objectContaining({ error: expect.anything() }));
    }
  });

  test('cumple reglas de Meta: variables seguidas, ejemplo completo, sin empezar ni terminar en variable', () => {
    for (const item of PACK.filter((i) => i.body)) {
      const nums = [...item.body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
      expect(nums).toEqual(nums.map((_, i) => i + 1));
      expect(item.example).toHaveLength(nums.length);
      expect(item.body.trim()).not.toMatch(/^\{\{|\}\}\.?$/);
      expect(item.body).not.toMatch(/\}\}\s*\{\{/);
      expect(item.name).toMatch(/^[a-z0-9_]+$/);
      if (item.target.event) expect(nums.length).toBe(EVENTS[item.target.event].bodyVars.length);
    }
    expect(new Set(PACK.map((i) => i.name)).size).toBe(PACK.length);
  });

  test('el botón apunta al enlace público del documento', () => {
    const item = PACK.find((i) => i.key === 'sale_document');
    const btn = buildMetaTemplate(item, 'https://app.test/').components.find((c) => c.type === 'BUTTONS').buttons[0];
    expect(btn).toMatchObject({ type: 'URL', url: 'https://app.test/documento/{{1}}', example: ['https://app.test/documento/ejemplo123'] });
  });

  test('el código de verificación es de autenticación con botón copiar código', () => {
    const tpl = buildMetaTemplate(PACK.find((i) => i.key === 'otp_code'));
    expect(tpl.category).toBe('AUTHENTICATION');
    expect(tpl.components.find((c) => c.type === 'BUTTONS').buttons[0]).toMatchObject({ type: 'OTP', otp_type: 'COPY_CODE' });
  });

  test('solo las plantillas de los módulos de la empresa', () => {
    const keys = (mods) => packFor(mods).map((i) => i.key);
    const soloVentas = keys(['sales', 'inventory']);
    expect(soloVentas).toEqual(expect.arrayContaining(['sale_quote', 'sale_document', 'otp_code']));
    expect(soloVentas.some((k) => ['work_order_status', 'vehicle_document_reminder', 'oc_rx_control', 'oo_order_ready'].includes(k))).toBe(false);
    expect(keys(['sales', 'workshop'])).toEqual(expect.arrayContaining(['work_order_status', 'vehicle_document_reminder', 'appointment_recordatorio']));
    expect(keys(['sales', 'ophthalmic_clinic'])).toContain('oc_appointment_recordatorio');
    expect(keys(['sales', 'ophthalmic_clinic'])).not.toContain('oo_order_ready');
    expect(specOf(PACK.find((i) => i.key === 'quote_ot')).module).toBe('workshop');
  });
});

describe('autoAssignPack', () => {
  const tenantWith = (bc) => {
    const t = { id: 't1', business_config: bc };
    t.update = jest.fn(async ({ business_config }) => { t.business_config = business_config; });
    return t;
  };
  const approved = (key) => asSynced(buildMetaTemplate(PACK.find((i) => i.key === key), 'https://app.test'));

  beforeEach(() => { WaTemplate.findAll.mockReset(); WaTemplate.findOne.mockReset(); });

  test('asigna las aprobadas a envíos sin plantilla y a los recordatorios/OTP', async () => {
    const rows = [approved('work_order_status'), approved('vehicle_document_reminder'), approved('otp_code')];
    WaTemplate.findAll.mockResolvedValue(rows);
    WaTemplate.findOne.mockImplementation(async ({ where }) => rows.find((r) => r.name === where.name) || null);
    const tenant = tenantWith({});
    const assigned = await autoAssignPack(tenant, ['sales', 'workshop']);
    expect(assigned.sort()).toEqual(['otp_code', 'vehicle_document_reminder', 'work_order_status']);
    expect(tenant.business_config.whatsapp_templates.work_order_status).toMatchObject({ name: 'pitbox_estado_orden', button_index: 0 });
    expect(tenant.business_config.vehicle_reminders.whatsapp_template).toBe('pitbox_vencimiento_documento');
    expect(tenant.business_config.otp.whatsapp_template).toBe('pitbox_codigo_verificacion');
  });

  test('no reemplaza una plantilla elegida por la empresa que sigue aprobada', async () => {
    const mine = { ...approved('work_order_status'), name: 'mi_plantilla' };
    WaTemplate.findAll.mockResolvedValue([approved('work_order_status'), mine]);
    const tenant = tenantWith({ whatsapp_templates: { work_order_status: { name: 'mi_plantilla', language: 'es', button_index: 0 } } });
    expect(await autoAssignPack(tenant, ['sales', 'workshop'])).toEqual([]);
    expect(tenant.update).not.toHaveBeenCalled();
  });

  test('reemplaza la asignada si ya no existe aprobada (otra cuenta de WhatsApp)', async () => {
    const rows = [approved('work_order_status')];
    WaTemplate.findAll.mockResolvedValue(rows);
    WaTemplate.findOne.mockImplementation(async ({ where }) => rows.find((r) => r.name === where.name) || null);
    const tenant = tenantWith({ whatsapp_templates: { work_order_status: { name: 'vieja_de_prueba', language: 'es' } } });
    expect(await autoAssignPack(tenant, ['sales', 'workshop'])).toEqual(['work_order_status']);
    expect(tenant.business_config.whatsapp_templates.work_order_status.name).toBe('pitbox_estado_orden');
  });

  test('la versión nueva del paquete reemplaza a la anterior aunque siga aprobada (Meta la pasó a marketing)', async () => {
    const v2 = approved('vehicle_portal');
    const v1 = { ...v2, name: 'pitbox_hoja_vida_vehiculo', category: 'MARKETING' };
    const rows = [v1, v2];
    WaTemplate.findAll.mockResolvedValue(rows);
    WaTemplate.findOne.mockImplementation(async ({ where }) => rows.find((r) => r.name === where.name) || null);
    const tenant = tenantWith({ whatsapp_templates: { vehicle_portal: { name: 'pitbox_hoja_vida_vehiculo', language: 'es', button_index: 0 } } });
    expect(await autoAssignPack(tenant, ['sales', 'workshop'])).toContain('vehicle_portal');
    expect(tenant.business_config.whatsapp_templates.vehicle_portal.name).toBe('pitbox_hoja_vida_vehiculo_v2');
  });
});
