// backend/src/controllers/finance/expenses.controller.js
const { Expense, Supplier, Branch, User, Project, SupportDocument, SupportDocumentAdjustment } = require('../../models');
const { resolveDocumentProject } = require('../../services/projects/projectRef.service');
const { sequelize } = require('../../config/database');
const { Op } = require('sequelize');
const { resolveBranchFilter } = require('../../utils/branchFilter');
const { resolveSelectedBankAccountId } = require('../../services/accounting/bankAccountSelection');
const { expenseNetPayable, expenseBalance, expensePaymentStatus, expenseEffectiveTotal, expenseCreditBalance } = require('../../utils/expenseAmounts');

const CATEGORIES = [
  'arriendo', 'servicios_publicos', 'nomina', 'mantenimiento',
  'transporte', 'impuestos', 'marketing', 'insumos_oficina',
  'seguros', 'honorarios', 'comisiones_tecnicos', 'otro'
];

// Tratamiento de IVA del gasto. Sin dato explícito se deduce de la tarifa
// (> 0 gravado, 0 exento); con tarifa no informada queda NULL (gasto viejo).
const normalizeIvaStatus = (ivaStatus, taxRate) => {
  if (['gravado', 'exento', 'excluido'].includes(ivaStatus)) return ivaStatus;
  if (taxRate === undefined || taxRate === null || taxRate === '') return null;
  return parseFloat(taxRate) > 0 ? 'gravado' : 'exento';
};

/**
 * Generar número de gasto único (GAS-2026-00001)
 */
const generateExpenseNumber = async (tenant_id, transaction = null) => {
  const year = new Date().getFullYear();
  const prefix = `GAS-${year}-`;

  const lastExpense = await Expense.findOne({
    where: { tenant_id, expense_number: { [Op.like]: `${prefix}%` } },
    order: [['expense_number', 'DESC']],
    lock: transaction ? transaction.LOCK.UPDATE : undefined,
    transaction: transaction || undefined
  });

  let nextNumber = 1;
  if (lastExpense) {
    const lastNumber = parseInt(lastExpense.expense_number.split('-').pop(), 10);
    if (!isNaN(lastNumber)) nextNumber = lastNumber + 1;
  }
  return `${prefix}${String(nextNumber).padStart(5, '0')}`;
};

const SORTABLE = ['expense_date', 'expense_number', 'total_amount', 'created_at', 'due_date'];

// Montos derivados que la tabla y el detalle muestran tal cual.
const withAmounts = (row) => {
  const e = row.get ? row.get({ plain: true }) : row;
  return {
    ...e,
    effective_total: expenseEffectiveTotal(e),
    net_payable: expenseNetPayable(e),
    balance: expenseBalance(e),
    credit_balance: expenseCreditBalance(e),
  };
};

// Listar gastos con filtros y paginación
const getExpenses = async (req, res) => {
  try {
    const {
      search = '', category, payment_status, project_id, status,
      start_date, end_date, sort_by = 'expense_date', sort_order = 'DESC',
      page = 1, limit = 20
    } = req.query;

    const tenant_id = req.user.tenant_id;
    const offset = (page - 1) * limit;
    const where = { tenant_id };

    if (category) where.category = category;
    // Estado: '' = todos (los anulados se ven marcados), 'active' o 'voided'.
    // Filtrar por estado de pago implica gastos vigentes.
    if (status === 'active' || status === 'voided') where.status = status;
    if (payment_status) { where.payment_status = payment_status; where.status = 'active'; }
    // Sede: quien no ve todas (gerente y demás roles, o admin con sedes
    // asignadas) solo ve la suya; el branch_id de la URL solo filtra para el admin.
    const branch_id = resolveBranchFilter(req);
    if (branch_id) where.branch_id = branch_id;
    if (project_id) where.project_id = project_id;

    if (search) {
      where[Op.or] = [
        { description: { [Op.iLike]: `%${search}%` } },
        { expense_number: { [Op.iLike]: `%${search}%` } },
        { '$supplier.name$': { [Op.iLike]: `%${search}%` } },
      ];
    }

    if (start_date) where.expense_date = { ...where.expense_date, [Op.gte]: start_date };
    if (end_date) where.expense_date = { ...where.expense_date, [Op.lte]: end_date };

    const { count, rows } = await Expense.findAndCountAll({
      where,
      include: [
        { model: Supplier, as: 'supplier', attributes: ['id', 'name'] },
        { model: Branch, as: 'branch', attributes: ['id', 'name'] },
        { model: User, as: 'creator', attributes: ['id', 'first_name', 'last_name'] },
        { model: Project, as: 'project', attributes: ['id', 'code', 'name'] },
        // Documento Soporte y sus notas: se ven en la tabla sin abrir el detalle.
        {
          model: SupportDocument, as: 'support_document', required: false,
          attributes: ['id', 'support_document_number', 'dian_status'],
          include: [{ model: SupportDocumentAdjustment, as: 'adjustments', attributes: ['id', 'adjustment_number', 'adjustment_type', 'total_amount', 'dian_status'] }],
        },
      ],
      order: [[SORTABLE.includes(sort_by) ? sort_by : 'expense_date', String(sort_order).toUpperCase() === 'ASC' ? 'ASC' : 'DESC'], ['created_at', 'DESC']],
      limit: parseInt(limit),
      offset: parseInt(offset),
      distinct: true,
      subQuery: false,
    });

    res.json({
      success: true,
      data: rows.map(withAmounts),
      pagination: { total: count, page: parseInt(page), limit: parseInt(limit), pages: Math.ceil(count / limit) }
    });
  } catch (error) {
    console.error('Error obteniendo gastos:', error);
    res.status(500).json({ success: false, message: 'Error obteniendo gastos' });
  }
};

