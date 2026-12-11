jest.mock('../models/StockBatch', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../models/InventoryBatch', () => ({ find: jest.fn() }));
jest.mock('../models/StockSerialNumber', () => ({ find: jest.fn() }));
const mockBatchUpdate = jest.fn();
jest.mock('../lib/prisma', () => ({
  dbClient: () => ({ $queryRawUnsafe: mockBatchUpdate }),
}));

const StockBatch = require('../models/StockBatch');
const InventoryBatch = require('../models/InventoryBatch');
const StockSerialNumber = require('../models/StockSerialNumber');
const {
  consumeTrackedBatches,
  consumeOfflineTrackedBatches,
  findAvailableSerialsOutsideQuarantine,
} = require('../services/posTrackedStockService');

function query(rows) {
  const q = {
    sort: jest.fn(),
    session: jest.fn(),
    select: jest.fn(),
    skip: jest.fn(),
    limit: jest.fn(),
    lean: jest.fn(),
  };
  q.sort.mockReturnValue(q);
  q.session.mockResolvedValue(rows);
  q.select.mockReturnValue(q);
  q.skip.mockReturnValue(q);
  q.limit.mockReturnValue(q);
  q.lean.mockResolvedValue(rows);
  return q;
}

describe('shared POS tracked-stock service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBatchUpdate.mockResolvedValue([{ id: 'a'.repeat(24) }]);
  });

  test('consumes eligible batches in FEFO order and mirrors quantity to legacy batch records', async () => {
    const session = { id: 'transaction-session' };
    const first = { _id: '1'.repeat(24), batchNo: 'EARLY', qtyOnHand: 3, unitCost: 10, expiryDate: new Date('2030-01-01'), save: jest.fn() };
    const second = { _id: '2'.repeat(24), batchNo: 'LATE', qtyOnHand: 5, unitCost: 20, expiryDate: new Date('2031-01-01'), save: jest.fn() };
    const legacy = { availableQuantity: 4, quantity: 4, unitCost: 10, save: jest.fn(), updateStatus: jest.fn() };
    StockBatch.find.mockReturnValue(query([first, second]));
    InventoryBatch.find.mockImplementation((filter) => query(filter.batchNumber === 'EARLY' ? [legacy] : []));

    const result = await consumeTrackedBatches('co', 'product', 'warehouse', 4, session);

    expect(result).toEqual({
      allocations: [
        { batchId: '1'.repeat(24), batchNo: 'EARLY', expiryDate: new Date('2030-01-01'), quantity: 3, unitCost: 10 },
        { batchId: '2'.repeat(24), batchNo: 'LATE', expiryDate: new Date('2031-01-01'), quantity: 1, unitCost: 20 },
      ],
      totalCost: 50,
      quantity: 4,
    });
    expect(mockBatchUpdate).toHaveBeenCalledTimes(2);
    expect(mockBatchUpdate.mock.calls[0][0]).toContain('is_quarantined = FALSE');
    expect(first.save).not.toHaveBeenCalled();
    expect(legacy.availableQuantity).toBe(1);
    expect(legacy.save).toHaveBeenCalledWith({ session });
  });

  test('rejects insufficient eligible batch stock', async () => {
    const batch = { batchNo: 'ONLY', qtyOnHand: 1, unitCost: 2, save: jest.fn() };
    StockBatch.find.mockReturnValue(query([batch]));
    await expect(consumeTrackedBatches('co', 'p', 'w', 2, {})).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
    expect(batch.save).not.toHaveBeenCalled();
  });

  test('does not consume quantity reserved by another pending sale', async () => {
    const held = { batchNo: 'HELD', qtyOnHand: 5, reservedQuantity: 5, unitCost: 2, save: jest.fn() };
    const available = { _id: '2'.repeat(24), batchNo: 'FREE', qtyOnHand: 3, reservedQuantity: 0, unitCost: 4, save: jest.fn() };
    const legacy = { availableQuantity: 3, quantity: 3, unitCost: 4, save: jest.fn() };
    StockBatch.find.mockReturnValue(query([held, available]));
    InventoryBatch.find.mockImplementation((filter) => query(filter.batchNumber === 'FREE' ? [legacy] : []));

    const result = await consumeTrackedBatches('co', 'product', 'warehouse', 2, {});

    expect(result.allocations).toEqual([{ batchId: '2'.repeat(24), batchNo: 'FREE', expiryDate: null, quantity: 2, unitCost: 4 }]);
    expect(held.qtyOnHand).toBe(5);
    expect(held.save).not.toHaveBeenCalled();
    expect(mockBatchUpdate).toHaveBeenCalledTimes(1);
  });

  test('consumes an explicitly selected batch in the requested base-unit quantity', async () => {
    const automatic = {
      _id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      batchNo: 'AUTO',
      qtyOnHand: 10,
      reservedQuantity: 0,
      unitCost: 2,
      expiryDate: new Date('2030-01-01'),
      save: jest.fn(),
    };
    const selected = {
      _id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      batchNo: 'SELECTED',
      qtyOnHand: 48,
      reservedQuantity: 0,
      unitCost: 4,
      expiryDate: new Date('2031-01-01'),
      save: jest.fn(),
    };
    StockBatch.find.mockReturnValue(query([automatic, selected]));
    InventoryBatch.find.mockReturnValue(query([]));

    const result = await consumeTrackedBatches('co', 'product', 'warehouse', 48, {}, [
      { batchId: selected._id, quantity: 48 },
    ]);

    expect(result.allocations).toEqual([{ batchId: selected._id, batchNo: 'SELECTED', expiryDate: new Date('2031-01-01'), quantity: 48, unitCost: 4 }]);
    expect(automatic.qtyOnHand).toBe(10);
    expect(automatic.save).not.toHaveBeenCalled();
    expect(selected.qtyOnHand).toBe(48);
    expect(selected.save).not.toHaveBeenCalled();
    expect(mockBatchUpdate).toHaveBeenCalledTimes(1);
  });

  test('rejects a later-expiry Pharmacy batch override even when it has enough stock', async () => {
    const earliest = {
      _id: 'aaaaaaaaaaaaaaaaaaaaaaaa', batchNo: 'EARLY', qtyOnHand: 10,
      reservedQuantity: 0, unitCost: 2, expiryDate: new Date('2030-01-01'), save: jest.fn(),
    };
    const later = {
      _id: 'bbbbbbbbbbbbbbbbbbbbbbbb', batchNo: 'LATE', qtyOnHand: 10,
      reservedQuantity: 0, unitCost: 4, expiryDate: new Date('2031-01-01'), save: jest.fn(),
    };
    StockBatch.find.mockReturnValue(query([earliest, later]));

    await expect(consumeTrackedBatches('co', 'product', 'warehouse', 4, {}, [
      { batchId: later._id, quantity: 4 },
    ], { enforcePharmacyFefo: true })).rejects.toMatchObject({ code: 'POS_PHARMACY_FEFO_REQUIRED' });
    expect(earliest.save).not.toHaveBeenCalled();
    expect(later.save).not.toHaveBeenCalled();
  });

  test('rejects explicit batch allocations that do not total the converted base quantity', async () => {
    const selected = {
      _id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      batchNo: 'SELECTED',
      qtyOnHand: 48,
      reservedQuantity: 0,
      unitCost: 4,
      expiryDate: new Date('2031-01-01'),
      save: jest.fn(),
    };
    StockBatch.find.mockReturnValue(query([selected]));

    await expect(consumeTrackedBatches('co', 'product', 'warehouse', 48, {}, [
      { batchId: selected._id, quantity: 24 },
    ])).rejects.toMatchObject({ code: 'POS_BATCH_ALLOCATION_INVALID' });
    expect(selected.save).not.toHaveBeenCalled();
  });

  test('excludes recalled batches from FEFO sale allocation', async () => {
    const recalled = {
      batchNo: 'RECALLED',
      qtyOnHand: 5,
      unitCost: 2,
      expiryDate: new Date('2030-01-01'),
      recallStatus: 'recalled',
      save: jest.fn(),
    };
    StockBatch.find.mockReturnValue(query([recalled]));
    await expect(consumeTrackedBatches('co', 'p', 'w', 1, {})).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
    expect(recalled.save).not.toHaveBeenCalled();
  });

  test('honors snapshot batch IDs and records shortages using signed batch costs', async () => {
    const savedBatch = {
      _id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      batchNo: 'LOT-A',
      qtyOnHand: 2,
      reservedQuantity: 1,
      unitCost: 999,
      expiryDate: new Date('2027-01-01T00:00:00.000Z'),
      isQuarantined: false,
      save: jest.fn().mockResolvedValue(undefined),
    };
    StockBatch.findOne.mockImplementation(({ _id }) => ({
      session: jest.fn().mockResolvedValue(_id === savedBatch._id ? savedBatch : null),
    }));
    InventoryBatch.find.mockImplementation((filter) => query(
      filter.batchNumber === 'LOT-A' ? [] : [],
    ));

    const result = await consumeOfflineTrackedBatches(
      'company-1',
      'product-1',
      'warehouse-1',
      [
        { batchId: savedBatch._id, quantity: 3 },
        { batchId: 'bbbbbbbbbbbbbbbbbbbbbbbb', quantity: 1 },
      ],
      [
        { id: savedBatch._id, batchNo: 'LOT-A', availableQuantity: 3, expiryDate: null, unitCost: 7 },
        { id: 'bbbbbbbbbbbbbbbbbbbbbbbb', batchNo: 'LOT-B', availableQuantity: 2, expiryDate: null, unitCost: 4 },
      ],
      new Date('2026-06-03T08:00:00.000Z'),
      null,
    );

    expect(savedBatch.qtyOnHand).toBe(2);
    expect(savedBatch.save).not.toHaveBeenCalled();
    expect(mockBatchUpdate).toHaveBeenCalledWith(expect.stringContaining('qty_on_hand = qty_on_hand -'), 1, 'company-1', 'product-1', 'warehouse-1', savedBatch._id, new Date('2026-06-03T08:00:00.000Z'));
    expect(result).toMatchObject({
      quantity: 4,
      totalCost: 25,
      shortfall: 3,
      unavailableBatches: [
        {
          batchId: savedBatch._id,
          batchNo: 'LOT-A',
          quantity: 3,
          consumedQuantity: 1,
          reason: 'batch_quantity_changed',
        },
        {
          batchId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
          batchNo: 'LOT-B',
          quantity: 1,
          consumedQuantity: 0,
          reason: 'batch_missing',
        },
      ],
    });
    expect(InventoryBatch.find).toHaveBeenCalledWith(expect.objectContaining({
      batchNumber: 'LOT-A',
      availableQuantity: { $gt: 0 },
    }));
  });

  test('filters requested serials attached to active quarantined batches', async () => {
    const serialQuery = query([
      { serialNo: 'GOOD', batch: 'batch-good' },
      { serialNo: 'HELD', batch: 'batch-held' },
      { serialNo: 'LOOSE', batch: null },
    ]);
    const batchQuery = query([{ _id: 'batch-held' }]);
    StockSerialNumber.find.mockReturnValue(serialQuery);
    StockBatch.find.mockReturnValue(batchQuery);

    const result = await findAvailableSerialsOutsideQuarantine({
      companyId: 'co', productId: 'p', warehouseId: 'w', serialNumbers: ['GOOD', 'HELD', 'LOOSE'],
    });

    expect(result.map((serial) => serial.serialNo)).toEqual(['GOOD', 'LOOSE']);
    expect(StockBatch.find).toHaveBeenCalledWith({
      company: 'co', _id: { $in: ['batch-good', 'batch-held'] }, isQuarantined: true, qtyOnHand: { $gt: 0 },
    });
  });

  test('automatically selects the oldest available serials while skipping quarantined stock', async () => {
    const serialQuery = query([
      { serialNo: 'HELD', batch: 'batch-held' },
      { serialNo: 'GOOD', batch: null },
    ]);
    StockSerialNumber.find.mockReturnValue(serialQuery);
    StockBatch.find.mockReturnValue(query([{ _id: 'batch-held' }]));

    const result = await findAvailableSerialsOutsideQuarantine({
      companyId: 'co', productId: 'p', warehouseId: 'w', limit: 1,
    });

    expect(result.map((serial) => serial.serialNo)).toEqual(['GOOD']);
    expect(StockSerialNumber.find).toHaveBeenCalledWith({
      company: 'co',
      product: 'p',
      warehouse: 'w',
      status: { $in: ['in_stock', 'returned'] },
    });
    expect(serialQuery.sort).toHaveBeenCalledWith({ createdAt: 1, serialNo: 1 });
    expect(serialQuery.skip).toHaveBeenCalledWith(0);
    expect(serialQuery.limit).toHaveBeenCalledWith(500);
  });
});
