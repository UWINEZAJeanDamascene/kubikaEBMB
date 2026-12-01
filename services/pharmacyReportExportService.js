'use strict';

const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');

function safeFilePart(value) {
  return String(value || '').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'report';
}

function sheetRows(report) {
  const money = (value) => Number(value || 0);
  return [
    { name: 'Summary', rows: [
      { metric: 'Period from', value: report.period.from },
      { metric: 'Period to', value: report.period.to },
      { metric: 'Sales incl. tax', value: money(report.summary.sales) },
      { metric: 'Invoice count', value: report.summary.invoices },
      { metric: 'Gross margin', value: money(report.summary.grossMargin) },
      { metric: 'Prescription fills', value: report.summary.prescriptionFills },
      { metric: 'Expiring batches (90 days)', value: report.summary.expiringBatches },
      { metric: 'Reorder items', value: report.summary.reorderItems },
      { metric: 'Tax collected', value: money(report.salesAndMargin.tax) },
      { metric: 'Cost of goods', value: money(report.salesAndMargin.costOfGoods) },
    ] },
    { name: 'Products', rows: report.salesBreakdown?.products || [] },
    { name: 'Categories', rows: report.salesBreakdown?.categories || [] },
    { name: 'Cashiers', rows: report.salesBreakdown?.users || [] },
    { name: 'Payment methods', rows: report.salesBreakdown?.paymentMethods || [] },
    { name: 'Shift reconciliation', rows: (report.shiftReconciliation?.shifts || []).map((shift) => ({
      shiftNumber: shift.shiftNumber,
      status: shift.status,
      register: shift.registerName,
      cashier: shift.cashierName,
      openedAt: shift.openedAt,
      closedAt: shift.closedAt,
      openingFloat: shift.openingFloat,
      expectedCash: shift.expectedCash,
      countedCash: shift.countedCash,
      variance: shift.variance,
      paymentBreakdown: JSON.stringify(shift.paymentBreakdown || {}),
    })) },
    { name: 'Expiry forecast', rows: report.expiryForecast?.batches || [] },
    { name: 'Reorder', rows: report.reorder?.items || [] },
    { name: 'Insurance ageing', rows: report.insuranceAgeing?.buckets || [] },
    { name: 'Controlled medicines', rows: report.controlledMedicines || [] },
    { name: 'Prescription status', rows: report.prescriptionPerformance?.statuses || [] },
    { name: 'Fill status', rows: report.prescriptionPerformance?.fillsByStatus || [] },
    { name: 'Stock and batches', rows: [
      { item: 'Current inventory value', value: report.stockTurn?.currentInventoryValue || 0 },
      { item: 'Stock turn proxy', value: report.stockTurn?.ratio ?? 'not available' },
      { item: 'On-hand batches', value: report.batchReport?.onHandBatchCount || 0 },
      { item: 'On-hand batch quantity', value: report.batchReport?.onHandQuantity || 0 },
      { item: 'Stock reconciliation difference', value: report.stockLedgerReconciliation?.difference || 0 },
    ] },
    { name: 'Fiscal reconciliation', rows: report.fiscalReconciliation?.invoices || [] },
    { name: 'Fiscal submissions', rows: report.fiscalReconciliation?.ebmSubmissions || [] },
    { name: 'Z reports', rows: report.zReports?.recent || [] },
    { name: 'Shrinkage and loss', rows: report.shrinkageAndLoss || [] },
    { name: 'Pharmacist workload', rows: report.pharmacistWorkload || [] },
    { name: 'Branches', rows: report.branchComparison || [] },
    { name: 'Registers', rows: report.registerComparison || [] },
  ];
}

