jest.mock('../lib/prisma', () => ({ dbClient: jest.fn() }));

const { dbClient } = require('../lib/prisma');
const {
  getPharmacyReport,
  normalizeReportRange,
  generateDailyPharmacySnapshot,
  REPORT_TYPE,
} = require('../services/pharmacyReportsService');

function createDb({ withPharmacyProduct = false } = {}) {
  const db = {
    posRegister: {
      findMany: jest.fn().mockResolvedValue([{ id: 'register-1', name: 'Pharmacy A', branchId: 'branch-1' }]),
    },
    product: {
      findMany: jest.fn().mockResolvedValue(withPharmacyProduct ? [{
        id: 'product-1',
        name: 'Medicine A',
        isActive: true,
        isArchived: false,
        currentStock: 2,
        lowStockThreshold: 5,
        reorderPoint: 4,
        reorderQuantity: 6,
        averageCost: 4,
        category: { id: 'category-1', name: 'Antibiotics' },
      }] : []),
    },
    invoice: {
      aggregate: jest.fn().mockResolvedValue({
        _count: { _all: 1 },
        _sum: { totalAmount: 118, subtotal: 100, totalDiscount: 0, taxAmount: 18 },
      }),
      groupBy: jest.fn((args) => (
        args.by.includes('fiscalStatus')
          ? [{ fiscalStatus: 'accepted', posPostingStatus: 'posted', _count: { _all: 1 }, _sum: { totalAmount: 118 } }]
          : args.by.includes('cashierId')
            ? [{ cashierId: 'user-1', _count: { _all: 1 }, _sum: { totalAmount: 118, taxAmount: 18 } }]
            : [{ registerId: 'register-1', _count: { _all: 1 }, _sum: { totalAmount: 118 } }]
      )),
    },
    invoiceLine: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { cogsAmount: 60 } }),
      groupBy: jest.fn().mockResolvedValue([{
        productId: 'product-1', productName: 'Medicine A',
        _sum: { qty: 2, lineSubtotal: 100, lineTax: 18, cogsAmount: 60 },
      }]),
    },
    posPayment: { groupBy: jest.fn().mockResolvedValue([]) },
    posShift: { findMany: jest.fn().mockResolvedValue([{
      id: 'shift-1', shiftNumber: 1, status: 'closed', registerId: 'register-1',
      openedById: 'user-1', closedById: 'user-1', openedAt: new Date('2026-03-01T08:00:00Z'),
      closedAt: new Date('2026-03-01T17:00:00Z'), openingFloat: 1000, expectedCash: 1118,
      countedCash: 1118, difference: 0,
      register: { name: 'Pharmacy A', branchId: 'branch-1' },
      openedBy: { name: 'Pharmacist A' }, closedBy: { name: 'Pharmacist A' },
    }]) },
    pharmacyPrescription: {
      groupBy: jest.fn().mockResolvedValue([{ status: 'pending_review', _count: { _all: 1 } }]),
    },
    pharmacyPrescriptionFill: {
      groupBy: jest.fn((args) => (
        args.by.includes('reviewedById')
          ? [{ reviewedById: 'user-1', status: 'approved', _count: { _all: 2 } }]
          : [{ status: 'approved', _count: { _all: 2 } }]
      )),
    },
    pharmacyDispense: { count: jest.fn().mockResolvedValue(1) },
    pharmacyInsuranceClaim: { groupBy: jest.fn().mockResolvedValue([]) },
    pharmacyDispenseLine: {
      groupBy: jest.fn().mockResolvedValue([{
        suppliedProductName: 'Controlled A',
        _sum: { quantity: 3 },
        _count: { _all: 1 },
      }]),
    },
    stockMovement: {
      groupBy: jest.fn().mockResolvedValue([{ reason: 'damage', _sum: { quantity: 1, totalCost: 4 }, _count: { _all: 1 } }]),
    },
    stockLevel: { aggregate: jest.fn().mockResolvedValue({ _sum: { qtyOnHand: 2, totalValue: 40 } }) },
    stockBatch: {
      aggregate: jest.fn().mockResolvedValue({ _count: { _all: 1 }, _sum: { qtyOnHand: 2 } }),
      groupBy: jest.fn().mockResolvedValue([{ recallStatus: 'active', isQuarantined: false, _count: { _all: 1 }, _sum: { qtyOnHand: 2 } }]),
      count: jest.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(3),
      findMany: jest.fn().mockResolvedValue([{
        id: 'batch-1',
        batchNo: 'B-1',
        product: { name: 'Medicine A' },
        expiryDate: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000),
        qtyOnHand: 2,
        recallStatus: 'active',
        isQuarantined: false,
      }]),
    },
    ebmSubmissionQueue: { groupBy: jest.fn().mockResolvedValue([{ ebmStatus: 'accepted', _count: { _all: 1 } }]) },
    posZReport: {
      count: jest.fn().mockResolvedValue(1),
      findMany: jest.fn().mockResolvedValue([{
        id: 'z-report-1',
        registerId: 'register-1',
        zNumber: 7,
        generatedAt: new Date(),
        snapshot: { sales: { total: 118 } },
        register: { name: 'Pharmacy A', branchId: 'branch-1' },
      }]),
    },
    user: { findMany: jest.fn().mockResolvedValue([{ id: 'user-1', name: 'Pharmacist A' }]) },
    warehouse: { findMany: jest.fn().mockResolvedValue([{ id: 'branch-1', name: 'Central branch' }]) },
    reportSnapshot: {
      upsert: jest.fn().mockResolvedValue({ id: 'snapshot-1' }),
    },
    $queryRawUnsafe: jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ debit: '178', credit: '178' }])
      .mockResolvedValueOnce([{ method: 'cash', transactions: 1, amount: '118' }])
      .mockResolvedValueOnce([{ shiftId: 'shift-1', method: 'cash', amount: '118' }]),
  };
  return db;
}

