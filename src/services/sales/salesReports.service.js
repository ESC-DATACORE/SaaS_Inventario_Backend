// backend/src/services/sales/salesReports.service.js
//
// Informe detallado de ventas y comisión de vendedores sobre facturación.
//
// Documentos del informe (por fecha del documento, día colombiano):
//   - facturas, remisiones y ventas sin tipo (históricas) confirmadas
//     (status completed/pending; con el filtro "anuladas", las canceladas);
//   - notas crédito y débito (no borrador);
//   - devoluciones aprobadas y no revertidas que NO generaron nota crédito
//     (devoluciones de remisiones): la que sí la generó ya está como nota.
//
// Qué cuenta en los totales y en la comisión (isCounted):
//   - Factura consolidada (agrupa remisiones, is_consolidated_invoice): el
//     ingreso ya está en sus remisiones -> no cuenta. Si la empresa oculta las
//     remisiones (features.hide_remisiones_for_non_admin), es al revés: las
//     remisiones no se traen y la consolidada las representa (mismo criterio
//     que utils/remisionVisibility.js en el resto de informes).
//   - Nota crédito/débito sobre una factura consolidada que no sale de una
//     devolución (la anulación de la consolidada): al anularla sus remisiones
//     quedan libres y siguen contando -> restarla duplicaría el descuento.
//   - Nota rechazada por la DIAN: no tiene efecto.
//   - Documentos anulados: no cuentan (solo se listan si se piden).
//
// Base sin IVA de un documento (docNetBase): subtotal (bases de las líneas,
// ya con descuentos por línea, sin IVA ni INC) menos la parte antes de
// impuestos del descuento global (que se aplica después de impuestos sobre el
// total). Notas crédito y devoluciones restan (signo -1).
//
// Vendedor: sales.seller_id; si es NULL, quien creó el documento. Las notas
// crédito/débito y devoluciones se le atribuyen al vendedor del documento
// original (reference_sale_id / customer_returns.sale_id).

'use strict';

const { QueryTypes } = require('sequelize');
const { sequelize } = require('../../config/database');
const { getCurrentSchema } = require('../../config/tenantContext');
const { coDay, coDayRange, coToday } = require('../../utils/colombiaTime');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = (v) => Number(v || 0);

const LINE_TYPES = ['product', 'service', 'free_line'];
const NEGATIVE_TYPES = new Set(['nota_credito', 'devolucion']);
const DOC_TYPE_LABELS = {
  factura: 'Factura', remision: 'Remisión', nota_credito: 'Nota crédito',
  nota_debito: 'Nota débito', devolucion: 'Devolución', venta: 'Venta',
};

// ── Funciones puras (probadas en __tests__/salesReports.test.js) ─────────

/** Base sin IVA: subtotal menos la parte antes de impuestos del descuento global. */
function docNetBase(doc) {
  if (doc.source === 'return') return round2(num(doc.total_amount) - num(doc.tax_amount));
  const subtotal = num(doc.subtotal);
  const gda = num(doc.global_discount_amount);
  const preDiscountTotal = num(doc.total_amount) + gda;
  const globalPreTax = gda > 0 && preDiscountTotal > 0 ? gda * subtotal / preDiscountTotal : 0;
  return round2(subtotal - globalPreTax);
}

/** ¿El documento suma en los totales/comisión? Ver encabezado. */
function isCounted(doc, { countConsolidated = false } = {}) {
  if (doc.status === 'cancelled' || doc.status === 'draft') return false;
  if (doc.doc_type === 'cotizacion') return false;
  if (doc.is_consolidated_invoice && !countConsolidated) return false;
  // Con remisiones ocultas cuenta la consolidada: la remisión agrupada sobraría.
  if (countConsolidated && doc.doc_type === 'remision' && doc.invoiced_in_sale_id) return false;
  if (doc.doc_type === 'nota_credito' || doc.doc_type === 'nota_debito') {
    if (doc.dian_status === 'rejected') return false;
    if (doc.ref_is_consolidated && !doc.from_return && !countConsolidated) return false;
  }
  return true;
}

/**
 * Reparte la base del documento entre tipos de línea en proporción a la base
 * de cada tipo (así el descuento global y el AIU quedan repartidos y la suma
 * da exactamente la base). Sin líneas, todo va a "free_line" (otros).
 */
