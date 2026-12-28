// Calendario tributario DIAN por reglas (Decreto 2229 de 2023).
const rules = require('../services/tax/taxCalendarRules');
const { computeDianItems, decorate, addMonthsIso, whatsappSummary } = require('../services/tax/taxCalendar.service');
const { EVENTS, checkTemplate } = require('../services/waEventTemplates');

const due = (code, year, nit, opts) => rules.dueDatesFor(code, year, nit, opts);

describe('taxCalendarRules', () => {
  test('retención de diciembre 2026: enero 2027 del 13 (dígito 1) al 26 (dígito 0), como lo publicó la DIAN', () => {
    expect(due('retencion', 2027, '900000001')[0]).toMatchObject({ period_key: '2026-12', due_date: '2027-01-13' });
    expect(due('retencion', 2027, '900000006')[0].due_date).toBe('2027-01-20');
    expect(due('retencion', 2027, '900000000')[0].due_date).toBe('2027-01-26');
    expect(due('retencion', 2027, '900000001')).toHaveLength(12);
  });

  test('retención de enero 2024 (vence en febrero): dígito 1 = 9 feb, dígito 0 = 22 feb', () => {
    const feb = due('retencion', 2024, '900000001').find((d) => d.period_key === '2024-01');
    expect(feb.due_date).toBe('2024-02-09');
    expect(due('retencion', 2024, '900000000').find((d) => d.period_key === '2024-01').due_date).toBe('2024-02-22');
  });

  test('renta personas naturales 2024: NIT terminado en 01-02 vence el 12 de agosto (salta el festivo del 7)', () => {
    const [d] = due('renta', 2024, '12345601', { taxpayerType: 'pn' });
    expect(d.due_date).toBe('2024-08-12');
    expect(d.digit_key).toBe('01');
  });

  test('personas naturales por parejas: 27-28 primer día hábil de sept., 99-00 el 17.º de octubre', () => {
    expect(rules.personaNaturalSlot('1028')).toEqual({ month: 9, nth: 1 });
    expect(rules.personaNaturalSlot('1065')).toEqual({ month: 9, nth: 20 });
    expect(rules.personaNaturalSlot('1067')).toEqual({ month: 10, nth: 1 });
    expect(rules.personaNaturalSlot('1000')).toEqual({ month: 10, nth: 17 });
  });

  test('IVA bimestral 6 vencimientos (nov-dic del año anterior en enero) y cuatrimestral 3', () => {
    const bi = due('iva', 2027, '900000003', { ivaPeriodicity: 'bimestral' });
    expect(bi.map((d) => d.period_key)).toEqual(['2026-B6', '2027-B1', '2027-B2', '2027-B3', '2027-B4', '2027-B5']);
    expect(bi.map((d) => d.due_date.slice(5, 7))).toEqual(['01', '03', '05', '07', '09', '11']);
    const cu = due('iva', 2027, '900000003', { ivaPeriodicity: 'cuatrimestral' });
    expect(cu.map((d) => d.due_date.slice(5, 7))).toEqual(['01', '05', '09']);
  });

  test('renta: jurídica mayo y julio; gran contribuyente febrero, abril y junio', () => {
    expect(due('renta', 2027, '900000005', { taxpayerType: 'pj' }).map((d) => d.due_date.slice(5, 7))).toEqual(['05', '07']);
    expect(due('renta', 2027, '900000005', { taxpayerType: 'gc' }).map((d) => d.due_date.slice(5, 7))).toEqual(['02', '04', '06']);
  });

  test('SIMPLE: anual en abril por parejas (1-2 = 11.º día hábil); anticipos en ene, may, jun, jul, sep, nov', () => {
    expect(due('simple_anual', 2024, '900000002')[0].due_date).toBe('2024-04-15');
    expect(due('simple_anticipos', 2027, '900000002').map((d) => d.due_date.slice(5, 7))).toEqual(['01', '05', '06', '07', '09', '11']);
  });

  test('dígito de verificación y NIT sin DV', () => {
    expect(rules.nitDv('902094166')).toBe(9);
    expect(rules.nitDv('900147672')).toBe(6);
    expect(rules.nitDv('902108286')).toBe(7);
    expect(rules.nitWithoutDv({ dian_config: { nit: '902094166' } })).toBe('902094166');
    expect(rules.nitWithoutDv({ tax_id: '900.147.672-6' })).toBe('900147672');
    expect(rules.nitWithoutDv({ tax_id: '9001476726' })).toBe('900147672');
    expect(rules.nitWithoutDv({ tax_id: '80406687' })).toBe('80406687');
  });

  test('sugerencia: SIMPLE (O-47), gran contribuyente (O-13), persona natural por cédula, INC', () => {
    expect(rules.suggestSetup({ tax_id: '902094166', dian_config: { tax_level_code: 'O-47' } }))
      .toMatchObject({ taxpayer_type: 'pj', obligations: ['simple_anticipos', 'simple_anual', 'retencion'] });
    expect(rules.suggestSetup({ tax_id: '900000001', dian_config: { tax_level_code: 'O-13;O-15' } }))
      .toMatchObject({ taxpayer_type: 'gc', iva_periodicity: 'bimestral' });
    expect(rules.suggestSetup({ tax_id: '80406687' }).taxpayer_type).toBe('pn');
    expect(rules.suggestSetup({ tax_id: '900147672', dian_config: { inc_responsible: 'true' } }).obligations).toContain('inc');
  });
});

