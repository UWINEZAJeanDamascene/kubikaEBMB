'use strict';

jest.mock('../lib/prisma', () => ({
  prisma: {
    product: {
      findMany: jest.fn(),
    },
    pharmacyPrescription: {
      findFirst: jest.fn(),
    },
    pharmacyRegisteredPharmacist: {
      findFirst: jest.fn(),
    },
  },
}));

jest.mock('../services/posAuditService', () => ({
  writePosAuditLog: jest.fn().mockResolvedValue(undefined),
  requestIp: jest.fn().mockReturnValue('127.0.0.1'),
}));

const { prisma } = require('../lib/prisma');
const controller = require('../controllers/posPharmacyPrescriptionController');

describe('Pharmacy prescription medicine catalog search', () => {
  beforeEach(() => jest.clearAllMocks());

  it('searches by ingredient, manufacturer, and ATC through normalized catalog text', async () => {
    prisma.product.findMany.mockResolvedValue([{
      id: 'medicine-1',
      name: 'Co-Amoxiclav 625 mg',
      sku: 'COAMOX-625',
      customFields: {
        pharmacy: {
          genericName: 'Amoxicillin / clavulanic acid',
          brandName: 'Co-Amoxiclav',
          manufacturerName: 'Example Labs',
          activeIngredients: [
            { name: 'Amoxicillin', strength: '500 mg' },
            { name: 'Clavulanic acid', strength: '125 mg' },
          ],
          atcCode: 'J01CR02',
          atcName: 'Amoxicillin and beta-lactamase inhibitor',
          prescriptionStatus: 'PRESCRIPTION',
        },
      },
    }]);
    const res = response();

    await controller.searchPrescriptionProducts({
      posAuthContext: {
        company: { id: 'company-1' },
        register: { id: 'register-1' },
        user: { id: 'user-1' },
      },
      query: { q: 'amoxicillin' },
    }, res, (error) => { throw error; });

    expect(prisma.product.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        companyId: 'company-1',
        OR: expect.arrayContaining([
          { customFields: { path: ['pharmacy', 'searchText'], string_contains: 'amoxicillin', mode: 'insensitive' } },
          { customFields: { path: ['pharmacy', 'manufacturerName'], string_contains: 'amoxicillin', mode: 'insensitive' } },
        ]),
      }),
    }));
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: [expect.objectContaining({
        id: 'medicine-1',
        manufacturerName: 'Example Labs',
        activeIngredients: [
          { name: 'Amoxicillin', strength: '500 mg' },
          { name: 'Clavulanic acid', strength: '125 mg' },
        ],
        atcCode: 'J01CR02',
        atcName: 'Amoxicillin and beta-lactamase inhibitor',
        atcLevel: 'Chemical substance',
      })],
    });
  });
});

describe('Pharmacy pharmacist registration enforcement', () => {
  beforeEach(() => jest.clearAllMocks());

  const pendingPrescription = {
    id: 'prescription-1',
    companyId: 'company-1',
    registerId: 'register-1',
    status: 'pending_review',
    expiryDate: new Date('2099-12-31T00:00:00.000Z'),
    lines: [],
    patient: { id: 'patient-1' },
    fills: [{ id: 'fill-1', fillNumber: 1, status: 'pending_review', dispenses: [] }],
  };

  it('blocks prescription approval until the reviewer has an active verified registration', async () => {
    prisma.pharmacyPrescription.findFirst.mockResolvedValue(pendingPrescription);
    prisma.pharmacyRegisteredPharmacist.findFirst.mockResolvedValue(null);
    const res = response();

    await controller.reviewPrescription({
      posAuthContext: { company: { id: 'company-1' }, register: { id: 'register-1' }, user: { id: 'user-1' } },
      params: { prescriptionId: 'prescription-1' },
      body: { decision: 'approve' },
    }, res, (error) => { throw error; });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      code: 'PHARMACY_PHARMACIST_REGISTRATION_REQUIRED',
    }));
  });

  it('blocks dispensing if the current dispenser is not registered', async () => {
    prisma.pharmacyPrescription.findFirst.mockResolvedValue({
      ...pendingPrescription,
      status: 'approved',
      fills: [{ ...pendingPrescription.fills[0], status: 'approved', reviewedById: 'reviewer-1' }],
    });
    prisma.pharmacyRegisteredPharmacist.findFirst.mockResolvedValue(null);
    const res = response();

    await controller.recordDispense({
      posAuthContext: { company: { id: 'company-1' }, register: { id: 'register-1' }, user: { id: 'user-1' } },
      params: { prescriptionId: 'prescription-1' },
      body: { lines: [{ prescriptionLineId: 'line-1', quantity: 1 }] },
    }, res, (error) => { throw error; });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      code: 'PHARMACY_PHARMACIST_REGISTRATION_REQUIRED',
    }));
  });
});

function response() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}