function splitByLineType(base, lineBases = {}) {
  const parts = LINE_TYPES.map((t) => Math.max(num(lineBases[t]), 0));
  const sum = parts.reduce((s, v) => s + v, 0);
  const out = { product: 0, service: 0, free_line: 0 };
  if (!(sum > 0)) { out.free_line = round2(base); return out; }
  let assigned = 0;
  LINE_TYPES.forEach((t, i) => {
    if (i === LINE_TYPES.length - 1) { out[t] = round2(base - assigned); return; }
    out[t] = round2(base * parts[i] / sum);
    assigned += out[t];
  });
  return out;
}

/** Fila presentable (montos con signo) a partir de la fila cruda de la consulta. */
function buildDocRow(raw, options = {}) {
  const docType = raw.doc_type || 'venta';
  const sign = NEGATIVE_TYPES.has(docType) ? -1 : 1;
  const counted = isCounted({ ...raw, doc_type: docType }, options);
  const net = docNetBase(raw);
  const total = num(raw.total_amount);
  const tax = num(raw.tax_amount);
  const inc = raw.source === 'return' ? 0 : num(raw.inc_amount);
  const lineDiscount = raw.source === 'return' ? 0 : num(raw.discount_amount);
  const discount = lineDiscount + (raw.source === 'return' ? 0 : num(raw.global_discount_amount));
  const subtotal = raw.source === 'return' ? net : num(raw.subtotal) + lineDiscount;
  const cost = raw.cost === null || raw.cost === undefined ? null : num(raw.cost);
  const receivable = (docType === 'factura' || docType === 'remision' || docType === 'venta') && !raw.is_consolidated_invoice;
  const paid = receivable ? num(raw.paid_amount) : 0;
  const balance = receivable && raw.status !== 'cancelled'
    ? Math.max(total - num(raw.returned_amount) - paid, 0) : 0;
  const split = splitByLineType(net, { product: raw.base_product, service: raw.base_service, free_line: raw.base_free });
  const s = (v) => (v === null ? null : round2(sign * v));
  const profit = cost === null ? null : round2(sign * (net - cost));
  return {
    source: raw.source,
    id: raw.id,
    sale_id: raw.source === 'return' ? raw.sale_id : raw.id,
    doc_date: raw.doc_date,
    day: coDay(raw.doc_date),
    doc_type: docType,
    doc_type_label: DOC_TYPE_LABELS[docType] || docType,
    number: raw.number,
    dian_number: raw.dian_invoice_number || null,
    reference_number: raw.reference_number || null,
    status: raw.status,
    dian_status: raw.dian_status || null,
    customer_id: raw.customer_id || null,
    customer_name: raw.customer_name || '',
    customer_tax_id: raw.customer_tax_id || '',
    seller_id: raw.seller_id || null,
    seller_name: raw.seller_name || 'Sin vendedor',
    branch_id: raw.branch_id || null,
    branch_name: raw.branch_name || '',
    payment_form: raw.payment_form || null,
    payment_method: raw.payment_method || null,
    is_consolidated_invoice: !!raw.is_consolidated_invoice,
    counted,
    sign,
    subtotal: s(subtotal),
    discount: s(discount),
    iva: s(raw.source === 'return' ? tax : tax - inc),
    other_taxes: s(inc),
    total: s(total),
    net: s(net),
    paid: round2(paid),
    balance: round2(balance),
    cost: s(cost),
    profit,
    margin: cost === null || !(net > 0) ? null : round2(((net - cost) / net) * 100),
    by_type: { product: s(split.product), service: s(split.service), free_line: s(split.free_line) },
  };
}

const TOTAL_FIELDS = ['subtotal', 'discount', 'iva', 'other_taxes', 'total', 'net', 'paid', 'balance', 'cost', 'profit'];

/** Totales de las filas que cuentan. */
function sumRows(rows) {
  const t = Object.fromEntries(TOTAL_FIELDS.map((f) => [f, 0]));
  t.documents = 0;
  for (const r of rows) {
    if (!r.counted) continue;
    t.documents += 1;
    for (const f of TOTAL_FIELDS) t[f] += num(r[f]);
  }
  for (const f of TOTAL_FIELDS) t[f] = round2(t[f]);
  t.margin = t.net > 0 ? round2((t.profit / t.net) * 100) : null;
  return t;
}

