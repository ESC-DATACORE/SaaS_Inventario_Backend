// NIE014/NIE036/NIE051: DepartamentoEstado es el código de la tabla 5.4.2,
// no el nombre que guarda dian_config.dept.
const { departmentCode } = require('../services/dian/payrollXmlBuilder');

test('sale de los 2 primeros dígitos del municipio', () => {
  expect(departmentCode('05001', 'Antioquia')).toBe('05');
  expect(departmentCode('11001', 'Cundinamarca')).toBe('11');
});

test('sin municipio se busca por nombre, con o sin tildes', () => {
  expect(departmentCode('', 'Cundinamarca')).toBe('25');
  expect(departmentCode(null, 'Bogotá D.C.')).toBe('11');
  expect(departmentCode(null, 'ATLÁNTICO')).toBe('08');
  expect(departmentCode(null, '68')).toBe('68');
});
