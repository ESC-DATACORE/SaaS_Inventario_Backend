// backend/src/services/impulsa/negocioPayload.js
//
// Normaliza los eventos HTTP de Impulsa de la fase 3: Negocio (venta de una
// moto) y Acta de entrega. Sin acceso a base de datos (fácil de probar).
// Ejemplos: "00 - Documentación/impulsa-muestras/eventos-http/".
//
// Montos: igual que en la OT, los valores de Impulsa son de venta al público
// (IVA incluido). Para cada línea se toma el total de la línea (TotalVehiculo /
// TotalItem) como el valor que se cobra; si es menor que precio × cantidad, la
// diferencia se pasa a la venta como descuento de la línea.

const crypto = require('crypto');
const { ImpulsaPayloadError } = require('./otPayload');

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v) => (v === null || v === undefined ? '' : String(v).trim());
const code = (v) => str(v).toUpperCase();
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/** "1.012.345.678-3" → "1012345678" (misma llave que el importador de OT). */
const docKey = (v) => str(v).split('-')[0].toUpperCase().replace(/[^0-9A-Z]/g, '');

/** Descuento de Impulsa en pesos: DescuentoPorcentaje dice si Descuento es % o $. */
function discountValue(gross, discount, isPct) {
  const d = num(discount) || 0;
  if (d <= 0) return 0;
  return isPct ? gross * d / 100 : d;
}

function line(kind, { code: c, description, quantity, gross, total, discount, discountIsPct }) {
  const g = round2(gross || 0);
  const t = total !== null && total !== undefined ? round2(total) : round2(g - discountValue(g, discount, discountIsPct));
  return { kind, code: c, description: str(description), quantity, gross: g, total: t };
}

/** Persona natural salvo un NIT de empresa (9 dígitos que empieza en 8 o 9). */
function ownerFromDoc(doc, name) {
  const taxId = docKey(doc);
  const isCompany = /^[89]\d{8}$/.test(taxId);
  const fullName = str(name);
  const parts = fullName.split(/\s+/).filter(Boolean);
  // Nombre de 3+ palabras: las dos últimas son los apellidos (uso común en Colombia).
  const split = parts.length >= 3 ? parts.length - 2 : 1;
  return {
    taxId,
    isCompany,
    documentType: isCompany ? '31' : '13',
    dv: null,
    businessName: fullName,
    firstName: isCompany ? fullName : parts.slice(0, split).join(' '),
    lastName: isCompany ? null : (parts.slice(split).join(' ') || null),
    email: null,
    phone: null,
    address: null,
    cityCode: null,
    cityName: null,
    deptName: null,
    paymentTerms: null,
    flags: {},
  };
}

