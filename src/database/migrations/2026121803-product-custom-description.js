'use strict';

// Producto con descripción libre (sobre todo mano de obra y servicios): al
// agregarlo a una OT se escribe el trabajo realizado, que reemplaza el nombre
// de la referencia en la línea (y en el PDF y la factura). La línea conserva
// el producto: cuenta contable, comisión y tempario siguen saliendo de él.
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('products') IS NOT NULL THEN
          ALTER TABLE products ADD COLUMN IF NOT EXISTS custom_description BOOLEAN NOT NULL DEFAULT false;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`ALTER TABLE IF EXISTS products DROP COLUMN IF EXISTS custom_description`);
  },
};
