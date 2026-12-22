// backend/src/services/workshop/serviceOrderPrint.service.js
//
// Formato impreso de "Orden de servicio" (recepción del vehículo con
// condiciones, firmas y desprendible para reclamarlo) y "Autorización de
// retiro". Cada empresa lo activa y personaliza en Configuración → Taller;
// vive en tenant.business_config.service_order_print.
//
// Los textos usan variables {{nombre}} (mismo estilo que el acta de ingreso,
// ver data/legal/standardDocuments.js) que se llenan con los datos de la
// empresa, del cliente, del vehículo y de la OT al imprimir. Un tipo de orden
// puede traer sus propias condiciones (work_order_types.service_conditions),
// que reemplazan las de la empresa.

const { getConsentSettings } = require('../legal/consent.service');
const { fmtCoDate, fmtCoDateTime } = require('../../utils/colombiaTime');

const DEFAULT_CONDITIONS = [
  'Toda reparación tiene garantía de 1 mes en la mano de obra.',
  'En caso de pérdida de la orden de servicio, el vehículo solo será entregado al titular de la tarjeta de propiedad.',
  'Si pasados {{dias_bodegaje}} días después de haber sido notificado que el vehículo aquí descrito se encuentra listo éste no es retirado, se cobrará por concepto de parqueadero {{tarifa_bodegaje}} por día.',
  'Después de 2 meses de notificada la reparación sin que el vehículo sea retirado, se dispondrá de éste de acuerdo con la ley.',
  'Causales de pérdida de la garantía: el uso indebido del bien, la manipulación de un tercero y no acatar las instrucciones del manual de servicio.',
  'Para peticiones, quejas o reclamos, el plazo máximo de respuesta es de 15 días hábiles.',
  '{{razon_social}} no se hace responsable por el funcionamiento de accesorios, luces, alarmas o elementos que no sean originales del vehículo.',
  'No se responde por objetos que no hayan sido debidamente inventariados al momento de la recepción del vehículo, ni por daños o pérdidas reportados después de abandonar nuestras instalaciones.',
  'Autorizo al taller para que, una vez terminada la reparación, saque a probar mi vehículo dentro del circuito que tenga fijado, y lo exonero por daños, hurto, robo, incendio, asonada o alteración del orden público y otros.',
  'Autorizo expresamente al taller para efectuar reparaciones, ajustes y cualquier otra intervención por fuera de sus instalaciones, utilizando a terceras personas, naturales o jurídicas, para lo cual autorizo el desplazamiento del vehículo por cualquier medio.',
  'Autorizo al taller a realizar la disposición final de los repuestos retirados si no son reclamados en un lapso de 24 horas después de retirado el vehículo.',
  'Para dar cumplimiento a la Ley 1581 de 2012 y al Decreto 1377 de 2013, le informamos que sus datos personales están en nuestra base de datos y que usted podrá ejercer los derechos que le asisten como titular de los mismos, de acuerdo con lo previsto en las normas citadas.',
].join(' ');

const DEFAULT_SETTINGS = {
  enabled: false,
  title: 'ORDEN DE SERVICIO',
  show_prices: true,
  conditions: '',            // vacío = DEFAULT_CONDITIONS
  acceptance_text: 'En constancia de haber leído, entendido y aceptado las anteriores condiciones, firmo la orden de servicio en el espacio indicado con nombre y firma.',
  received_documents: ['Matrícula', 'SOAT', 'Manual de garantía', 'Casco'],
  customer_signature_label: 'FIRMA CLIENTE RECEPCIÓN',
  staff_signature_label: 'FIRMA DEL ENCARGADO EN EL TALLER - RECEPCIÓN',
  claim_stub: true,
  claim_note: 'Es INDISPENSABLE presentar este desprendible para hacerle entrega de su vehículo.',
  claim_conditions: '',      // condiciones impresas en el desprendible (vacío = sin condiciones)
  pickup_enabled: true,
  pickup_text: 'AUTORIZO AL SEÑOR(A) {{autorizado}} CON C.C. No. {{documento_autorizado}} PARA RETIRAR EL VEHÍCULO {{marca}} {{linea}} DE PLACAS {{placa}}.',
  pickup_include_conditions: true,
};

// Variables disponibles (la pantalla de configuración las muestra).
const VARIABLES = [
  { key: 'razon_social', label: 'Nombre de la empresa' },
  { key: 'nit', label: 'NIT de la empresa' },
  { key: 'direccion', label: 'Dirección de la empresa' },
  { key: 'telefono', label: 'Teléfono de la empresa' },
  { key: 'correo', label: 'Correo de la empresa' },
  { key: 'cliente', label: 'Nombre del cliente' },
  { key: 'documento_cliente', label: 'Documento del cliente' },
  { key: 'telefono_cliente', label: 'Teléfono del cliente' },
  { key: 'placa', label: 'Placa' },
  { key: 'marca', label: 'Marca' },
  { key: 'linea', label: 'Línea' },
  { key: 'modelo', label: 'Modelo (año)' },
  { key: 'color', label: 'Color' },
  { key: 'motor', label: 'Número de motor' },
  { key: 'chasis', label: 'Chasis / VIN' },
  { key: 'kilometraje', label: 'Kilometraje de ingreso' },
  { key: 'ot', label: 'Número de la orden' },
  { key: 'tipo_orden', label: 'Tipo de orden' },
  { key: 'fecha', label: 'Fecha de ingreso' },
  { key: 'hora', label: 'Hora de ingreso' },
  { key: 'autorizado', label: 'Persona autorizada para retirar' },
  { key: 'documento_autorizado', label: 'Documento de la persona autorizada' },
  { key: 'dias_bodegaje', label: 'Días antes de cobrar bodegaje' },
  { key: 'tarifa_bodegaje', label: 'Tarifa de bodegaje' },
];

