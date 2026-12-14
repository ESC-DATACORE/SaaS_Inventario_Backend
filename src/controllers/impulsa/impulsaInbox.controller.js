// backend/src/controllers/impulsa/impulsaInbox.controller.js
//
// Bandeja de lo que llega de Impulsa (OT por FTP) y homologación de
// referencias. Montado en /api/impulsa (requireModule('impulsa')).
// Ver services/impulsa/otImport.service.js.

const { Op, fn, col, where: sqlWhere } = require('sequelize');
const logger = require('../../config/logger');
const { parsePagination, buildPagination } = require('../../utils/pagination');
const { normalizeOt } = require('../../services/impulsa/otPayload');
const { normalizeNegocio, normalizeActa, ACTA_CODES } = require('../../services/impulsa/negocioPayload');
const { processDocument } = require('../../services/impulsa/inbound.service');

const ITEM_TYPES = ['repuesto', 'servicio', 'mano_obra'];

function models() {
  return require('../../models');
}

const LINE_KIND = { vehicle: 'Vehículo', part: 'Repuesto', transit: 'Trámite (terceros)', acta: 'Trámite (terceros)' };
const negocioLine = (l, i) => ({
  item: i + 1, kind: l.kind, kind_label: LINE_KIND[l.kind], code: l.code, description: l.description, quantity: l.quantity,
  lineTotal: l.total, unitPrice: l.quantity ? l.gross / l.quantity : l.gross, discount: Math.max(0, l.gross - l.total),
});

function previewHttp(doc) {
  try {
    if (doc.source === 'http_negocio') {
      const n = normalizeNegocio(doc.payload);
      return {
        external_id: n.externalId,
        status_name: n.statusName || n.statusCode,
        customer: { name: n.owner.businessName, document_type: n.owner.documentType, tax_id: n.owner.taxId },
        vehicle: { plate: null, brand: n.vehicle.brand, model: n.vehicle.line || n.vehicle.description, year: n.vehicle.year, color: n.vehicle.color, engineNumber: n.vehicle.engineNumber, vin: n.vehicle.vin },
        payment: n.payment,
        lines: n.lines.map(negocioLine),
        total: n.lines.reduce((s, l) => s + l.total, 0),
      };
    }
    const a = normalizeActa(doc.payload);
    const lines = [
      a.matricula > 0 && { kind: 'acta', code: ACTA_CODES.matricula, description: 'Matrícula', quantity: 1, gross: a.matricula, total: a.matricula },
      a.soat > 0 && { kind: 'acta', code: ACTA_CODES.soat, description: 'SOAT', quantity: 1, gross: a.soat, total: a.soat },
    ].filter(Boolean);
    return {
      external_id: a.negocioId,
      status_name: a.statusName || a.statusCode,
      customer: { name: String(doc.payload?.NombrePropietario || '').trim() || null, tax_id: String(doc.payload?.DocumentoPropietario || '').trim() || null },
      vehicle: { plate: a.plate },
      acta_url: a.url,
      lines: lines.map(negocioLine),
      total: lines.reduce((s, l) => s + l.total, 0),
    };
  } catch (err) {
    return { error: err.message };
  }
}

function preview(doc) {
  if (doc.source === 'http_negocio' || doc.source === 'http_acta') return previewHttp(doc);
  if (doc.source !== 'ftp_ot') return null;
  try {
    const n = normalizeOt(doc.payload, { fileName: doc.file_name });
    return {
      external_id: n.externalId,
      date: n.date,
      customer: { name: n.customer.businessName, document_type: n.customer.documentType, tax_id: n.customer.taxId, email: n.customer.email, phone: n.customer.phone },
      vehicle: n.vehicle,
      mileage: n.mileage,
      notes: n.notes,
      lines: n.lines,
      total: n.lines.reduce((s, l) => s + l.lineTotal, 0),
    };
  } catch (err) {
    return { error: err.message };
  }
}

function present(doc, { withPayload = false } = {}) {
  const p = preview(doc);
  return {
    id: doc.id,
    source: doc.source,
    external_id: doc.external_id,
    file_name: doc.file_name,
    remote_mtime: doc.remote_mtime,
    status: doc.status,
    review_reasons: doc.review_reasons || [],
    work_order_id: doc.work_order_id,
    work_order_number: doc.work_order?.order_number || null,
    sale_id: doc.sale_id,
    sale_number: doc.sale?.sale_number || null,
    sale_status: doc.sale?.status || null,
    attempts: doc.attempts,
    last_error: doc.last_error,
    processed_at: doc.processed_at,
    created_at: doc.created_at,
    customer_name: p?.customer?.name || null,
    plate: p?.vehicle?.plate || null,
    total: p?.total ?? null,
    ...(withPayload ? { preview: p, payload: doc.payload } : {}),
  };
}

