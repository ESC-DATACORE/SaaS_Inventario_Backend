'use strict';

// PIN de verificación en dos pasos del número de WhatsApp (6 dígitos), que
// Pitbox fija al registrar en la Cloud API un número NUEVO conectado por
// Embedded Signup (POST /{phone-number-id}/register). Se guarda cifrado
// (enc:v1:...) porque Meta lo vuelve a pedir para registrar el número otra
// vez o para cambiarlo de proveedor. Los números en coexistencia no lo usan.

const { describeTableSafe } = require('../../utils/describeTableSafe');

module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await describeTableSafe(queryInterface, 'tenant_meta_configs');
    if (table && !table.own_wa_pin) {
      await queryInterface.addColumn('tenant_meta_configs', 'own_wa_pin', {
        type: Sequelize.TEXT,
        allowNull: true,
      });
    }
  },

  async down(queryInterface) {
    const table = await describeTableSafe(queryInterface, 'tenant_meta_configs');
    if (table?.own_wa_pin) await queryInterface.removeColumn('tenant_meta_configs', 'own_wa_pin');
  },
};
