'use strict';

const { pharmacyReturnBatchIssue } = require('../services/pharmacyReturnSafetyService');

describe('Pharmacy returned-batch safety', () => {
  const now = new Date('2026-11-26T10:00:00.000Z');

  test.each([
    [null, 'PHARMACY_RETURN_BATCH_NOT_FOUND'],
    [{ recallStatus: 'recalled', isQuarantined: true }, 'PHARMACY_RETURN_BATCH_RECALLED'],
    [{ recallStatus: 'active', isQuarantined: true }, 'PHARMACY_RETURN_BATCH_QUARANTINED'],
    [{ recallStatus: 'active', isQuarantined: false }, 'PHARMACY_RETURN_BATCH_EXPIRY_UNKNOWN'],
    [{ recallStatus: 'active', isQuarantined: false, expiryDate: '2026-11-25T00:00:00Z' }, 'PHARMACY_RETURN_BATCH_EXPIRED'],
  ])('does not restock unsafe batch state %#', (batch, issue) => {
    expect(pharmacyReturnBatchIssue(batch, now)).toBe(issue);
  });

  test('allows only an active, unquarantined, unexpired batch to be restocked', () => {
    expect(pharmacyReturnBatchIssue({
      recallStatus: 'active',
      isQuarantined: false,
      expiryDate: '2026-11-27T00:00:00Z',
    }, now)).toBeNull();
  });

  test('treats a date-only expiry as valid through its calendar day', () => {
    expect(pharmacyReturnBatchIssue({
      recallStatus: 'active',
      isQuarantined: false,
      expiryDate: '2026-11-26',
    }, now)).toBeNull();
  });
});
