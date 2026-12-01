'use strict';

jest.mock('../lib/prisma', () => ({
  prisma: {
    user: { findFirst: jest.fn(), findMany: jest.fn() },
    pharmacyRegisteredPharmacist: { findMany: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn() },
  },
}));
jest.mock('../services/posAuditService', () => ({
  requestIp: jest.fn(() => '127.0.0.1'),
  writePosAuditLog: jest.fn().mockResolvedValue(undefined),
}));

const { prisma } = require('../lib/prisma');
const { writePosAuditLog } = require('../services/posAuditService');
const controller = require('../controllers/posPharmacyController');

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

describe('Pharmacy registered pharmacist administration', () => {
  beforeEach(() => jest.clearAllMocks());

  it('tenant-scopes the eligible staff roster and their registration state', async () => {
    prisma.user.findMany.mockResolvedValue([{ id: 'user-1', name: 'Pharmacist One', email: 'pharmacist@example.test', role: 'pharmacist' }]);
    prisma.pharmacyRegisteredPharmacist.findMany.mockResolvedValue([{
      userId: 'user-1',
      registrationNumber: 'RPH-123',
      licenseExpiresAt: new Date('2027-12-31T00:00:00.000Z'),
      verifiedAt: new Date('2026-01-01T00:00:00.000Z'),
      verifiedById: 'admin-1',
    }]);
    const res = response();

    await controller.getRegisteredPharmacists({ company: { id: 'company-1' } }, res, (error) => { throw error; });

    expect(prisma.user.findMany.mock.calls[0][0].where.OR).toEqual([
      { companyId: 'company-1' },
      { companyUsers: { some: { companyId: 'company-1', status: 'active' } } },
    ]);
    expect(prisma.pharmacyRegisteredPharmacist.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId: 'company-1' } }));
    expect(res.body.data.staff[0]).toMatchObject({ registrationNumber: 'RPH-123', verifiedById: 'admin-1' });
  });

  it('stores a tenant-admin attestation and records who verified the licence', async () => {
    prisma.user.findFirst.mockResolvedValue({ id: '507f1f77bcf86cd799439011' });
    prisma.pharmacyRegisteredPharmacist.upsert.mockResolvedValue({
      userId: '507f1f77bcf86cd799439011',
      registrationNumber: 'RPH-456',
      licenseExpiresAt: new Date('2099-12-31T00:00:00.000Z'),
      verifiedAt: new Date('2026-11-30T00:00:00.000Z'),
      verifiedById: 'admin-1',
    });
    const res = response();

    await controller.updateRegisteredPharmacist({
      company: { id: 'company-1' },
      user: { id: 'admin-1' },
      params: { userId: '507f1f77bcf86cd799439011' },
      body: { registrationNumber: 'RPH-456', licenseExpiresAt: '2099-12-31', verified: true },
    }, res, (error) => { throw error; });

    expect(prisma.pharmacyRegisteredPharmacist.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyId_userId: { companyId: 'company-1', userId: '507f1f77bcf86cd799439011' } },
      create: expect.objectContaining({ verifiedById: 'admin-1', verifiedAt: expect.any(Date) }),
      update: expect.objectContaining({ verifiedById: 'admin-1', verifiedAt: expect.any(Date) }),
    }));
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'PHARMACY_PHARMACIST_REGISTRATION_VERIFIED',
      companyId: 'company-1',
      userId: 'admin-1',
    }));
    expect(res.body.data.verifiedById).toBe('admin-1');
  });
});
