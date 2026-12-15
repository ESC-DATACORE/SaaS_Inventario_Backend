'use strict';

// Corrección de una compra ya recibida (services/inventory/confirmedPurchaseEdit.service.js):
// lo que había entrado con los ítems viejos sale con movement_reason
// 'purchase_edit_reversal', y createMovement() guarda ese motivo en
// movement_type, así que el CHECK debe admitirlo. Igual que 2026101501: se
// amplía la lista, no se quita nada.
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.
const ALLOWED = [
  'purchase', 'sale', 'customer_return', 'supplier_return',
  'adjustment_in', 'adjustment_out', 'transfer_in', 'transfer_out',
  'production', 'internal_use', 'obsolescence', 'sample', 'damage',
  'initial_stock',
  'purchase_receipt', 'transfer_send', 'transfer_receive',
  'internal_consumption', 'sale_reversal', 'taller_repuesto',
  'movimiento',
  'customer_return_reversal', 'supplier_return_reversal', 'transfer_cancel',
  'purchase_edit_reversal',
];

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('inventory_movements') IS NOT NULL THEN
          ALTER TABLE inventory_movements DROP CONSTRAINT IF EXISTS inventory_movements_movement_type_check;
          ALTER TABLE inventory_movements ADD CONSTRAINT inventory_movements_movement_type_check
            CHECK (movement_type IN (${ALLOWED.map((v) => `'${v}'`).join(', ')}));
        END IF;
      END $$;
    `);
  },

  down: async () => {
    // No se revierte: reducir el CHECK podría romper filas ya creadas con el valor nuevo.
  },
};
