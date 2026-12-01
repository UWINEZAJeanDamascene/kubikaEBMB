'use strict';

jest.mock('../lib/prisma', () => ({
  prisma: {
    pharmacyPrescription: { findFirst: jest.fn() },
    pharmacyPrescriptionScan: { findFirst: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock('../services/posAuditService', () => ({
  requestIp: jest.fn(() => '127.0.0.1'),
  writePosAuditLog: jest.fn().mockResolvedValue(undefined),
}));

const { prisma } = require('../lib/prisma');
const { writePosAuditLog } = require('../services/posAuditService');
const controller = require('../controllers/posPharmacyPrescriptionController');

function response() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    setHeader(name, value) { this.headers[name] = value; return this; },
    send(value) { this.body = value; return this; },
  };
}

const context = {
  company: { id: 'company-1' },
  register: { id: 'register-1' },
  user: { id: 'user-1' },
};

describe('Pharmacy prescription scan storage and access', () => {
  beforeEach(() => jest.clearAllMocks());

  it('stores a validated scan in the same tenant and register as its prescription', async () => {
    prisma.pharmacyPrescription.findFirst.mockResolvedValue({ id: 'prescription-1' });
    const savedScan = {
      fileName: 'rx.pdf',
      mimeType: 'application/pdf',
      fileSize: 13,
      sha256: 'a'.repeat(64),
      uploadedAt: new Date('2026-11-30T00:00:00.000Z'),
    };
    const tx = { pharmacyPrescriptionScan: { upsert: jest.fn().mockResolvedValue(savedScan) } };
    prisma.$transaction.mockImplementation((callback) => callback(tx));
    const res = response();

    await controller.uploadPrescriptionScan({
      posAuthContext: context,
      params: { prescriptionId: 'prescription-1' },
      file: { originalname: 'rx.pdf', buffer: Buffer.from('%PDF-1.7 test') },
    }, res, (error) => { throw error; });

    expect(tx.pharmacyPrescriptionScan.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { prescriptionId: 'prescription-1' },
      create: expect.objectContaining({ companyId: 'company-1', registerId: 'register-1', uploadedById: 'user-1' }),
      update: expect.objectContaining({ companyId: 'company-1', registerId: 'register-1', uploadedById: 'user-1' }),
    }));
    expect(res.statusCode).toBe(201);
    expect(res.body.data.scan).toMatchObject({ mimeType: 'application/pdf', fileName: 'rx.pdf' });
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'PHARMACY_PRESCRIPTION_SCAN_UPLOADED',
      entityType: 'pharmacy_prescription',
      entityId: 'prescription-1',
    }), tx);
  });

  it('only downloads a scan with a matching company and register and marks it private', async () => {
    prisma.pharmacyPrescriptionScan.findFirst.mockResolvedValue({
      fileName: 'rx.pdf', mimeType: 'application/pdf', fileSize: 13, content: Buffer.from('%PDF-1.7 test'),
    });
    const res = response();

    await controller.getPrescriptionScan({
      posAuthContext: context,
      params: { prescriptionId: 'prescription-1' },
    }, res, (error) => { throw error; });

    expect(prisma.pharmacyPrescriptionScan.findFirst.mock.calls[0][0].where).toEqual({
      prescriptionId: 'prescription-1', companyId: 'company-1', registerId: 'register-1',
    });
    expect(res.headers).toMatchObject({
      'Content-Type': 'application/pdf',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    expect(Buffer.isBuffer(res.body)).toBe(true);
  });
});
