// Controllers WhatsApp Cloud API (Embedded Signup + inbox + envío).
const { Op } = require('sequelize');
const logger = require('../../config/logger') || console;
const waCloud = require('../../services/whatsappCloud.service');
const { WaConversation, WaMessage, Customer, User, Tenant } = require('../../models');
const {
  applyWaConversationScope,
  canManageAllAssignments,
} = require('../../utils/waConversationScope');
const { mergePrefs, MARK_OPTIONS, windowStatus } = require('../../utils/waWorkspacePrefs');

// Conectar/desconectar el número de WhatsApp del negocio no es una acción de
// uso diario del inbox: cambia el canal de TODO el tenant (y con un token
// permanente, la credencial queda guardada). Antes cualquier usuario con el
// módulo CRM podía hacerlo -- un asesor podía dejar al taller sin WhatsApp,
// o apuntar el número a otra cuenta.
const CONNECTION_ROLES = ['admin', 'manager', 'super_admin'];

function ensureCanManageConnection(req, res) {
  if (!CONNECTION_ROLES.includes(req.user?.role)) {
    res.status(403).json({
      success: false,
      message: 'Solo un administrador puede conectar o desconectar WhatsApp',
    });
    return false;
  }
  return true;
}

const getWhatsAppStatus = async (req, res) => {
  try {
    const data = await waCloud.getWhatsAppStatus(req.tenant_id);
    res.json({ success: true, data });
  } catch (error) {
    logger.error('[WA Cloud] status:', error);
    res.status(500).json({ success: false, message: 'Error al obtener estado de WhatsApp' });
  }
};

/**
 * Conexión con token propio del negocio (System User permanente o número de
 * prueba). Alternativa a Embedded Signup para producción y para validar el
 * flujo antes de tener la WABA definitiva.
 */
const NO_COEXISTENCE_NOTE = 'Meta lo tiene solo en la API de la nube (sin coexistencia): la app WhatsApp Business del celular no puede usar este número.';

const connectWithToken = async (req, res) => {
  if (!ensureCanManageConnection(req, res)) return;
  try {
    const {
      access_token: accessToken,
      waba_id: wabaId,
      phone_number_id: phoneNumberId,
      display_phone: displayPhone,
      coexistence,
      token_source: tokenSource,
    } = req.body || {};

    const data = await waCloud.connectWithToken({
      tenantId: req.tenant_id,
      accessToken,
      wabaId,
      phoneNumberId,
      displayPhone,
      coexistence: coexistence !== false,
      tokenSource: tokenSource || 'system_user',
    });

    res.json({
      success: true,
      message: (data.own_token_is_permanent
        ? 'WhatsApp conectado con token permanente. No hay que reconectar periódicamente.'
        : 'WhatsApp conectado. Ojo: este token expira, para producción usa un System User.')
        + (data.wa_coexistence ? '' : ` ${NO_COEXISTENCE_NOTE}`),
      data,
    });
  } catch (error) {
    logger.error('[WA Cloud] connect-token:', error.response?.data || error.message);
    res.status(error.status || 500).json({
      success: false,
      message: error.response?.data?.error?.message || error.message || 'No se pudo conectar WhatsApp',
    });
  }
};

const completeEmbeddedSignup = async (req, res) => {
  if (!ensureCanManageConnection(req, res)) return;
  try {
    const {
      code,
      waba_id: wabaId,
      phone_number_id: phoneNumberId,
      display_phone: displayPhone,
      coexistence,
    } = req.body || {};

    const data = await waCloud.completeEmbeddedSignup({
      tenantId: req.tenant_id,
      code,
      wabaId,
      phoneNumberId,
      displayPhone,
      coexistence: coexistence !== false,
    });

    res.json({
      success: true,
      message: data.wa_coexistence
        ? 'WhatsApp conectado (coexistencia). El número sigue usable en WhatsApp Business App.'
        : `WhatsApp conectado. ${NO_COEXISTENCE_NOTE}`,
      data,
    });
  } catch (error) {
    logger.error('[WA Cloud] embedded-signup:', error.response?.data || error.message);
    const status = error.status || 500;
    res.status(status).json({
      success: false,
      message: error.response?.data?.error?.message || error.message || 'No se pudo completar Embedded Signup',
    });
  }
};

/**
 * Guarda el verify token del webhook de Meta -- vive en TenantMetaConfig
 * (por tenant), no en la config compartida de Superadmin. Ver
 * setOwnWebhookVerifyToken() en whatsappCloud.service.js.
 */
