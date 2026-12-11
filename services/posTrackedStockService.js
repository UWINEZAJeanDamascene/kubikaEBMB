'use strict';

const StockBatch = require('../models/StockBatch');
const InventoryBatch = require('../models/InventoryBatch');
const StockSerialNumber = require('../models/StockSerialNumber');
const { dbClient } = require('../lib/prisma');
const { batchStatus, isExpiredOn, matchesFefoAllocation } = require('./pharmacyBatchSafetyService');

async function consumeLegacyBatchQuantity(companyId, productId, warehouseId, batchNo, quantity, session) {
  let remaining = quantity;
  const legacyBatches = await InventoryBatch.find({
    company: companyId,
    product: productId,
    warehouse: warehouseId,
    batchNumber: batchNo,
    availableQuantity: { $gt: 0 },
  }).sort({ receivedDate: 1 }).session(session);
  for (const legacy of legacyBatches) {
    if (remaining <= 0) break;
    const taken = Math.min(remaining, Number(legacy.availableQuantity || 0));
    legacy.availableQuantity = Number(legacy.availableQuantity) - taken;
    legacy.quantity = Math.max(0, Number(legacy.quantity || 0) - taken);
    legacy.totalCost = Number(legacy.quantity) * Number(legacy.unitCost || 0);
    legacy.updateStatus?.();
    await legacy.save({ session });
    remaining -= taken;
  }
}

async function decrementSaleableStockBatch({ companyId, productId, warehouseId, batchId, quantity, saleAt }) {
  const rows = await dbClient().$queryRawUnsafe(
    `UPDATE stock_batches
        SET qty_on_hand = qty_on_hand - $1::numeric,
            updated_at = CURRENT_TIMESTAMP
      WHERE company_id = $2
        AND product_id = $3
        AND warehouse_id = $4
        AND id = $5
        AND qty_on_hand - reserved_quantity >= $1::numeric
        AND is_quarantined = FALSE
        AND recall_status = 'active'
        AND (expiry_date IS NULL OR expiry_date::date >= $6::timestamptz::date)
      RETURNING id`,
    Number(quantity), String(companyId), String(productId), String(warehouseId), String(batchId), saleAt || new Date(),
  );
  return Array.isArray(rows) && rows.length > 0;
}

