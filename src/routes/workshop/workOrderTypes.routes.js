const express = require('express');
const router = express.Router();
const ctrl = require('../../controllers/workshop/workOrderTypes.controller');
const { checkRole } = require('../../middleware/auth');

// Listar: cualquier usuario de Taller (el formulario de OT lo necesita).
router.get('/', ctrl.list);
// Configurar: admin/manager, mismo criterio que las bahías.
router.post('/', checkRole('admin', 'manager'), ctrl.create);
router.put('/:id', checkRole('admin', 'manager'), ctrl.update);
router.delete('/:id', checkRole('admin', 'manager'), ctrl.remove);

module.exports = router;