/**
 * Comisión por vendedor sobre la base sin IVA de lo facturado en el período:
 * facturas + remisiones + notas débito − notas crédito − devoluciones sin nota.
 * `rows` son filas de buildDocRow (montos con signo). pct: % de comisión.
 */
function buildSellerCommissions(rows, { pct = 0 } = {}) {
  const rate = num(pct);
  const bySeller = new Map();
  for (const r of rows) {
    if (!r.counted) continue;
    const key = r.seller_id || 'none';
    if (!bySeller.has(key)) {
      bySeller.set(key, {
        seller_id: r.seller_id || null, seller_name: r.seller_name || 'Sin vendedor',
        documents: 0, invoiced: 0, credits: 0, base: 0, total_with_tax: 0,
        by_type: { product: 0, service: 0, free_line: 0 },
        details: [],
      });
    }
    const s = bySeller.get(key);
    s.documents += 1;
    if (r.net >= 0) s.invoiced += r.net; else s.credits += -r.net;
    s.base += r.net;
    s.total_with_tax += num(r.total);
    for (const t of LINE_TYPES) s.by_type[t] += num(r.by_type?.[t]);
    s.details.push({
      source: r.source, id: r.id, sale_id: r.sale_id, day: r.day, doc_type: r.doc_type, doc_type_label: r.doc_type_label,
      number: r.number, dian_number: r.dian_number, customer_name: r.customer_name, net: r.net, tax: round2(num(r.total) - num(r.net)), total: num(r.total), by_type: r.by_type,
    });
  }
  const sellers = [...bySeller.values()].map((s) => {
    const base = round2(s.base);
    return {
      ...s,
      invoiced: round2(s.invoiced), credits: round2(s.credits), base, tax: round2(s.total_with_tax - base), total_with_tax: round2(s.total_with_tax),
      by_type: { product: round2(s.by_type.product), service: round2(s.by_type.service), free_line: round2(s.by_type.free_line) },
      commission_percentage: rate,
      commission: Math.round(base * rate / 100),
    };
  }).sort((a, b) => b.base - a.base);
  const summary = {
    sellers: sellers.length,
    documents: sellers.reduce((t, s) => t + s.documents, 0),
    invoiced: round2(sellers.reduce((t, s) => t + s.invoiced, 0)),
    credits: round2(sellers.reduce((t, s) => t + s.credits, 0)),
    base: round2(sellers.reduce((t, s) => t + s.base, 0)),
    tax: round2(sellers.reduce((t, s) => t + s.tax, 0)),
    total_with_tax: round2(sellers.reduce((t, s) => t + s.total_with_tax, 0)),
    by_type: {
      product: round2(sellers.reduce((t, s) => t + s.by_type.product, 0)),
      service: round2(sellers.reduce((t, s) => t + s.by_type.service, 0)),
      free_line: round2(sellers.reduce((t, s) => t + s.by_type.free_line, 0)),
    },
    commission: sellers.reduce((t, s) => t + s.commission, 0),
    commission_percentage: rate,
  };
  return { sellers, summary };
}

// ── Consultas ────────────────────────────────────────────────────────────

/**
 * Condición SQL "el día colombiano de `col` está entre :from y :to". Un día de
 * calendario (medianoche UTC exacta, ej. sale_date elegido en el formulario)
 * se toma tal cual; cualquier otro valor es un instante y se lleva a Colombia
 * (ver utils/colombiaTime.js: con solo coDayRange se perderían los de
 * medianoche UTC del primer día, que en Bogotá son las 7 p. m. del anterior).
 */
function coDaySql(col) {
  return `((${col} = date_trunc('day', ${col}) AND ${col} >= :calStart AND ${col} <= :calEnd)
    OR (${col} <> date_trunc('day', ${col}) AND ${col} >= :instStart AND ${col} <= :instEnd))`;
}

function dateReplacements(from, to) {
  return {
    calStart: `${from}T00:00:00.000Z`,
    calEnd: `${to}T00:00:00.000Z`,
    instStart: coDayRange(from).start.toISOString(),
    instEnd: coDayRange(to).end.toISOString(),
  };
}

function normalizePeriod(query = {}) {
  const today = coToday();
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  let from = DATE_RE.test(query.from_date || '') ? query.from_date : `${today.slice(0, 7)}-01`;
  let to = DATE_RE.test(query.to_date || '') ? query.to_date : today;
  if (from > to) [from, to] = [to, from];
  return { from, to };
}