const setWebhookVerifyToken = async (req, res) => {
  if (!ensureCanManageConnection(req, res)) return;
  try {
    const { webhook_verify_token: verifyToken } = req.body || {};
    const data = await waCloud.setOwnWebhookVerifyToken({ tenantId: req.tenant_id, verifyToken });
    res.json({ success: true, message: 'Verify token guardado', data });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      message: error.message || 'No se pudo guardar el verify token',
    });
  }
};

const disconnect = async (req, res) => {
  if (!ensureCanManageConnection(req, res)) return;
  try {
    const data = await waCloud.disconnectWhatsApp(req.tenant_id);
    res.json({ success: true, message: 'WhatsApp desconectado', data });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      message: error.message || 'Error al desconectar',
    });
  }
};

const sendTemplate = async (req, res) => {
  try {
    const { to, template_name: templateName, language, components } = req.body || {};
    if (!to || !templateName) {
      return res.status(400).json({ success: false, message: 'to y template_name son requeridos' });
    }
    const data = await waCloud.sendTemplateFromTenant({
      tenantId: req.tenant_id,
      to,
      templateName,
      language: language || 'es',
      components: components || [],
      userId: req.user?.id || null,
      source: 'api',
    });
    res.json({ success: true, data });
  } catch (error) {
    logger.error('[WA Cloud] send-template:', error.response?.data || error.message);
    res.status(error.status || 500).json({
      success: false,
      message: error.response?.data?.error?.message || error.message || 'Error al enviar plantilla',
    });
  }
};

const sendText = async (req, res) => {
  try {
    const { to, body } = req.body || {};
    if (!to || !body) {
      return res.status(400).json({ success: false, message: 'to y body son requeridos' });
    }
    const data = await waCloud.sendTextFromTenant({
      tenantId: req.tenant_id,
      to,
      body,
      userId: req.user?.id || null,
      source: 'api',
    });
    res.json({ success: true, data });
  } catch (error) {
    logger.error('[WA Cloud] send-text:', error.response?.data || error.message);
    res.status(error.status || 500).json({
      success: false,
      message: error.response?.data?.error?.message || error.message || 'Error al enviar mensaje',
    });
  }
};

async function loadAccessibleConversation(req, conversationId) {
  let where = { id: conversationId, tenant_id: req.tenant_id };
  where = await applyWaConversationScope(req, where);
  return WaConversation.findOne({
    where,
    include: [
      { model: Customer, as: 'customer', attributes: ['id', 'first_name', 'last_name', 'business_name', 'phone', 'mobile'] },
      { model: User, as: 'assignee', attributes: ['id', 'first_name', 'last_name'] },
    ],
  });
}

const listConversations = async (req, res) => {
  try {
    const { q, status, scope, view } = req.query;
    let where = { tenant_id: req.tenant_id };
    if (status) where.status = status;

    // scope=all solo aplica a admin/manager; sellers siempre filtrados
    if (scope !== 'mine') {
      where = await applyWaConversationScope(req, where);
    } else {
      where.assigned_user_id = req.user.id;
    }

    if (q) {
      const term = `%${String(q).trim()}%`;
      where = {
        ...where,
        [Op.and]: [
          {
            [Op.or]: [
              { wa_contact_phone: { [Op.iLike]: term } },
              { wa_contact_name: { [Op.iLike]: term } },
            ],
          },
        ],
      };
    }

    // Vistas de la bandeja que antes se filtraban en el navegador sobre lo ya
    // cargado (con "Cargar más" quedarían incompletas). Van en Op.and para no
    // pisar el scope de visibilidad.
    const viewWhere = {
      unassigned: { assigned_user_id: null },
      pinned: { is_pinned: true },
      followups: { follow_up_at: { [Op.ne]: null, [Op.lte]: new Date(Date.now() + 48 * 3600 * 1000) } },
    }[view];
    if (viewWhere) where = { ...where, [Op.and]: [...(where[Op.and] || []), viewWhere] };

    // "Cargar más" por desplazamiento (offset): se pide una fila de más para
    // saber si quedan conversaciones sin mostrar.
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const conversations = await WaConversation.findAll({
      where,
      include: [
        { model: Customer, as: 'customer', attributes: ['id', 'first_name', 'last_name', 'business_name', 'phone', 'mobile'] },
        { model: User, as: 'assignee', attributes: ['id', 'first_name', 'last_name'] },
      ],
      order: [['is_pinned', 'DESC'], ['follow_up_at', 'ASC'], ['last_message_at', 'DESC'], ['updated_at', 'DESC'], ['id', 'DESC']],
      limit: limit + 1,
      offset,
    });

    const hasMore = conversations.length > limit;
    const data = conversations.slice(0, limit).map((c) => {
      const plain = c.toJSON();
      plain.window = windowStatus(c.last_inbound_at);
      return plain;
    });
    res.json({ success: true, data, has_more: hasMore });
  } catch (error) {
    logger.error('[WA Cloud] list conversations:', error);
    res.status(500).json({ success: false, message: 'Error al listar conversaciones' });
  }
};

