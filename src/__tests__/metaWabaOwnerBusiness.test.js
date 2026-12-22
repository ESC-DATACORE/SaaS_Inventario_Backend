jest.mock('axios');
const axios = require('axios');
const { getWabaOwnerBusiness } = require('../services/meta/metaClient');

describe('getWabaOwnerBusiness', () => {
  beforeEach(() => axios.get.mockReset());

  test('lee el portafolio dueño de la WABA con nombre y verificación', async () => {
    axios.get
      .mockResolvedValueOnce({ data: { owner_business_info: { id: '99', name: 'ACME' } } })
      .mockResolvedValueOnce({ data: { id: '99', name: 'ACME SAS', verification_status: 'verified' } });
    const r = await getWabaOwnerBusiness({ wabaId: '123', accessToken: 't' });
    expect(r).toEqual({ id: '99', name: 'ACME SAS', verification_status: 'verified' });
    expect(axios.get.mock.calls[0][0]).toMatch(/\/123$/);
    expect(axios.get.mock.calls[1][0]).toMatch(/\/99$/);
    expect(axios.get.mock.calls[1][1].params.fields).toContain('verification_status');
  });

  test('sin business_management queda lo que trae la WABA', async () => {
    axios.get
      .mockResolvedValueOnce({ data: { owner_business_info: { id: '99', name: 'ACME' } } })
      .mockRejectedValueOnce(new Error('(#200) Requires business_management permission'));
    const r = await getWabaOwnerBusiness({ wabaId: '123', accessToken: 't' });
    expect(r).toEqual({ id: '99', name: 'ACME', verification_status: null });
  });

  test('WABA sin dueño visible → null', async () => {
    axios.get.mockResolvedValueOnce({ data: {} });
    expect(await getWabaOwnerBusiness({ wabaId: '123', accessToken: 't' })).toBeNull();
  });
});
