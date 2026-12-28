'use strict';

// Calendario tributario: aviso también por WhatsApp (sale por la línea de la
// empresa que factura el servicio, con la plantilla del evento
// tax_calendar_reminder).
//   whatsapp_enabled  la empresa recibe el aviso por WhatsApp
//   extra_phones      celulares adicionales (además de admin y contador)
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('tax_calendar_settings') IS NOT NULL THEN
          ALTER TABLE tax_calendar_settings ADD COLUMN IF NOT EXISTS whatsapp_enabled BOOLEAN NOT NULL DEFAULT TRUE;
          ALTER TABLE tax_calendar_settings ADD COLUMN IF NOT EXISTS extra_phones TEXT[] NOT NULL DEFAULT '{}';
        END IF;
      END $$;
    `);
  },
  down: async () => {},
};