const getConversation = async (req, res) => {
  try {
    const conv = await loadAccessibleConversation(req, req.params.id);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });
    const plain = conv.toJSON ? conv.toJSON() : conv;
    plain.window = windowStatus(conv.last_inbound_at);
    res.json({ success: true, data: plain });
  } catch (error) {
    logger.error('[WA Cloud] get conversation:', error);
    res.status(500).json({ success: false, message: 'Error al obtener conversación' });
  }
};

const listMessages = async (req, res) => {
  try {
    const conv = await loadAccessibleConversation(req, req.params.id);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });

    const before = req.query.before ? new Date(req.query.before) : null;
    const where = { conversation_id: conv.id, tenant_id: req.tenant_id };
    if (before && !Number.isNaN(before.getTime())) {
      where.created_at = { [Op.lt]: before };
    }

    const messages = await WaMessage.findAll({
      where,
      include: [{ model: User, as: 'sent_by', attributes: ['id', 'first_name', 'last_name'] }],
      order: [['created_at', 'DESC']],
      limit: Math.min(Number(req.query.limit) || 50, 100),
    });

    res.json({ success: true, data: messages.reverse() });
  } catch (error) {
    logger.error('[WA Cloud] list messages:', error);
    res.status(500).json({ success: false, message: 'Error al listar mensajes' });
  }
};

const sendConversationText = async (req, res) => {
  try {
    const { body } = req.body || {};
    if (!body?.trim()) {
      return res.status(400).json({ success: false, message: 'body es requerido' });
    }

    const conv = await loadAccessibleConversation(req, req.params.id);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });

    // Seller solo escribe en propias o sin asignar (al enviar, auto-asigna)
    if (!canManageAllAssignments(req.user.role)) {
      if (conv.assigned_user_id && conv.assigned_user_id !== req.user.id) {
        return res.status(403).json({ success: false, message: 'No puedes responder esta conversación' });
      }
      if (!conv.assigned_user_id) {
        await conv.update({ assigned_user_id: req.user.id });
      }
    }

    const data = await waCloud.sendTextFromTenant({
      tenantId: req.tenant_id,
      to: conv.wa_contact_phone,
      body: body.trim(),
      userId: req.user.id,
      source: 'api',
    });
    // Un asesor tomó la conversación: Nexa se aparta por un rato.
    require('../../services/ai/nexaWhatsApp').pauseForHuman(req.tenant_id, conv.id);

    res.json({ success: true, data });
  } catch (error) {
    logger.error('[WA Cloud] send conversation text:', error.response?.data || error.message);
    res.status(error.status || 500).json({
      success: false,
      message: error.response?.data?.error?.message || error.message || 'Error al enviar mensaje',
    });
  }
};

const markRead = async (req, res) => {
  try {
    const conv = await loadAccessibleConversation(req, req.params.id);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });
    await conv.update({ unread_count: 0 });

    // Además de limpiar el contador local, confirmar la lectura en WhatsApp
    // para que el cliente vea los checks azules -- si no, del lado del
    // cliente la conversación parece ignorada aunque el asesor ya la leyó.
    const lastInbound = await WaMessage.findOne({
      where: { conversation_id: conv.id, tenant_id: req.tenant_id, direction: 'in' },
      order: [['created_at', 'DESC']],
      attributes: ['id', 'meta_message_id'],
    });
    if (lastInbound?.meta_message_id) {
      waCloud.markReadOnMeta({
        tenantId: req.tenant_id,
        metaMessageId: lastInbound.meta_message_id,
      }).catch(() => { /* best-effort */ });
    }

    res.json({ success: true, data: { id: conv.id, unread_count: 0 } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error al marcar como leída' });
  }
};

