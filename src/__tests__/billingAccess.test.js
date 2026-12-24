// Regla del control de acceso por cartera (services/billing/billingAccess.service.js).
const { cutDateFor, computeAccessState, accessBlock, noticeContent } = require('../services/billing/billingAccess.service');

const rule = { cut_day: 10, reminder_days: 3, grace_days: 5, suspend_after_invoices: 2 };
const inv = (due, balance = 149000) => ({ due, balance });

describe('cutDateFor', () => {
  test('vence antes o el día de corte → corte del mismo mes', () => {
    expect(cutDateFor('2027-01-01', 10)).toBe('2027-01-10');
    expect(cutDateFor('2027-01-10', 10)).toBe('2027-01-10');
  });
  test('vence después del corte → corte del mes siguiente (y cambio de año)', () => {
    expect(cutDateFor('2027-01-11', 10)).toBe('2027-02-10');
    expect(cutDateFor('2026-12-20', 10)).toBe('2027-01-10');
  });
});

describe('computeAccessState', () => {
  const at = (today, unpaid, graceUntil) => computeAccessState({ unpaid, today, rule, graceUntil });

  test('sin facturas pendientes → ok sin aviso', () => {
    const r = at('2027-01-15', []);
    expect(r.state).toBe('ok');
    expect(r.notice).toBeNull();
  });

  test('saldo en cero no cuenta', () => {
    expect(at('2027-02-20', [inv('2027-01-01', 0)]).state).toBe('ok');
  });

  test('antes de la ventana de aviso → ok sin aviso', () => {
    const r = at('2027-01-06', [inv('2027-01-01')]);
    expect(r.state).toBe('ok');
    expect(r.notice).toBeNull();
    expect(r.next_cut).toBe('2027-01-10');
  });

  test('3 días antes del corte → recordatorio', () => {
    const r = at('2027-01-07', [inv('2027-01-01')]);
    expect(r.state).toBe('ok');
    expect(r.notice).toEqual({ kind: 'reminder', key: 'rem:2027-01-10', cut: '2027-01-10' });
  });

  test('día de corte sin pagar → aviso con acceso completo', () => {
    const r = at('2027-01-10', [inv('2027-01-01')]);
    expect(r.state).toBe('warning');
    expect(r.read_only_from).toBe('2027-01-15');
    expect(r.notice).toBeNull();
  });

  test('pasados los días de gracia → solo lectura', () => {
    expect(at('2027-01-14', [inv('2027-01-01')]).state).toBe('warning');
    const r = at('2027-01-15', [inv('2027-01-01')]);
    expect(r.state).toBe('read_only');
    expect(r.notice).toEqual({ kind: 'read_only', key: 'ro:2027-01-10', cut: '2027-01-10' });
  });

  test('segunda factura emitida pero aún no en su corte → sigue en solo lectura', () => {
    const r = at('2027-02-05', [inv('2027-01-01'), inv('2027-02-01')]);
    expect(r.state).toBe('read_only');
    expect(r.overdue_count).toBe(1);
    expect(r.total_due).toBe(298000);
    expect(r.overdue_due).toBe(149000);
  });

  test('segunda factura vencida sin pagar → suspendida', () => {
    const r = at('2027-02-10', [inv('2027-01-01'), inv('2027-02-01')]);
    expect(r.state).toBe('suspended');
    expect(r.overdue_count).toBe(2);
    expect(r.notice).toEqual({ kind: 'suspended', key: 'susp:2027-02-10', cut: '2027-01-10' });
  });

  test('paga la más vieja → vuelve según lo que queda', () => {
    // Queda solo la de febrero, vencida el 10: aviso con acceso completo.
    expect(at('2027-02-11', [inv('2027-02-01')]).state).toBe('warning');
  });

  test('prórroga del superadmin → no pasa de aviso', () => {
    const unpaid = [inv('2027-01-01'), inv('2027-02-01')];
    expect(at('2027-02-12', unpaid, '2027-02-15').state).toBe('warning');
    expect(at('2027-02-16', unpaid, '2027-02-15').state).toBe('suspended');
  });

  test('día de corte propio de la empresa', () => {
    const r = computeAccessState({ unpaid: [inv('2027-01-01')], today: '2027-01-22', rule: { ...rule, cut_day: 25 } });
    expect(r.state).toBe('ok');
    expect(r.notice?.kind).toBe('reminder');
  });

  test('suspender con 1 factura → solo después de la gracia', () => {
    const one = { ...rule, suspend_after_invoices: 1 };
    expect(computeAccessState({ unpaid: [inv('2027-01-01')], today: '2027-01-12', rule: one }).state).toBe('warning');
    expect(computeAccessState({ unpaid: [inv('2027-01-01')], today: '2027-01-15', rule: one }).state).toBe('suspended');
  });
});

describe('accessBlock', () => {
  const tenant = (state, enabled = true) => ({ billing_control_enabled: enabled, billing_access_state: state });
  const req = (method, url, user = {}) => ({ method, originalUrl: url, user });

  test('sin control o en ok/aviso → nada se bloquea', () => {
    expect(accessBlock(tenant('suspended', false), req('POST', '/api/sales'))).toBeNull();
    expect(accessBlock(tenant('ok'), req('POST', '/api/sales'))).toBeNull();
    expect(accessBlock(tenant('warning'), req('DELETE', '/api/sales/1'))).toBeNull();
  });

  test('solo lectura: lee sí, escribe no', () => {
    expect(accessBlock(tenant('read_only'), req('GET', '/api/sales?page=1'))).toBeNull();
    expect(accessBlock(tenant('read_only'), req('POST', '/api/sales')).code).toBe('BILLING_READ_ONLY');
    expect(accessBlock(tenant('read_only'), req('PATCH', '/api/work-orders/1')).code).toBe('BILLING_READ_ONLY');
  });

  test('suspendida: solo estado de cuenta', () => {
    expect(accessBlock(tenant('suspended'), req('GET', '/api/sales')).code).toBe('BILLING_SUSPENDED');
    expect(accessBlock(tenant('suspended'), req('GET', '/api/billing-access/statement'))).toBeNull();
    expect(accessBlock(tenant('suspended'), req('POST', '/api/billing-access/refresh'))).toBeNull();
    expect(accessBlock(tenant('read_only'), req('POST', '/api/billing-access/refresh'))).toBeNull();
  });

  test('sesión de soporte (impersonación) nunca se bloquea', () => {
    expect(accessBlock(tenant('suspended'), req('POST', '/api/sales', { impersonated_by: 'x' }))).toBeNull();
  });
});

describe('noticeContent', () => {
  test('recordatorio con enlace y saldo', () => {
    const result = computeAccessState({ unpaid: [inv('2027-01-01')], today: '2027-01-07', rule });
    const c = noticeContent({ kind: 'reminder', companyName: 'Motos <Norte>', biller: 'ESC DATACORE S.A.S.', result, url: 'https://x/estado-cuenta/abc', rule });
    expect(c.subject).toMatch(/Recordatorio de pago/);
    expect(c.html).toContain('https://x/estado-cuenta/abc');
    expect(c.html).toContain('Motos &lt;Norte&gt;');
    expect(c.html).toContain('149.000');
    expect(c.whatsapp).toContain('https://x/estado-cuenta/abc');
  });
});
