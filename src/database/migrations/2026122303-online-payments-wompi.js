'use strict';

// Pagos en línea con Wompi (traído de SaaS Acueductos, Fase 3). Cada empresa
// usa SU cuenta Wompi; el cliente paga el saldo de una factura o remisión
// desde el enlace del correo, de WhatsApp o del documento público, y el pago
// entra solo a la venta (recibo + abono + asiento a la cuenta bancaria elegida).
//
//   payment_providers               configuración por empresa (llaves cifradas)
//   payment_gateway_transactions    cada intento de pago (referencia única)
//
// Sin calificar con esquema (corre por tenant); to_regclass porque también
// corre en `public`.
module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('sales') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS payment_providers (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL,
            provider VARCHAR(30) NOT NULL,
            is_active BOOLEAN NOT NULL DEFAULT FALSE,
            test_mode BOOLEAN NOT NULL DEFAULT TRUE,
            credentials_encrypted TEXT,
            masked_credentials JSONB,
            settings JSONB,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS payment_providers_tenant_provider ON payment_providers (tenant_id, provider);

          CREATE TABLE IF NOT EXISTS payment_gateway_transactions (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL,
            provider VARCHAR(30) NOT NULL,
            provider_transaction_id VARCHAR(120),
            reference VARCHAR(120) NOT NULL,
            amount NUMERIC(18,2) NOT NULL,
            currency VARCHAR(3) NOT NULL DEFAULT 'COP',
            status VARCHAR(20) NOT NULL DEFAULT 'pending',
            payment_method_type VARCHAR(40),
            sale_id UUID,
            customer_id UUID,
            payment_id UUID,
            receipt_numbers TEXT[],
            checkout_url TEXT,
            raw_response JSONB,
            status_message TEXT,
            finalized_at TIMESTAMP WITH TIME ZONE,
            last_checked_at TIMESTAMP WITH TIME ZONE,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS pgt_provider_reference ON payment_gateway_transactions (provider, reference);
          CREATE INDEX IF NOT EXISTS pgt_provider_txn ON payment_gateway_transactions (provider, provider_transaction_id);
          CREATE INDEX IF NOT EXISTS pgt_sale_id ON payment_gateway_transactions (sale_id);
          CREATE INDEX IF NOT EXISTS pgt_status ON payment_gateway_transactions (status);
        END IF;
      END $$;
    `);
  },
  down: async () => {},
};
