// backend/src/services/dian/dianAutoTestService.js
/**
 * Set completo de pruebas para habilitación DIAN — Software Propio
 * Migrado a dian-kit SDK
 */

const dianKit = require('./dianKitAdapter');
const { sequelize } = require('../../config/database');
const logger = require('../../config/logger');

/* ── Mapeo document_type (Pitbox) → código DIAN / labels ───
   DIAN_EVENT_DOC_TYPE sigue la misma convención PascalCase que ya usa
   dianService.js al guardar DianEvent.document_type ('Invoice',
   'CreditNote', 'DebitNote') -- necesario para que getHabilitacionStatus
   pueda contar "documentos de prueba aceptados" por tipo de forma
   consistente con los envíos reales, no solo con los de auto-test. */
const DIAN_DOC_TYPE_CODE = { invoice: '01', support_document: '05' };
const DIAN_EVENT_DOC_TYPE = { invoice: 'Invoice', support_document: 'SupportDocument' };
const UI_TYPE_LABEL = { invoice: 'factura', support_document: 'documento_soporte' };

/* ── Comprador ficticio para pruebas de factura ─── */
const TEST_BUYER = {
  nit: '1036781830', schemeID: '31', dv: '9',
  name: 'EL ALTERNADOR',
  address: 'Calle 1 # 1-1', city: 'Bogota', cityCode: '11001',
  dept: 'Cundinamarca', email: 'prueba@test.com', phone: '3000000000',
  taxLevelCode: 'O-13', regimeCode: 'O-13',
};

/* ── "Venta" mínima para las facturas de prueba: createInvoice toma de la
   venta la forma/medio de pago (dianPaymentMeans) y el descuento global.
   Sin ella fallaba con "Cannot read properties of undefined (reading
   'payment_form')". Contado en efectivo, sin descuento. ─── */
const TEST_SALE = { payment_form: 'contado', payment_method: 'Efectivo', global_discount_amount: 0 };

/**
 * Dígito de verificación de un NIT colombiano (algoritmo módulo 11 oficial
 * DIAN). Necesario porque el DV de un NIT de prueba inventado a mano casi
 * nunca cuadra -- y la DIAN rechaza el documento por "DV no calculado
 * correctamente" (regla DSAB22b) antes de siquiera evaluar el resto.
 */
function computeNitCheckDigit(nit) {
  const weights = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
  const digits = String(nit).split('').reverse();
  const sum = digits.reduce((acc, d, i) => acc + Number(d) * weights[i], 0);
  const mod = sum % 11;
  return mod < 2 ? mod : 11 - mod;
}

/* ── Vendedor ficticio para pruebas de Documento Soporte — va como
   AccountingSupplierParty. La DIAN rechaza (reglas DSAB23/DSAJ25a) si su
   tipo de identificación no es 31 (NIT), así que se usa NIT con DV real
   calculado, no cédula -- aunque en un caso real el vendedor no obligado a
   facturar suela identificarse con cédula, el set de pruebas de
   habilitación de la DIAN exige NIT. ─── */
const TEST_SELLER_NIT = '19487318';
const TEST_SELLER = {
  nit: TEST_SELLER_NIT, schemeID: '31', dv: String(computeNitCheckDigit(TEST_SELLER_NIT)),
  name: 'Proveedor De Prueba SAS',
  address: 'Calle 2 # 2-2', city: 'Bogota', cityCode: '11001',
  dept: 'Cundinamarca', email: 'vendedor-prueba@test.com', phone: '3000000001',
  taxLevelCode: 'R-99-PN', regimeCode: 'R-99-PN',
};

/* ── Variaciones de ítems para los 6 documentos ─── */
const TEST_ITEMS_INVOICE = [
  [{ id:'1', description:'Servicio de consultoria IVA 19%',        quantity:1, unit_price:150000, subtotal:150000, tax_amount:28500, tax_rate:19, total:178500, unit_code:'EA' }],
  [{ id:'1', description:'Servicio con IVA 19%',                   quantity:2, unit_price:80000,  subtotal:160000, tax_amount:30400, tax_rate:19, total:190400, unit_code:'ZZ' }],
  [{ id:'1', description:'Repuesto con IVA 19%',                   quantity:1, unit_price:200000, subtotal:200000, tax_amount:38000, tax_rate:19, total:238000, unit_code:'EA' },
   { id:'2', description:'Servicio tecnico IVA 19%',               quantity:1, unit_price:50000,  subtotal:50000,  tax_amount:9500,  tax_rate:19, total:59500,  unit_code:'ZZ' }],
  [{ id:'1', description:'Consultoria IVA 19%',                    quantity:3, unit_price:70000,  subtotal:210000, tax_amount:39900, tax_rate:19, total:249900, unit_code:'ZZ' }],
  [{ id:'1', description:'Equipo electronico IVA 19%',             quantity:1, unit_price:450000, subtotal:450000, tax_amount:85500, tax_rate:19, total:535500, unit_code:'EA' }],
  [{ id:'1', description:'Material de construccion IVA 19%',       quantity:5, unit_price:30000,  subtotal:150000, tax_amount:28500, tax_rate:19, total:178500, unit_code:'EA' }],
];

