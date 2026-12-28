// backend/src/services/tax/taxCalendarRules.js
//
// Calendario tributario NACIONAL (DIAN) calculado por reglas, no por fechas
// fijas: el Decreto 2229 de 2023 (DUR 1625/2016, arts. 1.6.1.13.2.x) dejó los
// plazos de 2024 "y en adelante para cada año subsiguiente" expresados como
// "el N-ésimo día hábil del mes" según el último dígito del NIT (sin DV).
// Día hábil = lunes a viernes sin festivos (services/radian/businessDays).
//
// Si un decreto posterior mueve alguna fecha, el superadmin la corrige para
// ese año en public.tax_calendar_overrides (ver taxCalendar.service).
//
// Obligaciones (code -> variantes según el tipo de contribuyente):
//   renta              pj (art. 2.12), gc (art. 2.11), pn (art. 2.15, dos dígitos)
//   iva                bimestral (art. 2.30) | cuatrimestral (art. 2.31)
//   inc                bimestral (art. 2.32)
//   retencion          mensual (art. 2.33)
//   simple_anticipos   bimestral (art. 2.52)
//   simple_anual       declaración anual consolidada (art. 2.50)
//   simple_iva_anual   declaración anual de IVA del SIMPLE (art. 2.51)
//   activos_exterior   gc abril, pj mayo, pn agosto-octubre (art. 2.26)
'use strict';

const { isBusinessDay } = require('../radian/businessDays');

const MONTHS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const SHORT = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

const OBLIGATIONS = {
  renta: { label: 'Impuesto de renta', report: '/accounting/fiscal-reconciliation', article: '1.6.1.13.2.11 / .12 / .15' },
  iva: { label: 'IVA', report: '/accounting/reports', article: '1.6.1.13.2.30 / .31' },
  inc: { label: 'Impuesto nacional al consumo (INC)', report: '/accounting/reports', article: '1.6.1.13.2.32' },
  retencion: { label: 'Retención en la fuente', report: '/accounting/reports', article: '1.6.1.13.2.33' },
  simple_anticipos: { label: 'SIMPLE · anticipo bimestral (2593)', report: '/accounting/simple-2593', article: '1.6.1.13.2.52' },
  simple_anual: { label: 'SIMPLE · declaración anual consolidada', report: '/accounting/simple-2593', article: '1.6.1.13.2.50' },
  simple_iva_anual: { label: 'SIMPLE · declaración anual de IVA', report: '/accounting/reports', article: '1.6.1.13.2.51' },
  activos_exterior: { label: 'Declaración de activos en el exterior', report: null, article: '1.6.1.13.2.26' },
};
const OBLIGATION_CODES = Object.keys(OBLIGATIONS);
const TAXPAYER_TYPES = ['pj', 'gc', 'pn'];

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

/** N-ésimo día hábil (1 = primero) del mes `month` (1-12) del año `year`, YYYY-MM-DD. */
function nthBusinessDay(year, month, n) {
  let count = 0;
  for (let day = 1; day <= 31; day++) {
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCMonth() !== month - 1) break;
    if (isBusinessDay(d) && ++count === n) return iso(year, month, day);
  }
  throw new Error(`El mes ${month}/${year} no tiene ${n} días hábiles`);
}

/** Dígitos del NIT sin DV. */
function nitDigits(nit) {
  return String(nit || '').replace(/\D/g, '');
}

// Último dígito: 1 -> 7.º día hábil ... 9 -> 15.º, 0 -> 16.º (tabla general del decreto).
function stdNth(nit) {
  const d = Number(nitDigits(nit).slice(-1));
  return d === 0 ? 16 : 6 + d;
}

// SIMPLE anual / IVA anual: dígitos por parejas 1-2 -> 11.º ... 9-0 -> 15.º.
function pairNth(nit) {
  const d = Number(nitDigits(nit).slice(-1));
  return 10 + Math.ceil((d === 0 ? 10 : d) / 2);
}