async function consumeTrackedBatches(companyId, productId, warehouseId, quantity, session, requestedAllocations = [], { enforcePharmacyFefo = false } = {}) {
  const batches = await StockBatch.find({ company: companyId, product: productId, warehouse: warehouseId, qtyOnHand: { $gt: 0 }, isQuarantined: false })
    .sort({ expiryDate: 1, createdAt: 1 }).session(session);
  const eligible = batches.filter((batch) =>
    String(batch.recallStatus || 'active').toLowerCase() === 'active'
    && (enforcePharmacyFefo
      ? batchStatus(batch) === 'saleable'
      : (!batch.expiryDate || !isExpiredOn(batch.expiryDate))));
  const available = eligible.reduce((sum, batch) => (
    sum + Math.max(0, Number(batch.qtyOnHand || 0) - Number(batch.reservedQuantity || 0))
  ), 0);
  const explicitAllocations = Array.isArray(requestedAllocations) && requestedAllocations.length > 0;
  const batchesToConsume = [];
  if (explicitAllocations) {
    const eligibleById = new Map(eligible.map((batch) => [String(batch._id), batch]));
    const seenBatchIds = new Set();
    let allocatedQuantity = 0;
    for (const request of requestedAllocations) {
      const batchId = String(request?.batchId || '').trim().toLowerCase();
      const allocationQuantity = Number(request?.quantity);
      if (!/^[a-f\d]{24}$/i.test(batchId) || seenBatchIds.has(batchId)
        || !Number.isFinite(allocationQuantity) || allocationQuantity <= 0) {
        throw Object.assign(new Error('The selected Pharmacy batch allocation is invalid.'), {
          code: 'POS_BATCH_ALLOCATION_INVALID',
        });
      }
      const batch = eligibleById.get(batchId);
      if (!batch) {
        throw Object.assign(new Error('A selected Pharmacy batch is expired, recalled, quarantined, or no longer available.'), {
          code: 'POS_BATCH_ALLOCATION_UNAVAILABLE',
        });
      }
      const batchAvailable = Math.max(0, Number(batch.qtyOnHand || 0) - Number(batch.reservedQuantity || 0));
      if (allocationQuantity > batchAvailable + 0.00005) {
        throw Object.assign(new Error(`The selected Pharmacy batch has only ${batchAvailable} available base units.`), {
          code: 'POS_BATCH_ALLOCATION_UNAVAILABLE',
        });
      }
      seenBatchIds.add(batchId);
      allocatedQuantity += allocationQuantity;
      batchesToConsume.push({ batch, quantity: allocationQuantity });
    }
    if (Math.abs(allocatedQuantity - quantity) > 0.00005) {
      throw Object.assign(new Error(`Selected Pharmacy batch quantities must total ${quantity} base units.`), {
        code: 'POS_BATCH_ALLOCATION_INVALID',
      });
    }
    if (enforcePharmacyFefo && !matchesFefoAllocation(eligible, requestedAllocations, quantity)) {
      throw Object.assign(new Error('Pharmacy batches must be allocated in first-expiry-first-out order. Remove the batch override and retry.'), {
        code: 'POS_PHARMACY_FEFO_REQUIRED',
      });
    }
  } else {
    if (available < quantity) {
      const error = new Error(`Insufficient non-quarantined, non-expired batch stock. Available: ${available}, required: ${quantity}`);
      error.code = 'INSUFFICIENT_STOCK';
      throw error;
    }
    let remaining = quantity;
    for (const batch of eligible) {
      if (remaining <= 0) break;
      const taken = Math.min(
        remaining,
        Math.max(0, Number(batch.qtyOnHand || 0) - Number(batch.reservedQuantity || 0)),
      );
      if (taken <= 0) continue;
      batchesToConsume.push({ batch, quantity: taken });
      remaining -= taken;
    }
  }

  const allocations = [];
  let totalCost = 0;
  for (const { batch, quantity: taken } of batchesToConsume) {
    const decremented = await decrementSaleableStockBatch({
      companyId, productId, warehouseId, batchId: String(batch._id || batch.id), quantity: taken, saleAt: new Date(),
    });
    if (!decremented) {
      throw Object.assign(new Error('A selected batch changed or became unavailable during checkout. Refresh the sale and retry.'), {
        code: 'POS_BATCH_ALLOCATION_UNAVAILABLE',
      });
    }
    const unitCost = Number(batch.unitCost || 0);
    allocations.push({
      batchId: String(batch._id || batch.id),
      batchNo: batch.batchNo,
      expiryDate: batch.expiryDate || null,
      quantity: taken,
      unitCost,
    });
    totalCost += taken * unitCost;

    await consumeLegacyBatchQuantity(companyId, productId, warehouseId, batch.batchNo, taken, session);
  }
  return { allocations, totalCost, quantity };
}

async function consumeOfflineTrackedBatches(
  companyId,
  productId,
  warehouseId,
  requestedAllocations,
  snapshotBatches,
  saleCreatedAt,
  session,
  { enforcePharmacyFefo = false } = {},
) {
  if (enforcePharmacyFefo) {
    const requestedQuantity = (requestedAllocations || []).reduce((sum, allocation) => sum + Number(allocation?.quantity || 0), 0);
    if (!matchesFefoAllocation(snapshotBatches, requestedAllocations, requestedQuantity, saleCreatedAt)) {
      throw Object.assign(new Error('The signed Pharmacy batch allocation is not the required FEFO allocation.'), {
        code: 'POS_OFFLINE_PHARMACY_FEFO_REQUIRED',
      });
    }
  }
  const snapshotById = new Map((snapshotBatches || []).map((batch) => [String(batch.id), batch]));
  const allocations = [];
  const unavailableBatches = [];
  let totalCost = 0;
  let shortfall = 0;

  for (const request of requestedAllocations) {
    const batchId = String(request.batchId);
    const snapshotBatch = snapshotById.get(batchId);
    if (!snapshotBatch) {
      throw Object.assign(new Error('Offline batch allocation was not present in the signed snapshot.'), {
        code: 'POS_OFFLINE_BATCH_ALLOCATION_INVALID',
      });
    }
    const requested = Number(request.quantity);
    const unitCost = Number(snapshotBatch.unitCost) || 0;
    const batch = await StockBatch.findOne({
      _id: batchId,
      company: companyId,
      product: productId,
      warehouse: warehouseId,
    }).session(session);

    let consumedQuantity = 0;
    let reason = '';
    if (!batch) {
      reason = 'batch_missing';
    } else if (batch.isQuarantined) {
      reason = 'batch_quarantined';
    } else if (String(batch.recallStatus || 'active').toLowerCase() !== 'active'
      || String(snapshotBatch.recallStatus || 'active').toLowerCase() !== 'active') {
      reason = 'batch_recalled';
    } else if (batch.batchNo !== snapshotBatch.batchNo) {
      reason = 'batch_identity_changed';
    } else if (batch.expiryDate && isExpiredOn(batch.expiryDate, saleCreatedAt)) {
      reason = 'batch_expired_at_sale';
    } else {
      const onHand = Number(batch.qtyOnHand) || 0;
      const reserved = Number(batch.reservedQuantity) || 0;
      const available = Math.max(0, onHand - reserved);
      consumedQuantity = Math.min(requested, available);
      if (consumedQuantity < requested) reason = 'batch_quantity_changed';
      if (consumedQuantity > 0) {
        const decremented = await decrementSaleableStockBatch({
          companyId, productId, warehouseId, batchId, quantity: consumedQuantity, saleAt: saleCreatedAt || new Date(),
        });
        if (!decremented) {
          consumedQuantity = 0;
          reason = 'batch_changed_during_checkout';
        }
      }
      if (consumedQuantity > 0) {
        await consumeLegacyBatchQuantity(
          companyId,
          productId,
          warehouseId,
          snapshotBatch.batchNo,
          consumedQuantity,
          session,
        );
      }
    }

    const missingQuantity = requested - consumedQuantity;
    if (missingQuantity > 0) {
      shortfall += missingQuantity;
      unavailableBatches.push({
        batchId,
        batchNo: String(snapshotBatch.batchNo || ''),
        quantity: requested,
        consumedQuantity,
        reason: reason || 'batch_quantity_changed',
      });
    }
    totalCost += requested * unitCost;
    allocations.push({
      batchId,
      batchNo: String(snapshotBatch.batchNo || ''),
      expiryDate: snapshotBatch.expiryDate || null,
      quantity: requested,
      unitCost,
      consumedQuantity,
      shortfall: missingQuantity,
    });
  }

  return {
    allocations,
    totalCost,
    quantity: requestedAllocations.reduce((sum, allocation) => sum + Number(allocation.quantity), 0),
    shortfall,
    unavailableBatches,
  };
}

