// Orden de servicio impresa: variables, condiciones por tipo de orden y
// limpieza de la configuración que llega de la pantalla.
const {
  DEFAULT_CONDITIONS, getServiceOrderPrintSettings, sanitizeServiceOrderPrint,
  buildServiceOrderVars, fillTemplate, resolveConditions,
} = require('../services/workshop/serviceOrderPrint.service');
const { printableItems } = require('../services/workshop/serviceOrderPdf.service');

const tenant = (sop = {}) => ({
  company_name: 'Zona Motriz', business_name: 'ZONA MOTRIZ S.A.S', tax_id: '900147672', phone: '3176366857',
  address: 'Cra 48 No. 49 Sur 56', email: 'taller@zm.co',
  business_config: { service_order_print: sop, vehicle_intake: { storage_days: 2, storage_fee: 5000 } },
});

const order = (extra = {}) => ({
  order_number: 'OT-1336', received_at: '2026-12-17T14:24:00.000Z', mileage_in: 501,
  customer: { first_name: 'Duvian', last_name: 'Betancur', tax_id: '1025880534', mobile: '3012596926' },
  vehicle: { plate: 'QZF70I', brand: 'SYM', model: 'MG20B-NH190', year: 2027, color: 'GRIS', engine_number: 'XS164', vin: 'LXMMG' },
  ...extra,
});

describe('getServiceOrderPrintSettings', () => {
  test('sin configurar: apagado y con los textos base', () => {
    const s = getServiceOrderPrintSettings({});
    expect(s.enabled).toBe(false);
    expect(s.title).toBe('ORDEN DE SERVICIO');
    expect(s.received_documents).toEqual(['Matrícula', 'SOAT', 'Manual de garantía', 'Casco']);
    expect(s.claim_stub).toBe(true);
  });

  test('textos vacíos vuelven al texto base', () => {
    const s = getServiceOrderPrintSettings(tenant({ enabled: true, title: '  ', claim_note: '' }));
    expect(s.title).toBe('ORDEN DE SERVICIO');
    expect(s.claim_note).toMatch(/INDISPENSABLE/);
  });
});

describe('sanitizeServiceOrderPrint', () => {
  test('booleanos, recorta textos y limpia la lista de documentos', () => {
    const out = sanitizeServiceOrderPrint({
      enabled: 'si', show_prices: 0, title: 'x'.repeat(100), received_documents: [' SOAT ', '', null, 'Casco'], hacker: 'no',
    });
    expect(out).toEqual({ enabled: true, show_prices: false, title: 'x'.repeat(60), received_documents: ['SOAT', 'Casco'] });
  });
});

describe('buildServiceOrderVars + fillTemplate', () => {
  test('llena empresa, cliente, vehículo, OT y bodegaje (hora de Colombia)', () => {
    const vars = buildServiceOrderVars(order(), tenant());
    expect(vars).toMatchObject({
      razon_social: 'ZONA MOTRIZ S.A.S', nit: '900147672', cliente: 'Duvian Betancur', documento_cliente: '1025880534',
      placa: 'QZF70I', marca: 'SYM', linea: 'MG20B-NH190', modelo: '2027', motor: 'XS164', chasis: 'LXMMG',
      ot: 'OT-1336', fecha: '17/12/2026', dias_bodegaje: '2', tarifa_bodegaje: '$5.000',
      autorizado: 'Duvian Betancur', documento_autorizado: '1025880534',
    });
    expect(vars.hora).toMatch(/09:24/);
  });

  test('retira el conductor por defecto; se puede autorizar a otra persona', () => {
    const driver = { first_name: 'Ana', last_name: 'Ruiz', tax_id: '555' };
    const withDriver = order({ driver_customer_id: 'd1', driver });
    expect(buildServiceOrderVars(withDriver, tenant())).toMatchObject({ autorizado: 'Ana Ruiz', documento_autorizado: '555' });
    expect(buildServiceOrderVars(withDriver, tenant(), { authorizedName: 'Pedro', authorizedDoc: '9' }))
      .toMatchObject({ autorizado: 'Pedro', documento_autorizado: '9' });
  });

  test('variable sin dato = línea para llenar; desconocida queda igual', () => {
    expect(fillTemplate('{{placa}} {{color}} {{nada}}', { placa: 'ABC', color: '' })).toBe('ABC ________ {{nada}}');
  });
});

describe('resolveConditions', () => {
  const s = (conditions) => getServiceOrderPrintSettings(tenant({ conditions }));
  test('tipo de orden con condiciones propias > empresa > texto base', () => {
    expect(resolveConditions(order({ order_type: { service_conditions: 'Garantía SYM' } }), s('Propias'))).toBe('Garantía SYM');
    expect(resolveConditions(order({ order_type: { service_conditions: '  ' } }), s('Propias'))).toBe('Propias');
    expect(resolveConditions(order(), s(''))).toBe(DEFAULT_CONDITIONS);
  });
});

describe('printableItems', () => {
  test('todas las líneas con su estado; valor unitario = total / cantidad (con IVA)', () => {
    const items = printableItems({
      items: [
        { id: 'a', product_name: 'Aceite', quantity: 2, unit_price: 50000, total: 119000, approval_status: 'aprobado', product: { sku: 'RP-1' } },
        { id: 'b', product_name: 'Rechazado', quantity: 1, unit_price: 1, total: 1, approval_status: 'rechazado' },
        { id: 'c', product_name: 'Pendiente', quantity: 1, unit_price: 10, total: 10, approval_status: 'pendiente' },
      ],
    });
    expect(items.map((i) => i.name)).toEqual(['Aceite', 'Rechazado', 'Pendiente']);
    expect(items[0]).toMatchObject({ code: 'RP-1', unit: 59500, total: 119000, approval: 'aprobado' });
    expect(items.map((i) => i.approval)).toEqual(['aprobado', 'rechazado', 'pendiente']);
  });
});

describe('approvalSummary', () => {
  const { approvalSummary } = require('../services/workshop/workOrderApproval');
  test('total del servicio = aprobado (con descuento) + pendiente + no aprobado', () => {
    const s = approvalSummary({
      total_amount: 90000, // 100000 aprobado - 10000 de descuento
      items: [
        { total: 100000, approval_status: 'aprobado' },
        { total: 248000, approval_status: 'pendiente' },
        { total: 45000, approval_status: 'rechazado' },
      ],
    });
    expect(s).toEqual({ hasNonApproved: true, approved: 90000, pending: 248000, rejected: 45000, service: 383000 });
  });
  test('sin estado = aprobado: no hay desglose', () => {
    expect(approvalSummary({ total_amount: 5, items: [{ total: 5 }] }).hasNonApproved).toBe(false);
  });
});
