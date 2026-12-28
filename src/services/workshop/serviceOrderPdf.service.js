// backend/src/services/workshop/serviceOrderPdf.service.js
//
// PDF de la "Orden de servicio" impresa (recepción del vehículo con las
// condiciones del servicio, documentos recibidos, firmas y desprendible con QR
// para reclamar el vehículo) y de la "Autorización de retiro". Los textos y lo
// que se imprime los configura cada empresa (serviceOrderPrint.service.js).
// Misma cabecera y colores que los demás PDF del taller (workshopPdfService.js).

const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const { groupComboLines } = require('../../utils/comboLines');
const { meterUnitOf, formatMeter } = require('../../constants/vehicleTypes');
const { fmtCoDate, fmtCoDateTime } = require('../../utils/colombiaTime');
const {
  getServiceOrderPrintSettings, buildServiceOrderVars, fillTemplate, resolveConditions,
} = require('./serviceOrderPrint.service');

const MARGIN = 40;
const BOTTOM = 742; // Carta (792) menos el margen inferior.

const COP = (n) => new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(n || 0);
const personName = (p) => (p ? (p.business_name || `${p.first_name || ''} ${p.last_name || ''}`.trim()) : '');

function pdfDeps() {
  // Diferido: workshopPdfService es grande y este módulo se carga desde el controlador.
  return require('../workshopPdfService');
}

// Grilla de datos con bordes, dos columnas por fila (como el formato de papel).
function drawInfoGrid(doc, C, rows, y, width) {
  const half = width / 2;
  const ROW_H = 15;
  rows.forEach((row) => {
    row.forEach((cell, i) => {
      if (!cell) return;
      const x = MARGIN + i * half;
      doc.rect(x, y, half, ROW_H).strokeColor(C.dark).lineWidth(0.5).stroke();
      let cx = x + 4;
      cell.forEach(([label, value]) => {
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor(C.dark);
        const lw = doc.widthOfString(`${label}: `);
        doc.text(`${label}: `, cx, y + 4, { lineBreak: false });
        doc.font('Helvetica').fontSize(7.5);
        const val = String(value || '—');
        const room = x + half - 4 - (cx + lw);
        doc.text(val, cx + lw, y + 4, { width: Math.max(room, 10), height: ROW_H - 4, ellipsis: true, lineBreak: false });
        cx += lw + Math.min(doc.widthOfString(val), room) + 8;
      });
    });
    y += ROW_H;
  });
  return y;
}

function infoRows(order) {
  const c = order.customer || {};
  const v = order.vehicle || {};
  const tech = order.technician ? `${order.technician.first_name || ''} ${order.technician.last_name || ''}`.trim() : '';
  const unit = meterUnitOf(order.vehicle);
  // fila = [celdaIzq, celdaDer]; celda = [[etiqueta, valor], ...]
  const row = (left, right) => [left, right];
  return {
    customer: [
      row([['Cliente', [c.tax_id, personName(c)].filter(Boolean).join(' - ')]], [['Teléfono', [c.mobile, c.phone].filter(Boolean).join(' / ')]]),
      row([['Dirección', c.address || 'N/D']], [['Ciudad', c.city || '']]),
      ...(order.driver_customer_id && order.driver
        ? [row([['Conductor', [order.driver.tax_id, personName(order.driver)].filter(Boolean).join(' - ')]], [['Teléfono', order.driver.mobile || order.driver.phone || '']])]
        : []),
    ],
    vehicle: [
      row([['Placa', v.plate], ['Marca', v.brand], ['Línea', v.model]], [['Color', v.color], ['Modelo', v.year]]),
    ],
    extra: [
      row([['Responsable', tech]], [['Kilometraje', formatMeter(order.mileage_in || null, unit) || '']]),
      ...(v.engine_number || v.vin ? [row([['Motor', v.engine_number]], [['Chasis', v.vin]])] : []),
    ],
  };
}

function sectionTitle(doc, C, title, y, width) {
  doc.rect(MARGIN, y, width, 14).strokeColor(C.dark).lineWidth(0.5).stroke();
  doc.font('Helvetica-Bold').fontSize(8).fillColor(C.dark).text(title, MARGIN, y + 3.5, { width, align: 'center' });
  return y + 14;
}

// Texto en recuadro que sigue en la página siguiente si no cabe.
function boxedText(doc, C, title, text, y, width, size = 7.5) {
  const { drawTextBox } = pdfDeps();
  return drawTextBox(doc, title, text, y, { x: MARGIN, width, size, gap: 6 });
}

