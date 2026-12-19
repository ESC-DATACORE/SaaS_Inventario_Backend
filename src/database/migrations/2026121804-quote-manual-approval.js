'use strict';

// Aprobación de cotización registrada por el operador (el cliente aprobó en
// persona, por teléfono, WhatsApp...). La ronda queda igual que si el cliente
// hubiera respondido por el enlace, más: por qué medio, nota, y qué usuario la
// registró. approval_channel NULL = la respondió el cliente por el enlace.
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_order_quote_requests') IS NOT NULL THEN
          ALTER TABLE work_order_quote_requests ADD COLUMN IF NOT EXISTS approval_channel VARCHAR(20);
          ALTER TABLE work_order_quote_requests ADD COLUMN IF NOT EXISTS approval_notes TEXT;
          ALTER TABLE work_order_quote_requests ADD COLUMN IF NOT EXISTS registered_by UUID;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      ALTER TABLE IF EXISTS work_order_quote_requests
        DROP COLUMN IF EXISTS approval_channel,
        DROP COLUMN IF EXISTS approval_notes,
        DROP COLUMN IF EXISTS registered_by
    `);
  },
};