const assignConversation = async (req, res) => {
  try {
    const { assigned_user_id: assignedUserId } = req.body || {};
    const conv = await WaConversation.findOne({
      where: { id: req.params.id, tenant_id: req.tenant_id },
    });
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });

    const role = req.user.role;
    if (canManageAllAssignments(role)) {
      if (assignedUserId) {
        const user = await User.findOne({ where: { id: assignedUserId, tenant_id: req.tenant_id } });
        if (!user) return res.status(400).json({ success: false, message: 'Usuario no válido' });
      }
      await conv.update({ assigned_user_id: assignedUserId || null });
    } else {
      if (assignedUserId === null || assignedUserId === '') {
        if (conv.assigned_user_id !== req.user.id) {
          return res.status(403).json({ success: false, message: 'Solo puedes desasignar tus conversaciones' });
        }
        await conv.update({ assigned_user_id: null });
      } else if (assignedUserId === req.user.id) {
        if (conv.assigned_user_id && conv.assigned_user_id !== req.user.id) {
          return res.status(403).json({ success: false, message: 'Conversación ya asignada a otro asesor' });
        }
        await conv.update({ assigned_user_id: req.user.id });
      } else {
        return res.status(403).json({ success: false, message: 'No puedes asignar a otros usuarios' });
      }
    }

    const fresh = await loadAccessibleConversation(req, conv.id);
    try {
      const { emitWaTenant } = require('../../services/whatsappNotifications.socket');
      emitWaTenant(req.tenant_id, 'wa:assigned', {
        conversation_id: conv.id,
        assigned_user_id: fresh?.assigned_user_id || null,
      });
    } catch (_) { /* optional */ }

    res.json({ success: true, data: fresh || conv });
  } catch (error) {
    logger.error('[WA Cloud] assign:', error);
    res.status(500).json({ success: false, message: 'Error al asignar conversación' });
  }
};

const waOps = require('../../services/waCampaigns.service');
const templatePack = require('../../services/waTemplatePack');

const syncTemplates = async (req, res) => {
  try {
    // Sincroniza y además asigna las plantillas de Pitbox que Meta ya aprobó.
    const tenant = await Tenant.findByPk(req.tenant_id);
    const { assigned, items } = await templatePack.refreshPack(tenant);
    res.json({ success: true, data: { synced: items.length, assigned } });
  } catch (error) {
    const meta = error.response?.data?.error;
    logger.warn(`[WA Cloud] Sync plantillas tenant=${req.tenant_id}: ${meta?.message || error.message}`);
    if (error.response?.status === 401 || meta?.code === 190) {
      return res.status(400).json({
        success: false,
        message: 'Meta rechazó el token de WhatsApp (venció o no es válido). Reconecta WhatsApp con un token permanente.',
      });
    }
    res.status(error.status || 500).json({
      success: false,
      message: meta?.message || error.message || 'Error al sincronizar plantillas',
    });
  }
};

const listTemplates = async (req, res) => {
  try {
    const data = await waOps.listLocalTemplates(req.tenant_id, { status: req.query.status });
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error al listar plantillas' });
  }
};

const eventTemplates = require('../../services/waEventTemplates');

const listEventTemplates = async (req, res) => {
  try {
    const tenant = await Tenant.findByPk(req.tenant_id, { attributes: ['id', 'business_config'] });
    res.json({ success: true, data: await eventTemplates.listEventTemplates(tenant) });
  } catch (error) {
    logger.error('[WA Cloud] event-templates:', error);
    res.status(500).json({ success: false, message: 'Error al obtener las plantillas por mensaje' });
  }
};

const setEventTemplate = async (req, res) => {
  try {
    const tenant = await Tenant.findByPk(req.tenant_id);
    const data = await eventTemplates.setEventTemplate(tenant, req.params.event, req.body || {});
    res.json({ success: true, data });
  } catch (error) {
    if (!error.status) logger.error('[WA Cloud] set event-template:', error);
    res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Error al guardar la plantilla' });
  }
};

const packError = (res, error, fallback) => {
  const meta = error.response?.data?.error;
  if (!error.status) logger.error(`[WA Cloud] ${fallback}:`, meta || error.message);
  if (error.response?.status === 401 || meta?.code === 190) {
    return res.status(400).json({ success: false, message: 'Meta rechazó el token de WhatsApp (venció o no es válido). Reconecta WhatsApp.' });
  }
  res.status(error.status || 500).json({ success: false, message: meta?.error_user_msg || meta?.message || error.message || fallback });
};

/** Plantillas de Pitbox: estado (sincroniza con Meta y asigna las aprobadas). */
const getTemplatePack = async (req, res) => {
  try {
    const tenant = await Tenant.findByPk(req.tenant_id);
    res.json({ success: true, data: await templatePack.refreshPack(tenant) });
  } catch (error) {
    packError(res, error, 'Error al consultar las plantillas de Pitbox');
  }
};

