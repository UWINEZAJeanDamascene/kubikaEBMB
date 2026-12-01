'use strict';

const {
  batchStatus,
  allocateFefo,
  matchesFefoAllocation,
  reconcileBatchQuantity,
} = require('../services/pharmacyBatchSafetyService');

describe('Pharmacy Stage 3 batch and FEFO safety', () => {
  test('blocks expired, quarantined and recalled batches', () => {
    const at = new Date('2026-11-23T00:00:00Z');
    expect(batchStatus({ expiryDate: '2026-11-22T00:00:00Z' }, at)).toBe('expired');
    expect(batchStatus({ isQuarantined: true }, at)).toBe('quarantined');
    expect(batchStatus({ recallStatus: 'recalled' }, at)).toBe('recalled');
  });

  test('allocates FEFO across saleable batches only', () => {
    const allocations = allocateFefo([
      { id: 'late', batchNo: 'LATE', qtyOnHand: 5, expiryDate: '2027-01-01T00:00:00Z' },
      { id: 'recalled', batchNo: 'RECALLED', qtyOnHand: 5, recallStatus: 'recalled', expiryDate: '2026-12-01T00:00:00Z' },
      { id: 'early', batchNo: 'EARLY', qtyOnHand: 3, expiryDate: '2026-12-15T00:00:00Z' },
    ], 6, new Date('2026-11-23T00:00:00Z'));
    expect(allocations).toEqual([
      { batchId: 'early', batchNo: 'EARLY', quantity: 3 },
      { batchId: 'late', batchNo: 'LATE', quantity: 3 },
    ]);
  });

  test('treats missing-expiry Pharmacy batches as unsaleable and rejects a later-batch override', () => {
    const at = new Date('2026-11-23T10:00:00Z');
    const batches = [
      { id: 'early', batchNo: 'EARLY', qtyOnHand: 3, expiryDate: '2026-12-15' },
      { id: 'late', batchNo: 'LATE', qtyOnHand: 5, expiryDate: '2027-01-01' },
      { id: 'unknown', batchNo: 'UNKNOWN', qtyOnHand: 50, expiryDate: null },
    ];

    expect(batchStatus(batches[2], at)).toBe('expiry_unknown');
    expect(allocateFefo(batches, 4, at)).toEqual([
      { batchId: 'early', batchNo: 'EARLY', quantity: 3 },
      { batchId: 'late', batchNo: 'LATE', quantity: 1 },
    ]);
    expect(matchesFefoAllocation(batches, [{ batchId: 'late', quantity: 4 }], 4, at)).toBe(false);
    expect(matchesFefoAllocation(batches, [{ batchId: 'other', quantity: 4 }], 4, at)).toBe(false);
    expect(matchesFefoAllocation(batches, [
      { batchId: 'early', quantity: 3 },
      { batchId: 'late', quantity: 1 },
    ], 4, at)).toBe(true);
  });

  test('treats date-only expiry as valid through that date and rejects impossible dates', () => {
    const expiryDate = '2026-11-30';
    const at = new Date('2026-11-30T21:00:00Z');
    expect(batchStatus({ expiryDate }, at)).toBe('saleable');
    expect(batchStatus({ expiryDate: '2026-02-30' }, new Date('2026-02-01T00:00:00Z'))).toBe('expiry_unknown');
    expect(batchStatus({ expiryDate }, new Date('2026-12-01T00:00:00Z'))).toBe('expired');
  });

  test('returns exact available and reserved reconciliation', () => {
    expect(reconcileBatchQuantity(
      { qtyReceived: 100, qtyOnHand: 60, reservedQuantity: 5 },
      [{ type: 'in', quantity: 100 }, { type: 'out', quantity: 40 }],
    )).toMatchObject({
      received: 100,
      onHand: 60,
      reserved: 5,
      available: 55,
      movementDelta: 60,
      reconciled: true,
    });
  });
});
