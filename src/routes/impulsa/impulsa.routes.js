// backend/src/routes/impulsa/impulsa.routes.js
// Bandeja de Impulsa (Auteco) y homologación de referencias. Montado en
// /api/impulsa con requireModule('impulsa'). Consultar: cualquier usuario del
// taller; reprocesar, descartar y homologar: administración.
const express = require('express');
const { checkRole } = require('../../middleware/auth');
const c = require('../../controllers/impulsa/impulsaInbox.controller');

const router = express.Router();
const manage = checkRole('admin', 'super_admin', 'manager');

router.get('/summary', c.summary);
router.get('/documents', c.listDocuments);
router.get('/documents/:id', c.getDocument);
router.post('/documents/:id/reprocess', manage, c.reprocess);
router.post('/documents/:id/discard', manage, c.discard);

router.get('/reference-map', c.listReferenceMap);
router.post('/reference-map', manage, c.upsertReferenceMap);
router.post('/reference-map/create-product', manage, c.createProductFromCode);
router.delete('/reference-map/:id', manage, c.deleteReferenceMap);

router.get('/outbox', c.listOutbox);
router.post('/outbox/retry', manage, c.retryOutbox);
router.post('/outbox/:id/retry', manage, c.retryOutbox);

module.exports = router;
