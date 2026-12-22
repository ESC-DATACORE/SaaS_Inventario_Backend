const { frontendBaseUrl } = require('../utils/publicBaseUrl');

describe('frontendBaseUrl (enlaces públicos: QR del desprendible, /ot/:token…)', () => {
  const original = process.env.FRONTEND_URL;
  afterEach(() => { process.env.FRONTEND_URL = original; });

  it('toma el primer origen cuando FRONTEND_URL trae una lista', () => {
    process.env.FRONTEND_URL = 'https://pitbox.esc-datacore.com, https://saa-s-inventario-frontend.vercel.app';
    expect(`${frontendBaseUrl()}/ot/abc`).toBe('https://pitbox.esc-datacore.com/ot/abc');
  });

  it('quita la barra final y agrega protocolo', () => {
    process.env.FRONTEND_URL = 'pitbox.esc-datacore.com/';
    expect(frontendBaseUrl()).toBe('https://pitbox.esc-datacore.com');
  });

  it('usa el respaldo si no está configurada', () => {
    delete process.env.FRONTEND_URL;
    expect(frontendBaseUrl('https://respaldo.test')).toBe('https://respaldo.test');
  });
});