// Personas naturales: dos últimos dígitos por parejas (01-02 ... 99-00) entre
// agosto (7.º a 19.º día hábil), septiembre (1.º a 20.º) y octubre (1.º a 17.º).
function personaNaturalSlot(nit) {
  const two = Number(nitDigits(nit).slice(-2) || 0);
  const pair = Math.ceil((two === 0 ? 100 : two) / 2); // 1..50
  if (pair <= 13) return { month: 8, nth: 6 + pair };
  if (pair <= 33) return { month: 9, nth: pair - 13 };
  return { month: 10, nth: pair - 33 };
}

const bimesterLabel = (b, y) => `${SHORT[(b - 1) * 2]}–${SHORT[(b - 1) * 2 + 1]} ${y}`;
const fourMonthLabel = (c, y) => `${SHORT[(c - 1) * 4]}–${SHORT[(c - 1) * 4 + 3]} ${y}`;

/** Variante de una obligación según el tipo de contribuyente y la configuración. */
function variantOf(code, { taxpayerType = 'pj', ivaPeriodicity = 'bimestral' } = {}) {
  if (code === 'renta' || code === 'activos_exterior') return TAXPAYER_TYPES.includes(taxpayerType) ? taxpayerType : 'pj';
  if (code === 'iva') return ivaPeriodicity === 'cuatrimestral' ? 'cuatrimestral' : 'bimestral';
  return null;
}

/**
 * Vencimientos de una obligación que CAEN en el año calendario `year`.
 * @returns {Array<{period_key, period_label, due_date, digit_key}>}
 *   digit_key: el dígito (o los dos dígitos, personas naturales) que fijó la fecha.
 */
function dueDatesFor(code, year, nit, opts = {}) {
  const digits = nitDigits(nit);
  if (!digits) throw new Error('La empresa no tiene NIT para calcular el calendario');
  const last = digits.slice(-1);
  const variant = variantOf(code, opts);
  const out = [];
  const add = (period_key, period_label, month, nth, digit_key = last, y = year) =>
    out.push({ period_key, period_label, due_date: nthBusinessDay(y, month, nth), digit_key });
  const prev = year - 1;
  const ag = `año gravable ${prev}`;

  switch (code) {
    case 'retencion':
      for (let m = 1; m <= 12; m++) {
        const pm = m === 1 ? 12 : m - 1;
        const py = m === 1 ? prev : year;
        add(`${py}-${pad(pm)}`, `${MONTHS[pm - 1]} ${py}`, m, stdNth(nit));
      }
      break;
    case 'iva':
    case 'inc':
      if (code === 'iva' && variant === 'cuatrimestral') {
        add(`${prev}-C3`, fourMonthLabel(3, prev), 1, stdNth(nit));
        add(`${year}-C1`, fourMonthLabel(1, year), 5, stdNth(nit));
        add(`${year}-C2`, fourMonthLabel(2, year), 9, stdNth(nit));
      } else {
        add(`${prev}-B6`, bimesterLabel(6, prev), 1, stdNth(nit));
        [[1, 3], [2, 5], [3, 7], [4, 9], [5, 11]].forEach(([b, m]) => add(`${year}-B${b}`, bimesterLabel(b, year), m, stdNth(nit)));
      }
      break;
    case 'simple_anticipos':
      add(`${prev}-B6`, bimesterLabel(6, prev), 1, stdNth(nit));
      [[1, 5], [2, 6], [3, 7], [4, 9], [5, 11]].forEach(([b, m]) => add(`${year}-B${b}`, bimesterLabel(b, year), m, stdNth(nit)));
      break;
    case 'simple_anual':
      add(`AG${prev}`, ag, 4, pairNth(nit));
      break;
    case 'simple_iva_anual':
      add(`AG${prev}`, ag, 2, pairNth(nit));
      break;
    case 'renta':
      if (variant === 'gc') {
        add(`AG${prev}-C1`, `${ag} · 1.ª cuota`, 2, stdNth(nit));
        add(`AG${prev}-D`, `${ag} · declaración y 2.ª cuota`, 4, stdNth(nit));
        add(`AG${prev}-C3`, `${ag} · 3.ª cuota`, 6, stdNth(nit));
      } else if (variant === 'pn') {
        const s = personaNaturalSlot(nit);
        add(`AG${prev}`, `${ag} · declaración y pago`, s.month, s.nth, digits.slice(-2).padStart(2, '0'));
      } else {
        add(`AG${prev}-D`, `${ag} · declaración y 1.ª cuota`, 5, stdNth(nit));
        add(`AG${prev}-C2`, `${ag} · 2.ª cuota`, 7, stdNth(nit));
      }
      break;
    case 'activos_exterior':
      if (variant === 'pn') {
        const s = personaNaturalSlot(nit);
        add(`${year}`, `Activos al 1 de enero de ${year}`, s.month, s.nth, digits.slice(-2).padStart(2, '0'));
      } else {
        add(`${year}`, `Activos al 1 de enero de ${year}`, variant === 'gc' ? 4 : 5, stdNth(nit));
      }
      break;
    default:
      throw new Error(`Obligación desconocida: ${code}`);
  }
  return out;
}

