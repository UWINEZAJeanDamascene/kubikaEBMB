'use strict';

jest.mock('../lib/prisma', () => ({
  prisma: {
    pharmacyPrescription: { findFirst: jest.fn() },
    systemSettings: { findUnique: jest.fn() },
  },
}));
jest.mock('../services/posAuditService', () => ({
  writePosAuditLog: jest.fn().mockResolvedValue(undefined),
  requestIp: jest.fn().mockReturnValue('127.0.0.1'),
}));

const { prisma } = require('../lib/prisma');
const controller = require('../controllers/posPharmacyPrescriptionController');

function response() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('Pharmacy dispensing label language selection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.pharmacyPrescription.findFirst.mockResolvedValue({
      id: 'prescription-1',
      companyId: 'company-1',
      registerId: 'register-1',
      prescriptionNumber: 'RX-001',
      issueDate: new Date('2026-11-01T00:00:00.000Z'),
      prescriberName: 'Dr Example',
      patient: { id: 'patient-1', fullName: 'Aline', patientCode: 'P001', phone: null, dateOfBirth: null },
      lines: [{ id: 'line-1', strength: '500 mg', dosageForm: 'tablet', dosageInstructions: 'Take one daily' }],
      fills: [{
        id: 'fill-1', fillNumber: 1, status: 'dispensed',
        dispenses: [{ lines: [{ prescriptionLineId: 'line-1', quantity: '1', suppliedProductName: 'Medicine' }] }],
      }],
    });
    prisma.systemSettings.findUnique.mockResolvedValue({ posPharmacySettings: {} });
  });

  it.each(['en', 'fr', 'rw'])('returns a printable label marked for %s', async (language) => {
    const res = response();
    await controller.getPrescriptionLabel({
      posAuthContext: { company: { id: 'company-1' }, register: { id: 'register-1' }, user: { id: 'user-1' } },
      params: { prescriptionId: 'prescription-1' },
      query: { language },
    }, res, (error) => { throw error; });

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        language,
        patientName: 'Aline',
        lines: [expect.objectContaining({ dosageInstructions: 'Take one daily' })],
      }),
    }));
  });

  it('rejects unsupported label languages', async () => {
    const res = response();
    await controller.getPrescriptionLabel({
      posAuthContext: { company: { id: 'company-1' }, register: { id: 'register-1' }, user: { id: 'user-1' } },
      params: { prescriptionId: 'prescription-1' },
      query: { language: 'sw' },
    }, res, (error) => { throw error; });
    expect(res.status).toHaveBeenCalledWith(422);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'PHARMACY_LABEL_LANGUAGE_INVALID' }));
  });
});
