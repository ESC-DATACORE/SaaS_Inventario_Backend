'use strict';

// Corrección y anulación de recibos de caja por el administrador
// (services/finance/receiptCorrection.service.js): el recibo conserva su
// número y guarda aquí cada cambio.
//
//   receipts.correction_history  [{ at, user_id, action: 'edit'|'void', reason,
//                                   before: { amount, method, bank_account_id, cash_box_id },
//                                   after:  { ... } | null, closed_session }]
//
// Sin calificar con esquema (corre por tenant); to_regclass porque también
// corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('receipts') IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                           WHERE table_schema = current_schema() AND table_name = 'receipts' AND column_name = 'correction_history') THEN
          ALTER TABLE receipts ADD COLUMN correction_history JSONB NOT NULL DEFAULT '[]'::jsonb;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('receipts') IS NOT NULL THEN
          ALTER TABLE receipts DROP COLUMN IF EXISTS correction_history;
        END IF;
      END $$;
    `);
  },
};