const templateEditor = require('../../services/waTemplateEditor');

/**
 * Plantilla propia desde el editor: multipart con `data` (JSON del formulario)
 * y `header_image` opcional. Queda En revisión en Meta.
 */
const createTemplate = async (req, res) => {
  try {
    let input;
    try {
      input = typeof req.body?.data === 'string' ? JSON.parse(req.body.data) : (req.body || {});
    } catch {
      return res.status(400).json({ success: false, message: 'Formulario de plantilla inválido' });
    }
    const tenant = await Tenant.findByPk(req.tenant_id);
    const data = await templateEditor.createCustomTemplate(tenant, input, req.file || null);
    res.status(201).json({ success: true, data });
  } catch (error) {
    packError(res, error, 'Error al crear la plantilla');
  }
};

const deleteTemplate = async (req, res) => {
  try {
    const tenant = await Tenant.findByPk(req.tenant_id);
    res.json({ success: true, data: await templateEditor.deleteCustomTemplate(tenant, req.params.name) });
  } catch (error) {
    packError(res, error, 'Error al eliminar la plantilla');
  }
};

/** Crea en Meta las plantillas de Pitbox que le faltan a la empresa. */
const createTemplatePack = async (req, res) => {
  try {
    const tenant = await Tenant.findByPk(req.tenant_id);
    res.json({ success: true, data: await templatePack.createPack(tenant) });
  } catch (error) {
    packError(res, error, 'Error al crear las plantillas de Pitbox');
  }
};

const createReminder = async (req, res) => {
  try {
    const {
      customer_id: customerId,
      phone,
      template_name: templateName,
      language,
      components,
      scheduled_at: scheduledAt,
    } = req.body || {};
    const data = await waOps.createReminderJob({
      tenantId: req.tenant_id,
      customerId,
      phone,
      templateName,
      language,
      components,
      scheduledAt,
      userId: req.user.id,
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      message: error.message || 'Error al crear recordatorio',
    });
  }
};

const listReminders = async (req, res) => {
  try {
    const { WaReminderJob } = require('../../models');
    const where = { tenant_id: req.tenant_id };
    if (req.query.status) where.status = req.query.status;
    const data = await WaReminderJob.findAll({
      where,
      order: [['scheduled_at', 'ASC']],
      limit: 100,
    });
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error al listar recordatorios' });
  }
};

const createCampaign = async (req, res) => {
  try {
    const {
      name,
      template_name: templateName,
      language,
      audience_filter: audienceFilter,
      start,
    } = req.body || {};
    const data = await waOps.createCampaign({
      tenantId: req.tenant_id,
      name,
      templateName,
      language,
      audienceFilter: audienceFilter || {},
      userId: req.user.id,
      start: !!start,
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      message: error.message || 'Error al crear campaña',
    });
  }
};

const listCampaigns = async (req, res) => {
  try {
    const { WaCampaign } = require('../../models');
    const data = await WaCampaign.findAll({
      where: { tenant_id: req.tenant_id },
      order: [['created_at', 'DESC']],
      limit: 50,
    });
    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error al listar campañas' });
  }
};

const startCampaign = async (req, res) => {
  try {
    const data = await waOps.startCampaign(req.tenant_id, req.params.id);
    res.json({ success: true, data });
  } catch (error) {
    res.status(error.status || 500).json({
      success: false,
      message: error.message || 'Error al iniciar campaña',
    });
  }
};

const suggestReply = async (req, res) => {
  try {
    const conv = await loadAccessibleConversation(req, req.params.id);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });

    const recent = await WaMessage.findAll({
      where: { conversation_id: conv.id, tenant_id: req.tenant_id },
      order: [['created_at', 'DESC']],
      limit: 12,
    });
    const transcript = recent.reverse().map((m) => {
      const who = m.direction === 'in' ? 'Cliente' : 'Asesor';
      return `${who}: ${m.body || `[${m.type}]`}`;
    }).join('\n');

    const aiClient = require('../../services/ai/aiClient');
    const companyHint = req.tenant?.company_name || 'el negocio';
    const result = await aiClient.chatCompletion([
      {
        role: 'system',
        content: `Eres un asesor comercial de ${companyHint} en Colombia. Sugiere UNA respuesta corta y profesional para WhatsApp (máx 500 caracteres). Solo el texto del mensaje, sin comillas ni explicación.`,
      },
      {
        role: 'user',
        content: `Conversación reciente:\n${transcript || '(sin mensajes)'}\n\nSugiere la siguiente respuesta del asesor.`,
      },
    ]);

    const suggestion = (result?.content || '').trim();
    res.json({ success: true, data: { suggestion } });
  } catch (error) {
    logger.error('[WA Cloud] suggest:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'No se pudo generar sugerencia',
    });
  }
};