// Obtener un gasto por id
const getExpenseById = async (req, res) => {
  try {
    const { id } = req.params;
    const tenant_id = req.user.tenant_id;
    const expense = await Expense.findOne({
      where: { id, tenant_id },
      include: [
        { model: Supplier, as: 'supplier', attributes: ['id', 'name', 'tax_id'] },
        { model: Branch, as: 'branch', attributes: ['id', 'name'] },
        { model: User, as: 'creator', attributes: ['id', 'first_name', 'last_name'] },
        { model: Project, as: 'project', attributes: ['id', 'code', 'name'] },
        {
          model: SupportDocument, as: 'support_document', required: false,
          attributes: ['id', 'support_document_number', 'dian_status', 'cuds', 'dian_accepted_at'],
          include: [{ model: SupportDocumentAdjustment, as: 'adjustments', attributes: ['id', 'adjustment_number', 'adjustment_type', 'reason', 'total_amount', 'dian_status', 'dian_accepted_at', 'created_at'] }],
        },
      ]
    });
    if (!expense) return res.status(404).json({ success: false, message: 'Gasto no encontrado' });

    const data = withAmounts(expense);
    // Nombres de quien pagó / anuló, cuentas bancarias y asientos del gasto.
    const { JournalEntry, BankAccount } = require('../../models');
    const history = Array.isArray(data.payment_history) ? data.payment_history : [];
    const userIds = [...new Set([data.voided_by, ...history.map(p => p.user_id)].filter(Boolean))];
    const bankIds = [...new Set(history.map(p => p.bank_account_id).filter(Boolean))];
    const adjustmentIds = (data.support_document?.adjustments || []).map(a => a.id);
    const [users, banks, entries] = await Promise.all([
      userIds.length ? User.findAll({ where: { id: userIds }, attributes: ['id', 'first_name', 'last_name'] }) : [],
      bankIds.length ? BankAccount.findAll({ where: { id: bankIds }, attributes: ['id', 'name', 'bank_name', 'account_number'] }).catch(() => []) : [],
      JournalEntry.findAll({
        where: {
          tenant_id,
          [Op.or]: [
            { source_type: ['expense', 'expense_payment'], source_id: id },
            ...(adjustmentIds.length ? [{ source_type: 'expense_adjustment', source_id: adjustmentIds }] : []),
          ],
        },
        attributes: ['id', 'entry_number', 'entry_date', 'status', 'source_type', 'description', 'total_debit', 'reversed_by_entry_id'],
        order: [['created_at', 'ASC']],
      }).catch(() => []),
    ]);
    const nameOf = (uid) => { const u = users.find(x => x.id === uid); return u ? `${u.first_name || ''} ${u.last_name || ''}`.trim() : null; };
    const bankOf = (bid) => { const b = banks.find(x => x.id === bid); return b ? [b.name || b.bank_name, b.account_number && `•••${String(b.account_number).slice(-4)}`].filter(Boolean).join(' ') : null; };
    data.payment_history = history.map(p => ({ ...p, user_name: nameOf(p.user_id), bank_account_name: bankOf(p.bank_account_id) }));
    data.voided_by_name = nameOf(data.voided_by);
    data.journal_entries = entries;
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error obteniendo gasto:', error);
    res.status(500).json({ success: false, message: 'Error obteniendo el gasto' });
  }
};