const str = (v, max = 4000) => (typeof v === 'string' ? v.slice(0, max) : '');

function getServiceOrderPrintSettings(tenant) {
  const raw = tenant?.business_config?.service_order_print || {};
  const s = { ...DEFAULT_SETTINGS, ...raw };
  if (!Array.isArray(s.received_documents)) s.received_documents = DEFAULT_SETTINGS.received_documents;
  s.received_documents = s.received_documents.map((d) => String(d || '').trim()).filter(Boolean).slice(0, 12);
  for (const k of ['title', 'acceptance_text', 'customer_signature_label', 'staff_signature_label', 'claim_note', 'pickup_text']) {
    if (typeof s[k] !== 'string' || !s[k].trim()) s[k] = DEFAULT_SETTINGS[k];
  }
  s.conditions = str(s.conditions, 20000);
  s.claim_conditions = str(s.claim_conditions, 4000);
  return s;
}

// Limpia lo que llega de la pantalla antes de guardarlo en business_config.
function sanitizeServiceOrderPrint(input) {
  if (!input || typeof input !== 'object') return undefined;
  const out = {};
  for (const k of ['enabled', 'show_prices', 'claim_stub', 'pickup_enabled', 'pickup_include_conditions']) {
    if (k in input) out[k] = !!input[k];
  }
  for (const [k, max] of [['title', 60], ['acceptance_text', 1000], ['customer_signature_label', 80], ['staff_signature_label', 80], ['claim_note', 300], ['pickup_text', 1500], ['conditions', 20000], ['claim_conditions', 4000]]) {
    if (k in input) out[k] = str(input[k], max);
  }
  if ('received_documents' in input) {
    out.received_documents = (Array.isArray(input.received_documents) ? input.received_documents : [])
      .map((d) => str(String(d ?? ''), 60).trim()).filter(Boolean).slice(0, 12);
  }
  return out;
}

const personName = (p) => (p ? (p.business_name || `${p.first_name || ''} ${p.last_name || ''}`.trim()) : '');

function buildServiceOrderVars(order, tenant, { authorizedName, authorizedDoc } = {}) {
  const intake = getConsentSettings(tenant).vehicle_intake;
  const dian = tenant?.dian_config || {};
  const c = order.customer || {};
  const v = order.vehicle || {};
  // Por defecto retira el conductor (si la OT lo tiene), si no el cliente.
  const pickupPerson = order.driver_customer_id && order.driver ? order.driver : c;
  const fee = Number(intake.storage_fee);
  return {
    razon_social: tenant?.business_name || tenant?.company_name || '',
    nit: tenant?.tax_id || dian.nit || '',
    direccion: tenant?.address || '',
    telefono: tenant?.phone || '',
    correo: tenant?.email || '',
    cliente: personName(c),
    documento_cliente: c.tax_id || '',
    telefono_cliente: c.mobile || c.phone || '',
    placa: v.plate || '',
    marca: v.brand || '',
    linea: v.model || '',
    modelo: v.year ? String(v.year) : '',
    color: v.color || '',
    motor: v.engine_number || '',
    chasis: v.vin || '',
    kilometraje: order.mileage_in != null ? Number(order.mileage_in).toLocaleString('es-CO') : '',
    ot: order.order_number || '',
    tipo_orden: order.order_type?.name || '',
    fecha: order.received_at ? fmtCoDate(order.received_at, { day: '2-digit', month: '2-digit', year: 'numeric' }) : '',
    hora: order.received_at ? fmtCoDateTime(order.received_at, { hour: '2-digit', minute: '2-digit' }) : '',
    autorizado: (authorizedName || '').trim() || personName(pickupPerson),
    documento_autorizado: (authorizedDoc || '').trim() || pickupPerson.tax_id || '',
    dias_bodegaje: String(intake.storage_days ?? ''),
    tarifa_bodegaje: Number.isFinite(fee) && fee > 0 ? `$${fee.toLocaleString('es-CO')}` : (intake.storage_fee || ''),
  };
}

// Variables desconocidas quedan tal cual (se ve el error al imprimir);
// conocidas sin dato quedan como una línea para llenar a mano.
function fillTemplate(template, vars) {
  return String(template || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, key) => {
    if (!(key in vars)) return m;
    return vars[key] || '________';
  });
}

// Condiciones a imprimir: las del tipo de orden, si tiene; si no, las de la
// empresa; si no escribió nada, las de Pitbox.
function resolveConditions(order, settings) {
  const own = order.order_type?.service_conditions;
  if (own && own.trim()) return own;
  return settings.conditions?.trim() ? settings.conditions : DEFAULT_CONDITIONS;
}

module.exports = {
  DEFAULT_CONDITIONS,
  DEFAULT_SETTINGS,
  VARIABLES,
  getServiceOrderPrintSettings,
  sanitizeServiceOrderPrint,
  buildServiceOrderVars,
  fillTemplate,
  resolveConditions,
};
