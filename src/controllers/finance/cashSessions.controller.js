// backend/src/controllers/finance/cashSessions.controller.js
// Apertura y cierre de caja, por sede. El cuadre esperado se calcula
// reutilizando buildCashFlow() (misma fuente que Tesorería): filtra los
// movimientos de payment_history de Ventas/Compras/Gastos de esa sede en la
// fecha de la caja, y los agrupa por método de pago normalizado.
const { CashSession, Branch, User } = require('../../models');
const { buildCashFlow, shiftDate } = require('./cashflow.controller');
const { getOpenSession, isStaleSession, staleSessionMessage, todayCo } = require('../../services/finance/cashSession.service');
const { parsePagination, buildPagination } = require('../../utils/pagination');
const { coDay } = require('../../utils/colombiaTime');
const { resolveBranchFilter, seesAllBranches } = require('../../utils/branchFilter');

// Sede de la caja: quien no ve todas las sedes opera solo la activa.
const branchFor = (req, requested) => (seesAllBranches(req) ? requested : req.branch_id || requested);
// Una caja de otra sede no existe para quien no ve todas.
const outOfScope = (req, session) => !seesAllBranches(req) && session && req.branch_id && session.branch_id !== req.branch_id;

const ZERO_BUCKET = { efectivo: 0, tarjeta: 0, transferencia: 0, otro: 0 };

// Los distintos módulos (ventas, compras, gastos, órdenes de trabajo) han
// guardado el método de pago con distinta capitalización/nombre a lo largo
// del tiempo ('Efectivo', 'cash', 'efectivo', 'tarjeta_credito', etc.).
// Se normaliza a 4 baldes fijos para que el cuadre sea consistente.
function normalizeMethod(method) {
  const m = String(method || '').toLowerCase().trim();
  if (['efectivo', 'cash', 'contado'].includes(m)) return 'efectivo';
  if (['tarjeta', 'card', 'credit_card', 'debit_card', 'credito', 'debito', 'tarjeta_credito', 'tarjeta_debito', 'tarjeta credito', 'tarjeta debito', 'tarjeta de crédito', 'tarjeta de débito'].includes(m)) return 'tarjeta';
  if (['transferencia', 'transfer', 'transferencia bancaria', 'nequi', 'daviplata', 'pse', 'bancolombia'].includes(m)) return 'transferencia';
  return 'otro';
}

// Calcula lo que DEBERÍA haber en caja por método de pago: la base de
// apertura (siempre en efectivo) + entradas - salidas de ese día para esa
// sede, agrupadas por método normalizado.
// Movimientos que efectivamente pertenecen a ESTA sesión: los que ya llevan
// `cash_session_id` explícito deben coincidir exactamente (evita que un pago
// de otra sesión abierta el mismo día en la misma sede se cuele), sin
// importar la fecha -- una caja que se deja abierta de un día para otro
// recibe pagos con fecha posterior a session_date y antes no los contaba.
// Los pagos legados (de antes de que existiera este vínculo) siguen entrando
// por el criterio anterior de fecha+sede, para no romper el histórico.
const filterBySession = (transactions, session) =>
  transactions.filter(t => (t.cash_session_id
    ? t.cash_session_id === session.id
    : t.date === session.session_date));

// Movimientos candidatos de la sesión: desde su fecha hasta que se cerró
// (abierta: hasta hoy, sin tope). filterBySession decide cuáles son suyos.
const sessionCashFlow = (session) => buildCashFlow(session.tenant_id, {
  from_date: session.session_date, // 'YYYY-MM-DD' (DATEONLY)
  to_date: session.closed_at ? shiftDate(coDay(session.closed_at), 1) : undefined,
  branch_id: session.branch_id,
  cash_session_id: session.id,
});

