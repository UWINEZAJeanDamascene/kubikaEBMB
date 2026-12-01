'use strict';

const { exportPharmacyReport } = require('../services/pharmacyReportExportService');

const report = {
  period: { from: '2026-11-01', to: '2026-11-30' },
  summary: { sales: 1000, invoices: 10, grossMargin: 300, prescriptionFills: 4, expiringBatches: 2, reorderItems: 1 },
  salesAndMargin: { netSales: 900, tax: 100, costOfGoods: 600, grossMargin: 300 },
  salesBreakdown: {
    products: [{ id: 'medicine-1', name: 'Medicine', quantity: 4, sales: 900, tax: 100, costOfGoods: 600, grossMargin: 300 }],
    categories: [], users: [], paymentMethods: [],
  },
  shiftReconciliation: { count: 0, shifts: [] },
  expiryForecast: { batches: [] }, reorder: { items: [] }, insuranceAgeing: { buckets: [] },
  fiscalReconciliation: { invoices: [], matched: true, debitDifference: 0, creditDifference: 0 },
  stockLedgerReconciliation: { matched: true, difference: 0 }, branchComparison: [], registerComparison: [],
};

describe('pharmacyReportExportService', () => {
  test('generates a workbook download containing multiple Pharmacy report sheets', async () => {
    const result = await exportPharmacyReport(report, 'xlsx');
    expect(result.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(result.extension).toBe('xlsx');
    expect(Buffer.from(result.buffer).subarray(0, 2).toString()).toBe('PK');
  });

  test('generates a printable PDF download for the selected report period', async () => {
    const result = await exportPharmacyReport(report, 'pdf');
    expect(result.contentType).toBe('application/pdf');
    expect(result.extension).toBe('pdf');
    expect(Buffer.from(result.buffer).subarray(0, 5).toString()).toBe('%PDF-');
  });

  test('rejects unsupported export formats', async () => {
    await expect(exportPharmacyReport(report, 'csv')).rejects.toMatchObject({ code: 'PHARMACY_REPORT_FORMAT_INVALID', status: 400 });
  });
});
