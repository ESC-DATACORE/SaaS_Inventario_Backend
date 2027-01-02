'use strict';

// Nexa atendiendo clientes por WhatsApp (ver services/ai/nexaWhatsApp).
// Columnas de control por conversación (ai_enabled ya existía, sin uso):
//   ai_paused_until  Nexa no responde hasta esa hora (escribió un asesor o el
//                    cliente pidió una persona).
//   ai_pause_reason  human | handoff | limit
//   ai_lock_until    una sola respuesta a la vez por conversación (dos réplicas).
//   ai_billed_day    último día (Colombia) que la conversación se contó para
//                    el cobro: una conversación por cliente al día.
//   ai_replies_day / ai_replies_count  respuestas de Nexa en el día (tope).
// El consumo va a public.wa_usage_daily con category = 'nexa' (ya existe).
// Sin calificar con esquema: corre con el search_path de cada tenant;
// to_regclass porque también corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('wa_conversations') IS NOT NULL THEN
          ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS ai_paused_until TIMESTAMPTZ;
          ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS ai_pause_reason VARCHAR(20);
          ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS ai_lock_until TIMESTAMPTZ;
          ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS ai_billed_day DATE;
          ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS ai_replies_day DATE;
          ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS ai_replies_count INTEGER NOT NULL DEFAULT 0;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      ALTER TABLE IF EXISTS wa_conversations
        DROP COLUMN IF EXISTS ai_paused_until,
        DROP COLUMN IF EXISTS ai_pause_reason,
        DROP COLUMN IF EXISTS ai_lock_until,
        DROP COLUMN IF EXISTS ai_billed_day,
        DROP COLUMN IF EXISTS ai_replies_day,
        DROP COLUMN IF EXISTS ai_replies_count;
    `);
  },
};
