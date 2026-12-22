const { groupTransactionsByMethod, methodLabel } = require('../services/finance/cashMethodReport.service');

describe('cashMethodReport.groupTransactionsByMethod', () => {
  const tx = [
    { source: 'sale', reference: 'FV-1', detail: 'Ana', method: 'efectivo', direction: 'in', amount: 50000, at: '2026-12-10T15:00:00Z' },
    { source: 'sale', reference: 'FV-2', detail: 'Luis', method: 'nequi', direction: 'in', amount: 30000, at: '2026-12-10T14:00:00Z', bank_account_id: 'b1' },
    { source: 'expense', reference: 'GA-1', detail: 'Aseo', method: 'Efectivo', direction: 'out', amount: 12000, at: '2026-12-10T16:00:00Z' },
    { source: 'sale', reference: 'FV-3', detail: 'Eva', method: 'tarjeta_debito', direction: 'in', amount: 80000, at: '2026-12-10T13:00:00Z' },
    { source: 'sale', reference: 'FV-4', detail: 'Eva', method: 'bono', direction: 'in', amount: 5000, date: '2026-12-10' },
    { source: 'sale', reference: 'FV-5', detail: 'cero', method: 'efectivo', direction: 'in', amount: 0 },
  ];

  it('cajas antiguas (base en el cuadre): agrupa por medio, con base de apertura, subtotales y gran total', () => {
    const r = groupTransactionsByMethod({ transactions: tx, openingAmount: 100000, openingInCount: true, bankNames: { b1: 'Bancolombia ···1234' }, openedAt: '2026-12-10T12:00:00Z' });

    expect(r.groups.map((g) => g.key)).toEqual(['efectivo', 'tarjeta', 'transferencia', 'otro']);
    const cash = r.groups[0];
    expect(cash.rows[0].source).toBe('opening');
    expect(cash.rows.map((x) => x.reference)).toEqual(['', 'FV-1', 'GA-1']);
    expect(cash.total_in).toBe(150000);
    expect(cash.total_out).toBe(12000);
    expect(cash.net).toBe(138000);
    expect(cash.count).toBe(2);

    expect(r.groups[2].rows[0].method_label).toBe('Nequi · Bancolombia ···1234');
    expect(r.groups[1].rows[0].method_label).toBe('Tarjeta débito');
    expect(r.groups[3].rows[0].method_label).toBe('Bono');

    expect(r.total_in).toBe(265000);
    expect(r.total_out).toBe(12000);
    expect(r.net).toBe(253000);
    expect(r.count).toBe(5);
  });

  it('la base es informativa: no entra a los totales', () => {
    const r = groupTransactionsByMethod({ transactions: tx, openingAmount: 100000, bankNames: { b1: 'Bancolombia ···1234' } });
    const cash = r.groups[0];
    expect(cash.rows.some((x) => x.source === 'opening')).toBe(false);
    expect(cash.total_in).toBe(50000);
    expect(r.total_in).toBe(165000);
    expect(r.opening_amount).toBe(100000);
    expect(r.opening_in_count).toBe(false);
  });

  it('subtotales por caja (efectivo) y por cuenta bancaria (transferencias)', () => {
    const boxes = [{ id: 'menor', name: 'Caja menor', is_default: true }, { id: 'mayor', name: 'Caja mayor' }];
    const r = groupTransactionsByMethod({
      boxes,
      bankNames: { motos: 'MOTOS NUEVAS', gen: 'BANCOLOMBIA' },
      openingByBox: { menor: 100000, mayor: 0 },
      transactions: [
        { source: 'sale', reference: 'ZCOL1', method: 'cash', direction: 'in', amount: 12599000, cash_box_id: 'mayor', at: '2026-12-21T15:00:00Z' },
        { source: 'sale', reference: 'REM-1', method: 'cash', direction: 'in', amount: 54880, at: '2026-12-21T14:00:00Z' },
        { source: 'expense', reference: 'GA-1', method: 'cash', direction: 'out', amount: 10000, cash_box_id: 'menor', at: '2026-12-21T16:00:00Z' },
        { source: 'customer_advance', reference: 'ANT-3', method: 'Transferencia', direction: 'in', amount: 1400000, bank_account_id: 'motos', at: '2026-12-21T12:00:00Z' },
        { source: 'sale', reference: 'REM-2', method: 'transfer', direction: 'in', amount: 94000, at: '2026-12-21T13:00:00Z' },
      ],
    });
    const cash = r.groups.find((g) => g.key === 'efectivo');
    expect(cash.subtotals.map((s) => [s.label, s.net])).toEqual([['Caja menor', 44880], ['Caja mayor', 12599000]]);
    expect(cash.rows.map((x) => x.reference)).toEqual(['REM-1', 'GA-1', 'ZCOL1']);
    const tr = r.groups.find((g) => g.key === 'transferencia');
    expect(tr.subtotals.map((s) => [s.label, s.total_in])).toEqual([['MOTOS NUEVAS', 1400000], ['Sin cuenta bancaria', 94000]]);
    expect(r.opening_by_box).toEqual([{ label: 'Caja menor', amount: 100000 }]);
  });

  it('sin cajas ni cuentas no hay subtotales', () => {
    const r = groupTransactionsByMethod({ transactions: [tx[0], { ...tx[1], bank_account_id: null }] });
    r.groups.forEach((g) => expect(g.subtotals).toEqual([]));
  });

  it('omite medios sin movimientos y la base en cero', () => {
    const r = groupTransactionsByMethod({ transactions: [tx[3]], openingAmount: 0 });
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0].key).toBe('tarjeta');
    expect(r.opening_amount).toBe(0);
  });

  it('nombra medios desconocidos sin perder el original', () => {
    expect(methodLabel('cheque')).toBe('Cheque');
    expect(methodLabel('pago_movil')).toBe('Pago movil');
    expect(methodLabel('')).toBe('Sin medio');
  });
});
