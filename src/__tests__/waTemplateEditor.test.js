jest.mock('../config/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/meta/metaClient', () => ({}));

const { normalizeTemplateName, buildCustomTemplate, withHeaderImage } = require('../services/waTemplateEditor');
const { checkTemplate } = require('../services/waEventTemplates');

const base = (over = {}) => ({
  name: 'Promoción de Navidad',
  category: 'MARKETING',
  language: 'es',
  header: { type: 'none' },
  body: { text: 'Hola {{1}}, este mes tienes {{2}} de descuento en mantenimiento.', examples: ['Laura', '15%'] },
  footer: '',
  buttons: [],
  ...over,
});

describe('normalizeTemplateName', () => {
  test('quita tildes, espacios y mayúsculas', () => {
    expect(normalizeTemplateName('Promoción de Navidad 2026!')).toBe('promocion_de_navidad_2026');
    expect(normalizeTemplateName('  __Aviso--Cita__ ')).toBe('aviso_cita');
  });
});

describe('buildCustomTemplate', () => {
  test('arma la plantilla de Meta con ejemplos, pie y botones ordenados', () => {
    const { errors, template } = buildCustomTemplate(base({
      footer: 'Taller Modelo',
      buttons: [
        { type: 'URL', text: 'Ver promoción', url: 'https://ejemplo.com/promo/{{1}}', example: 'navidad' },
        { type: 'QUICK_REPLY', text: 'Me interesa' },
        { type: 'PHONE_NUMBER', text: 'Llamar', phone_number: '+57 300 123 4567' },
      ],
    }));
    expect(errors).toEqual([]);
    expect(template).toEqual({
      name: 'promocion_de_navidad',
      language: 'es',
      category: 'MARKETING',
      components: [
        { type: 'BODY', text: 'Hola {{1}}, este mes tienes {{2}} de descuento en mantenimiento.', example: { body_text: [['Laura', '15%']] } },
        { type: 'FOOTER', text: 'Taller Modelo' },
        {
          type: 'BUTTONS',
          buttons: [
            { type: 'QUICK_REPLY', text: 'Me interesa' },
            { type: 'URL', text: 'Ver promoción', url: 'https://ejemplo.com/promo/{{1}}', example: ['https://ejemplo.com/promo/navidad'] },
            { type: 'PHONE_NUMBER', text: 'Llamar', phone_number: '+573001234567' },
          ],
        },
      ],
    });
  });

  test('encabezado de texto con variable lleva su ejemplo; con imagen usa el handle', () => {
    const txt = buildCustomTemplate(base({ header: { type: 'text', text: 'Hola {{1}}', example: 'Laura' } }));
    expect(txt.template.components[0]).toEqual({ type: 'HEADER', format: 'TEXT', text: 'Hola {{1}}', example: { header_text: ['Laura'] } });
    const img = buildCustomTemplate(base({ header: { type: 'image' } }), { headerHandle: 'h:123' });
    expect(img.template.components[0]).toEqual({ type: 'HEADER', format: 'IMAGE', example: { header_handle: ['h:123'] } });
  });

  test('rechaza lo que Meta rechazaría', () => {
    const errs = (over) => buildCustomTemplate(base(over)).errors.join(' | ');
    expect(errs({ category: 'AUTHENTICATION' })).toMatch(/Utilidad o Marketing/);
    expect(errs({ body: { text: '{{1}} hola, bienvenido a tu taller', examples: ['Ana'] } })).toMatch(/empezar ni terminar/);
    expect(errs({ body: { text: 'Hola {{1}} {{2}} y bienvenido', examples: ['a', 'b'] } })).toMatch(/dos variables seguidas/);
    expect(errs({ body: { text: 'Hola {{1}}, tu cita es el {{3}} en la sede', examples: ['a', 'b', 'c'] } })).toMatch(/en orden/);
    expect(errs({ body: { text: 'Hola {{nombre}}, bienvenido', examples: [] } })).toMatch(/numeradas/);
    expect(errs({ body: { text: 'Hola {{1}}, bienvenido al taller', examples: [] } })).toMatch(/falta el ejemplo/);
    expect(errs({ footer: 'Pie {{1}}' })).toMatch(/Pie: no admite variables/);
    expect(errs({ buttons: [{ type: 'URL', text: 'Ver', url: 'ftp://x' }] })).toMatch(/https/);
    expect(errs({ buttons: [{ type: 'URL', text: 'Ver', url: 'https://x.com/{{1}}/a' }] })).toMatch(/al final/);
    expect(errs({ buttons: [{ type: 'QUICK_REPLY', text: 'x'.repeat(26) }] })).toMatch(/25 caracteres/);
    expect(errs({ header: { type: 'text', text: 'A {{1}} y {{2}}', example: 'x' } })).toMatch(/máximo 1 variable/);
    expect(buildCustomTemplate(base({ name: '***' })).errors.join(' ')).toMatch(/nombre/);
  });
});

describe('withHeaderImage', () => {
  const row = {
    components_schema: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hola' }],
    header_media_url: 'https://res.cloudinary.com/x/promo.jpg',
  };
  test('agrega la imagen guardada cuando el envío no la trae', () => {
    expect(withHeaderImage(row, [{ type: 'body', parameters: [] }])).toEqual([
      { type: 'header', parameters: [{ type: 'image', image: { link: 'https://res.cloudinary.com/x/promo.jpg' } }] },
      { type: 'body', parameters: [] },
    ]);
  });
  test('no toca envíos que ya traen encabezado ni plantillas sin imagen', () => {
    const own = [{ type: 'header', parameters: [] }];
    expect(withHeaderImage(row, own)).toBe(own);
    expect(withHeaderImage({ components_schema: [{ type: 'BODY' }] }, [])).toEqual([]);
    expect(withHeaderImage(null, [])).toEqual([]);
  });
});

describe('checkTemplate con encabezado', () => {
  const tpl = (header, extra = {}) => ({
    status: 'APPROVED',
    category: 'UTILITY',
    components_schema: [header, { type: 'BODY', text: 'Hola {{1}}, tu orden {{2}} está lista.' }].filter(Boolean),
    ...extra,
  });
  test('imagen solo si Pitbox conoce la imagen; texto sin variables', () => {
    expect(checkTemplate('work_order_status', tpl({ type: 'HEADER', format: 'IMAGE' })).error).toMatch(/creó en Pitbox/);
    expect(checkTemplate('work_order_status', tpl({ type: 'HEADER', format: 'TEXT', text: 'Hola {{1}}' })).error).toMatch(/variables/);
    const ok = checkTemplate('work_order_status', {
      ...tpl({ type: 'HEADER', format: 'IMAGE' }, { header_media_url: 'https://x/y.jpg' }),
      components_schema: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hola {{1}}, tu orden {{2}} está lista.' },
        { type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://x.com/ot/{{1}}' }] }],
    });
    expect(ok.error).toBeUndefined();
  });
});
