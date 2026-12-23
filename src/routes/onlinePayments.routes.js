// backend/src/routes/onlinePayments.routes.js
// Pagos en línea con Wompi (controllers/finance/onlinePayments.controller.js).
// La configuración (llaves) solo la ve y cambia el administrador; el enlace
// de pago de una venta lo usa quien vende o cobra.
const express = require('express');
const router = express.Router();
const { checkRole } = require('../middleware/auth');
const ctrl = require('../controllers/finance/onlinePayments.controller');

router.get('/config', checkRole('admin'), ctrl.getConfig);
router.put('/config', checkRole('admin'), ctrl.saveConfig);
router.patch('/config/active', checkRole('admin'), ctrl.setActive);
router.post('/config/test', checkRole('admin'), ctrl.testConnection);
router.delete('/config', checkRole('admin'), ctrl.deleteConfig);

router.get('/status', ctrl.status);
router.get('/sales/:id', ctrl.saleInfo);
router.post('/sales/:id/whatsapp', ctrl.sendSaleLinkWhatsApp);

module.exports = router;