async function exportXlsx(report) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Pharmacy operations reports';
  workbook.created = new Date();
  workbook.subject = `Pharmacy reports ${report.period.from} to ${report.period.to}`;
  for (const section of sheetRows(report)) {
    const worksheet = workbook.addWorksheet(section.name.slice(0, 31));
    const rows = section.rows;
    const columns = rows.length
      ? [...new Set(rows.flatMap((row) => Object.keys(row)))].map((key) => ({ header: key, key, width: Math.min(42, Math.max(14, key.length + 3)) }))
      : [{ header: 'No data', key: 'empty', width: 24 }];
    worksheet.columns = columns;
    if (rows.length) {
      for (const row of rows) worksheet.addRow(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value && typeof value === 'object' ? JSON.stringify(value) : value])));
    }
    worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    worksheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0E7490' } };
    worksheet.views = [{ state: 'frozen', ySplit: 1 }];
    worksheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  }
  return workbook.xlsx.writeBuffer();
}

async function exportPdf(report) {
  const document = new PDFDocument({ size: 'A4', margin: 38, bufferPages: true });
  const chunks = [];
  const completed = new Promise((resolve, reject) => {
    document.on('data', (chunk) => chunks.push(chunk));
    document.on('end', resolve);
    document.on('error', reject);
  });
  document.font('Helvetica-Bold').fontSize(18).fillColor('#0f172a').text('Pharmacy operations report');
  document.moveDown(0.3).font('Helvetica').fontSize(9).fillColor('#475569').text(`Period: ${report.period.from} to ${report.period.to}`);
  document.moveDown().font('Helvetica-Bold').fontSize(12).fillColor('#0f172a').text('Summary');
  const summary = [
    `Sales: ${Number(report.summary.sales || 0).toLocaleString()} RWF across ${report.summary.invoices} invoices`,
    `Net sales: ${Number(report.salesAndMargin.netSales || 0).toLocaleString()} RWF · tax: ${Number(report.salesAndMargin.tax || 0).toLocaleString()} RWF`,
    `Cost of goods: ${Number(report.salesAndMargin.costOfGoods || 0).toLocaleString()} RWF · gross margin: ${Number(report.salesAndMargin.grossMargin || 0).toLocaleString()} RWF`,
    `Prescription fills: ${report.summary.prescriptionFills} · expiring batches: ${report.summary.expiringBatches} · reorder items: ${report.summary.reorderItems}`,
  ];
  document.moveDown(0.3).font('Helvetica').fontSize(9).fillColor('#1e293b');
  for (const line of summary) document.text(line, { paragraphGap: 3 });

  const section = (title, rows, render) => {
    document.moveDown(0.7);
    if (document.y > 730) document.addPage();
    document.font('Helvetica-Bold').fontSize(12).fillColor('#0f172a').text(title);
    document.moveDown(0.2).font('Helvetica').fontSize(8).fillColor('#334155');
    if (!rows.length) {
      document.text('No data for this period.');
      return;
    }
    for (const row of rows) {
      const text = render(row);
      const height = document.heightOfString(text, { width: 520 });
      if (document.y + height + 4 > 790) document.addPage();
      document.text(text, { width: 520, paragraphGap: 3 });
    }
  };
  const list = (rows, formatter) => rows.map(formatter);
  section('Product sales and margin', list(report.salesBreakdown?.products || [], (row) => `${row.name}: ${row.quantity} sold · sales ${row.sales} · tax ${row.tax} · cost ${row.costOfGoods} · margin ${row.grossMargin} RWF`), (value) => value);
  section('Category sales', list(report.salesBreakdown?.categories || [], (row) => `${row.name}: ${row.quantity} sold · sales ${row.sales} · margin ${row.grossMargin} RWF`), (value) => value);
  section('Cashier sales', list(report.salesBreakdown?.users || [], (row) => `${row.name}: ${row.invoices} invoices · sales ${row.sales} · tax ${row.tax} RWF`), (value) => value);
  section('Payment methods', list(report.salesBreakdown?.paymentMethods || [], (row) => `${row.method}: ${row.transactions} transactions · ${row.amount} RWF`), (value) => value);
  section('Shift reconciliation', list(report.shiftReconciliation?.shifts || [], (row) => `Shift ${row.shiftNumber} (${row.status}) · ${row.registerName} · ${row.cashierName} · expected cash ${row.expectedCash ?? 'open'} · counted ${row.countedCash ?? 'open'} · variance ${row.variance ?? 'open'} · tenders ${JSON.stringify(row.paymentBreakdown || {})}`), (value) => value);
  section('Expiry forecast', list(report.expiryForecast?.batches || [], (row) => `${row.productName} · lot ${row.batchNo} · expiry ${row.expiryDate || 'unknown'} · quantity ${row.quantity}`), (value) => value);
  section('Insurance ageing', list(report.insuranceAgeing?.buckets || [], (row) => `${row.bucket}: ${row.claimCount} claims · outstanding ${row.outstandingAmount} RWF`), (value) => value);
  section('Controlled medicine aggregates', list(report.controlledMedicines || [], (row) => `${row.medicine}: ${row.dispensedQuantity} units dispensed across ${row.lineCount} lines`), (value) => value);
  section('Reorder suggestions', list(report.reorder?.items || [], (row) => `${row.name}: on hand ${row.currentStock} · reorder point ${row.reorderPoint} · suggested ${row.suggestedQuantity}`), (value) => value);
  section('Stock and batch status', [
    `Current inventory value: ${report.stockTurn?.currentInventoryValue || 0} RWF · stock turn proxy: ${report.stockTurn?.ratio ?? 'not available'}`,
    `On-hand batches: ${report.batchReport?.onHandBatchCount || 0} · quantity ${report.batchReport?.onHandQuantity || 0}`,
  ], (value) => value);
  section('Prescription workflow status', [
    ...(report.prescriptionPerformance?.statuses || []).map((row) => `Prescription ${row.status}: ${row.count}`),
    ...(report.prescriptionPerformance?.fillsByStatus || []).map((row) => `Fill ${row.status}: ${row.count}`),
    `Reviewed fills: ${report.prescriptionPerformance?.reviewedFills || 0} · dispenses: ${report.prescriptionPerformance?.dispenses || 0}`,
  ], (value) => value);
  section('Shrinkage and loss', list(report.shrinkageAndLoss || [], (row) => `${row.reason}: ${row.count} movements · ${row.quantity} units · ${row.value} RWF`), (value) => value);
  section('Pharmacist workload', list(report.pharmacistWorkload || [], (row) => `${row.name}: ${row.reviewedFills} reviewed fills · ${JSON.stringify(row.statuses || {})}`), (value) => value);
  section('Z reports', list(report.zReports?.recent || [], (row) => `${row.registerName} · Z${row.zNumber} · sales ${row.salesTotal} · generated ${row.generatedAt}`), (value) => value);
  section('Reconciliation', [
    `Fiscal journal matched: ${report.fiscalReconciliation?.matched ? 'yes' : 'no'} · debit difference ${report.fiscalReconciliation?.debitDifference} · credit difference ${report.fiscalReconciliation?.creditDifference}`,
    `Stock ledger matched: ${report.stockLedgerReconciliation?.matched ? 'yes' : 'no'} · quantity difference ${report.stockLedgerReconciliation?.difference}`,
  ], (value) => value);
  document.end();
  await completed;
  return Buffer.concat(chunks);
}

async function exportPharmacyReport(report, format) {
  const normalized = String(format || '').toLowerCase();
  if (normalized === 'xlsx') return { buffer: await exportXlsx(report), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', extension: 'xlsx' };
  if (normalized === 'pdf') return { buffer: await exportPdf(report), contentType: 'application/pdf', extension: 'pdf' };
  throw Object.assign(new Error('format must be xlsx or pdf.'), { status: 400, code: 'PHARMACY_REPORT_FORMAT_INVALID' });
}

module.exports = { exportPharmacyReport, safeFilePart };
