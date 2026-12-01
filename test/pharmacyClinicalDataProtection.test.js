'use strict';

const {
  ENCRYPTED_MARKER,
  decryptClinicalData,
  encryptClinicalData,
  decryptPatientField,
  decryptPatientRelations,
  encryptPatientField,
  encryptPatientIdentityData,
  patientIdentityIndexes,
  patientSearchTokens,
} = require('../services/pharmacyClinicalDataProtection');

describe('patient clinical history field encryption', () => {
  const previousKey = process.env.PHARMACY_PHI_ENCRYPTION_KEY;
  beforeEach(() => { process.env.PHARMACY_PHI_ENCRYPTION_KEY = 'ab'.repeat(32); });
  afterAll(() => {
    if (previousKey === undefined) delete process.env.PHARMACY_PHI_ENCRYPTION_KEY;
    else process.env.PHARMACY_PHI_ENCRYPTION_KEY = previousKey;
  });

  it('encrypts allergy and medication JSON so the stored envelope does not reveal its contents', () => {
    const profile = [{ allergen: 'Amoxicillin', reaction: 'Hives' }];
    const encrypted = encryptClinicalData(profile);
    expect(encrypted[ENCRYPTED_MARKER]).toBe(true);
    expect(JSON.stringify(encrypted)).not.toContain('Amoxicillin');
    expect(decryptClinicalData(encrypted)).toEqual(profile);
  });

  it('keeps migration-era empty arrays readable before an encrypted profile is saved', () => {
    expect(decryptClinicalData([])).toEqual([]);
  });

  it('fails closed when the encryption key is unavailable or invalid', () => {
    delete process.env.PHARMACY_PHI_ENCRYPTION_KEY;
    expect(() => encryptClinicalData([])).toThrow(expect.objectContaining({ code: 'PHARMACY_PHI_ENCRYPTION_KEY_REQUIRED', status: 503 }));
    process.env.PHARMACY_PHI_ENCRYPTION_KEY = 'too-short';
    expect(() => encryptClinicalData([])).toThrow(expect.objectContaining({ code: 'PHARMACY_PHI_ENCRYPTION_KEY_INVALID', status: 503 }));
  });

  it('encrypts and authenticates patient name, phone, and date of birth fields', () => {
    const patient = encryptPatientIdentityData({
      fullName: 'Aline Uwase',
      phone: '+250 788 123 456',
      dateOfBirth: new Date('1995-04-12T00:00:00.000Z'),
    });

    expect(patient.fullName).toMatch(/^pharmacy-phi:v1:/);
    expect(patient.phone).toMatch(/^pharmacy-phi:v1:/);
    expect(patient.dateOfBirth).toMatch(/^pharmacy-phi:v1:/);
    expect(patient.fullNameLookup).toBe(patientIdentityIndexes({ fullName: 'Aline Uwase', phone: '+250 788 123 456' }).fullNameLookup);
    expect(patient.phoneLookup).toBe(patientIdentityIndexes({ fullName: 'Aline Uwase', phone: '+250 788 123 456' }).phoneLookup);
    expect(JSON.stringify(patient)).not.toContain('Aline Uwase');
    expect(JSON.stringify(patient)).not.toContain('788 123 456');
    expect(decryptPatientField('fullName', patient.fullName)).toBe('Aline Uwase');
    expect(decryptPatientField('phone', patient.phone)).toBe('+250 788 123 456');
    expect(decryptPatientField('dateOfBirth', patient.dateOfBirth)).toBe('1995-04-12');
  });

  it('supports exact duplicate lookup and partial substring search without plaintext indexes', () => {
    const first = patientIdentityIndexes({ fullName: 'Aline Uwase', phone: '+250 788 123 456' });
    const same = patientIdentityIndexes({ fullName: 'ALINE   UWASE', phone: '+250788123456' });
    expect(first.fullNameLookup).toBe(same.fullNameLookup);
    expect(first.phoneLookup).toBe(same.phoneLookup);
    expect(patientSearchTokens('fullName', 'line uw').every((token) => first.fullNameSearchTokens.includes(token))).toBe(true);
    expect(first.fullNameSearchTokens.join(' ')).not.toContain('aline');
    expect(patientSearchTokens('phone', '788 123')).toHaveLength(5);
  });

  it('decrypts patient objects nested under prescription and insurance relations', () => {
    const patient = encryptPatientIdentityData({ fullName: 'Aline Uwase', phone: null, dateOfBirth: null });
    const graph = decryptPatientRelations({ prescription: { patient: { ...patient, patientCode: 'PAT-1' } } });
    expect(graph.prescription.patient).toEqual(expect.objectContaining({
      fullName: 'Aline Uwase',
      phone: null,
      dateOfBirth: null,
      patientCode: 'PAT-1',
    }));
  });

  it('rejects plaintext identity reads and invalid ciphertext authentication', () => {
    expect(() => decryptPatientField('fullName', 'Aline Uwase'))
      .toThrow(expect.objectContaining({ code: 'PHARMACY_PHI_PLAINTEXT_FOUND', status: 503 }));
    const encrypted = encryptPatientField('fullName', 'Aline Uwase');
    expect(() => decryptPatientField('phone', encrypted)).toThrow(
      expect.objectContaining({ code: 'PHARMACY_PHI_DECRYPT_FAILED', status: 503 }),
    );
  });
});
