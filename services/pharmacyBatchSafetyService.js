'use strict';

const QUANTITY_EPSILON = 0.00005;

function calendarDay(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') {
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(value.trim());
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const check = new Date(Date.UTC(year, month - 1, day));
      if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
      return `${match[1]}-${match[2]}-${match[3]}`;
    }
  }
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function isPharmacyProduct(product) {
  const fields = product?.customFields;
  return Boolean(fields && typeof fields === 'object' && !Array.isArray(fields)
    && fields.pharmacy && typeof fields.pharmacy === 'object' && !Array.isArray(fields.pharmacy));
}

function isValidExpiryDate(value) {
  return calendarDay(value) != null;
}

function isExpiredOn(expiryDate, at = new Date()) {
  const expiryDay = calendarDay(expiryDate);
  const today = calendarDay(at);
  return !expiryDay || !today || expiryDay < today;
}

function batchStatus(batch, at = new Date()) {
  const recallStatus = String(batch?.recallStatus || 'active').toLowerCase();
  if (recallStatus === 'recalled') return 'recalled';
  if (recallStatus === 'closed') return 'closed';
  if (batch?.isQuarantined) return 'quarantined';
  if (!isValidExpiryDate(batch?.expiryDate)) return 'expiry_unknown';
  if (isExpiredOn(batch.expiryDate, at)) return 'expired';
  return 'saleable';
}

function allocateFefo(batches, requestedQuantity, at = new Date()) {
  const quantity = Number(requestedQuantity);
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  const eligible = (batches || [])
    .filter((batch) => batchStatus(batch, at) === 'saleable')
    .map((batch) => ({
      batch,
      available: batch.availableQuantity == null
        ? Math.max(0, Number(batch.qtyOnHand || 0) - Number(batch.reservedQuantity || 0))
        : Math.max(0, Number(batch.availableQuantity) || 0),
    }))
    .filter(({ available }) => available > 0)
    .slice()
    .sort((left, right) => calendarDay(left.batch.expiryDate).localeCompare(calendarDay(right.batch.expiryDate))
      || (Number(left.batch.createdAt || 0) - Number(right.batch.createdAt || 0))
      || String(left.batch.id || left.batch._id || '').localeCompare(String(right.batch.id || right.batch._id || '')));
  let remaining = quantity;
  const allocations = [];
  for (const { batch, available } of eligible) {
    const take = Math.min(remaining, available);
    if (take <= 0) continue;
    allocations.push({ batchId: String(batch.id || batch._id).trim(), batchNo: String(batch.batchNo || ''), quantity: take });
    remaining -= take;
    if (remaining <= QUANTITY_EPSILON) break;
  }
  return remaining <= QUANTITY_EPSILON ? allocations : null;
}

function matchesFefoAllocation(batches, requestedAllocations, requestedQuantity, at = new Date()) {
  if (!Array.isArray(requestedAllocations) || requestedAllocations.length === 0) return false;
  const expected = allocateFefo(batches, requestedQuantity, at);
  if (!expected) return false;

  const requestedByBatch = new Map();
  for (const allocation of requestedAllocations) {
    const batchId = String(allocation?.batchId || '').trim().toLowerCase();
    const amount = Number(allocation?.quantity);
    if (!batchId || !Number.isFinite(amount) || amount <= 0 || requestedByBatch.has(batchId)) return false;
    requestedByBatch.set(batchId, amount);
  }

  const expectedByBatch = new Map(expected.map((allocation) => [allocation.batchId.toLowerCase(), allocation.quantity]));
  if (requestedByBatch.size !== expectedByBatch.size) return false;
  for (const [batchId, amount] of expectedByBatch) {
    const requestedAmount = requestedByBatch.get(batchId);
    if (!Number.isFinite(requestedAmount) || Math.abs(requestedAmount - amount) > QUANTITY_EPSILON) return false;
  }
  return true;
}

function reconcileBatchQuantity(batch, movements = []) {
  const received = Number(batch?.qtyReceived || 0);
  const onHand = Number(batch?.qtyOnHand || 0);
  const reserved = Number(batch?.reservedQuantity || 0);
  const movementDelta = movements.reduce((sum, movement) => {
    const quantity = Number(movement.quantity || 0);
    return sum + (String(movement.type || '').toLowerCase() === 'out' ? -quantity : quantity);
  }, 0);
  return {
    received,
    onHand,
    reserved,
    available: Math.max(0, onHand - reserved),
    movementDelta,
    reconciled: Number.isFinite(received) && Number.isFinite(onHand)
      && received >= onHand
      && received - onHand >= 0,
  };
}

module.exports = {
  calendarDay,
  isPharmacyProduct,
  isValidExpiryDate,
  isExpiredOn,
  batchStatus,
  allocateFefo,
  matchesFefoAllocation,
  reconcileBatchQuantity,
};
