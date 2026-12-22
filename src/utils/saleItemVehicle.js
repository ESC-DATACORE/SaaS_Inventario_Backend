// Datos de la moto/vehículo vendido en una línea de venta (sale_items.vehicle_details).
// Se toman del RUNT por VIN/chasis (la moto nueva aún no tiene placa ni dueño)
// o se digitan, y van en el detalle del producto: PDF, tirilla y factura DIAN.

const FIELDS = [
  ['brand', 'Marca'],
  ['line', 'Línea'],
  ['model', 'Modelo'],
  ['chassis', 'Chasis'],
  ['vin', 'VIN'],
  ['engine_number', 'Motor'],
  ['color', 'Color'],
  ['cylinder', 'Cilindraje'],
];

const MAX_LEN = 60;

/** Limpia lo que llega del cliente: solo los campos conocidos, texto corto. Null si no hay nada. */
function sanitizeVehicleDetails(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [key] of FIELDS) {
    const v = raw[key];
    if (v === null || v === undefined) continue;
    const s = String(v).replace(/\s+/g, ' ').trim().slice(0, MAX_LEN);
    if (s) out[key] = s;
  }
  // El VIN de una moto suele ser el mismo número de chasis: no se repite.
  if (out.vin && out.chassis && out.vin.toUpperCase() === out.chassis.toUpperCase()) delete out.vin;
  if (out.vin && !out.chassis) { out.chassis = out.vin; delete out.vin; }
  return Object.keys(out).length ? out : null;
}

/** Para los .push() de líneas en crear/editar venta. */
function pickVehicleDetails(item) {
  return { vehicle_details: sanitizeVehicleDetails(item?.vehicle_details) };
}

function cylinderText(v) {
  return /^\d+(\.\d+)?$/.test(v) ? `${v} cc` : v;
}

/** Pares [etiqueta, valor] en el orden de impresión. */
function vehicleDetailPairs(details) {
  const d = sanitizeVehicleDetails(details);
  if (!d) return [];
  return FIELDS.filter(([k]) => d[k]).map(([k, label]) => [label, k === 'cylinder' ? cylinderText(d[k]) : d[k]]);
}

/** "Marca: SYM · Línea: NHX 125 · Modelo: 2027 · Chasis: … · Motor: … · Color: Negro · Cilindraje: 125 cc" */
function vehicleDetailsText(details, sep = ' · ') {
  return vehicleDetailPairs(details).map(([l, v]) => `${l}: ${v}`).join(sep);
}

/** Descripción de la línea para la factura electrónica: nombre + datos del vehículo. */
function lineDescriptionWithVehicle(name, details) {
  const text = vehicleDetailsText(details, ', ');
  return text ? `${name} - ${text}` : name;
}

module.exports = {
  sanitizeVehicleDetails, pickVehicleDetails, vehicleDetailPairs, vehicleDetailsText, lineDescriptionWithVehicle,
};
