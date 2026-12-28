'use strict';

// Calendario tributario.
//
//   public.tax_calendar_overrides  correcciones CENTRALES (superadmin) a una
//                                  fecha calculada por reglas del Decreto 2229
//                                  de 2023, por año / obligación / período /
//                                  dígito del NIT ('*' = todos los dígitos).
//   tax_calendar_settings          (por empresa) tipo de contribuyente, NIT,
//                                  obligaciones nacionales que declara,
//                                  periodicidad de IVA, correos adicionales.
//   tax_calendar_items             (por empresa) cada vencimiento: los de la
//                                  DIAN (source 'dian', generados) y los que
//                                  carga la empresa (source 'custom': ICA,
//                                  PILA, nómina electrónica, municipales...),
//                                  con estado, formulario y recordatorios.
//
// public.* va calificado (también corre con el search_path de cada tenant);
// las tablas de empresa sin calificar y con to_regclass porque también corre
// en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      CREATE TABLE IF NOT EXISTS public.tax_calendar_overrides (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        year SMALLINT NOT NULL,
        obligation_code VARCHAR(40) NOT NULL,
        variant VARCHAR(20) NOT NULL DEFAULT '',
        period_key VARCHAR(30) NOT NULL,
        digit_key VARCHAR(4) NOT NULL DEFAULT '*',
        due_date DATE NOT NULL,
        note TEXT,
        created_by UUID,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS tax_calendar_overrides_uq
        ON public.tax_calendar_overrides (year, obligation_code, variant, period_key, digit_key);
    `);
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('cash_sessions') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS tax_calendar_settings (
            tenant_id UUID PRIMARY KEY REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            enabled BOOLEAN NOT NULL DEFAULT TRUE,
            taxpayer_type VARCHAR(4) NOT NULL DEFAULT 'pj' CHECK (taxpayer_type IN ('pj', 'gc', 'pn')),
            nit VARCHAR(20),
            obligations TEXT[] NOT NULL DEFAULT '{}',
            iva_periodicity VARCHAR(15) NOT NULL DEFAULT 'cuatrimestral' CHECK (iva_periodicity IN ('bimestral', 'cuatrimestral')),
            extra_emails TEXT[] NOT NULL DEFAULT '{}',
            updated_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
          );

          CREATE TABLE IF NOT EXISTS tax_calendar_items (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            source VARCHAR(10) NOT NULL CHECK (source IN ('dian', 'custom')),
            obligation_code VARCHAR(40) NOT NULL,
            name VARCHAR(150) NOT NULL,
            period_key VARCHAR(30) NOT NULL,
            period_label VARCHAR(120),
            due_date DATE NOT NULL,
            status VARCHAR(15) NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'presentada', 'pagada', 'no_aplica')),
            form_number VARCHAR(60),
            presented_at DATE,
            paid_at DATE,
            amount NUMERIC(18, 2),
            notes TEXT,
            group_id UUID,
            reminded_7_at TIMESTAMP WITH TIME ZONE,
            reminded_3_at TIMESTAMP WITH TIME ZONE,
            overdue_notified_at TIMESTAMP WITH TIME ZONE,
            created_by UUID,
            updated_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS tax_calendar_items_due_idx ON tax_calendar_items (tenant_id, due_date);
          CREATE UNIQUE INDEX IF NOT EXISTS tax_calendar_items_dian_uq
            ON tax_calendar_items (tenant_id, obligation_code, period_key) WHERE source = 'dian';
        END IF;
      END $$;
    `);
  },
  down: async () => {},
};