const calculateExpected = async (session) => {
  const cashFlow = await sessionCashFlow(session);

  const relevant = filterBySession(cashFlow.allTransactions, session);

  // La base de apertura es informativa y no entra al cuadre (salvo cajas
  // cerradas antes del cambio: opening_in_count).
  const expected = { ...ZERO_BUCKET, efectivo: require('../../services/finance/cashBox.service').countedOpening(session) };
  relevant.forEach(t => {
    const bucket = normalizeMethod(t.method);
    if (t.direction === 'in') {
      expected[bucket] += t.amount;
    } else if (bucket === 'efectivo') {
      // Solo las salidas en efectivo salen del cajón. Los pagos por tarjeta o
      // transferencia (a proveedores, devoluciones…) quedan registrados e
      // informados en el cierre, pero no restan del esperado: el cajero
      // cuenta lo que recibió por esos medios, no un neto.
      expected[bucket] -= t.amount;
    }
  });

  Object.keys(expected).forEach(k => { expected[k] = Math.round(expected[k] * 100) / 100; });
  // Efectivo desglosado por caja (caja general, menor, motos…), si la sede
  // tiene cajas configuradas: { amounts: { [cash_box_id]: monto }, boxes }.
  let byBox = null;
  try {
    byBox = await require('../../services/finance/cashBox.service').expectedByBox(session, relevant, normalizeMethod);
  } catch (err) {
    console.warn('No se pudo desglosar el efectivo por caja:', err.message);
  }
  return { expected, transactionCount: relevant.length, transactions: relevant, byBox };
};

// GET /api/cash-sessions/current?branch_id=
const getCurrentSession = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const branch_id = branchFor(req, req.query.branch_id);
    if (!branch_id) return res.status(400).json({ success: false, message: 'branch_id es requerido' });

    const session = await CashSession.findOne({
      where: { tenant_id, branch_id, status: 'open' },
      include: [{ model: User, as: 'opener', attributes: ['id', 'first_name', 'last_name'] }],
      order: [['opened_at', 'DESC']],
    });

    if (!session) return res.json({ success: true, data: null });

    const { expected, transactionCount, byBox } = await calculateExpected(session);
    // is_stale: caja de un día anterior sin cerrar (no recibe pagos de hoy).
    const stale = isStaleSession(session);
    res.json({ success: true, data: { ...session.toJSON(), live_expected_amounts: expected, live_expected_by_box: byBox?.amounts || null, cash_boxes: byBox?.boxes || [], transaction_count: transactionCount, is_stale: stale, stale_message: stale ? staleSessionMessage(session) : null, today: todayCo() } });
  } catch (error) {
    console.error('Error obteniendo caja actual:', error);
    res.status(500).json({ success: false, message: 'Error obteniendo caja actual' });
  }
};

// POST /api/cash-sessions/open  { branch_id, session_date, opening_amount, notes }
const openSession = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const user_id = req.user.id;
    const { session_date, notes } = req.body;
    let { opening_amount } = req.body;
    const branch_id = branchFor(req, req.body.branch_id);
    // Base por caja (caja general, menor…): la base total es la suma.
    let openingByBox = null;
    if (req.body.opening_by_box && typeof req.body.opening_by_box === 'object') {
      openingByBox = {};
      for (const [boxId, v] of Object.entries(req.body.opening_by_box)) {
        const n = parseFloat(v);
        if (isNaN(n) || n < 0) return res.status(400).json({ success: false, message: 'La base de cada caja debe ser un monto válido' });
        openingByBox[boxId] = Math.round(n * 100) / 100;
      }
      opening_amount = Math.round(Object.values(openingByBox).reduce((s, v) => s + v, 0) * 100) / 100;
    }

    if (!branch_id) return res.status(400).json({ success: false, message: 'Selecciona una sede' });
    if (!session_date) return res.status(400).json({ success: false, message: 'Falta la fecha de apertura' });
    if (opening_amount === undefined || opening_amount === null || isNaN(parseFloat(opening_amount)) || parseFloat(opening_amount) < 0) {
      return res.status(400).json({ success: false, message: 'La base de apertura debe ser un monto válido' });
    }

    // Control por fecha: la caja es la del día (hora Colombia). Abrirla con
    // otra fecha mezclaría los movimientos de días distintos.
    if (String(session_date).slice(0, 10) !== todayCo()) {
      return res.status(400).json({ success: false, message: 'La caja solo se puede abrir con la fecha de hoy.' });
    }

    const branch = await Branch.findOne({ where: { id: branch_id, tenant_id } });
    if (!branch) return res.status(404).json({ success: false, message: 'Sede no encontrada' });

    const existing = await getOpenSession(tenant_id, branch_id);
    if (existing) {
      return res.status(409).json({
        success: false,
        message: `Ya hay una caja abierta en ${branch.name} desde el ${existing.session_date}. Ciérrala antes de abrir una nueva.`,
      });
    }

    const session = await CashSession.create({
      tenant_id,
      branch_id,
      session_date,
      status: 'open',
      opening_amount: parseFloat(opening_amount),
      opening_by_box: openingByBox,
      opening_notes: notes || null,
      opened_by: user_id,
      opened_at: new Date(),
    });

    res.status(201).json({ success: true, data: session });
  } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({ success: false, message: 'Ya hay una caja abierta en esa sede.' });
    }
    console.error('Error abriendo caja:', error);
    res.status(500).json({ success: false, message: 'Error abriendo caja' });
  }
};

