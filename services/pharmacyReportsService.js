'use strict';

const { randomBytes } = require('crypto');
const { dbClient } = require('../lib/prisma');

const REPORT_TYPE = 'pharmacy-operations';
const DAY_MS = 24 * 60 * 60 * 1000;
const REPORTABLE_INVOICE_STATUSES = ['confirmed', 'fully_paid', 'partially_paid', 'sent', 'paid'];
const LOSS_REASONS = ['damage', 'loss', 'theft', 'expired', 'audit_shortage'];

function number(value) {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function dateOnly(date) {
  return date.toISOString().slice(0, 10);
}

function parseDate(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw Object.assign(new Error(`${field} must be a date in YYYY-MM-DD format.`), {
      status: 400,
      code: 'PHARMACY_REPORT_DATE_INVALID',
    });
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || dateOnly(parsed) !== value) {
    throw Object.assign(new Error(`${field} must be a valid calendar date.`), {
      status: 400,
      code: 'PHARMACY_REPORT_DATE_INVALID',
    });
  }
  return parsed;
}

function normalizeReportRange(fromValue, toValue, now = new Date()) {
  const fallbackTo = dateOnly(now);
  const fallbackFrom = dateOnly(new Date(now.getTime() - 29 * DAY_MS));
  const from = parseDate(fromValue || fallbackFrom, 'from');
  const to = parseDate(toValue || fallbackTo, 'to');
  if (from > to) {
    throw Object.assign(new Error('The start date must be on or before the end date.'), {
      status: 400,
      code: 'PHARMACY_REPORT_DATE_RANGE_INVALID',
    });
  }
  if (to.getTime() - from.getTime() > 365 * DAY_MS) {
    throw Object.assign(new Error('Choose a date range of no more than 366 days.'), {
      status: 400,
      code: 'PHARMACY_REPORT_DATE_RANGE_TOO_LARGE',
    });
  }
  return {
    from,
    to,
    toExclusive: new Date(to.getTime() + DAY_MS),
    fromDate: dateOnly(from),
    toDate: dateOnly(to),
  };
}