async function findAvailableSerialsOutsideQuarantine({ companyId, productId, warehouseId, serialNumbers, limit }) {
  const pageSize = 500;
  const explicitSerials = Array.isArray(serialNumbers) && serialNumbers.length > 0;
  const requestedLimit = Number(limit);
  if (!explicitSerials && (!Number.isInteger(requestedLimit) || requestedLimit < 1)) return [];

  async function excludeQuarantined(candidates) {
    const batchIds = [...new Set(candidates.map((serial) => String(serial.batch?._id || serial.batch?.id || serial.batch || '')).filter(Boolean))];
    const quarantinedBatchIds = new Set();
    for (let offset = 0; offset < batchIds.length; offset += pageSize) {
      const batchChunk = batchIds.slice(offset, offset + pageSize);
      const rows = await StockBatch.find({ company: companyId, _id: { $in: batchChunk }, isQuarantined: true, qtyOnHand: { $gt: 0 } })
        .select('_id').limit(batchChunk.length).lean();
      for (const batch of rows) quarantinedBatchIds.add(String(batch._id));
    }
    return candidates.filter((serial) => {
      const batchId = String(serial.batch?._id || serial.batch?.id || serial.batch || '');
      return !batchId || !quarantinedBatchIds.has(batchId);
    });
  }

  const query = {
    company: companyId,
    product: productId,
    warehouse: warehouseId,
    status: { $in: ['in_stock', 'returned'] },
  };
  if (explicitSerials) {
    const candidates = [];
    for (let offset = 0; offset < serialNumbers.length; offset += pageSize) {
      const serialChunk = serialNumbers.slice(offset, offset + pageSize);
      const rows = await StockSerialNumber.find({ ...query, serialNo: { $in: serialChunk } })
        .select('_id serialNo batch').limit(serialChunk.length).lean();
      candidates.push(...rows);
    }
    return excludeQuarantined(candidates);
  }

  const available = [];
  for (let offset = 0; available.length < requestedLimit; offset += pageSize) {
    const candidates = await StockSerialNumber.find(query)
      .select('_id serialNo batch')
      .sort({ createdAt: 1, serialNo: 1 })
      .skip(offset)
      .limit(pageSize)
      .lean();
    if (!candidates.length) break;
    available.push(...await excludeQuarantined(candidates));
    if (candidates.length < pageSize) break;
  }
  return available.slice(0, requestedLimit);
}

module.exports = {
  consumeTrackedBatches,
  consumeOfflineTrackedBatches,
  consumeLegacyBatchQuantity,
  findAvailableSerialsOutsideQuarantine,
};