// GET /api/cash-sessions/:id/summary  — vista previa del cuadre ANTES de cerrar
const getSessionSummary = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { id } = req.params;

    const session = await CashSession.findOne({ where: { id, tenant_id } });
    if (!session || outOfScope(req, session)) return res.status(404).json({ success: false, message: 'Caja no encontrada' });

    const { expected, transactionCount, byBox } = await calculateExpected(session);
    res.json({
      success: true,
      data: {
        session,
        expected_amounts: expected,
        expected_by_box: byBox?.amounts || null,
        cash_boxes: byBox?.boxes || [],
        transaction_count: transactionCount,
      },
    });
  } catch (error) {
    console.error('Error calculando cuadre de caja:', error);
    res.status(500).json({ success: false, message: 'Error calculando cuadre de caja' });
  }
};

// POST /api/cash-sessions/:id/close  { counted_amounts: {efectivo, tarjeta, transferencia, otro}, notes }
const closeSession = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const user_id = req.user.id;
    const { id } = req.params;
    const { counted_amounts, counted_by_box, notes, shortage_treatment, shortage_user_id } = req.body;

    const session = await CashSession.findOne({ where: { id, tenant_id } });
    if (!session || outOfScope(req, session)) return res.status(404).json({ success: false, message: 'Caja no encontrada' });
    if (session.status === 'closed') {
      return res.status(400).json({ success: false, message: 'Esta caja ya está cerrada' });
    }

    const counted = { ...ZERO_BUCKET };
    Object.keys(ZERO_BUCKET).forEach(k => {
      const v = counted_amounts ? parseFloat(counted_amounts[k]) : NaN;
      counted[k] = isNaN(v) ? 0 : v;
    });

    // Se recalcula el esperado en el momento del cierre (no se confía en lo
    // que mandó el frontend), para reflejar cualquier movimiento de último
    // minuto y evitar manipulación del cuadre.
    const { expected, byBox } = await calculateExpected(session);

    // Con cajas: el efectivo se cuenta caja por caja y el total es la suma.
    let byBoxFields = {};
    if (byBox) {
      const countedBox = {};
      const diffBox = {};
      Object.keys(byBox.amounts).forEach((boxId) => {
        const raw = counted_by_box ? parseFloat(counted_by_box[boxId]) : NaN;
        countedBox[boxId] = isNaN(raw) ? 0 : Math.round(raw * 100) / 100;
        diffBox[boxId] = Math.round((countedBox[boxId] - byBox.amounts[boxId]) * 100) / 100;
      });
      if (counted_by_box) counted.efectivo = Math.round(Object.values(countedBox).reduce((s, v) => s + v, 0) * 100) / 100;
      byBoxFields = { expected_by_box: byBox.amounts, counted_by_box: counted_by_box ? countedBox : null, differences_by_box: counted_by_box ? diffBox : null };
    }

    const differences = {};
    Object.keys(ZERO_BUCKET).forEach(k => {
      differences[k] = Math.round((counted[k] - expected[k]) * 100) / 100;
    });

    // Faltante: pérdida del negocio (gasto) o cuenta por cobrar al cajero
    // responsable (por defecto quien abrió la caja).
    const shortage = totalShortage(differences);
    let shortageFields = {};
    if (shortage > 0) {
      const treatment = shortage_treatment === 'employee' ? 'employee' : 'loss';
      let responsible = null;
      if (treatment === 'employee') {
        responsible = await User.findOne({ where: { id: shortage_user_id || session.opened_by, tenant_id }, attributes: ['id'] });
        if (!responsible) return res.status(400).json({ success: false, message: 'Selecciona el empleado responsable del faltante' });
      }
      shortageFields = { shortage_treatment: treatment, shortage_user_id: responsible?.id || null };
    }

    await session.update({
      status: 'closed',
      expected_amounts: expected,
      counted_amounts: counted,
      differences,
      closing_notes: notes || null,
      closed_by: user_id,
      closed_at: new Date(),
      ...shortageFields,
      ...byBoxFields,
    });

    // Asiento contable en borrador si hubo sobrante/faltante (no bloqueante:
    // si falla, solo se loguea — el cierre de caja ya quedó guardado igual)
    setImmediate(async () => {
      try {
        const { generateCashSessionEntry } = require('../../services/accounting/autoEntries.service');
        await generateCashSessionEntry(session, tenant_id, user_id);
      } catch (err) {
        require('../../config/logger').warn(`[accounting] Error generando asiento de cierre de caja ${session.id}: ${err.message}`);
      }
    });

    res.json({ success: true, data: session });
  } catch (error) {
    console.error('Error cerrando caja:', error);
    res.status(500).json({ success: false, message: 'Error cerrando caja' });
  }
};