/* ── Ítems de prueba para Documento Soporte — compra a un tercero no
   obligado a facturar, sin IVA discriminado (caso más común). ─── */
const TEST_ITEMS_SUPPORT_DOCUMENT = [
  [{ id:'1', description:'Compra de materiales a proveedor no obligado a facturar', quantity:1, unit_price:80000, subtotal:80000, tax_amount:0, tax_rate:0, total:80000, unit_code:'EA' }],
  [{ id:'1', description:'Servicio prestado por persona natural no obligada a facturar', quantity:1, unit_price:120000, subtotal:120000, tax_amount:0, tax_rate:0, total:120000, unit_code:'ZZ' }],
];

/* ── Helper: forzar el ambiente de habilitación ───
   Los documentos de prueba (datos ficticios) SIEMPRE van al set de pruebas de
   la DIAN. El entorno es global por tenant: sin esto, un tenant que ya factura
   en producción y quiere habilitar otro tipo de documento (ej. Documento
   Soporte) enviaba el documento sintético con SendBillSync a PRODUCCIÓN. */
function forceTestEnvironment(tenant, cfg) {
  const plain = typeof tenant.get === 'function' ? tenant.get({ plain: true }) : { ...tenant };
  const testCfg = { ...(cfg || plain.dian_config || {}), environment: 'test' };
  return { tenant: { ...plain, dian_config: testCfg }, cfg: testCfg };
}

/* ── Helper: enviar y registrar evento ─── */
async function sendAndLog({ signedXml, cufe, number, docType, cfg, tenant, DianEvent, testSetId }) {
  logger.info(`[DIAN AutoTest] → ${docType} ${number}`);

  const dianResponse = await dianKit.sendToDian(tenant, {
    signedXml,
    invoiceNumber: number,
    cufe,
    testSetId,
  });

  const accepted = dianResponse.isValid || dianResponse.statusCode === '00';
  const pending = dianResponse.statusCode === 'PENDING' || dianResponse.statusCode === '2';
  const status = accepted ? 'accepted' : (pending ? 'sent' : (dianResponse.statusCode ? 'rejected' : 'error'));

  logger.info(`[DIAN AutoTest] ← ${docType} ${number} → ${status.toUpperCase()} | code=${dianResponse.statusCode}`);

  await DianEvent.create({
    tenant_id: tenant.id, sale_id: null,
    event_type: 'SendTestSetAsync', document_type: docType,
    invoice_number: number, cufe,
    // XML firmado tal como se envió: sin él no hay forma de revisar un
    // rechazo de habilitación (ej. FAD05e) contra lo que recibió la DIAN.
    request_xml: signedXml,
    response_raw: dianResponse.raw || JSON.stringify(dianResponse), status,
    error_message: accepted ? null : (dianResponse.statusMessage || dianResponse.statusDescription),
    is_test: true,
  }).catch(e => logger.error('[DIAN AutoTest] Error guardando DianEvent:', e.message));

  // Pendiente NO es aceptado: antes se mostraba en verde y la DIAN podía
  // haberlo rechazado (pasó: 13 rechazados en el portal, "aceptados" aquí).
  return { accepted, pending, dianResponse, status };
}

/* ─────────────────────────────────────────────────────────────
 * sendTestDocuments — envía facturas de prueba
 * ───────────────────────────────────────────────────────────── */
