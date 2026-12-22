// backend/src/controllers/finance/cashBoxes.controller.js
// Cajas por sede (caja general, caja menor, caja de ventas de motos…).
//   GET  /api/cash-boxes            → list (configuración)
//   GET  /api/cash-boxes/options    → activas de una sede (selector al cobrar/pagar)
//   GET  /api/cash-boxes/suggest    → caja que tomaría un cobro (regla)
//   POST /api/cash-boxes            → create (crea la subcuenta PUC o usa una existente)
//   PUT  /api/cash-boxes/:id        → update
const { Op } = require('sequelize');
const { CashBox, ChartOfAccount, Branch, sequelize } = require('../../models');
const logger = require('../../config/logger');
const { CONCEPTS, boxesForBranch, pickBox, saleConcept } = require('../../services/finance/cashBox.service');

// Cuenta PUC padre por tipo de caja.
const PARENTS = {
  general: { code: '110505', name: 'Caja general' },
  menor: { code: '110510', name: 'Cajas menores' },
};

const cleanConcepts = (list) => [...new Set((Array.isArray(list) ? list : []).filter((c) => c in CONCEPTS))];

async function ensureParent(tenantId, boxType, transaction) {
  const spec = PARENTS[boxType] || PARENTS.general;
  let parent = await ChartOfAccount.findOne({ where: { tenant_id: tenantId, code: spec.code }, transaction });
  if (parent) return parent;
  const group = await ChartOfAccount.findOne({ where: { tenant_id: tenantId, code: '1105' }, transaction });
  if (!group) return null;
  parent = await ChartOfAccount.create({
    tenant_id: tenantId, code: spec.code, name: spec.name, account_type: 'activo',
    parent_id: group.id, level: (group.level || 3) + 1, accepts_entries: true, is_active: true,
  }, { transaction });
  return parent;
}

async function nextChildCode(tenantId, parentCode, transaction) {
  const existing = await ChartOfAccount.findAll({
    where: { tenant_id: tenantId, code: { [Op.like]: `${parentCode}-%` } },
    attributes: ['code'],
    transaction,
  });
  const used = existing.map((a) => parseInt(a.code.split('-').pop(), 10)).filter((n) => !isNaN(n));
  const next = used.length ? Math.max(...used) + 1 : 1;
  return `${parentCode}-${String(next).padStart(2, '0')}`;
}

const include = [
  { model: ChartOfAccount, as: 'chart_of_account', attributes: ['id', 'code', 'name'] },
  { model: Branch, as: 'branch', attributes: ['id', 'name'] },
];

// Solo una caja por defecto por sede (la global cuenta como "todas las sedes").
async function clearOtherDefaults(tenantId, box, transaction) {
  if (!box.is_default) return;
  await CashBox.update({ is_default: false }, {
    where: { tenant_id: tenantId, branch_id: box.branch_id, id: { [Op.ne]: box.id } },
    transaction,
  });
}

exports.list = async (req, res) => {
  try {
    const boxes = await CashBox.findAll({
      where: { tenant_id: req.tenant_id },
      include,
      order: [['sort_order', 'ASC'], ['name', 'ASC']],
    });
    res.json({ success: true, data: boxes, concepts: CONCEPTS });
  } catch (error) {
    logger.error('Error listando cajas:', error);
    res.status(500).json({ success: false, message: 'Error al listar las cajas' });
  }
};

exports.options = async (req, res) => {
  try {
    const branchId = req.query.branch_id || req.branch_id || null;
    const boxes = await boxesForBranch(req.tenant_id, branchId);
    res.json({
      success: true,
      data: boxes.map((b) => ({ id: b.id, name: b.name, box_type: b.box_type, concepts: b.concepts, is_default: b.is_default, branch_id: b.branch_id })),
    });
  } catch (error) {
    logger.error('Error listando opciones de caja:', error);
    res.status(500).json({ success: false, message: 'Error al listar las cajas' });
  }
};

// ?concept=taller|vehiculos|… o ?sale_id= (la venta decide: vehículos, taller o ventas)
exports.suggest = async (req, res) => {
  try {
    const branchId = req.query.branch_id || req.branch_id || null;
    let concept = req.query.concept || null;
    if (req.query.sale_id) {
      const { Sale } = require('../../models');
      const sale = await Sale.findOne({ where: { id: req.query.sale_id, tenant_id: req.tenant_id } });
      if (sale) concept = await saleConcept(sale);
    }
    const boxes = await boxesForBranch(req.tenant_id, branchId);
    const box = pickBox(boxes, branchId, concept);
    res.json({ success: true, data: box ? { id: box.id, name: box.name, concept } : null });
  } catch (error) {
    logger.error('Error sugiriendo caja:', error);
    res.status(500).json({ success: false, message: 'Error al sugerir la caja' });
  }
};

