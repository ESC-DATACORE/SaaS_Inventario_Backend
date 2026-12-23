// Pagos en línea con Wompi: firmas, checkout y verificación de eventos.
const crypto = require('crypto');
const { integritySignature, eventChecksum, verifyEvent } = require('../services/onlinePayments/wompiSignature');
const { WompiGateway, GatewayError, normalizeStatus } = require('../services/onlinePayments/wompiGateway');

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

const CREDS = {
  public_key: 'pub_test_abc123',
  private_key: 'prv_test_abc123',
  events_secret: 'test_events_secret123',
  integrity_secret: 'test_integrity_secret123',
};

function signedEvent(tx, secret = CREDS.events_secret) {
  const event = {
    event: 'transaction.updated',
    data: { transaction: tx },
    timestamp: 1735000000,
    signature: { properties: ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'] },
  };
  event.signature.checksum = eventChecksum(event, secret);
  return event;
}

describe('wompi: firma de integridad', () => {
  test('reproduce el ejemplo de docs.wompi.co', () => {
    expect(integritySignature({ reference: 'sk8-438k4-xmxm392-sn2m', amountInCents: 2490000, currency: 'COP', integritySecret: 'prod_integrity_Z5mMke9x0k8gpErbDqwrJXMqsI6SFli6' }))
      .toBe('37c8407747e595535433ef8f6a811d853cd943046624a0ec04662b17bbf33bf5');
  });
});

describe('wompi: checkout', () => {
  const gw = new WompiGateway({ credentials: CREDS, testMode: true });

  test('arma la URL con monto en centavos, referencia y firma', () => {
    const { checkoutUrl } = gw.createCheckout({ reference: 'FE-10-1', amountInCents: '5119000', redirectUrl: 'https://app/pagar/x', customer: { email: 'a@b.co', fullName: 'Ana' } });
    const url = new URL(checkoutUrl);
    expect(url.origin + url.pathname).toBe('https://checkout.wompi.co/p/');
    expect(url.searchParams.get('public-key')).toBe(CREDS.public_key);
    expect(url.searchParams.get('amount-in-cents')).toBe('5119000');
    expect(url.searchParams.get('reference')).toBe('FE-10-1');
    expect(url.searchParams.get('redirect-url')).toBe('https://app/pagar/x');
    expect(url.searchParams.get('customer-data:email')).toBe('a@b.co');
    expect(url.searchParams.get('signature:integrity')).toBe(sha(`FE-10-15119000COP${CREDS.integrity_secret}`));
  });

  test('monto cero o sin llaves no se cobra', () => {
    expect(() => gw.createCheckout({ reference: 'x', amountInCents: '0' })).toThrow(GatewayError);
    expect(() => new WompiGateway({ credentials: {} }).createCheckout({ reference: 'x', amountInCents: '100' })).toThrow('no está configurado');
  });

  test('pruebas usa sandbox; producción, production', () => {
    expect(gw.apiBase).toContain('sandbox.wompi.co');
    expect(new WompiGateway({ credentials: CREDS, testMode: false }).apiBase).toContain('production.wompi.co');
  });
});

describe('wompi: eventos', () => {
  const gw = new WompiGateway({ credentials: CREDS });
  const tx = { id: '1234-1610641025-49201', reference: 'FE-10-1', status: 'APPROVED', amount_in_cents: 5119000, currency: 'COP', payment_method_type: 'PSE' };

  test('un evento firmado con el secreto de la empresa se acepta y normaliza', () => {
    const out = gw.handleWebhook(JSON.stringify(signedEvent(tx)), {});
    expect(out.ignored).toBe(false);
    expect(out.transaction).toMatchObject({ providerTransactionId: tx.id, reference: 'FE-10-1', status: 'approved', amountInCents: 5119000, paymentMethodType: 'PSE' });
  });

  test('firma de otro secreto o cuerpo alterado → 401', () => {
    expect(() => gw.handleWebhook(signedEvent(tx, 'test_events_otro'), {})).toThrow('Firma del evento inválida');
    const tampered = signedEvent(tx);
    tampered.data.transaction.amount_in_cents = 100;
    expect(() => gw.handleWebhook(tampered, {})).toThrow(GatewayError);
    expect(verifyEvent(signedEvent(tx), CREDS.events_secret, 'abc')).toBe(false);
  });

  test('otros eventos se reconocen sin procesar', () => {
    const ev = signedEvent(tx);
    ev.event = 'nequi_token.updated';
    ev.signature.checksum = eventChecksum(ev, CREDS.events_secret);
    expect(gw.handleWebhook(ev, {})).toEqual({ ignored: true, eventName: 'nequi_token.updated' });
  });

  test('estados', () => {
    expect(normalizeStatus('APPROVED')).toBe('approved');
    expect(normalizeStatus('DECLINED')).toBe('declined');
    expect(normalizeStatus('raro')).toBe('pending');
  });
});

describe('wompi: correo de la factura', () => {
  const { buildEmailHtml } = require('../services/dian/dianEmailService');
  const sale = { customer_name: 'Ana', document_type: 'factura', dian_invoice_number: 'FE-10', cufe: 'abc' };
  test('con saldo y Wompi activo lleva el botón Pagar en línea', () => {
    const html = buildEmailHtml(sale, { company_name: 'Taller' }, { url: 'https://app/pagar/tok', balance: 51190 });
    expect(html).toContain('href="https://app/pagar/tok"');
    expect(html).toContain('Pagar en línea');
    expect(html).toContain('51.190');
  });
  test('sin enlace, el correo no cambia', () => {
    expect(buildEmailHtml(sale, { company_name: 'Taller' })).not.toContain('Pagar en línea');
  });
});
