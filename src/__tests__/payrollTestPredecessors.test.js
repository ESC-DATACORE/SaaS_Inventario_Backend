// Nóminas de prueba que se pueden ajustar en el set de habilitación: las
// aceptadas sin nota de ajuste aceptada, con datos leídos de su XML.
const mockFindAll = jest.fn();
jest.mock('../models', () => ({ DianEvent: { findAll: (...a) => mockFindAll(...a) } }));
jest.mock('../config/database', () => ({ sequelize: { transaction: jest.fn() } }));
jest.mock('../services/dian/dianKitAdapter', () => ({}));

const { payrollTestPredecessors } = require('../services/dian/dianAutoTestService');

const nieXml = (n, fecha) => `<NominaIndividual><Periodo FechaIngreso="2025-01-01" FechaLiquidacionInicio="2026-11-01" FechaLiquidacionFin="2026-11-30" FechaGen="${fecha}" />`
  + `<InformacionGeneral Version="V1.0" CUNE="c${n}" FechaGen="${fecha}" HoraGen="10:00:00-05:00" />`
  + `<Trabajador TipoDocumento="13" NumeroDocumento="1098765432" PrimerApellido="PEREZ" PrimerNombre="ANA" /></NominaIndividual>`;

test('lista las aceptadas sin nota de ajuste, con fecha, trabajador y periodo', async () => {
  mockFindAll
    .mockResolvedValueOnce([
      { invoice_number: 'NEP2', cufe: 'c2', request_xml: nieXml(2, '2026-12-20'), created_at: new Date() },
      { invoice_number: 'NEP1', cufe: 'c1', request_xml: nieXml(1, '2026-12-19'), created_at: new Date() },
    ])
    .mockResolvedValueOnce([
      { request_xml: '<NominaIndividualDeAjuste><Reemplazar><ReemplazandoPredecesor NumeroPred="NEP1" CUNEPred="c1" FechaGenPred="2026-12-19" /></Reemplazar></NominaIndividualDeAjuste>' },
    ]);
  const list = await payrollTestPredecessors('t');
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({
    number: 'NEP2', cune: 'c2', fecha_gen: '2026-12-20', employee_document: '1098765432',
    employee_name: 'ANA PEREZ', period_start: '2026-11-01', period_end: '2026-11-30',
  });
});

test('una nota Eliminar también cuenta como ajustada', async () => {
  mockFindAll
    .mockResolvedValueOnce([{ invoice_number: 'NEP3', cufe: 'c3', request_xml: nieXml(3, '2026-12-20'), created_at: new Date() }])
    .mockResolvedValueOnce([{ request_xml: '<Eliminar><EliminandoPredecesor NumeroPred="NEP3" CUNEPred="c3" FechaGenPred="2026-12-20" /></Eliminar>' }]);
  expect(await payrollTestPredecessors('t')).toHaveLength(0);
});
