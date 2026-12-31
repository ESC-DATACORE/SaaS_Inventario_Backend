// backend/src/services/workshop/workOrderLines.js
//
// Valores de una línea de OT: subtotal (base sin IVA), IVA y total, con el
// descuento de la línea. Mismo criterio que una línea de venta
// (taxService.calculateItemTaxes): el % se aplica sobre cantidad × precio
// unitario y, si el producto tiene el precio con IVA incluido, el IVA se
// extrae de lo que queda después del descuento. Sin descuento da exactamente
// lo mismo que el cálculo anterior (redondeos incluidos).

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** % de descuento válido (0 a 100) o lanza un error con mensaje para el usuario. */
function parseDiscountPct(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    const err = new Error('El descuento de la línea debe estar entre 0 y 100 %');
    err.status = 400;
    throw err;
  }
  return round2(n);
}

function lineAmounts({ qty, price, taxPct = 0, hasTax = true, includesTax = false, discountPct = 0 }) {
  const gross = Number(qty) * Number(price);
  const pct = Number(discountPct) || 0;
  const discount = pct > 0 ? round2(gross * pct / 100) : 0;
  const net = gross - discount;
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
    discount_percentage: pct,
    discount_amount: discount,
  };
}

module.exports = { lineAmounts, parseDiscountPct };
