'use strict';

function priceControlError(code, message) {
  return Object.assign(new Error(message), { statusCode: 409, code });
}

function regulatedProductCeiling(product) {
  const value = product?.customFields?.pharmacy?.regulatedPriceCeilingRwf;
  if (value == null || value === '') return null;
  const ceiling = Number(value);
  if (!Number.isFinite(ceiling) || ceiling <= 0) {
    throw priceControlError('PHARMACY_PRICE_CEILING_CONFIGURATION_INVALID', `${product?.name || 'This medicine'} has an invalid regulated price ceiling. Correct its Pharmacy product setup before sale.`);
  }
  return ceiling;
}

function assertProductPriceWithinCeiling(product, unitPrice) {
  const ceiling = regulatedProductCeiling(product);
  if (ceiling != null && Number(unitPrice) > ceiling + 0.000001) {
    throw priceControlError('PHARMACY_REGULATED_PRICE_EXCEEDED', `${product?.name || 'This medicine'} cannot be sold above its configured ceiling of ${ceiling} RWF per base unit.`);
  }
}

async function assertBatchPricesWithinCeiling(client, {
  companyId,
  productId,
  warehouseId,
  allocations,
  unitPrice,
  productName,
}) {
  const ids = [...new Set((allocations || []).map((allocation) => String(allocation?.batchId || allocation?.id || '')).filter(Boolean))];
  if (!ids.length) return;
  const rows = await client.stockBatch.findMany({
    where: { companyId: String(companyId), productId: String(productId), warehouseId: String(warehouseId), id: { in: ids } },
    select: { id: true, batchNo: true, pharmacyPriceCeiling: true },
  });
  if (rows.length !== ids.length) {
    throw priceControlError('PHARMACY_BATCH_PRICE_CHECK_FAILED', `The price ceiling for ${productName || 'this medicine'} could not be verified against every selected batch.`);
  }
  for (const batch of rows) {
    if (batch.pharmacyPriceCeiling != null && Number(unitPrice) > Number(batch.pharmacyPriceCeiling) + 0.000001) {
      throw priceControlError('PHARMACY_BATCH_PRICE_CEILING_EXCEEDED', `${productName || 'This medicine'} batch ${batch.batchNo} cannot be sold above its configured ceiling of ${Number(batch.pharmacyPriceCeiling)} RWF per base unit.`);
    }
  }
}

module.exports = {
  assertBatchPricesWithinCeiling,
  assertProductPriceWithinCeiling,
  regulatedProductCeiling,
};
