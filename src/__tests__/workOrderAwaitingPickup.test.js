const zlib = require('zlib');
const { buildOccupancy, ACTIVE_STATUSES } = require('../services/workshop/workshopBoard.service');
const { WorkOrder } = require('../models');
const { generateWorkOrderPDFBuffer, generateTechSheetBuffer, generateIntakeFormBuffer } = require('../services/workshopPdfService');

describe('ocupación del taller', () => {
  it('separa trabajo activo, listos y vehículos por retirar', () => {
    const bays = [
      { id: 1, order: { status: 'en_proceso' } }, { id: 2, order: { status: 'en_espera' } },
      { id: 3, order: { status: 'listo' } }, { id: 4, order: { status: 'por_retirar' } }, { id: 5, order: null },
    ];
    expect(buildOccupancy(bays, [{ status: 'por_retirar' }, { status: 'recibido' }])).toEqual({
      total_bays: 5, occupied: 4, free: 1, working: 2, finished: 1, awaiting_pickup: 1,
      without_bay: { working: 1, finished: 0, awaiting_pickup: 1 },
    });
    expect(ACTIVE_STATUSES).toContain('por_retirar');
    expect(ACTIVE_STATUSES).not.toContain('entregado');
  });
});

describe('hooks de WorkOrder: bahía y fecha de cierre', () => {
  const move = async (from, to, extra = {}) => {
    const o = WorkOrder.build({ id: '00000000-0000-4000-8000-000000000001', status: from, bay_id: '00000000-0000-4000-8000-000000000002', ...extra }, { isNewRecord: false, raw: true });
    o.status = to;
    await WorkOrder.runHooks('beforeUpdate', o, {});
    return o;
  };

  it('por_retirar conserva la bahía y fija el cierre', async () => {
    const o = await move('listo', 'por_retirar');
    expect(o.bay_id).not.toBeNull();
    expect(o.closed_at).toBeInstanceOf(Date);
  });
  it('entregar libera la bahía sin mover el cierre', async () => {
    const closed = new Date('2026-12-01T10:00:00Z');
    const o = await move('por_retirar', 'entregado', { closed_at: closed });
    expect(o.bay_id).toBeNull();
    expect(o.closed_at).toEqual(closed);
  });
  it('reabrir borra el cierre', async () => {
    expect((await move('por_retirar', 'en_proceso', { closed_at: new Date() })).closed_at).toBeNull();
  });
});

// Texto de un PDF de pdfkit (streams Flate, texto en hex dentro de TJ).
function pdfText(buf) {
  const raw = buf.toString('latin1');
  let out = '';
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let s;
    try { s = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { continue; }
    for (const tj of s.matchAll(/\[(.*?)\] TJ/g)) {
      out += `${[...tj[1].matchAll(/<([0-9a-f]+)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join('')} `;
    }
  }
  return out;
}

describe('PDF de la OT: los textos salen completos', () => {
  const words = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
  const order = (n) => ({
    order_number: 'OT-1', status: 'por_retirar', received_at: new Date(), items: [], vehicle: {}, customer: {},
    problem_description: words('prob', n), diagnosis: words('diag', n), work_performed: words('trab', n), notes: words('nota', n),
    checklist_in: { observations: words('obs', n), belongings: words('obj', n) },
  });

  it.each([30, 400, 2500])('%i palabras por campo', async (n) => {
    const o = order(n);
    for (const [make, fields] of [
      [generateWorkOrderPDFBuffer, ['prob', 'diag', 'trab', 'nota']],
      [generateTechSheetBuffer, ['prob', 'diag', 'trab', 'nota']],
      [generateIntakeFormBuffer, ['prob', 'obs', 'obj', 'nota']],
    ]) {
      const found = new Set(pdfText(await make(o, { company_name: 'Taller' })).split(/\s+/));
      for (const p of fields) {
        const missing = Array.from({ length: n }, (_, i) => `${p}${i}`).filter((w) => !found.has(w));
        expect(missing).toEqual([]);
      }
    }
  });
});
