'use strict';

const {
  assertBatchPricesWithinCeiling,
  assertProductPriceWithinCeiling,
  regulatedProductCeiling,
} = require('../services/pharmacyPriceControlService');

describe('Pharmacy sale price ceilings', () => {
  test('accepts prices at or below a configured product ceiling', () => {
    const product = { name: 'Medicine A', customFields: { pharmacy: { regulatedPriceCeilingRwf: '12.50' } } };

    expect(regulatedProductCeiling(product)).toBe(12.5);
    expect(() => assertProductPriceWithinCeiling(product, 12.5)).not.toThrow();
    expect(() => assertProductPriceWithinCeiling(product, 10)).not.toThrow();
  });

  test('rejects prices over the product ceiling and invalid ceiling setup', () => {
    const product = { name: 'Medicine A', customFields: { pharmacy: { regulatedPriceCeilingRwf: 12 } } };

    expect(() => assertProductPriceWithinCeiling(product, 12.01)).toThrow(expect.objectContaining({ code: 'PHARMACY_REGULATED_PRICE_EXCEEDED' }));
    expect(() => regulatedProductCeiling({ customFields: { pharmacy: { regulatedPriceCeilingRwf: -1 } } }))
      .toThrow(expect.objectContaining({ code: 'PHARMACY_PRICE_CEILING_CONFIGURATION_INVALID' }));
  });

  test('checks every selected batch within the same company, product and warehouse', async () => {
    const allBatches = [
      { id: 'batch-1', batchNo: 'A', pharmacyPriceCeiling: '12.00' },
      { id: 'batch-2', batchNo: 'B', pharmacyPriceCeiling: '11.00' },
    ];
    const client = { stockBatch: { findMany: jest.fn(({ where }) => Promise.resolve(
      allBatches.filter((batch) => where.id.in.includes(batch.id)),
    )) } };

    await expect(assertBatchPricesWithinCeiling(client, {
      companyId: 'company-1',
      productId: 'product-1',
      warehouseId: 'warehouse-1',
      allocations: [{ batchId: 'batch-1' }, { batchId: 'batch-2' }],
      unitPrice: 10,
    })).resolves.toBeUndefined();
    expect(client.stockBatch.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyId: 'company-1', productId: 'product-1', warehouseId: 'warehouse-1' }),
    }));

    await expect(assertBatchPricesWithinCeiling(client, {
      companyId: 'company-1', productId: 'product-1', warehouseId: 'warehouse-1',
      allocations: [{ batchId: 'batch-2' }], unitPrice: 11.01,
    })).rejects.toMatchObject({ code: 'PHARMACY_BATCH_PRICE_CEILING_EXCEEDED' });
  });

  test('fails closed if the selected batch ceiling cannot be verified', async () => {
    const client = { stockBatch: { findMany: jest.fn().mockResolvedValue([]) } };

    await expect(assertBatchPricesWithinCeiling(client, {
      companyId: 'company-1', productId: 'product-1', warehouseId: 'warehouse-1',
      allocations: [{ batchId: 'missing-batch' }], unitPrice: 10,
    })).rejects.toMatchObject({ code: 'PHARMACY_BATCH_PRICE_CHECK_FAILED' });
  });
});
