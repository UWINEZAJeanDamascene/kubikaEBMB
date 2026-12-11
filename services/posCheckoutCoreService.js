'use strict';

const { createHash } = require('crypto');
const MAX_POS_LINE_QUANTITY = 999_999_999_999_999.875;

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function resolveProductTaxRate(product) {
  const configuredRate = Number(product?.taxRate);
  if (Number.isFinite(configuredRate) && configuredRate > 0) return configuredRate;
  const taxCode = String(product?.taxCode || product?.ebm?.taxTyCd || product?.ebm?.taxTypeCode || '').trim().toUpperCase();
  return taxCode === 'B' ? 18 : 0;
}

function calculatePosLineAmounts({ quantity, unitPrice, discountPct, taxRate }) {
  const subtotal = roundMoney(quantity * unitPrice);
  const discountAmount = roundMoney(subtotal * (discountPct / 100));
  const netAmount = roundMoney(subtotal - discountAmount);
  const taxAmount = roundMoney(netAmount * (taxRate / 100));
  const lineTotal = roundMoney(netAmount + taxAmount);
  return { subtotal, discountAmount, netAmount, taxAmount, lineTotal };
}

function isValidPosQuantity(value) {
  const quantity = Number(value);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_POS_LINE_QUANTITY) return false;
  const match = String(value).trim().match(/^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
  if (!match) return false;
  const exponent = Number(match[3] || 0);
  if (!Number.isSafeInteger(exponent)) return false;
  const significantFraction = (match[2] || '').replace(/0+$/, '').length;
  return Math.max(0, significantFraction - exponent) <= 4;
}