exports.create = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const tenantId = req.tenant_id;
    const name = String(req.body.name || '').trim();
    const boxType = req.body.box_type === 'menor' ? 'menor' : 'general';
    const branchId = req.body.branch_id || null;
    if (!name) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Escribe el nombre de la caja' });
    }
    if (branchId && !(await Branch.findOne({ where: { id: branchId, tenant_id: tenantId }, transaction }))) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Sede no encontrada' });
    }

    // Cuenta: una existente del grupo 1105 (p. ej. la 110505 que ya usa la
    // caja hoy) o una subcuenta nueva de 110505 / 110510.
    let account = null;
    let created = null;
    if (req.body.chart_of_account_id) {
      account = await ChartOfAccount.findOne({ where: { id: req.body.chart_of_account_id, tenant_id: tenantId }, transaction });
      if (!account || !String(account.code).startsWith('1105') || account.accepts_entries === false) {
        await transaction.rollback();
        return res.status(400).json({ success: false, message: 'La cuenta debe ser una cuenta de Caja (1105) que reciba movimientos' });
      }
    } else {
      const parent = await ensureParent(tenantId, boxType, transaction);
      if (!parent) {
        await transaction.rollback();
        return res.status(409).json({ success: false, message: 'No existe la cuenta 1105 (Caja) en el plan de cuentas. Crea o restaura el plan de cuentas antes de crear cajas.' });
      }
      const code = await nextChildCode(tenantId, parent.code, transaction);
      account = await ChartOfAccount.create({
        tenant_id: tenantId, code, name: `${boxType === 'menor' ? 'Caja menor' : 'Caja'} - ${name}`,
        account_type: 'activo', parent_id: parent.id, level: (parent.level || 4) + 1, accepts_entries: true, is_active: true,
      }, { transaction });
      created = code;
    }

    const count = await CashBox.count({ where: { tenant_id: tenantId, branch_id: branchId }, transaction });
    const box = await CashBox.create({
      tenant_id: tenantId,
      branch_id: branchId,
      name,
      box_type: boxType,
      chart_of_account_id: account.id,
      concepts: cleanConcepts(req.body.concepts),
      // La primera caja de la sede queda por defecto.
      is_default: req.body.is_default !== undefined ? !!req.body.is_default : count === 0,
      sort_order: Number.isFinite(Number(req.body.sort_order)) ? Number(req.body.sort_order) : count,
      created_by: req.user_id || req.user?.id || null,
    }, { transaction });
    await clearOtherDefaults(tenantId, box, transaction);
    await transaction.commit();

    const data = await CashBox.findOne({ where: { id: box.id }, include });
    res.status(201).json({ success: true, data, message: created ? `Caja creada con la subcuenta PUC ${created}` : 'Caja creada' });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error creando caja:', error);
    res.status(500).json({ success: false, message: 'Error al crear la caja' });
  }
};

exports.update = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const box = await CashBox.findOne({ where: { id: req.params.id, tenant_id: req.tenant_id }, transaction });
    if (!box) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Caja no encontrada' });
    }
    const updates = {};
    if (req.body.name !== undefined) {
      const name = String(req.body.name || '').trim();
      if (!name) {
        await transaction.rollback();
        return res.status(400).json({ success: false, message: 'Escribe el nombre de la caja' });
      }
      updates.name = name;
    }
    if (req.body.concepts !== undefined) updates.concepts = cleanConcepts(req.body.concepts);
    if (req.body.is_default !== undefined) updates.is_default = !!req.body.is_default;
    if (req.body.is_active !== undefined) updates.is_active = !!req.body.is_active;
    if (req.body.sort_order !== undefined && Number.isFinite(Number(req.body.sort_order))) updates.sort_order = Number(req.body.sort_order);
    if (req.body.branch_id !== undefined) {
      const branchId = req.body.branch_id || null;
      if (branchId && !(await Branch.findOne({ where: { id: branchId, tenant_id: req.tenant_id }, transaction }))) {
        await transaction.rollback();
        return res.status(400).json({ success: false, message: 'Sede no encontrada' });
      }
      updates.branch_id = branchId;
    }
    if (updates.is_active === false) updates.is_default = false;
    await box.update(updates, { transaction });
    await clearOtherDefaults(req.tenant_id, box, transaction);
    await transaction.commit();
    const data = await CashBox.findOne({ where: { id: box.id }, include });
    res.json({ success: true, data });
  } catch (error) {
    await transaction.rollback();
    logger.error('Error actualizando caja:', error);
    res.status(500).json({ success: false, message: 'Error al actualizar la caja' });
  }
};
