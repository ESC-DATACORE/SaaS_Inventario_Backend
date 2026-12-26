'use strict';

// Usuarios de plataforma: permiso de "Ingresar como" (impersonar a un usuario
// de una empresa). true por defecto = comportamiento previo. El owner lo quita
// por usuario en Superadmin → Usuarios de plataforma; el owner siempre puede.
//
// Calificado con public.: migrateAllTenantSchemas también la corre con el
// search_path de cada tenant (sin public).
module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(
      `ALTER TABLE public.users ADD COLUMN IF NOT EXISTS can_impersonate BOOLEAN NOT NULL DEFAULT true`
    );
  },
  async down(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE public.users DROP COLUMN IF EXISTS can_impersonate`);
  },
};