// Todas las líneas (también las pendientes y las no aprobadas): el cliente
// ve el servicio completo y qué está aprobado antes de aprobar.
function printableItems(order) {
  const { itemApproval, groupApproval } = require('./workOrderApproval');
  const out = [];
  const line = (it, name) => ({ code: it.product_sku || it.product?.sku || '', name, qty: it.quantity, unit: Number(it.total || 0) / (Number(it.quantity) || 1), total: it.total, approval: itemApproval(it) });
  for (const entry of groupComboLines(order.items || [])) {
    if (entry.type === 'line') {
      const it = entry.item;
      out.push(line(it, it.product_name || it.product?.name || ''));
    } else if (!entry.showBreakdown) {
      out.push({ code: '', name: entry.name, qty: entry.quantity, unit: Number(entry.total || 0) / (Number(entry.quantity) || 1), total: entry.total, approval: groupApproval(entry.items) });
    } else {
      entry.items.forEach((it) => out.push(line(it, `${entry.name} · ${it.product_name || it.product?.name || ''}`)));
    }
  }
  return out;
}

function drawItemsTable(doc, C, order, y, width, showPrices) {
  const items = printableItems(order);
  if (!items.length) return y;
  const { approvalSummary, APPROVAL_LABEL } = require('./workOrderApproval');
  const summary = approvalSummary(order);
  const showApproval = summary.hasNonApproved;
  const AP_W = showApproval ? 40 : 0;
  const cols = showPrices
    ? [['Item', 28, 'center'], ['Código', 80, 'left'], ['Referencia', width - 28 - 80 - 50 - 80 - 80 - AP_W, 'left'], ['Cantidad', 50, 'center'], ['Vlr. Unitario', 80, 'right'], ['Total Item', 80, 'right']]
    : [['Item', 28, 'center'], ['Código', 90, 'left'], ['Referencia', width - 28 - 90 - 60 - AP_W, 'left'], ['Cantidad', 60, 'center']];
  // Columna "Aprob." (Sí / Pend. / No) antes de los valores, solo si hay
  // líneas sin aprobar.
  if (showApproval) cols.splice(4, 0, ['Aprob.', AP_W, 'center']);
  const ROW_H = 13;
  const header = () => {
    let x = MARGIN;
    cols.forEach(([label, w]) => {
      doc.rect(x, y, w, ROW_H).strokeColor(C.dark).lineWidth(0.5).stroke();
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(C.dark).text(label, x + 3, y + 3, { width: w - 6, align: 'center' });
      x += w;
    });
    y += ROW_H;
  };
  header();
  items.forEach((it, idx) => {
    if (y + ROW_H > BOTTOM - 20) { doc.addPage(); y = MARGIN; header(); }
    const values = [String(idx + 1), it.code, it.name, Number(it.qty || 0).toLocaleString('es-CO'), COP(it.unit), COP(it.total)];
    if (showApproval) values.splice(4, 0, APPROVAL_LABEL[it.approval] || '');
    let x = MARGIN;
    cols.forEach(([, w, align], i) => {
      doc.rect(x, y, w, ROW_H).strokeColor(C.dark).lineWidth(0.5).stroke();
      doc.font('Helvetica').fontSize(7.5).fillColor(C.dark).text(values[i] ?? '', x + 3, y + 3, { width: w - 6, align, height: ROW_H - 3, ellipsis: true, lineBreak: false });
      x += w;
    });
    y += ROW_H;
  });
  if (showPrices) {
    const lastW = cols[cols.length - 1][1];
    const labelW = cols[cols.length - 2][1];
    // Con líneas sin aprobar: total del servicio completo y su desglose; lo
    // que se cobra es lo aprobado (total de la OT).
    const rows = showApproval
      ? [
        ['TOTAL SERVICIO', summary.service],
        ['APROBADO', summary.approved],
        summary.pending > 0 ? ['PEND. APROBACIÓN', summary.pending] : null,
        summary.rejected > 0 ? ['NO APROBADO', summary.rejected] : null,
      ].filter(Boolean)
      : [['TOTAL', order.total_amount]];
    const wideLabel = showApproval ? labelW + AP_W : labelW;
    const llx = MARGIN + width - lastW - wideLabel;
    rows.forEach(([label, value]) => {
      if (y + ROW_H > BOTTOM - 20) { doc.addPage(); y = MARGIN; }
      doc.rect(llx, y, wideLabel, ROW_H).strokeColor(C.dark).lineWidth(0.5).stroke();
      doc.rect(llx + wideLabel, y, lastW, ROW_H).stroke();
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(C.dark).text(label, llx + 3, y + 3, { width: wideLabel - 6, align: 'right' });
      doc.text(COP(value), llx + wideLabel + 3, y + 3, { width: lastW - 6, align: 'right' });
      y += ROW_H;
    });
  }
  return y + 6;
}