const listDocuments = async (req, res) => {
  try {
    const { ImpulsaInboundDocument, WorkOrder, Sale } = models();
    const tenantId = req.user.tenant_id;
    const pg = parsePagination(req.query);
    const where = { tenant_id: tenantId };
    if (req.query.status) where.status = String(req.query.status).split(',');
    if (req.query.search) {
      const term = String(req.query.search).trim();
      where[Op.or] = [
        { external_id: term },
        { file_name: { [Op.iLike]: `%${term}%` } },
        { payload: { Vehiculo: { Placa: term.toUpperCase() } } },
        { payload: { Placa: term.toUpperCase() } },
        { payload: { DocumentoPropietario: term } },
      ];
    }
    const { rows, count } = await ImpulsaInboundDocument.findAndCountAll({
      where,
      include: [
        { model: WorkOrder, as: 'work_order', attributes: ['id', 'order_number'], required: false },
        { model: Sale, as: 'sale', attributes: ['id', 'sale_number', 'status'], required: false },
      ],
      order: [['created_at', 'DESC']],
      limit: pg.limit,
      offset: pg.offset,
    });
    res.json({ success: true, data: rows.map((d) => present(d)), pagination: buildPagination(pg, count) });
  } catch (error) {
    logger.error('[impulsa] Error listando documentos:', error);
    res.status(500).json({ success: false, message: 'Error al listar los documentos de Impulsa' });
  }
};

const summary = async (req, res) => {
  try {
    const { ImpulsaInboundDocument, ImpulsaTenantConfig } = models();
    const tenantId = req.user.tenant_id;
    const rows = await ImpulsaInboundDocument.findAll({
      where: { tenant_id: tenantId },
      attributes: ['status', [fn('count', col('id')), 'n']],
      group: ['status'],
      raw: true,
    });
    const counts = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
    const cfg = await ImpulsaTenantConfig.findOne({ where: { tenant_id: tenantId } });
    res.json({
      success: true,
      counts,
      connection: cfg ? {
        enabled: cfg.enabled, ftp_enabled: cfg.ftp_enabled, auto_invoice: cfg.auto_invoice,
        last_ftp_poll_at: cfg.last_ftp_poll_at, last_ftp_ok_at: cfg.last_ftp_ok_at, last_error: cfg.last_error, last_error_at: cfg.last_error_at,
      } : null,
    });
  } catch (error) {
    logger.error('[impulsa] Error en resumen:', error);
    res.status(500).json({ success: false, message: 'Error al leer el resumen de Impulsa' });
  }
};

const getDocument = async (req, res) => {
  try {
    const { ImpulsaInboundDocument, WorkOrder, ImpulsaReferenceMap, Product, Sale } = models();
    const tenantId = req.user.tenant_id;
    const doc = await ImpulsaInboundDocument.findOne({
      where: { id: req.params.id, tenant_id: tenantId },
      include: [
        { model: WorkOrder, as: 'work_order', attributes: ['id', 'order_number'], required: false },
        { model: Sale, as: 'sale', attributes: ['id', 'sale_number', 'status'], required: false },
      ],
    });
    if (!doc) return res.status(404).json({ success: false, message: 'Documento no encontrado' });
    const data = present(doc, { withPayload: true });

    // Cómo se resuelve hoy cada línea (para la pantalla de homologación).
    const codes = [...new Set((data.preview?.lines || []).map((l) => l.code).filter(Boolean))];
    const maps = codes.length ? await ImpulsaReferenceMap.findAll({
      where: { tenant_id: tenantId, impulsa_code: codes },
      include: [{ model: Product, as: 'product', attributes: ['id', 'sku', 'name', 'product_type', 'is_labor', 'current_stock', 'tax_percentage'], required: false }],
    }) : [];
    const byCode = Object.fromEntries(maps.map((m) => [m.impulsa_code, { id: m.id, item_type: m.item_type, source: m.source, product: m.product }]));
    if (data.preview?.lines) data.preview.lines = data.preview.lines.map((l) => ({ ...l, mapping: byCode[l.code] || null }));

    // Otras versiones de la misma OT.
    data.versions = doc.external_id ? (await ImpulsaInboundDocument.findAll({
      where: { tenant_id: tenantId, source: doc.source, external_id: doc.external_id },
      attributes: ['id', 'file_name', 'status', 'remote_mtime', 'created_at'],
      order: [['remote_mtime', 'DESC'], ['created_at', 'DESC']],
      limit: 30,
    })).map((v) => v.get({ plain: true })) : [];
    res.json({ success: true, data });
  } catch (error) {
    logger.error('[impulsa] Error leyendo documento:', error);
    res.status(500).json({ success: false, message: 'Error al leer el documento' });
  }
};

