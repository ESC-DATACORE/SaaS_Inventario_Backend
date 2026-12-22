// backend/src/routes/cashBoxes.routes.js
// Cajas por sede (ver controllers/finance/cashBoxes.controller.js). Las
// opciones y la sugerencia las usa cualquiera que cobre o pague; crear y
// editar, solo gestión y contabilidad.
const express = require('express');
const router = express.Router();
const { checkRole } = require('../middleware/auth');
const ctrl = require('../controllers/finance/cashBoxes.controller');

const MANAGE = ['admin', 'manager', 'accountant'];

router.get('/options', ctrl.options);
router.get('/suggest', ctrl.suggest);
router.get('/', checkRole(...MANAGE, 'accounting_assistant'), ctrl.list);
router.post('/', checkRole(...MANAGE), ctrl.create);
router.put('/:id', checkRole(...MANAGE), ctrl.update);

module.exports = router;
