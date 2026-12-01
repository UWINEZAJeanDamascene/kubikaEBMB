'use strict';

const { centsToAmount, moneyCents } = require('./posPharmacyInsuranceService');

function dateOnly(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function buildFormularySnapshot(invoiceLines, formularyItems, { today = new Date(), providerId } = {}) {
  const lineList = Array.isArray(invoiceLines) ? invoiceLines : [];
  const itemList = Array.isArray(formularyItems) ? formularyItems : [];
  const currentDate = dateOnly(today);
  const byProduct = new Map(itemList.map((item) => [String(item.productId), item]));
  const quantityByProduct = new Map();
  for (const line of lineList) {
    const productId = String(line.productId || '');
    const quantity = Number(line.qty);
    if (!productId || !Number.isFinite(quantity) || quantity <= 0) {
      return { ok: false, code: 'PHARMACY_INSURANCE_INVOICE_LINES_INVALID', message: 'A Pharmacy invoice line has invalid medicine or quantity data.' };
    }
    quantityByProduct.set(productId, (quantityByProduct.get(productId) || 0) + quantity);
  }

  const caps = [];
  for (const line of lineList) {
    const productId = String(line.productId);
    const item = byProduct.get(productId);
    const from = dateOnly(item?.effectiveFrom);
    const to = dateOnly(item?.effectiveTo);
    if (!item || !item.isActive || !item.isCovered
      || from && currentDate < from
      || to && currentDate > to) {
      return {
        ok: false,
        code: 'PHARMACY_INSURANCE_MEDICINE_NOT_COVERED',
        message: `${line.productName || 'A medicine on this sale'} is not covered by the insurer's active formulary.`,
      };
    }
    if (item.maxQuantityPerClaim != null
      && quantityByProduct.get(productId) > Number(item.maxQuantityPerClaim) + 0.0000001) {
      return {
        ok: false,
        code: 'PHARMACY_INSURANCE_QUANTITY_LIMIT',
        message: `${line.productName || 'A medicine on this sale'} exceeds the insurer's quantity limit.`,
      };
    }
    const unitPrice = Number(item.reimbursableUnitPrice);
    const quantity = Number(line.qty);
    const taxRate = Number(line.taxRate) || 0;
    if (!Number.isFinite(unitPrice) || unitPrice <= 0 || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) {
      return {
        ok: false,
        code: 'PHARMACY_INSURANCE_FORMULARY_PRICE_INVALID',
        message: `${line.productName || 'A medicine on this sale'} has invalid insurer price or tax data. Correct the formulary before continuing.`,
      };
    }
    const grossLineCents = moneyCents(line.lineTotal, 'Invoice line total');
    const allowedWithTax = unitPrice * quantity * (1 + taxRate / 100);
    const maxCoveredCents = Math.min(grossLineCents, Math.round(allowedWithTax * 100));
    caps.push({
      productId,
      invoiceLineId: String(line.id),
      maxCoveredAmount: centsToAmount(maxCoveredCents),
      requiresAuthorization: Boolean(item.requiresAuthorization),
    });
  }

  return {
    ok: true,
    totalAllowedCents: caps.reduce((sum, cap) => sum + moneyCents(cap.maxCoveredAmount, 'Formulary limit'), 0),
    requiresAuthorization: caps.some((cap) => cap.requiresAuthorization),
    snapshot: {
      version: 1,
      providerId: providerId == null ? null : String(providerId),
      capturedAt: new Date().toISOString(),
      items: caps,
    },
  };
}

module.exports = { buildFormularySnapshot };