const STATUS_FILTERS = {
  valid: { sales: `s.status IN ('completed', 'pending')`, returns: true },
  cancelled: { sales: `s.status = 'cancelled'`, returns: false },
  all: { sales: `s.status IN ('completed', 'pending', 'cancelled')`, returns: true },
};

/**
 * Filas crudas de documentos del período con sus agregados por línea.
 * filters: { from, to, branchId, sellerId, customerId, docType, status,
 *            hideRemisiones, tenantId }
 */
async function fetchDocuments(filters) {
  const S = getCurrentSchema() || 'public';
  const statusFilter = STATUS_FILTERS[filters.status] || STATUS_FILTERS.valid;
  const r = { tenantId: filters.tenantId, ...dateReplacements(filters.from, filters.to) };

  const saleConds = [
    's.tenant_id = :tenantId',
    `(s.document_type IS NULL OR s.document_type::text IN ('factura', 'remision', 'nota_credito', 'nota_debito'))`,
    statusFilter.sales,
    // Ventas sin tipo: solo las confirmadas (un borrador nunca tiene status completed/pending sin tipo, pero por si acaso).
    coDaySql('COALESCE(s.sale_date, s.created_at)'),
  ];
  if (filters.hideRemisiones) saleConds.push(`s.document_type IS DISTINCT FROM 'remision'`);
  if (filters.branchId) { saleConds.push('s.branch_id = :branchId'); r.branchId = filters.branchId; }
  if (filters.customerId) { saleConds.push('s.customer_id = :customerId'); r.customerId = filters.customerId; }

  // Vendedor de la nota = el del documento original.
  const sellerExpr = `COALESCE(ref.seller_id, ref.created_by, s.seller_id, s.created_by)`;
  if (filters.sellerId) { saleConds.push(`${sellerExpr} = :sellerId`); r.sellerId = filters.sellerId; }

  const docType = filters.docType;
  if (docType && docType !== 'devolucion') {
    if (docType === 'venta') saleConds.push('s.document_type IS NULL');
    else { saleConds.push('s.document_type::text = :docType'); r.docType = docType; }
  }

  const salesSql = `
    SELECT 'sale' AS source, s.id, NULL::uuid AS sale_id, COALESCE(s.sale_date, s.created_at) AS doc_date,
      s.document_type::text AS doc_type, s.sale_number AS number, s.dian_invoice_number,
      ref.sale_number AS reference_number,
      s.status::text AS status, s.dian_status::text AS dian_status,
      s.customer_id, s.customer_name, s.customer_tax_id,
      ${sellerExpr} AS seller_id,
      s.branch_id, br.name AS branch_name, s.payment_form::text AS payment_form, s.payment_method,
      s.is_consolidated_invoice, s.invoiced_in_sale_id,
      COALESCE(ref.is_consolidated_invoice, false) AS ref_is_consolidated,
      EXISTS (SELECT 1 FROM "${S}".customer_returns crx WHERE crx.credit_note_sale_id = s.id) AS from_return,
      s.subtotal, s.discount_amount, s.global_discount_amount, s.tax_amount, s.total_amount,
      s.paid_amount, s.returned_amount,
      li.inc_amount, li.base_product, li.base_service, li.base_free,
      CASE
        WHEN s.document_type::text IN ('nota_credito') THEN COALESCE(rc.cost, 0)
        WHEN s.document_type::text = 'nota_debito' THEN 0
        ELSE li.cost
      END AS cost
    FROM "${S}".sales s
    LEFT JOIN "${S}".sales ref ON ref.id = s.reference_sale_id
    LEFT JOIN "${S}".branches br ON br.id = s.branch_id
    LEFT JOIN LATERAL (
      SELECT
        COALESCE(SUM(COALESCE(si.inc_amount, 0)), 0) AS inc_amount,
        COALESCE(SUM(CASE WHEN si.item_type::text = 'product' THEN si.total - COALESCE(si.tax_amount, 0) - COALESCE(si.inc_amount, 0) ELSE 0 END), 0) AS base_product,
        COALESCE(SUM(CASE WHEN si.item_type::text = 'service' THEN si.total - COALESCE(si.tax_amount, 0) - COALESCE(si.inc_amount, 0) ELSE 0 END), 0) AS base_service,
        COALESCE(SUM(CASE WHEN si.item_type::text NOT IN ('product', 'service') THEN si.total - COALESCE(si.tax_amount, 0) - COALESCE(si.inc_amount, 0) ELSE 0 END), 0) AS base_free,
        COALESCE(SUM(CASE WHEN si.item_type::text = 'product'
          THEN si.quantity * CASE WHEN si.unit_cost > 0 THEN si.unit_cost ELSE COALESCE(p.average_cost, 0) END
          ELSE 0 END), 0) AS cost
      FROM "${S}".sale_items si
      LEFT JOIN "${S}".products p ON p.id = si.product_id
      WHERE si.sale_id = s.id
    ) li ON TRUE
    LEFT JOIN LATERAL (
      SELECT SUM(cri.quantity * COALESCE(cri.unit_cost, 0)) AS cost
      FROM "${S}".customer_returns crc
      JOIN "${S}".customer_return_items cri ON cri.return_id = crc.id
      WHERE crc.credit_note_sale_id = s.id
    ) rc ON TRUE
    WHERE ${saleConds.join(' AND ')}`;

  const includeReturns = statusFilter.returns && (!docType || docType === 'devolucion');
  let returnsSql = null;
  if (includeReturns) {
    const retConds = [
      'cr.tenant_id = :tenantId',
      `cr.status = 'approved'`,
      'cr.reversed_at IS NULL',
      'cr.credit_note_sale_id IS NULL',
      coDaySql('cr.return_date'),
    ];
    if (filters.hideRemisiones) retConds.push(`s.document_type IS DISTINCT FROM 'remision'`);
    if (filters.branchId) retConds.push('s.branch_id = :branchId');
    if (filters.customerId) retConds.push('COALESCE(cr.customer_id, s.customer_id) = :customerId');
    if (filters.sellerId) retConds.push('COALESCE(s.seller_id, s.created_by) = :sellerId');
    returnsSql = `
      SELECT 'return' AS source, cr.id, cr.sale_id, cr.return_date AS doc_date,
        'devolucion' AS doc_type, cr.return_number AS number, NULL AS dian_invoice_number,
        s.sale_number AS reference_number,
        'completed' AS status, NULL AS dian_status,
        COALESCE(cr.customer_id, s.customer_id) AS customer_id, s.customer_name, s.customer_tax_id,
        COALESCE(s.seller_id, s.created_by) AS seller_id,
        s.branch_id, br.name AS branch_name, NULL AS payment_form, cr.refund_method AS payment_method,
        false AS is_consolidated_invoice, NULL::uuid AS invoiced_in_sale_id,
        false AS ref_is_consolidated, true AS from_return,
        NULL::numeric AS subtotal, cr.discount_amount, 0::numeric AS global_discount_amount, cr.tax AS tax_amount, cr.total_amount,
        0::numeric AS paid_amount, 0::numeric AS returned_amount,
        0::numeric AS inc_amount, li.base_product, li.base_service, li.base_free, li.cost
      FROM "${S}".customer_returns cr
      JOIN "${S}".sales s ON s.id = cr.sale_id
      LEFT JOIN "${S}".branches br ON br.id = s.branch_id
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(SUM(CASE WHEN si.item_type::text = 'product' THEN COALESCE(cri.total, 0) - COALESCE(cri.tax, 0) ELSE 0 END), 0) AS base_product,
          COALESCE(SUM(CASE WHEN si.item_type::text = 'service' THEN COALESCE(cri.total, 0) - COALESCE(cri.tax, 0) ELSE 0 END), 0) AS base_service,
          COALESCE(SUM(CASE WHEN si.item_type IS NULL OR si.item_type::text NOT IN ('product', 'service') THEN COALESCE(cri.total, 0) - COALESCE(cri.tax, 0) ELSE 0 END), 0) AS base_free,
          COALESCE(SUM(cri.quantity * COALESCE(cri.unit_cost, 0)), 0) AS cost
        FROM "${S}".customer_return_items cri
        LEFT JOIN "${S}".sale_items si ON si.id = cri.sale_item_id
        WHERE cri.return_id = cr.id
      ) li ON TRUE
      WHERE ${retConds.join(' AND ')}`;
  }

  const sql = `
    SELECT d.*, TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS seller_name
    FROM (${docType === 'devolucion' ? returnsSql : (returnsSql ? `${salesSql} UNION ALL ${returnsSql}` : salesSql)}) d
    LEFT JOIN public.users u ON u.id = d.seller_id
    ORDER BY d.doc_date ASC, d.number ASC`;
  if (docType === 'devolucion' && !returnsSql) return [];
  return sequelize.query(sql, { replacements: r, type: QueryTypes.SELECT });
}

