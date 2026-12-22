'use strict';

// Cobro dividido en OT de un tercero (ej. garantía: la ensambladora paga la
// mano de obra y el cliente los insumos):
//  - work_order_types.third_party_scope: qué paga el tercero por defecto
//    ('all' = todo, como antes; 'labor' = mano de obra y servicios; 'parts' = repuestos).
//  - work_order_items.paid_by: ajuste por línea ('customer' | 'third_party');
//    NULL = lo que diga el tipo.
//  - work_orders.third_party_sale_id: remisión al tercero cuando la OT se
//    factura en dos documentos (sale_id queda con el documento del cliente).
// Sin calificar con esquema: corre por tenant.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_order_types') IS NOT NULL THEN
          ALTER TABLE work_order_types ADD COLUMN IF NOT EXISTS third_party_scope VARCHAR(20) NOT NULL DEFAULT 'all';
        END IF;
        IF to_regclass('work_order_items') IS NOT NULL THEN
          ALTER TABLE work_order_items ADD COLUMN IF NOT EXISTS paid_by VARCHAR(20);
        END IF;
        IF to_regclass('work_orders') IS NOT NULL THEN
          ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS third_party_sale_id UUID;
          CREATE INDEX IF NOT EXISTS idx_work_orders_third_party_sale_id ON work_orders (third_party_sale_id) WHERE third_party_sale_id IS NOT NULL;
        END IF;
      END $$;
    `);
  },
  down: async () => {},
};