// Resumen (para tarjetas del dashboard de gastos)
const getExpensesSummary = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { from_date, to_date } = req.query;

    const where = { tenant_id, status: 'active' };
    const branch_id = resolveBranchFilter(req);
    if (branch_id) where.branch_id = branch_id;
    if (from_date && to_date) where.expense_date = { [Op.between]: [from_date, to_date] };
    else if (from_date) where.expense_date = { [Op.gte]: from_date };
    else if (to_date) where.expense_date = { [Op.lte]: to_date };

    const expenses = await Expense.findAll({ where, attributes: ['total_amount', 'total_retentions', 'paid_amount', 'payment_status', 'category', 'adjusted_amount', 'status'] });

    // Total después de las Notas de Ajuste: una nota crédito por el total deja
    // el gasto en cero (antes seguía sumando por el valor original).
    let totalAmount = 0, totalPending = 0, totalAdjusted = 0, totalCredit = 0;
    const byCategory = {};
    expenses.forEach(e => {
      const total = expenseEffectiveTotal(e);
      totalAmount += total;
      totalAdjusted += parseFloat(e.adjusted_amount || 0);
      totalPending += expenseBalance(e);
      totalCredit += expenseCreditBalance(e);
      byCategory[e.category] = (byCategory[e.category] || 0) + total;
    });
    const voided = await Expense.count({ where: { ...where, status: 'voided' } });

    res.json({
      success: true,
      data: {
        total_amount: totalAmount,
        total_pending: totalPending,
        total_adjusted: totalAdjusted,
        total_credit_balance: totalCredit,
        total_expenses: expenses.length,
        total_voided: voided,
        by_category: byCategory
      }
    });
  } catch (error) {
    console.error('Error obteniendo resumen de gastos:', error);
    res.status(500).json({ success: false, message: 'Error obteniendo resumen de gastos' });
  }
};

