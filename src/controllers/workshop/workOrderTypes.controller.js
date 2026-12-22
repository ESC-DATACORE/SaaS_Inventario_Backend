// backend/src/controllers/workshop/workOrderTypes.controller.js
// Tipos de orden de trabajo por empresa. Sin tipos activos, la OT funciona
// como siempre (no se pide tipo). Ver migración 2026121802.
const { WorkOrderType, WorkOrder } = require('../../models');
const logger = require('../../config/logger');

const clean = (body = {}) => {
  const out = {};
  if (body.name !== undefined) out.name = String(body.name || '').trim().slice(0, 60);
  if (body.color !== undefined) out.color = body.color ? String(body.color).slice(0, 20) : null;
  if (body.generates_invoice !== undefined) out.generates_invoice = !!body.generates_invoice;
  if (body.show_customer_signature !== undefined) out.show_customer_signature = !!body.show_customer_signature;
  if (body.cost_account_id !== undefined) out.cost_account_id = body.cost_account_id || null;
  if (body.cost_third_party_id !== undefined) out.cost_third_party_id = body.cost_third_party_id || null;
  if (body.bills_third_party !== undefined) out.bills_third_party = !!body.bills_third_party;
  if (body.bill_to_customer_id !== undefined) out.bill_to_customer_id = body.bill_to_customer_id || null;
  // Qué paga el tercero: todo / mano de obra y servicios / repuestos.
  if (body.third_party_scope !== undefined) out.third_party_scope = ['all', 'labor', 'parts'].includes(body.third_party_scope) ? body.third_party_scope : 'all';
  if (body.service_conditions !== undefined) out.service_conditions = String(body.service_conditions || '').trim().slice(0, 20000) || null;
  if (body.sort_order !== undefined) out.sort_order = parseInt(body.sort_order, 10) || 0;
  if (body.is_active !== undefined) out.is_active = !!body.is_active;
  // Si genera factura, la cuenta de costo no aplica; si no factura, no hay a quién cobrar.
  if (out.generates_invoice === true) { out.cost_account_id = null; out.cost_third_party_id = null; }
  if (out.generates_invoice === false) { out.bill_to_customer_id = null; out.bills_third_party = false; }
  if (out.bills_third_party === false) { out.bill_to_customer_id = null; out.third_party_scope = 'all'; }
  if (out.bill_to_customer_id) { out.generates_invoice = true; out.bills_third_party = true; }
  return out;
};

// El tercero a quien se cobra debe ser un cliente de la empresa.
async function checkBillTo(data, tenantId) {
  if (!data.bill_to_customer_id) return null;
  const { Customer } = require('../../models');
  const c = await Customer.findOne({ where: { id: data.bill_to_customer_id, tenant_id: tenantId }, attributes: ['id'] });
  return c ? null : 'El tercero a quien se cobra no existe';
}

const duplicate = (e) => e?.name === 'SequelizeUniqueConstraintError' || /uq_work_order_types_name/.test(e?.message || '');

// GET /api/workshop/order-types?active=1
const list = async (req, res) => {
  try {
    const where = { tenant_id: req.user.tenant_id };
    if (req.query.active === '1' || req.query.active === 'true') where.is_active = true;
    const rows = await WorkOrderType.findAll({ where, order: [['sort_order', 'ASC'], ['name', 'ASC']] });
    // Nombres de la cuenta y el tercero para mostrarlos sin otra consulta.
    const { ChartOfAccount, Customer } = require('../../models');
    const accIds = [...new Set(rows.map((r) => r.cost_account_id).filter(Boolean))];
    const tpIds = [...new Set(rows.flatMap((r) => [r.cost_third_party_id, r.bill_to_customer_id]).filter(Boolean))];
    const accounts = accIds.length ? await ChartOfAccount.findAll({ where: { id: accIds }, attributes: ['id', 'code', 'name'] }) : [];
    const parties = tpIds.length ? await Customer.findAll({ where: { id: tpIds, tenant_id: req.user.tenant_id }, attributes: ['id', 'first_name', 'last_name', 'business_name', 'tax_id'] }) : [];
    const accById = new Map(accounts.map((a) => [a.id, `${a.code} ${a.name}`]));
    const tpById = new Map(parties.map((c) => [c.id, c.business_name || `${c.first_name || ''} ${c.last_name || ''}`.trim()]));
    res.json({
      success: true,
      data: rows.map((r) => ({
        ...r.toJSON(),
        cost_account_label: accById.get(r.cost_account_id) || null,
        cost_third_party_name: tpById.get(r.cost_third_party_id) || null,
        bill_to_customer_name: tpById.get(r.bill_to_customer_id) || null,
      })),
    });
  } catch (error) {
    logger.error('Error listando tipos de orden:', error);
    res.status(500).json({ success: false, message: 'Error al listar los tipos de orden' });
  }
};

