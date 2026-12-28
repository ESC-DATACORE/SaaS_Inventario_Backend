// Estado de aprobación de las líneas de una OT para los formatos impresos
// (PDF de la OT y orden de servicio): el cliente ve el servicio completo,
// qué está aprobado y qué no, antes de aprobar. Los totales de la OT
// (total_amount) siguen contando solo lo aprobado -- ver calcTotals en
// workOrders.controller.js.

const itemApproval = (item) => item?.approval_status || 'aprobado';

const APPROVAL_LABEL = { aprobado: 'Sí', pendiente: 'Pend.', rechazado: 'No' };

// Estado de un grupo de líneas (combo "solo nombre y total"): si todas
// comparten estado, ese; si no, pendiente.
function groupApproval(items) {
  const set = new Set((items || []).map(itemApproval));
  return set.size === 1 ? [...set][0] : 'pendiente';
}

// Sumas por estado. `service` es el total del servicio completo (todas las
// líneas, menos el descuento general, que se aplica sobre lo aprobado), así
// service = approved + pending + rejected.
function approvalSummary(order) {
  const items = order?.items || [];
  const sum = (status) => items
    .filter((i) => itemApproval(i) === status)
    .reduce((s, i) => s + parseFloat(i.total || 0), 0);
  const pending = sum('pendiente');
  const rejected = sum('rechazado');
  const approved = parseFloat(order?.total_amount || 0);
  return {
    hasNonApproved: items.some((i) => itemApproval(i) !== 'aprobado'),
    approved,
    pending,
    rejected,
    service: approved + pending + rejected,
  };
}

module.exports = { itemApproval, groupApproval, approvalSummary, APPROVAL_LABEL };
