'use strict';

// Tipos de orden que se cobran a un tercero (ej. garantía que paga la
// ensambladora): bills_third_party marca el tipo; bill_to_customer_id es un
// tercero sugerido (opcional) que la OT copia al escoger el tipo. Cada OT
// escoge el suyo (work_orders.bill_to_customer_id) y sin él no se factura. Número de reclamación
// opcional de la garantía. Sin calificar con esquema: corre por tenant.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_order_types') IS NOT NULL THEN
          ALTER TABLE work_order_types
            ADD COLUMN IF NOT EXISTS bills_third_party BOOLEAN NOT NULL DEFAULT false,
            ADD COLUMN IF NOT EXISTS bill_to_customer_id UUID;
        END IF;
        IF to_regclass('work_orders') IS NOT NULL THEN
          ALTER TABLE work_orders
            ADD COLUMN IF NOT EXISTS bill_to_customer_id UUID,
            ADD COLUMN IF NOT EXISTS warranty_claim_number VARCHAR(60);
          CREATE INDEX IF NOT EXISTS idx_work_orders_bill_to ON work_orders (tenant_id, bill_to_customer_id) WHERE bill_to_customer_id IS NOT NULL;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      ALTER TABLE IF EXISTS work_orders DROP COLUMN IF EXISTS bill_to_customer_id, DROP COLUMN IF EXISTS warranty_claim_number;
      ALTER TABLE IF EXISTS work_order_types DROP COLUMN IF EXISTS bill_to_customer_id, DROP COLUMN IF EXISTS bills_third_party;
    `);
  },
};
