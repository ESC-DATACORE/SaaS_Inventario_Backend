/**
 * Socket.io namespace para la pantalla de taller (mapa de ocupación).
 *
 * Dos formas de conectarse:
 *   - auth.displayToken: el TV de la sede (/pantalla-taller/:token), sin
 *     login. Entra solo a la sala de SU sede.
 *   - auth.token (JWT): la vista interna /workshop/board. Elige la sede con
 *     'board:subscribe' { branchId }; la sala lleva el tenant del JWT, así que
 *     conocer el id de una sede de otro tenant no basta para escuchar.
 *
 * Solo se emite 'board:changed' { kind, work_order_id, order_number, status }
 * y el cliente vuelve a pedir el tablero: así nunca viajan por el socket
 * datos que el endpoint no mostraría.
 */

let boardNsp = null;

const boardRoom = (tenantId, branchId) => `tenant:${tenantId}:board:${branchId}`;

// Misma regla que branchMiddleware: super_admin y admin sin sedes asignadas
// ven cualquier sede; los demás, solo las suyas (user_branches vive en el
// schema del tenant, de ahí el runWithTenantSchema).
async function canUseBranch(user, branchId) {
  if (!user?.tenant_id) return false;
  if (user.role === 'super_admin') return true;
  const { Tenant } = require('../models');
  const { runWithTenantSchema } = require('../config/tenantContext');
  const { getUserBranches } = require('./requestCache');
  const tenant = await Tenant.findByPk(user.tenant_id, { attributes: ['id', 'schema_name'] });
  if (!tenant) return false;
  const load = () => getUserBranches(user.tenant_id, user.id);
  const assigned = tenant.schema_name ? await runWithTenantSchema(tenant.schema_name, load) : await load();
  if (user.role === 'admin' && assigned.length === 0) return true;
  return assigned.some((ub) => ub.branch_id === branchId);
}

function initWorkshopBoardNotifications(io) {
  const nsp = io.of('/workshop-board');

  nsp.use(async (socket, next) => {
    const { token, displayToken } = socket.handshake.auth || {};
    try {
      if (displayToken) {
        const { resolveDisplayToken } = require('./workshop/workshopBoard.service');
        const resolved = await resolveDisplayToken(displayToken);
        if (!resolved) return next(new Error('Enlace de pantalla inválido'));
        socket.data.display = resolved;
        return next();
      }
      if (!token) return next(new Error('Token requerido'));
      const jwt = require('jsonwebtoken');
      socket.user = jwt.verify(token, process.env.JWT_SECRET);
      return next();
    } catch {
      return next(new Error('Token inválido'));
    }
  });

  nsp.on('connection', (socket) => {
    const display = socket.data.display;
    if (display) {
      socket.join(boardRoom(display.tenantId, display.branchId));
      return;
    }
    const tenantId = socket.user?.tenant_id;
    if (!tenantId) return;
    let current = null;
    socket.on('board:subscribe', async ({ branchId } = {}) => {
      if (current) socket.leave(current);
      current = null;
      // Solo una sede que el usuario puede operar (gerente y demás roles: sus
      // sedes asignadas; admin sin sedes asignadas: todas).
      if (!branchId || !(await canUseBranch(socket.user, branchId).catch(() => false))) return;
      current = boardRoom(tenantId, branchId);
      socket.join(current);
    });
  });

  boardNsp = nsp;
  console.log('[WS] Namespace /workshop-board registrado');
}

function emitBoardEvent(tenantId, branchId, data) {
  if (!boardNsp || !tenantId || !branchId) return;
  boardNsp.to(boardRoom(tenantId, branchId)).emit('board:changed', data);
}

// Al revocar o regenerar el enlace: los TV conectados con el token viejo se
// desconectan (los de la vista interna, con JWT, siguen).
async function disconnectDisplays(tenantId, branchId) {
  if (!boardNsp) return;
  boardNsp.to(boardRoom(tenantId, branchId)).emit('board:revoked', {});
  try {
    const sockets = await boardNsp.in(boardRoom(tenantId, branchId)).fetchSockets();
    sockets.filter((s) => s.data?.display).forEach((s) => s.disconnect(true));
  } catch { /* con el adapter de Redis fetchSockets puede fallar; el evento ya avisó */ }
}

module.exports = { initWorkshopBoardNotifications, emitBoardEvent, disconnectDisplays };
