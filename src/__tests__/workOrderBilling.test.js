const { Op } = require('sequelize');
const { billingCustomerId, billingCustomer, billedToWhere } = require('../services/workshop/workOrderBilling');

describe('workOrderBilling', () => {
  const owner = { id: 'owner' };
  const driver = { id: 'driver' };

  it('factura al propietario si no hay conductor', () => {
    const order = { customer_id: 'owner', driver_customer_id: null, customer: owner, driver: null };
    expect(billingCustomerId(order)).toBe('owner');
    expect(billingCustomer(order)).toBe(owner);
  });

  it('factura al conductor si es distinto al propietario', () => {
    const order = { customer_id: 'owner', driver_customer_id: 'driver', customer: owner, driver };
    expect(billingCustomerId(order)).toBe('driver');
    expect(billingCustomer(order)).toBe(driver);
  });

  it('sin cliente ni conductor devuelve null', () => {
    expect(billingCustomerId({})).toBeNull();
    expect(billingCustomerId(null)).toBeNull();
  });

  it('factura al tercero del tipo de orden (garantía SYM) antes que al conductor o al propietario', () => {
    const sym = { id: 'sym' };
    const order = { customer_id: 'owner', driver_customer_id: 'driver', bill_to_customer_id: 'sym', customer: owner, driver, bill_to: sym };
    expect(billingCustomerId(order)).toBe('sym');
    expect(billingCustomer(order)).toBe(sym);
  });

  it('where: OT del tercero, o del conductor sin tercero, o del propietario sin ninguno', () => {
    expect(billedToWhere('c1')).toEqual({
      [Op.or]: [
        { bill_to_customer_id: 'c1' },
        { bill_to_customer_id: null, driver_customer_id: 'c1' },
        { bill_to_customer_id: null, driver_customer_id: null, customer_id: 'c1' },
      ],
    });
  });

  describe('cobro dividido', () => {
    const { itemPayer, splitItemsByPayer, ownCustomerId, ownCustomer } = require('../services/workshop/workOrderBilling');
    const part = { id: 'p', item_type: 'repuesto' };
    const labor = { id: 'l', item_type: 'mano_obra' };
    const service = { id: 's', item_type: 'servicio' };
    const free = { id: 'f', item_type: 'free_line' };
    const withThirdParty = { customer_id: 'owner', bill_to_customer_id: 'sym', customer: owner };

    it('sin tercero todo lo paga el cliente, aunque la línea diga otra cosa', () => {
      expect(itemPayer({ ...labor, paid_by: 'third_party' }, { customer_id: 'owner' }, { third_party_scope: 'labor' })).toBe('customer');
    });

    it("regla 'all' (o tipo sin regla): todo al tercero", () => {
      expect(itemPayer(part, withThirdParty, { third_party_scope: 'all' })).toBe('third_party');
      expect(itemPayer(part, withThirdParty, null)).toBe('third_party');
    });

    it("regla 'labor': mano de obra, servicios y líneas libres al tercero; repuestos al cliente", () => {
      const type = { third_party_scope: 'labor' };
      const { thirdParty, customer } = splitItemsByPayer([part, labor, service, free], withThirdParty, type);
      expect(thirdParty.map((i) => i.id)).toEqual(['l', 's', 'f']);
      expect(customer.map((i) => i.id)).toEqual(['p']);
    });

    it("regla 'parts': repuestos al tercero, el resto al cliente", () => {
      const { thirdParty, customer } = splitItemsByPayer([part, labor], withThirdParty, { third_party_scope: 'parts' });
      expect(thirdParty.map((i) => i.id)).toEqual(['p']);
      expect(customer.map((i) => i.id)).toEqual(['l']);
    });

    it('el ajuste de la línea gana sobre la regla del tipo', () => {
      const type = { third_party_scope: 'labor' };
      expect(itemPayer({ ...part, paid_by: 'third_party' }, withThirdParty, type)).toBe('third_party');
      expect(itemPayer({ ...labor, paid_by: 'customer' }, withThirdParty, type)).toBe('customer');
    });

    it('la parte del cliente va al conductor si lo hay, nunca al tercero', () => {
      expect(ownCustomerId(withThirdParty)).toBe('owner');
      expect(ownCustomer(withThirdParty)).toBe(owner);
      const withDriver = { ...withThirdParty, driver_customer_id: 'driver', driver };
      expect(ownCustomerId(withDriver)).toBe('driver');
      expect(ownCustomer(withDriver)).toBe(driver);
    });
  });
});
