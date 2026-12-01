'use strict';

jest.mock('../models/StockBatch', () => ({ findOne: jest.fn() }));
jest.mock('../models/StockMovement', () => ({ find: jest.fn() }));

const mockAllocations = {
  count: jest.fn(),
  findMany: jest.fn(),
};

jest.mock('../lib/prisma', () => ({
  dbClient: () => ({ invoiceLineBatchAllocation: mockAllocations }),
}));

const StockBatch = require('../models/StockBatch');
const StockMovement = require('../models/StockMovement');
const { getStockBatchGenealogy } = require('../controllers/stockBatchController');

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

describe('stock batch customer genealogy', () => {
  const batch = {
    _id: 'batch-1',
    batchNo: 'LOT-1',
    product: { _id: 'product-1' },
    warehouse: { _id: 'warehouse-1' },
    grn: null,
  };
  const batchQuery = {
    populate: jest.fn(),
    lean: jest.fn(),
  };
  const movementQuery = {
    sort: jest.fn(),
    select: jest.fn(),
    lean: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    batchQuery.populate.mockReturnThis();
    batchQuery.lean.mockResolvedValue(batch);
    movementQuery.sort.mockReturnThis();
    movementQuery.select.mockReturnThis();
    movementQuery.lean.mockResolvedValue([]);
    StockBatch.findOne.mockReturnValue(batchQuery);
    StockMovement.find.mockReturnValue(movementQuery);
    mockAllocations.count.mockResolvedValue(1200);
    mockAllocations.findMany.mockResolvedValue([]);
  });

  test('pages invoice allocations with a Prisma take within the HTTP read limit', async () => {
    const res = response();
    await getStockBatchGenealogy({
      user: { company: { _id: 'company-1' } },
      params: { id: 'batch-1' },
      query: { page: '2', limit: '500' },
    }, res, (error) => { throw error; });

    expect(mockAllocations.findMany).toHaveBeenCalledWith(expect.objectContaining({
      skip: 500,
      take: 500,
    }));
    expect(res.body.data.genealogy.soldToCustomersPagination).toEqual({
      page: 2,
      limit: 500,
      total: 1200,
      totalPages: 3,
    });
  });

  test('rejects page sizes above the HTTP query limit', async () => {
    const res = response();
    let forwardedError;
    await getStockBatchGenealogy({
      user: { company: { _id: 'company-1' } },
      params: { id: 'batch-1' },
      query: { limit: '501' },
    }, res, (error) => { forwardedError = error; });

    expect(forwardedError).toMatchObject({ code: 'QUERY_LIMIT_EXCEEDED', statusCode: 413 });
    expect(StockBatch.findOne).not.toHaveBeenCalled();
  });

  test('does not call a sale unlinked when its allocation is on another page', async () => {
    movementQuery.lean.mockResolvedValue([{
      batchNumber: 'LOT-1',
      referenceModel: 'invoice',
      referenceType: 'invoice',
      referenceDocument: 'invoice-1',
      referenceNumber: 'INV-1',
      createdAt: new Date('2026-11-01T00:00:00.000Z'),
    }]);
    mockAllocations.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ invoiceId: 'invoice-1' }]);
    const res = response();

    await getStockBatchGenealogy({
      user: { company: { _id: 'company-1' } },
      params: { id: 'batch-1' },
      query: { page: '2', limit: '500' },
    }, res, (error) => { throw error; });

    expect(mockAllocations.findMany).toHaveBeenCalledTimes(2);
    expect(mockAllocations.findMany).toHaveBeenLastCalledWith({
      where: {
        companyId: 'company-1',
        stockBatchId: 'batch-1',
        invoiceId: { in: ['invoice-1'] },
      },
      select: { invoiceId: true },
      take: 1,
    });
    expect(res.body.data.genealogy.unlinkedInvoiceSales).toEqual([]);
  });
});
