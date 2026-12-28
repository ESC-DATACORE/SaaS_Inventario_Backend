// backend/src/routes/superadmin/taxCalendar.routes.js
// Calendario tributario CENTRAL: vista de las fechas DIAN calculadas por
// reglas (Decreto 2229 de 2023) y correcciones por año que aplican a todas las
// empresas. Montado en superadmin.routes.js como /api/superadmin/tax-calendar
// (ya pasa por authMiddleware, denyImpersonation y loadPlatformScope).
// Las correcciones afectan a todas las empresas: un usuario de plataforma
// restringido a algunas empresas no las puede cambiar.
const express = require('express');
const { checkPermission } = require('../../middleware/checkPermission');
const svc = require('../../services/tax/taxCalendar.service');
const audit = require('../../utils/audit');
const logger = require('../../config/logger');

const router = express.Router();

const fail = (res, error, message) => {
  if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
  logger.error(`${message}:`, error);
  return res.status(500).json({ success: false, message });
};
const unrestricted = (req, res, next) => (req.platformScope?.restricted
  ? res.status(403).json({ success: false, message: 'Las fechas centrales aplican a todas las empresas: tu usuario está limitado a algunas' })
  : next());

router.get('/', checkPermission('superadmin.view_all'), async (req, res) => {
  try { res.json({ success: true, data: await svc.centralPreview(req.query.year) }); }
  catch (e) { fail(res, e, 'Error al calcular el calendario tributario'); }
});

router.put('/overrides', checkPermission('superadmin.manage_all'), unrestricted, async (req, res) => {
  try {
    const data = await svc.saveOverride(req.user.id, req.body);
    audit({ user_id: req.user.id, action: 'TAX_CALENDAR_OVERRIDE_SAVE', entity: 'tax_calendar_override', entity_id: data.id, changes: req.body, req });
    res.json({ success: true, data });
  } catch (e) { fail(res, e, 'Error al guardar la corrección'); }
});

router.delete('/overrides/:id', checkPermission('superadmin.manage_all'), unrestricted, async (req, res) => {
  try {
    const data = await svc.deleteOverride(req.params.id);
    audit({ user_id: req.user.id, action: 'TAX_CALENDAR_OVERRIDE_DELETE', entity: 'tax_calendar_override', entity_id: req.params.id, req });
    res.json({ success: true, data });
  } catch (e) { fail(res, e, 'Error al eliminar la corrección'); }
});

module.exports = router;
