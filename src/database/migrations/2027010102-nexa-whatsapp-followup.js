'use strict';

// Nexa como agente de ventas por WhatsApp: seguimiento automático.
//   wa_conversations.ai_followup_at  cuándo Nexa le escribió al cliente que
//   dejó de responder (uno por cada silencio: se vuelve a permitir cuando el
//   cliente escribe otra vez).
// Sin calificar con esquema: corre con el search_path de cada tenant;
// to_regclass porque también corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('wa_conversations') IS NOT NULL THEN
          ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS ai_followup_at TIMESTAMPTZ;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      ALTER TABLE IF EXISTS wa_conversations DROP COLUMN IF EXISTS ai_followup_at;
    `);
  },
};
