'use strict';

jest.mock('../models/StockBatch', () => ({
  find: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../models/Product', () => ({ find: jest.fn() }));

const StockBatch = require('../models/StockBatch');
const Product = require('../models/Product');
const { getStockBatches } = require('../controllers/stockBatchController');
const { translateSort } = require('../utils/prismaCompat');

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function query(rows, state) {
  const chain = {
    select: jest.fn((value) => { state.select = value; return chain; }),
    populate: jest.fn(() => chain),
    sort: jest.fn((value) => { state.sort = value; return chain; }),
    skip: jest.fn((value) => { state.skip = value; return chain; }),
    limit: jest.fn((value) => { state.limit = value; return chain; }),
    lean: jest.fn().mockResolvedValue(rows),
  };
  return chain;
}

describe('Pharmacy batch expiry ordering', () => {
  beforeEach(() => jest.clearAllMocks());

  test('paginates Pharmacy batches by expiry and keeps undated batches last', async () => {
    const state = {};
    const pageRows = [
      { _id: 'expired', expiryDate: new Date('2026-01-01') },
      { _id: 'soon', expiryDate: new Date('2026-12-01') },
    ];
    StockBatch.find.mockReturnValue(query(pageRows, state));
    StockBatch.countDocuments.mockResolvedValue(52);
    const res = response();

    await getStockBatches({
      user: { company: { _id: 'company-1' } },
      query: { page: '2', limit: '2', expiryPriority: 'true' },
    }, res, (error) => { throw error; });

    expect(StockBatch.find).toHaveBeenCalledWith({ company: 'company-1' });
    expect(state.sort).toEqual({ expiryDate: { sort: 'asc', nulls: 'last' }, createdAt: -1 });
    expect(state.select).toContain('reservedQuantity');
    expect(state.skip).toBe(2);
    expect(state.limit).toBe(2);
    expect(res.body.data).toEqual(pageRows);
    expect(res.body.pagination.total).toBe(52);
  });

  test('translates nullable sort ordering for Prisma', () => {
    expect(translateSort({
      expiryDate: { sort: 'asc', nulls: 'last' },
      createdAt: -1,
    }, {
      expiryDate: { target: 'expiryDate' },
      createdAt: { target: 'createdAt' },
    })).toEqual([
      { expiryDate: { sort: 'asc', nulls: 'last' } },
      { createdAt: 'desc' },
    ]);
  });

  test('searches batch number, lot number, and matching medicine names or SKUs', async () => {
    const productQuery = {
      select: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([{ _id: 'product-1' }]),
    };
    Product.find.mockReturnValue(productQuery);
    StockBatch.find.mockReturnValue(query([], {}));
    StockBatch.countDocuments.mockResolvedValue(0);
    const res = response();

    await getStockBatches({
      user: { company: { _id: 'company-1' } },
      query: { search: 'Paracetamol (500mg)', page: '1', limit: '10' },
    }, res, (error) => { throw error; });

    expect(Product.find).toHaveBeenCalledWith({
      company: 'company-1',
      $or: [
        { name: expect.any(RegExp) },
        { sku: expect.any(RegExp) },
      ],
    });
    const batchQuery = StockBatch.find.mock.calls[0][0];
    expect(batchQuery.company).toBe('company-1');
    expect(batchQuery.$or).toEqual([
      { batchNo: /Paracetamol \(500mg\)/i },
      { lotNumber: /Paracetamol \(500mg\)/i },
      { product: { $in: ['product-1'] } },
    ]);
    expect(res.body.success).toBe(true);
  });
});
