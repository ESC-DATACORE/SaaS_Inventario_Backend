'use strict';

// Plantillas de WhatsApp creadas desde Pitbox (editor en Configuración → WhatsApp):
// - rejected_reason: motivo con que Meta rechazó la plantilla (llega al sincronizar).
// - header_media_url: imagen pública del encabezado. Meta exige mandarla en cada
//   envío de una plantilla con imagen; Pitbox la agrega sola (whatsappCloud.service).
//
// Sin calificar con esquema (corre por tenant); to_regclass porque también
// corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('wa_templates') IS NOT NULL THEN
          ALTER TABLE wa_templates ADD COLUMN IF NOT EXISTS rejected_reason TEXT;
          ALTER TABLE wa_templates ADD COLUMN IF NOT EXISTS header_media_url TEXT;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('wa_templates') IS NOT NULL THEN
          ALTER TABLE wa_templates DROP COLUMN IF EXISTS header_media_url;
          ALTER TABLE wa_templates DROP COLUMN IF EXISTS rejected_reason;
        END IF;
      END $$;
    `);
  },
};