const reprocess = async (req, res) => {
  try {
    const { ImpulsaInboundDocument } = models();
    const doc = await ImpulsaInboundDocument.findOne({ where: { id: req.params.id, tenant_id: req.user.tenant_id } });
    if (!doc) return res.status(404).json({ success: false, message: 'Documento no encontrado' });
    if (!['needs_review', 'error', 'pending'].includes(doc.status)) {
      return res.status(400).json({ success: false, message: 'Solo se reprocesan documentos pendientes, en revisión o con error' });
    }
    if (doc.status === 'error' && doc.payload?.raw !== undefined) {
      return res.status(400).json({ success: false, message: 'El archivo no era un JSON válido; no hay nada que reprocesar' });
    }
    // Un documento con error vuelve a pendiente para que el procesador lo tome.
    if (doc.status === 'error') await doc.update({ status: 'pending' });
    const out = await processDocument(doc.id, { tenantId: req.user.tenant_id, userId: req.user.id });
    res.json({ success: true, data: present(out), message: out.status === 'processed' ? 'Documento procesado' : 'El documento sigue con pendientes' });
  } catch (error) {
    logger.error('[impulsa] Error reprocesando documento:', error);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Error al reprocesar el documento' });
  }
};

const discard = async (req, res) => {
  try {
    const { ImpulsaInboundDocument } = models();
    const doc = await ImpulsaInboundDocument.findOne({ where: { id: req.params.id, tenant_id: req.user.tenant_id } });
    if (!doc) return res.status(404).json({ success: false, message: 'Documento no encontrado' });
    if (['processed', 'discarded'].includes(doc.status)) {
      return res.status(400).json({ success: false, message: 'Este documento ya fue procesado o descartado' });
    }
    const note = String(req.body?.reason || '').trim().slice(0, 500);
    await doc.update({
      status: 'discarded',
      processed_at: new Date(),
      processed_by: req.user.id,
      review_reasons: [...(doc.review_reasons || []), { type: 'discarded', severity: 'warning', message: note ? `Descartado: ${note}` : 'Descartado por un usuario' }],
    });
    res.json({ success: true, data: present(doc), message: 'Documento descartado' });
  } catch (error) {
    logger.error('[impulsa] Error descartando documento:', error);
    res.status(500).json({ success: false, message: 'Error al descartar el documento' });
  }
};

// ── Homologación de referencias ─────────────────────────────────────────

const listReferenceMap = async (req, res) => {
  try {
    const { ImpulsaReferenceMap, Product } = models();
    const pg = parsePagination(req.query);
    const where = { tenant_id: req.user.tenant_id };
    if (req.query.search) where.impulsa_code = { [Op.iLike]: `%${String(req.query.search).trim()}%` };
    const { rows, count } = await ImpulsaReferenceMap.findAndCountAll({
      where,
      include: [{ model: Product, as: 'product', attributes: ['id', 'sku', 'name', 'product_type', 'is_labor'], required: false }],
      order: [['impulsa_code', 'ASC']],
      limit: pg.limit,
      offset: pg.offset,
    });
    res.json({ success: true, data: rows, pagination: buildPagination(pg, count) });
  } catch (error) {
    logger.error('[impulsa] Error listando homologaciones:', error);
    res.status(500).json({ success: false, message: 'Error al listar las homologaciones' });
  }
};

function itemTypeFor(product, requested) {
  const { workOrderItemTypeForProduct } = require('../workshop/workOrders.controller');
  const natural = workOrderItemTypeForProduct(product);
  if (!requested) return natural;
  // Un servicio no puede ser repuesto (no descuenta inventario) ni al revés.
  if ((requested === 'repuesto') !== (natural === 'repuesto')) return null;
  return requested;
}

