'use strict';

const { activePromotion } = require('./posRestaurantPromotionRules');

function resolveRestaurantMenuPrice({ menuItem, product, promotions, now, timeZone }) {
  const priceSource = menuItem?.restaurantPrice == null ? 'product' : 'restaurant';
  const baseUnitPrice = Number(
    priceSource === 'restaurant' ? menuItem.restaurantPrice : product?.sellingPrice,
  );
  const promotion = activePromotion(promotions, baseUnitPrice, now, timeZone);

  return {
    unitPrice: baseUnitPrice,
    currentPrice: promotion.unitPrice,
    priceSource,
    promotionSnapshot: promotion.promotion,
  };
}

function taxMatchesProduct(taxClass, product) {
  return String(taxClass?.code || '').trim().toUpperCase()
      === String(product?.taxCode || '').trim().toUpperCase()
    && Number(taxClass?.ratePct) === Number(product?.taxRate);
}

function resolveRestaurantMenuTax({ menuItem, product, taxClass, ebmEnabled }) {
  const productTax = {
    taxCode: product?.taxCode ?? null,
    taxRate: product?.taxRate ?? null,
    taxRateId: null,
    taxSource: 'product',
    taxOverrideStatus: menuItem?.restaurantTaxRateId ? 'unavailable' : 'none',
  };

  if (!menuItem?.restaurantTaxRateId) return productTax;
  if (!taxClass) return productTax;
  if (ebmEnabled && !taxMatchesProduct(taxClass, product)) {
    return { ...productTax, taxOverrideStatus: 'mismatch' };
  }

  return {
    taxCode: taxClass.code,
    taxRate: taxClass.ratePct,
    taxRateId: taxClass.id,
    taxSource: 'restaurant',
    taxOverrideStatus: 'valid',
  };
}

module.exports = {
  resolveRestaurantMenuPrice,
  resolveRestaurantMenuTax,
  taxMatchesProduct,
};
