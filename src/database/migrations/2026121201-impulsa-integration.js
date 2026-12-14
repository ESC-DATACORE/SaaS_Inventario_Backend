'use strict';

// Integración con Impulsa CRM (Auteco). Ver "00 - Documentación/Plan_Integracion_Impulsa.md".
//
//   public.impulsa_tenant_configs  una fila por empresa: FTP de donde se leen las
//                                  OT, establecimiento en la API de inventario,
//                                  webhook de Negocios/Actas. Vive en public porque
//                                  el job y el webhook todavía no saben a qué
//                                  tenant pertenece cada cosa.
//   impulsa_inbound_documents      staging de lo que llega de Impulsa (archivo de
//                                  OT por FTP, Negocio/Acta por HTTP), crudo.
//   impulsa_reference_map          código de Impulsa → producto/servicio de Pitbox.
//   impulsa_outbox                 envíos pendientes a Impulsa (referencias,
//                                  existencias, precio, costo) — fase 2.
//   work_orders.external_*         la OT espejo de una OT de Impulsa.
//
// Las tablas de tenant van sin calificar (migrateAllTenantSchemas corre esto con
// el search_path de cada tenant); to_regclass porque también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      CREATE TABLE IF NOT EXISTS "public"."impulsa_tenant_configs" (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL UNIQUE REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        establishment_code VARCHAR(30),
        company_nit VARCHAR(30),
        ftp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
        ftp_host VARCHAR(255),
        ftp_port INTEGER,
        ftp_protocol VARCHAR(10) NOT NULL DEFAULT 'ftp' CHECK (ftp_protocol IN ('ftp', 'ftps')),
        ftp_user VARCHAR(120),
        ftp_password_enc TEXT,
        ftp_dir VARCHAR(255) NOT NULL DEFAULT '/',
        operator_user_id UUID,
        default_warehouse_id UUID,
        warehouse_map JSONB NOT NULL DEFAULT '{}'::jsonb,
        vehicle_type VARCHAR(20) NOT NULL DEFAULT 'motocicleta',
        auto_invoice BOOLEAN NOT NULL DEFAULT FALSE,
        webhook_key VARCHAR(64) UNIQUE,
        webhook_token_enc TEXT,
        sync_refs BOOLEAN NOT NULL DEFAULT FALSE,
        sync_stock BOOLEAN NOT NULL DEFAULT FALSE,
        sync_prices BOOLEAN NOT NULL DEFAULT FALSE,
        sync_cost BOOLEAN NOT NULL DEFAULT FALSE,
        impulsa_default_bodega VARCHAR(20),
        price_list_map JSONB NOT NULL DEFAULT '{}'::jsonb,
        last_ftp_poll_at TIMESTAMP WITH TIME ZONE,
        last_ftp_ok_at TIMESTAMP WITH TIME ZONE,
        last_error TEXT,
        last_error_at TIMESTAMP WITH TIME ZONE,
        updated_by UUID,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
      );
    `);

    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('work_orders') IS NOT NULL AND to_regclass('products') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS impulsa_inbound_documents (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            source VARCHAR(20) NOT NULL CHECK (source IN ('ftp_ot', 'http_negocio', 'http_acta')),
            external_id VARCHAR(60),
            file_name VARCHAR(255),
            file_hash VARCHAR(64) NOT NULL,
            remote_mtime TIMESTAMP WITH TIME ZONE,
            payload JSONB NOT NULL,
            status VARCHAR(20) NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'needs_review', 'processed', 'superseded', 'error', 'discarded')),
            review_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
            work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL ON UPDATE CASCADE,
            sale_id UUID,
            customer_id UUID,
            vehicle_id UUID,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            processed_at TIMESTAMP WITH TIME ZONE,
            processed_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS impulsa_inbound_documents_hash_uq ON impulsa_inbound_documents (tenant_id, file_hash);
          CREATE INDEX IF NOT EXISTS impulsa_inbound_documents_status_idx ON impulsa_inbound_documents (tenant_id, status, created_at);
          CREATE INDEX IF NOT EXISTS impulsa_inbound_documents_external_idx ON impulsa_inbound_documents (tenant_id, source, external_id);

          CREATE TABLE IF NOT EXISTS impulsa_reference_map (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            impulsa_code VARCHAR(60) NOT NULL,
            product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE ON UPDATE CASCADE,
            item_type VARCHAR(20) NOT NULL CHECK (item_type IN ('repuesto', 'servicio', 'mano_obra')),
            source VARCHAR(20) NOT NULL DEFAULT 'manual' CHECK (source IN ('auto_sku', 'manual', 'created')),
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS impulsa_reference_map_code_uq ON impulsa_reference_map (tenant_id, impulsa_code);

          CREATE TABLE IF NOT EXISTS impulsa_outbox (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            kind VARCHAR(20) NOT NULL CHECK (kind IN ('reference', 'stock', 'price', 'cost')),
            entity_id UUID NOT NULL,
            dedupe_key VARCHAR(160) NOT NULL,
            payload JSONB,
            status VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'error', 'dead')),
            attempts INTEGER NOT NULL DEFAULT 0,
            next_attempt_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            last_error TEXT,
            response JSONB,
            sent_at TIMESTAMP WITH TIME ZONE,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          -- Un solo pendiente por clave: los cambios seguidos se consolidan.
          CREATE UNIQUE INDEX IF NOT EXISTS impulsa_outbox_pending_uq ON impulsa_outbox (tenant_id, dedupe_key) WHERE status IN ('pending', 'error');
          CREATE INDEX IF NOT EXISTS impulsa_outbox_due_idx ON impulsa_outbox (status, next_attempt_at);

          ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS external_source VARCHAR(20);
          ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS external_id VARCHAR(60);
          ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS external_status VARCHAR(40);
          ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS external_synced_at TIMESTAMP WITH TIME ZONE;
          CREATE UNIQUE INDEX IF NOT EXISTS work_orders_external_uq ON work_orders (tenant_id, external_source, external_id) WHERE external_source IS NOT NULL;
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DROP INDEX IF EXISTS work_orders_external_uq;
      ALTER TABLE IF EXISTS work_orders DROP COLUMN IF EXISTS external_synced_at;
      ALTER TABLE IF EXISTS work_orders DROP COLUMN IF EXISTS external_status;
      ALTER TABLE IF EXISTS work_orders DROP COLUMN IF EXISTS external_id;
      ALTER TABLE IF EXISTS work_orders DROP COLUMN IF EXISTS external_source;
      DROP TABLE IF EXISTS impulsa_outbox;
      DROP TABLE IF EXISTS impulsa_reference_map;
      DROP TABLE IF EXISTS impulsa_inbound_documents;
    `);
    await queryInterface.sequelize.query(`DROP TABLE IF EXISTS "public"."impulsa_tenant_configs"`);
  },
};
