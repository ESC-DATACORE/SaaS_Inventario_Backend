// Normalización de Negocios y Actas de entrega de Impulsa (fase 3).
const fs = require('fs');
const path = require('path');
const { normalizeNegocio, normalizeActa, draftSignature, ownerFromDoc } = require('../services/impulsa/negocioPayload');
const { ImpulsaPayloadError } = require('../services/impulsa/otPayload');

const SAMPLES = path.join(__dirname, '..', '..', '..', '00 - Documentación', 'impulsa-muestras', 'eventos-http');
const negocio = {
  ID: 7, IDCotizacion: 3, CodigoEstado: 'ap', NombreEstado: 'Aprobado', DocumentoPropietario: '1.012.345.678', NombrePropietario: 'Juan Carlos Prueba Gómez',
  CodigoFuenteRecursos: 'CRE', NombreFuenteRecursos: 'Crédito', PagoContado: false, CuotaInicial: 500000,
  CodigoVehiculo: 'vh001', DescripcionVehiculo: 'Moto', Motor: 'M1', Serie: 'S1', Precio: 5000000, DescuentoPorcentaje: false, Descuento: 200000,
  TotalVehiculo: 4800000, TotalRepuestos: 216000, TotalServicios: 0, TotalVueltas: 350000, Modelo: '2026', Color: 'Rojo', Marca: 'Marca', Linea: 'Línea',
  Repuestos: [{ Codigo: 'rep-1', Descripcion: 'Casco', Cantidad: 2, ValorUnitario: 120000, DescuentoPorcentaje: true, Descuento: 10, TotalItem: null }],
  VueltasTransito: [{ CodigoTransito: 'MAT', NombreTransito: 'Matrícula', CodigoItem: 'MAT001', Precio: 350000, Descuento: 0, TotalItem: 350000 }],
};

describe('normalizeNegocio', () => {
  test('arma vehículo, repuestos y vueltas con sus totales', () => {
    const n = normalizeNegocio(negocio);
    expect(n.externalId).toBe('7');
    expect(n.statusCode).toBe('AP');
    expect(n.owner).toMatchObject({ taxId: '1012345678', isCompany: false, documentType: '13', firstName: 'Juan Carlos', lastName: 'Prueba Gómez' });
    expect(n.lines).toEqual([
      expect.objectContaining({ kind: 'vehicle', code: 'VH001', quantity: 1, gross: 5000000, total: 4800000 }),
      // Descuento en %: 10 % de 240.000 (sin TotalItem se calcula).
      expect.objectContaining({ kind: 'part', code: 'REP-1', quantity: 2, gross: 240000, total: 216000 }),
      expect.objectContaining({ kind: 'transit', code: 'MAT001', transitCode: 'MAT', total: 350000 }),
    ]);
    expect(n.declaredTotal).toBe(5366000);
    expect(n.payment).toEqual({ cash: false, sourceCode: 'CRE', sourceName: 'Crédito', downPayment: 500000 });
    expect(n.vehicle).toMatchObject({ code: 'VH001', year: 2026, engineNumber: 'M1', vin: 'S1' });
  });

  test('NIT de empresa (9 dígitos que empieza en 8 o 9)', () => {
    expect(ownerFromDoc('900123456-7', 'MOTOS SAS')).toMatchObject({ taxId: '900123456', isCompany: true, documentType: '31', businessName: 'MOTOS SAS' });
  });

  test('sin ID o sin documento del propietario es un error de datos', () => {
    expect(() => normalizeNegocio({ ...negocio, ID: null })).toThrow(ImpulsaPayloadError);
    expect(() => normalizeNegocio({ ...negocio, DocumentoPropietario: '' })).toThrow(ImpulsaPayloadError);
  });

  test('el ejemplo oficial de Impulsa se normaliza', () => {
    const n = normalizeNegocio(JSON.parse(fs.readFileSync(path.join(SAMPLES, 'ejemplo_Negocio.json'), 'utf8')));
    expect(n.lines.map((l) => l.total)).toEqual([5000000, 120000, 350000]);
    expect(n.declaredTotal).toBe(5470000);
  });
});

describe('normalizeActa', () => {
  test('placa, matrícula, SOAT y enlace', () => {
    const a = normalizeActa({ IDNegocio: 7, Consecutivo: 1, Placa: 'abc-12d', Matricula: 350000, Soat: 420000, RutaActa: 'https://x/acta.pdf', Estado: 'GE' });
    expect(a).toMatchObject({ negocioId: '7', plate: 'ABC12D', matricula: 350000, soat: 420000, url: 'https://x/acta.pdf', annulled: false });
  });

  test('placa de ejemplo o vacía = sin placa; anulación detectada; enlace no http ignorado', () => {
    const a = normalizeActa({ IDNegocio: 7, Placa: 'XXX000', RutaActa: 'acta.pdf', MotivoAnulacion: 'Error' });
    expect(a.plate).toBeNull();
    expect(a.url).toBeNull();
    expect(a.annulled).toBe(true);
    expect(() => normalizeActa({ Placa: 'ABC12D' })).toThrow(ImpulsaPayloadError);
  });
});

test('draftSignature cambia solo si cambian cliente, placa o líneas', () => {
  const base = { customerId: 'c1', plate: null, items: [{ product_id: 'p1', quantity: 1, unit_price: 100, discount_percentage: 0 }] };
  expect(draftSignature(base)).toBe(draftSignature({ ...base, notes: 'otra cosa' }));
  expect(draftSignature(base)).not.toBe(draftSignature({ ...base, plate: 'ABC12D' }));
  expect(draftSignature(base)).not.toBe(draftSignature({ ...base, items: [{ ...base.items[0], discount_percentage: 4 }] }));
});
