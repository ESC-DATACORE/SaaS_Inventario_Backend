// backend/src/services/finance/customerAdvanceReceipt.service.js
//
// Comprobante de anticipo que se le entrega al cliente: PDF media carta (A5,
// mismo estilo que el recibo de pago) y los datos que usa la tirilla POS
// (buildAdvanceTicket en services/pos/posTicket.service.js).
const PDFDocument = require('pdfkit');
const { amountInWords } = require('../../utils/numberToWords');
const { fmtCoDateTime } = require('../../utils/colombiaTime');
const { tenantForBranch } = require('../../utils/branchContact');

const n = (v) => Number(v) || 0;
const COP = (v) => new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(n(v));
const METHODS = {
  cash: 'Efectivo', efectivo: 'Efectivo', transfer: 'Transferencia', transferencia: 'Transferencia',
  credit_card: 'Tarjeta crédito', debit_card: 'Tarjeta débito', tarjeta: 'Tarjeta', check: 'Cheque',
  cheque: 'Cheque', nequi: 'Nequi', daviplata: 'Daviplata', otro: 'Otro', other: 'Otro',
};
const methodLabel = (m) => METHODS[String(m || '').toLowerCase()] || m || 'Efectivo';
// received_date se guarda como día (00:00 o 12:00 UTC): sin hora, y el día tal
// cual (pasarlo a hora Colombia correría las 00:00 UTC al día anterior).
function receivedDateLabel(v) {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  if (d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && [0, 12].includes(d.getUTCHours())) {
    return d.toISOString().slice(0, 10).split('-').reverse().join('/');
  }
  return fmtCoDateTime(d, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
const customerName = (c) => (c ? (c.business_name || [c.first_name, c.last_name].filter(Boolean).join(' ')) : '');
const STATUS = {
  active: null,
  fully_applied: 'APLICADO EN SU TOTALIDAD',
  fully_refunded: 'DEVUELTO EN SU TOTALIDAD',
  reassigned: 'REASIGNADO A OTRO CLIENTE',
  voided: 'ANULADO',
};

// Todo lo que el comprobante necesita, ya resuelto (PDF y tirilla).
async function loadAdvanceReceipt(tenantId, advanceId) {
  const models = require('../../models');
  const advance = await models.CustomerAdvance.findOne({
    where: { id: advanceId, tenant_id: tenantId },
    include: [{ model: models.Customer, as: 'customer', attributes: ['id', 'first_name', 'last_name', 'business_name', 'tax_id', 'phone'] }],
  });
  if (!advance) return null;
  const [workOrder, project, bank, branch, tenant] = await Promise.all([
    advance.work_order_id ? models.WorkOrder.findOne({ where: { id: advance.work_order_id, tenant_id: tenantId }, attributes: ['order_number'], include: [{ model: models.Vehicle, as: 'vehicle', attributes: ['plate'] }] }).catch(() => null) : null,
    advance.project_id ? models.Project.findOne({ where: { id: advance.project_id, tenant_id: tenantId }, attributes: ['code', 'name'] }).catch(() => null) : null,
    advance.bank_account_id ? models.BankAccount.findOne({ where: { id: advance.bank_account_id, tenant_id: tenantId }, attributes: ['bank_name', 'account_number', 'account_alias'] }).catch(() => null) : null,
    advance.branch_id ? models.Branch.findByPk(advance.branch_id, { attributes: ['name', 'address', 'phone'] }) : null,
    models.Tenant.findByPk(tenantId),
  ]);
  const amount = n(advance.amount);
  const applied = n(advance.applied_amount);
  const refunded = n(advance.refunded_amount);
  const reassigned = n(advance.reassigned_amount);
  return {
    advance,
    tenant: await tenantForBranch(tenant, advance.branch_id),
    branch,
    number: advance.advance_number,
    date: advance.received_date || advance.created_at,
    dateLabel: receivedDateLabel(advance.received_date || advance.created_at),
    customerName: customerName(advance.customer) || 'Cliente',
    customerTaxId: advance.customer?.tax_id || null,
    customerPhone: advance.customer?.phone || null,
    method: methodLabel(advance.method),
    bank: bank ? (bank.account_alias || [bank.bank_name, bank.account_number ? `****${String(bank.account_number).slice(-4)}` : null].filter(Boolean).join(' ')) : null,
    workOrder: workOrder ? `${workOrder.order_number}${workOrder.vehicle?.plate ? ` (${workOrder.vehicle.plate})` : ''}` : null,
    project: project ? `${project.code} ${project.name}`.trim() : null,
    note: advance.reference_note || null,
    amount,
    amountWords: amountInWords(amount),
    applied,
    refunded,
    reassigned,
    balance: n(advance.balance),
    status: advance.status,
    statusLabel: STATUS[advance.status] || null,
    voidedReason: advance.voided_reason || null,
  };
}

// Concepto que se imprime: de qué es el anticipo.
function conceptOf(r) {
  if (r.workOrder) return `Anticipo orden de trabajo ${r.workOrder}`;
  if (r.project) return `Anticipo proyecto ${r.project}`;
  return 'Anticipo recibido del cliente';
}

async function generateAdvanceReceiptPdfBuffer(r) {
  const { tenant } = r;
  const doc = new PDFDocument({ size: 'A5', margin: 30, bufferPages: true });
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const PAGE_W = doc.page.width;
  const MARGIN = 30;
  const INNER_W = PAGE_W - MARGIN * 2;
  const blue = '#1e40af', green = '#059669', gray = '#6b7280', dark = '#111827';
  const light = '#eff6ff', white = '#ffffff', border = '#e5e7eb', red = '#dc2626';

  doc.rect(0, 0, PAGE_W, 5).fill(blue);
  let y = 14;
  doc.font('Helvetica-Bold').fontSize(15).fillColor(blue)
    .text('COMPROBANTE DE ANTICIPO', MARGIN, y, { width: INNER_W, align: 'center' });
  y += 22;
  doc.font('Helvetica-Bold').fontSize(9).fillColor(dark)
    .text(tenant?.business_name || tenant?.company_name || '', MARGIN, y, { width: INNER_W, align: 'center' });
  y += 12;
  const empLine = [tenant?.tax_id ? `NIT ${tenant.tax_id}` : null, tenant?.phone, tenant?.address].filter(Boolean).join('  ·  ');
  if (empLine) {
    doc.font('Helvetica').fontSize(7).fillColor(gray).text(empLine, MARGIN, y, { width: INNER_W, align: 'center' });
    y = doc.y + 4;
  }
  y += 4;

  doc.roundedRect(MARGIN, y, INNER_W, 30, 5).fill(blue);
  doc.font('Helvetica-Bold').fontSize(11).fillColor(white).text(r.number || '', MARGIN, y + 4, { width: INNER_W, align: 'center' });
  const dt = receivedDateLabel(r.date);
  doc.font('Helvetica').fontSize(7.5).fillColor('#bfdbfe').text(dt, MARGIN, y + 18, { width: INNER_W, align: 'center' });
  y += 40;

  if (r.status === 'voided') {
    doc.roundedRect(MARGIN, y, INNER_W, 20, 4).fill(red);
    doc.font('Helvetica-Bold').fontSize(9).fillColor(white)
      .text(`ANULADO${r.voidedReason ? ` — ${r.voidedReason}` : ''}`, MARGIN + 6, y + 6, { width: INNER_W - 12, align: 'center', height: 10, ellipsis: true });
    y += 28;
  }

  const rows = [
    ['Recibimos de', r.customerName],
    r.customerTaxId ? ['CC / NIT', r.customerTaxId] : null,
    r.customerPhone ? ['Teléfono', r.customerPhone] : null,
    ['Concepto', conceptOf(r)],
    ['Medio de pago', r.bank ? `${r.method} · ${r.bank}` : r.method],
    r.note ? ['Nota', r.note] : null,
  ].filter(Boolean);
  const boxTop = y;
  let ry = y + 8;
  rows.forEach(([k, v]) => {
    doc.font('Helvetica').fontSize(7.5).fillColor(gray).text(k, MARGIN + 10, ry, { width: 85 });
    doc.font('Helvetica-Bold').fontSize(8).fillColor(dark).text(String(v), MARGIN + 98, ry, { width: INNER_W - 108 });
    ry = Math.max(ry + 16, doc.y + 4);
  });
  doc.roundedRect(MARGIN, boxTop, INNER_W, ry - boxTop + 4, 4).strokeColor(border).lineWidth(0.5).stroke();
  y = ry + 12;

  doc.roundedRect(MARGIN, y, INNER_W, 62, 6).fill(light);
  doc.font('Helvetica').fontSize(8).fillColor(gray).text('VALOR RECIBIDO', MARGIN, y + 8, { width: INNER_W, align: 'center' });
  doc.font('Helvetica-Bold').fontSize(22).fillColor(blue).text(COP(r.amount), MARGIN, y + 20, { width: INNER_W, align: 'center' });
  doc.font('Helvetica').fontSize(7).fillColor(gray).text(`Son: ${r.amountWords}`, MARGIN + 8, y + 46, { width: INNER_W - 16, align: 'center', height: 10, ellipsis: true });
  y += 72;

  // Estado del saldo: cuánto se ha usado y cuánto queda a favor del cliente.
  const lines = [['Valor del anticipo', COP(r.amount), dark, false]];
  if (r.applied) lines.push(['Aplicado a facturas', COP(r.applied), gray, false]);
  if (r.refunded) lines.push(['Devuelto', COP(r.refunded), gray, false]);
  if (r.reassigned) lines.push(['Reasignado', COP(r.reassigned), gray, false]);
  if (r.status !== 'voided') lines.push(['Saldo a favor del cliente', COP(r.balance), green, true]);
  doc.moveTo(MARGIN, y).lineTo(MARGIN + INNER_W, y).strokeColor(border).lineWidth(0.5).stroke();
  y += 10;
  lines.forEach(([lbl, val, color, bold]) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 9 : 8).fillColor(gray).text(lbl, MARGIN, y, { width: 180 });
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 9.5 : 8).fillColor(color).text(val, MARGIN, y, { width: INNER_W, align: 'right' });
    y += 16;
  });
  if (r.statusLabel && r.status !== 'voided') {
    y += 2;
    doc.roundedRect(MARGIN, y, INNER_W, 18, 4).fill(gray);
    doc.font('Helvetica-Bold').fontSize(8).fillColor(white).text(r.statusLabel, MARGIN, y + 5, { width: INNER_W, align: 'center' });
    y += 24;
  }

  y += 6;
  if (r.status !== 'voided') doc.font('Helvetica').fontSize(6.8).fillColor(gray).text(
    'Este valor queda como saldo a favor del cliente y se descuenta de la factura cuando se le facture. Conserve este comprobante.',
    MARGIN, y, { width: INNER_W, align: 'center' },
  );

  const sigY = Math.max(doc.y + 30, doc.page.height - 70);
  const sigW = (INNER_W - 20) / 2;
  [[MARGIN, 'Firma del cliente'], [MARGIN + sigW + 20, 'Recibido por (firma y sello)']].forEach(([x, label]) => {
    doc.moveTo(x, sigY).lineTo(x + sigW, sigY).strokeColor('#d1d5db').lineWidth(0.5).stroke();
    doc.font('Helvetica').fontSize(7).fillColor('#9ca3af').text(label, x, sigY + 5, { width: sigW, align: 'center' });
  });
  doc.rect(0, doc.page.height - 5, PAGE_W, 5).fill(blue);
  doc.end();
  return done;
}

module.exports = { loadAdvanceReceipt, generateAdvanceReceiptPdfBuffer, conceptOf, receivedDateLabel };
