// backend/src/controllers/accounting/taxCalendar.controller.js
// Calendario tributario de la empresa — ver services/tax/taxCalendar.service.js.
'use strict';

const svc = require('../../services/tax/taxCalendar.service');
const audit = require('../../utils/audit');
const logger = require('../../config/logger');

const tenantOf = (req) => req.tenant?.id || req.user.tenant_id;
const fail = (res, error, message) => {
  if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
  logger.error(`${message}:`, error);
  return res.status(500).json({ success: false, message });
};

exports.list = async (req, res) => {
  try {
    res.json({ success: true, data: await svc.listItems(tenantOf(req), { year: req.query.year }) });
  } catch (e) { fail(res, e, 'Error al cargar el calendario tributario'); }
};

exports.getSetup = async (req, res) => {
  try {
    res.json({ success: true, data: await svc.getSetup(tenantOf(req)) });
  } catch (e) { fail(res, e, 'Error al cargar la configuración del calendario'); }
};

exports.saveSetup = async (req, res) => {
  try {
    const data = await svc.saveSetup(tenantOf(req), req.user.id, req.body);
    audit({ user_id: req.user.id, tenant_id: tenantOf(req), action: 'TAX_CALENDAR_SETUP', entity: 'tax_calendar_settings', entity_id: tenantOf(req), changes: data.settings, req });
    res.json({ success: true, data });
  } catch (e) { fail(res, e, 'Error al guardar la configuración del calendario'); }
};

exports.createCustom = async (req, res) => {
  try {
    const items = await svc.createCustom(tenantOf(req), req.user.id, req.body);
    audit({ user_id: req.user.id, tenant_id: tenantOf(req), action: 'TAX_CALENDAR_ITEM_CREATE', entity: 'tax_calendar_item', entity_id: items[0]?.id, changes: { name: items[0]?.name, count: items.length }, req });
    res.status(201).json({ success: true, data: items });
  } catch (e) { fail(res, e, 'Error al crear la obligación'); }
};

exports.update = async (req, res) => {
  try {
    const item = await svc.updateItem(tenantOf(req), req.user.id, req.params.id, req.body);
    audit({ user_id: req.user.id, tenant_id: tenantOf(req), action: 'TAX_CALENDAR_ITEM_UPDATE', entity: 'tax_calendar_item', entity_id: item.id, changes: req.body, req });
    res.json({ success: true, data: item });
  } catch (e) { fail(res, e, 'Error al actualizar el vencimiento'); }
};

exports.remove = async (req, res) => {
  try {
    const r = await svc.deleteItem(tenantOf(req), req.params.id, { group: req.query.group === 'true' });
    audit({ user_id: req.user.id, tenant_id: tenantOf(req), action: 'TAX_CALENDAR_ITEM_DELETE', entity: 'tax_calendar_item', entity_id: req.params.id, changes: r, req });
    res.json({ success: true, data: r });
  } catch (e) { fail(res, e, 'Error al eliminar el vencimiento'); }
};