const summarizeConversation = async (req, res) => {
  try {
    const conv = await loadAccessibleConversation(req, req.params.id);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });

    const recent = await WaMessage.findAll({
      where: { conversation_id: conv.id, tenant_id: req.tenant_id },
      order: [['created_at', 'DESC']],
      limit: 40,
    });
    const transcript = recent.reverse().map((m) => {
      const who = m.direction === 'in' ? 'Cliente' : 'Asesor';
      return `${who}: ${m.body || `[${m.type}]`}`;
    }).join('\n');

    const aiClient = require('../../services/ai/aiClient');
    const result = await aiClient.chatCompletion([
      {
        role: 'system',
        content: 'Resume en 3-5 viñetas cortas una conversación de WhatsApp comercial (español Colombia). Incluye intención del cliente y próximo paso sugerido.',
      },
      { role: 'user', content: transcript || '(vacía)' },
    ]);

    res.json({ success: true, data: { summary: (result?.content || '').trim() } });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || 'No se pudo resumir',
    });
  }
};


const setDemoMode = async (req, res) => {
  try {
    if (!['admin', 'manager', 'super_admin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: 'Solo admin puede activar el modo demo' });
    }
    const enabled = req.body?.enabled !== false;
    const data = await waCloud.setDemoMode(req.tenant_id, enabled);
    res.json({
      success: true,
      message: enabled
        ? 'Modo demo activo: el inbox funciona sin Meta (ideal para demos comerciales)'
        : 'Modo demo desactivado',
      data,
    });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
};

const simulateInbound = async (req, res) => {
  try {
    const { phone, name, body, type, media_url: mediaUrl, conversation_id: conversationId } = req.body || {};
    let targetPhone = phone;
    let targetName = name;
    if (conversationId) {
      const conv = await loadAccessibleConversation(req, conversationId);
      if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });
      targetPhone = conv.wa_contact_phone;
      targetName = conv.wa_contact_name || name;
    }
    if (!targetPhone || !body) {
      return res.status(400).json({ success: false, message: 'phone/conversation_id y body son requeridos' });
    }
    const data = await waCloud.simulateInboundDemo({
      tenantId: req.tenant_id,
      phone: targetPhone,
      name: targetName,
      body,
      type: type || 'text',
      mediaUrl: mediaUrl || null,
    });
    res.json({ success: true, data });
  } catch (error) {
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
};

const updateConversationMeta = async (req, res) => {
  try {
    const conv = await loadAccessibleConversation(req, req.params.id);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });

    const {
      is_pinned,
      priority,
      follow_up_at,
      marks,
      internal_note,
      status,
    } = req.body || {};

    const patch = {};
    if (is_pinned !== undefined) patch.is_pinned = !!is_pinned;
    if (priority !== undefined) patch.priority = priority;
    if (follow_up_at !== undefined) patch.follow_up_at = follow_up_at || null;
    if (marks !== undefined) patch.marks = Array.isArray(marks) ? marks : [];
    if (internal_note !== undefined) patch.internal_note = internal_note;
    if (status !== undefined) patch.status = status;

    await conv.update(patch);
    const fresh = await loadAccessibleConversation(req, conv.id);
    try {
      const { emitWaTenant } = require('../../services/whatsappNotifications.socket');
      emitWaTenant(req.tenant_id, 'wa:conversation-updated', { conversation: fresh });
    } catch (_) {}
    res.json({ success: true, data: fresh });
  } catch (error) {
    logger.error('[WA Cloud] update meta:', error);
    res.status(500).json({ success: false, message: 'Error al actualizar conversación' });
  }
};

