'use strict';

// work_order_types.bills_third_party: se agregó después a 2026122002, pero esa
// migración ya había corrido en producción y no se repite. Esta la crea donde
// falte y marca los tipos que ya tenían tercero. Sin calificar con esquema:
// corre por tenant.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_order_types') IS NOT NULL THEN
          ALTER TABLE work_order_types ADD COLUMN IF NOT EXISTS bills_third_party BOOLEAN NOT NULL DEFAULT false;
          ALTER TABLE work_order_types ADD COLUMN IF NOT EXISTS bill_to_customer_id UUID;
          UPDATE work_order_types SET bills_third_party = true
            WHERE bill_to_customer_id IS NOT NULL AND bills_third_party = false;
        END IF;
      END $$;
    `);
  },
  down: async () => {},
};
