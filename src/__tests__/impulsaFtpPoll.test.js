// Lector del FTP de Impulsa (services/impulsa/ftpPoll.service.js) con un FTP
// falso: guarda cada archivo crudo una sola vez, lo mueve (nunca lo borra) y
// manda a error/ lo que no es JSON.
const fs = require('fs');
const path = require('path');

const mockCreated = [];
const mockHashes = new Set();
jest.mock('../models', () => ({
  ImpulsaInboundDocument: {
    findOne: jest.fn(async ({ where }) => (mockHashes.has(where.file_hash) ? { id: 'x' } : null)),
    create: jest.fn(async (row) => { mockCreated.push(row); mockHashes.add(row.file_hash); return row; }),
  },
}));
jest.mock('../config/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));

const { fetchTenantFiles, testConnection } = require('../services/impulsa/ftpPoll.service');
const { sha256 } = require('../services/impulsa/otPayload');

const FIXTURES = path.join(__dirname, 'fixtures', 'impulsa');

function fakeFtp(files) {
  const state = { files: { ...files }, moved: [], dirs: [], accessed: null, closed: false };
  const client = {
    access: jest.fn(async (opts) => { state.accessed = opts; }),
    close: jest.fn(() => { state.closed = true; }),
    cd: jest.fn(async () => {}),
    ensureDir: jest.fn(async (d) => { state.dirs.push(d); }),
    list: jest.fn(async () => Object.keys(state.files).map((name) => ({ name, isFile: true, modifiedAt: new Date('2026-10-21T14:00:00Z') }))),
    lastMod: jest.fn(async () => new Date()),
    downloadTo: jest.fn(async (stream, name) => { stream.end(state.files[name]); }),
    rename: jest.fn(async (from, to) => { state.moved.push([from, to]); delete state.files[from]; }),
  };
  return { client, state };
}

const cfg = {
  tenant_id: 't1', ftp_host: 'ftp.example.com', ftp_port: 21, ftp_user: 'u', ftp_password_enc: 'plain:secreto', ftp_dir: '/impulsa', ftp_protocol: 'ftp',
};

beforeEach(() => { mockCreated.length = 0; mockHashes.clear(); });

test('descarga, guarda pendiente y mueve a procesados/', async () => {
  const name = 'ORD_74_20261021022652.json';
  const { client, state } = fakeFtp({ [name]: fs.readFileSync(path.join(FIXTURES, name)), 'otro.txt': Buffer.from('x') });
  const stats = await fetchTenantFiles(cfg, { clientFactory: () => client });

  expect(stats).toEqual({ downloaded: 1, duplicates: 0, invalid: 0 });
  expect(state.accessed).toMatchObject({ host: 'ftp.example.com', user: 'u', password: 'secreto', secure: false });
  expect(state.dirs).toEqual(['/impulsa/procesados', '/impulsa/error']);
  expect(mockCreated[0]).toMatchObject({ tenant_id: 't1', source: 'ftp_ot', external_id: '74', file_name: name, status: 'pending' });
  expect(mockCreated[0].payload.NumeroDocumentoImpulsa).toBe(74);
  expect(state.moved).toEqual([[name, `procesados/${name}`]]);
  expect(state.files['otro.txt']).toBeDefined(); // lo que no es ORD_*.json no se toca
  expect(state.closed).toBe(true);
});

test('el mismo contenido no se guarda dos veces, pero igual se mueve', async () => {
  const name = 'ORD_74_20261021021058.json';
  const buf = fs.readFileSync(path.join(FIXTURES, name));
  mockHashes.add(sha256(buf));
  const { client, state } = fakeFtp({ [name]: buf });
  const stats = await fetchTenantFiles(cfg, { clientFactory: () => client });
  expect(stats).toEqual({ downloaded: 0, duplicates: 1, invalid: 0 });
  expect(mockCreated).toHaveLength(0);
  expect(state.moved).toEqual([[name, `procesados/${name}`]]);
});

test('un archivo que no es JSON queda en error y se mueve a error/', async () => {
  const name = 'ORD_75_20261021021058.json';
  const { client, state } = fakeFtp({ [name]: Buffer.from('﻿{roto', 'utf8') });
  const stats = await fetchTenantFiles(cfg, { clientFactory: () => client });
  expect(stats).toEqual({ downloaded: 0, duplicates: 0, invalid: 1 });
  expect(mockCreated[0]).toMatchObject({ status: 'error', external_id: '75' });
  expect(mockCreated[0].payload.raw).toBe('{roto');
  expect(mockCreated[0].last_error).toMatch(/JSON/);
  expect(state.moved).toEqual([[name, `error/${name}`]]);
});

test('si ya existe uno con ese nombre en procesados/, lo guarda con sufijo', async () => {
  const name = 'ORD_74_20261021021617.json';
  const { client, state } = fakeFtp({ [name]: fs.readFileSync(path.join(FIXTURES, name)) });
  client.rename.mockImplementationOnce(async () => { throw new Error('550 exists'); });
  await fetchTenantFiles(cfg, { clientFactory: () => client });
  expect(state.moved[0][1]).toMatch(new RegExp(`^procesados/\\d+_${name}$`));
});

test('la conexión se cierra aunque falle', async () => {
  const { client, state } = fakeFtp({});
  client.list.mockRejectedValueOnce(new Error('timeout'));
  await expect(fetchTenantFiles(cfg, { clientFactory: () => client })).rejects.toThrow('timeout');
  expect(state.closed).toBe(true);
});

test('prueba de conexión: cuenta los archivos de OT', async () => {
  const { client } = fakeFtp({ 'ORD_1_x.json': Buffer.from('{}'), 'ORD_2_x.json': Buffer.from('{}'), 'leeme.txt': Buffer.from('') });
  const r = await testConnection(cfg, { clientFactory: () => client });
  expect(r).toMatchObject({ ok: true, dir: '/impulsa', pending_files: 2 });
});

test('sin servidor o usuario no intenta conectar', async () => {
  await expect(fetchTenantFiles({ ...cfg, ftp_host: null })).rejects.toThrow(/servidor o el usuario/);
});
