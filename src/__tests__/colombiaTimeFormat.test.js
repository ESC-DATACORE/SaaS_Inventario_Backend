// Fechas sin correrse de día: días de calendario tal cual, instantes en Colombia.
const { isCalendarDay, coDay, fmtCoDate, fmtCoDateTime } = require('../utils/colombiaTime');

describe('colombiaTime: fecha sola vs instante', () => {
  test('reconoce días de calendario', () => {
    expect(isCalendarDay('2026-08-22')).toBe(true);
    expect(isCalendarDay('2026-08-22T00:00:00.000Z')).toBe(true);
    expect(isCalendarDay('2026-08-23T00:01:23.000Z')).toBe(false);
  });

  test('un instante de la noche colombiana no pasa al día siguiente', () => {
    // 22-ago 19:01 en Bogotá = 23-ago 00:01 UTC
    expect(coDay('2026-08-23T00:01:23Z')).toBe('2026-08-22');
    expect(fmtCoDate('2026-08-23T00:01:23Z')).toBe(fmtCoDate('2026-08-22'));
    expect(fmtCoDateTime('2026-08-23T00:01:23Z')).toMatch(/22\/08\/2026/);
    expect(fmtCoDateTime('2026-08-23T00:01:23Z')).toMatch(/07:01/);
  });

  test('un día de calendario no retrocede', () => {
    expect(coDay('2026-08-22')).toBe('2026-08-22');
    expect(coDay(new Date('2026-08-22T00:00:00Z'))).toBe('2026-08-22');
    expect(fmtCoDate('2026-08-22')).toMatch(/22\/08\/2026/);
    expect(fmtCoDateTime('2026-08-22')).toMatch(/22\/08\/2026/);
  });

  test('vacíos', () => {
    expect(fmtCoDate(null)).toBe('');
    expect(fmtCoDate(null, undefined, '—')).toBe('—');
    expect(coDay('')).toBe(null);
  });
});
