'use strict';

const normalizeGroupTag = (value) => String(value || '').trim().toLowerCase().slice(0, 80);
const isEbmCompatiblePrice = (priceRwf, baseQuantity) => (
  Number.isSafeInteger(priceRwf)
  && Number.isInteger(baseQuantity)
  && baseQuantity > 0
  && ((priceRwf % baseQuantity) * 100) % baseQuantity === 0
);

function normalizePharmacySellingConfig(product, basePrice = product?.sellingPrice) {
  const pharmacy = product?.customFields?.pharmacy;
  const rawUnits = Array.isArray(pharmacy?.salesUnits)
    ? pharmacy.salesUnits
    : (Array.isArray(product?.customFields?.posWholesale?.saleUnits)
      ? product.customFields.posWholesale.saleUnits
      : []);
  const baseUnitPrice = Math.round(Number(basePrice) || 0);
  const units = [{
    code: 'base',
    label: String(product?.unit || 'unit'),
    baseQuantity: 1,
    priceRwf: baseUnitPrice,
    priceTiers: [],
    customerGroupPrices: [],
  }];
  const seenCodes = new Set(['base']);
  for (const raw of rawUnits) {
    const code = String(raw?.code || '').trim().toLowerCase();
    const baseQuantity = Number(raw?.baseQuantity);
    const priceRwf = raw?.priceRwf == null
      ? Math.round(baseUnitPrice * baseQuantity)
      : Number(raw.priceRwf);
    if (!/^[a-z0-9_-]{1,24}$/.test(code) || seenCodes.has(code)
      || code === 'base'
      || !String(raw?.label || '').trim()
      || String(raw.label).trim().length > 40
      || !Number.isInteger(baseQuantity) || baseQuantity <= 1 || baseQuantity > 100000
      || !Number.isSafeInteger(priceRwf) || priceRwf < 0) continue;
    seenCodes.add(code);
    units.push({
      code,
      label: String(raw.label).trim(),
      baseQuantity,
      priceRwf,
      priceTiers: [],
      customerGroupPrices: [],
    });
  }

  const tiers = (Array.isArray(pharmacy?.salesUnitTiers) ? pharmacy.salesUnitTiers : [])
    .map((tier) => ({
      salesUnitCode: String(tier?.salesUnitCode || '').trim().toLowerCase(),
      minQuantity: Number(tier?.minQuantity),
      priceRwf: Number(tier?.priceRwf),
      customerGroupTag: normalizeGroupTag(tier?.customerGroupTag),
    }))
    .filter((tier) => seenCodes.has(tier.salesUnitCode)
      && Number.isInteger(tier.minQuantity) && tier.minQuantity > 0
      && Number.isSafeInteger(tier.priceRwf) && tier.priceRwf >= 0)
    .sort((left, right) => left.minQuantity - right.minQuantity);
  const customerGroupPrices = (Array.isArray(pharmacy?.customerGroupPrices) ? pharmacy.customerGroupPrices : [])
    .map((entry) => ({
      salesUnitCode: String(entry?.salesUnitCode || '').trim().toLowerCase(),
      customerGroupTag: normalizeGroupTag(entry?.customerGroupTag),
      priceRwf: Number(entry?.priceRwf),
    }))
    .filter((entry) => seenCodes.has(entry.salesUnitCode)
      && entry.customerGroupTag.length > 0
      && Number.isSafeInteger(entry.priceRwf) && entry.priceRwf >= 0);

  for (const unit of units) {
    unit.priceTiers = tiers.filter((tier) => tier.salesUnitCode === unit.code);
    unit.customerGroupPrices = customerGroupPrices.filter((entry) => entry.salesUnitCode === unit.code);
  }
  return { units, tiers, customerGroupPrices };
}

function resolvePharmacySellingUnit({
  product,
  quantity,
  salesUnitCode,
  basePrice,
  customerGroupTag,
}) {
  const resolvedBasePrice = Number(basePrice);
  if (!Number.isSafeInteger(resolvedBasePrice) || resolvedBasePrice < 0) {
    return { error: 'Pharmacy base-unit prices must be whole RWF amounts.' };
  }
  const config = normalizePharmacySellingConfig(product, basePrice);
  const code = String(salesUnitCode || 'base').trim().toLowerCase();
  const unit = config.units.find((entry) => entry.code === code);
  if (!unit) return { error: 'This Pharmacy selling unit is no longer configured. Refresh the till and try again.' };
  const saleQuantity = Number(quantity);
  if (!Number.isFinite(saleQuantity) || saleQuantity <= 0
    || unit.code !== 'base' && !Number.isInteger(saleQuantity)) {
    return { error: `Enter a valid whole quantity for ${unit.label}.` };
  }
  if (product?.trackingType === 'serial' || product?.trackSerialNumbers === true) {
    return { error: 'Pack selling is unavailable for serialized products.' };
  }

  const groupTag = normalizeGroupTag(customerGroupTag);
  const matchingTiers = unit.priceTiers.filter((tier) => (
    !tier.customerGroupTag || tier.customerGroupTag === groupTag
  ));
  const groupTiers = matchingTiers.filter((tier) => tier.customerGroupTag === groupTag);
  const eligibleTiers = groupTiers.length ? groupTiers : matchingTiers.filter((tier) => !tier.customerGroupTag);
  const tier = [...eligibleTiers].reverse().find((entry) => saleQuantity >= entry.minQuantity) || null;
  const groupPrice = unit.customerGroupPrices.find((entry) => entry.customerGroupTag === groupTag);
  const salesUnitPrice = tier?.priceRwf
    ?? groupPrice?.priceRwf
    ?? (unit.code === 'base' ? resolvedBasePrice : unit.priceRwf);
  const multiplier = unit.baseQuantity;
  if (!isEbmCompatiblePrice(salesUnitPrice, multiplier)) {
    return {
      error: `The ${unit.label} price cannot be represented exactly as a base-unit EBM price. Choose a price compatible with ${multiplier} base units.`,
    };
  }
  return {
    salesUnitCode: unit.code,
    multiplier,
    baseQuantity: saleQuantity * multiplier,
    unitPrice: salesUnitPrice / multiplier,
    salesUnitPrice,
    unitLabel: unit.label,
    tier,
    customerGroupTag: groupTag || null,
    priceAboveSingles: unit.code !== 'base'
      && salesUnitPrice > resolvedBasePrice * multiplier,
  };
}