describe('taxCalendar.service (sin BD)', () => {
  test('computeDianItems arma los vencimientos y aplica una corrección central', () => {
    const settings = { nit: '900147672', taxpayer_type: 'pj', iva_periodicity: 'cuatrimestral', obligations: ['retencion', 'iva', 'renta'] };
    const plain = computeDianItems(settings, 2027, new Map());
    expect(plain).toHaveLength(12 + 3 + 2);
    const overrides = new Map([['retencion||2026-12|2', '2027-01-29']]);
    const fixed = computeDianItems(settings, 2027, overrides).find((i) => i.period_key === '2026-12');
    expect(fixed).toMatchObject({ due_date: '2027-01-29', overridden: true });
  });

  test('estado: vencida, por vencer (7 días) y sin registrar (antes de configurar)', () => {
    const base = { status: 'pendiente', source: 'dian', obligation_code: 'retencion' };
    expect(decorate({ ...base, due_date: '2027-01-10' }, '2027-01-12', '2026-12-01').state).toBe('vencida');
    expect(decorate({ ...base, due_date: '2027-01-18' }, '2027-01-12', '2026-12-01').state).toBe('por_vencer');
    expect(decorate({ ...base, due_date: '2027-01-30' }, '2027-01-12', '2026-12-01').state).toBe('pendiente');
    expect(decorate({ ...base, due_date: '2026-11-10' }, '2027-01-12', '2026-12-01').state).toBe('sin_registrar');
    expect(decorate({ ...base, status: 'presentada', due_date: '2026-11-10' }, '2027-01-12', '2026-12-01').state).toBe('presentada');
  });

  test('repetición mensual conserva el día y se ajusta al fin de mes', () => {
    expect(addMonthsIso('2027-01-31', 1)).toBe('2027-02-28');
    expect(addMonthsIso('2027-01-15', 12)).toBe('2028-01-15');
  });
});

describe('aviso por WhatsApp', () => {
  const it_ = (name, due, period_label = null) => ({ name, due_date: due, period_label });
  test('una sola línea: vencidas primero, luego por fecha, máximo 5 y "y N más"', () => {
    const text = whatsappSummary({
      overdue: [it_('PILA', '2026-12-26')],
      soon3: [it_('ReteICA', '2026-12-29')],
      soon7: [it_('ICA', '2027-01-02', 'bim 6'), it_('Retención en la fuente', '2026-12-31', 'Noviembre 2026'), it_('A', '2027-01-03'), it_('B', '2027-01-03')],
    });
    expect(text).toBe('PILA (venció el 26 dic); ReteICA (vence el 29 dic); Retención en la fuente Noviembre 2026 (vence el 31 dic); ICA bim 6 (vence el 2 ene); A (vence el 3 ene); y 1 más');
    expect(text).not.toMatch(/\n/);
  });
  test('la plantilla del evento debe tener 3 variables y sin botón dinámico', () => {
    const tpl = (body, buttons) => ({ status: 'APPROVED', category: 'UTILITY', components_schema: [{ type: 'BODY', text: body }, ...(buttons ? [{ type: 'BUTTONS', buttons }] : [])] });
    expect(EVENTS.tax_calendar_reminder.bodyVars).toHaveLength(3);
    expect(checkTemplate('tax_calendar_reminder', tpl('Hola {{1}}, {{2}} tiene vencimientos: {{3}}.')).error).toBeUndefined();
    expect(checkTemplate('tax_calendar_reminder', tpl('Hola {{1}}, vencimientos: {{2}}.')).error).toMatch(/3 variables/);
  });
});
