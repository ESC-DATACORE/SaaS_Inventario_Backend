'use strict';

// Ajustes de inventario: quién y cuándo se confirmó/canceló (antes solo quedaba
// el creador y updated_at). NULL en los ajustes anteriores: el detalle muestra
// updated_at como respaldo. Sin calificar con esquema: corre por tenant.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('inventory_adjustments') IS NOT NULL THEN
          ALTER TABLE inventory_adjustments
            ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS confirmed_by UUID,
            ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
            ADD COLUMN IF NOT EXISTS cancelled_by UUID;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`ALTER TABLE IF EXISTS inventory_adjustments
      DROP COLUMN IF EXISTS confirmed_at, DROP COLUMN IF EXISTS confirmed_by,
      DROP COLUMN IF EXISTS cancelled_at, DROP COLUMN IF EXISTS cancelled_by`);
  },
};