function buildPharmacyOfflineSellingUnits(product, basePrice = product?.sellingPrice) {
  const config = normalizePharmacySellingConfig(product, basePrice);
  return config.units.map((unit) => ({
    code: unit.code,
    label: unit.label,
    baseQuantity: unit.baseQuantity,
    priceRwf: unit.priceRwf,
    priceTiers: unit.priceTiers
      .filter((tier) => !tier.customerGroupTag)
      .map(({ minQuantity, priceRwf }) => ({ minQuantity, priceRwf })),
  }));
}

function resolvePharmacyOfflineSellingUnit({ snapshotProduct, quantity, salesUnitCode }) {
  const code = String(salesUnitCode || 'base').trim().toLowerCase();
  const unit = (Array.isArray(snapshotProduct?.pharmacySellingUnits)
    ? snapshotProduct.pharmacySellingUnits
    : []).find((entry) => String(entry.code || '').toLowerCase() === code);
  if (!unit) return { error: 'This Pharmacy selling unit is not in the signed offline catalog. Reconnect and refresh the till.' };
  const saleQuantity = Number(quantity);
  if (!Number.isFinite(saleQuantity) || saleQuantity <= 0 || saleQuantity > 1_000_000
    || (code !== 'base' && !Number.isSafeInteger(saleQuantity))
    || (code === 'base' && Math.abs(saleQuantity * 10000 - Math.round(saleQuantity * 10000)) > 0.000001)) {
    return { error: code === 'base'
      ? 'Enter a positive quantity with up to four decimal places.'
      : `Enter a positive whole quantity for ${unit.label}.` };
  }
  if (snapshotProduct?.trackingType === 'serial' || snapshotProduct?.trackSerialNumbers === true) {
    return { error: 'Pack selling is unavailable for serialized products.' };
  }
  const multiplier = Number(unit.baseQuantity);
  if (!Number.isInteger(multiplier) || multiplier < 1 || multiplier > 100000) {
    return { error: 'The Pharmacy selling-unit conversion in the signed catalog is invalid.' };
  }
  if (!Number.isFinite(saleQuantity * multiplier) || saleQuantity * multiplier > 1_000_000) {
    return { error: 'The Pharmacy base-unit quantity exceeds the supported limit.' };
  }
  const tiers = (Array.isArray(unit.priceTiers) ? unit.priceTiers : [])
    .filter((tier) => Number.isInteger(Number(tier.minQuantity))
      && Number(tier.minQuantity) > 0
      && Number.isSafeInteger(Number(tier.priceRwf))
      && Number(tier.priceRwf) >= 0)
    .sort((left, right) => Number(left.minQuantity) - Number(right.minQuantity));
  const tier = [...tiers].reverse().find((entry) => saleQuantity >= Number(entry.minQuantity)) || null;
  const salesUnitPrice = Number(tier?.priceRwf ?? unit.priceRwf);
  if (!Number.isSafeInteger(salesUnitPrice) || salesUnitPrice < 0) {
    return { error: 'The Pharmacy selling-unit price in the signed catalog is invalid.' };
  }
  if (!isEbmCompatiblePrice(salesUnitPrice, multiplier)) {
    return { error: `The ${unit.label} price cannot be represented exactly as a base-unit price.` };
  }
  return {
    salesUnitCode: code,
    multiplier,
    baseQuantity: saleQuantity * multiplier,
    unitPrice: salesUnitPrice / multiplier,
    salesUnitPrice,
    unitLabel: String(unit.label || 'unit'),
    tier,
    customerGroupTag: null,
    priceAboveSingles: code !== 'base'
      && salesUnitPrice > Number(snapshotProduct.price || 0) * multiplier,
  };
}

function buildPharmacyReorderWarnings(products) {
  return (Array.isArray(products) ? products : []).flatMap((product) => {
    const currentStock = Number(product.currentStock) || 0;
    const reorderPoint = Math.max(Number(product.reorderPoint) || 0, Number(product.lowStockThreshold) || 0);
    return currentStock <= reorderPoint
      ? [{
        productId: String(product._id || product.id || ''),
        productName: String(product.name || 'Medicine'),
        currentStock,
        reorderPoint,
        unit: String(product.unit || 'unit'),
      }]
      : [];
  });
}

module.exports = {
  buildPharmacyReorderWarnings,
  buildPharmacyOfflineSellingUnits,
  isEbmCompatiblePrice,
  normalizePharmacySellingConfig,
  resolvePharmacyOfflineSellingUnit,
  resolvePharmacySellingUnit,
};
