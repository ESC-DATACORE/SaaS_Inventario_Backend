'use strict';

// Impulsa fase 3 (Negocios y Actas de entrega → venta en borrador).
//   sales.external_source / external_id   la venta nace de un Negocio de Impulsa
//                                         ('impulsa_negocio', ID del negocio).
//   impulsa_inbound_documents.applied_signature
//                                         firma de las líneas que el documento
//                                         dejó en la venta: si llega otra versión
//                                         con las mismas líneas no se toca nada.
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('sales') IS NOT NULL THEN
          ALTER TABLE sales ADD COLUMN IF NOT EXISTS external_source VARCHAR(20);
          ALTER TABLE sales ADD COLUMN IF NOT EXISTS external_id VARCHAR(60);
          CREATE UNIQUE INDEX IF NOT EXISTS sales_external_uq ON sales (tenant_id, external_source, external_id) WHERE external_source IS NOT NULL;
        END IF;
        IF to_regclass('impulsa_inbound_documents') IS NOT NULL THEN
          ALTER TABLE impulsa_inbound_documents ADD COLUMN IF NOT EXISTS applied_signature VARCHAR(64);
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      ALTER TABLE IF EXISTS impulsa_inbound_documents DROP COLUMN IF EXISTS applied_signature;
      DROP INDEX IF EXISTS sales_external_uq;
      ALTER TABLE IF EXISTS sales DROP COLUMN IF EXISTS external_id;
      ALTER TABLE IF EXISTS sales DROP COLUMN IF EXISTS external_source;
    `);
  },
};
