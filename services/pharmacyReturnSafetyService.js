'use strict';

const { isExpiredOn, isValidExpiryDate } = require('./pharmacyBatchSafetyService');

function pharmacyReturnBatchIssue(batch, now = new Date()) {
  if (!batch) return 'PHARMACY_RETURN_BATCH_NOT_FOUND';
  if (String(batch.recallStatus || 'active').toLowerCase() !== 'active') {
    return 'PHARMACY_RETURN_BATCH_RECALLED';
  }
  if (batch.isQuarantined) return 'PHARMACY_RETURN_BATCH_QUARANTINED';
  if (!isValidExpiryDate(batch.expiryDate)) {
    return 'PHARMACY_RETURN_BATCH_EXPIRY_UNKNOWN';
  }
  if (isExpiredOn(batch.expiryDate, now)) {
    return 'PHARMACY_RETURN_BATCH_EXPIRED';
  }
  return null;
}

module.exports = { pharmacyReturnBatchIssue };