// Crear gasto
const createExpense = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenant_id = req.user.tenant_id;
    const {
      category, description, supplier_id, expense_date, due_date,
      total_amount, payment_method, is_recurring, receipt_url, notes,
      branch_id, paid_now, bank_account_id, cash_box_id,
      // Documento Soporte DIAN (Fase 2) — subtotal/tax_rate/tax_amount son
      // opcionales para no romper llamadas existentes (frontend viejo /
      // integraciones): si no llega `subtotal`, se mantiene el
      // comportamiento anterior (total_amount tal cual, sin IVA
      // discriminado), igual que hizo el backfill de la migración
      // 2026082815.
      requires_support_document, subtotal, tax_rate, tax_amount,
      inc_rate, inc_amount, iva_status,
      retefuente_rate, retefuente_amount, reteiva_rate, reteiva_amount,
      reteica_rate, reteica_amount, project_id,
    } = req.body;

    if (!category || !CATEGORIES.includes(category)) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Categoría inválida' });
    }
    if (!description || !total_amount || parseFloat(total_amount) <= 0) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Descripción y monto son obligatorios' });
    }

    // Solo aplica si se paga ya: un gasto pendiente acredita expense_payable
    // y la cuenta bancaria se elige en cada abono.
    const selectedBankAccountId = paid_now
      ? await resolveSelectedBankAccountId(tenant_id, bank_account_id, payment_method || 'Efectivo', transaction)
      : null;

    // Módulo Proyectos: gasto de una obra (subcontrato, transporte, alquiler...).
    const project = await resolveDocumentProject(tenant_id, project_id, { transaction })
      .catch((e) => { throw Object.assign(e, { status: 400 }); });

    // Doble clic / doble envío: el mismo gasto del mismo usuario en los
    // últimos segundos no se registra otra vez (pasó en ESC DATACORE).
    const duplicate = await Expense.findOne({
      where: {
        tenant_id,
        created_by: req.user.id,
        description,
        status: 'active',
        created_at: { [Op.gte]: new Date(Date.now() - 30 * 1000) },
      },
      attributes: ['id', 'expense_number', 'total_amount'],
      transaction,
    });
    if (duplicate && Math.abs(Number(duplicate.total_amount) - (subtotal !== undefined
      ? parseFloat(subtotal) + (parseFloat(tax_amount) || 0) + (parseFloat(inc_amount) || 0)
      : parseFloat(total_amount))) < 0.01) {
      await transaction.rollback();
      return res.status(409).json({ success: false, duplicate: true, message: `Este gasto ya se registró hace un momento (${duplicate.expense_number}). No se volvió a registrar.` });
    }

    const expense_number = await generateExpenseNumber(tenant_id, transaction);

    // subtotal/tax_amount son la fuente de verdad cuando vienen — total_amount
    // se recalcula acá, no se toma directo del body, para que nunca queden
    // desincronizados (ver LEEME de Fase 1).
    const resolvedSubtotal = subtotal !== undefined ? parseFloat(subtotal) : parseFloat(total_amount);
    const ivaStatus = normalizeIvaStatus(iva_status, tax_rate);
    // Excluido: no causa IVA aunque llegue un monto.
    const resolvedTaxAmount = ivaStatus === 'excluido' ? 0 : (tax_amount !== undefined ? parseFloat(tax_amount) : 0);
    const resolvedIncAmount = inc_amount !== undefined ? parseFloat(inc_amount) || 0 : 0;
    const resolvedTotal = subtotal !== undefined ? resolvedSubtotal + resolvedTaxAmount + resolvedIncAmount : parseFloat(total_amount);
    const resolvedRetefuenteAmount = retefuente_amount !== undefined ? parseFloat(retefuente_amount) : 0;
    const resolvedReteivaAmount = reteiva_amount !== undefined ? parseFloat(reteiva_amount) : 0;
    const resolvedReteicaAmount = reteica_amount !== undefined ? parseFloat(reteica_amount) : 0;

    // Si se marca "pagar ahora", el gasto nace pagado por el neto: las
    // retenciones no salen de caja, se le deben a la DIAN.
    const initialPaidAmount = paid_now
      ? expenseNetPayable({ total_amount: resolvedTotal, total_retentions: resolvedRetefuenteAmount + resolvedReteivaAmount + resolvedReteicaAmount })
      : 0;
    const initialStatus = paid_now ? 'paid' : 'pending';
    // Ligado a la caja abierta de la sede: el cierre de caja lo muestra como salida.
    const sessionLink = paid_now
      ? await require('../../services/finance/cashSession.service').outflowSessionLink(tenant_id, branch_id || req.branch_id || null, transaction, { method: payment_method || 'Efectivo', concept: 'gastos', cashBoxId: cash_box_id })
      : {};
    const initialHistory = paid_now
      // Lleva su propio asiento de pago (journal_entry_id), igual que un pago
      // registrado después con "Pagar": el gasto va contra cuentas por pagar y
      // el pago las cancela contra caja o bancos.
      ? [{ id: require('crypto').randomUUID(), date: expense_date || new Date(), amount: initialPaidAmount, method: payment_method || 'Efectivo', bank_account_id: selectedBankAccountId, user_id: req.user.id, notes: 'Pago al momento de registrar el gasto', journal_entry_id: null, ...sessionLink }]
      : [];

    const expense = await Expense.create({
      tenant_id,
      branch_id: branch_id || req.branch_id || null,
      expense_number,
      category,
      description,
      supplier_id: supplier_id || null,
      expense_date: expense_date || new Date(),
      due_date: due_date || null,
      total_amount: resolvedTotal,
      payment_method: payment_method || null,
      bank_account_id: selectedBankAccountId,
      payment_status: initialStatus,
      paid_amount: initialPaidAmount,
      payment_history: initialHistory,
      is_recurring: !!is_recurring,
      receipt_url: receipt_url || null,
      notes: notes || null,
      created_by: req.user.id,
      // Documento Soporte DIAN
      requires_support_document: !!requires_support_document,
      subtotal: resolvedSubtotal,
      tax_rate: ivaStatus === 'excluido' ? 0 : (tax_rate !== undefined ? parseFloat(tax_rate) : 0),
      tax_amount: resolvedTaxAmount,
      inc_rate: inc_rate !== undefined ? parseFloat(inc_rate) || 0 : 0,
      inc_amount: resolvedIncAmount,
      iva_status: ivaStatus,
      retefuente_rate: retefuente_rate !== undefined ? parseFloat(retefuente_rate) : 0,
      retefuente_amount: resolvedRetefuenteAmount,
      reteiva_rate: reteiva_rate !== undefined ? parseFloat(reteiva_rate) : 0,
      reteiva_amount: resolvedReteivaAmount,
      reteica_rate: reteica_rate !== undefined ? parseFloat(reteica_rate) : 0,
      reteica_amount: resolvedReteicaAmount,
      total_retentions: resolvedRetefuenteAmount + resolvedReteivaAmount + resolvedReteicaAmount,
      project_id: project?.id || null,
    }, { transaction });

    await transaction.commit();

    // Asientos en borrador (no bloqueante: si falla, solo se loguea): el del
    // gasto y, si se pagó al registrarlo, el del pago (como en "Pagar").
    setImmediate(async () => {
      try {
        const { generateExpenseEntry } = require('../../services/accounting/autoEntries.service');
        await generateExpenseEntry(expense, tenant_id, req.user.id);
        if (paid_now) {
          const { recordExpensePaymentEntries } = require('../../services/finance/expensePayments.service');
          await recordExpensePaymentEntries(expense.id, tenant_id, req.user.id);
        }
      } catch (err) {
        require('../../config/logger').warn(`[accounting] Error generando asiento de gasto ${expense.id}: ${err.message}`);
      }
    });

    const created = await Expense.findByPk(expense.id, {
      include: [{ model: Supplier, as: 'supplier' }, { model: Branch, as: 'branch' }]
    });

    res.status(201).json({ success: true, message: 'Gasto registrado exitosamente', data: created });
  } catch (error) {
    if (transaction && !transaction.finished) await transaction.rollback();
    if (error.status === 400) return res.status(400).json({ success: false, message: error.message });
    // Dos envíos a la vez chocan en el número GAS-: el primero quedó registrado.
    if (error.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({ success: false, duplicate: true, message: 'Se estaba registrando otro gasto al mismo tiempo. Revisa la lista antes de volver a guardar: este no se registró.' });
    }
    console.error('Error creando gasto:', error);
    res.status(500).json({ success: false, message: 'Error registrando el gasto' });
  }
};

