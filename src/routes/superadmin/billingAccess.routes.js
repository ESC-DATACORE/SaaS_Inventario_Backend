// backend/src/routes/superadmin/billingAccess.routes.js
// Control de acceso por cartera: regla global y control por empresa. Montado
// en superadmin.routes.js como /api/superadmin/billing-access (ya pasa por
// authMiddleware, denyImpersonation, loadPlatformScope y el guard de empresas).
const express = require('express');
const { checkPermission } = require('../../middleware/checkPermission');
const ctrl = require('../../controllers/billing/billingAccess.controller');

const router = express.Router();
router.get('/', checkPermission('superadmin.view_all'), ctrl.getConfig);
router.put('/config', checkPermission('superadmin.manage_all'), ctrl.saveConfig);
router.get('/customers', checkPermission('superadmin.view_all'), ctrl.searchCustomers);
router.put('/tenants/:tenantId', checkPermission('superadmin.manage_all'), ctrl.saveTenant);
router.post('/tenants/:tenantId/evaluate', checkPermission('superadmin.manage_all'), ctrl.evaluateTenant);

module.exports = router;
