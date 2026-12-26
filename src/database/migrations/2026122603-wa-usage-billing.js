'use strict';

// Facturación del consumo de WhatsApp (services/billing/waUsage.service.js) y
// envío automático de facturas/remisiones por WhatsApp.
//
// public (una vez, IF NOT EXISTS):
//   wa_usage_daily       mensajes cobrados por Meta, por empresa/número/día/categoría.
//                        billing_id NULL = sin facturar; al facturar se marca.
//   wa_usage_billings    qué consumo entró en qué factura (no se cobra dos veces).
//   platform_billing_config.wa_usage  tarifas, productos y margen mínimo.
//
// por tenant (to_regclass: también corre en `public`):
//   wa_messages.pricing_category / billable   lo que Meta dijo al cobrar el mensaje.
//   recurring_invoices.wa_usage_mode          none | include | only.
//   recurring_invoice_runs.status             + 'skipped' (período sin consumo).
//   sales.wa_auto_sent_at / wa_auto_error     envío automático al emitir.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      CREATE TABLE IF NOT EXISTS public.wa_usage_billings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL,
        billing_tenant_id UUID NOT NULL,
        recurring_invoice_id UUID NULL,
        period_date DATE NULL,
        sale_id UUID NULL,
        usage_to DATE NOT NULL,
        lines JSONB NOT NULL DEFAULT '[]'::jsonb,
        total NUMERIC(15,2) NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS wa_usage_billings_tenant ON public.wa_usage_billings (tenant_id, created_at);

      CREATE TABLE IF NOT EXISTS public.wa_usage_daily (
        id BIGSERIAL PRIMARY KEY,
        tenant_id UUID NOT NULL,
        phone_number_id VARCHAR(100) NOT NULL DEFAULT '',
        day DATE NOT NULL,
        category VARCHAR(30) NOT NULL,
        messages INTEGER NOT NULL DEFAULT 0,
        billing_id UUID NULL REFERENCES public.wa_usage_billings(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS wa_usage_daily_open_uq
        ON public.wa_usage_daily (tenant_id, phone_number_id, day, category) WHERE billing_id IS NULL;
      CREATE INDEX IF NOT EXISTS wa_usage_daily_tenant_day ON public.wa_usage_daily (tenant_id, day);

      DO $$ BEGIN
        IF to_regclass('public.platform_billing_config') IS NOT NULL THEN
          ALTER TABLE public.platform_billing_config ADD COLUMN IF NOT EXISTS wa_usage JSONB NOT NULL DEFAULT '{}'::jsonb;
        END IF;
      END $$;

      DO $$ BEGIN
        IF to_regclass('wa_messages') IS NOT NULL THEN
          ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS pricing_category VARCHAR(30);
          ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS billable BOOLEAN;
        END IF;
        IF to_regclass('recurring_invoices') IS NOT NULL THEN
          ALTER TABLE recurring_invoices ADD COLUMN IF NOT EXISTS wa_usage_mode VARCHAR(10) NOT NULL DEFAULT 'none';
        END IF;
        IF to_regclass('recurring_invoice_runs') IS NOT NULL THEN
          ALTER TABLE recurring_invoice_runs DROP CONSTRAINT IF EXISTS recurring_invoice_runs_status_check;
          ALTER TABLE recurring_invoice_runs ADD CONSTRAINT recurring_invoice_runs_status_check
            CHECK (status IN ('processing', 'issued', 'failed', 'skipped'));
        END IF;
        IF to_regclass('sales') IS NOT NULL THEN
          ALTER TABLE sales ADD COLUMN IF NOT EXISTS wa_auto_sent_at TIMESTAMPTZ;
          ALTER TABLE sales ADD COLUMN IF NOT EXISTS wa_auto_error TEXT;
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('sales') IS NOT NULL THEN
          ALTER TABLE sales DROP COLUMN IF EXISTS wa_auto_error;
          ALTER TABLE sales DROP COLUMN IF EXISTS wa_auto_sent_at;
        END IF;
        IF to_regclass('recurring_invoice_runs') IS NOT NULL THEN
          ALTER TABLE recurring_invoice_runs DROP CONSTRAINT IF EXISTS recurring_invoice_runs_status_check;
          ALTER TABLE recurring_invoice_runs ADD CONSTRAINT recurring_invoice_runs_status_check
            CHECK (status IN ('processing', 'issued', 'failed'));
        END IF;
        IF to_regclass('recurring_invoices') IS NOT NULL THEN
          ALTER TABLE recurring_invoices DROP COLUMN IF EXISTS wa_usage_mode;
        END IF;
        IF to_regclass('wa_messages') IS NOT NULL THEN
          ALTER TABLE wa_messages DROP COLUMN IF EXISTS billable;
          ALTER TABLE wa_messages DROP COLUMN IF EXISTS pricing_category;
        END IF;
      END $$;
      DROP TABLE IF EXISTS public.wa_usage_daily;
      DROP TABLE IF EXISTS public.wa_usage_billings;
      ALTER TABLE IF EXISTS public.platform_billing_config DROP COLUMN IF EXISTS wa_usage;
    `);
  },
};