/** Calcula el DV de un NIT (algoritmo DIAN, módulo 11). */
function nitDv(nit) {
  const weights = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
  const digits = nitDigits(nit).split('').reverse();
  const sum = digits.reduce((s, d, i) => s + Number(d) * (weights[i] || 0), 0);
  const r = sum % 11;
  return r > 1 ? 11 - r : r;
}

/**
 * NIT sin DV a partir de lo que tenga la empresa. dian_config.nit ya viene sin
 * DV; tax_id a veces trae el DV pegado (10 dígitos): se quita si cuadra.
 */
function nitWithoutDv(tenant) {
  const fromDian = nitDigits(tenant?.dian_config?.nit);
  if (fromDian) return fromDian;
  const raw = String(tenant?.tax_id || '');
  if (raw.includes('-')) return nitDigits(raw.split('-')[0]);
  const d = nitDigits(raw);
  if (d.length === 10 && Number(d.slice(-1)) === nitDv(d.slice(0, -1))) return d.slice(0, -1);
  return d;
}

/**
 * Sugerencia inicial para una empresa: tipo de contribuyente y obligaciones.
 * Las responsabilidades guardadas en Pitbox son las de facturación electrónica
 * (O-13 gran contribuyente, O-47 SIMPLE, O-23 agente de retención de IVA): no
 * alcanzan para saberlo todo, por eso el contador confirma.
 */
function suggestSetup(tenant) {
  const codes = String(tenant?.dian_config?.tax_level_code || '').split(/[;,]/).map((c) => c.trim().toUpperCase());
  const nit = nitWithoutDv(tenant);
  const isSimple = codes.includes('O-47');
  const isGc = codes.includes('O-13');
  // NIT de persona jurídica: 9 dígitos que empiezan por 8 o 9. Cédula: persona natural.
  const looksPj = /^[89]\d{8}$/.test(nit);
  const taxpayerType = isGc ? 'gc' : looksPj ? 'pj' : 'pn';
  const obligations = isSimple
    ? ['simple_anticipos', 'simple_anual', 'retencion']
    : ['renta', 'retencion', 'iva'];
  if (String(tenant?.dian_config?.inc_responsible) === 'true') obligations.push('inc');
  return {
    taxpayer_type: taxpayerType,
    nit,
    obligations,
    iva_periodicity: isGc ? 'bimestral' : 'cuatrimestral',
  };
}

module.exports = {
  OBLIGATIONS, OBLIGATION_CODES, TAXPAYER_TYPES, MONTHS,
  dueDatesFor, nthBusinessDay, variantOf, nitDigits, nitWithoutDv, nitDv, suggestSetup, personaNaturalSlot,
};