function normalizeNegocio(p) {
  if (!p || typeof p !== 'object') throw new ImpulsaPayloadError('El negocio no es un objeto JSON');
  const id = str(p.ID);
  if (!id) throw new ImpulsaPayloadError('El negocio no trae ID');
  const owner = ownerFromDoc(p.DocumentoPropietario, p.NombrePropietario);
  if (!owner.taxId) throw new ImpulsaPayloadError(`El negocio ${id} no trae el documento del propietario`);

  const lines = [];
  const vehicleCode = code(p.CodigoVehiculo);
  const price = num(p.Precio);
  const vehicleTotal = num(p.TotalVehiculo);
  if (vehicleCode || price || vehicleTotal) {
    lines.push(line('vehicle', {
      code: vehicleCode,
      description: p.DescripcionVehiculo,
      quantity: 1,
      gross: price ?? vehicleTotal ?? 0,
      total: vehicleTotal,
      discount: p.Descuento,
      discountIsPct: !!p.DescuentoPorcentaje,
    }));
  }
  for (const r of Array.isArray(p.Repuestos) ? p.Repuestos : []) {
    const qty = num(r.Cantidad) ?? 1;
    lines.push(line('part', {
      code: code(r.Codigo),
      description: r.Descripcion,
      quantity: qty,
      gross: (num(r.ValorUnitario) || 0) * qty,
      total: num(r.TotalItem),
      discount: r.Descuento,
      discountIsPct: !!r.DescuentoPorcentaje,
    }));
  }
  for (const v of Array.isArray(p.VueltasTransito) ? p.VueltasTransito : []) {
    lines.push({
      ...line('transit', {
        code: code(v.CodigoItem) || code(v.CodigoTransito),
        description: v.NombreTransito,
        quantity: 1,
        gross: num(v.Precio) || 0,
        total: num(v.TotalItem),
        discount: v.Descuento,
        discountIsPct: !!v.DescuentoPorcentaje,
      }),
      transitCode: code(v.CodigoTransito),
    });
  }

  const year = Number(str(p.Modelo));
  return {
    externalId: id,
    quoteId: str(p.IDCotizacion) || null,
    statusCode: code(p.CodigoEstado),
    statusName: str(p.NombreEstado),
    advisor: str(p.NombreResponsable),
    owner,
    vehicle: {
      code: vehicleCode,
      description: str(p.DescripcionVehiculo),
      brand: str(p.Marca) || null,
      line: str(p.Linea) || null,
      year: Number.isInteger(year) && year > 1900 && year < 2200 ? year : null,
      color: str(p.Color) || null,
      engineNumber: str(p.Motor) || null,
      vin: str(p.Serie) || null,
    },
    payment: {
      cash: !!p.PagoContado,
      sourceCode: code(p.CodigoFuenteRecursos),
      sourceName: str(p.NombreFuenteRecursos),
      downPayment: num(p.CuotaInicial) || 0,
    },
    deliveryDate: str(p.FechaEntrega) || null,
    lines,
    declaredTotal: round2(['TotalVehiculo', 'TotalRepuestos', 'TotalServicios', 'TotalVueltas'].reduce((s, k) => s + (num(p[k]) || 0), 0)),
  };
}

// Placas de ejemplo o vacías que Impulsa manda antes de tener la real.
const PLACEHOLDER_PLATE = /^(X{3}0{3}|0+|SINPLACA|NA|N\/A)$/;

function normalizeActa(p) {
  if (!p || typeof p !== 'object') throw new ImpulsaPayloadError('El acta no es un objeto JSON');
  const negocioId = str(p.IDNegocio);
  if (!negocioId) throw new ImpulsaPayloadError('El acta no trae IDNegocio');
  const plate = code(p.Placa).replace(/[^0-9A-Z]/g, '');
  return {
    negocioId,
    consecutive: str(p.Consecutivo) || null,
    plate: plate && !PLACEHOLDER_PLATE.test(plate) ? plate : null,
    vehicleClass: code(p.Clase),
    matricula: num(p.Matricula) || 0,
    soat: num(p.Soat) || 0,
    url: /^https?:\/\//i.test(str(p.RutaActa)) ? str(p.RutaActa) : null,
    statusCode: code(p.Estado),
    statusName: str(p.DescripcionEstado),
    annulled: !!(str(p.CodigoMotivoAnulacion) || str(p.MotivoAnulacion)) || /ANUL/i.test(str(p.DescripcionEstado)),
  };
}

// Códigos con los que se homologan la matrícula y el SOAT del acta (no tienen
// código en Impulsa): se homologan como cualquier referencia, con un producto
// de servicio sin IVA y cuenta de ingresos recibidos para terceros.
const ACTA_CODES = { matricula: 'ACTA-MATRICULA', soat: 'ACTA-SOAT' };

/** Firma de lo que se deja en la venta: si no cambia, no se toca. */
function draftSignature(draft) {
  const parts = [
    draft.customerId,
    draft.plate || '',
    ...draft.items.map((i) => `${i.product_id}|${i.quantity}|${i.unit_price}|${i.discount_percentage}`),
  ];
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
}

module.exports = { normalizeNegocio, normalizeActa, draftSignature, ownerFromDoc, docKey, ACTA_CODES, round2 };
