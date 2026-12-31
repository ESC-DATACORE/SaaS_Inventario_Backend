'use strict';

// Descuento por línea en la OT (antes solo había descuento general).
//   discount_percentage: % sobre cantidad × precio unitario.
//   discount_amount:     valor descontado, sobre el mismo precio (con IVA si
//                        el producto tiene el precio con IVA incluido), igual
//                        que sale_items. subtotal y total ya quedan netos.
// Sin calificar con esquema: corre con el search_path de cada tenant;
// to_regclass porque también corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_order_items') IS NOT NULL THEN
          ALTER TABLE work_order_items ADD COLUMN IF NOT EXISTS discount_percentage DECIMAL(5,2) NOT NULL DEFAULT 0;
          ALTER TABLE work_order_items ADD COLUMN IF NOT EXISTS discount_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      ALTER TABLE IF EXISTS work_order_items DROP COLUMN IF EXISTS discount_percentage;
      ALTER TABLE IF EXISTS work_order_items DROP COLUMN IF EXISTS discount_amount;
    `);
  },
};
