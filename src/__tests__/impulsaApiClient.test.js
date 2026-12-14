// Cliente de la API de inventario de Impulsa (services/impulsa/impulsaApiClient.js):
// credencial de la plataforma por variables de entorno, establecimiento de la
// empresa en el header y `Exitoso: false` tratado como error aunque sea HTTP 200.
const { request, getCatalogs, ImpulsaApiError } = require('../services/impulsa/impulsaApiClient');

const cfg = { establishment_code: 'DM03', company_nit: '900123456' };
const response = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

beforeEach(() => {
  process.env.IMPULSA_INV_API_URL = 'https://impulsa.example.com/api/';
  process.env.IMPULSA_INV_API_TOKEN = 'tok';
});
afterAll(() => {
  delete process.env.IMPULSA_INV_API_URL;
  delete process.env.IMPULSA_INV_API_TOKEN;
});

test('manda token, establecimiento y NIT; arma la URL sin dobles barras', async () => {
  const fetchImpl = jest.fn(async () => response(200, { Exitoso: true, Grupos: [] }));
  await getCatalogs(cfg, { fetchImpl });
  const [url, init] = fetchImpl.mock.calls[0];
  expect(url).toBe('https://impulsa.example.com/api/Catalogos');
  expect(init.headers).toMatchObject({ Authorization: 'Bearer tok', 'X-Cod-Establecimiento': 'DM03', 'X-Nit-Compania': '900123456' });
});

test('HTTP 200 con Exitoso=false es un error con el mensaje de Impulsa', async () => {
  const fetchImpl = async () => response(200, { Exitoso: false, MensajeUsuario: 'Referencia inválida' });
  await expect(request(cfg, 'POST', 'Referencias/Actualizar', {}, { fetchImpl })).rejects.toMatchObject({ code: 'rejected', message: 'Referencia inválida' });
});

test('401 y 429 se distinguen', async () => {
  await expect(getCatalogs(cfg, { fetchImpl: async () => response(401, '') })).rejects.toMatchObject({ code: 'unauthorized' });
  await expect(getCatalogs(cfg, { fetchImpl: async () => response(429, '') })).rejects.toMatchObject({ code: 'rate_limited' });
});

test('sin credencial de plataforma o sin establecimiento no llama', async () => {
  const fetchImpl = jest.fn();
  delete process.env.IMPULSA_INV_API_TOKEN;
  await expect(getCatalogs(cfg, { fetchImpl })).rejects.toMatchObject({ code: 'not_configured' });
  process.env.IMPULSA_INV_API_TOKEN = 'tok';
  await expect(getCatalogs({}, { fetchImpl })).rejects.toBeInstanceOf(ImpulsaApiError);
  expect(fetchImpl).not.toHaveBeenCalled();
});
