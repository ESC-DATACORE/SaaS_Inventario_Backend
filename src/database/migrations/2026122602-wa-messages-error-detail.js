'use strict';

// Motivo con que Meta marcó fallido un mensaje (webhook de estados, errors[]).
// Se muestra en el chat bajo el mensaje fallido.
// Sin calificar con esquema (corre por tenant); to_regclass porque también
// corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('wa_messages') IS NOT NULL THEN
          ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS error_detail TEXT;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('wa_messages') IS NOT NULL THEN
          ALTER TABLE wa_messages DROP COLUMN IF EXISTS error_detail;
        END IF;
      END $$;
    `);
  },
};