function drawSignatures(doc, C, labels, y, width) {
  const gap = 40;
  const w = (width - gap * (labels.length - 1)) / labels.length;
  labels.forEach((lbl, i) => {
    const x = MARGIN + i * (w + gap);
    doc.moveTo(x, y + 30).lineTo(x + w, y + 30).strokeColor(C.dark).lineWidth(0.5).stroke();
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(C.dark).text(lbl, x, y + 35, { width: w, align: 'center' });
  });
  return y + 55;
}

async function qrBuffer(url) {
  if (!url) return null;
  try { return await QRCode.toBuffer(url, { margin: 1, width: 240 }); } catch { return null; }
}

const STUB_BASE_H = 142;
const STUB_COND_SIZE = 6.5;

// Logo de la empresa para el desprendible (mismo origen que el encabezado).
async function stubLogo(tenant) {
  if (!tenant?.logo_url || !tenant.logo_url.startsWith('http')) return null;
  try { return await pdfDeps().downloadImage(tenant.logo_url); } catch { return null; }
}

// Nombre, NIT/teléfono y dirección para el desprendible. En empresas con
// varias sedes el tenant ya llega con los datos de la sede de la orden
// (utils/branchContact.js, en getOrderWithTenant).
function companyLines(tenant) {
  const phone = tenant?.phone || '';
  return {
    name: (tenant?.company_name || tenant?.business_name || '').toUpperCase(),
    line1: [tenant?.tax_id ? `NIT: ${tenant.tax_id}` : '', phone ? `Tel: ${phone}` : ''].filter(Boolean).join('  ·  '),
    line2: tenant?.address || '', // con varias sedes ya trae "Sede X · dirección"
  };
}

// Condiciones del desprendible ya con las variables llenas ('' si no hay).
function stubConditionsText(settings, vars) {
  return settings.claim_stub && settings.claim_conditions?.trim()
    ? fillTemplate(settings.claim_conditions.trim(), vars)
    : '';
}

// Alto total del desprendible: base + bloque de condiciones (si las hay).
function stubHeight(doc, settings, condText, width) {
  if (!settings.claim_stub) return 0;
  if (!condText) return STUB_BASE_H;
  const h = doc.font('Helvetica').fontSize(STUB_COND_SIZE).heightOfString(condText, { width: width - 20, align: 'justify' });
  return STUB_BASE_H + Math.min(h, BOTTOM - MARGIN - STUB_BASE_H - 20) + 8;
}

