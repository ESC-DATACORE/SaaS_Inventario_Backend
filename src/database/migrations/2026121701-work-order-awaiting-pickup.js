'use strict';

// Estado 'por_retirar' de la OT: ya tiene factura o remisión, pero el vehículo
// sigue en el taller. Ver utils/workOrderStatus.js.
//
//   - work_orders_status_check: se amplía la lista, no se quita nada.
//   - work_orders.closed_at: cuándo se cerró la OT (documento generado). Los
//     reportes la usan en vez de delivered_at, que pasa a ser el retiro real.
//     Sin backfill: para las OT existentes se sigue leyendo delivered_at, así
//     que sus reportes no cambian.
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.
const ALLOWED = ['recibido', 'en_proceso', 'en_espera', 'listo', 'por_retirar', 'entregado', 'cancelado'];

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_orders') IS NOT NULL THEN
          ALTER TABLE work_orders DROP CONSTRAINT IF EXISTS work_orders_status_check;
          ALTER TABLE work_orders ADD CONSTRAINT work_orders_status_check
            CHECK (status IN (${ALLOWED.map((v) => `'${v}'`).join(', ')}));
          ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS closed_at TIMESTAMP WITH TIME ZONE;
        END IF;
      END $$;
    `);
  },

  down: async () => {
    // No se revierte: reducir el CHECK podría romper OT ya en 'por_retirar'.
  },
};
