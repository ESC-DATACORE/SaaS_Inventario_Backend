// backend/src/services/impulsa/otPayload.js
//
// Lectura del archivo de OT que deja el evento de Impulsa por FTP
// (ORD_{NumeroDocumentoImpulsa}_{fecha}.json). Funciones puras: no tocan BD.
//
// Lo verificado en el ambiente de pruebas (Plan_Integracion_Impulsa.md §2.1):
//  - UTF-8 con BOM.
//  - Cada archivo es la foto completa de la OT (todas las líneas).
//  - ValorServicio es el TOTAL de la línea, con IVA incluido.
//  - TarifaIVA y ValorTotal del encabezado no son confiables: no se usan.
//  - Repuestos y mano de obra llegan con la misma forma (sin tipo de línea).
//  - No llega el estado de la OT (si algún día llega, se guarda).

const crypto = require('crypto');

class ImpulsaPayloadError extends Error {}

function stripBom(text) {
  return String(text || '').replace(/^﻿/, '');
}

/** Buffer o texto del archivo → objeto. Lanza ImpulsaPayloadError si no es JSON. */
function parseOtFile(content) {
  const text = stripBom(Buffer.isBuffer(content) ? content.toString('utf8') : content).trim();
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ImpulsaPayloadError(`El archivo no es un JSON válido: ${e.message}`);
  }
}

function sha256(content) {
  return crypto.createHash('sha256').update(Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')).digest('hex');
}

const str = (v) => (v === null || v === undefined ? '' : String(v).trim());
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n) => Math.round(n * 100) / 100;

/** Número de OT de Impulsa del nombre del archivo (respaldo si el JSON no lo trae). */
function externalIdFromFileName(fileName) {
  const m = /^ORD_(\d+)_/i.exec(String(fileName || ''));
  return m ? m[1] : null;
}

/**
 * Normaliza el JSON de la OT. Lanza ImpulsaPayloadError si faltan los datos
 * sin los cuales no se puede armar nada (número de OT, cliente, placa).
 */
function normalizeOt(raw, { fileName } = {}) {
  if (!raw || typeof raw !== 'object') throw new ImpulsaPayloadError('El archivo está vacío');
  if (raw.TipoDocumento && raw.TipoDocumento !== 'OrdenTrabajo') {
    throw new ImpulsaPayloadError(`Tipo de documento no soportado: ${raw.TipoDocumento}`);
  }

  const externalId = str(raw.NumeroDocumentoImpulsa) || externalIdFromFileName(fileName);
  if (!externalId) throw new ImpulsaPayloadError('Falta NumeroDocumentoImpulsa');

  const c = raw.Cliente || {};
  const taxId = str(c.Nit).replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  if (!taxId) throw new ImpulsaPayloadError('Falta el documento del cliente (Cliente.Nit)');

  const v = raw.Vehiculo || {};
  const plate = str(v.Placa).toUpperCase();
  if (!plate) throw new ImpulsaPayloadError('Falta la placa del vehículo (Vehiculo.Placa)');

  const dept = str(c.CodDepartamento).replace(/\D/g, '');
  const city = str(c.CodCiudad).replace(/\D/g, '');
  const cityCode = dept && city ? `${dept.padStart(2, '0')}${city.padStart(3, '0')}` : null;

  const documentType = str(c.TipoDocumento) || '13';
  const firstName = [str(c.Nombre1), str(c.Nombre2)].filter(Boolean).join(' ');
  const lastName = [str(c.Apellido1), str(c.Apellido2)].filter(Boolean).join(' ');

  const lines = (Array.isArray(raw.Detalles) ? raw.Detalles : []).map((d, idx) => {
    const quantity = num(d.CantidadServicio) || 0;
    const lineTotal = round2(num(d.ValorServicio));
    return {
      item: d.Item ?? idx + 1,
      code: str(d.CodReferenciaServicio).toUpperCase(),
      description: str(d.DescripcionServicio),
      warehouseCode: str(d.CodBodega) || null,
      quantity,
      lineTotal,
      // ValorServicio es el total de la línea (2 × 50.000 llega como 100.000).
      unitPrice: quantity > 0 ? round2(lineTotal / quantity) : 0,
      discount: num(d.DescuentoServicio),
    };
  });

  const rawStatus = raw.CodEstado ?? raw.Estado ?? raw.CodigoEstado ?? null;

  return {
    externalId,
    date: raw.FechaDocumento ? new Date(raw.FechaDocumento) : null,
    orderTypeCode: str(raw.CodTipoOrden) || null,
    mileage: num(raw.Kilometraje) > 0 ? Math.round(num(raw.Kilometraje)) : null,
    notes: str(raw.Observaciones) || null,
    branchCode: str(raw.CodSucursal) || null,
    status: rawStatus === null ? null : str(rawStatus),
    declaredTotal: num(raw.ValorTotal),
    customer: {
      documentType,
      taxId,
      dv: str(c.DV) || null,
      isCompany: documentType === '31',
      firstName,
      lastName,
      businessName: str(c.RazonSocial) || [firstName, lastName].filter(Boolean).join(' '),
      cityCode,
      cityName: str(c.Ciudad) || null,
      deptName: str(c.Departamento) || null,
      address: str(c.Direccion) || null,
      phone: str(c.Telefonos) || null,
      email: str(c.Email).toLowerCase() || null,
      paymentTerms: Math.max(0, Math.round(num(c.PlazoCredito))),
      flags: {
        granContribuyente: num(c.GranContribuyen) === 1,
        autoRetenedor: num(c.AutoRetenedor) === 1,
        simplificado: num(c.Simplificado) === 1,
      },
    },
    vehicle: {
      plate,
      vin: str(v.Chasis) || str(v.VIN) || null,
      engineNumber: str(v.Motor) || null,
      brand: str(v.Marca) || null,
      // En Impulsa "Modelo" es la línea (BOXER CT 100) y "AnoModelo" el año.
      model: str(v.Modelo) || str(v.Linea) || null,
      year: /^\d{4}$/.test(str(v.AnoModelo)) ? Number(str(v.AnoModelo)) : null,
      color: str(v.Color) || null,
    },
    lines,
  };
}

/**
 * Firma de las líneas (código, cantidad, total), sin importar el orden en que
 * Impulsa las numere: dos archivos con la misma firma son la misma OT para
 * efectos de facturar (el evento se puede disparar varias veces sin cambios).
 */
function linesSignature(lines) {
  const parts = lines
    .map((l) => `${l.code}|${l.quantity}|${l.lineTotal}|${l.discount}`)
    .sort();
  return crypto.createHash('sha1').update(parts.join('\n')).digest('hex');
}

module.exports = {
  ImpulsaPayloadError,
  stripBom,
  parseOtFile,
  sha256,
  normalizeOt,
  linesSignature,
  externalIdFromFileName,
};
