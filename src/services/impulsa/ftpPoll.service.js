// backend/src/services/impulsa/ftpPoll.service.js
//
// Lector del FTP donde el evento de Impulsa deja un archivo por cada cambio de
// estado de una OT. Por cada empresa con la integración activa:
//   1. lista ORD_*.json en su carpeta,
//   2. guarda cada archivo crudo en impulsa_inbound_documents (si el mismo
//      contenido ya llegó, no lo duplica),
//   3. lo MUEVE a procesados/ (o a error/ si no es JSON): nunca lo borra,
//   4. procesa lo pendiente (inbound.service.js → otImport.service.js).
//
// Corre desde jobs/scheduler.js ('impulsa-ot-ftp-poll'). Ver Plan_Integracion_Impulsa.md §6 Fase 1.

const { PassThrough } = require('stream');
const logger = require('../../config/logger');
const { decryptToken } = require('../../utils/metaTokenCrypto');
const { parseOtFile, sha256, normalizeOt, externalIdFromFileName, stripBom } = require('./otPayload');

const FILE_RE = /^ORD_.*\.json$/i;
const MAX_FILES_PER_RUN = 200;
const DONE_DIR = 'procesados';
const ERROR_DIR = 'error';

function ftpConnectOptions(cfg) {
  return {
    host: cfg.ftp_host,
    port: cfg.ftp_port || 21,
    user: cfg.ftp_user,
    password: decryptToken(cfg.ftp_password_enc) || '',
    secure: cfg.ftp_protocol === 'ftps',
  };
}

/** Abre una conexión, corre fn(client) y la cierra siempre. */
async function withFtp(cfg, fn, { clientFactory } = {}) {
  if (!cfg.ftp_host || !cfg.ftp_user) throw new Error('Falta el servidor o el usuario del FTP');
  const client = clientFactory ? clientFactory() : new (require('basic-ftp').Client)(30000);
  try {
    await client.access(ftpConnectOptions(cfg));
    return await fn(client);
  } finally {
    client.close();
  }
}

async function downloadBuffer(client, name) {
  const chunks = [];
  const sink = new PassThrough();
  sink.on('data', (c) => chunks.push(c));
  await client.downloadTo(sink, name);
  return Buffer.concat(chunks);
}

async function ensureSubdirs(client, baseDir) {
  for (const sub of [DONE_DIR, ERROR_DIR]) {
    // ensureDir crea la ruta y entra en ella; se vuelve a la carpeta base.
    // eslint-disable-next-line no-await-in-loop
    await client.ensureDir(`${baseDir.replace(/\/+$/, '')}/${sub}`);
    // eslint-disable-next-line no-await-in-loop
    await client.cd(baseDir);
  }
}

async function moveTo(client, name, sub) {
  try {
    await client.rename(name, `${sub}/${name}`);
  } catch {
    // Ya existía uno con ese nombre: se conserva con sufijo.
    await client.rename(name, `${sub}/${Date.now()}_${name}`);
  }
}

/** Prueba de conexión para el superadmin: entra a la carpeta y cuenta los archivos de OT. */
async function testConnection(cfg, opts) {
  return withFtp(cfg, async (client) => {
    const dir = cfg.ftp_dir || '/';
    await client.cd(dir);
    const list = await client.list();
    const files = list.filter((f) => f.isFile && FILE_RE.test(f.name));
    return { ok: true, dir, pending_files: files.length, sample: files.slice(0, 5).map((f) => f.name) };
  }, opts);
}

/**
 * Descarga lo nuevo del FTP de una empresa y lo deja en staging. Debe correr
 * dentro del schema del tenant. Devuelve { downloaded, duplicates, invalid }.
 */