// GET /api/cash-sessions?branch_id=&from_date=&to_date=&status=
const listSessions = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { from_date, to_date, status } = req.query;
    const branch_id = resolveBranchFilter(req);

    const where = { tenant_id };
    if (branch_id) where.branch_id = branch_id;
    if (status) where.status = status;
    if (from_date || to_date) {
      const { Op } = require('sequelize');
      where.session_date = {};
      if (from_date) where.session_date[Op.gte] = from_date;
      if (to_date) where.session_date[Op.lte] = to_date;
    }

    const pg = parsePagination(req.query);
    const { rows: sessions, count } = await CashSession.findAndCountAll({
      where,
      include: [
        { model: Branch, as: 'branch', attributes: ['id', 'name', 'code'] },
        { model: User, as: 'opener', attributes: ['id', 'first_name', 'last_name'] },
        { model: User, as: 'closer', attributes: ['id', 'first_name', 'last_name'] },
      ],
      order: [['session_date', 'DESC'], ['opened_at', 'DESC'], ['id', 'DESC']],
      limit: pg.limit,
      offset: pg.offset,
      distinct: true,
    });

    res.json({ success: true, data: sessions, pagination: buildPagination(pg, count) });
  } catch (error) {
    console.error('Error listando cajas:', error);
    res.status(500).json({ success: false, message: 'Error listando cajas' });
  }
};

// GET /api/cash-sessions/:id
const getSessionById = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { id } = req.params;

    const session = await CashSession.findOne({
      where: { id, tenant_id },
      include: [
        { model: Branch, as: 'branch', attributes: ['id', 'name', 'code'] },
        { model: User, as: 'opener', attributes: ['id', 'first_name', 'last_name'] },
        { model: User, as: 'closer', attributes: ['id', 'first_name', 'last_name'] },
      ],
    });
    if (!session || outOfScope(req, session)) return res.status(404).json({ success: false, message: 'Caja no encontrada' });

    res.json({ success: true, data: session });
  } catch (error) {
    console.error('Error obteniendo caja:', error);
    res.status(500).json({ success: false, message: 'Error obteniendo caja' });
  }
};

