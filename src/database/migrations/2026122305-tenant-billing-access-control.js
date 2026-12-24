'use strict';

// Control de acceso por cartera (services/billing/billingAccess.service.js).
// Pitbox se cobra a sí mismo desde una empresa de la plataforma (ESC DATACORE):
// cada empresa cliente se liga a su cliente en esa empresa y, según sus
// facturas vencidas, pasa por ok → aviso → solo lectura → suspendida.
//
//   public.platform_billing_config  fila única con la regla global
//   public.tenants.billing_*        control y estado por empresa
//
// Todo en `public` con nombre calificado e IF NOT EXISTS: la migración corre
// una vez por schema y debe ser idempotente.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      CREATE TABLE IF NOT EXISTS public.platform_billing_config (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        is_active BOOLEAN NOT NULL DEFAULT FALSE,
        billing_tenant_id UUID NULL,
        cut_day SMALLINT NOT NULL DEFAULT 10 CHECK (cut_day BETWEEN 1 AND 28),
        reminder_days SMALLINT NOT NULL DEFAULT 3 CHECK (reminder_days BETWEEN 0 AND 20),
        grace_days SMALLINT NOT NULL DEFAULT 5 CHECK (grace_days BETWEEN 0 AND 60),
        suspend_after_invoices SMALLINT NOT NULL DEFAULT 2 CHECK (suspend_after_invoices BETWEEN 1 AND 12),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO public.platform_billing_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

      ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_control_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_customer_id UUID NULL;
      ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_cut_day SMALLINT NULL;
      ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_grace_until DATE NULL;
      ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_access_state VARCHAR(20) NOT NULL DEFAULT 'ok';
      ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_state_detail JSONB NULL;
      ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_state_checked_at TIMESTAMPTZ NULL;
      ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_statement_token VARCHAR(64) NULL;
      ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS billing_last_reminder_key VARCHAR(40) NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS tenants_billing_statement_token_uq
        ON public.tenants (billing_statement_token) WHERE billing_statement_token IS NOT NULL;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS public.tenants_billing_statement_token_uq;
      ALTER TABLE public.tenants
        DROP COLUMN IF EXISTS billing_control_enabled,
        DROP COLUMN IF EXISTS billing_customer_id,
        DROP COLUMN IF EXISTS billing_cut_day,
        DROP COLUMN IF EXISTS billing_grace_until,
        DROP COLUMN IF EXISTS billing_access_state,
        DROP COLUMN IF EXISTS billing_state_detail,
        DROP COLUMN IF EXISTS billing_state_checked_at,
        DROP COLUMN IF EXISTS billing_statement_token,
        DROP COLUMN IF EXISTS billing_last_reminder_key;
      DROP TABLE IF EXISTS public.platform_billing_config;
    `);
  },
};
