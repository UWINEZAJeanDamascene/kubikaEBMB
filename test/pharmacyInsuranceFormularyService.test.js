'use strict';

const { buildFormularySnapshot } = require('../services/pharmacyInsuranceFormularyService');

describe('Pharmacy insurer formulary checks', () => {
  const today = new Date('2026-11-30T18:00:00.000Z');
  const line = (overrides = {}) => ({
    id: 'line-1',
    productId: 'product-1',
    productName: 'Medicine A',
    qty: 2,
    lineTotal: '25.00',
    taxRate: 0,
    ...overrides,
  });
  const item = (overrides = {}) => ({
    productId: 'product-1',
    isActive: true,
    isCovered: true,
    reimbursableUnitPrice: '10.00',
    maxQuantityPerClaim: null,
    effectiveFrom: null,
    effectiveTo: null,
    requiresAuthorization: false,
    ...overrides,
  });

  test('captures an inclusive active date window, unit-price cap and authorization requirement', () => {
    const result = buildFormularySnapshot([line()], [item({
      reimbursableUnitPrice: '8.50',
      effectiveFrom: new Date('2026-11-30T00:00:00.000Z'),
      effectiveTo: new Date('2026-11-30T00:00:00.000Z'),
      requiresAuthorization: true,
    })], { today, providerId: 'provider-1' });

    expect(result.ok).toBe(true);
    expect(result.totalAllowedCents).toBe(1700);
    expect(result.requiresAuthorization).toBe(true);
    expect(result.snapshot).toMatchObject({
      providerId: 'provider-1',
      items: [{ invoiceLineId: 'line-1', maxCoveredAmount: '17.00', requiresAuthorization: true }],
    });
  });

  test('rejects uncovered, inactive, or out-of-date formulary entries', () => {
    expect(buildFormularySnapshot([line()], [item({ isCovered: false })], { today }).code)
      .toBe('PHARMACY_INSURANCE_MEDICINE_NOT_COVERED');
    expect(buildFormularySnapshot([line()], [item({ isActive: false })], { today }).code)
      .toBe('PHARMACY_INSURANCE_MEDICINE_NOT_COVERED');
    expect(buildFormularySnapshot([line()], [item({ effectiveTo: new Date('2026-11-29T00:00:00.000Z') })], { today }).code)
      .toBe('PHARMACY_INSURANCE_MEDICINE_NOT_COVERED');
    expect(buildFormularySnapshot([line()], [item({ effectiveFrom: new Date('2026-12-01T00:00:00.000Z') })], { today }).code)
      .toBe('PHARMACY_INSURANCE_MEDICINE_NOT_COVERED');
  });

  test('enforces the combined quantity limit for duplicate product lines', () => {
    const result = buildFormularySnapshot([
      line({ id: 'line-1', qty: 2 }),
      line({ id: 'line-2', qty: 1 }),
    ], [item({ maxQuantityPerClaim: '2' })], { today });

    expect(result).toMatchObject({ ok: false, code: 'PHARMACY_INSURANCE_QUANTITY_LIMIT' });
  });

  test('caps reimbursement at the invoice line total including its tax rate', () => {
    const result = buildFormularySnapshot([line({ lineTotal: '12.00', taxRate: 18 })], [item({ reimbursableUnitPrice: '10.00' })], { today });

    expect(result.totalAllowedCents).toBe(1200);
  });
});
