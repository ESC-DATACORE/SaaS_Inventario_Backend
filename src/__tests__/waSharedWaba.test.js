// Varias empresas con números distintos de una misma cuenta de WhatsApp (WABA):
// las plantillas son de la cuenta y las comparten.
jest.mock('../config/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/meta/metaClient', () => ({ deleteMessageTemplate: jest.fn() }));
jest.mock('../models', () => ({
  TenantMetaConfig: { findAll: jest.fn() },
  Tenant: { findAll: jest.fn() },
  WaTemplate: { update: jest.fn() },
}));
jest.mock('../services/whatsappCloud.service', () => ({
  getTenantWaConfig: jest.fn(),
  resolveAccessToken: jest.fn(),
}));
jest.mock('../config/tenantContext', () => ({ runWithTenantSchema: jest.fn((s, fn) => fn()) }));

const metaClient = require('../services/meta/metaClient');
const { TenantMetaConfig, Tenant, WaTemplate } = require('../models');
const waCloud = require('../services/whatsappCloud.service');
const { tenantsSharingWaba } = require('../services/waTemplatePack');
const { deleteCustomTemplate } = require('../services/waTemplateEditor');

const A = { id: 'a', schema_name: 'tenant_a', company_name: 'ESC', business_config: {} };
const B = { id: 'b', schema_name: 'tenant_b', company_name: 'Taller B', business_config: { whatsapp_templates: { sale_document: { name: 'promo' } } } };

beforeEach(() => {
  jest.clearAllMocks();
  waCloud.getTenantWaConfig.mockResolvedValue({ own_waba_id: 'W1' });
  waCloud.resolveAccessToken.mockResolvedValue('tok');
  TenantMetaConfig.findAll.mockResolvedValue([{ tenant_id: 'a' }, { tenant_id: 'b' }]);
});

test('tenantsSharingWaba devuelve las empresas activas de la cuenta', async () => {
  Tenant.findAll.mockResolvedValue([A, B]);
  expect(await tenantsSharingWaba('W1')).toEqual([A, B]);
  expect(TenantMetaConfig.findAll).toHaveBeenCalledWith({ where: { own_waba_id: 'W1', is_active: true } });
  expect(await tenantsSharingWaba(null)).toEqual([]);
});

test('no elimina una plantilla que usa otra empresa de la misma cuenta', async () => {
  Tenant.findAll.mockResolvedValue([A, B]);
  await expect(deleteCustomTemplate(A, 'promo')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/Taller B/) });
  expect(metaClient.deleteMessageTemplate).not.toHaveBeenCalled();
});

test('al eliminar, la marca borrada en todas las empresas de la cuenta', async () => {
  Tenant.findAll.mockResolvedValue([A, B]);
  metaClient.deleteMessageTemplate.mockResolvedValue({ success: true });
  await deleteCustomTemplate(A, 'otra');
  expect(WaTemplate.update).toHaveBeenCalledTimes(2);
  expect(WaTemplate.update.mock.calls.map((c) => c[1].where.tenant_id)).toEqual(['a', 'b']);
});
