'use strict';

// La base de apertura deja de hacer parte del cuadre de caja: es informativa.
// El esperado de efectivo es solo lo que entró menos lo que salió en el turno,
// y el cajero cuenta el efectivo del día sin la base.
//
//   cash_sessions.opening_in_count  TRUE = la base sí suma al esperado (regla
//                                   anterior). Las cajas ya cerradas quedan en
//                                   TRUE para que su cuadre no cambie; las
//                                   abiertas y las nuevas, en FALSE.
//
// Sin calificar con esquema (corre por tenant); to_regclass porque también
// corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('cash_sessions') IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM information_schema.columns
                           WHERE table_schema = current_schema() AND table_name = 'cash_sessions' AND column_name = 'opening_in_count') THEN
          ALTER TABLE cash_sessions ADD COLUMN opening_in_count BOOLEAN NOT NULL DEFAULT FALSE;
          UPDATE cash_sessions SET opening_in_count = TRUE WHERE status = 'closed';
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('cash_sessions') IS NOT NULL THEN
          ALTER TABLE cash_sessions DROP COLUMN IF EXISTS opening_in_count;
        END IF;
      END $$;
    `);
  },
};
