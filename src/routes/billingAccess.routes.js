// backend/src/routes/billingAccess.routes.js — estado de cuenta del servicio
// Pitbox para la empresa (ver controllers/billing/billingAccess.controller.js).
// Montado con authMiddleware + tenantMiddleware; accessBlock lo deja pasar
// aunque la empresa esté en solo lectura o suspendida.
const express = require('express');
const ctrl = require('../controllers/billing/billingAccess.controller');

const router = express.Router();
router.get('/status', ctrl.status);
router.get('/statement', ctrl.statement);
router.post('/refresh', ctrl.refresh);

module.exports = router;