// Desprendible al pie de la página: lo que el cliente presenta para reclamar.
async function drawClaimStub(doc, C, order, tenant, settings, shareUrl, width, condText = '') {
  const STUB_H = stubHeight(doc, settings, condText, width);
  let y = doc.y;
  if (y > BOTTOM - STUB_H) { doc.addPage(); }
  y = BOTTOM - STUB_H;
  // Línea de corte
  doc.save();
  doc.moveTo(MARGIN, y).lineTo(MARGIN + width, y).dash(4, { space: 3 }).strokeColor(C.gray).lineWidth(0.7).stroke();
  doc.undash();
  doc.restore();
  doc.font('Helvetica').fontSize(6.5).fillColor(C.gray).text('Cortar por aquí', MARGIN, y + 2, { width, align: 'right' });
  y += 12;

  const qr = await qrBuffer(shareUrl);
  const QR = 86;
  const textW = width - (qr ? QR + 14 : 0);
  doc.roundedRect(MARGIN, y, width, STUB_H - 16, 4).strokeColor(C.dark).lineWidth(0.6).stroke();
  let tx = MARGIN + 10;
  // Datos de la empresa: el cliente se lleva solo esta parte, así que debe
  // decir quién es el taller y dónde reclamar (dirección/teléfono de la sede
  // de la orden si la tiene, si no los de la empresa).
  const logo = await stubLogo(tenant);
  if (logo) {
    try {
      doc.image(logo, tx, y + 8, { fit: [54, 34], align: 'left', valign: 'center' });
      tx += 62;
    } catch { /* logo ilegible: solo texto */ }
  }
  const infoW = MARGIN + textW - 10 - tx;
  const company = companyLines(tenant);
  doc.font('Helvetica-Bold').fontSize(9).fillColor(C.dark).text(company.name, tx, y + 8, { width: infoW, lineBreak: false, ellipsis: true });
  doc.font('Helvetica').fontSize(7).fillColor(C.gray);
  if (company.line1) doc.text(company.line1, tx, y + 19, { width: infoW, lineBreak: false, ellipsis: true });
  if (company.line2) doc.text(company.line2, tx, y + 28, { width: infoW, lineBreak: false, ellipsis: true });
  tx = MARGIN + 10;
  doc.font('Helvetica-Bold').fontSize(11).fillColor(C.dark).text('COMPROBANTE PARA RECLAMAR EL VEHÍCULO', tx, y + 44, { width: textW - 20 });
  const v = order.vehicle || {};
  const lines = [
    ['Orden No.', order.order_number],
    ['Placa', [v.plate, v.brand, v.model].filter(Boolean).join(' · ')],
    ['Cliente', personName(order.customer)],
    ['Ingreso', order.received_at ? fmtCoDateTime(order.received_at, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''],
  ];
  let ly = y + 60;
  lines.forEach(([l, val]) => {
    doc.font('Helvetica-Bold').fontSize(8).fillColor(C.dark).text(`${l}: `, tx, ly, { continued: true }).font('Helvetica').text(String(val || '—'));
    ly += 11;
  });
  doc.font('Helvetica-Bold').fontSize(7.5).fillColor(C.dark).text(`Nota: ${settings.claim_note}`, tx, ly + 2, { width: textW - 20 });
  if (qr) {
    doc.image(qr, MARGIN + width - QR - 8, y + 8, { width: QR, height: QR });
    doc.font('Helvetica').fontSize(6).fillColor(C.gray).text('Escanee para consultar la orden', MARGIN + width - QR - 14, y + QR + 9, { width: QR + 12, align: 'center' });
  }
  if (condText) {
    // Debajo del QR y de los datos, a todo el ancho del recuadro.
    const cy = y + STUB_BASE_H - 12;
    const maxH = STUB_H - STUB_BASE_H - 4;
    doc.font('Helvetica').fontSize(STUB_COND_SIZE).fillColor(C.dark)
      .text(condText, tx, cy, { width: width - 20, height: maxH, ellipsis: true, align: 'justify' });
  }
}

/**
 * Orden de servicio impresa.
 * opts.shareUrl: enlace público de la OT para el QR del desprendible.
 */
async function generateServiceOrderPDFBuffer(order, tenant, opts = {}) {
  const { drawHeader, createBufferStream, C, withOrderType, customerSignsPdf } = pdfDeps();
  const settings = getServiceOrderPrintSettings(tenant);
  const vars = buildServiceOrderVars(order, tenant);
  const { stream, bufferPromise } = createBufferStream();
  const doc = new PDFDocument({ size: 'LETTER', margin: MARGIN, bufferPages: true });
  doc.pipe(stream);
  const width = doc.page.width - MARGIN * 2;

  const when = order.received_at
    ? `${fmtCoDate(order.received_at, { day: '2-digit', month: '2-digit', year: 'numeric' })} · ${fmtCoDateTime(order.received_at, { hour: '2-digit', minute: '2-digit' })}`
    : '';
  let y = await drawHeader(doc, tenant, settings.title.toUpperCase(), withOrderType(when, order), order.order_number);

  const rows = infoRows(order);
  y = drawInfoGrid(doc, C, [...rows.customer, ...rows.vehicle, ...rows.extra], y, width) + 6;

  const showPrices = settings.show_prices && !opts.hidePrices;
  y = drawItemsTable(doc, C, order, y, width, showPrices);

  y = boxedText(doc, C, 'OBSERVACIONES DEL CLIENTE', order.problem_description || ' ', y, width, 8);
  const techNotes = [order.diagnosis, order.work_performed].filter((t) => t && t.trim()).join('\n');
  if (techNotes) y = boxedText(doc, C, 'OBSERVACIONES DEL TÉCNICO', techNotes, y, width, 8);
  const belongings = order.checklist_in?.belongings;
  if (belongings) y = boxedText(doc, C, 'OBJETOS DEJADOS EN EL VEHÍCULO', belongings, y, width, 8);

  y = boxedText(doc, C, 'CONDICIONES', fillTemplate(resolveConditions(order, settings), vars), y, width, 7);

  // Aceptación + documentos recibidos
  const received = Array.isArray(order.checklist_in?.received_documents) ? order.checklist_in.received_documents : [];
  const docsLine = settings.received_documents.length
    ? `Documentos que se reciben:  ${settings.received_documents.map((d) => `(${received.includes(d) ? 'X' : '  '}) ${d}`).join('    ')}`
    : '';
  const tail = [fillTemplate(settings.acceptance_text, vars), docsLine].filter(Boolean).join('\n');
  const tailH = doc.font('Helvetica').fontSize(7.5).heightOfString(tail, { width });
  const stubCond = stubConditionsText(settings, vars);
  const stubRoom = stubHeight(doc, settings, stubCond, width);
  if (y + tailH + 70 > BOTTOM - stubRoom) { doc.addPage(); y = MARGIN; }
  doc.font('Helvetica').fontSize(7.5).fillColor(C.dark).text(tail, MARGIN, y, { width });
  y = doc.y + 8;

  const labels = [...(customerSignsPdf(order) ? [settings.customer_signature_label] : []), settings.staff_signature_label];
  y = drawSignatures(doc, C, labels, y, width);
  doc.y = y;

  if (settings.claim_stub) await drawClaimStub(doc, C, order, tenant, settings, opts.shareUrl, width, stubCond);

  doc.end();
  return bufferPromise;
}

/**
 * Autorización de retiro del vehículo.
 * opts.authorizedName / opts.authorizedDoc: otra persona autorizada (por
 * defecto el conductor de la OT o el cliente).
 */
async function generatePickupAuthorizationPDFBuffer(order, tenant, opts = {}) {
  const { drawHeader, createBufferStream, C, withOrderType } = pdfDeps();
  const settings = getServiceOrderPrintSettings(tenant);
  const vars = buildServiceOrderVars(order, tenant, opts);
  const { stream, bufferPromise } = createBufferStream();
  const doc = new PDFDocument({ size: 'LETTER', margin: MARGIN, bufferPages: true });
  doc.pipe(stream);
  const width = doc.page.width - MARGIN * 2;

  let y = await drawHeader(doc, tenant, 'AUTORIZACIÓN DE RETIRO', withOrderType('Entrega del vehículo', order), order.order_number);
  const rows = infoRows(order);
  y = drawInfoGrid(doc, C, [...rows.customer, ...rows.vehicle], y, width) + 10;

  doc.font('Helvetica-Bold').fontSize(9).fillColor(C.dark).text(fillTemplate(settings.pickup_text, vars), MARGIN, y, { width, align: 'justify' });
  y = doc.y + 10;

  if (settings.pickup_include_conditions) {
    y = boxedText(doc, C, 'CONDICIONES', fillTemplate(resolveConditions(order, settings), vars), y, width, 7);
    doc.font('Helvetica').fontSize(7.5).fillColor(C.dark).text(fillTemplate(settings.acceptance_text, vars), MARGIN, y, { width });
    y = doc.y + 8;
  }

  // Fecha de entrega para llenar a mano (o la registrada si ya se entregó).
  const delivered = order.delivered_at ? fmtCoDateTime(order.delivered_at, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '______________________';
  if (y + 110 > BOTTOM) { doc.addPage(); y = MARGIN; }
  doc.font('Helvetica').fontSize(8.5).fillColor(C.dark).text(`Fecha y hora de entrega: ${delivered}`, MARGIN, y + 6, { width });
  y = doc.y + 18;

  const gap = 40;
  const w = (width - gap) / 2;
  [['FIRMA DE QUIEN RETIRA', `${vars.autorizado || ''}${vars.documento_autorizado ? ` · C.C. ${vars.documento_autorizado}` : ''}`],
    ['ENTREGADO POR (TALLER)', '']].forEach(([lbl, sub], i) => {
    const x = MARGIN + i * (w + gap);
    doc.moveTo(x, y + 30).lineTo(x + w, y + 30).strokeColor(C.dark).lineWidth(0.5).stroke();
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor(C.dark).text(lbl, x, y + 35, { width: w, align: 'center' });
    if (sub) doc.font('Helvetica').fontSize(7).fillColor(C.gray).text(sub, x, y + 46, { width: w, align: 'center' });
  });

  doc.end();
  return bufferPromise;
}

module.exports = {
  generateServiceOrderPDFBuffer,
  generatePickupAuthorizationPDFBuffer,
  printableItems,
};
