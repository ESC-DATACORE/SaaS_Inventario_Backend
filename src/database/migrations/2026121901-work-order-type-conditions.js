'use strict';

// Condiciones del servicio propias de un tipo de orden (ej. garantía): al
// imprimir la orden de servicio reemplazan las de la empresa
// (business_config.service_order_print.conditions). NULL = usa las de la empresa.
// Sin calificar con esquema: migrateAllTenantSchemas corre esto por tenant.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_order_types') IS NOT NULL THEN
          ALTER TABLE work_order_types ADD COLUMN IF NOT EXISTS service_conditions TEXT;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query('ALTER TABLE IF EXISTS work_order_types DROP COLUMN IF EXISTS service_conditions');
  },
};
