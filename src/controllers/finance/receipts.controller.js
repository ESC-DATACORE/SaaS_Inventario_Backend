// backend/src/controllers/finance/receipts.controller.js
// Consulta y reimpresión de Recibos de Caja — el documento formal que
// respalda cada pago/abono de Ventas y Taller (ver services/finance/receiptNumber.service
// y los hooks en sales.controller.js / workOrders.controller.js#registerPayment).
const { Op } = require('sequelize');
const { tenantForBranch } = require('../../utils/branchContact');
const { Receipt, Sale, Customer, SaleItem, WorkOrder, Tenant, JournalEntry, CashSession } = require('../../models');

// GET /api/receipts?from_date=&to_date=&branch_id=&source_type=&cash_session_id=&search=
const listReceipts = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { from_date, to_date, branch_id, source_type, cash_session_id, search, limit = 50, offset = 0 } = req.query;

    const where = { tenant_id };
    // Sede: admin sin sedes asignadas filtra opcional; el resto, su sede activa.
    const scopedBranch = require('../../utils/branchFilter').resolveBranchFilter(req);
    if (scopedBranch) where.branch_id = scopedBranch;
    else if (branch_id) where.branch_id = branch_id;
    if (source_type) where.source_type = source_type;
    if (cash_session_id) where.cash_session_id = cash_session_id;
    if (from_date || to_date) {
      where.payment_date = {};
      if (from_date) where.payment_date[Op.gte] = new Date(`${from_date}T00:00:00`);
      if (to_date) where.payment_date[Op.lte] = new Date(`${to_date}T23:59:59`);
    }
    if (search) {
      where[Op.or] = [
        { receipt_number: { [Op.iLike]: `%${search}%` } },
        { reference: { [Op.iLike]: `%${search}%` } },
        { customer_name: { [Op.iLike]: `%${search}%` } },
      ];
    }

    const { rows, count } = await Receipt.findAndCountAll({
      where,
      order: [['payment_date', 'DESC']],
      limit: Math.min(parseInt(limit) || 50, 200),
      offset: parseInt(offset) || 0,
    });

    res.json({ success: true, data: rows, total: count });
  } catch (error) {
    console.error('Error listando recibos:', error);
    res.status(500).json({ success: false, message: 'Error listando recibos' });
  }
};

// GET /api/receipts/:id — detalle con trazabilidad hacia el asiento contable
// y la sesión de caja (ambos ya vinculados por payment_id/cash_session_id).
const getReceiptById = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { id } = req.params;

    const receipt = await Receipt.findOne({ where: { id, tenant_id } });
    if (!receipt) return res.status(404).json({ success: false, message: 'Recibo no encontrado' });

    const [journalEntry, cashSession] = await Promise.all([
      JournalEntry.findOne({
        where: { tenant_id, source_type: ['payment', 'work_order_payment'], source_id: receipt.payment_id, status: { [Op.ne]: 'voided' } },
        attributes: ['id', 'entry_number', 'status'],
        order: [['created_at', 'DESC']],
      }),
      receipt.cash_session_id
        ? CashSession.findByPk(receipt.cash_session_id, { attributes: ['id', 'session_date', 'status'] })
        : null,
    ]);

    // Cuenta bancaria del pago (vive en payment_history), para editar el recibo.
    const Model = receipt.source_type === 'work_order' ? WorkOrder : Sale;
    const doc = await Model.findOne({ where: { id: receipt.source_id, tenant_id }, attributes: ['payment_history'] });
    const payment = (doc?.payment_history || []).find((p) => p.payment_id === receipt.payment_id) || null;

    res.json({
      success: true,
      data: {
        ...receipt.toJSON(),
        bank_account_id: payment?.bank_account_id || null,
        journal_entry: journalEntry,
        cash_session: cashSession,
      },
    });
  } catch (error) {
    console.error('Error obteniendo recibo:', error);
    res.status(500).json({ success: false, message: 'Error obteniendo recibo' });
  }
};