// Actualizar gasto (solo datos descriptivos; los pagos van por registerPayment)
const updateExpense = async (req, res) => {
  try {
    const { id } = req.params;
    const tenant_id = req.user.tenant_id;
    const expense = await Expense.findOne({ where: { id, tenant_id } });
    if (!expense) return res.status(404).json({ success: false, message: 'Gasto no encontrado' });
    if (expense.status === 'voided') return res.status(400).json({ success: false, message: 'El gasto está anulado: no se puede editar.' });

    const {
      category, description, supplier_id, expense_date, due_date,
      total_amount, is_recurring, receipt_url, notes, branch_id,
      requires_support_document, subtotal, tax_rate, tax_amount,
      inc_rate, inc_amount, iva_status,
      retefuente_rate, retefuente_amount, reteiva_rate, reteiva_amount,
      reteica_rate, reteica_amount, project_id,
    } = req.body;

    if (category && !CATEGORIES.includes(category)) {
      return res.status(400).json({ success: false, message: 'Categoría inválida' });
    }
    let project;
    try {
      project = await resolveDocumentProject(tenant_id, project_id, { currentProjectId: expense.project_id });
    } catch (e) {
      return res.status(e.statusCode || 400).json({ success: false, message: e.message });
    }

    // Igual que en create: si viene subtotal, es la fuente de verdad y
    // total_amount se recalcula; si no, se respeta total_amount tal cual
    // (edición que no toca el desglose de IVA).
    const resolvedSubtotal = subtotal !== undefined ? parseFloat(subtotal) : expense.subtotal;
    const ivaStatus = iva_status !== undefined || tax_rate !== undefined
      ? normalizeIvaStatus(iva_status, tax_rate ?? expense.tax_rate)
      : expense.iva_status;
    const resolvedTaxAmount = ivaStatus === 'excluido' ? 0 : (tax_amount !== undefined ? parseFloat(tax_amount) : parseFloat(expense.tax_amount || 0));
    const resolvedIncAmount = inc_amount !== undefined ? parseFloat(inc_amount) || 0 : parseFloat(expense.inc_amount || 0);
    const resolvedTotal = subtotal !== undefined
      ? parseFloat(resolvedSubtotal) + resolvedTaxAmount + resolvedIncAmount
      : (total_amount !== undefined ? parseFloat(total_amount) : expense.total_amount);

    const resolvedRetefuenteAmount = retefuente_amount !== undefined ? parseFloat(retefuente_amount) : expense.retefuente_amount;
    const resolvedReteivaAmount = reteiva_amount !== undefined ? parseFloat(reteiva_amount) : expense.reteiva_amount;
    const resolvedReteicaAmount = reteica_amount !== undefined ? parseFloat(reteica_amount) : expense.reteica_amount;
    const resolvedRetentions = parseFloat(resolvedRetefuenteAmount || 0) + parseFloat(resolvedReteivaAmount || 0) + parseFloat(resolvedReteicaAmount || 0);
    const resolvedAmounts = { total_amount: resolvedTotal, total_retentions: resolvedRetentions, adjusted_amount: expense.adjusted_amount };

    // Con Documento Soporte enviado o aceptado, los valores y el proveedor son
    // los que tiene la DIAN: se corrigen con una Nota de Ajuste, no editando.
    const moneyChanged = Math.abs(Number(resolvedTotal) - Number(expense.total_amount)) > 0.005
      || Math.abs(resolvedRetentions - Number(expense.total_retentions || 0)) > 0.005
      || (supplier_id !== undefined && (supplier_id || null) !== (expense.supplier_id || null));
    if (moneyChanged) {
      const { SupportDocument } = require('../../models');
      const doc = await SupportDocument.findOne({
        where: { tenant_id, expense_id: id, dian_status: ['pending', 'sending', 'accepted'] },
        attributes: ['support_document_number', 'dian_status'],
      });
      if (doc) {
        return res.status(400).json({
          success: false,
          message: `El gasto tiene el Documento Soporte ${doc.support_document_number || ''} ${doc.dian_status === 'accepted' ? 'aceptado por' : 'en trámite ante'} la DIAN: los valores y el proveedor no se editan. Corrígelos con una Nota de Ajuste.`,
        });
      }
    }

    // No permitir bajar el neto a pagar por debajo de lo ya pagado
    if (expenseNetPayable(resolvedAmounts) < parseFloat(expense.paid_amount || 0) - 0.01) {
      return res.status(400).json({ success: false, message: 'El monto neto (total menos retenciones) no puede ser menor a lo ya pagado' });
    }

    // Copia: get({ plain: true }) devuelve el mismo objeto que update() modifica.
    const before = { ...expense.get({ plain: true }) };
    await expense.update({
      category: category ?? expense.category,
      description: description ?? expense.description,
      supplier_id: supplier_id !== undefined ? supplier_id : expense.supplier_id,
      expense_date: expense_date ?? expense.expense_date,
      due_date: due_date !== undefined ? due_date : expense.due_date,
      total_amount: resolvedTotal,
      is_recurring: is_recurring !== undefined ? !!is_recurring : expense.is_recurring,
      receipt_url: receipt_url !== undefined ? receipt_url : expense.receipt_url,
      notes: notes !== undefined ? notes : expense.notes,
      branch_id: branch_id !== undefined ? branch_id : expense.branch_id,
      // Documento Soporte DIAN
      requires_support_document: requires_support_document !== undefined ? !!requires_support_document : expense.requires_support_document,
      subtotal: resolvedSubtotal,
      tax_rate: ivaStatus === 'excluido' ? 0 : (tax_rate !== undefined ? parseFloat(tax_rate) : expense.tax_rate),
      tax_amount: resolvedTaxAmount,
      inc_rate: inc_rate !== undefined ? parseFloat(inc_rate) || 0 : expense.inc_rate,
      inc_amount: resolvedIncAmount,
      iva_status: ivaStatus,
      retefuente_rate: retefuente_rate !== undefined ? parseFloat(retefuente_rate) : expense.retefuente_rate,
      retefuente_amount: resolvedRetefuenteAmount,
      reteiva_rate: reteiva_rate !== undefined ? parseFloat(reteiva_rate) : expense.reteiva_rate,
      reteiva_amount: resolvedReteivaAmount,
      reteica_rate: reteica_rate !== undefined ? parseFloat(reteica_rate) : expense.reteica_rate,
      reteica_amount: resolvedReteicaAmount,
      total_retentions: resolvedRetentions,
      payment_status: expensePaymentStatus(resolvedAmounts, expense.paid_amount),
      ...(project === undefined ? {} : { project_id: project?.id || null }),
    });

    // El asiento del gasto se rehace si cambió algo que lo afecta (valores,
    // categoría → cuenta, fecha, proveedor, sede, proyecto). Antes quedaba con
    // los datos originales.
    const MONEY_FIELDS = ['total_amount', 'subtotal', 'tax_amount', 'inc_amount', 'retefuente_amount', 'reteiva_amount', 'reteica_amount'];
    const TEXT_FIELDS = ['iva_status', 'category', 'supplier_id', 'branch_id', 'project_id', 'description'];
    const dayOf = (d) => (d instanceof Date ? d.toISOString() : String(d ?? '')).slice(0, 10);
    const entryChanged = MONEY_FIELDS.some(f => Math.abs(Number(before[f] || 0) - Number(expense.get(f) || 0)) > 0.005)
      || TEXT_FIELDS.some(f => String(before[f] ?? '') !== String(expense.get(f) ?? ''))
      || dayOf(before.expense_date) !== dayOf(expense.get('expense_date'));
    let accountingWarning = null;
    if (entryChanged) {
      try {
        const { reverseSourceEntries, generateExpenseEntry } = require('../../services/accounting/autoEntries.service');
        await reverseSourceEntries('expense', expense.id, tenant_id, req.user.id, `Gasto ${expense.expense_number || ''} editado`.trim(), { rethrow: true });
        await generateExpenseEntry(expense, tenant_id, req.user.id, { rethrow: true });
      } catch (err) {
        if (await accountingActive(tenant_id)) accountingWarning = `El gasto se guardó, pero su asiento no se pudo rehacer: ${err.message}. Revísalo en Contabilidad → Salud Contable.`;
      }
    }

    res.json({ success: true, message: 'Gasto actualizado', data: withAmounts(expense), ...(accountingWarning && { accounting_warning: accountingWarning }) });
  } catch (error) {
    console.error('Error actualizando gasto:', error);
    res.status(500).json({ success: false, message: 'Error actualizando el gasto' });
  }
};

