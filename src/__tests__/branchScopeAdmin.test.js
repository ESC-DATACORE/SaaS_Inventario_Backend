// Admin con sedes asignadas queda limitado a ellas; sin sedes, ve todas.
const mockGetUserBranches = jest.fn();
const mockGetAdminBranch = jest.fn();
jest.mock('../services/requestCache', () => ({
  getUserBranches: (...a) => mockGetUserBranches(...a),
  getAdminBranch: (...a) => mockGetAdminBranch(...a),
}));

const { branchMiddleware } = require('../middleware/branch');
const { resolveBranchFilter, seesAllBranches } = require('../utils/branchFilter');

const NORTE = { branch_id: 'b-norte', is_default: true, branch: { id: 'b-norte' } };

function run(req) {
  return new Promise((resolve) => {
    const res = { status: (code) => ({ json: (body) => resolve({ code, body }) }) };
    branchMiddleware(req, res, () => resolve({ code: 'next' }));
  });
}

beforeEach(() => {
  mockGetUserBranches.mockReset();
  mockGetAdminBranch.mockReset();
});

test('admin sin sedes asignadas opera cualquier sede y ve todas', async () => {
  mockGetUserBranches.mockResolvedValue([]);
  mockGetAdminBranch.mockResolvedValue({ id: 'b-sur' });
  const req = { user: { id: 'u', role: 'admin' }, tenant_id: 't', headers: { 'x-branch-id': 'b-sur' }, query: {} };
  expect((await run(req)).code).toBe('next');
  expect(req.branch_id).toBe('b-sur');
  expect(seesAllBranches(req)).toBe(true);
  expect(resolveBranchFilter(req)).toBeNull();
});

test('admin con sede asignada no puede operar otra sede', async () => {
  mockGetUserBranches.mockResolvedValue([NORTE]);
  const req = { user: { id: 'u', role: 'admin' }, tenant_id: 't', headers: { 'x-branch-id': 'b-sur' }, query: {} };
  const r = await run(req);
  expect(r.code).toBe(403);
  expect(r.body.code).toBe('BRANCH_NOT_ALLOWED');
  expect(mockGetAdminBranch).not.toHaveBeenCalled();
});

test('admin con sede asignada queda en ella y los listados se filtran', async () => {
  mockGetUserBranches.mockResolvedValue([NORTE]);
  const req = { user: { id: 'u', role: 'admin' }, tenant_id: 't', headers: {}, query: { branch_id: 'b-sur' } };
  expect((await run(req)).code).toBe('next');
  expect(req.branch_id).toBe('b-norte');
  expect(seesAllBranches(req)).toBe(false);
  // ?branch_id de otra sede se ignora
  expect(resolveBranchFilter(req)).toBe('b-norte');
});

test('otros roles siguen limitados a sus sedes', async () => {
  mockGetUserBranches.mockResolvedValue([NORTE]);
  const req = { user: { id: 'u', role: 'seller' }, tenant_id: 't', headers: {}, query: {} };
  expect((await run(req)).code).toBe('next');
  expect(req.branch_id).toBe('b-norte');
  expect(resolveBranchFilter(req)).toBe('b-norte');
});
