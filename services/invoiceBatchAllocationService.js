'use strict';

const { generateObjectId } = require('../utils/objectId');

const QUANTITY_TOLERANCE = 0.00005;

function allocationError(message, code = 'INVOICE_BATCH_ALLOCATION_INVALID') {
  return Object.assign(new Error(message), { code });
}

async function recordInvoiceBatchAllocations(client, {
  companyId,
  invoiceId,
  invoiceLineId,
  productId,
  warehouseId,
  expectedQuantity,
  allocations,
}) {
  const requested = Array.isArray(allocations) ? allocations : [];
  const expected = Number(expectedQuantity);
  if (!requested.length || !Number.isFinite(expected) || expected <= 0) {
    throw allocationError('A tracked batch sale must have positive, invoice-linked batch allocations.');
  }

  const normalized = requested.map((allocation) => ({
    batchId: String(allocation?.batchId || '').trim(),
    quantity: Number(allocation?.quantity),
  }));
  const ids = normalized.map((allocation) => allocation.batchId);
  if (ids.some((id) => !/^[a-f\d]{24}$/i.test(id)) || new Set(ids).size !== ids.length
    || normalized.some((allocation) => !Number.isFinite(allocation.quantity) || allocation.quantity <= 0)) {
    throw allocationError('A tracked batch sale contains an invalid or duplicate batch allocation.');
  }
  const total = normalized.reduce((sum, allocation) => sum + allocation.quantity, 0);
  if (Math.abs(total - expected) > QUANTITY_TOLERANCE) {
    throw allocationError(`Batch allocations total ${total} base units, but invoice line ${invoiceLineId} consumed ${expected}.`);
  }

  const batches = await client.stockBatch.findMany({
    where: {
      companyId: String(companyId),
      productId: String(productId),
      warehouseId: String(warehouseId),
      id: { in: ids },
    },
    select: { id: true, batchNo: true, expiryDate: true, unitCost: true },
    take: ids.length,
  });
  if (batches.length !== ids.length) {
    throw allocationError('A consumed batch no longer exists in this company, product, or warehouse. The sale cannot lose its lot trace.', 'INVOICE_BATCH_ALLOCATION_BATCH_NOT_FOUND');
  }
  const batchById = new Map(batches.map((batch) => [String(batch.id), batch]));
  const rows = normalized.map((allocation) => {
    const batch = batchById.get(allocation.batchId);
    return {
      id: generateObjectId(),
      companyId: String(companyId),
      invoiceId: String(invoiceId),
      invoiceLineId: String(invoiceLineId),
      productId: String(productId),
      stockBatchId: allocation.batchId,
      warehouseId: String(warehouseId),
      batchNoSnapshot: String(batch.batchNo || allocation.batchNo || '').slice(0, 120),
      expiryDateSnapshot: batch.expiryDate || allocation.expiryDate || null,
      quantity: allocation.quantity,
      unitCostSnapshot: Number(allocation.unitCost ?? batch.unitCost ?? 0),
    };
  });
  const created = await client.invoiceLineBatchAllocation.createMany({ data: rows });
  if (created.count !== rows.length) {
    throw allocationError('The complete batch allocation could not be saved with its invoice line.');
  }
  return rows;
}

module.exports = { recordInvoiceBatchAllocations };