async function sendTestDocuments({ tenant, cfg, resolution: resolutionParam, count = 1, documentType = 'invoice' }) {
  ({ tenant, cfg } = forceTestEnvironment(tenant, cfg));
  const { DianEvent, DianResolution } = require('../../models');
  const results = [];
  const docCode = DIAN_DOC_TYPE_CODE[documentType] || '01';
  const eventDocType = DIAN_EVENT_DOC_TYPE[documentType] || 'Invoice';
  const uiLabel = UI_TYPE_LABEL[documentType] || 'factura';

  for (let i = 0; i < count; i++) {
    const transaction = await sequelize.transaction();
    let invoiceNumber = null;
    try {
      const resolution = await DianResolution.findOne({
        where: { id: resolutionParam.id },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!resolution?.is_active) throw new Error('La resolución de pruebas ya no está activa');

      const consecutive = Number(resolution.current_number);
      if (consecutive > Number(resolution.to_number)) throw new Error(`Rango agotado (hasta ${resolution.to_number})`);

      invoiceNumber = `${resolution.prefix}${consecutive}`;
      const isSupportDocument = documentType === 'support_document';
      const items = isSupportDocument
        ? TEST_ITEMS_SUPPORT_DOCUMENT[i % TEST_ITEMS_SUPPORT_DOCUMENT.length]
        : TEST_ITEMS_INVOICE[i % TEST_ITEMS_INVOICE.length];

      // Generar y firmar el XML ANTES de consumir el consecutivo: si esto
      // falla (ej. error de validación del SDK) el número no se pierde —
      // el rollback de la transacción revierte el increment de abajo.
      // Documento Soporte NO pasa por createInvoice: sus roles de
      // comprador/vendedor van invertidos respecto a una factura — ver
      // dianKitAdapter.js#createSupportDocument.
      const { signedXml, cufe } = isSupportDocument
        ? await dianKit.createSupportDocument(tenant, {
            documentNumber: invoiceNumber,
            items,
            resolution,
            seller: TEST_SELLER,
          })
        : await dianKit.createInvoice(tenant, {
            invoiceNumber,
            items,
            resolution,
            customer: TEST_BUYER,
            documentType: docCode,
            sale: TEST_SALE,
          });

      await resolution.increment('current_number', { transaction });
      await transaction.commit();

      const { accepted, dianResponse, status } = await sendAndLog({
        signedXml, cufe, number: invoiceNumber, docType: eventDocType,
        cfg, tenant, DianEvent, testSetId: resolution.test_set_id,
      });

      results.push({
        index: i + 1, type: uiLabel, invoiceNumber, cufe, accepted, signed: true, status,
        statusCode: dianResponse.statusCode,
        statusDescription: dianResponse.statusDescription,
        statusMessage: dianResponse.statusMessage,
        // Detalle específico de qué campo(s) mandatorio(s) fallaron — el
        // statusDescription suele ser un mensaje genérico ("Validación
        // contiene errores en campos mandatorios"); este array trae el
        // código y la descripción puntual de cada error reportado por DIAN.
        errors: dianResponse.errors || [],
        isFault: !accepted,
        rawPreview: dianResponse.raw?.substring(0, 1500) || null,
      });
    } catch (err) {
      if (!transaction.finished) await transaction.rollback();
      logger.error(`[DIAN AutoTest] Error ${uiLabel} ${i + 1}:`, err.message);
      results.push({ index: i + 1, type: uiLabel, invoiceNumber, accepted: false, signed: false, error: err.message, isFault: true });
    }
  }

  return results;
}

/* ─────────────────────────────────────────────────────────────
 * sendFullHabilitacionSet
 * ───────────────────────────────────────────────────────────── */
async function sendFullHabilitacionSet({ tenant, cfg, resolution: resolutionParam, documentType = 'invoice' }) {
  ({ tenant, cfg } = forceTestEnvironment(tenant, cfg));
  if (documentType !== 'invoice') {
    throw new Error('El "Set Completo de Habilitación" solo está implementado para Factura Electrónica. Use "Prueba rápida" para Documento Soporte.');
  }
  const { DianEvent, DianResolution } = require('../../models');

  const results  = [];
  const invoices = [];

  const kit = dianKit.getKit(tenant);

  /* ── FASE 1: 2 facturas (mínimo para habilitación) ── */
  logger.info('[DIAN AutoTest] ═══ FASE 1: 2 Facturas ═══');
  for (let i = 0; i < 2; i++) {
    const transaction = await sequelize.transaction();
    let invoiceNumber = null;
    try {
      const resolution = await DianResolution.findOne({
        where: { id: resolutionParam.id },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!resolution?.is_active) throw new Error('Resolución de pruebas inactiva');
      const consecutive = Number(resolution.current_number);
      if (consecutive > Number(resolution.to_number)) throw new Error(`Rango agotado (hasta ${resolution.to_number})`);

      invoiceNumber = `${resolution.prefix}${consecutive}`;
      const items = TEST_ITEMS_INVOICE[i];

      // Ver nota en sendTestDocuments: el consecutivo solo se consume si la
      // generación del XML tiene éxito.
      const { signedXml, cufe } = await dianKit.createInvoice(tenant, {
        invoiceNumber,
        items,
        resolution,
        customer: TEST_BUYER,
        documentType: DIAN_DOC_TYPE_CODE[documentType] || '01',
        sale: TEST_SALE,
      });

      await resolution.increment('current_number', { transaction });
      await transaction.commit();

      const { accepted, dianResponse, status } = await sendAndLog({
        signedXml, cufe, number: invoiceNumber, docType: DIAN_EVENT_DOC_TYPE[documentType] || 'Invoice',
        cfg, tenant, DianEvent, testSetId: resolution.test_set_id,
      });

      invoices.push({ invoiceNumber, cufe, accepted });
      results.push({
        index: i + 1, type: 'factura', label: `Factura ${i + 1}`,
        invoiceNumber, cufe, accepted, signed: true, status,
        statusCode: dianResponse.statusCode,
        statusDescription: dianResponse.statusDescription,
        statusMessage: dianResponse.statusMessage,
        // Detalle específico de qué campo(s) mandatorio(s) fallaron — el
        // statusDescription suele ser un mensaje genérico ("Validación
        // contiene errores en campos mandatorios"); este array trae el
        // código y la descripción puntual de cada error reportado por DIAN.
        errors: dianResponse.errors || [],
        isFault: !accepted,
        rawPreview: dianResponse.raw?.substring(0, 1500) || null,
      });
    } catch (err) {
      if (!transaction.finished) await transaction.rollback();
      logger.error(`[DIAN AutoTest] Error factura ${i + 1}:`, err.message);
      invoices.push({ invoiceNumber: null, cufe: null, accepted: false });
      results.push({ index: i + 1, type: 'factura', label: `Factura ${i + 1}`, invoiceNumber, accepted: false, error: err.message, isFault: true });
    }
  }

  const accepted = results.filter(r => r.accepted).length;
  logger.info(`[DIAN AutoTest] Set completo finalizado: ${accepted}/${results.length} aceptados`);
  return results;
}

/* ─────────────────────────────────────────────────────────────
 * sendPayrollTestDocument — prueba rápida de habilitación de nómina
 *
 * Envía al set de pruebas de nómina (SendTestSetAsync + GetStatusZip) el
 * Documento Soporte de Pago de un empleado REAL, con una liquidación de un
 * mes completo calculada en memoria (sueldo, auxilio de transporte, salud y
 * pensión, sin novedades). No crea periodo, PayrollDocument ni asiento
 * contable: solo consume un número de la resolución de PRUEBAS de nómina
 * y deja el DianEvent para el checklist de habilitación. Antes, la única
 * forma de habilitar era emitir un periodo real en pruebas, que quedaba
 * Emitido y con su asiento contable.
 * ───────────────────────────────────────────────────────────── */
async function sendOnePayrollTestDocument({ tenant, cfg, resolution: resolutionParam, employeeId = null, index = 1 }) {
  ({ tenant, cfg } = forceTestEnvironment(tenant, cfg));
  const { DianEvent, DianResolution, Employee } = require('../../models');
  const { liquidarEmpleado } = require('../payroll/payrollService');
  const { buildPayrollXml } = require('./payrollXmlBuilder');
  const { assertPayrollDianConfig, signPayrollXml } = require('./payrollDianAdapter');
  const dianApiService = require('./dianApiService');
  const { generateSoftwareSecurityCode } = require('@dian-kit/core');

  assertPayrollDianConfig(cfg);
  const employee = await Employee.findOne({
    where: { tenant_id: tenant.id, is_active: true, ...(employeeId ? { id: employeeId } : {}) },
    order: [['created_at', 'ASC']],
  });
  if (!employee) throw new Error('No hay empleados activos: registre al menos uno en Nómina → Empleados para la prueba.');

  // Mes calendario anterior completo, mensual: datos válidos y sin cruzarse
  // con novedades reales (no se leen novedades).
  const now = new Date();
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
  const iso = (d) => d.toISOString().slice(0, 10);
  const period = { period_type: 'mensual', start_date: iso(first), end_date: iso(last), payment_date: iso(last), excludes_salary: false };

  const transaction = await sequelize.transaction();
  let numero = null;
  try {
    const resolution = await DianResolution.findOne({ where: { id: resolutionParam.id }, transaction, lock: transaction.LOCK.UPDATE });
    if (!resolution?.is_active) throw new Error('La resolución de pruebas de nómina ya no está activa');
    const consecutive = Number(resolution.current_number);
    if (consecutive > Number(resolution.to_number)) throw new Error(`Rango agotado (hasta ${resolution.to_number})`);
    numero = `${resolution.prefix}${consecutive}`;

    const softwareSecurityCode = generateSoftwareSecurityCode(cfg.software_id_nomina, cfg.software_pin_nomina, numero);
    const liquidation = liquidarEmpleado({ employee, period, novedades: [], autoConcepts: [], diasNoRemunerados: 0, softwareSecurityCode });
    const built = buildPayrollXml({ tenant, employee, period, liquidation, numbering: { prefix: resolution.prefix, consecutivo: String(consecutive) } });
    const signedXml = await signPayrollXml(built.xml, dianKit.getKit(tenant).config.certificateData, new Date());

    await resolution.increment('current_number', { transaction });
    await transaction.commit();

    logger.info(`[DIAN AutoTest] → Payroll ${numero} (set de pruebas de nómina)`);
    const dianResponse = await dianApiService.sendTestSetAsync({
      xmlContent: signedXml, nit: cfg.nit, invoiceNumber: numero, testSetId: resolution.test_set_id,
      p12Base64: cfg.certificate_p12_base64, password: cfg.certificate_password, environment: 'test',
      // ~30 s por documento: lo que siga en proceso se consulta luego.
      pollRetries: 8,
    });
    const outcome = payrollTestOutcome(dianResponse);
    await DianEvent.create({
      tenant_id: tenant.id, sale_id: null,
      event_type: 'SendTestSetAsync', document_type: 'Payroll',
      invoice_number: numero, cufe: built.cune,
      // El XML firmado: la nota de ajuste de prueba toma de aquí la fecha de
      // generación, el trabajador y el periodo del documento que ajusta.
      request_xml: signedXml,
      response_raw: withZipKey(dianResponse), status: outcome.status,
      error_message: outcome.errorMessage,
      is_test: true,
    }).catch((e) => logger.error('[DIAN AutoTest] Error guardando DianEvent:', e.message));

    return {
      index, type: 'nomina', invoiceNumber: numero, cufe: built.cune, accepted: outcome.accepted, pending: outcome.pending, signed: true, status: outcome.status,
      employee: [employee.first_name, employee.first_surname].filter(Boolean).join(' '),
      statusCode: dianResponse.statusCode, statusDescription: dianResponse.statusDescription,
      statusMessage: dianResponse.statusMessage, errors: dianResponse.errors || [],
      isFault: !outcome.accepted && !outcome.pending, rawPreview: dianResponse.raw?.substring(0, 1500) || null,
    };
  } catch (err) {
    if (!transaction.finished) await transaction.rollback();
    logger.error('[DIAN AutoTest] Error nómina:', err.message);
    return { index, type: 'nomina', invoiceNumber: numero, accepted: false, signed: false, error: err.message, isFault: true };
  }
}

/**
 * Envía `count` nóminas de prueba (1-4) una tras otra, repartidas entre los
 * empleados activos (si hay menos empleados que documentos, se repiten: el
 * set solo exige documentos válidos y distintos, y cada uno lleva su número
 * y CUNE). Con employeeId, todas a ese empleado.
 */
async function sendPayrollTestDocument({ tenant, cfg, resolution, employeeId = null, count = 1 }) {
  const { Employee } = require('../../models');
  const n = Math.min(Math.max(parseInt(count, 10) || 1, 1), PAYROLL_TEST_MAX_BATCH);
  const employees = employeeId ? [{ id: employeeId }] : await Employee.findAll({
    where: { tenant_id: tenant.id, is_active: true }, attributes: ['id'], order: [['created_at', 'ASC']],
  });
  const results = [];
  for (let i = 0; i < n; i++) {
    const emp = employees.length ? employees[i % employees.length].id : null;
    const r = await sendOnePayrollTestDocument({ tenant, cfg, resolution, employeeId: emp, index: i + 1 });
    results.push(r);
    if (!r.signed) break; // error antes de enviar (config, empleado…): no repetirlo n veces
  }
  return results;
}

/* ─────────────────────────────────────────────────────────────
 * Nota de ajuste de nómina de PRUEBA (set de habilitación)
 *
 * La DIAN pide en el set de nómina nóminas individuales Y notas de ajuste
 * (memorias DIAN: 4 y 4; el portal muestra el mínimo exacto). La nota
 * ajusta una nómina de prueba YA ACEPTADA en el set (enviada con
 * sendPayrollTestDocument) y va siempre al ambiente de pruebas
 * (SendTestSetAsync), aunque la empresa facture en producción: no crea
 * periodo, documento, ajuste ni asiento contable.
 *
 * Resolución: la de "Nota de ajuste de nómina electrónica" de pruebas
 * (document_type payroll_adjustment, is_test). TestSetId: el de esa
 * resolución o, si no lo tiene, el de la resolución de nómina de pruebas
 * (la DIAN da un solo set para el software de nómina).
 *
 * Reemplazar: repite la liquidación del mismo trabajador y periodo del
 * documento original. Eliminar: solo identifica el documento a anular.
 * ───────────────────────────────────────────────────────────── */
/* Resultado de un envío al set de nómina. StatusCode 0 / sin código =
 * la DIAN todavía valida: queda 'sent' (pendiente) y se consulta luego con
 * refreshPayrollTestStatuses; no es un rechazo. */
const PAYROLL_TEST_MAX_BATCH = 4;
function payrollTestOutcome(r) {
  const accepted = !!(r.isValid || r.statusCode === '00');
  const pending = !accepted && (r.pending === true || require('./dianApiService').isPendingStatus(r)) && !!r.zipKey;
  const status = accepted ? 'accepted' : pending ? 'sent' : (r.statusCode ? 'rejected' : 'error');
  const errorMessage = accepted ? null
    : pending ? 'En proceso de validación en la DIAN: use "Consultar pendientes".'
    : (r.statusMessage || r.statusDescription);
  return { accepted, pending, status, errorMessage };
}
// El ZipKey se guarda con la respuesta para volver a consultar el estado.
const withZipKey = (r) => (r.zipKey ? `<!--ZipKey:${r.zipKey}-->` : '') + (r.raw || '');
const zipKeyOf = (raw) => (String(raw || '').match(/<!--ZipKey:([^>]+?)-->/) || [])[1] || null;

/**
 * Vuelve a consultar en la DIAN las nóminas y notas de ajuste de prueba que
 * quedaron "en proceso" (status 'sent', o 'rejected' con "En proceso de
 * validación" de antes de esta corrección). Con ZipKey usa GetStatusZip; sin
 * él, GetStatus con el CUNE.
 */
async function refreshPayrollTestStatuses({ tenant, cfg }) {
  ({ tenant, cfg } = forceTestEnvironment(tenant, cfg));
  const { DianEvent } = require('../../models');
  const { Op } = require('sequelize');
  const dianApiService = require('./dianApiService');
  const events = await DianEvent.findAll({
    where: {
      tenant_id: tenant.id, is_test: true, event_type: 'SendTestSetAsync',
      document_type: { [Op.in]: ['Payroll', 'PayrollAdjustment'] },
      [Op.or]: [
        { status: 'sent' },
        { status: 'rejected', error_message: { [Op.iLike]: 'En proceso de validaci%' } },
      ],
    },
    order: [['created_at', 'ASC']],
  });
  const creds = { p12Base64: cfg.certificate_p12_base64, password: cfg.certificate_password, environment: 'test' };
  const results = [];
  for (const ev of events) {
    try {
      const zipKey = zipKeyOf(ev.response_raw);
      let r = zipKey
        ? await dianApiService.getStatusZip({ zipKey, ...creds })
        : await dianApiService.getStatus({ cufe: ev.cufe, ...creds });
      r.zipKey = zipKey || ev.cufe;
      const outcome = payrollTestOutcome(r);
      await ev.update({ status: outcome.status, error_message: outcome.errorMessage, response_raw: withZipKey({ zipKey, raw: r.raw }) });
      results.push({
        type: ev.document_type === 'Payroll' ? 'nomina' : 'nota_ajuste_nomina',
        invoiceNumber: ev.invoice_number, cufe: ev.cufe, status: outcome.status,
        accepted: outcome.accepted, pending: outcome.pending,
        statusCode: r.statusCode, statusDescription: r.statusDescription,
        statusMessage: r.statusMessage, errors: r.errors || [],
        isFault: !outcome.accepted && !outcome.pending, rawPreview: r.raw?.substring(0, 1500) || null,
      });
    } catch (err) {
      results.push({ invoiceNumber: ev.invoice_number, accepted: false, error: err.message, isFault: true });
    }
  }
  return results;
}

const xmlAttr = (xml, tag, attr) => {
  const m = String(xml || '').match(new RegExp(`<${tag}\\b[^>]*\\s${attr}="([^"]*)"`));
  return m ? m[1] : null;
};

/** Nóminas de prueba aceptadas que todavía no tienen nota de ajuste aceptada. */
async function payrollTestPredecessors(tenantId) {
  const { DianEvent } = require('../../models');
  const { Op } = require('sequelize');
  const notSimulated = { [Op.or]: [{ response_raw: null }, { response_raw: { [Op.notILike]: '%"simulated":true%' } }] };
  const base = { tenant_id: tenantId, is_test: true, event_type: 'SendTestSetAsync', status: 'accepted', ...notSimulated };
  const [docs, adjustments] = await Promise.all([
    DianEvent.findAll({ where: { ...base, document_type: 'Payroll', request_xml: { [Op.ne]: null } }, order: [['created_at', 'DESC']] }),
    DianEvent.findAll({ where: { ...base, document_type: 'PayrollAdjustment' }, attributes: ['request_xml'] }),
  ]);
  const adjusted = new Set(adjustments.map((a) => xmlAttr(a.request_xml, '(?:Reemplazando|Eliminando)Predecesor', 'NumeroPred')).filter(Boolean));
  return docs
    .filter((d) => !adjusted.has(d.invoice_number))
    .map((d) => ({
      number: d.invoice_number,
      cune: d.cufe,
      fecha_gen: xmlAttr(d.request_xml, 'InformacionGeneral', 'FechaGen'),
      employee_document: xmlAttr(d.request_xml, 'Trabajador', 'NumeroDocumento'),
      employee_name: [xmlAttr(d.request_xml, 'Trabajador', 'PrimerNombre'), xmlAttr(d.request_xml, 'Trabajador', 'PrimerApellido')].filter(Boolean).join(' '),
      period_start: xmlAttr(d.request_xml, 'Periodo', 'FechaLiquidacionInicio'),
      period_end: xmlAttr(d.request_xml, 'Periodo', 'FechaLiquidacionFin'),
      sent_at: d.created_at,
    }));
}

async function sendOnePayrollAdjustmentTestDocument({ tenant, cfg, resolution: resolutionParam, testSetId, adjustmentType = 'replace', predecessorNumber = null, index = 1 }) {
  ({ tenant, cfg } = forceTestEnvironment(tenant, cfg));
  const { DianEvent, DianResolution, Employee } = require('../../models');
  const { liquidarEmpleado } = require('../payroll/payrollService');
  const { buildPayrollAdjustmentXml } = require('./payrollXmlBuilder');
  const { assertPayrollDianConfig, signPayrollXml } = require('./payrollDianAdapter');
  const dianApiService = require('./dianApiService');
  const { generateSoftwareSecurityCode } = require('@dian-kit/core');

  if (!['replace', 'delete'].includes(adjustmentType)) throw new Error('Tipo de nota inválido (reemplazar o eliminar)');
  assertPayrollDianConfig(cfg);

  const candidates = await payrollTestPredecessors(tenant.id);
  const pred = predecessorNumber ? candidates.find((c) => c.number === predecessorNumber) : candidates[candidates.length - 1];
  if (!pred) {
    throw new Error(predecessorNumber
      ? `La nómina ${predecessorNumber} no está aceptada en el set de pruebas o ya tiene nota de ajuste.`
      : 'No hay nóminas de prueba aceptadas sin nota de ajuste. Envíe primero una nómina de prueba (opción "Nómina electrónica").');
  }
  if (!pred.fecha_gen || !pred.cune) throw new Error(`No se pudo leer la fecha de generación o el CUNE de la nómina ${pred.number}.`);

  const employee = await Employee.findOne({ where: { tenant_id: tenant.id, document_number: pred.employee_document } });
  if (!employee) throw new Error(`No se encontró el empleado con documento ${pred.employee_document} de la nómina ${pred.number}.`);
  const period = { period_type: 'mensual', start_date: pred.period_start, end_date: pred.period_end, payment_date: pred.period_end, excludes_salary: false };

  const transaction = await sequelize.transaction();
  let numero = null;
  try {
    const resolution = await DianResolution.findOne({ where: { id: resolutionParam.id }, transaction, lock: transaction.LOCK.UPDATE });
    if (!resolution?.is_active) throw new Error('La resolución de pruebas de notas de ajuste de nómina ya no está activa');
    const consecutive = Number(resolution.current_number);
    if (consecutive > Number(resolution.to_number)) throw new Error(`Rango agotado (hasta ${resolution.to_number})`);
    numero = `${resolution.prefix}${consecutive}`;

    const softwareSecurityCode = generateSoftwareSecurityCode(cfg.software_id_nomina, cfg.software_pin_nomina, numero);
    const liquidation = adjustmentType === 'replace'
      ? liquidarEmpleado({ employee, period, novedades: [], autoConcepts: [], diasNoRemunerados: 0, softwareSecurityCode })
      : { softwareSecurityCode, devengados: {}, deducciones: {}, devengadosTotal: 0, deduccionesTotal: 0, paymentDates: [] };
    const built = buildPayrollAdjustmentXml({
      tenant, employee, period, liquidation,
      numbering: { prefix: resolution.prefix, consecutivo: String(consecutive) },
      adjustmentType,
      predecessor: { numeroPred: pred.number, cunePred: pred.cune, fechaGenPred: pred.fecha_gen },
    });
    const signedXml = await signPayrollXml(built.xml, dianKit.getKit(tenant).config.certificateData, new Date());

    await resolution.increment('current_number', { transaction });
    await transaction.commit();

    logger.info(`[DIAN AutoTest] → PayrollAdjustment ${numero} (${adjustmentType}) de ${pred.number} (set de pruebas de nómina)`);
    const dianResponse = await dianApiService.sendTestSetAsync({
      xmlContent: signedXml, nit: cfg.nit, invoiceNumber: numero, testSetId,
      p12Base64: cfg.certificate_p12_base64, password: cfg.certificate_password, environment: 'test',
      // ~30 s por documento: lo que siga en proceso se consulta luego.
      pollRetries: 8,
    });
    const outcome = payrollTestOutcome(dianResponse);
    await DianEvent.create({
      tenant_id: tenant.id, sale_id: null,
      event_type: 'SendTestSetAsync', document_type: 'PayrollAdjustment',
      invoice_number: numero, cufe: built.cune,
      request_xml: signedXml,
      response_raw: withZipKey(dianResponse), status: outcome.status,
      error_message: outcome.errorMessage,
      is_test: true,
    }).catch((e) => logger.error('[DIAN AutoTest] Error guardando DianEvent:', e.message));

    return {
      index, type: 'nota_ajuste_nomina', invoiceNumber: numero, cufe: built.cune, accepted: outcome.accepted, pending: outcome.pending, signed: true, status: outcome.status,
      predecessor: pred.number, adjustment_type: adjustmentType,
      employee: [employee.first_name, employee.first_surname].filter(Boolean).join(' '),
      statusCode: dianResponse.statusCode, statusDescription: dianResponse.statusDescription,
      statusMessage: dianResponse.statusMessage, errors: dianResponse.errors || [],
      isFault: !outcome.accepted && !outcome.pending, rawPreview: dianResponse.raw?.substring(0, 1500) || null,
    };
  } catch (err) {
    if (!transaction.finished) await transaction.rollback();
    logger.error('[DIAN AutoTest] Error nota de ajuste de nómina:', err.message);
    return { index, type: 'nota_ajuste_nomina', invoiceNumber: numero, predecessor: pred.number, accepted: false, signed: false, error: err.message, isFault: true };
  }
}

/**
 * Envía `count` notas de ajuste de prueba (1-4), cada una sobre la
 * siguiente nómina aceptada sin nota (o solo la indicada en
 * predecessorNumber). Se detiene cuando no quedan nóminas por ajustar.
 */
async function sendPayrollAdjustmentTestDocument({ count = 1, predecessorNumber = null, ...rest }) {
  const n = predecessorNumber ? 1 : Math.min(Math.max(parseInt(count, 10) || 1, 1), PAYROLL_TEST_MAX_BATCH);
  const results = [];
  for (let i = 0; i < n; i++) {
    if (i > 0 && !(await payrollTestPredecessors(rest.tenant.id)).length) break;
    const r = await sendOnePayrollAdjustmentTestDocument({ ...rest, predecessorNumber, index: i + 1 });
    results.push(r);
    if (!r.signed) break;
  }
  return results;
}

module.exports = { sendTestDocuments, sendFullHabilitacionSet, sendPayrollTestDocument, sendPayrollAdjustmentTestDocument, payrollTestPredecessors, refreshPayrollTestStatuses, payrollTestOutcome };