async function findAllById(model, args) {
  const records = [];
  let cursor;
  for (;;) {
    const page = await model.findMany({
      ...args,
      take: 500,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    records.push(...page);
    if (page.length < 500) return records;
    cursor = page[page.length - 1].id;
  }
}

function groupByBranch(registers, salesByRegister, branchNames) {
  const sales = new Map(salesByRegister.map((row) => [String(row.registerId), row]));
  const branches = new Map();
  for (const register of registers) {
    const branchId = register.branchId || 'unassigned';
    const branch = branches.get(branchId) || {
      branchId: register.branchId || null,
      branchName: register.branchId ? branchNames.get(String(register.branchId)) || 'Unknown branch' : 'Unassigned',
      registerCount: 0,
      invoices: 0,
      sales: 0,
    };
    const registerSales = sales.get(String(register.id));
    branch.registerCount += 1;
    branch.invoices += registerSales?._count?._all || 0;
    branch.sales += number(registerSales?._sum?.totalAmount);
    branches.set(branchId, branch);
  }
  return [...branches.values()].sort((left, right) => right.sales - left.sales);
}

function makeAlerts({
  expiredBatchCount,
  expiringWithin30DaysCount,
  expiringDays31To60Count,
  expiringDays61To90Count,
  reorderCount,
  fiscalStatuses,
  ebmStatuses,
  insuranceAgeing,
}) {
  const alerts = [];
  if (expiredBatchCount) {
    alerts.push({
      code: 'expired-stock',
      severity: 'critical',
      count: expiredBatchCount,
      message: `${expiredBatchCount} pharmacy batch${expiredBatchCount === 1 ? '' : 'es'} are expired.`,
      actionPath: '/batches',
      actionLabel: 'Review batches',
    });
  }
  if (expiringWithin30DaysCount) {
    alerts.push({
      code: 'expiring-stock-30-days',
      severity: 'critical',
      count: expiringWithin30DaysCount,
      message: `${expiringWithin30DaysCount} pharmacy batch${expiringWithin30DaysCount === 1 ? '' : 'es'} expire within 30 days.`,
      actionPath: '/batches',
      actionLabel: 'Review batches',
    });
  }
  if (expiringDays31To60Count) {
    alerts.push({
      code: 'expiring-stock-31-60-days',
      severity: 'warning',
      count: expiringDays31To60Count,
      message: `${expiringDays31To60Count} pharmacy batch${expiringDays31To60Count === 1 ? '' : 'es'} expire in 31–60 days.`,
      actionPath: '/batches',
      actionLabel: 'Review batches',
    });
  }
  if (expiringDays61To90Count) {
    alerts.push({
      code: 'expiring-stock-61-90-days',
      severity: 'warning',
      count: expiringDays61To90Count,
      message: `${expiringDays61To90Count} pharmacy batch${expiringDays61To90Count === 1 ? '' : 'es'} expire in 61–90 days.`,
      actionPath: '/batches',
      actionLabel: 'Review batches',
    });
  }
  if (reorderCount) {
    alerts.push({
      code: 'reorder',
      severity: 'warning',
      count: reorderCount,
      message: `${reorderCount} medicine${reorderCount === 1 ? '' : 's'} are at or below their reorder point.`,
      actionPath: '/products',
      actionLabel: 'Review stock',
    });
  }
  const unresolvedFiscal = fiscalStatuses
    .filter((row) => /failed|pending|unsent|error/i.test(String(row.fiscalStatus || ''))
      || /failed|pending|unsent|error/i.test(String(row.posPostingStatus || '')))
    .reduce((total, row) => total + row._count._all, 0);
  if (unresolvedFiscal) {
    alerts.push({
      code: 'fiscal-follow-up',
      severity: 'critical',
      count: unresolvedFiscal,
      message: `${unresolvedFiscal} sale${unresolvedFiscal === 1 ? '' : 's'} need fiscal follow-up.`,
      actionPath: '/ebm/control-center',
      actionLabel: 'Open fiscal control center',
    });
  }
  const unresolvedSubmissions = ebmStatuses
    .filter((row) => /failed|pending|unsent|error/i.test(String(row.ebmStatus || '')))
    .reduce((total, row) => total + row._count._all, 0);
  if (unresolvedSubmissions) {
    alerts.push({
      code: 'fiscal-submission-follow-up',
      severity: 'critical',
      count: unresolvedSubmissions,
      message: `${unresolvedSubmissions} fiscal submission${unresolvedSubmissions === 1 ? '' : 's'} need follow-up.`,
      actionPath: '/ebm/control-center',
      actionLabel: 'Open fiscal control center',
    });
  }
  const overdueClaims = insuranceAgeing
    .filter((row) => row.bucket === '31-60 days' || row.bucket === '61-90 days' || row.bucket === '90+ days')
    .reduce((total, row) => total + row.claimCount, 0);
  if (overdueClaims) {
    alerts.push({
      code: 'insurance-ageing',
      severity: 'warning',
      count: overdueClaims,
      message: `${overdueClaims} insurance claim${overdueClaims === 1 ? '' : 's'} are over 30 days old.`,
      actionPath: '/pos/pharmacy/checkout?open=insuranceClaims',
      actionLabel: 'Review insurance claims',
    });
  }
  return alerts;
}

async function getPharmacyReport(companyIdValue, rangeValue, queryClient = dbClient(), scope = {}) {
  const companyId = String(companyIdValue || '');
  if (!companyId) {
    throw Object.assign(new Error('A company is required to generate Pharmacy reports.'), {
      status: 400,
      code: 'COMPANY_REQUIRED',
    });
  }
  const range = rangeValue?.from && rangeValue?.toExclusive
    ? rangeValue
    : normalizeReportRange(rangeValue?.fromDate, rangeValue?.toDate);
  const registerWhere = { companyId, systemTillType: 'pharmacy' };
  if (scope.branchId) registerWhere.branchId = String(scope.branchId);
  else if (scope.registerId) registerWhere.id = String(scope.registerId);
  const registers = await findAllById(queryClient.posRegister, {
    where: registerWhere,
    select: { id: true, name: true, branchId: true },
    orderBy: { id: 'asc' },
  });
  const registerIds = registers.map((register) => String(register.id));
  if (!registerIds.length) {
    return {
      period: { from: range.fromDate, to: range.toDate },
      summary: { sales: 0, invoices: 0, grossMargin: 0, prescriptionFills: 0, expiringBatches: 0, reorderItems: 0 },
      salesAndMargin: { netSales: 0, costOfGoods: 0, grossMargin: 0, marginPercent: 0 },
      prescriptionPerformance: { statuses: [], reviewedFills: 0, dispenses: 0 },
      expiryForecast: {
        windowDays: 90,
        expired: 0,
        dueWithin30Days: 0,
        dueWithin60Days: 0,
        dueWithin90Days: 0,
        dueWithinWindow: 0,
        buckets: [
          { label: '0–30 days', count: 0 },
          { label: '31–60 days', count: 0 },
          { label: '61–90 days', count: 0 },
        ],
        batches: [],
      },
      reorder: { total: 0, items: [] },
      stockTurn: { costOfGoods: 0, currentInventoryValue: 0, ratio: null, basis: 'Period cost of goods divided by current inventory value.' },
      batchReport: { onHandBatchCount: 0, onHandQuantity: 0, dispositions: [] },
      insuranceAgeing: { statuses: [], buckets: [] },
      controlledMedicines: [],
      fiscalReconciliation: { invoices: [], ebmSubmissions: [], journal: { debit: 0, credit: 0 }, invoiceTotal: 0, costOfGoods: 0, expectedJournalTotal: 0, debitDifference: 0, creditDifference: 0, matched: true },
      stockLedgerReconciliation: { productQuantity: 0, stockLevelQuantity: 0, difference: 0, matched: true },
      zReports: { count: 0, recent: [] },
      pharmacistWorkload: [],
      salesBreakdown: { products: [], categories: [], users: [], paymentMethods: [] },
      shiftReconciliation: { shifts: [], count: 0 },
      shrinkageAndLoss: [],
      branchComparison: [],
      alerts: [],
      sourceData: { includesPatientIdentifiers: false },
    };
  }

  const pharmacyProductWhere = {
    companyId,
    OR: ['OTC', 'PRESCRIPTION', 'RESTRICTED'].map((prescriptionStatus) => ({
      customFields: { path: ['pharmacy', 'prescriptionStatus'], equals: prescriptionStatus },
    })),
  };
  const products = await findAllById(queryClient.product, {
    where: pharmacyProductWhere,
    select: {
      id: true,
      name: true,
      isActive: true,
      isArchived: true,
      currentStock: true,
      lowStockThreshold: true,
      reorderPoint: true,
      reorderQuantity: true,
      averageCost: true,
    },
    orderBy: { id: 'asc' },
  });
  const productIds = products.map((product) => String(product.id));
  const invoiceWhere = {
    companyId,
    posOrigin: true,
    registerId: { in: registerIds },
    invoiceDate: { gte: range.from, lt: range.toExclusive },
    status: { in: REPORTABLE_INVOICE_STATUSES },
  };
  const invoiceLineWhere = {
    companyId,
    invoice: { is: invoiceWhere },
  };
  const nowStart = new Date();
  nowStart.setUTCHours(0, 0, 0, 0);
  const date30DaysEnd = new Date(nowStart.getTime() + 30 * DAY_MS);
  const date60DaysEnd = new Date(nowStart.getTime() + 60 * DAY_MS);
  const date90DaysEnd = new Date(nowStart.getTime() + 90 * DAY_MS);

  const [
    invoiceTotals,
    lineTotals,
    salesByRegister,
    prescriptionStatuses,
    fillStatuses,
    reviewedByStatus,
    dispenseTotals,
    insuranceStatuses,
    insuranceAgeing,
    controlledRows,
    movementReasons,
    stockTotals,
    batchTotals,
    batchDispositions,
    expiredBatchCount,
    expiringWithin30DaysCount,
    expiringDays31To60Count,
    expiringDays61To90Count,
    forecastBatches,
    fiscalStatuses,
    ebmStatuses,
    zReportCount,
    recentZReports,
    journalTotals,
    lineTotalsByProduct,
    cashierTotals,
    paymentTotals,
    shifts,
    legacyPaymentTotals,
    legacyShiftPayments,
  ] = await Promise.all([
    queryClient.invoice.aggregate({
      where: invoiceWhere,
      _count: { _all: true },
      _sum: { totalAmount: true, subtotal: true, totalDiscount: true, taxAmount: true },
    }),
    queryClient.invoiceLine.aggregate({
      where: invoiceLineWhere,
      _sum: { cogsAmount: true },
    }),
    queryClient.invoice.groupBy({
      by: ['registerId'],
      where: invoiceWhere,
      _count: { _all: true },
      _sum: { totalAmount: true },
    }),
    queryClient.pharmacyPrescription.groupBy({
      by: ['status'],
      where: { companyId, registerId: { in: registerIds }, createdAt: { gte: range.from, lt: range.toExclusive } },
      _count: { _all: true },
    }),
    queryClient.pharmacyPrescriptionFill.groupBy({
      by: ['status'],
      where: { companyId, registerId: { in: registerIds }, createdAt: { gte: range.from, lt: range.toExclusive } },
      _count: { _all: true },
    }),
    queryClient.pharmacyPrescriptionFill.groupBy({
      by: ['reviewedById', 'status'],
      where: {
        companyId,
        registerId: { in: registerIds },
        reviewedAt: { gte: range.from, lt: range.toExclusive },
        reviewedById: { not: null },
      },
      _count: { _all: true },
    }),
    queryClient.pharmacyDispense.count({
      where: { companyId, registerId: { in: registerIds }, createdAt: { gte: range.from, lt: range.toExclusive } },
    }),
    queryClient.pharmacyInsuranceClaim.groupBy({
      by: ['status'],
      where: {
        companyId,
        invoice: { is: { registerId: { in: registerIds }, invoiceDate: { gte: range.from, lt: range.toExclusive } } },
      },
      _count: { _all: true },
      _sum: { claimAmount: true, settledAmount: true },
    }),
    queryClient.$queryRawUnsafe(
      `SELECT CASE
          WHEN CURRENT_DATE - claim.created_at::date <= 30 THEN '0-30 days'
          WHEN CURRENT_DATE - claim.created_at::date <= 60 THEN '31-60 days'
          WHEN CURRENT_DATE - claim.created_at::date <= 90 THEN '61-90 days'
          ELSE '90+ days'
        END AS bucket,
        COUNT(*)::int AS "claimCount",
        COALESCE(SUM(GREATEST(claim.claim_amount - claim.settled_amount, 0)), 0)::text AS "outstandingAmount"
       FROM pharmacy_insurance_claims claim
       JOIN invoices invoice ON invoice.company_id = claim.company_id AND invoice.id = claim.invoice_id
       WHERE claim.company_id = $1
         AND invoice.register_id = ANY($2::text[])
         AND claim.status NOT IN ('settled', 'rejected', 'cancelled')
       GROUP BY bucket
       ORDER BY MIN(claim.created_at)`,
      companyId,
      registerIds,
    ),
    queryClient.pharmacyDispenseLine.groupBy({
        by: ['suppliedProductName'],
        where: {
          dispense: { is: { companyId, registerId: { in: registerIds }, createdAt: { gte: range.from, lt: range.toExclusive } } },
          prescriptionLine: { is: { controlled: true } },
        },
        _sum: { quantity: true },
        _count: { _all: true },
        orderBy: { _sum: { quantity: 'desc' } },
        take: 50,
      }),
    productIds.length
      ? queryClient.stockMovement.groupBy({
        by: ['reason'],
        where: {
          companyId,
          productId: { in: productIds },
          reason: { in: LOSS_REASONS },
          movementDate: { gte: range.from, lt: range.toExclusive },
        },
        _sum: { quantity: true, totalCost: true },
        _count: { _all: true },
      })
      : Promise.resolve([]),
    productIds.length
      ? queryClient.stockLevel.aggregate({
        where: { companyId, productId: { in: productIds } },
        _sum: { qtyOnHand: true, totalValue: true },
      })
      : Promise.resolve({ _sum: {} }),
    productIds.length
      ? queryClient.stockBatch.aggregate({
        where: { companyId, productId: { in: productIds }, qtyOnHand: { gt: 0 } },
        _count: { _all: true },
        _sum: { qtyOnHand: true },
      })
      : Promise.resolve({ _count: { _all: 0 }, _sum: {} }),
    productIds.length
      ? queryClient.stockBatch.groupBy({
        by: ['recallStatus', 'isQuarantined'],
        where: { companyId, productId: { in: productIds }, qtyOnHand: { gt: 0 } },
        _count: { _all: true },
        _sum: { qtyOnHand: true },
      })
      : Promise.resolve([]),
    productIds.length
      ? queryClient.stockBatch.count({
        where: { companyId, productId: { in: productIds }, qtyOnHand: { gt: 0 }, expiryDate: { lt: nowStart } },
      })
      : Promise.resolve(0),
    productIds.length
      ? queryClient.stockBatch.count({
        where: {
          companyId,
          productId: { in: productIds },
          qtyOnHand: { gt: 0 },
          expiryDate: { gte: nowStart, lte: date30DaysEnd },
        },
      })
      : Promise.resolve(0),
    productIds.length
      ? queryClient.stockBatch.count({
        where: {
          companyId,
          productId: { in: productIds },
          qtyOnHand: { gt: 0 },
          expiryDate: { gt: date30DaysEnd, lte: date60DaysEnd },
        },
      })
      : Promise.resolve(0),
    productIds.length
      ? queryClient.stockBatch.count({
        where: {
          companyId,
          productId: { in: productIds },
          qtyOnHand: { gt: 0 },
          expiryDate: { gt: date60DaysEnd, lte: date90DaysEnd },
        },
      })
      : Promise.resolve(0),
    productIds.length
      ? queryClient.stockBatch.findMany({
        where: {
          companyId,
          productId: { in: productIds },
          qtyOnHand: { gt: 0 },
          expiryDate: { lte: date90DaysEnd },
        },
        select: {
          id: true,
          batchNo: true,
          product: { select: { name: true } },
          expiryDate: true,
          qtyOnHand: true,
          recallStatus: true,
          isQuarantined: true,
        },
        orderBy: { expiryDate: 'asc' },
        take: 100,
      })
      : Promise.resolve([]),
    queryClient.invoice.groupBy({
      by: ['fiscalStatus', 'posPostingStatus'],
      where: invoiceWhere,
      _count: { _all: true },
      _sum: { totalAmount: true },
    }),
    queryClient.ebmSubmissionQueue.groupBy({
      by: ['ebmStatus'],
      where: {
        companyId,
        registerId: { in: registerIds },
        createdAt: { gte: range.from, lt: range.toExclusive },
        documentType: 'pos',
      },
      _count: { _all: true },
    }),
    queryClient.posZReport.count({
      where: { companyId, registerId: { in: registerIds }, generatedAt: { gte: range.from, lt: range.toExclusive } },
    }),
    queryClient.posZReport.findMany({
      where: { companyId, registerId: { in: registerIds }, generatedAt: { gte: range.from, lt: range.toExclusive } },
      select: {
        id: true,
        registerId: true,
        zNumber: true,
        generatedAt: true,
        snapshot: true,
        register: { select: { name: true, branchId: true } },
      },
      orderBy: { generatedAt: 'desc' },
      take: 50,
    }),
    queryClient.$queryRawUnsafe(
      `SELECT COALESCE(SUM(journal.total_debit), 0)::text AS debit,
              COALESCE(SUM(journal.total_credit), 0)::text AS credit
         FROM journal_entries journal
         JOIN invoices invoice
           ON invoice.company_id = journal.company_id
          AND invoice.id = journal.source_id
        WHERE invoice.company_id = $1
          AND invoice.pos_origin = true
          AND invoice.register_id = ANY($2::text[])
          AND invoice.invoice_date >= $3
          AND invoice.invoice_date < $4
          AND invoice.status = ANY($5::text[])
          AND journal.source_type IN ('invoice', 'invoice_cogs')
          AND journal.status = 'posted'`,
      companyId,
      registerIds,
      range.from,
      range.toExclusive,
      REPORTABLE_INVOICE_STATUSES,
    ),
    queryClient.invoiceLine.groupBy({
      by: ['productId', 'productName'],
      where: invoiceLineWhere,
      _sum: { qty: true, lineSubtotal: true, lineTax: true, cogsAmount: true },
    }),
    queryClient.invoice.groupBy({
      by: ['cashierId'],
      where: { ...invoiceWhere, cashierId: { not: null } },
      _count: { _all: true },
      _sum: { totalAmount: true, taxAmount: true },
    }),
    queryClient.posPayment.groupBy({
      by: ['method'],
      where: {
        companyId,
        registerId: { in: registerIds },
        status: 'SUCCESS',
        sale: { is: { invoiceDate: { gte: range.from, lt: range.toExclusive }, status: { in: REPORTABLE_INVOICE_STATUSES } } },
      },
      _count: { _all: true },
      _sum: { amount: true },
    }),
    queryClient.posShift.findMany({
      where: {
        companyId,
        registerId: { in: registerIds },
        OR: [
          { openedAt: { gte: range.from, lt: range.toExclusive } },
          { closedAt: { gte: range.from, lt: range.toExclusive } },
        ],
      },
      select: {
        id: true,
        shiftNumber: true,
        status: true,
        registerId: true,
        openedById: true,
        closedById: true,
        openedAt: true,
        closedAt: true,
        openingFloat: true,
        expectedCash: true,
        countedCash: true,
        difference: true,
        register: { select: { name: true, branchId: true } },
        openedBy: { select: { name: true } },
        closedBy: { select: { name: true } },
      },
      orderBy: { openedAt: 'desc' },
      take: 500,
    }),
    queryClient.$queryRawUnsafe(
      `SELECT LOWER(REPLACE(COALESCE(tender->>'paymentMethod', tender->>'method', 'unknown'), ' ', '_')) AS method,
              COUNT(*)::int AS transactions,
              COALESCE(SUM(CASE
                WHEN COALESCE(tender->>'amount', '') ~ '^[0-9]+(\\.[0-9]+)?$'
                THEN (tender->>'amount')::numeric
                ELSE 0
              END), 0)::text AS amount
         FROM invoices invoice
         CROSS JOIN LATERAL jsonb_array_elements(CASE
           WHEN EXISTS (
             SELECT 1 FROM pos_payments v2
              WHERE v2.company_id = invoice.company_id AND v2.sale_id = invoice.id
           ) THEN '[]'::jsonb
           WHEN jsonb_typeof(invoice.payments) = 'array' THEN invoice.payments
           ELSE '[]'::jsonb
         END) tender
        WHERE invoice.company_id = $1
          AND invoice.pos_origin = TRUE
          AND invoice.register_id = ANY($2::text[])
          AND invoice.invoice_date >= $3
          AND invoice.invoice_date < $4
          AND invoice.status = ANY($5::text[])
          AND CASE
            WHEN COALESCE(tender->>'amount', '') ~ '^[0-9]+(\\.[0-9]+)?$'
            THEN (tender->>'amount')::numeric > 0
            ELSE FALSE
          END
        GROUP BY method`,
      companyId,
      registerIds,
      range.from,
      range.toExclusive,
      REPORTABLE_INVOICE_STATUSES,
    ),
    queryClient.$queryRawUnsafe(
      `SELECT invoice.shift_id AS "shiftId",
              LOWER(REPLACE(COALESCE(tender->>'paymentMethod', tender->>'method', 'unknown'), ' ', '_')) AS method,
              COALESCE(SUM(CASE
                WHEN COALESCE(tender->>'amount', '') ~ '^[0-9]+(\\.[0-9]+)?$'
                THEN (tender->>'amount')::numeric
                ELSE 0
              END), 0)::text AS amount
         FROM invoices invoice
         CROSS JOIN LATERAL jsonb_array_elements(CASE
           WHEN EXISTS (
             SELECT 1 FROM pos_payments v2
              WHERE v2.company_id = invoice.company_id AND v2.sale_id = invoice.id
           ) THEN '[]'::jsonb
           WHEN jsonb_typeof(invoice.payments) = 'array' THEN invoice.payments
           ELSE '[]'::jsonb
         END) tender
        WHERE invoice.company_id = $1
          AND invoice.pos_origin = TRUE
          AND invoice.register_id = ANY($2::text[])
          AND invoice.invoice_date >= $3
          AND invoice.invoice_date < $4
          AND invoice.status = ANY($5::text[])
          AND invoice.shift_id IS NOT NULL
          AND CASE
            WHEN COALESCE(tender->>'amount', '') ~ '^[0-9]+(\\.[0-9]+)?$'
            THEN (tender->>'amount')::numeric > 0
            ELSE FALSE
          END
        GROUP BY invoice.shift_id, method`,
      companyId,
      registerIds,
      range.from,
      range.toExclusive,
      REPORTABLE_INVOICE_STATUSES,
    ),
  ]);

  const lineProductIds = [...new Set(lineTotalsByProduct.map((row) => String(row.productId || '')).filter(Boolean))];
  const lineProducts = lineProductIds.length
    ? await queryClient.product.findMany({
      where: { companyId, id: { in: lineProductIds } },
      select: { id: true, name: true, category: { select: { id: true, name: true } } },
    })
    : [];
  const lineProductsById = new Map(lineProducts.map((product) => [String(product.id), product]));
  const lineDetails = lineTotalsByProduct.map((row) => {
    const product = lineProductsById.get(String(row.productId));
    return {
      productId: row.productId,
      productName: row.productName || product?.name || 'Medicine',
      categoryId: product?.category?.id || null,
      categoryName: product?.category?.name || 'Uncategorized',
      qty: row._sum?.qty,
      lineSubtotal: row._sum?.lineSubtotal,
      lineTax: row._sum?.lineTax,
      cogsAmount: row._sum?.cogsAmount,
    };
  });

  const userIds = [...new Set([
    ...reviewedByStatus.map((row) => row.reviewedById),
    ...cashierTotals.map((row) => row.cashierId),
  ].filter(Boolean).map(String))];
  const users = userIds.length
    ? await queryClient.user.findMany({
      where: { companyId, id: { in: userIds } },
      select: { id: true, name: true },
    })
    : [];
  const userNames = new Map(users.map((user) => [String(user.id), user.name]));
  const branchIds = [...new Set(registers.map((register) => register.branchId).filter(Boolean).map(String))];
  const branches = branchIds.length
    ? await queryClient.warehouse.findMany({
      where: { companyId, id: { in: branchIds } },
      select: { id: true, name: true },
    })
    : [];
  const branchNames = new Map(branches.map((branch) => [String(branch.id), branch.name]));
  const workload = new Map();
  for (const row of reviewedByStatus) {
    const id = String(row.reviewedById);
    const item = workload.get(id) || { userId: id, name: userNames.get(id) || 'Staff member', reviewedFills: 0, statuses: {} };
    item.reviewedFills += row._count._all;
    item.statuses[row.status] = row._count._all;
    workload.set(id, item);
  }

  const aggregateLineRows = (keyOf, labelOf) => {
    const grouped = new Map();
    for (const line of lineDetails) {
      const key = String(keyOf(line) || 'unassigned');
      const item = grouped.get(key) || {
        id: key,
        name: labelOf(line) || 'Uncategorized',
        quantity: 0,
        sales: 0,
        tax: 0,
        costOfGoods: 0,
        grossMargin: 0,
      };
      item.quantity += number(line.qty);
      item.sales += number(line.lineSubtotal);
      item.tax += number(line.lineTax);
      item.costOfGoods += number(line.cogsAmount);
      item.grossMargin += number(line.lineSubtotal) - number(line.cogsAmount);
      grouped.set(key, item);
    }
    return [...grouped.values()].sort((left, right) => right.sales - left.sales);
  };
  const salesByProduct = aggregateLineRows(
    (line) => line.productId,
    (line) => line.productName || line.product?.name,
  );
  const salesByCategory = aggregateLineRows(
    (line) => line.categoryId,
    (line) => line.categoryName || 'Uncategorized',
  );
  const cashierMap = new Map(cashierTotals.map((row) => [String(row.cashierId), row]));
  const salesByUser = [...cashierMap.entries()].map(([userId, row]) => ({
    userId,
    name: userNames.get(userId) || 'Staff member',
    invoices: row._count?._all || 0,
    sales: number(row._sum?.totalAmount),
    tax: number(row._sum?.taxAmount),
  })).sort((left, right) => right.sales - left.sales);
  const paymentByMethod = new Map();
  for (const row of paymentTotals) {
    const method = String(row.method || 'unknown').toLowerCase();
    paymentByMethod.set(method, {
      method,
      transactions: (paymentByMethod.get(method)?.transactions || 0) + (row._count?._all || 0),
      amount: (paymentByMethod.get(method)?.amount || 0) + number(row._sum?.amount),
    });
  }
  for (const row of legacyPaymentTotals) {
    const method = String(row.method || 'unknown').toLowerCase();
    paymentByMethod.set(method, {
      method,
      transactions: (paymentByMethod.get(method)?.transactions || 0) + Number(row.transactions || 0),
      amount: (paymentByMethod.get(method)?.amount || 0) + number(row.amount),
    });
  }
  const salesByPaymentMethod = [...paymentByMethod.values()].sort((left, right) => right.amount - left.amount);
  const shiftPaymentTotals = await queryClient.posPayment.groupBy({
    by: ['shiftId', 'method'],
    where: {
      companyId,
      registerId: { in: registerIds },
      status: 'SUCCESS',
      createdAt: { gte: range.from, lt: range.toExclusive },
    },
    _sum: { amount: true },
  });
  const paymentsByShift = new Map();
  for (const row of shiftPaymentTotals) {
    const shiftId = String(row.shiftId || '');
    if (!shiftId) continue;
    const paymentBreakdown = paymentsByShift.get(shiftId) || {};
    paymentBreakdown[String(row.method || 'unknown').toLowerCase()] = number(row._sum?.amount);
    paymentsByShift.set(shiftId, paymentBreakdown);
  }
  for (const row of legacyShiftPayments) {
    const shiftId = String(row.shiftId || '');
    if (!shiftId) continue;
    const paymentBreakdown = paymentsByShift.get(shiftId) || {};
    const method = String(row.method || 'unknown').toLowerCase();
    paymentBreakdown[method] = (paymentBreakdown[method] || 0) + number(row.amount);
    paymentsByShift.set(shiftId, paymentBreakdown);
  }
  const shiftReconciliation = shifts.map((shift) => ({
    shiftId: shift.id,
    shiftNumber: shift.shiftNumber,
    status: shift.status,
    registerId: shift.registerId,
    registerName: shift.register?.name || 'Register',
    branchId: shift.register?.branchId || null,
    cashierName: shift.closedBy?.name || shift.openedBy?.name || 'Staff member',
    openedAt: shift.openedAt?.toISOString?.() || null,
    closedAt: shift.closedAt?.toISOString?.() || null,
    openingFloat: number(shift.openingFloat),
    expectedCash: shift.expectedCash == null ? null : number(shift.expectedCash),
    countedCash: shift.countedCash == null ? null : number(shift.countedCash),
    variance: shift.difference == null ? null : number(shift.difference),
    paymentBreakdown: paymentsByShift.get(String(shift.id)) || {},
  }));

  const reorderCandidates = products
    .filter((product) => product.isActive && !product.isArchived)
    .map((product) => {
      const currentStock = number(product.currentStock);
      const reorderPoint = Math.max(number(product.reorderPoint), number(product.lowStockThreshold));
      return {
        productId: product.id,
        name: product.name,
        currentStock,
        reorderPoint,
        suggestedQuantity: number(product.reorderQuantity),
        estimatedValue: number(product.reorderQuantity) * number(product.averageCost),
      };
    })
    .filter((item) => item.currentStock <= item.reorderPoint)
    .sort((left, right) => left.currentStock - right.currentStock);
  const reorderItems = reorderCandidates.slice(0, 100);
  const expiringBatches = forecastBatches.map((batch) => ({
    id: batch.id,
    batchNo: batch.batchNo,
    productName: batch.product.name,
    expiryDate: batch.expiryDate?.toISOString() || null,
    daysToExpiry: batch.expiryDate ? Math.ceil((batch.expiryDate.getTime() - nowStart.getTime()) / DAY_MS) : null,
    quantity: number(batch.qtyOnHand),
    recallStatus: batch.recallStatus,
    isQuarantined: batch.isQuarantined,
  }));
  const salesExTax = number(invoiceTotals._sum?.subtotal) - number(invoiceTotals._sum?.totalDiscount);
  const costOfGoods = number(lineTotals._sum?.cogsAmount);
  const grossMargin = salesExTax - costOfGoods;
  const invoiceTotal = number(invoiceTotals._sum?.totalAmount);
  const journalDebit = number(journalTotals[0]?.debit);
  const journalCredit = number(journalTotals[0]?.credit);
  const expectedJournalTotal = invoiceTotal + costOfGoods;
  const productQuantity = products.reduce((total, product) => total + number(product.currentStock), 0);
  const stockLevelQuantity = number(stockTotals._sum?.qtyOnHand);
  const stockLedgerReconciliation = {
    productQuantity,
    stockLevelQuantity,
    difference: productQuantity - stockLevelQuantity,
    matched: Math.abs(productQuantity - stockLevelQuantity) < 0.0001,
  };
  const ageing = insuranceAgeing.map((row) => ({
    bucket: row.bucket,
    claimCount: Number(row.claimCount),
    outstandingAmount: number(row.outstandingAmount),
  }));
  const salesByRegisterMap = new Map(salesByRegister.map((row) => [String(row.registerId), row]));
  const registerComparison = registers.map((register) => {
    const row = salesByRegisterMap.get(String(register.id));
    return {
      registerId: register.id,
      registerName: register.name,
      branchId: register.branchId || null,
      branchName: register.branchId ? branchNames.get(String(register.branchId)) || 'Unknown branch' : 'Unassigned',
      invoices: row?._count?._all || 0,
      sales: number(row?._sum?.totalAmount),
    };
  }).sort((left, right) => right.sales - left.sales);
  const dueWithin90Days = expiringWithin30DaysCount + expiringDays31To60Count + expiringDays61To90Count;
  const alerts = makeAlerts({
    expiredBatchCount,
    expiringWithin30DaysCount,
    expiringDays31To60Count,
    expiringDays61To90Count,
    reorderCount: reorderCandidates.length,
    fiscalStatuses,
    ebmStatuses,
    insuranceAgeing: ageing,
  });

  return {
    period: { from: range.fromDate, to: range.toDate },
    summary: {
      sales: invoiceTotal,
      invoices: invoiceTotals._count._all,
      grossMargin,
      prescriptionFills: fillStatuses.reduce((total, row) => total + row._count._all, 0),
      expiringBatches: dueWithin90Days,
      reorderItems: reorderCandidates.length,
    },
    salesAndMargin: {
      netSales: salesExTax,
      costOfGoods,
      grossMargin,
      marginPercent: salesExTax > 0 ? (grossMargin / salesExTax) * 100 : 0,
      tax: number(invoiceTotals._sum?.taxAmount),
      invoiceTotal,
    },
    prescriptionPerformance: {
      statuses: prescriptionStatuses.map((row) => ({ status: row.status, count: row._count._all })),
      fillsByStatus: fillStatuses.map((row) => ({ status: row.status, count: row._count._all })),
      reviewedFills: reviewedByStatus.reduce((total, row) => total + row._count._all, 0),
      dispenses: dispenseTotals,
    },
    expiryForecast: {
      windowDays: 90,
      expired: expiredBatchCount,
      dueWithin30Days: expiringWithin30DaysCount,
      dueWithin60Days: expiringWithin30DaysCount + expiringDays31To60Count,
      dueWithin90Days,
      dueWithinWindow: dueWithin90Days,
      buckets: [
        { label: '0–30 days', count: expiringWithin30DaysCount },
        { label: '31–60 days', count: expiringDays31To60Count },
        { label: '61–90 days', count: expiringDays61To90Count },
      ],
      batches: expiringBatches,
      listLimit: 100,
      complete: forecastBatches.length < 100,
    },
    reorder: { total: reorderCandidates.length, items: reorderItems, listLimit: 100 },
    stockTurn: {
      costOfGoods,
      currentInventoryValue: number(stockTotals._sum?.totalValue),
      ratio: number(stockTotals._sum?.totalValue) > 0 ? costOfGoods / number(stockTotals._sum?.totalValue) : null,
      basis: 'Period cost of goods divided by current inventory value; use as a directional proxy, not an average-stock accounting measure.',
    },
    batchReport: {
      onHandBatchCount: batchTotals._count._all,
      onHandQuantity: number(batchTotals._sum?.qtyOnHand),
      dispositions: batchDispositions.map((row) => ({
        recallStatus: row.recallStatus,
        isQuarantined: row.isQuarantined,
        count: row._count._all,
        quantity: number(row._sum?.qtyOnHand),
      })),
    },
    insuranceAgeing: {
      statuses: insuranceStatuses.map((row) => ({
        status: row.status,
        count: row._count._all,
        claimAmount: number(row._sum?.claimAmount),
        settledAmount: number(row._sum?.settledAmount),
      })),
      buckets: ageing,
    },
    controlledMedicines: controlledRows.map((row) => ({
      medicine: row.suppliedProductName,
      dispensedQuantity: number(row._sum?.quantity),
      lineCount: row._count._all,
    })),
    fiscalReconciliation: {
      invoices: fiscalStatuses.map((row) => ({
        fiscalStatus: row.fiscalStatus || 'not-reported',
        postingStatus: row.posPostingStatus || 'not-reported',
        count: row._count._all,
        amount: number(row._sum?.totalAmount),
      })),
      ebmSubmissions: ebmStatuses.map((row) => ({ status: row.ebmStatus, count: row._count._all })),
      journal: { debit: journalDebit, credit: journalCredit },
      invoiceTotal,
      costOfGoods,
      expectedJournalTotal,
      debitDifference: expectedJournalTotal - journalDebit,
      creditDifference: expectedJournalTotal - journalCredit,
      matched: Math.abs(expectedJournalTotal - journalDebit) < 0.01 && Math.abs(expectedJournalTotal - journalCredit) < 0.01,
    },
    stockLedgerReconciliation,
    zReports: {
      count: zReportCount,
      recent: recentZReports.map((report) => ({
        id: report.id,
        registerId: report.registerId,
        registerName: report.register.name,
        branchId: report.register.branchId,
        branchName: report.register.branchId ? branchNames.get(String(report.register.branchId)) || 'Unknown branch' : 'Unassigned',
        zNumber: report.zNumber,
        generatedAt: report.generatedAt.toISOString(),
        salesTotal: number(report.snapshot?.sales?.total),
      })),
    },
    pharmacistWorkload: [...workload.values()].sort((left, right) => right.reviewedFills - left.reviewedFills),
    salesBreakdown: { products: salesByProduct, categories: salesByCategory, users: salesByUser, paymentMethods: salesByPaymentMethod },
    shiftReconciliation: { shifts: shiftReconciliation, count: shiftReconciliation.length },
    shrinkageAndLoss: movementReasons.map((row) => ({
      reason: row.reason,
      count: row._count._all,
      quantity: number(row._sum?.quantity),
      value: number(row._sum?.totalCost),
    })),
    branchComparison: groupByBranch(registers, salesByRegister, branchNames),
    registerComparison,
    alerts,
    sourceData: {
      sales: 'POS invoices and invoice lines',
      accounting: 'Posted POS sale journal entries matched by invoice source ID',
      inventory: 'Stock levels, batches, and pharmacy product stock movements',
      includesPatientIdentifiers: false,
    },
  };
}

async function generateDailyPharmacySnapshot(companyIdValue, now = new Date(), queryClient = dbClient()) {
  const companyId = String(companyIdValue || '');
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayEnd = new Date(dayStart.getTime() + DAY_MS);
  const day = dateOnly(dayStart);
  const range = {
    from: dayStart,
    to: new Date(dayEnd.getTime() - DAY_MS),
    toExclusive: dayEnd,
    fromDate: day,
    toDate: day,
  };
  const report = await getPharmacyReport(companyId, range, queryClient);
  const periodNumber = Number(day.replace(/-/g, ''));
  const summary = report.summary;
  return queryClient.reportSnapshot.upsert({
    where: {
      companyId_reportType_periodType_year_periodNumber: {
        companyId,
        reportType: REPORT_TYPE,
        periodType: 'daily',
        year: dayStart.getUTCFullYear(),
        periodNumber,
      },
    },
    create: {
      id: randomBytes(12).toString('hex'),
      companyId,
      reportType: REPORT_TYPE,
      periodType: 'daily',
      periodStart: dayStart,
      periodEnd: dayEnd,
      periodLabel: `Pharmacy operations ${day}`,
      year: dayStart.getUTCFullYear(),
      periodNumber,
      data: report,
      summary,
      calculationSource: 'pharmacy-ledgers',
      status: 'completed',
    },
    update: {
      periodStart: dayStart,
      periodEnd: dayEnd,
      periodLabel: `Pharmacy operations ${day}`,
      data: report,
      summary,
      calculationSource: 'pharmacy-ledgers',
      status: 'completed',
      generatedAt: now,
      errorMessage: null,
      version: { increment: 1 },
    },
  });
}

async function getLatestDailyPharmacySnapshot(companyIdValue, queryClient = dbClient()) {
  const snapshot = await queryClient.reportSnapshot.findFirst({
    where: { companyId: String(companyIdValue), reportType: REPORT_TYPE, periodType: 'daily', status: 'completed' },
    select: { periodStart: true, periodEnd: true, generatedAt: true, summary: true },
    orderBy: { periodStart: 'desc' },
  });
  return snapshot ? {
    periodStart: snapshot.periodStart.toISOString(),
    periodEnd: snapshot.periodEnd.toISOString(),
    generatedAt: snapshot.generatedAt.toISOString(),
    summary: snapshot.summary,
  } : null;
}

module.exports = {
  getPharmacyReport,
  getLatestDailyPharmacySnapshot,
  generateDailyPharmacySnapshot,
  normalizeReportRange,
  REPORT_TYPE,
};
