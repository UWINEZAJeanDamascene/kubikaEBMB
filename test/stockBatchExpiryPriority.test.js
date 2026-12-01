'use strict';

jest.mock('../models/StockBatch', () => ({
  find: jest.fn(),
  countDocuments: jest.fn(),
}));

const StockBatch = require('../models/StockBatch');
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
    select: jest.fn(() => chain),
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
});