// GET /api/cash-sessions/:id/payments — detalle de movimientos de la sesión
// (drill-down del cuadre: qué venta/OT/compra/gasto compone cada total).
const getSessionPayments = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { id } = req.params;

    const session = await CashSession.findOne({ where: { id, tenant_id } });
    if (!session || outOfScope(req, session)) return res.status(404).json({ success: false, message: 'Caja no encontrada' });

    const cashFlow = await sessionCashFlow(session);

    const transactions = filterBySession(cashFlow.allTransactions, session)
      .map(t => ({ ...t, bucket: normalizeMethod(t.method) }));

    // Cuadre por medio (entradas/salidas/esperado) y resumen de documentos:
    // ventas y compras del turno por medio de pago y a crédito.
    const { buildSessionReport, methodMatrix } = require('../../services/finance/cashSessionReport.service');
    const report = await buildSessionReport(session);

    res.json({
      success: true,
      data: { session_id: session.id, transactions, by_method: methodMatrix(transactions, require('../../services/finance/cashBox.service').countedOpening(session)), report },
    });
  } catch (error) {
    console.error('Error obteniendo pagos de la caja:', error);
    res.status(500).json({ success: false, message: 'Error obteniendo pagos de la caja' });
  }
};

// GET /api/cash-sessions/:id/method-report?format=json|pdf|xlsx
// Informe de la caja discriminado y agrupado por medio de pago, con subtotal
// por medio y gran total (ver services/finance/cashMethodReport.service.js).
const getMethodReport = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const session = await CashSession.findOne({
      where: { id: req.params.id, tenant_id },
      include: [
        { model: Branch, as: 'branch', attributes: ['id', 'name', 'code'] },
        { model: User, as: 'opener', attributes: ['id', 'first_name', 'last_name'] },
        { model: User, as: 'closer', attributes: ['id', 'first_name', 'last_name'] },
      ],
    });
    if (!session || outOfScope(req, session)) return res.status(404).json({ success: false, message: 'Caja no encontrada' });

    const cashFlow = await sessionCashFlow(session);
    const transactions = filterBySession(cashFlow.allTransactions, session);

    const bankIds = [...new Set(transactions.map((t) => t.bank_account_id).filter(Boolean))];
    const bankNames = {};
    if (bankIds.length) {
      const { BankAccount } = require('../../models');
      const banks = await BankAccount.findAll({ where: { id: bankIds, tenant_id }, attributes: ['id', 'bank_name', 'account_number', 'account_alias'] });
      banks.forEach((b) => {
        bankNames[b.id] = b.account_alias || `${b.bank_name} ···${String(b.account_number || '').slice(-4)}`;
      });
    }

    const timeZone = req.tenant?.business_config?.timezone || 'America/Bogota';
    const svc = require('../../services/finance/cashMethodReport.service');
    const { boxesForBranch, defaultBox } = require('../../services/finance/cashBox.service');
    const branchBoxes = await boxesForBranch(tenant_id, session.branch_id);
    const def = branchBoxes.length ? defaultBox(branchBoxes, session.branch_id) : null;
    const report = svc.groupTransactionsByMethod({
      transactions, openingAmount: session.opening_amount, bankNames, timeZone, openedAt: session.opened_at,
      boxes: branchBoxes.map((b) => ({ id: b.id, name: b.name, is_default: def && b.id === def.id })),
      openingInCount: !!session.opening_in_count, openingByBox: session.opening_by_box,
    });

    const format = String(req.query.format || 'json').toLowerCase();
    const generatedByName = `${req.user.first_name || ''} ${req.user.last_name || ''}`.trim();
    if (format === 'pdf') {
      return svc.generateMethodReportPdf(res, report, { tenant: req.tenant, session, generatedByName, timeZone });
    }
    if (format === 'xlsx') {
      const buffer = await svc.generateMethodReportExcel(report, { tenant: req.tenant, session, timeZone });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="caja-medios-${session.session_date}.xlsx"`);
      return res.send(Buffer.from(buffer));
    }
    res.json({ success: true, data: { session, report } });
  } catch (error) {
    console.error('Error generando informe de caja por medio de pago:', error);
    if (res.headersSent) return res.end();
    res.status(500).json({ success: false, message: 'Error generando el informe de caja por medio de pago' });
  }
};

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
// Faltante total del cierre (suma de las diferencias negativas, en positivo).
function totalShortage(differences = {}) {
  return round2(Object.values(differences || {}).reduce((acc, v) => acc + (Number(v) < 0 ? -Number(v) : 0), 0));
}
// Lo que queda del faltante después de las correcciones registradas.
function outstandingShortage(session) {
  const adjusted = (session.adjustments || []).reduce((acc, a) => acc + Number(a.amount || 0), 0);
  return round2(Math.max(totalShortage(session.differences) - adjusted, 0));
}

// POST /api/cash-sessions/:id/adjustments  { type: 'found' | 'repaid', amount, notes, method }
//
// Corrige el faltante de una caja YA cerrada, sin reabrirla: "found" = el
// dinero apareció (conteo errado); "repaid" = el empleado lo repuso. Queda
// el rastro (quién, cuándo, cuánto) y un asiento que devuelve el valor a
// caja contra la misma cuenta donde se cargó el faltante.
const addAdjustment = async (req, res) => {
  try {
    const tenant_id = req.user.tenant_id;
    const { type, notes } = req.body || {};
    const amount = round2(req.body?.amount);
    const method = req.body?.method === 'transferencia' ? 'transferencia' : 'efectivo';
    if (!['found', 'repaid'].includes(type)) return res.status(400).json({ success: false, message: 'Tipo de corrección inválido' });
    if (!(amount > 0)) return res.status(400).json({ success: false, message: 'Indica el valor de la corrección' });

    const session = await CashSession.findOne({ where: { id: req.params.id, tenant_id } });
    if (!session || outOfScope(req, session)) return res.status(404).json({ success: false, message: 'Caja no encontrada' });
    if (session.status !== 'closed') return res.status(400).json({ success: false, message: 'La caja sigue abierta: corrige el conteo al cerrarla' });
    const outstanding = outstandingShortage(session);
    if (outstanding <= 0) return res.status(400).json({ success: false, message: 'Esta caja no tiene faltante pendiente' });
    if (amount > outstanding + 0.009) {
      return res.status(400).json({ success: false, message: `El valor supera el faltante pendiente ($${outstanding.toLocaleString('es-CO')})` });
    }
    if (type === 'repaid' && session.shortage_treatment !== 'employee') {
      return res.status(400).json({ success: false, message: 'El faltante se registró como pérdida, no a cargo de un empleado: usa "Dinero encontrado"' });
    }

    const adjustment = {
      id: require('crypto').randomUUID(),
      date: new Date().toISOString(),
      type,
      amount,
      method,
      notes: notes ? String(notes).slice(0, 500) : null,
      user_id: req.user.id,
      journal_entry_id: null,
    };
    await session.update({ adjustments: [...(session.adjustments || []), adjustment] });

    try {
      const { generateCashShortageAdjustmentEntry } = require('../../services/accounting/autoEntries.service');
      const entry = await generateCashShortageAdjustmentEntry(session, adjustment, tenant_id, req.user.id);
      if (entry?.id) {
        await session.update({
          adjustments: (session.adjustments || []).map((a) => (a.id === adjustment.id ? { ...a, journal_entry_id: entry.id } : a)),
        });
      }
    } catch (err) {
      require('../../config/logger').warn(`[accounting] Error generando asiento de corrección de caja ${session.id}: ${err.message}`);
    }

    res.json({
      success: true,
      message: type === 'found' ? 'Dinero encontrado registrado' : 'Reposición del empleado registrada',
      data: session,
      outstanding_shortage: outstandingShortage(session),
    });
  } catch (error) {
    console.error('Error registrando corrección de caja:', error);
    res.status(500).json({ success: false, message: 'Error registrando la corrección' });
  }
};

module.exports = { getCurrentSession, openSession, getSessionSummary, closeSession, listSessions, getSessionById, getSessionPayments, getMethodReport, calculateExpected, normalizeMethod, addAdjustment, outstandingShortage, totalShortage };