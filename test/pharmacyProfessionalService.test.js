'use strict';

const { registrationFailure, isRegisteredPharmacist } = require('../services/pharmacyProfessionalService');

describe('pharmacy pharmacist registration', () => {
  const now = new Date('2026-11-30T15:00:00.000Z');

  it('requires a registration record and administrator verification', () => {
    expect(registrationFailure(null, now).code).toBe('PHARMACY_PHARMACIST_REGISTRATION_REQUIRED');
    expect(registrationFailure({ registrationNumber: 'RPH-1', licenseExpiresAt: new Date('2027-01-01T00:00:00.000Z') }, now).code)
      .toBe('PHARMACY_PHARMACIST_REGISTRATION_REQUIRED');
  });

  it('rejects expired credentials and accepts a verified current licence through the tenant-scoped lookup', async () => {
    const client = {
      pharmacyRegisteredPharmacist: {
        findFirst: jest.fn().mockResolvedValue({
          registrationNumber: 'RPH-123',
          licenseExpiresAt: new Date('2026-11-30T00:00:00.000Z'),
          verifiedAt: new Date('2026-01-01T00:00:00.000Z'),
          verifiedById: 'admin-1',
        }),
      },
    };
    const current = await isRegisteredPharmacist(client, 'company-1', 'pharmacist-1', now);
    expect(current.failure).toBeNull();
    expect(client.pharmacyRegisteredPharmacist.findFirst).toHaveBeenCalledWith({
      where: { companyId: 'company-1', userId: 'pharmacist-1' },
      select: { registrationNumber: true, licenseExpiresAt: true, verifiedAt: true, verifiedById: true },
    });

    expect(registrationFailure({
      registrationNumber: 'RPH-123',
      licenseExpiresAt: new Date('2026-11-29T00:00:00.000Z'),
      verifiedAt: new Date('2026-01-01T00:00:00.000Z'),
      verifiedById: 'admin-1',
    }, now).code).toBe('PHARMACY_PHARMACIST_REGISTRATION_EXPIRED');
  });
});
