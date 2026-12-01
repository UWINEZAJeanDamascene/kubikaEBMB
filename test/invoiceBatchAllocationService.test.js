'use strict';

jest.mock('../utils/objectId', () => ({ generateObjectId: jest.fn(() => 'a'.repeat(24)) }));

const { recordInvoiceBatchAllocations } = require('../services/invoiceBatchAllocationService');

function clientFor(batches = []) {
  return {
    stockBatch: { findMany: jest.fn().mockResolvedValue(batches) },
    invoiceLineBatchAllocation: { createMany: jest.fn().mockResolvedValue({ count: batches.length }) },
  };
}

describe('invoice first-class batch allocation records', () => {
  const input = {
    companyId: 'c'.repeat(24), invoiceId: 'i'.repeat(24), invoiceLineId: 'l'.repeat(24),
    productId: 'p'.repeat(24), warehouseId: 'w'.repeat(24), expectedQuantity: 5,
    allocations: [
      { batchId: '1'.repeat(24), batchNo: 'LOT-A', quantity: 2, unitCost: 3 },
      { batchId: '2'.repeat(24), batchNo: 'LOT-B', quantity: 3, unitCost: 4 },
    ],
  };
  const batches = [
    { id: '1'.repeat(24), batchNo: 'LOT-A', expiryDate: new Date('2030-01-01'), unitCost: 3 },
    { id: '2'.repeat(24), batchNo: 'LOT-B', expiryDate: new Date('2031-01-01'), unitCost: 4 },
  ];

  test('persists immutable batch, invoice-line, quantity, expiry, and cost links', async () => {
    const client = clientFor(batches);
    await recordInvoiceBatchAllocations(client, input);

    expect(client.stockBatch.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyId: input.companyId, productId: input.productId, warehouseId: input.warehouseId }),
    }));
    const rows = client.invoiceLineBatchAllocation.createMany.mock.calls[0][0].data;
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        invoiceId: input.invoiceId,
        invoiceLineId: input.invoiceLineId,
        stockBatchId: '1'.repeat(24),
        batchNoSnapshot: 'LOT-A',
        quantity: 2,
        unitCostSnapshot: 3,
      }),
      expect.objectContaining({ stockBatchId: '2'.repeat(24), expiryDateSnapshot: new Date('2031-01-01'), quantity: 3 }),
    ]));
  });

  test('does not persist a partial or mismatched batch allocation', async () => {
    const client = clientFor(batches);
    await expect(recordInvoiceBatchAllocations(client, { ...input, expectedQuantity: 6 }))
      .rejects.toMatchObject({ code: 'INVOICE_BATCH_ALLOCATION_INVALID' });
    expect(client.invoiceLineBatchAllocation.createMany).not.toHaveBeenCalled();
  });

  test('fails closed when the consumed lot is missing from the same company, item, and warehouse', async () => {
    const client = clientFor([batches[0]]);
    await expect(recordInvoiceBatchAllocations(client, input))
      .rejects.toMatchObject({ code: 'INVOICE_BATCH_ALLOCATION_BATCH_NOT_FOUND' });
    expect(client.invoiceLineBatchAllocation.createMany).not.toHaveBeenCalled();
  });
});
