'use strict';

require('dotenv').config();

const { PrismaClient } = require('@prisma/client');
const {
  PATIENT_FIELD_PREFIX,
  decryptPatientField,
  encryptPatientField,
  patientIdentityIndexes,
} = require('../services/pharmacyClinicalDataProtection');

function readPlain(field, value) {
  if (value == null) return null;
  const text = field === 'dateOfBirth' && value instanceof Date
    ? value.toISOString().slice(0, 10)
    : String(value);
  return text.startsWith(PATIENT_FIELD_PREFIX) ? decryptPatientField(field, text) : text;
}

async function main() {
  const prisma = new PrismaClient();
  let scanned = 0;
  let changed = 0;
  try {
    // Validate the configured key before reading any patient records.
    patientIdentityIndexes({ fullName: 'startup-check', phone: null });
    let cursor;
    while (true) {
      const rows = await prisma.pharmacyPatient.findMany({
        ...(cursor ? { where: { id: { gt: cursor } } } : {}),
        orderBy: { id: 'asc' },
        take: 250,
        select: {
          id: true,
          fullName: true,
          phone: true,
          dateOfBirth: true,
          fullNameLookup: true,
          fullNameSearchTokens: true,
          phoneLookup: true,
          phoneSearchTokens: true,
        },
      });
      if (!rows.length) break;
      for (const row of rows) {
        scanned += 1;
        cursor = row.id;
        const fullName = readPlain('fullName', row.fullName);
        const phone = readPlain('phone', row.phone);
        const dateOfBirth = readPlain('dateOfBirth', row.dateOfBirth);
        const indexes = patientIdentityIndexes({ fullName, phone });
        const fullNameIsEncrypted = String(row.fullName || '').startsWith(PATIENT_FIELD_PREFIX);
        const phoneIsEncrypted = row.phone == null || String(row.phone).startsWith(PATIENT_FIELD_PREFIX);
        const dateOfBirthIsEncrypted = row.dateOfBirth == null || String(row.dateOfBirth).startsWith(PATIENT_FIELD_PREFIX);
        const tokensMatch = JSON.stringify(row.fullNameSearchTokens || []) === JSON.stringify(indexes.fullNameSearchTokens)
          && JSON.stringify(row.phoneSearchTokens || []) === JSON.stringify(indexes.phoneSearchTokens);
        if (fullNameIsEncrypted && phoneIsEncrypted && dateOfBirthIsEncrypted
          && row.fullNameLookup === indexes.fullNameLookup
          && row.phoneLookup === indexes.phoneLookup
          && tokensMatch) continue;

        await prisma.pharmacyPatient.update({
          where: { id: row.id },
          data: {
            fullName: fullNameIsEncrypted ? row.fullName : encryptPatientField('fullName', fullName),
            phone: phone == null ? null : (phoneIsEncrypted ? row.phone : encryptPatientField('phone', phone)),
            dateOfBirth: dateOfBirth == null ? null : (dateOfBirthIsEncrypted ? row.dateOfBirth : encryptPatientField('dateOfBirth', dateOfBirth)),
            ...indexes,
          },
        });
        changed += 1;
      }
      if (rows.length < 250) break;
    }

    await prisma.$executeRawUnsafe('ALTER TABLE pharmacy_patients ALTER COLUMN full_name_lookup DROP DEFAULT');
    await prisma.$executeRawUnsafe('ALTER TABLE pharmacy_patients VALIDATE CONSTRAINT pharmacy_patients_identity_ciphertext_check');
    const [remaining] = await prisma.$queryRawUnsafe(`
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
    if (Number(remaining?.count || 0) !== 0) {
      throw new Error('Pharmacy patient PHI backfill validation found rows that still require encryption.');
    }
    console.log(`Pharmacy patient PHI protection is ready. Scanned ${scanned} records; updated ${changed}.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error.message || 'Pharmacy patient PHI backfill failed.');
  process.exitCode = 1;
});
