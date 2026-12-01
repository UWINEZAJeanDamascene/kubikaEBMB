'use strict';

jest.mock('../lib/prisma', () => ({ dbClient: jest.fn() }));

const { replacePrices } = require('../controllers/priceListController');
const { runWithTx } = require('../lib/txContext');

const PRICE_LIST_ID = '111111111111111111111111';
const PRODUCT_ID = '222222222222222222222222';

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

describe('price list controller', () => {
  test('reuses the active transaction when replacing product prices', async () => {
    const queryRaw = jest.fn((sql) => {
      if (sql.includes('FROM price_lists')) return Promise.resolve([{ id: PRICE_LIST_ID }]);
      if (sql.includes('FROM products')) return Promise.resolve([{ id: PRODUCT_ID }]);
      return Promise.resolve([]);
    });
    const executeRaw = jest.fn().mockResolvedValue(1);
    // Intentionally has no $transaction method, like Prisma's interactive tx client.
    const transactionClient = { $queryRawUnsafe: queryRaw, $executeRawUnsafe: executeRaw };
    const res = response();
    const next = jest.fn();

    await runWithTx(transactionClient, () => replacePrices({
      user: { companyId: 'company-1' },
      params: { priceListId: PRICE_LIST_ID },
      body: { items: [{ productId: PRODUCT_ID, price: 1000 }] },
    }, res, next));

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Price list prices saved.', count: 1 });
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(executeRaw).toHaveBeenCalledTimes(3);
  });
});