// GET /api/receipts/:id/pdf — reutiliza los generadores de PDF ya existentes
// (Ventas/Taller), alimentados con los datos guardados en Receipt en vez de
// query-params o índices calculados como antes.
const getReceiptPdf = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { id } = req.params;

    const receipt = await Receipt.findOne({ where: { id, tenant_id } });
    if (!receipt) return res.status(404).json({ success: false, message: 'Recibo no encontrado' });

    const payment = {
      payment_id: receipt.payment_id,
      receipt_number: receipt.receipt_number,
      amount: parseFloat(receipt.amount),
      method: receipt.method,
      date: receipt.payment_date,
      notes: null,
    };

    let pdfBuffer;
    if (receipt.source_type === 'sale') {
      const { generatePaymentReceiptPDFBuffer } = require('../../services/pdfService');
      const sale = await Sale.findOne({
        where: { id: receipt.source_id, tenant_id },
        include: [{ model: Customer, as: 'customer' }, { model: SaleItem, as: 'items' }],
      });
      if (!sale) return res.status(404).json({ success: false, message: 'Venta asociada no encontrada' });
      // Empresa con varias sedes: dirección y teléfono de la sede del recibo.
      const tenant = await tenantForBranch(await Tenant.findByPk(tenant_id), receipt.branch_id || sale.branch_id);
      pdfBuffer = await generatePaymentReceiptPDFBuffer(sale, tenant, payment);
    } else {
      const { generatePaymentReceiptBuffer } = require('../../services/workshopPdfService');
      const order = await WorkOrder.findOne({ where: { id: receipt.source_id, tenant_id } });
      if (!order) return res.status(404).json({ success: false, message: 'Orden asociada no encontrada' });
      let branchId = receipt.branch_id;
      if (!branchId && order.warehouse_id) {
        const { Warehouse } = require('../../models');
        branchId = (await Warehouse.findByPk(order.warehouse_id, { attributes: ['branch_id'] }))?.branch_id || null;
      }
      const tenant = await tenantForBranch(await Tenant.findByPk(tenant_id), branchId);
      pdfBuffer = await generatePaymentReceiptBuffer(order, tenant, payment);
    }

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${receipt.receipt_number}.pdf"`,
      'Content-Length': pdfBuffer.length,
      'Cache-Control': 'no-store',
    });
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Error generando PDF del recibo:', error);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Error generando PDF del recibo' });
  }
};

// PUT /api/receipts/:id — corregir valor, medio de pago, banco o caja (solo admin).
// POST /api/receipts/:id/void — anular el recibo y su pago (solo admin).
const correct = (action) => async (req, res) => {
  try {
    const { correctReceipt } = require('../../services/finance/receiptCorrection.service');
    const { amount, method, bank_account_id, cash_box_id, reason } = req.body || {};
    const result = await correctReceipt({
      tenantId: req.user.tenant_id,
      receiptId: req.params.id,
      userId: req.user.id,
      action,
      changes: { amount: amount != null && amount !== '' ? Number(amount) : undefined, method, bank_account_id, cash_box_id },
      reason,
    });
    await require('../../utils/audit')({
      tenant_id: req.user.tenant_id,
      user_id: req.user.id,
      action: action === 'void' ? 'receipt.void' : 'receipt.edit',
      entity: 'receipt',
      entity_id: req.params.id,
      changes: result.correction,
      req,
    });
    res.json({
      success: true,
      message: action === 'void' ? `Recibo ${result.receipt.receipt_number} anulado` : `Recibo ${result.receipt.receipt_number} corregido`,
      data: result.receipt,
      accounting: result.accounting,
      warning: result.accounting.ok ? null : result.accounting.message,
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    console.error('Error corrigiendo recibo:', error);
    res.status(500).json({ success: false, message: 'Error corrigiendo el recibo' });
  }
};
const updateReceipt = correct('edit');
const voidReceipt = correct('void');

module.exports = { listReceipts, getReceiptById, getReceiptPdf, updateReceipt, voidReceipt };
