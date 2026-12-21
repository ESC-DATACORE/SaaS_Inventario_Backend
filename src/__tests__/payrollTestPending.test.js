// "En proceso de validación" (StatusCode 0) no es un rechazo: el envío queda
// pendiente y se vuelve a consultar.
jest.mock('../config/database', () => ({ sequelize: { transaction: jest.fn() } }));
jest.mock('../services/dian/dianKitAdapter', () => ({}));
const { isPendingStatus } = require('../services/dian/dianApiService');
const { payrollTestOutcome } = require('../services/dian/dianAutoTestService');

test('código 0 / sin código / 99 sin reglas = pendiente; 99 con reglas = final', () => {
  expect(isPendingStatus({ statusCode: '0', statusDescription: 'En proceso de validación' })).toBe(true);
  expect(isPendingStatus({ statusCode: null })).toBe(true);
  expect(isPendingStatus({ statusCode: '99', errors: [] })).toBe(true);
  expect(isPendingStatus({ statusCode: '99', errors: ['Regla: NIE014'] })).toBe(false);
  expect(isPendingStatus({ statusCode: '00', isValid: true })).toBe(false);
  expect(isPendingStatus({ isFault: true, statusCode: 's:Sender' })).toBe(false);
});

test('el resultado del set: aceptado, en proceso o rechazado', () => {
  expect(payrollTestOutcome({ isValid: true, statusCode: '00', zipKey: 'z' })).toMatchObject({ accepted: true, status: 'accepted' });
  expect(payrollTestOutcome({ statusCode: '0', statusDescription: 'En proceso de validación', zipKey: 'z' }))
    .toMatchObject({ accepted: false, pending: true, status: 'sent' });
  expect(payrollTestOutcome({ statusCode: '99', errors: ['Regla: NIE051'], statusMessage: 'Documento con errores', zipKey: 'z' }))
    .toMatchObject({ pending: false, status: 'rejected', errorMessage: 'Documento con errores' });
});
