'use strict';

const {
  buildPharmacyOfflineSellingUnits,
  buildPharmacyReorderWarnings,
  normalizePharmacySellingConfig,
  resolvePharmacyOfflineSellingUnit,
  resolvePharmacySellingUnit,
} = require('../utils/pharmacySellingUnitPricing');

describe('Pharmacy selling-unit pricing', () => {
  const product = {
    unit: 'tablet',
    trackingType: 'none',
    sellingPrice: 100,
    customFields: {
      pharmacy: {
        salesUnits: [{ code: 'box', label: 'Box', baseQuantity: 24, priceRwf: 2208 }],
        salesUnitTiers: [
          { salesUnitCode: 'box', minQuantity: 3, priceRwf: 2100 },
          { salesUnitCode: 'box', minQuantity: 2, priceRwf: 2052, customerGroupTag: 'clinic' },
        ],
        customerGroupPrices: [
          { salesUnitCode: 'box', customerGroupTag: 'clinic', priceRwf: 2154 },
        ],
      },
    },
  };

  test('uses the configured box price and reports when it exceeds the equivalent single-unit price', () => {
    expect(resolvePharmacySellingUnit({
      product,
      quantity: 1,
      salesUnitCode: 'box',
      basePrice: 100,
    })).toMatchObject({
      multiplier: 24,
      baseQuantity: 24,
      salesUnitPrice: 2208,
      unitPrice: 92,
      priceAboveSingles: false,
    });
  });

  test('warns without blocking when a box is priced above the equivalent singles', () => {
    const expensiveBox = {
      ...product,
      customFields: {
        pharmacy: {
          salesUnits: [{ code: 'box', label: 'Box', baseQuantity: 24, priceRwf: 2502 }],
        },
      },
    };
    expect(resolvePharmacySellingUnit({
      product: expensiveBox,
      quantity: 1,
      salesUnitCode: 'box',
      basePrice: 100,
    })).toMatchObject({ salesUnitPrice: 2502, priceAboveSingles: true });
  });

  test('supports base-unit partial-pack sales and converts box quantities independently of price', () => {
    expect(resolvePharmacySellingUnit({
      product,
      quantity: 7,
      salesUnitCode: 'base',
      basePrice: 100,
    })).toMatchObject({ baseQuantity: 7, salesUnitPrice: 100, multiplier: 1 });
    expect(resolvePharmacySellingUnit({
      product,
      quantity: 2,
      salesUnitCode: 'box',
      basePrice: 100,
    })).toMatchObject({ baseQuantity: 48, salesUnitPrice: 2208 });
  });

  test('applies quantity tiers in the selected sales unit and group-specific tiers before group base prices', () => {
    expect(resolvePharmacySellingUnit({
      product,
      quantity: 3,
      salesUnitCode: 'box',
      basePrice: 100,
    })).toMatchObject({ salesUnitPrice: 2100, baseQuantity: 72 });
    expect(resolvePharmacySellingUnit({
      product,
      quantity: 2,
      salesUnitCode: 'box',
      basePrice: 100,
      customerGroupTag: 'Clinic',
    })).toMatchObject({ salesUnitPrice: 2052, baseQuantity: 48, customerGroupTag: 'clinic' });
  });

  test('uses customer-group prices when no matching quantity tier applies', () => {
    expect(resolvePharmacySellingUnit({
      product,
      quantity: 1,
      salesUnitCode: 'box',
      basePrice: 100,
      customerGroupTag: 'clinic',
    })).toMatchObject({ salesUnitPrice: 2154, priceAboveSingles: false });
  });

  test('rejects package prices that cannot be represented exactly in base-unit EBM lines', () => {
    const incompatiblePackPrice = {
      ...product,
      customFields: {
        pharmacy: {
          salesUnits: [{ code: 'box', label: 'Box', baseQuantity: 24, priceRwf: 2200 }],
        },
      },
    };
    expect(resolvePharmacySellingUnit({
      product: incompatiblePackPrice,
      quantity: 1,
      salesUnitCode: 'box',
      basePrice: 100,
    }).error).toMatch(/represented exactly as a base-unit EBM price/);
    expect(resolvePharmacySellingUnit({
      product: {
        ...incompatiblePackPrice,
        customFields: {
          pharmacy: {
            salesUnits: [{ code: 'box', label: 'Box', baseQuantity: 24, priceRwf: 2202 }],
          },
        },
      },
      quantity: 1,
      salesUnitCode: 'box',
      basePrice: 100,
    })).toMatchObject({ unitPrice: 91.75, salesUnitPrice: 2202 });
  });

  test('defaults existing products to base-unit sales and derives legacy pack prices', () => {
    const legacyProduct = {
      unit: 'tablet',
      sellingPrice: 125,
      customFields: { posWholesale: { saleUnits: [{ code: 'case', label: 'Case', baseQuantity: 10 }] } },
    };
    expect(normalizePharmacySellingConfig(legacyProduct).units).toEqual([
      expect.objectContaining({ code: 'base', baseQuantity: 1, priceRwf: 125 }),
      expect.objectContaining({ code: 'case', baseQuantity: 10, priceRwf: 1250 }),
    ]);
  });

  test('rejects fractional pack quantities and stale unit codes', () => {
    expect(resolvePharmacySellingUnit({
      product,
      quantity: 1.5,
      salesUnitCode: 'box',
      basePrice: 100,
    }).error).toMatch(/whole quantity/);
    expect(resolvePharmacySellingUnit({
      product,
      quantity: 1,
      salesUnitCode: 'carton',
      basePrice: 100,
    }).error).toMatch(/no longer configured/);
  });

  test('builds a signed offline unit catalog without customer-specific pricing', () => {
    const signedUnits = buildPharmacyOfflineSellingUnits(product, 100);
    expect(signedUnits).toEqual([
      { code: 'base', label: 'tablet', baseQuantity: 1, priceRwf: 100, priceTiers: [] },
      { code: 'box', label: 'Box', baseQuantity: 24, priceRwf: 2208, priceTiers: [{ minQuantity: 3, priceRwf: 2100 }] },
    ]);
    expect(resolvePharmacyOfflineSellingUnit({
      snapshotProduct: { price: 100, pharmacySellingUnits: signedUnits },
      quantity: 3,
      salesUnitCode: 'box',
    })).toMatchObject({ baseQuantity: 72, salesUnitPrice: 2100, multiplier: 24, customerGroupTag: null });
  });

  test('rejects offline units missing from the signature and incompatible pack prices', () => {
    expect(resolvePharmacyOfflineSellingUnit({
      snapshotProduct: { price: 100, pharmacySellingUnits: [] },
      quantity: 1,
      salesUnitCode: 'box',
    }).error).toMatch(/signed offline catalog/i);
    expect(resolvePharmacyOfflineSellingUnit({
      snapshotProduct: {
        price: 100,
        pharmacySellingUnits: [{ code: 'pack', label: 'Pack', baseQuantity: 3, priceRwf: 100 }],
      },
      quantity: 1,
      salesUnitCode: 'pack',
    }).error).toMatch(/represented exactly/i);
  });

  test('warns immediately at the greater of the configured reorder and low-stock points', () => {
    expect(buildPharmacyReorderWarnings([
      { id: 'one', name: 'Medicine A', currentStock: 4, reorderPoint: 5, lowStockThreshold: 2, unit: 'tablet' },
      { id: 'two', name: 'Medicine B', currentStock: 6, reorderPoint: 5, lowStockThreshold: 6, unit: 'box' },
      { id: 'three', name: 'Medicine C', currentStock: 9, reorderPoint: 5, lowStockThreshold: 6, unit: 'tablet' },
    ])).toEqual([
      { productId: 'one', productName: 'Medicine A', currentStock: 4, reorderPoint: 5, unit: 'tablet' },
      { productId: 'two', productName: 'Medicine B', currentStock: 6, reorderPoint: 6, unit: 'box' },
    ]);
  });
});
