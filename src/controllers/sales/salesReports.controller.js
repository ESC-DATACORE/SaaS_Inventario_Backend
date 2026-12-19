// backend/src/controllers/sales/salesReports.controller.js
//
// Informe detallado de ventas y comisión de vendedores sobre facturación.
// La lógica (qué documentos, base sin IVA, notas, consolidadas) está en
// services/sales/salesReports.service.js.

'use strict';

const logger = require('../../config/logger');
const { User } = require('../../models');
const { resolveBranchFilter } = require('../../utils/branchFilter');
const { shouldHideRemisiones } = require('../../utils/remisionVisibility');
const { parsePagination, paginateArray } = require('../../utils/pagination');
const svc = require('../../services/sales/salesReports.service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOC_TYPES = ['factura', 'remision', 'nota_credito', 'nota_debito', 'devolucion', 'venta'];
const EXPORT_MAX = 20000;

function readFilters(req) {
  const q = req.query || {};
  const { from, to } = svc.normalizePeriod(q);
  const branchId = resolveBranchFilter(req);
  return {
    tenantId: req.tenant_id,
    from,
    to,
    branchId: branchId && UUID_RE.test(branchId) ? branchId : null,
    sellerId: UUID_RE.test(q.seller_id || '') ? q.seller_id : null,
    customerId: UUID_RE.test(q.customer_id || '') ? q.customer_id : null,
    docType: DOC_TYPES.includes(q.document_type) ? q.document_type : null,
    status: ['valid', 'cancelled', 'all'].includes(q.status) ? q.status : 'valid',
    hideRemisiones: shouldHideRemisiones(req),
  };
}

// GET /sales/reports/detailed
//   from_date, to_date (YYYY-MM-DD, día colombiano; por defecto el mes en curso)
//   branch_id, seller_id, customer_id, document_type, status (valid|cancelled|all)
//   lines=1 (detalle por línea), page/limit, all=1 (todo, para exportar)
const detailed = async (req, res) => {
  try {
    const filters = readFilters(req);
    const options = { countConsolidated: filters.hideRemisiones };
    const raw = await svc.fetchDocuments(filters);
    const rows = raw.map((r) => svc.buildDocRow(r, options));
    const totals = svc.sumRows(rows);
    const byType = {};
    for (const r of rows) {
      if (!r.counted) continue;
      const t = byType[r.doc_type] || (byType[r.doc_type] = { doc_type: r.doc_type, label: r.doc_type_label, documents: 0, net: 0, total: 0 });
      t.documents += 1; t.net += r.net; t.total += r.total;
    }
    for (const t of Object.values(byType)) { t.net = Math.round(t.net * 100) / 100; t.total = Math.round(t.total * 100) / 100; }

    let page;
    if (req.query.all === '1' || req.query.all === 'true') {
      if (rows.length > EXPORT_MAX) {
        return res.status(400).json({ success: false, message: `Son ${rows.length} documentos: acota el período o los filtros (máximo ${EXPORT_MAX}).` });
      }
      page = { data: rows, pagination: { page: 1, limit: rows.length, total: rows.length, pages: 1 } };
    } else {
      page = paginateArray(rows, parsePagination(req.query, { defaultLimit: 50 }));
    }

    if (req.query.lines === '1' || req.query.lines === 'true') {
      const lines = await svc.fetchLines(page.data);
      page.data = page.data.map((doc) => ({ ...doc, lines: (lines.get(doc.id) || []).map((l) => svc.buildLineRow(l, doc)) }));
    }

    res.json({
      success: true,
      data: page.data,
      pagination: page.pagination,
      totals,
      by_type: Object.values(byType),
      period: { from_date: filters.from, to_date: filters.to },
      consolidated_counted: options.countConsolidated,
    });
  } catch (error) {
    logger.error('Error en informe detallado de ventas:', error);
    res.status(500).json({ success: false, message: 'Error al generar el informe de ventas' });
  }
};

// GET /sales/reports/seller-commissions
//   from_date, to_date, branch_id, seller_id, commission_percentage
const sellerCommissions = async (req, res) => {
  try {
    const filters = { ...readFilters(req), customerId: null, docType: null, status: 'valid' };
    const options = { countConsolidated: filters.hideRemisiones };
    const raw = await svc.fetchDocuments(filters);
    const rows = raw.map((r) => svc.buildDocRow(r, options));
    const pct = Math.min(Math.max(parseFloat(req.query.commission_percentage) || 0, 0), 100);
    const { sellers, summary } = svc.buildSellerCommissions(rows, { pct });
    res.json({
      success: true,
      data: sellers,
      summary,
      period: { from_date: filters.from, to_date: filters.to },
      consolidated_counted: options.countConsolidated,
    });
  } catch (error) {
    logger.error('Error en informe de comisión de vendedores:', error);
    res.status(500).json({ success: false, message: 'Error al generar el informe de comisiones' });
  }
};

// GET /sales/sellers — usuarios activos de la empresa que pueden figurar como
// vendedor (selector del formulario de venta y filtros de informes). Abierto a
// cualquier usuario del tenant: solo nombre y rol.
const sellers = async (req, res) => {
  try {
    const users = await User.findAll({
      where: { tenant_id: req.tenant_id, is_active: true },
      attributes: ['id', 'first_name', 'last_name', 'role'],
      order: [['first_name', 'ASC'], ['last_name', 'ASC']],
    });
    res.json({ success: true, data: users });
  } catch (error) {
    logger.error('Error listando vendedores:', error);
    res.status(500).json({ success: false, message: 'Error listando vendedores' });
  }
};

module.exports = { detailed, sellerCommissions, sellers };
