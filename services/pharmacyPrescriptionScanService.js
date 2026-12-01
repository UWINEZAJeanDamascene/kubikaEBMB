'use strict';

const { createHash } = require('crypto');
const path = require('path');

const MAX_PRESCRIPTION_SCAN_BYTES = 10 * 1024 * 1024;

function scanFileDetails(file) {
  const buffer = file?.buffer;
  if (!Buffer.isBuffer(buffer) || buffer.length < 5) {
    throw Object.assign(new Error('Choose a valid PDF, JPEG, or PNG prescription scan.'), {
      status: 422,
      code: 'PHARMACY_PRESCRIPTION_SCAN_INVALID',
    });
  }
  if (buffer.length > MAX_PRESCRIPTION_SCAN_BYTES) {
    throw Object.assign(new Error('Prescription scans must be 10 MB or smaller.'), {
      status: 413,
      code: 'PHARMACY_PRESCRIPTION_SCAN_TOO_LARGE',
    });
  }
  let mimeType = null;
  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') mimeType = 'application/pdf';
  else if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) mimeType = 'image/png';
  else if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) mimeType = 'image/jpeg';
  if (!mimeType) {
    throw Object.assign(new Error('Prescription scans must be a valid PDF, JPEG, or PNG file.'), {
      status: 422,
      code: 'PHARMACY_PRESCRIPTION_SCAN_INVALID',
    });
  }

  const providedName = path.basename(String(file.originalname || 'prescription-scan').replace(/\\/g, '/'));
  const fileName = providedName
    .replace(/[\u0000-\u001f\u007f"<>:|?*]/g, '_')
    .trim()
    .slice(0, 180) || 'prescription-scan';
  return {
    fileName,
    mimeType,
    fileSize: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    content: buffer,
  };
}

module.exports = { MAX_PRESCRIPTION_SCAN_BYTES, scanFileDetails };
