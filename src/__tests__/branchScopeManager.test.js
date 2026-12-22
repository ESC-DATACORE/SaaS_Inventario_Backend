// Alcance por sede: el gerente (y cualquier rol distinto de admin sin sedes
// asignadas) solo ve su sede; el branch_id de la URL solo filtra para el admin.
jest.mock('../models', () => ({
  Warehouse: { findAll: jest.fn(async ({ where }) => (where.branch_id === 'b1' ? [{ id: 'w1' }, { id: 'w2' }] : [{ id: 'w9' }])) },
}));
jest.mock('../utils/remisionVisibility', () => ({
  shouldHideRemisiones: () => false,
  consolidatedExclusionWhere: () => ({}),
}));

const { Op } = require('sequelize');
const { resolveBranchFilter, scopeWarehouseWhere } = require('../utils/branchFilter');
const { receivableWhere } = require('../utils/receivables');

const manager = (extra = {}) => ({ user: { role: 'manager', tenant_id: 't' }, tenant_id: 't', branch_id: 'b1', branch_restricted: true, query: {}, ...extra });
const admin = (extra = {}) => ({ user: { role: 'admin', tenant_id: 't' }, tenant_id: 't', branch_id: 'b1', branch_restricted: false, query: {}, ...extra });

describe('alcance por sede del gerente', () => {
  it('el gerente queda en su sede aunque pida otra por la URL', () => {
    expect(resolveBranchFilter(manager({ query: { branch_id: 'b2' } }))).toBe('b1');
  });

  it('el admin sin sedes asignadas ve todo y filtra solo si lo pide', () => {
    expect(resolveBranchFilter(admin())).toBeNull();
    expect(resolveBranchFilter(admin({ query: { branch_id: 'b2' } }))).toBe('b2');
  });

  it('cartera: el gerente solo ve documentos de su sede', () => {
    expect(receivableWhere(manager()).branch_id).toBe('b1');
    expect(receivableWhere(admin()).branch_id).toBeUndefined();
  });

  it('documentos por bodega: el gerente solo ve las bodegas de su sede', async () => {
    expect(await scopeWarehouseWhere(manager(), {})).toEqual({ warehouse_id: { [Op.in]: ['w1', 'w2'] } });
  });

  it('una bodega de otra sede pedida por la URL deja la consulta vacía', async () => {
    expect(await scopeWarehouseWhere(manager(), { warehouse_id: 'w9' })).toEqual({ warehouse_id: { [Op.in]: [] } });
    expect(await scopeWarehouseWhere(manager(), { warehouse_id: 'w2' })).toEqual({ warehouse_id: 'w2' });
  });

  it('el admin sin sedes asignadas no se restringe por bodega', async () => {
    expect(await scopeWarehouseWhere(admin(), { status: 'draft' })).toEqual({ status: 'draft' });
  });
});