// POST /api/workshop/order-types
const create = async (req, res) => {
  try {
    const data = clean(req.body);
    if (!data.name) return res.status(400).json({ success: false, message: 'El nombre es requerido' });
    const billToError = await checkBillTo(data, req.user.tenant_id);
    if (billToError) return res.status(400).json({ success: false, message: billToError });
    if (data.sort_order === undefined) {
      data.sort_order = ((await WorkOrderType.max('sort_order', { where: { tenant_id: req.user.tenant_id } })) || 0) + 1;
    }
    const row = await WorkOrderType.create({ ...data, tenant_id: req.user.tenant_id });
    res.status(201).json({ success: true, data: row });
  } catch (error) {
    if (duplicate(error)) return res.status(409).json({ success: false, message: 'Ya existe un tipo de orden con ese nombre' });
    logger.error('Error creando tipo de orden:', error);
    res.status(500).json({ success: false, message: 'Error al crear el tipo de orden' });
  }
};

// PUT /api/workshop/order-types/:id
const update = async (req, res) => {
  try {
    const row = await WorkOrderType.findOne({ where: { id: req.params.id, tenant_id: req.user.tenant_id } });
    if (!row) return res.status(404).json({ success: false, message: 'Tipo de orden no encontrado' });
    const data = clean(req.body);
    if (data.name !== undefined && !data.name) return res.status(400).json({ success: false, message: 'El nombre es requerido' });
    const billToError = await checkBillTo(data, req.user.tenant_id);
    if (billToError) return res.status(400).json({ success: false, message: billToError });
    // Desactivar la factura de un tipo que cobra a un tercero quita también el tercero.
    if (data.generates_invoice === false) { data.bill_to_customer_id = null; data.bills_third_party = false; }
    await row.update(data);
    res.json({ success: true, data: row });
  } catch (error) {
    if (duplicate(error)) return res.status(409).json({ success: false, message: 'Ya existe un tipo de orden con ese nombre' });
    logger.error('Error actualizando tipo de orden:', error);
    res.status(500).json({ success: false, message: 'Error al actualizar el tipo de orden' });
  }
};

// DELETE /api/workshop/order-types/:id — solo si ninguna OT lo usa; si no, desactivar.
const remove = async (req, res) => {
  try {
    const row = await WorkOrderType.findOne({ where: { id: req.params.id, tenant_id: req.user.tenant_id } });
    if (!row) return res.status(404).json({ success: false, message: 'Tipo de orden no encontrado' });
    const used = await WorkOrder.count({ where: { tenant_id: req.user.tenant_id, order_type_id: row.id } });
    if (used) {
      return res.status(409).json({ success: false, message: `Hay ${used} OT con este tipo: desactívalo en vez de borrarlo.` });
    }
    await row.destroy();
    res.json({ success: true, message: 'Tipo de orden eliminado' });
  } catch (error) {
    logger.error('Error eliminando tipo de orden:', error);
    res.status(500).json({ success: false, message: 'Error al eliminar el tipo de orden' });
  }
};

module.exports = { list, create, update, remove };
