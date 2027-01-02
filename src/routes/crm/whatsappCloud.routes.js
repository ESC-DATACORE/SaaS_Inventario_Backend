const express = require('express');
const router = express.Router();
const ctrl = require('../../controllers/crm/whatsappCloud.controller');
const { uploadWhatsAppMedia } = require('../../middleware/uploadWhatsAppMedia');
const { checkRole } = require('../../middleware/auth');
// Los envíos salientes se limitan POR TENANT (40/min): Meta mide la calidad
// del número y el tier de 24h a nivel de phone_number_id, así que un bucle de
// reintentos o una automatización mal configurada puede degradar -- o hacer
// que Meta restrinja -- el número real del negocio. generalLimiter (por IP,
// compartido con toda la API) no cubre ese riesgo.
const { waSendLimiter } = require('../../middleware/rateLimiter');
const multer = require('multer');

// Imagen del encabezado de una plantilla nueva (JPG/PNG, máx. 5 MB; el
// servicio vuelve a validar tipo y tamaño con mensaje propio).
const templateImage = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024 } }).single('header_image');

// Conexión/desconexión del número y configuración del webhook -- solo el
// admin del tenant, no el resto de roles que sí usan el inbox del día a día
// (seller/manager, ver waConversationScope.js para su RBAC dentro del inbox).
router.get('/status', ctrl.getWhatsAppStatus);
router.get('/usage', checkRole('admin'), ctrl.getUsage);
router.get('/auto-send', checkRole('admin'), ctrl.getAutoSend);
router.put('/auto-send', checkRole('admin'), ctrl.setAutoSend);
router.get('/nexa', ctrl.getNexaSettings);
router.put('/nexa', checkRole('admin'), ctrl.saveNexaSettings);
router.post('/embedded-signup/complete', checkRole('admin'), ctrl.completeEmbeddedSignup);
router.post('/connect-token', checkRole('admin'), ctrl.connectWithToken);
router.put('/webhook-verify-token', checkRole('admin'), ctrl.setWebhookVerifyToken);
router.post('/disconnect', checkRole('admin'), ctrl.disconnect);
router.post('/demo-mode', checkRole('admin'), ctrl.setDemoMode);
router.post('/demo/simulate-inbound', ctrl.simulateInbound);
router.post('/send-template', waSendLimiter, ctrl.sendTemplate);
router.post('/send-text', waSendLimiter, ctrl.sendText);

router.get('/workspace-prefs', ctrl.getWorkspacePrefs);
router.put('/workspace-prefs', ctrl.updateWorkspacePrefs);

// Inbox
router.get('/conversations', ctrl.listConversations);
router.get('/conversations/:id', ctrl.getConversation);
router.patch('/conversations/:id', ctrl.updateConversationMeta);
router.get('/conversations/:id/messages', ctrl.listMessages);
router.post('/conversations/:id/messages', waSendLimiter, ctrl.sendConversationText);
router.post(
  '/conversations/:id/media',
  waSendLimiter,
  (req, res, next) => {
    uploadWhatsAppMedia.single('file')(req, res, (err) => {
      if (err) {
        return res.status(400).json({ success: false, message: err.message || 'Archivo inválido' });
      }
      return next();
    });
  },
  ctrl.sendConversationMedia
);
router.post('/conversations/:id/read', ctrl.markRead);
router.post('/conversations/:id/assign', ctrl.assignConversation);
router.post('/conversations/:id/ai/suggest', ctrl.suggestReply);
router.post('/conversations/:id/nexa', ctrl.setConversationNexa);
router.post('/conversations/:id/customer', ctrl.linkConversationCustomer);
router.post('/conversations/:id/ai/summarize', ctrl.summarizeConversation);

router.post('/templates/sync', checkRole('admin'), ctrl.syncTemplates);
router.get('/templates', ctrl.listTemplates);
router.post('/templates', checkRole('admin'), templateImage, ctrl.createTemplate);
router.delete('/templates/:name', checkRole('admin'), ctrl.deleteTemplate);
router.get('/event-templates', checkRole('admin'), ctrl.listEventTemplates);
router.put('/event-templates/:event', checkRole('admin'), ctrl.setEventTemplate);
router.get('/template-pack', checkRole('admin'), ctrl.getTemplatePack);
router.post('/template-pack', checkRole('admin'), ctrl.createTemplatePack);
router.get('/reminders', ctrl.listReminders);
router.post('/reminders', ctrl.createReminder);
router.get('/campaigns', ctrl.listCampaigns);
router.post('/campaigns', ctrl.createCampaign);
router.post('/campaigns/:id/start', waSendLimiter, ctrl.startCampaign);

module.exports = router;