// Eliminar gasto (solo si no tiene pagos registrados)
const deleteExpense = async (req, res) => {
  try {
    const { id } = req.params;
    const tenant_id = req.user.tenant_id;
    const expense = await Expense.findOne({ where: { id, tenant_id } });
    if (!expense) return res.status(404).json({ success: false, message: 'Gasto no encontrado' });
    if (expense.status === 'voided') {
      return res.status(400).json({ success: false, message: 'El gasto está anulado: se conserva para la trazabilidad y no se elimina.' });
    }
    if (parseFloat(expense.paid_amount || 0) > 0) {
      return res.status(400).json({ success: false, message: 'No se puede eliminar un gasto con pagos registrados' });
    }
    // El flete ya está dentro del costo de los productos recibidos.
    if (expense.purchase_id) {
      return res.status(400).json({ success: false, message: 'Este gasto es el flete de una compra ya recibida y está incluido en el costo de sus productos: no se puede eliminar.' });
    }
    // Documento Soporte ya enviado o aceptado: la DIAN lo tiene, borrar el
    // gasto lo dejaría huérfano. Uno rechazado no tiene validez y no bloquea.
    const { SupportDocument } = require('../../models');
    const supportDoc = await SupportDocument.findOne({
      where: { tenant_id, expense_id: id, dian_status: ['pending', 'sending', 'accepted'] },
      attributes: ['support_document_number', 'dian_status'],
    });
    if (supportDoc) {
      return res.status(400).json({
        success: false,
        message: supportDoc.dian_status === 'accepted'
          ? `El gasto tiene el Documento Soporte ${supportDoc.support_document_number || ''} aceptado por la DIAN: no se puede eliminar. Emite una Nota de Ajuste crédito por el valor total y luego usa "Anular".`
          : 'El gasto tiene un Documento Soporte en trámite ante la DIAN: consulta su estado antes de eliminarlo.',
      });
    }
    await expense.destroy();
    // Su asiento (borrador → se anula; contabilizado → asiento de reversión),
    // igual que al cancelar una venta. No bloquea si no hay contabilidad.
    const { reverseSourceEntries } = require('../../services/accounting/autoEntries.service');
    await reverseSourceEntries('expense', id, tenant_id, req.user.id, `Gasto ${expense.expense_number || ''} eliminado`.trim());
    res.json({ success: true, message: 'Gasto eliminado' });
  } catch (error) {
    console.error('Error eliminando gasto:', error);
    res.status(500).json({ success: false, message: 'Error eliminando el gasto' });
  }
};

