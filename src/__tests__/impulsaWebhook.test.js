// Webhook de Negocios/Actas de Impulsa (routes/impulsaWebhook.routes.js):
// empresa por la llave de la URL, token Bearer, crudo a staging y respuesta
// `Resultado` que espera Impulsa.
const express = require('express');

const mockDocs = [];
const mockCfg = {
  tenant_id: 't1', enabled: true, webhook_key: 'k1', webhook_token_enc: 'plain:secreto',
  tenant: { id: 't1', schema_name: 'tenant_x', is_active: true },
};
jest.mock('../models', () => ({
  Tenant: {},
  ImpulsaTenantConfig: { findOne: jest.fn(async ({ where }) => (where.webhook_key === mockCfg.webhook_key ? mockCfg : null)) },
  ImpulsaInboundDocument: {
    findOne: jest.fn(async ({ where }) => mockDocs.find((d) => d.file_hash === where.file_hash) || null),
    create: jest.fn(async (row) => { mockDocs.push(row); return row; }),
  },
}));
jest.mock('../config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../config/tenantContext', () => ({ runWithTenantSchema: (_s, fn) => fn() }));

const router = require('../routes/impulsaWebhook.routes');
const { classify } = router;

let server;
let base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/webhooks/impulsa', router);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/webhooks/impulsa`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => { mockDocs.length = 0; mockCfg.enabled = true; });

const post = (key, body, token = 'secreto') => fetch(`${base}/${key}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

const negocio = { ID: 15, IDCotizacion: 3, TotalVehiculo: 8000000, Repuestos: [] };
const acta = { IDNegocio: 15, Consecutivo: 2, Placa: 'ABC12D', RutaActa: 'https://x' };

test('clasifica Negocio y Acta', () => {
  expect(classify(negocio)).toEqual({ source: 'http_negocio', externalId: '15' });
  expect(classify(acta)).toEqual({ source: 'http_acta', externalId: '15-2' });
  expect(classify({ foo: 1 })).toBeNull();
});

test('guarda el negocio y responde el Resultado de Impulsa', async () => {
  const res = await post('k1', negocio);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ Exitoso: true, CantidadPaginas: 0, Error: null });
  expect(mockDocs).toHaveLength(1);
  expect(mockDocs[0]).toMatchObject({ tenant_id: 't1', source: 'http_negocio', external_id: '15', status: 'pending' });
});

test('el mismo evento dos veces se guarda una sola vez', async () => {
  await post('k1', acta);
  await post('k1', acta);
  expect(mockDocs).toHaveLength(1);
});

test('token errado o llave inexistente: 401 sin decir cuál', async () => {
  const a = await post('k1', negocio, 'otro');
  const b = await post('nada', negocio);
  const c = await post('k1', negocio, null);
  expect([a.status, b.status, c.status]).toEqual([401, 401, 401]);
  expect(await a.json()).toEqual(await b.json());
  expect(mockDocs).toHaveLength(0);
});

test('integración apagada: 403; evento desconocido: 400', async () => {
  mockCfg.enabled = false;
  expect((await post('k1', negocio)).status).toBe(403);
  mockCfg.enabled = true;
  expect((await post('k1', { hola: 1 })).status).toBe(400);
});
