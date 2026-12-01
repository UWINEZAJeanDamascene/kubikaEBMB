'use strict';

function stockBatchDispositionIssue({ trackingType, type, batchId, batch, quantity, reason, requiresExpiry = true, now = new Date() }) {
  if (!['in', 'out'].includes(type)) return null;
  if (type === 'in' && String(trackingType || '').toLowerCase() === 'batch' && !batchId) {
    return 'STOCK_BATCH_REQUIRED';
  }
  if (type === 'out' && String(trackingType || '').toLowerCase() === 'batch' && !batchId) {
    return 'STOCK_BATCH_REQUIRED';
  }
  if (!batchId) return null;
  if (!batch) return 'STOCK_BATCH_NOT_FOUND';

  if (type === 'in') {
    const expiry = batch.expiryDate ? new Date(batch.expiryDate).getTime() : null;
    if (batch.isQuarantined || String(batch.recallStatus || 'active').toLowerCase() !== 'active'
      || (requiresExpiry && expiry === null)
      || (expiry !== null && (!Number.isFinite(expiry) || expiry <= now.getTime()))) {
      return 'STOCK_BATCH_UNSAFE_RESTORE';
    }
    return null;
  }

  const available = Number(batch.qtyOnHand || 0) - Number(batch.reservedQuantity || 0);
  if (!Number.isFinite(available) || quantity > available) return 'STOCK_BATCH_QUANTITY_EXCEEDED';
  if (reason === 'expired') {
    const expiry = batch.expiryDate ? new Date(batch.expiryDate).getTime() : NaN;
    if (!Number.isFinite(expiry) || expiry > now.getTime()) return 'STOCK_BATCH_NOT_EXPIRED';
  }
  return null;
}

module.exports = { stockBatchDispositionIssue };
