'use strict';

// Vendedor del documento (comisión por facturación, informe de ventas).
// seller_id en ventas y en OT: por defecto quien crea el documento, editable.
// La OT lo copia a la venta que genera al cerrarse; el informe de comisión lee
// sales.seller_id (y cae a created_by si quedó NULL).
//
// Backfill: solo llena la columna nueva con created_by donde está NULL (no
// toca ningún dato existente ni periodos cerrados).
//
// Sin calificar `sales`/`work_orders`: migrateAllTenantSchemas corre esto con
// el search_path de cada tenant. `users` vive siempre en public (mismo patrón
// que sales.converted_to_invoice_by). to_regclass porque también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('sales') IS NOT NULL THEN
          IF to_regclass('public.users') IS NOT NULL THEN
            ALTER TABLE sales ADD COLUMN IF NOT EXISTS seller_id UUID
              REFERENCES public.users(id) ON DELETE SET NULL ON UPDATE CASCADE;
          ELSE
            ALTER TABLE sales ADD COLUMN IF NOT EXISTS seller_id UUID;
          END IF;
          CREATE INDEX IF NOT EXISTS idx_sales_seller ON sales (seller_id) WHERE seller_id IS NOT NULL;
          UPDATE sales SET seller_id = created_by WHERE seller_id IS NULL AND created_by IS NOT NULL;
        END IF;

        IF to_regclass('work_orders') IS NOT NULL THEN
          IF to_regclass('public.users') IS NOT NULL THEN
            ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS seller_id UUID
              REFERENCES public.users(id) ON DELETE SET NULL ON UPDATE CASCADE;
          ELSE
            ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS seller_id UUID;
          END IF;
          CREATE INDEX IF NOT EXISTS idx_work_orders_seller ON work_orders (seller_id) WHERE seller_id IS NOT NULL;
          UPDATE work_orders SET seller_id = created_by WHERE seller_id IS NULL AND created_by IS NOT NULL;
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS idx_sales_seller`);
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS idx_work_orders_seller`);
    await queryInterface.sequelize.query(`ALTER TABLE IF EXISTS sales DROP COLUMN IF EXISTS seller_id`);
    await queryInterface.sequelize.query(`ALTER TABLE IF EXISTS work_orders DROP COLUMN IF EXISTS seller_id`);
  },
};