const upsertReferenceMap = async (req, res) => {
  try {
    const { ImpulsaReferenceMap, Product } = models();
    const tenantId = req.user.tenant_id;
    const code = String(req.body?.impulsa_code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ success: false, message: 'Falta el código de Impulsa' });
    if (req.body.item_type && !ITEM_TYPES.includes(req.body.item_type)) {
      return res.status(400).json({ success: false, message: 'Tipo de línea inválido' });
    }
    const product = await Product.findOne({ where: { id: req.body.product_id, tenant_id: tenantId } });
    if (!product) return res.status(404).json({ success: false, message: 'Producto no encontrado' });
    const itemType = itemTypeFor(product, req.body.item_type);
    if (!itemType) return res.status(400).json({ success: false, message: 'Un servicio no puede homologarse como repuesto, ni un repuesto como servicio' });

    const existing = await ImpulsaReferenceMap.findOne({ where: { tenant_id: tenantId, impulsa_code: code } });
    const data = { product_id: product.id, item_type: itemType, source: 'manual', created_by: req.user.id };
    const map = existing ? await existing.update(data) : await ImpulsaReferenceMap.create({ tenant_id: tenantId, impulsa_code: code, ...data });
    res.json({ success: true, data: map, message: `${code} homologado con ${product.name}` });
  } catch (error) {
    logger.error('[impulsa] Error guardando homologación:', error);
    res.status(500).json({ success: false, message: 'Error al guardar la homologación' });
  }
};

/**
 * Crea el producto o servicio en Pitbox con el código de Impulsa como SKU y lo
 * homologa. Nace en cero existencias: el stock entra por compra o ajuste,
 * como cualquier producto.
 */
const createProductFromCode = async (req, res) => {
  const { sequelize } = require('../../config/database');
  const transaction = await sequelize.transaction();
  try {
    const { ImpulsaReferenceMap, Product } = models();
    const tenantId = req.user.tenant_id;
    const code = String(req.body?.impulsa_code || '').trim().toUpperCase();
    const name = String(req.body?.name || '').trim();
    // Cobro para terceros (matrícula, SOAT, vueltas de tránsito del Negocio):
    // servicio excluido de IVA cuyo ingreso va a la 2815 (no es ingreso propio).
    const thirdParty = req.body?.third_party === true;
    const itemType = thirdParty ? 'servicio' : req.body?.item_type;
    const price = Number(req.body?.price) || 0;
    const taxPct = thirdParty ? 0 : (req.body?.tax_percentage === undefined ? 19 : Number(req.body.tax_percentage));
    if (!code || !name) { await transaction.rollback(); return res.status(400).json({ success: false, message: 'Código y nombre son obligatorios' }); }
    if (!ITEM_TYPES.includes(itemType)) { await transaction.rollback(); return res.status(400).json({ success: false, message: 'Tipo de línea inválido' }); }
    if (!(taxPct >= 0 && taxPct <= 100)) { await transaction.rollback(); return res.status(400).json({ success: false, message: 'IVA inválido' }); }
    if (code.length > 50) { await transaction.rollback(); return res.status(400).json({ success: false, message: 'El código supera 50 caracteres' }); }

    const dup = await Product.findOne({ where: { tenant_id: tenantId, [Op.and]: [sqlWhere(fn('upper', col('sku')), code)] }, transaction });
    if (dup) { await transaction.rollback(); return res.status(409).json({ success: false, message: `Ya existe un producto con SKU ${dup.sku}: homológalo con ese` }); }

    let revenueAccountId = null;
    if (thirdParty) {
      const { ChartOfAccount } = models();
      const acc = await ChartOfAccount.findOne({
        where: { tenant_id: tenantId, code: { [Op.like]: '2815%' }, accepts_entries: true, is_active: true },
        order: [[require('sequelize').literal("(\"code\" = '281505')"), 'DESC'], ['code', 'ASC']],
        transaction,
      });
      if (!acc) {
        await transaction.rollback();
        return res.status(400).json({ success: false, message: 'No hay una cuenta 2815 (ingresos recibidos para terceros) que reciba movimientos. Créala en Contabilidad → Plan de cuentas y vuelve a intentarlo.' });
      }
      revenueAccountId = acc.id;
    }

    const isService = itemType !== 'repuesto';
    const product = await Product.create({
      tenant_id: tenantId,
      sku: code,
      name: name.slice(0, 255),
      product_type: isService ? 'service' : 'simple',
      is_labor: itemType === 'mano_obra',
      unit_of_measure: 'unit',
      base_price: price,
      sale_price: price,
      has_tax: taxPct > 0,
      tax_percentage: taxPct,
      price_includes_tax: true,
      tax_config: {
        iva: { enabled: taxPct > 0, rate: taxPct || 19 }, inc: { enabled: false, rate: 0 }, ica: { enabled: false, rate: 0 },
        ...(thirdParty ? { iva_status: 'excluido' } : {}),
      },
      revenue_account_id: revenueAccountId,
      track_inventory: !isService,
      current_stock: 0,
      reserved_stock: 0,
      available_stock: 0,
      is_active: true,
    }, { transaction });
    const map = await ImpulsaReferenceMap.create({
      tenant_id: tenantId, impulsa_code: code, product_id: product.id, item_type: itemType, source: 'created', created_by: req.user.id,
    }, { transaction });
    await transaction.commit();
    res.status(201).json({ success: true, data: { product, map }, message: `Se creó ${isService ? 'el servicio' : 'el producto'} ${code}` });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    logger.error('[impulsa] Error creando producto desde código:', error);
    res.status(500).json({ success: false, message: 'Error al crear el producto' });
  }
};