const getWorkspacePrefs = async (req, res) => {
  try {
    const dbUser = await User.findByPk(req.user.id, { attributes: ['id', 'wa_workspace_prefs'] });
    const prefs = mergePrefs(dbUser?.wa_workspace_prefs);
    res.json({ success: true, data: { prefs, mark_options: MARK_OPTIONS } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error al leer preferencias' });
  }
};

const updateWorkspacePrefs = async (req, res) => {
  try {
    const dbUser = await User.findByPk(req.user.id, { attributes: ['id', 'wa_workspace_prefs'] });
    const next = mergePrefs({ ...(dbUser?.wa_workspace_prefs || {}), ...(req.body?.prefs || req.body || {}) });
    await User.update({ wa_workspace_prefs: next }, { where: { id: req.user.id } });
    res.json({ success: true, data: { prefs: next, mark_options: MARK_OPTIONS } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error al guardar preferencias' });
  }
};


const sendConversationMedia = async (req, res) => {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, message: 'Archivo requerido (campo file)' });
    }

    const conv = await loadAccessibleConversation(req, req.params.id);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });

    if (!canManageAllAssignments(req.user.role)) {
      if (conv.assigned_user_id && conv.assigned_user_id !== req.user.id) {
        return res.status(403).json({ success: false, message: 'No puedes responder esta conversación' });
      }
      if (!conv.assigned_user_id) {
        await conv.update({ assigned_user_id: req.user.id });
      }
    }

    const { guessWaType } = require('../../middleware/uploadWhatsAppMedia');
    const type = req.body?.type || guessWaType(file.mimetype, file.originalname);
    const caption = (req.body?.caption || req.body?.body || '').trim() || null;

    const data = await waCloud.sendMediaFromTenant({
      tenantId: req.tenant_id,
      to: conv.wa_contact_phone,
      type,
      fileBuffer: file.buffer,
      mimeType: file.mimetype,
      filename: file.originalname,
      caption,
      userId: req.user.id,
      source: 'api',
    });
    require('../../services/ai/nexaWhatsApp').pauseForHuman(req.tenant_id, conv.id);

    res.json({ success: true, data });
  } catch (error) {
    logger.error('[WA Cloud] send media:', error.response?.data || error.message);
    // Meta suele dar un mensaje genérico ("Invalid parameter"); el detalle va en error_user_msg / error_data.
    const metaErr = error.response?.data?.error;
    const metaMsg = metaErr
      ? `WhatsApp rechazó el archivo: ${metaErr.error_user_msg || metaErr.error_data?.details || metaErr.message}`
      : null;
    res.status(error.status || (metaErr ? 400 : 500)).json({
      success: false,
      message: metaMsg || error.message || 'Error al enviar archivo',
    });
  }
};

/**
 * POST /whatsapp-cloud/conversations/:id/customer — liga el chat a un cliente.
 * Body: { customer_id } (uno que ya existe) o { new_customer: {...} } (alta
 * rápida: si la cédula/NIT ya está registrada, se usa ese cliente, igual que
 * en la OT rápida). El celular del chat se guarda en el cliente nuevo.
 */
async function linkConversationCustomer(req, res) {
  try {
    const conv = await loadAccessibleConversation(req, req.params.id);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });
    const { customer_id: customerId, new_customer: nc } = req.body || {};
    let customer = null;
    if (customerId) {
      customer = await Customer.findOne({ where: { id: customerId, tenant_id: req.tenant_id } });
      if (!customer) return res.status(404).json({ success: false, message: 'Cliente no encontrado' });
    } else if (nc && typeof nc === 'object') {
      if (!String(nc.first_name || '').trim()) return res.status(400).json({ success: false, message: 'El nombre del cliente es obligatorio' });
      const taxId = String(nc.tax_id || '').replace(/[^0-9A-Za-z]/g, '') || null;
      if (taxId) customer = await Customer.findOne({ where: { tenant_id: req.tenant_id, tax_id: taxId } });
      if (!customer) {
        const digits = String(conv.wa_contact_phone || '').replace(/\D/g, '');
        const local = /^57\d{10}$/.test(digits) ? digits.slice(2) : digits;
        const customersCtrl = require('../sales/customers.controller');
        const { callControllerAsTool } = require('../../services/ai/callControllerAsTool');
        const created = await callControllerAsTool(customersCtrl.create, req, {
          body: {
            customer_type: nc.customer_type || 'individual',
            first_name: String(nc.first_name).trim(),
            last_name: String(nc.last_name || '').trim(),
            business_name: nc.business_name || undefined,
            document_type: nc.document_type || '13',
            tax_id: taxId || undefined,
            email: String(nc.email || '').trim() || undefined,
            mobile: local,
            mobile_country_code: /^57\d{10}$/.test(digits) ? '57' : undefined,
            phone: local,
          },
        });
        customer = created?.data;
      }
    } else {
      return res.status(400).json({ success: false, message: 'Indica el cliente' });
    }
    await conv.update({ customer_id: customer.id });
    const fresh = await loadAccessibleConversation(req, conv.id);
    try {
      const { emitWaTenant } = require('../../services/whatsappNotifications.socket');
      emitWaTenant(req.tenant_id, 'wa:conversation-updated', { conversation: fresh });
    } catch (_) {}
    res.json({ success: true, data: fresh });
  } catch (error) {
    if (error.statusCode && error.payload) return res.status(error.statusCode).json(error.payload);
    packError(res, error, 'No se pudo guardar el cliente');
  }
}