/** Líneas de los documentos dados (detalle por línea). */
async function fetchLines(rows) {
  const S = getCurrentSchema() || 'public';
  const saleIds = rows.filter((x) => x.source === 'sale').map((x) => x.id);
  const returnIds = rows.filter((x) => x.source === 'return').map((x) => x.id);
  const out = new Map();
  const push = (docId, line) => { if (!out.has(docId)) out.set(docId, []); out.get(docId).push(line); };
  const CHUNK = 1000;
  for (let i = 0; i < saleIds.length; i += CHUNK) {
    const ids = saleIds.slice(i, i + CHUNK);
    const lines = await sequelize.query(`
      SELECT si.sale_id AS doc_id, si.item_type::text AS item_type, si.product_name, si.product_sku,
        si.quantity, si.unit_price, COALESCE(si.discount_amount, 0) AS discount_amount,
        si.total - COALESCE(si.tax_amount, 0) - COALESCE(si.inc_amount, 0) AS net,
        COALESCE(si.tax_amount, 0) AS iva, COALESCE(si.inc_amount, 0) AS inc, si.total,
        CASE WHEN si.item_type::text = 'product'
          THEN si.quantity * CASE WHEN si.unit_cost > 0 THEN si.unit_cost ELSE COALESCE(p.average_cost, 0) END
          ELSE 0 END AS cost
      FROM "${S}".sale_items si
      LEFT JOIN "${S}".products p ON p.id = si.product_id
      WHERE si.sale_id IN (:ids)
      ORDER BY si.created_at ASC, si.id ASC`, { replacements: { ids }, type: QueryTypes.SELECT });
    for (const l of lines) push(l.doc_id, l);
  }
  for (let i = 0; i < returnIds.length; i += CHUNK) {
    const ids = returnIds.slice(i, i + CHUNK);
    const lines = await sequelize.query(`
      SELECT cri.return_id AS doc_id, COALESCE(si.item_type::text, 'product') AS item_type,
        COALESCE(si.product_name, p.name) AS product_name, COALESCE(si.product_sku, p.sku) AS product_sku,
        cri.quantity, cri.unit_price, 0 AS discount_amount,
        COALESCE(cri.total, 0) - COALESCE(cri.tax, 0) AS net, COALESCE(cri.tax, 0) AS iva, 0 AS inc, cri.total,
        cri.quantity * COALESCE(cri.unit_cost, 0) AS cost
      FROM "${S}".customer_return_items cri
      LEFT JOIN "${S}".sale_items si ON si.id = cri.sale_item_id
      LEFT JOIN "${S}".products p ON p.id = cri.product_id
      WHERE cri.return_id IN (:ids)`, { replacements: { ids }, type: QueryTypes.SELECT });
    for (const l of lines) push(l.doc_id, l);
  }
  return out;
}