const deleteReferenceMap = async (req, res) => {
  try {
    const { ImpulsaReferenceMap } = models();
    const n = await ImpulsaReferenceMap.destroy({ where: { id: req.params.id, tenant_id: req.user.tenant_id } });
    if (!n) return res.status(404).json({ success: false, message: 'Homologación no encontrada' });
    res.json({ success: true, message: 'Homologación eliminada' });
  } catch (error) {
    logger.error('[impulsa] Error eliminando homologación:', error);
    res.status(500).json({ success: false, message: 'Error al eliminar la homologación' });
  }
};

// ── Envíos a Impulsa (fase 2) ───────────────────────────────────────────

const listOutbox = async (req, res) => {
  try {
    const { listOutbox: query, outboxSummary } = require('../../services/impulsa/outboxQueries');
    const pg = parsePagination(req.query);
    const { rows, count } = await query(req.user.tenant_id, { status: req.query.status, offset: pg.offset, limit: pg.limit });
    const summaryData = await outboxSummary(req.user.tenant_id);
    res.json({ success: true, data: rows, pagination: buildPagination(pg, count), ...summaryData });
  } catch (error) {
    logger.error('[impulsa] Error listando envíos:', error);
    res.status(500).json({ success: false, message: 'Error al listar los envíos a Impulsa' });
  }
};

/**
 * Reintenta uno (o todos los fallidos si no viene id), ya. Un 'error' vuelve a
 * pendiente; un 'dead' se reencola (se une al pendiente que ya haya para ese
 * producto) y se borra, porque el nuevo envío lo reemplaza.
 */
const retryOutbox = async (req, res) => {
  try {
    const { ImpulsaOutbox } = models();
    const where = { tenant_id: req.user.tenant_id, status: { [Op.in]: ['error', 'dead'] } };
    if (req.params.id) where.id = req.params.id;
    const rows = await ImpulsaOutbox.findAll({ where });
    const { enqueue } = require('../../services/impulsa/outbox.service');
    for (const r of rows) {
      /* eslint-disable no-await-in-loop */
      if (r.status === 'error') {
        await r.update({ status: 'pending', attempts: 0, next_attempt_at: new Date(), last_error: null });
      } else {
        await enqueue(r.tenant_id, r.kind, r.entity_id);
        await r.destroy();
      }
      /* eslint-enable no-await-in-loop */
    }
    res.json({ success: true, retried: rows.length, message: rows.length ? `${rows.length} envío(s) vuelven a la cola` : 'No hay envíos fallidos' });
  } catch (error) {
    logger.error('[impulsa] Error reintentando envíos:', error);
    res.status(500).json({ success: false, message: 'Error al reintentar' });
  }
};

module.exports = {
  listOutbox, retryOutbox,
  listDocuments, summary, getDocument, reprocess, discard,
  listReferenceMap, upsertReferenceMap, createProductFromCode, deleteReferenceMap,
};