// Anular gasto (registrado dos veces o por error): se conserva marcado y se
// reversan sus asientos (gasto, pagos y notas de ajuste).
const voidExpense = async (req, res) => {
  try {
    const { voidExpense: voidIt } = require('../../services/finance/expenseLifecycle.service');
    const { expense, accountingErrors } = await voidIt({
      tenantId: req.user.tenant_id, expenseId: req.params.id, userId: req.user.id, reason: req.body?.reason, req,
    });
    const warn = accountingErrors.length && await accountingActive(req.user.tenant_id);
    res.json({
      success: true,
      message: `Gasto ${expense.expense_number || ''} anulado`.trim(),
      data: withAmounts(expense),
      ...(warn && { accounting_warning: `El gasto quedó anulado, pero no se pudieron reversar todos sus asientos: ${accountingErrors[0]}. Revísalo en Contabilidad.` }),
    });
  } catch (error) {
    if (error.status === 400 || error.status === 404) return res.status(error.status).json({ success: false, message: error.message });
    console.error('Error anulando gasto:', error);
    res.status(500).json({ success: false, message: 'Error anulando el gasto' });
  }
};

// ¿El negocio lleva contabilidad? Sin el módulo no hay asientos y no se avisa.
async function accountingActive(tenantId) {
  try {
    const { getEffectiveModulesForTenantId } = require('../../services/moduleAccess');
    const modules = await getEffectiveModulesForTenantId(tenantId);
    return Array.isArray(modules) ? modules.includes('accounting') : !!modules?.accounting;
  } catch {
    return true;
  }
}