async function fetchTenantFiles(cfg, opts = {}) {
  const { ImpulsaInboundDocument } = require('../../models');
  const tenantId = cfg.tenant_id;
  const stats = { downloaded: 0, duplicates: 0, invalid: 0 };

  await withFtp(cfg, async (client) => {
    const dir = cfg.ftp_dir || '/';
    await client.cd(dir);
    await ensureSubdirs(client, dir);
    const list = await client.list();
    const files = list
      .filter((f) => f.isFile && FILE_RE.test(f.name))
      .slice(0, MAX_FILES_PER_RUN);

    for (const f of files) {
      /* eslint-disable no-await-in-loop -- una conexión FTP, archivo por archivo */
      const content = await downloadBuffer(client, f.name);
      const hash = sha256(content);
      let mtime = f.modifiedAt || null;
      if (!mtime) {
        try { mtime = await client.lastMod(f.name); } catch { mtime = null; }
      }

      const exists = await ImpulsaInboundDocument.findOne({ where: { tenant_id: tenantId, file_hash: hash }, attributes: ['id'] });
      if (exists) {
        stats.duplicates += 1;
        await moveTo(client, f.name, DONE_DIR);
        continue;
      }

      let payload;
      let externalId = externalIdFromFileName(f.name);
      let status = 'pending';
      let lastError = null;
      try {
        payload = parseOtFile(content);
        try {
          externalId = normalizeOt(payload, { fileName: f.name }).externalId;
        } catch { /* el procesador lo marcará en error con el motivo */ }
      } catch (err) {
        payload = { raw: stripBom(content.toString('utf8')).slice(0, 20000) };
        status = 'error';
        lastError = err.message;
      }

      await ImpulsaInboundDocument.create({
        tenant_id: tenantId,
        source: 'ftp_ot',
        external_id: externalId,
        file_name: f.name,
        file_hash: hash,
        remote_mtime: mtime,
        payload,
        status,
        last_error: lastError,
      });
      if (status === 'error') {
        stats.invalid += 1;
        await moveTo(client, f.name, ERROR_DIR);
      } else {
        stats.downloaded += 1;
        await moveTo(client, f.name, DONE_DIR);
      }
      /* eslint-enable no-await-in-loop */
    }
  }, opts);

  return stats;
}

// Neon cobra por tenerla despierta: sin empresas con FTP activo el job no
// consulta la BD más que cada 15 minutos (ver scheduler.js, shouldRun).
const IDLE_RECHECK_MS = 15 * 60 * 1000;
let idleSince = 0;
function hasWork() {
  return !idleSince || Date.now() - idleSince > IDLE_RECHECK_MS;
}
function markActive() {
  idleSince = 0;
}

/** Job: todas las empresas con la integración y el FTP activos. */
async function pollAllTenants() {
  const { ImpulsaTenantConfig, Tenant } = require('../../models');
  const { runWithTenantSchema } = require('../../config/tenantContext');
  const { processPending } = require('./inbound.service');

  const configs = await ImpulsaTenantConfig.findAll({
    where: { enabled: true, ftp_enabled: true },
    include: [{ model: Tenant, as: 'tenant', attributes: ['id', 'schema_name', 'is_active'], where: { is_active: true } }],
  });
  idleSince = configs.length ? 0 : Date.now();

  const results = [];
  for (const cfg of configs) {
    const startedAt = new Date();
    try {
      // eslint-disable-next-line no-await-in-loop -- una empresa a la vez
      const r = await runWithTenantSchema(cfg.tenant.schema_name || null, async () => {
        const stats = await fetchTenantFiles(cfg);
        const processed = await processPending(cfg.tenant_id);
        return { ...stats, processed: processed.length };
      });
      // eslint-disable-next-line no-await-in-loop
      await cfg.update({ last_ftp_poll_at: startedAt, last_ftp_ok_at: new Date(), last_error: null, last_error_at: null });
      results.push({ tenant_id: cfg.tenant_id, ...r });
    } catch (err) {
      logger.warn(`[impulsa-ftp] Empresa ${cfg.tenant_id}: ${err.message}`);
      // eslint-disable-next-line no-await-in-loop
      await cfg.update({ last_ftp_poll_at: startedAt, last_error: String(err.message).slice(0, 2000), last_error_at: new Date() });
      results.push({ tenant_id: cfg.tenant_id, error: err.message });
    }
  }
  return results;
}

module.exports = { pollAllTenants, fetchTenantFiles, testConnection, withFtp, hasWork, markActive, FILE_RE };
