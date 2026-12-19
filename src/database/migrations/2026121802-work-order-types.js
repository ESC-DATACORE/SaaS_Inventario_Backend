'use strict';

// Tipos de orden de trabajo (segmentación: mantenimiento, garantía,
// alistamiento...). Cada empresa crea los suyos; si no tiene ninguno, la OT
// funciona como siempre (order_type_id NULL).
//
//   - generates_invoice: false = la OT se cierra sin factura ni remisión (ej.
//     garantía). El costo de los repuestos consumidos se lleva a
//     cost_account_id (gasto de garantías, o cuenta por cobrar a la
//     ensambladora con cost_third_party_id) contra inventario.
//   - show_customer_signature: el PDF de la OT lleva espacio de firma del cliente.
//
// cost_account_id / cost_third_party_id sin FK a propósito: plan de cuentas y
// terceros pueden vivir en otro esquema (ver cutover de tenants).
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_orders') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS work_order_types (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL,
            name VARCHAR(60) NOT NULL,
            color VARCHAR(20),
            generates_invoice BOOLEAN NOT NULL DEFAULT TRUE,
            show_customer_signature BOOLEAN NOT NULL DEFAULT TRUE,
            cost_account_id UUID,
            cost_third_party_id UUID,
            sort_order INTEGER NOT NULL DEFAULT 0,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_work_order_types_name ON work_order_types (tenant_id, LOWER(name));

          ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS order_type_id UUID
            REFERENCES work_order_types(id) ON DELETE SET NULL ON UPDATE CASCADE;
          CREATE INDEX IF NOT EXISTS idx_work_orders_order_type ON work_orders (order_type_id) WHERE order_type_id IS NOT NULL;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS idx_work_orders_order_type`);
    await queryInterface.sequelize.query(`ALTER TABLE IF EXISTS work_orders DROP COLUMN IF EXISTS order_type_id`);
    await queryInterface.sequelize.query(`DROP TABLE IF EXISTS work_order_types`);
  },
};
