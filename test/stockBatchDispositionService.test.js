'use strict';

const { stockBatchDispositionIssue } = require('../services/stockBatchDispositionService');

describe('batch-specific stock disposition', () => {
  const now = new Date('2026-11-26T10:00:00.000Z');
  const availableBatch = {
    qtyOnHand: 12,
    reservedQuantity: 2,
    expiryDate: '2026-12-01T00:00:00Z',
  };

  test('requires a batch for outgoing batch-tracked stock', () => {
    expect(stockBatchDispositionIssue({
      trackingType: 'batch', type: 'out', quantity: 1, reason: 'damage',
    })).toBe('STOCK_BATCH_REQUIRED');
  });

  test('requires a batch for incoming batch-tracked adjustments too', () => {
    expect(stockBatchDispositionIssue({
      trackingType: 'batch', type: 'in', quantity: 1, reason: 'correction',
    })).toBe('STOCK_BATCH_REQUIRED');
  });

  test('prevents a disposition from exceeding unreserved batch quantity', () => {
    expect(stockBatchDispositionIssue({
      trackingType: 'batch', type: 'out', batchId: 'batch-1',
      batch: availableBatch, quantity: 11, reason: 'damage', now,
    })).toBe('STOCK_BATCH_QUANTITY_EXCEEDED');
  });

  test('requires an actually expired batch for expired disposition', () => {
    expect(stockBatchDispositionIssue({
      trackingType: 'batch', type: 'out', batchId: 'batch-1',
      batch: availableBatch, quantity: 1, reason: 'expired', now,
    })).toBe('STOCK_BATCH_NOT_EXPIRED');
  });

  test('allows a valid damage disposal against an available batch', () => {
    expect(stockBatchDispositionIssue({
      trackingType: 'batch', type: 'out', batchId: 'batch-1',
      batch: availableBatch, quantity: 10, reason: 'damage', now,
    })).toBeNull();
  });

  test('does not restore a recalled or quarantined batch to available stock', () => {
    expect(stockBatchDispositionIssue({
      trackingType: 'batch', type: 'in', batchId: 'batch-1',
      batch: { ...availableBatch, isQuarantined: true }, quantity: 1, now,
    })).toBe('STOCK_BATCH_UNSAFE_RESTORE');
  });

  test('allows restoration only to a still-valid active batch', () => {
    expect(stockBatchDispositionIssue({
      trackingType: 'batch', type: 'in', batchId: 'batch-1',
      batch: availableBatch, quantity: 1, now,
    })).toBeNull();
    expect(stockBatchDispositionIssue({
      trackingType: 'batch', type: 'in', batchId: 'batch-1',
      batch: { ...availableBatch, expiryDate: null }, quantity: 1, now,
    })).toBe('STOCK_BATCH_UNSAFE_RESTORE');
  });

  test('allows a generic batch-tracked item with no expiry date to be restored', () => {
    expect(stockBatchDispositionIssue({
      trackingType: 'batch', type: 'in', batchId: 'batch-1',
      batch: { ...availableBatch, expiryDate: null }, quantity: 1,
      requiresExpiry: false, now,
    })).toBeNull();
  });

  test('still requires expiry when restoring Pharmacy stock', () => {
    expect(stockBatchDispositionIssue({
      trackingType: 'batch', type: 'in', batchId: 'batch-1',
      batch: { ...availableBatch, expiryDate: null }, quantity: 1,
      requiresExpiry: true, now,
    })).toBe('STOCK_BATCH_UNSAFE_RESTORE');
  });
});