/**
 * Línea presentable con el signo del documento. En las notas el costo va solo
 * en el total del documento (el de la devolución que las originó, o 0).
 */
function buildLineRow(line, doc) {
  const sign = doc.sign;
  const isNote = doc.doc_type === 'nota_credito' || doc.doc_type === 'nota_debito';
  const net = num(line.net);
  const cost = isNote || doc.cost === null ? null : num(line.cost);
  return {
    item_type: line.item_type,
    product_name: line.product_name,
    product_sku: line.product_sku || '',
    quantity: round2(sign * num(line.quantity)),
    unit_price: round2(num(line.unit_price)),
    discount: round2(sign * num(line.discount_amount)),
    net: round2(sign * net),
    iva: round2(sign * num(line.iva)),
    other_taxes: round2(sign * num(line.inc)),
    total: round2(sign * num(line.total)),
    cost: cost === null ? null : round2(sign * cost),
    profit: cost === null ? null : round2(sign * (net - cost)),
  };
}

module.exports = {
  LINE_TYPES,
  DOC_TYPE_LABELS,
  docNetBase,
  isCounted,
  splitByLineType,
  buildDocRow,
  sumRows,
  buildSellerCommissions,
  buildLineRow,
  coDaySql,
  dateReplacements,
  normalizePeriod,
  fetchDocuments,
  fetchLines,
};
