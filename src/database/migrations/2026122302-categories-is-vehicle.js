'use strict';

// Categorías de vehículos: los productos de una categoría marcada (p. ej.
// "MOTOS") se venden como vehículos aunque sean productos normales con
// existencias. El cobro en efectivo de esas ventas va a la caja que recibe
// "Venta de vehículos" (ver cashBox.service.js#saleConcept).
//
// Sin calificar con esquema (corre por tenant); to_regclass porque también
// corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('categories') IS NOT NULL THEN
          ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_vehicle BOOLEAN NOT NULL DEFAULT FALSE;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('categories') IS NOT NULL THEN
          ALTER TABLE categories DROP COLUMN IF EXISTS is_vehicle;
        END IF;
      END $$;
    `);
  },
};
