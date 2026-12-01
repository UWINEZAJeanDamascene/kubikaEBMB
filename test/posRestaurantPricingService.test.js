'use strict';

const {
  resolveRestaurantMenuPrice,
  resolveRestaurantMenuTax,
} = require('../services/posRestaurantPricingService');

const product = { sellingPrice: 100, taxCode: 'A', taxRate: 18 };

describe('Restaurant menu price and tax resolution', () => {
  test('uses the Restaurant price as the promotion base and product price when no override exists', () => {
    const promotion = {
      id: 'promo-1',
      name: 'Dinner special',
      kind: 'fixed_price',
      value: 150,
      weekdays: [3],
      startMinute: 1080,
      endMinute: 1200,
      isEnabled: true,
    };
    const now = new Date('2026-04-15T16:30:00.000Z');

    expect(resolveRestaurantMenuPrice({
      menuItem: { restaurantPrice: '200' },
      product,
      promotions: [promotion],
      now,
      timeZone: 'Africa/Kigali',
    })).toMatchObject({
      unitPrice: 200,
      currentPrice: 150,
      priceSource: 'restaurant',
      promotionSnapshot: { baseUnitPrice: 200, unitPrice: 150 },
    });

    expect(resolveRestaurantMenuPrice({
      menuItem: { restaurantPrice: null },
      product,
      promotions: [],
      now,
      timeZone: 'Africa/Kigali',
    })).toMatchObject({
      unitPrice: 100,
      currentPrice: 100,
      priceSource: 'product',
      promotionSnapshot: null,
    });
  });

  test('keeps scheduled promotion start inclusive and end exclusive', () => {
    const promotion = {
      name: 'Dinner special',
      kind: 'percent',
      value: 10,
      weekdays: [3],
      startMinute: 1080,
      endMinute: 1200,
      isEnabled: true,
    };
    const priceAt = (now) => resolveRestaurantMenuPrice({
      menuItem: { restaurantPrice: '200' },
      product,
      promotions: [promotion],
      now,
      timeZone: 'Africa/Kigali',
    }).currentPrice;

    expect(priceAt(new Date('2026-04-15T16:00:00.000Z'))).toBe(180);
    expect(priceAt(new Date('2026-04-15T18:00:00.000Z'))).toBe(200);
  });

  test('uses an exact Restaurant tax match with EBM and falls back on a mismatch', () => {
    const matchingClass = { id: 'tax-1', code: 'A', ratePct: 18 };
    const mismatchingClass = { id: 'tax-2', code: 'B', ratePct: 0 };

    expect(resolveRestaurantMenuTax({
      menuItem: { restaurantTaxRateId: matchingClass.id },
      product,
      taxClass: matchingClass,
      ebmEnabled: true,
    })).toMatchObject({
      taxCode: 'A',
      taxRate: 18,
      taxRateId: 'tax-1',
      taxSource: 'restaurant',
      taxOverrideStatus: 'valid',
    });

    expect(resolveRestaurantMenuTax({
      menuItem: { restaurantTaxRateId: mismatchingClass.id },
      product,
      taxClass: mismatchingClass,
      ebmEnabled: true,
    })).toMatchObject({
      taxCode: 'A',
      taxRate: 18,
      taxRateId: null,
      taxSource: 'product',
      taxOverrideStatus: 'mismatch',
    });
  });

  test('applies a mismatching Restaurant tax override when EBM is off', () => {
    expect(resolveRestaurantMenuTax({
      menuItem: { restaurantTaxRateId: 'tax-2' },
      product,
      taxClass: { id: 'tax-2', code: 'B', ratePct: 0 },
      ebmEnabled: false,
    })).toMatchObject({
      taxCode: 'B',
      taxRate: 0,
      taxRateId: 'tax-2',
      taxSource: 'restaurant',
      taxOverrideStatus: 'valid',
    });
  });

  test('uses product tax and flags a missing or expired Restaurant tax class', () => {
    expect(resolveRestaurantMenuTax({
      menuItem: { restaurantTaxRateId: 'expired-tax' },
      product,
      taxClass: null,
      ebmEnabled: false,
    })).toMatchObject({
      taxCode: 'A',
      taxRate: 18,
      taxSource: 'product',
      taxOverrideStatus: 'unavailable',
    });
  });
});
