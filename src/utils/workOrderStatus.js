// backend/src/utils/workOrderStatus.js
// Grupos de estados de la OT. Flujo:
//   recibido → en_proceso ⇄ en_espera → listo → por_retirar → entregado
//
// 'por_retirar' = la OT ya tiene factura o remisión, pero el vehículo sigue en
// el taller (bodegaje). Para lo comercial (ingresos, comisiones, historial de
// servicio, stock en proceso) equivale a 'entregado'; para la ocupación del
// taller sigue ocupando espacio.
//
// Fechas: closed_at = cierre comercial (documento generado, o entrega si se
// entregó sin documento); delivered_at = retiro real del vehículo. Las OT
// anteriores a 2026-12-17 no tienen closed_at: se usa delivered_at.
const CLOSED_STATUSES = ['por_retirar', 'entregado'];
const IN_PROGRESS_STATUSES = ['recibido', 'en_proceso', 'en_espera'];
// Con el vehículo dentro del taller: los que cuentan para la ocupación.
const IN_SHOP_STATUSES = [...IN_PROGRESS_STATUSES, 'listo', 'por_retirar'];
// Trabajo terminado: no se edita (un administrador debe reversar).
const FINISHED_STATUSES = ['listo', ...CLOSED_STATUSES];
const LOCKED_STATUSES = [...FINISHED_STATUSES, 'cancelado'];
const ALL_STATUSES = [...IN_SHOP_STATUSES, 'entregado', 'cancelado'];

const isClosed = (status) => CLOSED_STATUSES.includes(status);

// Para SQL crudo: "wo.status IN (...)" y la fecha de cierre de `wo`.
const CLOSED_SQL = CLOSED_STATUSES.map((s) => `'${s}'`).join(', ');
const closedAtSql = (alias) => `COALESCE(${alias}.closed_at, ${alias}.delivered_at)`;

module.exports = {
  CLOSED_STATUSES, IN_PROGRESS_STATUSES, IN_SHOP_STATUSES, FINISHED_STATUSES,
  LOCKED_STATUSES, ALL_STATUSES, CLOSED_SQL, closedAtSql, isClosed,
};