function hashPosSalePayload(payload) {
  const canonical = { ...(payload || {}) };
  // Device claim is an authorization context, not part of the sale itself.
  // Excluding it keeps saved offline/idempotent checkout keys replayable.
  delete canonical.deviceId;
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function pendingCheckoutPayload(body) {
  const clientInfo = body.clientInfo && typeof body.clientInfo === 'object' && !Array.isArray(body.clientInfo)
    ? body.clientInfo
    : null;
  return {
    items: body.items.map((item) => ({
      productId: String(item.productId),
      quantity: item.quantity,
      ...(item.salesUnitCode != null ? { salesUnitCode: String(item.salesUnitCode).trim().toLowerCase() } : {}),
      ...(item.unitPrice != null ? { unitPrice: item.unitPrice } : {}),
      ...(item.catalogUnitPrice != null ? { catalogUnitPrice: item.catalogUnitPrice } : {}),
      ...(item.discountPct != null ? { discountPct: item.discountPct } : {}),
      ...(item.discountReason != null ? { discountReason: String(item.discountReason) } : {}),
      ...(item.taxRate != null ? { taxRate: item.taxRate } : {}),
      ...(item.taxCode != null ? { taxCode: String(item.taxCode) } : {}),
      ...(item.unit != null ? { unit: item.unit } : {}),
      ...(item.description != null ? { description: item.description } : {}),
      ...(Array.isArray(item.serialNumbers) ? { serialNumbers: item.serialNumbers } : {}),
      ...(Array.isArray(item.batchAllocations) ? {
        batchAllocations: item.batchAllocations.map((allocation) => ({
          batchId: String(allocation?.batchId || '').trim(),
          quantity: Number(allocation?.quantity),
        })),
      } : {}),
      ...(item.pharmacyPrescriptionId != null ? { pharmacyPrescriptionId: String(item.pharmacyPrescriptionId).slice(0, 24) } : {}),
      ...(item.pharmacyPrescriptionLineId != null ? { pharmacyPrescriptionLineId: String(item.pharmacyPrescriptionLineId).slice(0, 24) } : {}),
      ...(item.pharmacySubstitutionReason != null ? { pharmacySubstitutionReason: String(item.pharmacySubstitutionReason).slice(0, 300) } : {}),
    })),
    warehouseId: String(body.warehouseId),
    ...(body.displayTotal != null ? { displayTotal: Number(body.displayTotal) } : {}),
    ...(body.notes != null ? { notes: String(body.notes) } : {}),
    ...(body.purchaseOrderNumber != null ? { purchaseOrderNumber: String(body.purchaseOrderNumber).trim().slice(0, 80) } : {}),
    ...(body.buyerTin != null ? { buyerTin: String(body.buyerTin).trim().slice(0, 9) } : {}),
    ...(body.salespersonId != null ? { salespersonId: String(body.salespersonId).trim() } : {}),
    ...(body.salespersonName != null ? { salespersonName: String(body.salespersonName).trim().slice(0, 160) } : {}),
    ...(body.terms != null ? { terms: String(body.terms) } : {}),
    ...(body.dueDate != null ? { dueDate: body.dueDate } : {}),
    ...(clientInfo ? {
      clientInfo: {
        ...(clientInfo.name != null ? { name: String(clientInfo.name) } : {}),
        ...(clientInfo.contact && typeof clientInfo.contact === 'object' && !Array.isArray(clientInfo.contact)
          ? { contact: clientInfo.contact } : {}),
        ...(clientInfo.address && typeof clientInfo.address === 'object' && !Array.isArray(clientInfo.address)
          ? { address: clientInfo.address } : {}),
      },
    } : {}),
    ...(body.promotionId ? { promotionId: String(body.promotionId) } : {}),
    ...(body.clientId ? { clientId: String(body.clientId) } : {}),
    ...(body.pharmacyPatientId ? { pharmacyPatientId: String(body.pharmacyPatientId).slice(0, 24) } : {}),
    ...(body.pharmacyControlledReference ? { pharmacyControlledReference: String(body.pharmacyControlledReference).slice(0, 120) } : {}),
    ...(body.cartDiscountPct != null ? { cartDiscountPct: Number(body.cartDiscountPct) } : {}),
    ...(body.cartDiscountReason != null ? { cartDiscountReason: String(body.cartDiscountReason) } : {}),
    ...(body.proformaDocumentId ? { proformaDocumentId: String(body.proformaDocumentId) } : {}),
    ...(body.paymentMethod ? { paymentMethod: String(body.paymentMethod) } : {}),
    ...(body.offlineSnapshotCapability ? { offlineSnapshotCapability: String(body.offlineSnapshotCapability) } : {}),
    ...(body.offlineSaleId ? { offlineSaleId: String(body.offlineSaleId) } : {}),
    ...(body.offlineOperationId ? { offlineOperationId: String(body.offlineOperationId) } : {}),
    ...(body.offlineCreatedAt ? { offlineCreatedAt: String(body.offlineCreatedAt) } : {}),
    ...(body.offlinePaymentFlow ? { offlinePaymentFlow: String(body.offlinePaymentFlow) } : {}),
  };
}

function lineValuesMatch(saved, calculated) {
  const close = (left, right) => Math.abs(Number(left || 0) - Number(right || 0)) <= 0.005;
  const savedSnapshot = saved.pharmacySalesUnitSnapshot;
  const calculatedSnapshot = calculated.pharmacySalesUnitSnapshot;
  const canonicalSnapshot = (snapshot) => {
    if (snapshot == null) return null;
    if (typeof snapshot !== 'object' || Array.isArray(snapshot)) return undefined;
    return JSON.stringify(Object.entries(snapshot).sort(([left], [right]) => left.localeCompare(right)));
  };
  const savedCanonicalSnapshot = canonicalSnapshot(savedSnapshot);
  const calculatedCanonicalSnapshot = canonicalSnapshot(calculatedSnapshot);
  const snapshotsMatch = savedSnapshot == null || calculatedSnapshot == null
    ? savedSnapshot == null && calculatedSnapshot == null
    : savedCanonicalSnapshot !== undefined
      && savedCanonicalSnapshot === calculatedCanonicalSnapshot;
  const savedSerials = Array.isArray(saved.serialNumbers) ? saved.serialNumbers : [];
  const calculatedSerials = Array.isArray(calculated.serialNumbers) ? calculated.serialNumbers : [];
  return String(saved.productId) === String(calculated.product)
    && close(saved.qty, calculated.qty)
    && close(saved.unitPrice, calculated.unitPrice)
    && close(saved.discountPct, calculated.discountPct)
    && close(saved.taxRate, calculated.taxRate)
    && close(saved.lineSubtotal, calculated.lineSubtotal)
    && close(saved.lineTax, calculated.taxAmount)
    && close(saved.lineTotal, calculated.lineTotal)
    && String(saved.warehouseId || '') === String(calculated.warehouse || '')
    && JSON.stringify(savedSerials) === JSON.stringify(calculatedSerials)
    && snapshotsMatch;
}

module.exports = {
  calculatePosLineAmounts,
  hashPosSalePayload,
  isValidPosQuantity,
  lineValuesMatch,
  pendingCheckoutPayload,
  resolveProductTaxRate,
  roundMoney,
};
