const {
  sanitizeVehicleDetails, pickVehicleDetails, vehicleDetailsText, lineDescriptionWithVehicle,
} = require('../utils/saleItemVehicle');

describe('saleItemVehicle', () => {
  test('limpia campos desconocidos y vacíos', () => {
    expect(sanitizeVehicleDetails({ brand: ' SYM ', foo: 'x', color: '' })).toEqual({ brand: 'SYM' });
    expect(sanitizeVehicleDetails({})).toBeNull();
    expect(sanitizeVehicleDetails(null)).toBeNull();
    expect(sanitizeVehicleDetails('texto')).toBeNull();
  });

  test('VIN igual al chasis no se repite; VIN solo pasa a chasis', () => {
    expect(sanitizeVehicleDetails({ chassis: 'abc123', vin: 'ABC123' })).toEqual({ chassis: 'abc123' });
    expect(sanitizeVehicleDetails({ vin: 'LXYJCN' })).toEqual({ chassis: 'LXYJCN' });
  });

  test('texto en orden con cilindraje en cc', () => {
    const d = { cylinder: '125', color: 'Negro', brand: 'SYM', line: 'NHX 125', model: '2027', chassis: 'C1', engine_number: 'M1' };
    expect(vehicleDetailsText(d)).toBe('Marca: SYM · Línea: NHX 125 · Modelo: 2027 · Chasis: C1 · Motor: M1 · Color: Negro · Cilindraje: 125 cc');
  });

  test('descripción de la línea para la DIAN', () => {
    expect(lineDescriptionWithVehicle('Moto NHX', { brand: 'SYM', chassis: 'C1' })).toBe('Moto NHX - Marca: SYM, Chasis: C1');
    expect(lineDescriptionWithVehicle('Aceite', null)).toBe('Aceite');
  });

  test('pickVehicleDetails siempre devuelve la llave', () => {
    expect(pickVehicleDetails({})).toEqual({ vehicle_details: null });
    expect(pickVehicleDetails({ vehicle_details: { motor: 'x', engine_number: 'E9' } })).toEqual({ vehicle_details: { engine_number: 'E9' } });
  });
});
