'use strict';

jest.mock('../models/StockBatch', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));

const StockBatch = require('../models/StockBatch');
const { setBatchRecall } = require('../controllers/stockBatchController');

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

describe('stock batch recall', () => {
  beforeEach(() => jest.clearAllMocks());

  test('requires a recorded reason before changing recall status', async () => {
    const res = response();
    await setBatchRecall({
      user: { company: { _id: 'company-1' } },
      params: { id: 'batch-1' },
      body: { recallStatus: 'recalled', reason: ' ' },
    }, res, (error) => { throw error; });

    expect(res.statusCode).toBe(422);
    expect(res.body.code).toBe('BATCH_RECALL_REASON_REQUIRED');
    expect(StockBatch.findOne).not.toHaveBeenCalled();
  });

  test('requires an authenticated actor to record a recall change', async () => {
    const res = response();
    await setBatchRecall({
      user: { company: { _id: 'company-1' } },
      params: { id: 'batch-1' },
      body: { recallStatus: 'recalled', reason: 'Manufacturer notice' },
    }, res, (error) => { throw error; });

    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('BATCH_RECALL_ACTOR_REQUIRED');
    expect(StockBatch.findOne).not.toHaveBeenCalled();
  });

  test('records who changed the recall state and quarantines recalled stock', async () => {
    const updated = { _id: 'batch-1', recallStatus: 'recalled', isQuarantined: true };
    const populate = jest.fn().mockResolvedValue(updated);
    StockBatch.findOne.mockResolvedValue({ notes: 'Received from supplier' });
    StockBatch.findOneAndUpdate.mockReturnValue({ populate });
    const res = response();

    await setBatchRecall({
      user: { id: 'manager-1', company: { _id: 'company-1' } },
      params: { id: 'batch-1' },
      body: { recallStatus: 'recalled', reason: 'Manufacturer notice R-42' },
    }, res, (error) => { throw error; });

    expect(StockBatch.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'batch-1', company: 'company-1' },
      { $set: expect.objectContaining({
        recallStatus: 'recalled',
        isQuarantined: true,
        notes: expect.stringContaining('Recall status set to recalled by manager-1: Manufacturer notice R-42'),
      }) },
      { new: true },
    );
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toBe(updated);
  });

  test('does not silently remove quarantine when a recall is cleared', async () => {
    const populate = jest.fn().mockResolvedValue({ recallStatus: 'active', isQuarantined: true });
    StockBatch.findOne.mockResolvedValue({ notes: null });
    StockBatch.findOneAndUpdate.mockReturnValue({ populate });
    const res = response();

    await setBatchRecall({
      user: { id: 'manager-1', company: { _id: 'company-1' } },
      params: { id: 'batch-1' },
      body: { recallStatus: 'active', reason: 'Supplier confirms clearance' },
    }, res, (error) => { throw error; });

    const update = StockBatch.findOneAndUpdate.mock.calls[0][1].$set;
    expect(update.recallStatus).toBe('active');
    expect(update).not.toHaveProperty('isQuarantined');
  });
});
