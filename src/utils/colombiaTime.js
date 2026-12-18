// backend/src/utils/colombiaTime.js
/**
 * Fechas y horas en hora Colombia (UTC−5, sin horario de verano), sin
 * depender de la zona horaria del servidor. En Railway el proceso corre en
 * UTC: `new Date('2026-11-13T08:00:00')` allá es 08:00 UTC (3:00 a. m. en
 * Colombia), y getHours()/getDate() devuelven la hora/día UTC. Todo lo que
 * represente una hora "de reloj" colombiana (franjas de citas, plazos
 * RADIAN) debe pasar por aquí.
 */
'use strict';

const CO_TIMEZONE = 'America/Bogota';
const CO_OFFSET = '-05:00';
const CO_OFFSET_MS = 5 * 60 * 60 * 1000;

const pad = (n) => String(n).padStart(2, '0');

/** Instante de una fecha (YYYY-MM-DD) y hora (HH:MM o HH:MM:SS) colombianas. */
function coDateTime(dateStr, time = '00:00:00') {
  const t = time.length === 5 ? `${time}:00` : time;
  return new Date(`${dateStr}T${t}${CO_OFFSET}`);
}

// Date "corrido" a hora Colombia: sus getUTC* dan los valores de reloj colombianos.
function shifted(date) {
  return new Date(new Date(date).getTime() - CO_OFFSET_MS);
}

/** YYYY-MM-DD del instante, en Colombia. */
function coDateStr(date) {
  const d = shifted(date);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** HH:MM del instante, en Colombia. */
function coTimeStr(date) {
  const d = shifted(date);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** Día de la semana (0=domingo) de una fecha YYYY-MM-DD. */
function coWeekday(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}

/** Inicio y fin (inclusive) de un día colombiano, como instantes. */
function coDayRange(dateStr) {
  return { start: coDateTime(dateStr, '00:00:00'), end: new Date(coDateTime(dateStr, '23:59:59').getTime() + 999) };
}

/** toLocaleString('es-CO') siempre en hora Colombia. */
function formatCo(date, options = { dateStyle: 'long', timeStyle: 'short' }) {
  return new Date(date).toLocaleString('es-CO', { ...options, timeZone: CO_TIMEZONE });
}

// ── Fecha "sola" vs instante ────────────────────────────────────────────
// Las columnas DATEONLY llegan como 'YYYY-MM-DD', y muchas fechas de documento
// (sale_date, purchase_date...) se guardan como medianoche UTC. Esas son días
// de calendario: se muestran tal cual, sin zona. Todo lo demás (created_at,
// received_at, delivered_at...) es un instante y se muestra en hora Colombia.
// Sin esta distinción, a partir de las 7 p. m. un instante cae en el día
// siguiente (UTC) o un día de calendario cae en el anterior (Bogotá).
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function toDate(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(DATE_ONLY_RE.test(value) ? `${value}T00:00:00Z` : value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** ¿Es un día de calendario (YYYY-MM-DD o medianoche UTC exacta)? */
function isCalendarDay(value) {
  if (typeof value === 'string' && DATE_ONLY_RE.test(value)) return true;
  const d = toDate(value);
  return !!d && d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
}

/** Hoy (YYYY-MM-DD) en Colombia. Reemplaza new Date().toISOString().slice(0, 10). */
function coToday() {
  return coDateStr(new Date());
}

/**
 * Día (YYYY-MM-DD) de un valor: un día de calendario se respeta; un instante
 * se lleva al día colombiano. Reemplaza new Date(x).toISOString().slice(0, 10)
 * cuando x puede ser un instante (sale_date, created_at, closed_at...).
 */
function coDay(value) {
  if (typeof value === 'string' && DATE_ONLY_RE.test(value)) return value;
  const d = toDate(value);
  if (!d) return null;
  return isCalendarDay(d) ? d.toISOString().slice(0, 10) : coDateStr(d);
}

const DATE_FMT = { day: '2-digit', month: '2-digit', year: 'numeric' };
const DATETIME_FMT = { ...DATE_FMT, hour: '2-digit', minute: '2-digit' };

/** Fecha para mostrar (es-CO). Día de calendario tal cual; instante en Colombia. */
function fmtCoDate(value, options = DATE_FMT, empty = '') {
  const d = toDate(value);
  if (!d) return empty;
  return d.toLocaleDateString('es-CO', { ...options, timeZone: isCalendarDay(value) ? 'UTC' : CO_TIMEZONE });
}

/** Fecha y hora para mostrar (es-CO) en Colombia. Un día de calendario sale sin hora. */
function fmtCoDateTime(value, options = DATETIME_FMT, empty = '') {
  const d = toDate(value);
  if (!d) return empty;
  if (isCalendarDay(value)) return fmtCoDate(value, DATE_FMT, empty);
  return d.toLocaleString('es-CO', { ...options, timeZone: CO_TIMEZONE });
}

module.exports = {
  CO_TIMEZONE, CO_OFFSET, coDateTime, coDateStr, coTimeStr, coWeekday, coDayRange, formatCo,
  isCalendarDay, coToday, coDay, fmtCoDate, fmtCoDateTime,
};
