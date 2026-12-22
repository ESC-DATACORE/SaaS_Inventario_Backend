'use strict';

// Cajas por sede (caja general, caja menor, caja de ventas de motos…): cada
// una con su subcuenta PUC (110505-xx / 110510-xx) y los conceptos que recibe
// (taller, vehículos, ventas, anticipos, gastos, compras). El efectivo de un
// cobro o pago entra/sale de la caja que diga la regla (o la que se elija), y
// el cierre de caja de la sede se desglosa por caja.
//
//   cash_boxes                       la caja
//   cash_sessions.*_by_box           base, esperado, contado y diferencias por caja
//   customer_advances.cash_box_id    caja del anticipo en efectivo
//   receipts.cash_box_id             caja del recibo
//   (los pagos en payment_history llevan cash_box_id en el JSON)
//
// Sin calificar con esquema (corre por tenant); to_regclass porque también
// corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('cash_sessions') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS cash_boxes (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            branch_id UUID REFERENCES branches(id) ON UPDATE CASCADE,
            name VARCHAR(100) NOT NULL,
            box_type VARCHAR(10) NOT NULL DEFAULT 'general' CHECK (box_type IN ('general', 'menor')),
            chart_of_account_id UUID NOT NULL,
            concepts TEXT[] NOT NULL DEFAULT '{}',
            is_default BOOLEAN NOT NULL DEFAULT FALSE,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS cash_boxes_tenant_branch_idx ON cash_boxes (tenant_id, branch_id);

          ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS opening_by_box JSONB;
          ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS expected_by_box JSONB;
          ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS counted_by_box JSONB;
          ALTER TABLE cash_sessions ADD COLUMN IF NOT EXISTS differences_by_box JSONB;
        END IF;
        IF to_regclass('customer_advances') IS NOT NULL THEN
          ALTER TABLE customer_advances ADD COLUMN IF NOT EXISTS cash_box_id UUID;
        END IF;
        IF to_regclass('receipts') IS NOT NULL THEN
          ALTER TABLE receipts ADD COLUMN IF NOT EXISTS cash_box_id UUID;
        END IF;
      END $$;
    `);
  },
  down: async () => {},
};
