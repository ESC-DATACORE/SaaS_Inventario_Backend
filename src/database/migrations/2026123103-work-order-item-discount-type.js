'use strict';

// Descuento por línea en la OT en porcentaje o en valor: discount_type dice
// cuál escribió el usuario, para conservarlo al cambiar cantidad o precio
// (un descuento de $10.000 sigue siendo de $10.000).
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_order_items') IS NOT NULL THEN
          ALTER TABLE work_order_items ADD COLUMN IF NOT EXISTS discount_type VARCHAR(10) NOT NULL DEFAULT 'percentage';
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`ALTER TABLE IF EXISTS work_order_items DROP COLUMN IF EXISTS discount_type`);
  },
};
