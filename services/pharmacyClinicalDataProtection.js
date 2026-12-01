'use strict';

const crypto = require('crypto');

const ENCRYPTED_MARKER = '__pharmacyClinicalDataEncryptedV1';
const PATIENT_FIELD_PREFIX = 'pharmacy-phi:v1:';

function encryptionError(code, message, cause) {
  return Object.assign(new Error(message), { code, status: 503, cause });
}

function encryptionKey() {
  const configured = String(process.env.PHARMACY_PHI_ENCRYPTION_KEY || '').trim();
  if (!configured) {
    throw encryptionError('PHARMACY_PHI_ENCRYPTION_KEY_REQUIRED', 'Configure PHARMACY_PHI_ENCRYPTION_KEY to read or write patient allergy and medicine history.');
  }
  const key = /^[a-f\d]{64}$/i.test(configured) ? Buffer.from(configured, 'hex') : Buffer.from(configured, 'base64');
  if (key.length !== 32) {
    throw encryptionError('PHARMACY_PHI_ENCRYPTION_KEY_INVALID', 'PHARMACY_PHI_ENCRYPTION_KEY must encode exactly 32 bytes.');
  }
  return key;
}

function patientFieldPlaintext(field, value) {
  if (value == null) return null;
  if (field === 'dateOfBirth' && value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

function encryptPatientField(field, value) {
  if (value == null) return null;
  const plaintext = patientFieldPlaintext(field, value);
  if (plaintext.startsWith(PATIENT_FIELD_PREFIX)) {
    throw encryptionError('PHARMACY_PHI_CIPHERTEXT_INPUT_REJECTED', 'Submit patient identity values as plain text; encrypted values are generated inside the application.');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(Buffer.from(`pharmacy_patient:${field}:v1`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const payload = {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    value: ciphertext.toString('base64'),
  };
  return `${PATIENT_FIELD_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`;
}

function decryptPatientField(field, value) {
  if (value == null) return null;
  const encoded = String(value);
  if (!encoded.startsWith(PATIENT_FIELD_PREFIX)) {
    throw encryptionError('PHARMACY_PHI_PLAINTEXT_FOUND', 'Patient identity data is not encrypted. Run the Pharmacy patient encryption backfill before serving requests.');
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded.slice(PATIENT_FIELD_PREFIX.length), 'base64').toString('utf8'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(payload.iv, 'base64'));
    decipher.setAAD(Buffer.from(`pharmacy_patient:${field}:v1`, 'utf8'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(payload.value, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch (error) {
    if (error?.code === 'PHARMACY_PHI_ENCRYPTION_KEY_REQUIRED'
      || error?.code === 'PHARMACY_PHI_ENCRYPTION_KEY_INVALID'
      || error?.code === 'PHARMACY_PHI_PLAINTEXT_FOUND') throw error;
    throw encryptionError('PHARMACY_PHI_DECRYPT_FAILED', 'Stored patient identity data could not be decrypted. Verify the Pharmacy PHI encryption key.', error);
  }
}

function normalizePatientLookup(field, value) {
  if (value == null) return '';
  const text = String(value).normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase();
  return field === 'phone' ? text.replace(/\D/g, '') : text.replace(/\s+/g, ' ').trim();
}

function patientLookupHash(field, value) {
  if (value == null || String(value).trim() === '') return null;
  return crypto.createHmac('sha256', lookupKey())
    .update(`pharmacy-patient-lookup:v1:${field}:${normalizePatientLookup(field, value)}`, 'utf8')
    .digest('hex');
}

function patientSearchTokens(field, value) {
  const normalized = normalizePatientLookup(field, value);
  if (normalized.length < 2) return [];
  const tokens = new Set();
  for (let index = 0; index < normalized.length - 1; index += 1) {
    tokens.add(crypto.createHmac('sha256', lookupKey())
      .update(`pharmacy-patient-search:v1:${field}:${normalized.slice(index, index + 2)}`, 'utf8')
      .digest('hex'));
  }
  return [...tokens];
}

function lookupKey() {
  return Buffer.from(crypto.hkdfSync(
    'sha256',
    encryptionKey(),
    Buffer.from('pharmacy-patient-lookup:v1', 'utf8'),
    Buffer.from('application-search-index', 'utf8'),
    32,
  ));
}

function patientIdentityIndexes({ fullName, phone }) {
  return {
    fullNameLookup: patientLookupHash('fullName', fullName),
    fullNameSearchTokens: patientSearchTokens('fullName', fullName),
    phoneLookup: patientLookupHash('phone', phone),
    phoneSearchTokens: patientSearchTokens('phone', phone),
  };
}

function encryptPatientIdentityData(data) {
  if (Array.isArray(data)) return data.map(encryptPatientIdentityData);
  if (!data || typeof data !== 'object') return data;
  const output = { ...data };
  const valueFor = (field) => {
    const value = output[field];
    return value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'set')
      ? value.set
      : value;
  };
  const nameOrPhoneWasWritten = ['fullName', 'phone'].some((field) => Object.prototype.hasOwnProperty.call(output, field));
  const identityWasWritten = nameOrPhoneWasWritten || Object.prototype.hasOwnProperty.call(output, 'dateOfBirth');
  const fullNamePlaintext = Object.prototype.hasOwnProperty.call(output, 'fullName') ? valueFor('fullName') : undefined;
  const phonePlaintext = Object.prototype.hasOwnProperty.call(output, 'phone') ? valueFor('phone') : undefined;
  for (const field of ['fullName', 'phone', 'dateOfBirth']) {
    if (!Object.prototype.hasOwnProperty.call(output, field)) continue;
    const value = valueFor(field);
    const encrypted = encryptPatientField(field, value);
    output[field] = output[field] && typeof output[field] === 'object'
      && Object.prototype.hasOwnProperty.call(output[field], 'set')
      ? { ...output[field], set: encrypted }
      : encrypted;
  }
  if (nameOrPhoneWasWritten) {
    if (!Object.prototype.hasOwnProperty.call(output, 'fullName') || !Object.prototype.hasOwnProperty.call(output, 'phone')) {
      throw encryptionError('PHARMACY_PHI_IDENTITY_UPDATE_INCOMPLETE', 'Patient name and phone changes must be written together so protected lookup values stay current.');
    }
    Object.assign(output, patientIdentityIndexes({ fullName: fullNamePlaintext, phone: phonePlaintext }));
  }
  return output;
}

function decryptPatientRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const output = { ...record };
  for (const field of ['fullName', 'phone', 'dateOfBirth']) {
    if (Object.prototype.hasOwnProperty.call(output, field)) output[field] = decryptPatientField(field, output[field]);
  }
  return output;
}

function decryptPatientRelations(value, patientRecord = false) {
  if (Array.isArray(value)) return value.map((item) => decryptPatientRelations(item, patientRecord));
  if (!value || typeof value !== 'object' || value instanceof Date
    || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const source = patientRecord ? decryptPatientRecord(value) : value;
  let output = source;
  for (const [key, child] of Object.entries(source)) {
    const decoded = decryptPatientRelations(child, key === 'patient');
    if (decoded !== child) {
      if (output === source) output = { ...source };
      output[key] = decoded;
    }
  }
  return output;
}

async function assertPatientIdentityProtectionReady(client) {
  patientLookupHash('fullName', 'startup-check');
  const [row] = await client.$queryRawUnsafe(`
    SELECT COUNT(*)::int AS count
    FROM pharmacy_patients
    WHERE left(full_name, length('pharmacy-phi:v1:')) <> 'pharmacy-phi:v1:'
      OR (phone IS NOT NULL AND left(phone, length('pharmacy-phi:v1:')) <> 'pharmacy-phi:v1:')
      OR (date_of_birth IS NOT NULL AND left(date_of_birth, length('pharmacy-phi:v1:')) <> 'pharmacy-phi:v1:')
      OR full_name_lookup = repeat('0', 64)
      OR cardinality(full_name_search_tokens) = 0
      OR (phone IS NULL AND phone_lookup IS NOT NULL)
      OR (phone IS NOT NULL AND phone_lookup IS NULL)
  `);
  if (Number(row?.count || 0) > 0) {
    throw encryptionError('PHARMACY_PHI_BACKFILL_REQUIRED', 'Pharmacy patient identity backfill is incomplete. Run npm run pharmacy:encrypt-patient-phi before starting the API.');
  }
  const sample = await client.pharmacyPatient.findFirst({
    select: { fullName: true, phone: true, dateOfBirth: true },
  });
  if (sample && typeof sample.fullName !== 'string') {
    throw encryptionError('PHARMACY_PHI_BACKFILL_REQUIRED', 'A stored Pharmacy patient identity could not be decrypted during startup validation.');
  }
  return true;
}

function encryptClinicalData(value) {
  const key = encryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return {
    [ENCRYPTED_MARKER]: true,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    value: ciphertext.toString('base64'),
  };
}

function decryptClinicalData(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object' || value[ENCRYPTED_MARKER] !== true) return [];
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(value.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(value.value, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const decoded = JSON.parse(plaintext);
    return Array.isArray(decoded) ? decoded : [];
  } catch (error) {
    if (error?.code === 'PHARMACY_PHI_ENCRYPTION_KEY_REQUIRED' || error?.code === 'PHARMACY_PHI_ENCRYPTION_KEY_INVALID') throw error;
    throw encryptionError('PHARMACY_PHI_DECRYPT_FAILED', 'Stored patient clinical history could not be decrypted. Verify the Pharmacy PHI encryption key.', error);
  }
}

module.exports = {
  ENCRYPTED_MARKER,
  PATIENT_FIELD_PREFIX,
  decryptClinicalData,
  decryptPatientField,
  decryptPatientRecord,
  decryptPatientRelations,
  assertPatientIdentityProtectionReady,
  encryptClinicalData,
  encryptPatientField,
  encryptPatientIdentityData,
  normalizePatientLookup,
  patientIdentityIndexes,
  patientLookupHash,
  patientSearchTokens,
};