/** GET/PUT /whatsapp-cloud/nexa — Nexa atendiendo a los clientes por WhatsApp. */
async function getNexaSettings(req, res) {
  try {
    res.json({ success: true, data: await require('../../services/ai/nexaWhatsApp').getSettings(req.tenant_id) });
  } catch (error) {
    packError(res, error, 'No se pudo consultar la configuración de Nexa');
  }
}

async function saveNexaSettings(req, res) {
  try {
    res.json({ success: true, data: await require('../../services/ai/nexaWhatsApp').saveSettings(req.tenant_id, req.body || {}) });
  } catch (error) {
    packError(res, error, 'No se pudo guardar la configuración de Nexa');
  }
}

/** POST /whatsapp-cloud/conversations/:id/nexa { action: on | off | resume } */
async function setConversationNexa(req, res) {
  try {
    const conv = await loadAccessibleConversation(req, req.params.id);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversación no encontrada' });
    await require('../../services/ai/nexaWhatsApp').setConversationAi(req.tenant_id, conv, req.body?.action);
    res.json({ success: true, data: await loadAccessibleConversation(req, conv.id) });
  } catch (error) {
    packError(res, error, 'No se pudo cambiar Nexa en esta conversación');
  }
}

/** GET/PUT /whatsapp-cloud/auto-send — enviar facturas y remisiones al emitirlas. */
async function getAutoSend(req, res) {
  try {
    const tenant = await Tenant.findByPk(req.tenant_id, { attributes: ['id', 'business_config'] });
    res.json({ success: true, data: { enabled: tenant?.business_config?.whatsapp_auto_send_documents === true } });
  } catch (error) {
    packError(res, error, 'No se pudo consultar el envío automático');
  }
}

async function setAutoSend(req, res) {
  try {
    const tenant = await Tenant.findByPk(req.tenant_id);
    const enabled = req.body?.enabled === true;
    await tenant.update({ business_config: { ...(tenant.business_config || {}), whatsapp_auto_send_documents: enabled } });
    res.json({ success: true, data: { enabled } });
  } catch (error) {
    packError(res, error, 'No se pudo guardar el envío automático');
  }
}

/**
 * GET /whatsapp-cloud/usage?month=YYYY-MM — mensajes que Meta cobró este mes.
 * El valor solo se muestra si Pitbox le cobra el consumo a la empresa
 * (ligada a su cliente en la empresa que factura).
 */
async function getUsage(req, res) {
  try {
    const waUsage = require('../../services/billing/waUsage.service');
    const tenant = await Tenant.findByPk(req.tenant_id, { attributes: ['id', 'billing_customer_id'] });
    const usage = await waUsage.monthUsage(req.tenant_id, req.query.month || undefined);
    const charged = !!tenant?.billing_customer_id;
    res.json({
      success: true,
      data: {
        month: usage.month,
        messages: usage.messages,
        billed_messages: usage.billed_messages,
        charged,
        total: charged ? usage.total : null,
        lines: usage.lines.map((l) => (charged ? l : { category: l.category, label: l.label, messages: l.messages })),
      },
    });
  } catch (error) {
    packError(res, error, 'No se pudo consultar el consumo de WhatsApp');
  }
}

module.exports = {
  getWhatsAppStatus,
  completeEmbeddedSignup,
  connectWithToken,
  setWebhookVerifyToken,
  disconnect,
  sendTemplate,
  sendText,
  listConversations,
  getConversation,
  listMessages,
  sendConversationText,
  sendConversationMedia,
  markRead,
  assignConversation,
  syncTemplates,
  listTemplates,
  listEventTemplates,
  setEventTemplate,
  getTemplatePack,
  createTemplatePack,
  createTemplate,
  getUsage,
  getAutoSend,
  setAutoSend,
  deleteTemplate,
  createReminder,
  listReminders,
  createCampaign,
  listCampaigns,
  startCampaign,
  suggestReply,
  summarizeConversation,
  getNexaSettings,
  saveNexaSettings,
  setConversationNexa,
  linkConversationCustomer,
  setDemoMode,
  simulateInbound,
  updateConversationMeta,
  getWorkspacePrefs,
  updateWorkspacePrefs,
};
