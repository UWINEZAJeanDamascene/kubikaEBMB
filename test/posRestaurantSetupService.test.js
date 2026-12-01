'use strict';

jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../services/posAuditService', () => ({
  requestIp: jest.fn(() => '127.0.0.1'),
  writePosAuditLog: jest.fn(),
}));
jest.mock('../services/moduleEntitlementService', () => ({
  hasModule: jest.fn().mockResolvedValue(false),
}));

const { prisma } = require('../lib/prisma');
const { writePosAuditLog } = require('../services/posAuditService');
const moduleEntitlementService = require('../services/moduleEntitlementService');
const setupService = require('../services/posRestaurantSetupService');

const COMPANY_ID = 'a'.repeat(24);
const PRODUCT_ID = 'b'.repeat(24);
const CATEGORY_ID = 'c'.repeat(24);
const MENU_CATEGORY_ID = '9'.repeat(24);
const GROUP_ID = 'd'.repeat(24);
const MENU_ITEM_ID = 'e'.repeat(24);
const AREA_ID = 'f'.repeat(24);
const TABLE_ID = '1'.repeat(24);

function createTransactionClient() {
  return {
    category: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    product: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    restaurantMenuCategory: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    restaurantMenuItem: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    restaurantRegisterFavorite: {
      createMany: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    posRegister: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    restaurantMenuItemModifierGroup: {
      count: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
    },
    restaurantMenuVariant: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    restaurantMenuVariantRecipeIngredient: {
      create: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    restaurantMenuComboGroup: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    restaurantMenuComboOption: {
      create: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    restaurantCourse: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
    },
    restaurantRecipeIngredient: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn(),
    },
    restaurantHappyHourPromotion: {
      create: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn(),
    },
    restaurantInventorySettings: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn(),
    },
    taxRate: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    restaurantTaxOverrideIssue: { findMany: jest.fn().mockResolvedValue([]) },
    company: { findUnique: jest.fn().mockResolvedValue({ timezone: 'Africa/Kigali' }) },
    warehouse: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    restaurantModifierGroup: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    restaurantModifierOption: {
      create: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    restaurantModifierStockEffect: {
      create: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn(),
    },
    restaurantFloorArea: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    restaurantTable: {
      count: jest.fn(),
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
  };
}

describe('Restaurant setup service', () => {
  let tx;

  beforeEach(() => {
    jest.clearAllMocks();
    moduleEntitlementService.hasModule.mockResolvedValue(false);
    tx = createTransactionClient();
    prisma.restaurantTaxOverrideIssue = { create: jest.fn().mockResolvedValue({}) };
    prisma.$transaction = jest.fn((callback) => callback(tx));
  });

  test('rejects invalid company scope before querying setup data', async () => {
    await expect(setupService.getSetup('not-a-company')).rejects.toMatchObject({
      code: 'RESTAURANT_COMPANY_REQUIRED',
      statusCode: 400,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('requires recipe ingredients when a menu item is configured for recipe stock', async () => {
    await expect(setupService.createMenuItem(COMPANY_ID, {
      productId: PRODUCT_ID,
      menuCategoryId: MENU_CATEGORY_ID,
      stationId: 'kitchen',
      stockMode: 'recipe',
      modifierGroups: [],
    }, { userId: '9'.repeat(24) })).rejects.toMatchObject({
      code: 'RESTAURANT_RECIPE_CONFIGURATION_REQUIRED',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('loads setup from the existing Restaurant tables without seeding station rows', async () => {
    tx.product.findMany.mockResolvedValue([]);
    tx.category.findMany.mockResolvedValue([]);
    tx.restaurantMenuCategory.findMany.mockResolvedValue([]);
    tx.restaurantMenuItem.findMany.mockResolvedValue([]);
    tx.restaurantModifierGroup.findMany.mockResolvedValue([]);
    tx.restaurantModifierOption.findMany.mockResolvedValue([]);
    tx.restaurantFloorArea.findMany.mockResolvedValue([]);
    tx.restaurantTable.findMany.mockResolvedValue([]);

    const setup = await setupService.getSetup(COMPANY_ID);

    expect(tx.restaurantMenuItem.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyId: COMPANY_ID },
    }));
    expect(setup.stations.map((station) => station.id)).toEqual(['kitchen', 'bar', 'grill']);
    expect(setup.inventorySettings.recipeShortageMode).toBe('block');
    expect(tx.restaurantPreparationStation).toBeUndefined();
  });

  test('creates and renames Restaurant sections without a product category', async () => {
    tx.restaurantMenuCategory.create.mockImplementation(({ data }) => Promise.resolve(data));

    await expect(setupService.createMenuCategory(COMPANY_ID, {
      name: 'Brunch',
    }, { userId: '9'.repeat(24) })).resolves.toMatchObject({
      companyId: COMPANY_ID,
      name: 'Brunch',
      isEnabled: true,
    });

    expect(tx.restaurantMenuCategory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        companyId: COMPANY_ID,
        name: 'Brunch',
      }),
    });
    expect(tx.category.findFirst).not.toHaveBeenCalled();

    tx.restaurantMenuCategory.findFirst.mockResolvedValue({
      id: MENU_CATEGORY_ID,
      companyId: COMPANY_ID,
      name: 'Old section',
    });
    tx.restaurantMenuCategory.update.mockImplementation(({ data }) => Promise.resolve(data));

    await expect(setupService.updateMenuCategory(COMPANY_ID, MENU_CATEGORY_ID, {
      name: 'Seasonal menu',
    }, { userId: '9'.repeat(24) })).resolves.toEqual({ name: 'Seasonal menu' });
    expect(tx.restaurantMenuCategory.update).toHaveBeenCalledWith({
      where: { companyId_id: { companyId: COMPANY_ID, id: MENU_CATEGORY_ID } },
      data: { name: 'Seasonal menu' },
    });
  });

  test('keeps menu sections independent from inventory product categories in setup', async () => {
    const product = {
      id: PRODUCT_ID,
      name: 'Tea',
      sku: 'TEA-1',
      categoryId: CATEGORY_ID,
      sellingPrice: '2.50',
      taxCode: 'VAT',
      taxRate: '18',
    };
    tx.product.findMany
      .mockResolvedValueOnce([product])
      .mockResolvedValueOnce([product]);
    tx.category.findMany.mockResolvedValue([{ id: CATEGORY_ID, name: 'Inventory beverages', isActive: true }]);
    tx.restaurantMenuCategory.findMany.mockResolvedValue([{
      id: MENU_CATEGORY_ID,
      name: 'Cold drinks',
      displayOrder: 0,
      isEnabled: true,
    }]);
    tx.restaurantMenuItem.findMany.mockResolvedValue([{
      id: MENU_ITEM_ID,
      productId: PRODUCT_ID,
      restaurantMenuCategoryId: MENU_CATEGORY_ID,
      station: 'bar',
      displayOrder: 0,
      isAvailable: true,
      menuName: 'House tea',
      menuDescription: 'Freshly brewed black tea.',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    }]);
    tx.restaurantModifierGroup.findMany.mockResolvedValue([]);
    tx.restaurantModifierOption.findMany.mockResolvedValue([]);
    tx.restaurantMenuItemModifierGroup.findMany.mockResolvedValue([]);
    tx.restaurantRecipeIngredient.findMany.mockResolvedValue([]);
    tx.restaurantHappyHourPromotion.findMany.mockResolvedValue([]);
    tx.restaurantFloorArea.findMany.mockResolvedValue([]);
    tx.restaurantTable.findMany.mockResolvedValue([]);

    const setup = await setupService.getSetup(COMPANY_ID);

    expect(setup.categories).toEqual([expect.objectContaining({
      id: MENU_CATEGORY_ID,
      name: 'Cold drinks',
      isEnabled: true,
    })]);
    expect(setup.productCategories).toEqual([{ id: CATEGORY_ID, name: 'Inventory beverages', isActive: true }]);
    expect(setup.menuItems[0]).toMatchObject({
      productId: PRODUCT_ID,
      menuCategoryId: MENU_CATEGORY_ID,
      category: { id: MENU_CATEGORY_ID, name: 'Cold drinks' },
      stationId: 'bar',
      station: { name: 'Bar' },
      menuName: 'House tea',
      menuDescription: 'Freshly brewed black tea.',
    });
    expect(setup.products[0]).toMatchObject({ categoryName: 'Inventory beverages' });
  });

  test('exposes Restaurant pricing fallbacks and flags stale tax overrides', async () => {
      moduleEntitlementService.hasModule.mockResolvedValue(false);
      const product = {
        id: PRODUCT_ID,
        name: 'Tea',
        sku: 'TEA-1',
        categoryId: CATEGORY_ID,
        sellingPrice: '2.50',
        taxCode: 'A',
        taxRate: '18',
      };
      tx.product.findMany.mockResolvedValue([product]);
      tx.category.findMany.mockResolvedValue([{ id: CATEGORY_ID, name: 'Inventory beverages', isActive: true }]);
      tx.restaurantMenuCategory.findMany.mockResolvedValue([{
        id: MENU_CATEGORY_ID,
        name: 'Cold drinks',
        displayOrder: 0,
        isEnabled: true,
      }]);
      tx.restaurantMenuItem.findMany.mockResolvedValue([{
        id: MENU_ITEM_ID,
        productId: PRODUCT_ID,
        restaurantMenuCategoryId: MENU_CATEGORY_ID,
        restaurantPrice: null,
        restaurantTaxRateId: '3'.repeat(24),
        classification: null,
        station: 'bar',
        displayOrder: 0,
        isAvailable: true,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      }]);
      tx.restaurantRecipeIngredient.findMany.mockResolvedValue([]);
      tx.restaurantHappyHourPromotion.findMany.mockResolvedValue([]);
      tx.restaurantModifierGroup.findMany.mockResolvedValue([]);
      tx.restaurantModifierOption.findMany.mockResolvedValue([]);
      tx.restaurantModifierStockEffect.findMany.mockResolvedValue([]);
      tx.restaurantMenuItemModifierGroup.findMany.mockResolvedValue([]);
      tx.restaurantFloorArea.findMany.mockResolvedValue([]);
      tx.restaurantTable.findMany.mockResolvedValue([]);
      tx.warehouse.findMany.mockResolvedValue([]);
      tx.taxRate.findMany.mockResolvedValue([]);

      const setup = await setupService.getSetup(COMPANY_ID);

      expect(setup.menuItems[0]).toMatchObject({
        currentPrice: 2.5,
        priceUsesProduct: true,
        taxCode: 'A',
        taxRate: '18',
        taxUsesProduct: true,
        taxOverrideStatus: 'unavailable',
        classification: null,
      });
      expect(setup.taxOverrideIssues).toHaveLength(1);
      expect(setup.unclassifiedItems).toHaveLength(1);
      expect(setup.inventorySettings.unclassifiedItemMode).toBe('warn');
  });

  test('does not allow a product from another company to be added to the menu', async () => {
    tx.product.findFirst.mockResolvedValue(null);

    await expect(setupService.createMenuItem(COMPANY_ID, {
      productId: PRODUCT_ID,
      menuCategoryId: MENU_CATEGORY_ID,
      stationId: 'kitchen',
    })).rejects.toMatchObject({
      code: 'RESTAURANT_PRODUCT_NOT_FOUND',
      statusCode: 404,
    });

    expect(tx.product.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: PRODUCT_ID, companyId: COMPANY_ID, isActive: true, isArchived: false },
    }));
    expect(tx.restaurantMenuItem.create).not.toHaveBeenCalled();
    expect(writePosAuditLog).not.toHaveBeenCalled();
  });

  test('adds a product to a menu section without requiring its inventory category to be enabled', async () => {
    tx.product.findFirst.mockResolvedValue({ id: PRODUCT_ID, categoryId: CATEGORY_ID });
    tx.restaurantMenuCategory.findFirst.mockResolvedValue({ id: MENU_CATEGORY_ID });
    tx.restaurantMenuItem.findFirst.mockResolvedValue(null);
    tx.restaurantMenuItem.create.mockResolvedValue({ id: MENU_ITEM_ID, productId: PRODUCT_ID, station: 'bar' });
    tx.restaurantMenuItemModifierGroup.deleteMany.mockResolvedValue({ count: 0 });

    await expect(setupService.createMenuItem(COMPANY_ID, {
      productId: PRODUCT_ID,
      menuCategoryId: MENU_CATEGORY_ID,
      stationId: 'bar',
      menuName: 'House tea',
      menuDescription: 'Freshly brewed black tea.',
      modifierGroups: [],
    }, { userId: 'user-1' })).resolves.toMatchObject({
      id: MENU_ITEM_ID,
      productId: PRODUCT_ID,
      station: 'bar',
    });

    expect(tx.restaurantMenuItem.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        companyId: COMPANY_ID,
        productId: PRODUCT_ID,
        restaurantMenuCategoryId: MENU_CATEGORY_ID,
        station: 'bar',
        stockMode: 'none',
        menuName: 'House tea',
        menuDescription: 'Freshly brewed black tea.',
      }),
    }));
    expect(tx.restaurantMenuItem.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.not.objectContaining({
        sellingPrice: expect.anything(),
        taxCode: expect.anything(),
        taxRate: expect.anything(),
      }),
    }));
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'RESTAURANT_SETUP_UPDATED',
      entityId: MENU_ITEM_ID,
      metadata: expect.objectContaining({ action: 'menu_item.created' }),
    }), tx);
  });

  test('stores Restaurant price, tax-class override, and goods/service classification on the menu item', async () => {
      tx.product.findFirst.mockResolvedValue({
        id: PRODUCT_ID,
        categoryId: CATEGORY_ID,
        taxCode: 'A',
        taxRate: 18,
      });
      tx.category.findFirst.mockResolvedValue({ id: CATEGORY_ID });
      tx.restaurantMenuCategory.findFirst.mockResolvedValue({ id: CATEGORY_ID });
      tx.restaurantMenuItem.findFirst.mockResolvedValue(null);
      tx.restaurantMenuItem.create.mockResolvedValue({ id: MENU_ITEM_ID, productId: PRODUCT_ID });
      tx.restaurantMenuItemModifierGroup.deleteMany.mockResolvedValue({ count: 0 });
      tx.taxRate.findFirst.mockResolvedValue({ id: '2'.repeat(24), code: 'B', ratePct: 0 });

      await setupService.createMenuItem(COMPANY_ID, {
        productId: PRODUCT_ID,
        menuCategoryId: MENU_CATEGORY_ID,
        stationId: 'kitchen',
        restaurantPrice: '12.50',
        restaurantTaxRateId: '2'.repeat(24),
        classification: 'service',
        modifierGroups: [],
      }, { userId: '9'.repeat(24) });

      expect(tx.restaurantMenuItem.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          restaurantPrice: '12.50',
          restaurantTaxRateId: '2'.repeat(24),
          classification: 'service',
        }),
      }));
  });

  test('updates menu-specific name and description without changing the product', async () => {
      const currentItem = {
        id: MENU_ITEM_ID,
        companyId: COMPANY_ID,
        productId: PRODUCT_ID,
        restaurantMenuCategoryId: MENU_CATEGORY_ID,
        stockMode: 'none',
      };
      tx.restaurantMenuItem.findFirst.mockResolvedValue(currentItem);
      tx.restaurantMenuItem.update.mockResolvedValue({
        ...currentItem,
        menuName: 'House tea',
        menuDescription: 'Freshly brewed black tea.',
      });

      await setupService.updateMenuItem(COMPANY_ID, MENU_ITEM_ID, {
        menuName: ' House tea ',
        menuDescription: ' Freshly brewed black tea. ',
      }, { userId: 'user-1' });

      expect(tx.restaurantMenuItem.update).toHaveBeenCalledWith({
        where: { companyId_id: { companyId: COMPANY_ID, id: MENU_ITEM_ID } },
        data: {
          menuName: 'House tea',
          menuDescription: 'Freshly brewed black tea.',
        },
      });
  });

  test('allows an exact tax match with EBM enabled and rejects a mismatch with the required message', async () => {
      moduleEntitlementService.hasModule.mockResolvedValue(true);
      tx.product.findFirst.mockResolvedValue({
        id: PRODUCT_ID,
        categoryId: CATEGORY_ID,
        taxCode: 'A',
        taxRate: 18,
      });

      tx.restaurantMenuCategory.findFirst.mockResolvedValue({ id: MENU_CATEGORY_ID });
      tx.restaurantMenuItem.findFirst.mockResolvedValue(null);
      tx.restaurantMenuItem.create.mockResolvedValue({ id: MENU_ITEM_ID, productId: PRODUCT_ID });
      tx.restaurantMenuItemModifierGroup.deleteMany.mockResolvedValue({ count: 0 });
      tx.taxRate.findFirst.mockResolvedValue({ id: '2'.repeat(24), code: 'A', ratePct: 18 });

      await expect(setupService.createMenuItem(COMPANY_ID, {
        productId: PRODUCT_ID,
        menuCategoryId: MENU_CATEGORY_ID,
        restaurantTaxRateId: '2'.repeat(24),
        modifierGroups: [],
      }, { userId: '9'.repeat(24) })).resolves.toMatchObject({ id: MENU_ITEM_ID });

      tx.restaurantMenuItem.create.mockClear();
      tx.taxRate.findFirst.mockResolvedValue({ id: '3'.repeat(24), code: 'B', ratePct: 0 });
      await expect(setupService.createMenuItem(COMPANY_ID, {
        productId: PRODUCT_ID,
        menuCategoryId: MENU_CATEGORY_ID,
        restaurantTaxRateId: '3'.repeat(24),
        modifierGroups: [],
      }, { userId: '9'.repeat(24) })).rejects.toMatchObject({
        code: 'RESTAURANT_TAX_OVERRIDE_EBM_MISMATCH',
        statusCode: 409,
        message: "This item's tax must match its product tax because fiscal receipts are on. Change the tax on the product instead.",
      });
      expect(tx.restaurantMenuItem.create).not.toHaveBeenCalled();
      expect(prisma.restaurantTaxOverrideIssue.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          productId: PRODUCT_ID,
          requestedTaxRateId: '3'.repeat(24),
          requestedTaxCode: 'B',
        }),
      }));
  });

  test('bulk assigns goods or service by active product category', async () => {
    tx.category.findFirst.mockResolvedValue({ id: CATEGORY_ID });
    tx.product.findMany.mockResolvedValue([{ id: PRODUCT_ID }, { id: '2'.repeat(24) }]);
    tx.restaurantMenuItem.updateMany.mockResolvedValue({ count: 2 });

    await expect(setupService.bulkAssignCategoryClassification(COMPANY_ID, {
      categoryId: CATEGORY_ID,
      classification: 'service',
    }, { userId: '9'.repeat(24) })).resolves.toEqual({
      categoryId: CATEGORY_ID,
      classification: 'service',
      updatedCount: 2,
    });

    expect(tx.restaurantMenuItem.updateMany).toHaveBeenCalledWith({
      where: { companyId: COMPANY_ID, productId: { in: [PRODUCT_ID, '2'.repeat(24)] } },
      data: { classification: 'service' },
    });
  });

  test('defaults new shortage settings to block while saving the unclassified policy', async () => {
    tx.restaurantInventorySettings.upsert.mockResolvedValue({
      companyId: COMPANY_ID,
      recipeShortageMode: 'block',
      unclassifiedItemMode: 'block',
      stationWarehouseOverrides: {},
    });

    await setupService.updateInventorySettings(COMPANY_ID, {
      unclassifiedItemMode: 'block',
    }, { userId: '9'.repeat(24) });

    expect(tx.restaurantInventorySettings.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        recipeShortageMode: 'block',
        unclassifiedItemMode: 'block',
      }),
      update: expect.objectContaining({ unclassifiedItemMode: 'block' }),
    }));
  });

  test('preserves an existing warn choice when only updating warehouse overrides', async () => {
    const warehouseId = '2'.repeat(24);
    tx.restaurantInventorySettings.findUnique.mockResolvedValue({
      companyId: COMPANY_ID,
      recipeShortageMode: 'warn',
      unclassifiedItemMode: 'warn',
      stationWarehouseOverrides: {},
    });
    tx.restaurantInventorySettings.upsert.mockResolvedValue({
      companyId: COMPANY_ID,
      recipeShortageMode: 'warn',
      unclassifiedItemMode: 'warn',
      stationWarehouseOverrides: { grill: warehouseId },
    });
    tx.warehouse.findMany.mockResolvedValue([{ id: warehouseId }]);

    await expect(setupService.updateInventorySettings(COMPANY_ID, {
      stationWarehouseOverrides: { grill: warehouseId },
    }, { userId: '9'.repeat(24) })).resolves.toMatchObject({
      recipeShortageMode: 'warn',
    });
    expect(tx.restaurantInventorySettings.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.not.objectContaining({ recipeShortageMode: expect.anything() }),
    }));
  });

  test('adds a packaged-goods menu item with direct stock deduction', async () => {
    tx.product.findFirst.mockResolvedValue({ id: PRODUCT_ID, categoryId: CATEGORY_ID });
    tx.restaurantMenuCategory.findFirst.mockResolvedValue({ id: MENU_CATEGORY_ID });
    tx.restaurantMenuItem.findFirst.mockResolvedValue(null);
    tx.restaurantMenuItem.create.mockResolvedValue({ id: MENU_ITEM_ID, productId: PRODUCT_ID, stockMode: 'goods' });
    tx.restaurantMenuItemModifierGroup.deleteMany.mockResolvedValue({ count: 0 });

    await expect(setupService.createMenuItem(COMPANY_ID, {
      productId: PRODUCT_ID,
      menuCategoryId: MENU_CATEGORY_ID,
      stationId: 'kitchen',
      stockMode: 'goods',
      modifierGroups: [],
    }, { userId: '9'.repeat(24) })).resolves.toMatchObject({
      id: MENU_ITEM_ID,
      productId: PRODUCT_ID,
      stockMode: 'goods',
    });

    expect(tx.restaurantMenuItem.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        companyId: COMPANY_ID,
        productId: PRODUCT_ID,
        stockMode: 'goods',
      }),
    }));
  });

  test('saves size-specific prices and recipes with validated combo component choices', async () => {
    const componentMenuItemId = '8'.repeat(24);
    const variantId = '7'.repeat(24);
    const comboGroupId = '6'.repeat(24);
    const comboOptionId = '5'.repeat(24);
    tx.product.findFirst.mockResolvedValue({ id: PRODUCT_ID, categoryId: CATEGORY_ID });
    tx.product.findMany.mockResolvedValue([{ id: '4'.repeat(24), unit: 'g', customFields: {} }]);
    tx.restaurantMenuCategory.findFirst.mockResolvedValue({ id: MENU_CATEGORY_ID });
    tx.restaurantMenuItem.findFirst.mockResolvedValue(null);
    tx.restaurantMenuItem.findMany.mockResolvedValue([{ id: componentMenuItemId }]);
    tx.restaurantMenuItem.create.mockResolvedValue({ id: MENU_ITEM_ID, productId: PRODUCT_ID, stockMode: 'none' });
    tx.restaurantMenuItemModifierGroup.deleteMany.mockResolvedValue({ count: 0 });
    tx.restaurantMenuItemModifierGroup.findMany.mockResolvedValue([]);
    tx.restaurantMenuVariant.create.mockResolvedValue({ id: variantId });
    tx.restaurantMenuVariantRecipeIngredient.create.mockResolvedValue({});
    tx.restaurantMenuComboGroup.create.mockResolvedValue({ id: comboGroupId });
    tx.restaurantMenuComboOption.create.mockResolvedValue({ id: comboOptionId });

    await setupService.createMenuItem(COMPANY_ID, {
      productId: PRODUCT_ID,
      menuCategoryId: MENU_CATEGORY_ID,
      stationId: 'kitchen',
      stockMode: 'none',
      modifierGroups: [],
      variants: [{
        name: 'Large',
        price: '15.00',
        recipeIngredients: [{ productId: '4'.repeat(24), quantity: 250, unitCode: 'base' }],
      }],
      comboGroups: [{
        name: 'Choose a drink',
        minSelections: 1,
        maxSelections: 1,
        options: [{ menuItemId: componentMenuItemId, quantity: 1 }],
      }],
    }, { userId: '9'.repeat(24) });

    expect(tx.restaurantMenuVariant.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ menuItemId: MENU_ITEM_ID, name: 'Large', price: '15.00' }),
    }));
    expect(tx.restaurantMenuVariantRecipeIngredient.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ variantId, productId: '4'.repeat(24), quantity: '250' }),
    }));
    expect(tx.restaurantMenuComboGroup.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ menuItemId: MENU_ITEM_ID, name: 'Choose a drink' }),
    }));
    expect(tx.restaurantMenuComboOption.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ groupId: comboGroupId, componentMenuItemId, quantity: '1' }),
    }));
  });

  test('rejects modifier prices with more precision than the existing database supports', async () => {
    await expect(setupService.createModifierGroup(COMPANY_ID, {
      name: 'Size',
      selectionMode: 'single',
      isRequired: false,
      maxSelections: 1,
      options: [{ name: 'Large', priceDelta: '1.234' }],
    })).rejects.toMatchObject({
      code: 'RESTAURANT_SETUP_INVALID',
      statusCode: 400,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('persists validated stock effects for modifier choices', async () => {
    tx.product.findMany.mockResolvedValue([{
      id: PRODUCT_ID,
      unit: 'g',
      customFields: {},
    }]);
    tx.restaurantModifierGroup.create.mockResolvedValue({ id: GROUP_ID });
    tx.restaurantModifierOption.create.mockResolvedValue({ id: '2'.repeat(24) });

    await setupService.createModifierGroup(COMPANY_ID, {
      name: 'Extras',
      selectionMode: 'single',
      options: [{
        name: 'Extra cheese',
        priceDelta: '1.00',
        stockEffects: [{
          productId: PRODUCT_ID,
          effectType: 'consume',
          quantity: '25',
          unitCode: 'base',
        }],
      }],
    });

    expect(tx.restaurantModifierStockEffect.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        companyId: COMPANY_ID,
        productId: PRODUCT_ID,
        effectType: 'consume',
        quantity: '25',
        unitCode: 'base',
      }),
    });
  });

  test('rejects table capacity outside the existing database limit', async () => {
    await expect(setupService.createTable(COMPANY_ID, AREA_ID, {
      name: 'Table 1',
      seats: 101,
    })).rejects.toMatchObject({
      code: 'RESTAURANT_SETUP_INVALID',
      statusCode: 400,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('does not allow renaming or resizing an occupied table', async () => {
    tx.restaurantTable.findFirst.mockResolvedValue({
      id: TABLE_ID,
      companyId: COMPANY_ID,
      state: 'occupied',
      guestCount: 2,
      mergedIntoTableId: null,
    });

    await expect(setupService.updateTable(COMPANY_ID, TABLE_ID, {
      name: 'New name',
      seats: 4,
    })).rejects.toMatchObject({
      code: 'RESTAURANT_TABLE_IN_USE',
      statusCode: 409,
    });

    expect(tx.restaurantTable.update).not.toHaveBeenCalled();
  });
});
