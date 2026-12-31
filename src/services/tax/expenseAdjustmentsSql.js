// backend/src/services/tax/expenseAdjustmentsSql.js
//
// Notas de Ajuste ACEPTADAS sobre el Documento Soporte de un gasto, con signo
// para sumarlas a los gastos: crédito resta (negativo), débito suma.
// Fiscalmente la nota cuenta en el período en que la DIAN la aceptó (día
// colombiano), no en el del gasto original.
//
// Columnas: expense_id, supplier_id, category, day, net (base), iva.
// Excluye gastos anulados (su gasto ya no cuenta) y fletes de compras.
//
// Uso: FROM (${expenseAdjustmentsSql(schema)}) adj — requiere :tenantId, y
// :from/:to si withRange (nombres configurables).

'use strict';

function expenseAdjustmentsSql(schema, { withRange = true, fromParam = 'from', toParam = 'to' } = {}) {
  const day = `(COALESCE(a.dian_accepted_at, a.created_at) AT TIME ZONE 'America/Bogota')::date`;
  const sign = `CASE WHEN a.adjustment_type = 'credit' THEN -1 ELSE 1 END`;
  return `
    SELECT e.id AS expense_id, e.supplier_id, e.category, ${day} AS day,
           ${sign} * COALESCE(a.subtotal, 0) AS net,
           ${sign} * COALESCE(a.tax_amount, 0) AS iva
      FROM "${schema}".support_document_adjustments a
      JOIN "${schema}".support_documents sd ON sd.id = a.support_document_id
      JOIN "${schema}".expenses e ON e.id = sd.expense_id
     WHERE a.tenant_id = :tenantId
       AND a.dian_status = 'accepted'
       AND e.status = 'active'
       AND e.purchase_id IS NULL
       ${withRange ? `AND ${day} BETWEEN :${fromParam} AND :${toParam}` : ''}`;
}

module.exports = { expenseAdjustmentsSql };