// Registrar un abono sobre un gasto pendiente/parcial
const registerPayment = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const { id } = req.params;
    const tenant_id = req.user.tenant_id;
    const userId = req.user.id;
    const { amount, payment_method, payment_date, notes, bank_account_id, cash_box_id } = req.body;

    // Mismo registro que un lote de pagos (services/payments/documentPayments.service.js).
    let registered;
    try {
      const { registerExpensePayment } = require('../../services/payments/documentPayments.service');
      registered = await registerExpensePayment({
        tenantId: tenant_id, userId, expenseId: id, amount, method: payment_method, date: payment_date, notes, bankAccountId: bank_account_id,
        branchId: req.branch_id || null, linkCashSession: true, cashBoxId: cash_box_id || null,
      }, transaction);
    } catch (e) {
      if (!transaction.finished) await transaction.rollback();
      if (e.statusCode || e.status === 400) return res.status(e.statusCode || 400).json({ success: false, message: e.message });
      throw e;
    }
    const expense = registered.document;

    await transaction.commit();

    // Asiento del abono (cuentas por pagar vs caja/bancos). Si no se puede
    // generar, el pago queda registrado pero se avisa (antes solo quedaba en
    // el log y el gasto aparecía pagado sin asiento del pago).
    const accountingError = await registered.afterCommit();
    const warn = accountingError && await accountingActive(tenant_id);

    res.json({
      success: true,
      message: 'Pago registrado exitosamente',
      data: expense,
      ...(warn && { accounting_warning: `El pago quedó registrado, pero no se generó su asiento contable: ${accountingError}. Corrígelo y genéralo desde Contabilidad → Salud Contable.` }),
    });
  } catch (error) {
    if (transaction && !transaction.finished) await transaction.rollback();
    if (error.status === 400 || error.statusCode === 400) return res.status(400).json({ success: false, message: error.message });
    console.error('Error registrando pago de gasto:', error);
    res.status(500).json({ success: false, message: 'Error registrando el pago' });
  }
};

module.exports = {
  CATEGORIES,
  generateExpenseNumber,
  getExpenses,
  getExpenseById,
  getExpensesSummary,
  createExpense,
  updateExpense,
  deleteExpense,
  voidExpense,
  registerPayment
};