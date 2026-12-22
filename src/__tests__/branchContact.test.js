jest.mock('../models', () => ({ Branch: { count: jest.fn(), findByPk: jest.fn() } }));
const { Branch } = require('../models');
const { tenantForBranch, applyBranchContact, invalidateBranchContactCache } = require('../utils/branchContact');

const tenant = { id: 't1', company_name: 'Zona Motriz', tax_id: '900', address: 'Cra 50, Medellín', phone: '604 1', email: 'info@zm.co' };
const sur = { id: 'b1', name: 'Sede Sur', address: 'Calle 30 # 65-12', city: 'Medellín', phone: '300 1', email: null };

describe('datos de contacto por sede', () => {
  beforeEach(() => { invalidateBranchContactCache(); Branch.count.mockReset(); Branch.findByPk.mockReset(); });

  test('con varias sedes usa dirección, teléfono y nombre de la sede; NIT y nombre de la empresa', async () => {
    Branch.count.mockResolvedValue(2);
    const t = await tenantForBranch(tenant, sur);
    expect(t).toMatchObject({
      company_name: 'Zona Motriz', tax_id: '900',
      address: 'Sede Sur · Calle 30 # 65-12, Medellín', phone: '300 1', email: 'info@zm.co', branch_name: 'Sede Sur',
    });
  });

  test('acepta el id de la sede', async () => {
    Branch.count.mockResolvedValue(3);
    Branch.findByPk.mockResolvedValue(sur);
    expect((await tenantForBranch(tenant, 'b1')).phone).toBe('300 1');
  });

  test('con una sola sede o sin sede deja los datos de la empresa', async () => {
    Branch.count.mockResolvedValue(1);
    expect(await tenantForBranch(tenant, sur)).toBe(tenant);
    expect(await tenantForBranch(tenant, null)).toBe(tenant);
  });

  test('si falla la consulta usa los datos de la empresa', async () => {
    Branch.count.mockRejectedValue(new Error('db'));
    expect(await tenantForBranch(tenant, sur)).toBe(tenant);
  });

  test('sede sin dirección conserva la de la empresa con el nombre de la sede', () => {
    expect(applyBranchContact(tenant, { name: 'Norte' }).address).toBe('Sede Norte · Cra 50, Medellín');
  });
});
