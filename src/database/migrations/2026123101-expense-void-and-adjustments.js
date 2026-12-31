'use strict';

// Gastos: anulación y notas de ajuste del Documento Soporte.
//
// por tenant (to_regclass: también corre en `public`):
//   expenses.status          active | voided. Un gasto anulado no cuenta en
//                            totales, cuentas por pagar, caja ni informes; se
//                            conserva para la trazabilidad (número, DS, notas).
//   expenses.voided_at / voided_by / void_reason
//   expenses.adjusted_amount neto de las Notas de Ajuste ACEPTADAS de su
//                            Documento Soporte: crédito resta, débito suma.
//                            Antes la nota era solo fiscal y el gasto seguía
//                            sumando por el valor original.
//
// Backfill de adjusted_amount con las notas ya aceptadas (solo el dato del
// gasto; los asientos de esas notas no se generan aquí: no se reescribe
// contabilidad desde una migración).
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('expenses') IS NOT NULL THEN
          ALTER TABLE expenses ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'active';
          ALTER TABLE expenses ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ NULL;
          ALTER TABLE expenses ADD COLUMN IF NOT EXISTS voided_by UUID NULL;
          ALTER TABLE expenses ADD COLUMN IF NOT EXISTS void_reason TEXT NULL;
          ALTER TABLE expenses ADD COLUMN IF NOT EXISTS adjusted_amount NUMERIC(15,2) NOT NULL DEFAULT 0;
          CREATE INDEX IF NOT EXISTS expenses_tenant_status ON expenses (tenant_id, status);
        END IF;
        IF to_regclass('expenses') IS NOT NULL
           AND to_regclass('support_documents') IS NOT NULL
           AND to_regclass('support_document_adjustments') IS NOT NULL THEN
          UPDATE expenses e SET adjusted_amount = x.net
          FROM (
            SELECT sd.expense_id,
                   SUM(CASE WHEN a.adjustment_type = 'credit' THEN a.total_amount ELSE -a.total_amount END) AS net
            FROM support_document_adjustments a
            JOIN support_documents sd ON sd.id = a.support_document_id
            WHERE sd.expense_id IS NOT NULL AND a.dian_status = 'accepted'
            GROUP BY sd.expense_id
          ) x
          WHERE x.expense_id = e.id;
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('expenses') IS NOT NULL THEN
          DROP INDEX IF EXISTS expenses_tenant_status;
          ALTER TABLE expenses DROP COLUMN IF EXISTS adjusted_amount;
          ALTER TABLE expenses DROP COLUMN IF EXISTS void_reason;
          ALTER TABLE expenses DROP COLUMN IF EXISTS voided_by;
          ALTER TABLE expenses DROP COLUMN IF EXISTS voided_at;
          ALTER TABLE expenses DROP COLUMN IF EXISTS status;
        END IF;
      END $$;
    `);
  },
};
