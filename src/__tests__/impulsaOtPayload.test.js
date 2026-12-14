// Archivo de OT de Impulsa (services/impulsa/otPayload.js). Fixtures: las 5
// muestras reales del ambiente de pruebas de Impulsa (21-oct-2026), con los
// datos personales reemplazados. Mismo formato: UTF-8 con BOM.
const fs = require('fs');
const path = require('path');
const {
  parseOtFile, normalizeOt, linesSignature, sha256, externalIdFromFileName, ImpulsaPayloadError,
} = require('../services/impulsa/otPayload');

const DIR = path.join(__dirname, 'fixtures', 'impulsa');
const FILES = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
const load = (name) => {
  const buf = fs.readFileSync(path.join(DIR, name));
  return { buf, raw: parseOtFile(buf), n: normalizeOt(parseOtFile(buf), { fileName: name }) };
};

test('las 5 muestras traen BOM y se leen igual', () => {
  expect(FILES).toHaveLength(5);
  for (const f of FILES) {
    const { buf, n } = load(f);
    expect(buf.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(n.externalId).toBe('74');
  }
});

test('cliente: tipo DIAN, documento, ciudad DIVIPOLA (depto + ciudad)', () => {
  const { n } = load(FILES[0]);
  expect(n.customer).toMatchObject({
    documentType: '13', taxId: '1012345678', dv: '3', isCompany: false,
    firstName: 'JUAN CARLOS', lastName: 'PRUEBA', cityCode: '41001',
    email: 'cliente.prueba@example.com', paymentTerms: 0,
  });
  expect(n.vehicle).toMatchObject({ plate: 'XYZ12A', vin: '9FLTEST0000000001', engineNumber: 'MOTORTEST001', brand: 'BAJAJ', model: 'BOXER CT 100', year: 2018 });
  expect(n.mileage).toBe(15000);
  expect(n.branchCode).toBe('DM03');
  expect(n.status).toBeNull(); // el archivo no trae el estado
});

test('ValorServicio es el total de la línea: precio unitario = total / cantidad', () => {
  const { n } = load('ORD_74_20261021022652.json');
  const b001 = n.lines.find((l) => l.code === 'B001');
  expect(b001).toMatchObject({ quantity: 2, lineTotal: 100000, unitPrice: 50000, warehouseCode: '01' });
  const mo = n.lines.find((l) => l.code === 'AC110');
  expect(mo).toMatchObject({ quantity: 1, lineTotal: 30000, unitPrice: 30000 });
});

test('ValorTotal del encabezado no se usa (viene errado en la última muestra)', () => {
  const { n } = load('ORD_74_20261021022652.json');
  const sum = n.lines.reduce((s, l) => s + l.lineTotal, 0);
  expect(sum).toBe(180000);
  expect(n.declaredTotal).toBe(280000);
});

test('firma de líneas: no depende del orden; cambia si cambia una cantidad', () => {
  const a = load('ORD_74_20261021022256.json').n.lines;
  const b = load('ORD_74_20261021022652.json').n.lines;
  expect(linesSignature(a)).not.toBe(linesSignature(b)); // B001 pasó de 1 a 2
  expect(linesSignature([...a].reverse())).toBe(linesSignature(a));
});

test('el hash del archivo identifica el contenido', () => {
  const x = load(FILES[0]).buf;
  expect(sha256(x)).toHaveLength(64);
  expect(sha256(x)).toBe(sha256(Buffer.from(x)));
  expect(sha256(x)).not.toBe(sha256(load(FILES[1]).buf));
});

test('errores claros: JSON inválido, sin cliente, sin placa, otro tipo de documento', () => {
  expect(() => parseOtFile('﻿{no es json')).toThrow(ImpulsaPayloadError);
  const base = load(FILES[0]).raw;
  expect(() => normalizeOt({ ...base, Cliente: { ...base.Cliente, Nit: '' } })).toThrow(/documento del cliente/);
  expect(() => normalizeOt({ ...base, Vehiculo: { ...base.Vehiculo, Placa: ' ' } })).toThrow(/placa/);
  expect(() => normalizeOt({ ...base, TipoDocumento: 'Negocio' })).toThrow(/no soportado/);
});

test('el número de OT se puede sacar del nombre del archivo', () => {
  expect(externalIdFromFileName('ORD_1234_20261021021058.json')).toBe('1234');
  expect(externalIdFromFileName('otro.json')).toBeNull();
  const base = load(FILES[0]).raw;
  const { NumeroDocumentoImpulsa, ...sinNumero } = base;
  expect(normalizeOt(sinNumero, { fileName: 'ORD_99_20261021021058.json' }).externalId).toBe('99');
});

test('NIT de empresa: tipo 31 usa la razón social', () => {
  const base = load(FILES[0]).raw;
  const n = normalizeOt({ ...base, Cliente: { ...base.Cliente, TipoDocumento: '31', Nit: '900.123.456', RazonSocial: 'MOTOS SAS' } });
  expect(n.customer).toMatchObject({ isCompany: true, taxId: '900123456', businessName: 'MOTOS SAS' });
});
