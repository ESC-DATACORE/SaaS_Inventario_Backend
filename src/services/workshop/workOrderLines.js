// backend/src/services/workshop/workOrderLines.js
//
// Valores de una línea de OT: subtotal (base sin IVA), IVA y total, con el
// descuento de la línea. Mismo criterio que una línea de venta
// (taxService.calculateItemTaxes): el descuento se aplica sobre cantidad ×
// precio unitario y, si el producto tiene el precio con IVA incluido, el IVA
// se extrae de lo que queda después del descuento. Sin descuento da
// exactamente lo mismo que el cálculo anterior (redondeos incluidos).
//
// El descuento va en porcentaje ('percentage') o en valor ('fixed'); el tipo
// se guarda en la línea para conservarlo al cambiar cantidad o precio.

const round2 = (n) => Math.round(Number(n) * 100) / 100;

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/** % de descuento válido (0 a 100) o lanza un error con mensaje para el usuario. */
function parseDiscountPct(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw badRequest('El descuento de la línea debe estar entre 0 y 100 %');
  return round2(n);
}

function parseDiscountAmount(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw badRequest('El descuento de la línea no puede ser negativo');
  return round2(n);
}

/**
 * Descuento pedido para la línea: { type, pct?, amount? }.
 *   body:    discount_type + discount_value, o discount_percentage /
 *            discount_amount sueltos (compatibilidad).
 *   current: la línea actual al editar; si el body no trae descuento se
 *            conserva el suyo con su tipo.
 */
function resolveLineDiscount(body = {}, current = null) {
  const type = body.discount_type;
  if (type !== undefined && type !== null && type !== '') {
    if (!['percentage', 'fixed'].includes(type)) throw badRequest("discount_type debe ser 'percentage' o 'fixed'");
    return type === 'fixed'
      ? { type, amount: parseDiscountAmount(body.discount_value ?? body.discount_amount) }
      : { type, pct: parseDiscountPct(body.discount_value ?? body.discount_percentage) };
  }
  if (body.discount_amount !== undefined && body.discount_percentage === undefined) {
    return { type: 'fixed', amount: parseDiscountAmount(body.discount_amount) };
  }
  if (body.discount_percentage !== undefined) return { type: 'percentage', pct: parseDiscountPct(body.discount_percentage) };
  if (current && current.discount_type === 'fixed') return { type: 'fixed', amount: Number(current.discount_amount) || 0 };
  return { type: 'percentage', pct: current ? Number(current.discount_percentage) || 0 : 0 };
}

function lineAmounts({ qty, price, taxPct = 0, hasTax = true, includesTax = false, discountPct = 0, discount = null }) {
  const gross = Number(qty) * Number(price);
  const d = discount || { type: 'percentage', pct: Number(discountPct) || 0 };
  let discountAmount;
  let pct;
  if (d.type === 'fixed') {
    discountAmount = round2(Number(d.amount) || 0);
    if (discountAmount > round2(gross)) throw badRequest('El descuento no puede ser mayor que el valor de la línea');
    pct = gross > 0 ? round2(discountAmount / gross * 100) : 0;
  } else {
    pct = Number(d.pct) || 0;
    discountAmount = pct > 0 ? round2(gross * pct / 100) : 0;
  }
  const net = gross - discountAmount;
  const rate = Number(taxPct) || 0;
  let subtotal;
  let tax;
  if (!hasTax || rate <= 0) {
    subtotal = net;
    tax = 0;
  } else if (includesTax) {
    subtotal = Math.round(net / (1 + rate / 100));
    tax = net - subtotal;
  } else {
    subtotal = net;
    tax = Math.round(subtotal * (rate / 100));
  }
  return {
    subtotal,
    tax_amount: tax,
    total: subtotal + tax,
    discount_type: d.type === 'fixed' ? 'fixed' : 'percentage',
    discount_percentage: pct,
    discount_amount: discountAmount,
  };
}

module.exports = { lineAmounts, parseDiscountPct, resolveLineDiscount };