describe('pharmacyReportsService', () => {
  afterEach(() => jest.clearAllMocks());

  test('validates date ranges and caps them at 366 days', () => {
    expect(() => normalizeReportRange('2026-02-30', '2026-03-01')).toThrow('from must be a valid calendar date.');
    expect(() => normalizeReportRange('2026-03-02', '2026-03-01')).toThrow('start date must be on or before');
    expect(() => normalizeReportRange('2025-01-01', '2026-01-02')).toThrow('no more than 366 days');
  });

  test('returns tenant-bound aggregate data without patient identifiers', async () => {
    const db = createDb({ withPharmacyProduct: true });
    const range = normalizeReportRange('2026-03-01', '2026-03-07');
    const report = await getPharmacyReport('company-1', range, db);

    expect(db.posRegister.findMany.mock.calls[0][0].where).toMatchObject({
      companyId: 'company-1',
      systemTillType: 'pharmacy',
    });
    expect(db.invoice.aggregate.mock.calls[0][0].where).toMatchObject({
      companyId: 'company-1',
      posOrigin: true,
      registerId: { in: ['register-1'] },
    });
    expect(report.salesAndMargin).toMatchObject({ netSales: 100, costOfGoods: 60, grossMargin: 40, marginPercent: 40 });
    expect(report.fiscalReconciliation).toMatchObject({
      matched: true,
      invoiceTotal: 118,
      costOfGoods: 60,
      expectedJournalTotal: 178,
    });
    const journalQuery = db.$queryRawUnsafe.mock.calls.find(([query]) => query.includes('FROM journal_entries'))[0];
    expect(journalQuery).toContain("journal.source_type IN ('invoice', 'invoice_cogs')");
    expect(report.stockLedgerReconciliation).toMatchObject({ productQuantity: 2, stockLevelQuantity: 2, matched: true });
    expect(report.stockTurn.ratio).toBe(1.5);
    expect(report.reorder.total).toBe(1);
    expect(report.expiryForecast).toMatchObject({
      expired: 0,
      dueWithin30Days: 1,
      dueWithin60Days: 3,
      dueWithin90Days: 6,
      dueWithinWindow: 6,
      buckets: [
        { label: '0–30 days', count: 1 },
        { label: '31–60 days', count: 2 },
        { label: '61–90 days', count: 3 },
      ],
    });
    expect(report.summary.expiringBatches).toBe(6);
    expect(report.alerts.map((alert) => alert.code)).toEqual(expect.arrayContaining([
      'expiring-stock-30-days',
      'expiring-stock-31-60-days',
      'expiring-stock-61-90-days',
    ]));
    expect(report.alerts.find((alert) => alert.code === 'expiring-stock-30-days')).toMatchObject({ severity: 'critical', count: 1 });
    expect(db.stockBatch.count).toHaveBeenCalledTimes(4);
    expect(report.alerts.map((alert) => alert.code)).toContain('reorder');
    expect(report.controlledMedicines).toEqual([{ medicine: 'Controlled A', dispensedQuantity: 3, lineCount: 1 }]);
    expect(report.zReports.recent[0].salesTotal).toBe(118);
    expect(report.branchComparison[0].branchName).toBe('Central branch');
    expect(report.salesBreakdown.products[0]).toMatchObject({ id: 'product-1', name: 'Medicine A', quantity: 2, sales: 100, tax: 18, grossMargin: 40 });
    expect(report.salesBreakdown.categories[0]).toMatchObject({ id: 'category-1', name: 'Antibiotics', sales: 100 });
    expect(report.salesBreakdown.users[0]).toMatchObject({ userId: 'user-1', name: 'Pharmacist A', invoices: 1, sales: 118 });
    expect(report.salesBreakdown.paymentMethods[0]).toMatchObject({ method: 'cash', transactions: 1, amount: 118 });
    expect(report.shiftReconciliation).toMatchObject({
      count: 1,
      shifts: [{ shiftNumber: 1, registerName: 'Pharmacy A', expectedCash: 1118, countedCash: 1118, variance: 0, paymentBreakdown: { cash: 118 } }],
    });
    expect(report.sourceData.includesPatientIdentifiers).toBe(false);
    expect(JSON.stringify(report)).not.toContain('patientId');
  });

  test('scopes POS reporting to the active branch or register', async () => {
    const db = createDb();
    const range = normalizeReportRange('2026-03-01', '2026-03-07');
    await getPharmacyReport('company-1', range, db, { branchId: 'branch-1', registerId: 'register-1' });
    expect(db.posRegister.findMany.mock.calls[0][0].where).toMatchObject({
      companyId: 'company-1', systemTillType: 'pharmacy', branchId: 'branch-1',
    });
    expect(db.invoice.aggregate.mock.calls[0][0].where.registerId).toEqual({ in: ['register-1'] });
  });

  test('saves an idempotent daily snapshot by company and UTC day', async () => {
    const db = createDb();
    dbClient.mockReturnValue(db);
    const result = await generateDailyPharmacySnapshot('company-1', new Date('2026-04-05T23:59:00.000Z'), db);

    expect(result.id).toBe('snapshot-1');
    expect(db.reportSnapshot.upsert.mock.calls[0][0].where.companyId_reportType_periodType_year_periodNumber).toEqual({
      companyId: 'company-1',
      reportType: REPORT_TYPE,
      periodType: 'daily',
      year: 2026,
      periodNumber: 20260405,
    });
  });
});
