'use strict';

jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../services/pharmacyReportsService', () => ({
  getPharmacyReport: jest.fn(),
  normalizeReportRange: jest.fn((from, to) => ({ from, to })),
}));
jest.mock('../services/pharmacyReportExportService', () => ({
  exportPharmacyReport: jest.fn(),
}));

const { prisma } = require('../lib/prisma');
const { getPharmacyReport, normalizeReportRange } = require('../services/pharmacyReportsService');
const { exportPharmacyReport } = require('../services/pharmacyReportExportService');
const controller = require('../controllers/posPharmacyController');

function response() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    setHeader(name, value) { this.headers[name] = value; },
    send(payload) { this.body = payload; return this; },
  };
}

describe('Pharmacy back-office reports', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns tenant-wide aggregates without requiring a till session or applying register scope', async () => {
    const report = { period: { from: '2026-11-01', to: '2026-11-30' }, summary: { sales: 125000 } };
    getPharmacyReport.mockResolvedValue(report);
    const res = response();

    await controller.getAdminReports({
      company: { id: 'company-1' },
      query: { from: '2026-11-01', to: '2026-11-30' },
    }, res, (error) => { throw error; });

    expect(normalizeReportRange).toHaveBeenCalledWith('2026-11-01', '2026-11-30');
    expect(getPharmacyReport).toHaveBeenCalledWith('company-1', { from: '2026-11-01', to: '2026-11-30' }, prisma);
    expect(res.body).toEqual({ success: true, data: { report, latestDailySnapshot: null } });
  });

  it('exports report files through the same tenant-scoped endpoint', async () => {
    const report = { period: { from: '2026-11-01', to: '2026-11-30' } };
    const buffer = Buffer.from('pharmacy report');
    getPharmacyReport.mockResolvedValue(report);
    exportPharmacyReport.mockResolvedValue({
      buffer,
      contentType: 'application/pdf',
      extension: 'pdf',
    });
    const res = response();

    await controller.getAdminReports({
      company: { id: 'company-1' },
      query: { from: '2026-11-01', to: '2026-11-30', format: 'pdf' },
    }, res, (error) => { throw error; });

    expect(exportPharmacyReport).toHaveBeenCalledWith(report, 'pdf');
    expect(res.headers['Content-Type']).toBe('application/pdf');
    expect(res.headers['Content-Disposition']).toContain('pharmacy-operations-2026-11-01-to-2026-11-30.pdf');
    expect(res.body).toBe(buffer);
  });

  it('rejects requests without a company context', async () => {
    const res = response();

    await controller.getAdminReports({ query: {} }, res, (error) => { throw error; });

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('COMPANY_REQUIRED');
    expect(getPharmacyReport).not.toHaveBeenCalled();
  });
});
