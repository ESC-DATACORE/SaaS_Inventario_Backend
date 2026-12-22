'use strict';

// Venta de motos/vehículos nuevos: datos de la unidad vendida en la línea
// (marca, línea, modelo, chasis, VIN, motor, color, cilindraje), tomados del
// RUNT por VIN/chasis o digitados. Salen en el detalle del producto del PDF y
// de la factura electrónica, no en las observaciones.
// Sin calificar con esquema: corre por tenant.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('sale_items') IS NOT NULL THEN
          ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS vehicle_details JSONB;
        END IF;
      END $$;
    `);
  },
  down: async () => {},
};
