'use strict';

const { prisma } = require('../lib/prisma');
const { generateObjectId } = require('../utils/objectId');
const { resolvePurchaseUnit, toBaseQuantity } = require('../utils/purchaseUnitRules');
const { normalizePromotion } = require('./posRestaurantPromotionRules');
const { resolveRestaurantMenuPrice, resolveRestaurantMenuTax } = require('./posRestaurantPricingService');
const moduleEntitlementService = require('./moduleEntitlementService');
const { requestIp, writePosAuditLog } = require('./posAuditService');

const DEFAULT_STATIONS = Object.freeze([
  { id: 'kitchen', code: 'KITCHEN', name: 'Kitchen', displayLabel: 'Kitchen screen', isActive: true },
  { id: 'bar', code: 'BAR', name: 'Bar', displayLabel: 'Bar screen', isActive: true },
  { id: 'grill', code: 'GRILL', name: 'Grill', displayLabel: 'Grill screen', isActive: true },
]);
const MAX_SORT_ORDER = 100000;
const MAX_PRICE_ADJUSTMENT = 999999999999999;

function setupError(code, message, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

function requireCompany(companyId) {
  const normalized = String(companyId || '').trim();
  if (!/^[a-f\d]{24}$/i.test(normalized)) {
    throw setupError('RESTAURANT_COMPANY_REQUIRED', 'Select a valid company before editing Restaurant setup.');
  }
  return normalized;
}

async function assertRestaurantConfigured(companyId) {
  const scopedCompanyId = requireCompany(companyId);
  const register = await prisma.posRegister.findFirst({
    where: { companyId: scopedCompanyId, isActive: true, systemTillType: 'restaurant' },
    select: { id: true },
  });
  if (!register) {
    throw setupError('RESTAURANT_REGISTER_REQUIRED', 'Restaurant setup is available only when this company has an active Restaurant POS register.', 403);
  }
}

function normalizeName(value, field, maxLength = 100) {
  const name = String(value || '').normalize('NFKC').trim();
  if (!name || name.length > maxLength) {
    throw setupError('RESTAURANT_SETUP_INVALID', `${field} must be between 1 and ${maxLength} characters.`);
  }
  return name;
}

function normalizeOptionalMenuText(value, field, maxLength) {
  if (value === undefined || value === null || value === '') return null;
  return normalizeName(value, field, maxLength);
}

function normalizeSortOrder(value, fallback = 0) {
  const order = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(order) || order < 0 || order > MAX_SORT_ORDER) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Display order must be a whole number between 0 and 100000.');
  }
  return order;
}

function normalizeBoolean(value, field, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw setupError('RESTAURANT_SETUP_INVALID', `${field} must be true or false.`);
  }
  return value;
}

function normalizeId(value, field) {
  const id = String(value || '').trim();
  if (!/^[a-f\d]{24}$/i.test(id)) {
    throw setupError('RESTAURANT_SETUP_INVALID', `Choose a valid ${field}.`);
  }
  return id;
}

function normalizeStation(value, fallback = 'none') {
  const station = value === null || value === '' || value === undefined
    ? fallback
    : String(value).trim().toLowerCase();
  if (!['kitchen', 'bar', 'grill', 'none'].includes(station)) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Choose Kitchen, Bar, Grill, or no preparation station.');
  }
  return station;
}

function normalizePrepTimeMinutes(value) {
  if (value === undefined || value === null || value === '') return null;
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) {
    throw setupError('RESTAURANT_PREP_TIME_INVALID', 'Preparation time must be a whole number between 1 and 240 minutes.');
  }
  return minutes;
}

function normalizeStockMode(value, fallback = 'none') {
  const mode = value === undefined ? fallback : String(value).trim().toLowerCase();
  if (!['none', 'recipe', 'goods'].includes(mode)) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Choose recipe stock, packaged goods, or no direct stock mode.');
  }
  return mode;
}

function normalizeRecipeIngredients(value) {
  if (!Array.isArray(value) || value.length > 50) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'A recipe can contain up to 50 ingredients.');
  }
  const seen = new Set();
  return value.map((ingredient) => {
    const productId = normalizeId(ingredient?.productId, 'recipe ingredient');
    const quantity = Number(ingredient?.quantity);
    const unitCode = String(ingredient?.unitCode || 'base').trim().toLowerCase();
    if (seen.has(productId)) {
      throw setupError('RESTAURANT_SETUP_INVALID', 'Each stock product can appear only once in a recipe.');
    }
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1000000
      || !/^[a-z0-9_-]{1,24}$/.test(unitCode)) {
      throw setupError('RESTAURANT_SETUP_INVALID', 'Recipe quantities and units must be valid and greater than zero.');
    }
    seen.add(productId);
    return { productId, quantity, unitCode };
  });
}

function normalizeModifierStockEffects(value) {
  const effects = value === undefined ? [] : value;
  if (!Array.isArray(effects) || effects.length > 50) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'A modifier choice can have up to 50 stock effects.');
  }
  const seen = new Set();
  return effects.map((effect) => {
    const productId = normalizeId(effect?.productId, 'modifier stock product');
    const effectType = String(effect?.effectType || '').trim().toLowerCase();
    const quantityText = String(effect?.quantity ?? '').trim();
    const unitCode = String(effect?.unitCode || 'base').trim().toLowerCase();
    const quantity = Number(quantityText);
    const key = `${productId}:${effectType}`;
    if (!['consume', 'remove'].includes(effectType)
      || !/^\d{1,7}(?:\.\d{1,6})?$/.test(quantityText)
      || !Number.isFinite(quantity) || quantity <= 0 || quantity > 1000000
      || !/^[a-z0-9_-]{1,24}$/.test(unitCode)
      || seen.has(key)) {
      throw setupError('RESTAURANT_SETUP_INVALID', 'Modifier stock effects need a unique stock item, a valid action, and a positive quantity with a valid unit.');
    }
    seen.add(key);
    return { productId, effectType, quantity: quantityText, unitCode };
  });
}

async function normalizeBarMeasure(tx, companyId, value) {
  if (value == null || value.enabled === false) {
    return {
      barStockProductId: null,
      barPurchaseUnitCode: null,
      barServingVolume: null,
      barServingUnit: null,
    };
  }
  const stockProductId = normalizeId(value.stockProductId, 'bar stock product');
  const purchaseUnitCode = String(value.purchaseUnitCode || '').trim().toLowerCase();
  const servingVolume = Number(value.servingVolume);
  const measureName = normalizeName(value.measureName, 'Measure name', 32);
  if (!purchaseUnitCode || !Number.isFinite(servingVolume) || servingVolume <= 0) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Choose a bottle purchase unit and enter a serving volume greater than zero.');
  }
  const stockProduct = await tx.product.findFirst({
    where: { id: stockProductId, companyId, isActive: true, isArchived: false, isStockable: true },
    select: { id: true, unit: true, customFields: true },
  });
  if (!stockProduct) {
    throw setupError('RESTAURANT_STOCK_PRODUCT_NOT_FOUND', 'Choose an active stock product from this company for the bar measure.', 404);
  }
  if (String(value.servingUnit || '').trim().toLowerCase() !== String(stockProduct.unit || '').trim().toLowerCase()) {
    throw setupError('RESTAURANT_BAR_MEASURE_UNIT_MISMATCH', `The serving unit must match the stock product unit (${stockProduct.unit}).`);
  }
  let bottleUnit;
  try {
    bottleUnit = resolvePurchaseUnit(stockProduct, purchaseUnitCode);
  } catch (error) {
    throw setupError('RESTAURANT_BAR_PURCHASE_UNIT_INVALID', error.message);
  }
  if (bottleUnit.code === 'base' || servingVolume > bottleUnit.baseQuantity) {
    throw setupError('RESTAURANT_BAR_MEASURE_VOLUME_INVALID', 'A serving must be smaller than or equal to the selected bottle volume.');
  }
  const measuresPerBottle = Number((bottleUnit.baseQuantity / servingVolume).toFixed(4));
  if (!Number.isFinite(measuresPerBottle) || measuresPerBottle <= 0) {
    throw setupError('RESTAURANT_BAR_MEASURE_VOLUME_INVALID', 'The selected bottle cannot produce a valid serving count.');
  }
  return {
    barStockProductId: stockProduct.id,
    barPurchaseUnitCode,
    barServingVolume: String(servingVolume),
    barServingUnit: stockProduct.unit,
    measureName,
    measuresPerBottle: String(measuresPerBottle),
  };
}

async function saveRecipeIngredients(tx, companyId, menuItemId, ingredients) {
  const normalized = normalizeRecipeIngredients(ingredients);
  if (normalized.length) {
    const products = await tx.product.findMany({
      where: {
        companyId,
        id: { in: normalized.map((ingredient) => ingredient.productId) },
        isActive: true,
        isArchived: false,
        isStockable: true,
      },
      select: { id: true, unit: true, customFields: true },
    });
    const productById = new Map(products.map((product) => [product.id, product]));
    for (const ingredient of normalized) {
      const product = productById.get(ingredient.productId);
      if (!product) {
        throw setupError('RESTAURANT_RECIPE_PRODUCT_NOT_FOUND', 'Every recipe ingredient must be an active stock product in this company.', 404);
      }
      try {
        const unit = resolvePurchaseUnit(product, ingredient.unitCode);
        toBaseQuantity(ingredient.quantity, unit);
      } catch (error) {
        throw setupError('RESTAURANT_RECIPE_UNIT_INVALID', error.message);
      }
    }
  }
  await tx.restaurantRecipeIngredient.deleteMany({ where: { companyId, menuItemId } });
  for (const ingredient of normalized) {
    await tx.restaurantRecipeIngredient.create({
      data: {
        id: generateObjectId(),
        companyId,
        menuItemId,
        productId: ingredient.productId,
        quantity: String(ingredient.quantity),
        unitCode: ingredient.unitCode,
      },
    });
  }
}

function normalizeVariants(value) {
  if (!Array.isArray(value) || value.length > 30) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'A menu item can have up to 30 size variants.');
  }
  const names = new Set();
  return value.map((variant, index) => {
    const name = normalizeName(variant?.name, 'Variant name', 120);
    const key = name.toLocaleLowerCase();
    const price = normalizeRestaurantPrice(variant?.price);
    const recipeIngredients = normalizeRecipeIngredients(variant?.recipeIngredients ?? []);
    if (names.has(key) || price == null) {
      throw setupError('RESTAURANT_SETUP_INVALID', 'Variant names must be unique and each variant needs an explicit price.');
    }
    names.add(key);
    return {
      name,
      price,
      displayOrder: normalizeSortOrder(variant?.displayOrder, index),
      isAvailable: normalizeBoolean(variant?.isAvailable, 'Variant availability', true),
      recipeIngredients,
    };
  });
}

function normalizeComboGroups(value) {
  if (!Array.isArray(value) || value.length > 20) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'A combo can have up to 20 component groups.');
  }
  const names = new Set();
  return value.map((group, groupIndex) => {
    const name = normalizeName(group?.name, 'Combo group name', 120);
    const key = name.toLocaleLowerCase();
    const minSelections = Number(group?.minSelections ?? 1);
    const maxSelections = Number(group?.maxSelections ?? 1);
    const options = group?.options;
    if (names.has(key) || !Array.isArray(options) || !options.length || options.length > 50
      || !Number.isInteger(minSelections) || !Number.isInteger(maxSelections)
      || minSelections < 0 || maxSelections < minSelections || maxSelections > options.length) {
      throw setupError('RESTAURANT_SETUP_INVALID', 'Combo groups need unique names, valid selection limits, and at least one component choice.');
    }
    names.add(key);
    const seenOptions = new Set();
    const normalizedOptions = options.map((option, optionIndex) => {
      const menuItemId = normalizeId(option?.menuItemId, 'combo component');
      const quantity = Number(option?.quantity ?? 1);
      if (seenOptions.has(menuItemId) || !Number.isInteger(quantity) || quantity <= 0 || quantity > 99) {
        throw setupError('RESTAURANT_SETUP_INVALID', 'Combo component choices must be unique and have a whole-number quantity from 1 to 99.');
      }
      seenOptions.add(menuItemId);
      return {
        menuItemId,
        quantity,
        displayOrder: normalizeSortOrder(option?.displayOrder, optionIndex),
      };
    });
    return {
      name,
      minSelections,
      maxSelections,
      displayOrder: normalizeSortOrder(group?.displayOrder, groupIndex),
      options: normalizedOptions,
    };
  });
}

async function saveVariantRecipeIngredients(tx, companyId, variantId, ingredients) {
  const normalized = normalizeRecipeIngredients(ingredients);
  if (normalized.length) {
    const products = await tx.product.findMany({
      where: {
        companyId,
        id: { in: normalized.map((ingredient) => ingredient.productId) },
        isActive: true,
        isArchived: false,
        isStockable: true,
      },
      select: { id: true, unit: true, customFields: true },
    });
    const productById = new Map(products.map((product) => [product.id, product]));
    for (const ingredient of normalized) {
      const product = productById.get(ingredient.productId);
      if (!product) {
        throw setupError('RESTAURANT_RECIPE_PRODUCT_NOT_FOUND', 'Every variant recipe ingredient must be an active stock product in this company.', 404);
      }
      try {
        toBaseQuantity(ingredient.quantity, resolvePurchaseUnit(product, ingredient.unitCode));
      } catch (error) {
        throw setupError('RESTAURANT_RECIPE_UNIT_INVALID', error.message);
      }
    }
  }
  for (const ingredient of normalized) {
    await tx.restaurantMenuVariantRecipeIngredient.create({
      data: {
        id: generateObjectId(),
        companyId,
        variantId,
        productId: ingredient.productId,
        quantity: String(ingredient.quantity),
        unitCode: ingredient.unitCode,
      },
    });
  }
}

async function saveMenuVariants(tx, companyId, menuItemId, variants, stockMode, hasBarMeasure) {
  if ((stockMode === 'recipe' || hasBarMeasure)
    && variants.some((variant) => variant.recipeIngredients.length === 0)) {
    throw setupError('RESTAURANT_RECIPE_CONFIGURATION_REQUIRED', 'Every size variant needs its own recipe when the menu item tracks recipe or bar-measure stock.');
  }
  if (stockMode === 'goods' && variants.some((variant) => variant.recipeIngredients.length > 0)) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Packaged-goods variants cannot also use ingredient recipes.');
  }
  await tx.restaurantMenuVariant.deleteMany({ where: { companyId, menuItemId } });
  for (const variant of variants) {
    const created = await tx.restaurantMenuVariant.create({
      data: {
        id: generateObjectId(),
        companyId,
        menuItemId,
        name: variant.name,
        price: String(variant.price),
        displayOrder: variant.displayOrder,
        isAvailable: variant.isAvailable,
      },
    });
    await saveVariantRecipeIngredients(tx, companyId, created.id, variant.recipeIngredients);
  }
}

async function saveComboGroups(tx, companyId, menuItemId, groups) {
  if (groups.length) {
    const modifierAssignments = await tx.restaurantMenuItemModifierGroup.findMany({
      where: { companyId, menuItemId },
      select: { id: true },
    });
    if (modifierAssignments.length) {
      throw setupError('RESTAURANT_COMBO_INVALID', 'Combo menu items cannot also use item modifiers; configure choices as combo component groups.');
    }
  }
  const componentIds = [...new Set(groups.flatMap((group) => group.options.map((option) => option.menuItemId)))];
  if (componentIds.includes(menuItemId)) {
    throw setupError('RESTAURANT_COMBO_INVALID', 'A combo cannot contain itself as a component.');
  }
  if (componentIds.length) {
    const [components, nestedGroups] = await Promise.all([
      tx.restaurantMenuItem.findMany({
        where: { companyId, id: { in: componentIds }, isAvailable: true },
        select: { id: true },
      }),
      tx.restaurantMenuComboGroup.findMany({
        where: { companyId, menuItemId: { in: componentIds } },
        select: { menuItemId: true },
      }),
    ]);
    if (components.length !== componentIds.length || nestedGroups.length) {
      throw setupError('RESTAURANT_COMBO_INVALID', 'Combo components must be available menu items and cannot themselves be combos.');
    }
  }
  await tx.restaurantMenuComboGroup.deleteMany({ where: { companyId, menuItemId } });
  for (const group of groups) {
    const createdGroup = await tx.restaurantMenuComboGroup.create({
      data: {
        id: generateObjectId(),
        companyId,
        menuItemId,
        name: group.name,
        minSelections: group.minSelections,
        maxSelections: group.maxSelections,
        displayOrder: group.displayOrder,
      },
    });
    for (const option of group.options) {
      await tx.restaurantMenuComboOption.create({
        data: {
          id: generateObjectId(),
          companyId,
          groupId: createdGroup.id,
          componentMenuItemId: option.menuItemId,
          quantity: String(option.quantity),
          displayOrder: option.displayOrder,
        },
      });
    }
  }
}

async function saveMenuPromotions(tx, companyId, menuItemId, promotions) {
  if (!Array.isArray(promotions) || promotions.length > 20) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'A menu item can have up to 20 scheduled promotions.');
  }
  const normalized = promotions.map((promotion) => normalizePromotion(promotion));
  await tx.restaurantHappyHourPromotion.deleteMany({ where: { companyId, menuItemId } });
  for (const promotion of normalized) {
    const data = { ...promotion };
    delete data.id;
    await tx.restaurantHappyHourPromotion.create({
      data: { id: generateObjectId(), companyId, menuItemId, ...data },
    });
  }
}

function normalizePriceAdjustment(value) {
  const raw = String(value ?? '0').trim();
  if (!/^\d{1,15}(?:\.\d{1,2})?$/.test(raw) || Number(raw) > MAX_PRICE_ADJUSTMENT) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Modifier extra price must be zero or a positive amount with up to 2 decimal places.');
  }
  return raw;
}

function normalizeOptions(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Add between 1 and 50 choices to a modifier group.');
  }
  const names = new Set();
  return value.map((option, index) => {
    if (!option || typeof option !== 'object' || Array.isArray(option)) {
      throw setupError('RESTAURANT_SETUP_INVALID', 'Each modifier choice must have a name and extra price.');
    }
    const name = normalizeName(option.name, 'Modifier choice', 120);
    const nameKey = name.toLocaleLowerCase('en-US');
    if (names.has(nameKey)) {
      throw setupError('RESTAURANT_SETUP_INVALID', 'Modifier choice names must be unique within a group.');
    }
    names.add(nameKey);
    return {
      id: option.id ? normalizeId(option.id, 'modifier choice') : null,
      name,
      priceAdjustment: normalizePriceAdjustment(option.priceDelta ?? option.priceAdjustment),
      displayOrder: normalizeSortOrder(option.sortOrder ?? option.displayOrder, index),
      isAvailable: normalizeBoolean(option.isActive ?? option.isAvailable, 'Modifier choice availability', true),
      stockEffects: normalizeModifierStockEffects(option.stockEffects),
    };
  });
}

function normalizeGroupRules(body, activeOptionCount) {
  const selectionMode = body.selectionMode === undefined ? 'single' : String(body.selectionMode).trim().toLowerCase();
  if (!['single', 'multiple'].includes(selectionMode)) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Choose single choice or multiple choices for this modifier group.');
  }
  const isRequired = normalizeBoolean(body.isRequired, 'Required choice', false);
  const maxSelections = body.maxSelections === undefined
    ? (selectionMode === 'single' ? 1 : activeOptionCount)
    : Number(body.maxSelections);
  const minSelections = isRequired
    ? Number(body.minSelections === undefined ? 1 : body.minSelections)
    : 0;
  if (!Number.isInteger(maxSelections) || !Number.isInteger(minSelections)
    || minSelections < 0 || maxSelections < 1 || minSelections > maxSelections
    || maxSelections > activeOptionCount
    || (selectionMode === 'single' && maxSelections !== 1)
    || (isRequired && minSelections < 1)) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Modifier selection limits do not match the group choices.');
  }
  return { selectionMode, isRequired, minSelections, maxSelections };
}

function toProduct(product, categoryNames) {
  return {
    id: product.id,
    name: product.name,
    sku: product.sku,
    categoryId: product.categoryId,
    categoryName: categoryNames.get(product.categoryId) || '',
    sellingPrice: String(product.sellingPrice),
    taxCode: product.taxCode || '',
    taxRate: String(product.taxRate ?? '0'),
    unit: product.unit || 'unit',
    isStockable: product.isStockable !== false,
    purchaseUnits: Array.isArray(product.customFields?.purchaseUnits)
      ? product.customFields.purchaseUnits.map((unit) => ({
        code: String(unit.code || ''),
        label: String(unit.label || ''),
        baseQuantity: Number(unit.baseQuantity),
      }))
      : [],
  };
}

async function saveModifierStockEffects(tx, companyId, modifierOptionId, effects) {
  const normalized = normalizeModifierStockEffects(effects);
  const productIds = [...new Set(normalized.map((effect) => effect.productId))];
  const products = productIds.length
    ? await tx.product.findMany({
      where: {
        companyId,
        id: { in: productIds },
        isActive: true,
        isArchived: false,
        isStockable: true,
      },
      select: { id: true, unit: true, customFields: true },
    })
    : [];
  const productsById = new Map(products.map((product) => [product.id, product]));
  for (const effect of normalized) {
    const product = productsById.get(effect.productId);
    if (!product) {
      throw setupError('RESTAURANT_MODIFIER_STOCK_PRODUCT_NOT_FOUND', 'Modifier stock effects must use active, stockable products from this company.', 404);
    }
    try {
      toBaseQuantity(Number(effect.quantity), resolvePurchaseUnit(product, effect.unitCode));
    } catch (error) {
      throw setupError('RESTAURANT_MODIFIER_STOCK_UNIT_INVALID', error.message);
    }
  }

  await tx.restaurantModifierStockEffect.deleteMany({
    where: { companyId, modifierOptionId },
  });
  for (const effect of normalized) {
    await tx.restaurantModifierStockEffect.create({
      data: {
        id: generateObjectId(),
        companyId,
        modifierOptionId,
        productId: effect.productId,
        effectType: effect.effectType,
        quantity: effect.quantity,
        unitCode: effect.unitCode,
      },
    });
  }
}

function toModifierGroup(group, options, stockEffectsByOptionId = new Map()) {
  return {
    id: group.id,
    name: group.name,
    selectionMode: group.selectionMode,
    isRequired: group.isRequired,
    minSelections: group.minSelections,
    maxSelections: group.maxSelections,
    sortOrder: 0,
    isActive: group.isActive,
    options: options
      .filter((option) => option.groupId === group.id)
      .map((option) => ({
        id: option.id,
        name: option.name,
        priceDelta: String(option.priceAdjustment),
        sortOrder: option.displayOrder,
        isActive: option.isAvailable,
        stockEffects: stockEffectsByOptionId.get(option.id) || [],
      })),
  };
}

async function auditedTransaction(companyId, actor, action, entityType, entityId, operation) {
  return prisma.$transaction(async (tx) => {
    const result = await operation(tx);
    const auditEntityId = entityId || result?.id || null;
    await writePosAuditLog({
      companyId,
      userId: actor?.userId || null,
      event: 'RESTAURANT_SETUP_UPDATED',
      entityType,
      entityId: auditEntityId,
      metadata: { action, entityType, entityId: auditEntityId },
      ip: actor?.ip || null,
    }, tx);
    return result;
  });
}

async function findOwned(tx, model, companyId, id, entityName) {
  const row = await tx[model].findFirst({ where: { id, companyId } });
  if (!row) throw setupError('RESTAURANT_SETUP_NOT_FOUND', `${entityName} was not found for this company.`, 404);
  return row;
}

async function validateMenuCategory(tx, companyId, menuCategoryId) {
  const menuCategory = await tx.restaurantMenuCategory.findFirst({
    where: { id: menuCategoryId, companyId, isEnabled: true },
    select: { id: true },
  });
  if (!menuCategory) {
    throw setupError('RESTAURANT_MENU_CATEGORY_NOT_FOUND', 'Choose an enabled Restaurant menu section for this item.', 404);
  }
}

async function validateProduct(tx, companyId, productId) {
  const product = await tx.product.findFirst({
    where: { id: productId, companyId, isActive: true, isArchived: false },
    select: { id: true, categoryId: true, taxCode: true, taxRate: true },
  });
  if (!product) throw setupError('RESTAURANT_PRODUCT_NOT_FOUND', 'Choose an active, non-archived product belonging to this company.', 404);
  const menuItem = await tx.restaurantMenuItem.findFirst({
    where: { companyId, productId },
    select: { id: true },
  });
  if (menuItem) {
    throw setupError('RESTAURANT_PRODUCT_ALREADY_ON_MENU', 'This product is already on the Restaurant menu. Edit its existing menu entry instead.', 409);
  }
  return product;
}

function normalizeRestaurantPrice(value) {
  if (value === undefined || value === null || value === '') return null;
  const price = String(value).trim();
  if (!/^\d{1,15}(?:\.\d{1,4})?$/.test(price) || !Number.isFinite(Number(price))) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Restaurant price must be zero or a positive amount with up to 4 decimal places.');
  }
  return price;
}

function normalizeClassification(value) {
  if (value === undefined || value === null || value === '') return null;
  const classification = String(value).trim().toLowerCase();
  if (!['goods', 'service'].includes(classification)) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Choose Goods, Service, or unclassified.');
  }
  return classification;
}

function normalizeRestaurantTaxRateId(value) {
  if (value === undefined || value === null || value === '') return null;
  return normalizeId(value, 'Restaurant tax class');
}

async function validateRestaurantTaxOverride(tx, companyId, productId, taxRateId, ebmEnabled) {
  const taxClass = await tx.taxRate.findFirst({
    where: {
      id: taxRateId,
      companyId,
      isActive: true,
      effectiveFrom: { lte: new Date() },
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date() } }],
    },
    select: { id: true, code: true, ratePct: true },
  });
  if (!taxClass) {
    throw setupError('RESTAURANT_TAX_CLASS_INVALID', 'Choose an active Restaurant tax class for this company.', 404);
  }
  if (!ebmEnabled) return taxClass;

  const product = await tx.product.findFirst({
    where: { id: productId, companyId, isActive: true, isArchived: false },
    select: { id: true, taxCode: true, taxRate: true },
  });
  if (!product) {
    throw setupError('RESTAURANT_PRODUCT_NOT_FOUND', 'The menu product is no longer active in this company.', 404);
  }
  const resolvedTax = resolveRestaurantMenuTax({
    menuItem: { restaurantTaxRateId: taxRateId },
    product,
    taxClass,
    ebmEnabled: true,
  });
  if (resolvedTax.taxOverrideStatus !== 'valid') {
    const error = setupError(
      'RESTAURANT_TAX_OVERRIDE_EBM_MISMATCH',
      "This item's tax must match its product tax because fiscal receipts are on. Change the tax on the product instead.",
      409,
    );
    error.taxOverrideDetails = {
      productId,
      productTaxCode: product.taxCode == null ? null : String(product.taxCode),
      productTaxRate: product.taxRate == null ? null : String(product.taxRate),
      requestedTaxCode: String(taxClass.code),
      requestedTaxRate: String(taxClass.ratePct),
    };
    throw error;
  }
  return taxClass;
}

async function recordRefusedTaxOverride(companyId, menuItemId, taxRateId, error) {
  const details = error.taxOverrideDetails;
  if (!details) throw error;
  try {
    await prisma.restaurantTaxOverrideIssue.create({
      data: {
        id: generateObjectId(),
        companyId,
        menuItemId: menuItemId || null,
        productId: details.productId,
        requestedTaxRateId: taxRateId,
        productTaxCode: details.productTaxCode,
        productTaxRate: details.productTaxRate,
        requestedTaxCode: details.requestedTaxCode,
        requestedTaxRate: details.requestedTaxRate,
      },
    });
  } catch (recordError) {
    throw setupError(
      'RESTAURANT_TAX_OVERRIDE_AUDIT_FAILED',
      'The Restaurant tax override was refused, but the setup report could not record the attempt. Contact support before retrying.',
      500,
    );
  }
}

function normalizeAssignments(value) {
  if (!Array.isArray(value) || value.length > 50) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Modifier groups must be a list of no more than 50 groups.');
  }
  const seen = new Set();
  return value.map((assignment, index) => {
    const modifierGroupId = normalizeId(assignment?.modifierGroupId || assignment, 'modifier group');
    if (seen.has(modifierGroupId)) {
      throw setupError('RESTAURANT_SETUP_INVALID', 'A modifier group can only be attached once to a menu item.');
    }
    seen.add(modifierGroupId);
    return {
      modifierGroupId,
      displayOrder: normalizeSortOrder(assignment?.sortOrder ?? assignment?.displayOrder, index),
    };
  });
}

async function validateModifierAssignments(tx, companyId, assignments) {
  const normalized = normalizeAssignments(assignments);
  if (!normalized.length) return normalized;
  const groupIds = normalized.map((assignment) => assignment.modifierGroupId);
  const groups = await tx.restaurantModifierGroup.findMany({
    where: { companyId, id: { in: groupIds }, isActive: true },
    select: { id: true, name: true, maxSelections: true },
  });
  if (groups.length !== normalized.length) {
    throw setupError('RESTAURANT_MODIFIER_GROUP_NOT_FOUND', 'All selected modifier groups must be active and belong to this company.', 404);
  }
  const options = await tx.restaurantModifierOption.findMany({
    where: { companyId, groupId: { in: groupIds }, isAvailable: true },
    select: { groupId: true },
  });
  const availableByGroup = new Map();
  for (const option of options) availableByGroup.set(option.groupId, (availableByGroup.get(option.groupId) || 0) + 1);
  for (const group of groups) {
    if ((availableByGroup.get(group.id) || 0) < group.maxSelections) {
      throw setupError('RESTAURANT_MODIFIER_SELECTION_INVALID', `Keep enough available choices in "${group.name}" to satisfy its selection rules.`);
    }
  }
  return normalized;
}

async function replaceModifierAssignments(tx, companyId, menuItemId, assignments) {
  const normalized = await validateModifierAssignments(tx, companyId, assignments);
  const groupIds = normalized.map((assignment) => assignment.modifierGroupId);
  await tx.restaurantMenuItemModifierGroup.deleteMany({
    where: { companyId, menuItemId, ...(groupIds.length ? { modifierGroupId: { notIn: groupIds } } : {}) },
  });
  for (const assignment of normalized) {
    await tx.restaurantMenuItemModifierGroup.upsert({
      where: {
        companyId_menuItemId_modifierGroupId: {
          companyId,
          menuItemId,
          modifierGroupId: assignment.modifierGroupId,
        },
      },
      create: {
        id: generateObjectId(),
        companyId,
        menuItemId,
        modifierGroupId: assignment.modifierGroupId,
        displayOrder: assignment.displayOrder,
      },
      update: { displayOrder: assignment.displayOrder },
    });
  }
}

async function getSetup(companyId, productSearch = '') {
  const scopedCompanyId = requireCompany(companyId);
  const search = String(productSearch || '').trim();
  if (search.length > 100) throw setupError('RESTAURANT_SETUP_INVALID', 'Product search must be 100 characters or fewer.');
  const ebmEnabled = await moduleEntitlementService.hasModule(scopedCompanyId, 'fiscal.ebm');

  return prisma.$transaction(async (tx) => {
    const [products, productCategoryRows, menuCategories, menuItems, modifierGroups, modifierOptions, areas, variants, comboGroups, courses, restaurantRegisters] = await Promise.all([
      tx.product.findMany({
        where: {
          companyId: scopedCompanyId,
          isActive: true,
          isArchived: false,
          ...(search ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { sku: { contains: search, mode: 'insensitive' } },
            ],
          } : {}),
        },
        select: {
          id: true, name: true, sku: true, categoryId: true, sellingPrice: true, taxCode: true,
          taxRate: true, unit: true, customFields: true, isStockable: true,
        },
        orderBy: { name: 'asc' },
        take: 100,
      }),
      tx.category.findMany({
        where: { companyId: scopedCompanyId },
        select: { id: true, name: true, isActive: true },
        orderBy: { name: 'asc' },
      }),
      tx.restaurantMenuCategory.findMany({
        where: { companyId: scopedCompanyId },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      }),
      tx.restaurantMenuItem.findMany({
        where: { companyId: scopedCompanyId },
        orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
      }),
      tx.restaurantModifierGroup.findMany({
        where: { companyId: scopedCompanyId },
        orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      }),
      tx.restaurantModifierOption.findMany({
        where: { companyId: scopedCompanyId },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
      }),
      tx.restaurantFloorArea.findMany({
        where: { companyId: scopedCompanyId },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
      }),
      tx.restaurantMenuVariant.findMany({
        where: { companyId: scopedCompanyId },
        orderBy: [{ menuItemId: 'asc' }, { displayOrder: 'asc' }, { id: 'asc' }],
      }),
      tx.restaurantMenuComboGroup.findMany({
        where: { companyId: scopedCompanyId },
        orderBy: [{ menuItemId: 'asc' }, { displayOrder: 'asc' }, { id: 'asc' }],
      }),
      tx.restaurantCourse.findMany({
        where: { companyId: scopedCompanyId },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      }),
      tx.posRegister.findMany({
        where: { companyId: scopedCompanyId, isActive: true, systemTillType: 'restaurant' },
        select: { id: true, name: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
    ]);

    const menuItemIds = menuItems.map((item) => item.id);
    const favoriteRows = menuItemIds.length
      ? await tx.restaurantRegisterFavorite.findMany({
        where: { companyId: scopedCompanyId, menuItemId: { in: menuItemIds } },
        select: { registerId: true, menuItemId: true },
      })
      : [];
    const favoriteRegistersByMenuItemId = new Map();
    for (const favorite of favoriteRows) {
      const current = favoriteRegistersByMenuItemId.get(favorite.menuItemId) || [];
      current.push(favorite.registerId);
      favoriteRegistersByMenuItemId.set(favorite.menuItemId, current);
    }
    const now = new Date();
    const [recipeIngredients, promotions, company, inventorySettings, warehouses, modifierStockEffects, taxClasses, refusedTaxOverrideIssues, variantRecipeIngredients, comboOptions] = await Promise.all([
      menuItemIds.length
        ? tx.restaurantRecipeIngredient.findMany({
          where: { companyId: scopedCompanyId, menuItemId: { in: menuItemIds } },
          orderBy: [{ menuItemId: 'asc' }, { productId: 'asc' }],
        })
        : [],
      menuItemIds.length
        ? tx.restaurantHappyHourPromotion.findMany({
          where: { companyId: scopedCompanyId, menuItemId: { in: menuItemIds } },
          orderBy: [{ menuItemId: 'asc' }, { startMinute: 'asc' }, { id: 'asc' }],
        })
        : [],
      tx.company.findUnique({ where: { id: scopedCompanyId }, select: { timezone: true } }),
      tx.restaurantInventorySettings.findUnique({ where: { companyId: scopedCompanyId } }),
      tx.warehouse.findMany({
        where: { companyId: scopedCompanyId, isActive: true },
        select: { id: true, code: true, name: true, isDefault: true },
        orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
      }),
      modifierOptions.length
        ? tx.restaurantModifierStockEffect.findMany({
          where: { companyId: scopedCompanyId, modifierOptionId: { in: modifierOptions.map((option) => option.id) } },
          orderBy: [{ modifierOptionId: 'asc' }, { productId: 'asc' }, { effectType: 'asc' }],
        })
        : [],
      tx.taxRate.findMany({
        where: {
          companyId: scopedCompanyId,
          isActive: true,
          effectiveFrom: { lte: now },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
        },
        select: { id: true, name: true, code: true, ratePct: true },
        orderBy: [{ code: 'asc' }, { effectiveFrom: 'desc' }],
      }),
      tx.restaurantTaxOverrideIssue.findMany({
        where: { companyId: scopedCompanyId },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      variants.length
        ? tx.restaurantMenuVariantRecipeIngredient.findMany({
          where: { companyId: scopedCompanyId, variantId: { in: variants.map((variant) => variant.id) } },
          orderBy: [{ variantId: 'asc' }, { productId: 'asc' }],
        })
        : [],
      comboGroups.length
        ? tx.restaurantMenuComboOption.findMany({
          where: { companyId: scopedCompanyId, groupId: { in: comboGroups.map((group) => group.id) } },
          orderBy: [{ groupId: 'asc' }, { displayOrder: 'asc' }, { id: 'asc' }],
        })
        : [],
    ]);
    const stockProductIds = [...new Set([
      ...menuItems.map((item) => item.barStockProductId).filter(Boolean),
      ...recipeIngredients.map((ingredient) => ingredient.productId),
      ...variantRecipeIngredients.map((ingredient) => ingredient.productId),
      ...modifierStockEffects.map((effect) => effect.productId),
    ])];
    const menuProductIds = [...new Set([...menuItems.map((item) => item.productId), ...stockProductIds])];
    const [menuProducts, assignments, tables] = await Promise.all([
      menuProductIds.length
        ? tx.product.findMany({
          where: { companyId: scopedCompanyId, id: { in: menuProductIds } },
          select: {
            id: true, name: true, sku: true, categoryId: true, sellingPrice: true, taxCode: true,
            taxRate: true, unit: true, customFields: true, isStockable: true,
          },
        })
        : [],
      menuItemIds.length
        ? tx.restaurantMenuItemModifierGroup.findMany({
          where: { companyId: scopedCompanyId, menuItemId: { in: menuItemIds } },
          orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
        })
        : [],
      tx.restaurantTable.findMany({
        where: { companyId: scopedCompanyId },
        orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
      }),
    ]);

    const categoryNames = new Map(productCategoryRows.map((category) => [category.id, category.name]));
    const menuCategoriesById = new Map(menuCategories.map((category) => [category.id, category]));
    const categories = menuCategories.map((category) => ({
      id: category.id,
      name: category.name,
      sortOrder: category.displayOrder,
      isEnabled: category.isEnabled,
    }));
    const productsById = new Map(menuProducts.map((product) => [product.id, product]));
    const productsByIdForMenu = new Map(products.map((product) => [product.id, product]));
    const menuProductMap = new Map([...productsByIdForMenu, ...productsById]);
    const stockEffectsByOptionId = new Map();
    for (const effect of modifierStockEffects) {
      const product = productsById.get(effect.productId);
      if (!product) {
        throw setupError('RESTAURANT_SETUP_DATA_INCONSISTENT', 'A modifier stock effect refers to a product that is unavailable in this company.', 409);
      }
      const effects = stockEffectsByOptionId.get(effect.modifierOptionId) || [];
      effects.push({
        productId: effect.productId,
        productName: product.name,
        effectType: effect.effectType,
        quantity: String(effect.quantity),
        unitCode: effect.unitCode,
        unit: effect.unitCode === 'base' ? product.unit : (
          product.customFields?.purchaseUnits?.find((unit) => unit.code === effect.unitCode)?.label || effect.unitCode
        ),
      });
      stockEffectsByOptionId.set(effect.modifierOptionId, effects);
    }
    const recipesByMenuItemId = new Map();
    for (const ingredient of recipeIngredients) {
      const current = recipesByMenuItemId.get(ingredient.menuItemId) || [];
      const product = productsById.get(ingredient.productId);
      if (!product) {
        throw setupError('RESTAURANT_SETUP_DATA_INCONSISTENT', 'A recipe ingredient refers to a product that is unavailable in this company.', 409);
      }
      current.push({
        productId: ingredient.productId,
        productName: product.name,
        productSku: product.sku,
        quantity: String(ingredient.quantity),
        unitCode: ingredient.unitCode,
        unit: ingredient.unitCode === 'base' ? product.unit : (
          product.customFields?.purchaseUnits?.find((unit) => unit.code === ingredient.unitCode)?.label || ingredient.unitCode
        ),
      });
      recipesByMenuItemId.set(ingredient.menuItemId, current);
    }
    const variantRecipesById = new Map();
    for (const ingredient of variantRecipeIngredients) {
      const current = variantRecipesById.get(ingredient.variantId) || [];
      const product = productsById.get(ingredient.productId);
      if (!product) {
        throw setupError('RESTAURANT_SETUP_DATA_INCONSISTENT', 'A size variant recipe refers to a product that is unavailable in this company.', 409);
      }
      current.push({
        productId: ingredient.productId,
        productName: product.name,
        productSku: product.sku,
        quantity: String(ingredient.quantity),
        unitCode: ingredient.unitCode,
        unit: ingredient.unitCode === 'base' ? product.unit : (
          product.customFields?.purchaseUnits?.find((unit) => unit.code === ingredient.unitCode)?.label || ingredient.unitCode
        ),
      });
      variantRecipesById.set(ingredient.variantId, current);
    }
    const promotionsByMenuItemId = new Map();
    for (const promotion of promotions) {
      const current = promotionsByMenuItemId.get(promotion.menuItemId) || [];
      current.push({
        id: promotion.id,
        name: promotion.name,
        kind: promotion.kind,
        value: Number(promotion.value),
        weekdays: promotion.weekdays,
        startMinute: promotion.startMinute,
        endMinute: promotion.endMinute,
        startsAt: promotion.startsAt,
        endsAt: promotion.endsAt,
        isEnabled: promotion.isEnabled,
      });
      promotionsByMenuItemId.set(promotion.menuItemId, current);
    }
    const stockProductById = productsById;
    const groupsById = new Map(modifierGroups.map((group) => [
      group.id,
      toModifierGroup(group, modifierOptions, stockEffectsByOptionId),
    ]));
    const assignmentsByItemId = new Map();
    for (const assignment of assignments) {
      const group = groupsById.get(assignment.modifierGroupId);
      if (!group) continue;
      const current = assignmentsByItemId.get(assignment.menuItemId) || [];
      current.push({
        id: assignment.id,
        modifierGroupId: assignment.modifierGroupId,
        minSelections: group.minSelections,
        maxSelections: group.maxSelections,
        sortOrder: assignment.displayOrder,
        modifierGroup: group,
      });
      assignmentsByItemId.set(assignment.menuItemId, current);
    }
    const variantsByMenuItemId = new Map();
    for (const variant of variants) {
      const current = variantsByMenuItemId.get(variant.menuItemId) || [];
      current.push({
        id: variant.id,
        name: variant.name,
        price: String(variant.price),
        displayOrder: variant.displayOrder,
        isAvailable: variant.isAvailable,
        recipeIngredients: variantRecipesById.get(variant.id) || [],
      });
      variantsByMenuItemId.set(variant.menuItemId, current);
    }
    const comboOptionsByGroupId = new Map();
    for (const option of comboOptions) {
      const current = comboOptionsByGroupId.get(option.groupId) || [];
      current.push(option);
      comboOptionsByGroupId.set(option.groupId, current);
    }
    const comboGroupsByMenuItemId = new Map();
    for (const group of comboGroups) {
      const options = (comboOptionsByGroupId.get(group.id) || []).map((option) => {
        const component = menuItems.find((item) => item.id === option.componentMenuItemId);
        const componentProduct = component ? menuProductMap.get(component.productId) : null;
        if (!component || !componentProduct) {
          throw setupError('RESTAURANT_SETUP_DATA_INCONSISTENT', 'A combo choice refers to a menu item that is unavailable in this company.', 409);
        }
        return {
          id: option.id,
          menuItemId: component.id,
          quantity: String(option.quantity),
          displayOrder: option.displayOrder,
          menuItem: {
            id: component.id,
            productId: component.productId,
            name: component.menuName || componentProduct.name,
            stationId: component.station === 'none' ? null : component.station,
            prepTimeMinutes: component.prepTimeMinutes ?? null,
            isAvailable: component.isAvailable,
            variants: (variantsByMenuItemId.get(component.id) || []).filter((variant) => variant.isAvailable),
          },
        };
      });
      const current = comboGroupsByMenuItemId.get(group.menuItemId) || [];
      current.push({
        id: group.id,
        name: group.name,
        minSelections: group.minSelections,
        maxSelections: group.maxSelections,
        sortOrder: group.displayOrder,
        options,
      });
      comboGroupsByMenuItemId.set(group.menuItemId, current);
    }
    const tablesByAreaId = new Map();
    for (const table of tables) {
      const current = tablesByAreaId.get(table.areaId) || [];
      current.push({
        id: table.id,
        areaId: table.areaId,
        name: table.name,
        seats: table.capacity,
        sortOrder: table.displayOrder,
        state: table.state,
        guestCount: table.guestCount,
        mergedIntoTableId: table.mergedIntoTableId || null,
      });
      tablesByAreaId.set(table.areaId, current);
    }
    const taxClassesById = new Map(taxClasses.map((taxClass) => [taxClass.id, taxClass]));
    const menuItemDtos = menuItems.map((item) => {
      const product = menuProductMap.get(item.productId);
      if (!product) {
        throw setupError('RESTAURANT_SETUP_DATA_INCONSISTENT', 'A Restaurant menu item refers to a product that is unavailable in this company.', 409);
      }
      const menuCategory = menuCategoriesById.get(item.restaurantMenuCategoryId);
      if (!menuCategory) {
        throw setupError('RESTAURANT_SETUP_DATA_INCONSISTENT', 'A Restaurant menu item refers to a menu section that is unavailable in this company.', 409);
      }
      const station = DEFAULT_STATIONS.find((entry) => entry.id === item.station) || null;
      const stockProduct = item.barStockProductId ? stockProductById.get(item.barStockProductId) : null;
      let barServingVolume = item.barServingVolume == null ? null : Number(item.barServingVolume);
      let barServingUnit = item.barServingUnit || stockProduct?.unit || null;
      let bottleVolume = null;
      if (stockProduct && item.barPurchaseUnitCode) {
        try {
          bottleVolume = resolvePurchaseUnit(stockProduct, item.barPurchaseUnitCode).baseQuantity;
        } catch (error) {
          bottleVolume = null;
        }
      }
      if (barServingVolume == null && bottleVolume && Number(item.measuresPerBottle) > 0) {
        barServingVolume = bottleVolume / Number(item.measuresPerBottle);
      }
      const activePrice = resolveRestaurantMenuPrice({
        menuItem: item,
        product,
        promotions: promotionsByMenuItemId.get(item.id) || [],
        now,
        timeZone: company?.timezone || 'Africa/Kigali',
      });
      const resolvedTax = resolveRestaurantMenuTax({
        menuItem: item,
        product,
        taxClass: taxClassesById.get(item.restaurantTaxRateId),
        ebmEnabled,
      });
      return {
        id: item.id,
        productId: item.productId,
        favoriteRegisterIds: favoriteRegistersByMenuItemId.get(item.id) || [],
        menuCategoryId: menuCategory.id,
        stationId: item.station === 'none' ? null : item.station,
        prepTimeMinutes: item.prepTimeMinutes ?? null,
        sortOrder: item.displayOrder,
        isAvailable: item.isAvailable,
        serviceChargeExempt: item.serviceChargeExempt === true,
        isActive: true,
        menuName: item.menuName,
        menuDescription: item.menuDescription ?? null,
        restaurantPrice: item.restaurantPrice == null ? null : String(item.restaurantPrice),
        priceUsesProduct: activePrice.priceSource === 'product',
        restaurantTaxRateId: item.restaurantTaxRateId || null,
        taxCode: resolvedTax.taxCode,
        taxRate: resolvedTax.taxRate == null ? null : String(resolvedTax.taxRate),
        taxUsesProduct: resolvedTax.taxSource === 'product',
        taxOverrideStatus: resolvedTax.taxOverrideStatus,
        classification: item.classification || null,
        stockMode: item.stockMode || 'none',
        barMeasure: item.barStockProductId ? {
          stockProductId: item.barStockProductId,
          stockProductName: stockProduct?.name || '',
          purchaseUnitCode: item.barPurchaseUnitCode,
          servingVolume: barServingVolume,
          servingUnit: barServingUnit,
          bottleVolume,
          poursPerBottle: barServingVolume && bottleVolume
            ? Number((bottleVolume / barServingVolume).toFixed(4))
            : Number(item.measuresPerBottle) || null,
          measureName: item.measureName,
          needsSetup: !barServingVolume || !bottleVolume,
        } : (item.measureName || item.measuresPerBottle != null ? {
          stockProductId: null,
          stockProductName: '',
          purchaseUnitCode: null,
          servingVolume: null,
          servingUnit: null,
          bottleVolume: null,
          poursPerBottle: Number(item.measuresPerBottle) || null,
          measureName: item.measureName,
          needsSetup: true,
        } : null),
        recipeIngredients: recipesByMenuItemId.get(item.id) || [],
        promotions: promotionsByMenuItemId.get(item.id) || [],
        currentPrice: activePrice.currentPrice,
        activePromotion: activePrice.promotionSnapshot,
        product: toProduct(product, categoryNames),
        category: { id: menuCategory.id, name: menuCategory.name },
        station,
        modifierGroups: assignmentsByItemId.get(item.id) || [],
        variants: variantsByMenuItemId.get(item.id) || [],
        comboGroups: comboGroupsByMenuItemId.get(item.id) || [],
      };
    });

    return {
      products: [...new Map([...products, ...menuProducts].map((product) => [product.id, product])).values()]
        .map((product) => toProduct(product, categoryNames)),
      companyTimeZone: company?.timezone || 'Africa/Kigali',
      categories,
      productCategories: productCategoryRows,
      menuItems: menuItemDtos,
      restaurantRegisters,
      taxClasses,
      taxOverrideIssues: menuItemDtos.filter((item) => (
        item.taxOverrideStatus === 'mismatch' || item.taxOverrideStatus === 'unavailable'
      )),
      refusedTaxOverrideIssues: refusedTaxOverrideIssues.map((issue) => ({
        ...issue,
        productName: menuProductMap.get(issue.productId)?.name || 'Unavailable product',
      })),
      unclassifiedItems: menuItemDtos.filter((item) => !item.classification),
      modifierGroups: modifierGroups.map((group) => groupsById.get(group.id)),
      courses: courses.map((course) => ({
        id: course.id,
        name: course.name,
        sortOrder: course.displayOrder,
        isActive: course.isActive,
      })),
      inventorySettings: {
        recipeShortageMode: inventorySettings?.recipeShortageMode || 'block',
        unclassifiedItemMode: inventorySettings?.unclassifiedItemMode || 'warn',
        stationWarehouseOverrides: inventorySettings?.stationWarehouseOverrides || {},
      },
      warehouses,
      areas: areas.map((area) => ({
        id: area.id,
        name: area.name,
        sortOrder: area.displayOrder,
        isActive: area.isActive,
        tables: tablesByAreaId.get(area.id) || [],
      })),
      stations: DEFAULT_STATIONS,
    };
  });
}

async function createMenuCategory(companyId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const name = normalizeName(body?.name, 'Menu section name', 120);
  const displayOrder = normalizeSortOrder(body?.sortOrder);
  return auditedTransaction(scopedCompanyId, actor, 'menu_category.created', 'restaurant_menu_category', null, async (tx) => (
    tx.restaurantMenuCategory.create({
      data: {
        id: generateObjectId(),
        companyId: scopedCompanyId,
        name,
        isEnabled: true,
        displayOrder,
        gridColumns: 4,
      },
    })
  ));
}

async function updateMenuCategory(companyId, categoryIdValue, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const menuCategoryId = normalizeId(categoryIdValue, 'menu section');
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const data = {};
  if (Object.prototype.hasOwnProperty.call(source, 'name')) {
    data.name = normalizeName(source.name, 'Menu section name', 120);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'isEnabled')) {
    data.isEnabled = normalizeBoolean(source.isEnabled, 'Menu category status');
  }
  if (Object.prototype.hasOwnProperty.call(source, 'sortOrder')) {
    data.displayOrder = normalizeSortOrder(source.sortOrder);
  }
  if (!Object.keys(data).length) throw setupError('RESTAURANT_SETUP_INVALID', 'Provide at least one menu category change.');
  return auditedTransaction(scopedCompanyId, actor, 'menu_category.updated', 'restaurant_menu_category', menuCategoryId, async (tx) => {
    const current = await tx.restaurantMenuCategory.findFirst({ where: { companyId: scopedCompanyId, id: menuCategoryId } });
    if (!current) throw setupError('RESTAURANT_MENU_CATEGORY_NOT_FOUND', 'This Restaurant menu section was not found.', 404);
    return tx.restaurantMenuCategory.update({
      where: { companyId_id: { companyId: scopedCompanyId, id: current.id } },
      data,
    });
  });
}

async function bulkAssignCategoryClassification(companyId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const categoryId = normalizeId(body?.categoryId, 'product category');
  const classification = normalizeClassification(body?.classification);
  if (!classification) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Choose Goods or Service for the category assignment.');
  }
  return auditedTransaction(
    scopedCompanyId,
    actor,
    'menu_classification.bulk_assigned',
    'product_category',
    categoryId,
    async (tx) => {
      const category = await tx.category.findFirst({
        where: { id: categoryId, companyId: scopedCompanyId, isActive: true },
        select: { id: true },
      });
      if (!category) throw setupError('RESTAURANT_CATEGORY_NOT_FOUND', 'Choose an active product category belonging to this company.', 404);
      const products = await tx.product.findMany({
        where: { companyId: scopedCompanyId, categoryId, isActive: true, isArchived: false },
        select: { id: true },
      });
      if (!products.length) return { categoryId, classification, updatedCount: 0 };
      const result = await tx.restaurantMenuItem.updateMany({
        where: { companyId: scopedCompanyId, productId: { in: products.map((product) => product.id) } },
        data: { classification },
      });
      return { categoryId, classification, updatedCount: result.count };
    },
  );
}

async function createMenuItem(companyId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const productId = normalizeId(body?.productId, 'product');
  const menuCategoryId = normalizeId(body?.menuCategoryId, 'menu section');
  const station = normalizeStation(body?.stationId ?? body?.station);
  const prepTimeMinutes = normalizePrepTimeMinutes(body?.prepTimeMinutes);
  const displayOrder = normalizeSortOrder(body?.sortOrder ?? body?.displayOrder);
  const serviceChargeExempt = normalizeBoolean(body?.serviceChargeExempt, 'Service-charge exemption', false);
  const stockMode = normalizeStockMode(body?.stockMode);
  const restaurantPrice = normalizeRestaurantPrice(body?.restaurantPrice);
  const restaurantTaxRateId = normalizeRestaurantTaxRateId(body?.restaurantTaxRateId);
  const classification = normalizeClassification(body?.classification);
  const menuName = normalizeOptionalMenuText(body?.menuName, 'Menu name', 180);
  const menuDescription = normalizeOptionalMenuText(body?.menuDescription, 'Menu description', 1000);
  const assignments = body?.modifierGroups ?? [];
  const variants = normalizeVariants(body?.variants ?? []);
  const comboGroups = normalizeComboGroups(body?.comboGroups ?? []);
  const recipeIngredients = Object.prototype.hasOwnProperty.call(body || {}, 'recipeIngredients')
    ? normalizeRecipeIngredients(body.recipeIngredients)
    : [];
  if ((stockMode === 'recipe') !== (recipeIngredients.length > 0)) {
    throw setupError('RESTAURANT_RECIPE_CONFIGURATION_REQUIRED', 'Recipe stock mode requires at least one recipe ingredient, and recipe ingredients require recipe stock mode.');
  }
  try {
    return await auditedTransaction(scopedCompanyId, actor, 'menu_item.created', 'restaurant_menu_item', null, async (tx) => {
      await validateProduct(tx, scopedCompanyId, productId);
      await validateMenuCategory(tx, scopedCompanyId, menuCategoryId);
      if (restaurantTaxRateId) {
        const ebmEnabled = await moduleEntitlementService.hasModule(scopedCompanyId, 'fiscal.ebm');
        await validateRestaurantTaxOverride(tx, scopedCompanyId, productId, restaurantTaxRateId, ebmEnabled);
      }
      const barMeasure = Object.prototype.hasOwnProperty.call(body || {}, 'barMeasure')
        ? await normalizeBarMeasure(tx, scopedCompanyId, body.barMeasure)
        : {};
      if (comboGroups.length && (
        stockMode !== 'none' || recipeIngredients.length || Boolean(barMeasure.barStockProductId)
      )) {
        throw setupError('RESTAURANT_COMBO_INVALID', 'A combo parent uses its component recipes; disable direct stock tracking on the combo item.');
      }
      const menuItem = await tx.restaurantMenuItem.create({
        data: {
          id: generateObjectId(),
          companyId: scopedCompanyId,
          productId,
          restaurantMenuCategoryId: menuCategoryId,
          restaurantPrice,
          restaurantTaxRateId,
          classification,
          menuName,
          menuDescription,
          station,
          prepTimeMinutes,
          stockMode,
          isAvailable: true,
          displayOrder,
          serviceChargeExempt,
          ...barMeasure,
        },
      });
      await saveMenuVariants(
        tx,
        scopedCompanyId,
        menuItem.id,
        variants,
        stockMode,
        Boolean(barMeasure.barStockProductId),
      );
      await replaceModifierAssignments(tx, scopedCompanyId, menuItem.id, assignments);
      await saveComboGroups(tx, scopedCompanyId, menuItem.id, comboGroups);
      if (Object.prototype.hasOwnProperty.call(body || {}, 'recipeIngredients')) {
        await saveRecipeIngredients(tx, scopedCompanyId, menuItem.id, body.recipeIngredients);
      }
      if (Object.prototype.hasOwnProperty.call(body || {}, 'promotions')) {
        await saveMenuPromotions(tx, scopedCompanyId, menuItem.id, body.promotions);
      }
      return menuItem;
    });
  } catch (error) {
    if (error.code === 'RESTAURANT_TAX_OVERRIDE_EBM_MISMATCH') {
      await recordRefusedTaxOverride(scopedCompanyId, null, restaurantTaxRateId, error);
    }
    throw error;
  }
}

async function updateMenuItem(companyId, menuItemId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const id = normalizeId(menuItemId, 'menu item');
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const data = {};
  if (Object.prototype.hasOwnProperty.call(source, 'stationId') || Object.prototype.hasOwnProperty.call(source, 'station')) {
    data.station = normalizeStation(source.stationId ?? source.station);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'prepTimeMinutes')) {
    data.prepTimeMinutes = normalizePrepTimeMinutes(source.prepTimeMinutes);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'sortOrder') || Object.prototype.hasOwnProperty.call(source, 'displayOrder')) {
    data.displayOrder = normalizeSortOrder(source.sortOrder ?? source.displayOrder);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'isAvailable')) {
    data.isAvailable = normalizeBoolean(source.isAvailable, 'Menu item availability');
  }
  if (Object.prototype.hasOwnProperty.call(source, 'serviceChargeExempt')) {
    data.serviceChargeExempt = normalizeBoolean(source.serviceChargeExempt, 'Service-charge exemption');
  }
  if (Object.prototype.hasOwnProperty.call(source, 'restaurantPrice')) {
    data.restaurantPrice = normalizeRestaurantPrice(source.restaurantPrice);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'restaurantTaxRateId')) {
    data.restaurantTaxRateId = normalizeRestaurantTaxRateId(source.restaurantTaxRateId);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'classification')) {
    data.classification = normalizeClassification(source.classification);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'menuCategoryId')) {
    data.restaurantMenuCategoryId = normalizeId(source.menuCategoryId, 'menu section');
  }
  if (Object.prototype.hasOwnProperty.call(source, 'stockMode')) {
    data.stockMode = normalizeStockMode(source.stockMode);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'menuName')) {
    data.menuName = normalizeOptionalMenuText(source.menuName, 'Menu name', 180);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'menuDescription')) {
    data.menuDescription = normalizeOptionalMenuText(source.menuDescription, 'Menu description', 1000);
  }
  const hasModifierGroups = Object.prototype.hasOwnProperty.call(source, 'modifierGroups');
  const hasVariants = Object.prototype.hasOwnProperty.call(source, 'variants');
  const hasComboGroups = Object.prototype.hasOwnProperty.call(source, 'comboGroups');
  const hasBarMeasure = Object.prototype.hasOwnProperty.call(source, 'barMeasure');
  const hasRecipeIngredients = Object.prototype.hasOwnProperty.call(source, 'recipeIngredients');
  const hasPromotions = Object.prototype.hasOwnProperty.call(source, 'promotions');
  const hasFavoriteRegisters = Object.prototype.hasOwnProperty.call(source, 'favoriteRegisterIds');
  let favoriteRegisterIds = [];
  if (hasFavoriteRegisters) {
    if (!Array.isArray(source.favoriteRegisterIds) || source.favoriteRegisterIds.length > 100) {
      throw setupError('RESTAURANT_FAVORITE_REGISTERS_INVALID', 'Choose up to 100 Restaurant registers for this favorite item.');
    }
    favoriteRegisterIds = [...new Set(source.favoriteRegisterIds.map((registerId) => normalizeId(registerId, 'Restaurant register')))];
  }
  if (!Object.keys(data).length && !hasModifierGroups && !hasVariants && !hasComboGroups
    && !hasBarMeasure && !hasRecipeIngredients && !hasPromotions && !hasFavoriteRegisters) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Provide at least one menu item change.');
  }
  try {
    return await auditedTransaction(scopedCompanyId, actor, 'menu_item.updated', 'restaurant_menu_item', id, async (tx) => {
    const current = await findOwned(tx, 'restaurantMenuItem', scopedCompanyId, id, 'Menu item');
    if (hasFavoriteRegisters) {
      if (favoriteRegisterIds.length && current.station !== 'bar') {
        throw setupError('RESTAURANT_FAVORITE_ITEM_NOT_BAR', 'Only menu items routed to the Bar can be added to bar favorites.', 400);
      }
      const registers = favoriteRegisterIds.length
        ? await tx.posRegister.findMany({
          where: {
            companyId: scopedCompanyId,
            id: { in: favoriteRegisterIds },
            isActive: true,
            systemTillType: 'restaurant',
          },
          select: { id: true },
        })
        : [];
      if (registers.length !== favoriteRegisterIds.length) {
        throw setupError('RESTAURANT_FAVORITE_REGISTERS_INVALID', 'Favorites can be assigned only to active Restaurant registers in this company.', 400);
      }
      await tx.restaurantRegisterFavorite.deleteMany({
        where: { companyId: scopedCompanyId, menuItemId: id },
      });
      if (favoriteRegisterIds.length) {
        await tx.restaurantRegisterFavorite.createMany({
          data: favoriteRegisterIds.map((registerId) => ({
            id: generateObjectId(),
            companyId: scopedCompanyId,
            registerId,
            menuItemId: id,
            createdById: actor?.userId || null,
          })),
        });
      }
    }
    if (data.restaurantMenuCategoryId && data.restaurantMenuCategoryId !== current.restaurantMenuCategoryId) {
      await validateMenuCategory(tx, scopedCompanyId, data.restaurantMenuCategoryId);
    }
    if (Object.prototype.hasOwnProperty.call(source, 'restaurantTaxRateId')
      && data.restaurantTaxRateId
      && data.restaurantTaxRateId !== current.restaurantTaxRateId) {
      const ebmEnabled = await moduleEntitlementService.hasModule(scopedCompanyId, 'fiscal.ebm');
      await validateRestaurantTaxOverride(tx, scopedCompanyId, current.productId, data.restaurantTaxRateId, ebmEnabled);
    }
    const targetStockMode = data.stockMode || current.stockMode || 'none';
    const recipeCount = hasRecipeIngredients
      ? normalizeRecipeIngredients(source.recipeIngredients).length
      : await tx.restaurantRecipeIngredient.count({
        where: { companyId: scopedCompanyId, menuItemId: id },
      });
    if ((targetStockMode === 'recipe') !== (recipeCount > 0)) {
      throw setupError('RESTAURANT_RECIPE_CONFIGURATION_REQUIRED', 'Recipe stock mode requires at least one recipe ingredient, and recipe ingredients require recipe stock mode.');
    }
    if (hasBarMeasure) Object.assign(data, await normalizeBarMeasure(tx, scopedCompanyId, source.barMeasure));
    const comboGroupCount = hasComboGroups
      ? normalizeComboGroups(source.comboGroups).length
      : await tx.restaurantMenuComboGroup.count({ where: { companyId: scopedCompanyId, menuItemId: id } });
    const hasTargetBarMeasure = hasBarMeasure
      ? Boolean(data.barStockProductId)
      : Boolean(current.barStockProductId);
    if (comboGroupCount && (
      targetStockMode !== 'none' || recipeCount > 0 || hasTargetBarMeasure
    )) {
      throw setupError('RESTAURANT_COMBO_INVALID', 'A combo parent uses its component recipes; disable direct stock tracking on the combo item.');
    }
    if (hasVariants) {
      await saveMenuVariants(
        tx,
        scopedCompanyId,
        id,
        normalizeVariants(source.variants),
        targetStockMode,
        hasBarMeasure ? Boolean(data.barStockProductId) : Boolean(current.barStockProductId),
      );
    }
    const updated = Object.keys(data).length
      ? await tx.restaurantMenuItem.update({
        where: { companyId_id: { companyId: scopedCompanyId, id } },
        data,
      })
      : current;
    if (hasModifierGroups) await replaceModifierAssignments(tx, scopedCompanyId, id, source.modifierGroups);
    if (hasComboGroups) {
      await saveComboGroups(tx, scopedCompanyId, id, normalizeComboGroups(source.comboGroups));
    }
    if (hasRecipeIngredients) await saveRecipeIngredients(tx, scopedCompanyId, id, source.recipeIngredients);
    if (hasPromotions) await saveMenuPromotions(tx, scopedCompanyId, id, source.promotions);
    return updated;
    });
  } catch (error) {
    if (error.code === 'RESTAURANT_TAX_OVERRIDE_EBM_MISMATCH') {
      await recordRefusedTaxOverride(scopedCompanyId, id, data.restaurantTaxRateId, error);
    }
    throw error;
  }
}

async function createCourse(companyId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const name = normalizeName(source.name, 'Course name', 80);
  const displayOrder = normalizeSortOrder(source.sortOrder);
  return auditedTransaction(scopedCompanyId, actor, 'course.created', 'restaurant_course', null, async (tx) => (
    tx.restaurantCourse.create({
      data: {
        id: generateObjectId(),
        companyId: scopedCompanyId,
        name,
        displayOrder,
        isActive: true,
      },
    })
  ));
}

async function updateCourse(companyId, courseIdValue, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const id = normalizeId(courseIdValue, 'course');
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const data = {};
  if (Object.prototype.hasOwnProperty.call(source, 'name')) {
    data.name = normalizeName(source.name, 'Course name', 80);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'sortOrder')) {
    data.displayOrder = normalizeSortOrder(source.sortOrder);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'isActive')) {
    data.isActive = normalizeBoolean(source.isActive, 'Course availability');
  }
  if (!Object.keys(data).length) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Provide at least one course change.');
  }
  return auditedTransaction(scopedCompanyId, actor, 'course.updated', 'restaurant_course', id, async (tx) => {
    const course = await tx.restaurantCourse.findFirst({ where: { id, companyId: scopedCompanyId } });
    if (!course) throw setupError('RESTAURANT_SETUP_NOT_FOUND', 'The course was not found for this company.', 404);
    return tx.restaurantCourse.update({ where: { id }, data });
  });
}

async function updateInventorySettings(companyId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const mode = source.recipeShortageMode === undefined
    ? undefined
    : String(source.recipeShortageMode).trim().toLowerCase();
  if (mode !== undefined && !['warn', 'require_manager', 'block'].includes(mode)) {
    throw setupError('RESTAURANT_INVENTORY_SETTINGS_INVALID', 'Choose warn, manager approval, or block for recipe stock shortages.');
  }
  const unclassifiedMode = source.unclassifiedItemMode === undefined
    ? undefined
    : String(source.unclassifiedItemMode).trim().toLowerCase();
  if (unclassifiedMode !== undefined && !['warn', 'block'].includes(unclassifiedMode)) {
    throw setupError('RESTAURANT_INVENTORY_SETTINGS_INVALID', 'Choose warn or block for menu items without a goods/service classification.');
  }
  const hasOverrides = Object.prototype.hasOwnProperty.call(source, 'stationWarehouseOverrides');
  let overrides;
  if (hasOverrides) {
    const raw = source.stationWarehouseOverrides;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || Object.keys(raw).some((station) => !['kitchen', 'bar', 'grill'].includes(station))) {
      throw setupError('RESTAURANT_INVENTORY_SETTINGS_INVALID', 'Warehouse overrides may be set only for Kitchen, Bar, and Grill.');
    }
    overrides = {};
    for (const [station, value] of Object.entries(raw)) {
      if (value == null || value === '') continue;
      overrides[station] = normalizeId(value, `${station} warehouse`);
    }
  }
  if (mode === undefined && unclassifiedMode === undefined && !hasOverrides) {
    throw setupError('RESTAURANT_INVENTORY_SETTINGS_INVALID', 'Provide a shortage mode, classification policy, or station warehouse override.');
  }
  return auditedTransaction(
    scopedCompanyId,
    actor,
    'inventory_settings.updated',
    'restaurant_inventory_settings',
    scopedCompanyId,
    async (tx) => {
      if (overrides && Object.keys(overrides).length) {
        const found = await tx.warehouse.findMany({
          where: { companyId: scopedCompanyId, id: { in: Object.values(overrides) }, isActive: true },
          select: { id: true },
        });
        if (found.length !== new Set(Object.values(overrides)).size) {
          throw setupError('RESTAURANT_INVENTORY_WAREHOUSE_INVALID', 'Choose active warehouses belonging to this company.', 404);
        }
      }
      const current = await tx.restaurantInventorySettings.findUnique({ where: { companyId: scopedCompanyId } });
      return tx.restaurantInventorySettings.upsert({
        where: { companyId: scopedCompanyId },
        create: {
          companyId: scopedCompanyId,
          recipeShortageMode: mode || 'block',
          unclassifiedItemMode: unclassifiedMode || 'warn',
          stationWarehouseOverrides: overrides || {},
          updatedById: actor?.userId || null,
        },
        update: {
          ...(mode !== undefined ? { recipeShortageMode: mode } : {}),
          ...(unclassifiedMode !== undefined ? { unclassifiedItemMode: unclassifiedMode } : {}),
          ...(overrides ? { stationWarehouseOverrides: overrides } : {}),
          updatedById: actor?.userId || null,
        },
      }).then((updated) => ({
        ...updated,
        recipeShortageMode: mode ?? current?.recipeShortageMode ?? updated.recipeShortageMode,
        unclassifiedItemMode: unclassifiedMode ?? current?.unclassifiedItemMode ?? updated.unclassifiedItemMode,
        stationWarehouseOverrides: overrides ?? current?.stationWarehouseOverrides ?? updated.stationWarehouseOverrides,
      }));
    },
  );
}

async function createModifierGroup(companyId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const name = normalizeName(body?.name, 'Modifier group name', 120);
  const options = normalizeOptions(body?.options);
  const activeOptions = options.filter((option) => option.isAvailable);
  if (!activeOptions.length) throw setupError('RESTAURANT_SETUP_INVALID', 'A modifier group needs at least one available choice.');
  const rules = normalizeGroupRules(body || {}, activeOptions.length);
  return auditedTransaction(scopedCompanyId, actor, 'modifier_group.created', 'restaurant_modifier_group', null, async (tx) => {
    const group = await tx.restaurantModifierGroup.create({
      data: {
        id: generateObjectId(),
        companyId: scopedCompanyId,
        name,
        ...rules,
        isActive: true,
      },
    });
    for (const option of options) {
      const optionId = generateObjectId();
      await tx.restaurantModifierOption.create({
        data: {
          id: optionId,
          companyId: scopedCompanyId,
          groupId: group.id,
          name: option.name,
          priceAdjustment: option.priceAdjustment,
          isAvailable: option.isAvailable,
          displayOrder: option.displayOrder,
        },
      });
      await saveModifierStockEffects(tx, scopedCompanyId, optionId, option.stockEffects);
    }
    return group;
  });
}

async function updateModifierGroup(companyId, groupId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const id = normalizeId(groupId, 'modifier group');
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const name = normalizeName(source.name, 'Modifier group name', 120);
  const options = normalizeOptions(source.options);
  const activeOptions = options.filter((option) => option.isAvailable);
  if (!activeOptions.length) throw setupError('RESTAURANT_SETUP_INVALID', 'A modifier group needs at least one available choice.');
  const rules = normalizeGroupRules(source, activeOptions.length);
  return auditedTransaction(scopedCompanyId, actor, 'modifier_group.updated', 'restaurant_modifier_group', id, async (tx) => {
    const current = await findOwned(tx, 'restaurantModifierGroup', scopedCompanyId, id, 'Modifier group');
    const isActive = normalizeBoolean(source.isActive, 'Modifier group status', current.isActive);
    const assignedItems = await tx.restaurantMenuItemModifierGroup.count({
      where: { companyId: scopedCompanyId, modifierGroupId: id },
    });
    if (!isActive && assignedItems) {
      throw setupError('RESTAURANT_MODIFIER_GROUP_IN_USE', 'Remove this modifier group from menu items before archiving it.', 409);
    }
    const currentOptions = await tx.restaurantModifierOption.findMany({
      where: { companyId: scopedCompanyId, groupId: id },
      select: { id: true },
    });
    const currentIds = new Set(currentOptions.map((option) => option.id));
    const submittedIds = new Set(options.filter((option) => option.id).map((option) => option.id));
    if ([...submittedIds].some((optionId) => !currentIds.has(optionId))) {
      throw setupError('RESTAURANT_MODIFIER_OPTION_NOT_FOUND', 'A modifier choice does not belong to this group.', 404);
    }
    await tx.restaurantModifierGroup.update({
      where: { companyId_id: { companyId: scopedCompanyId, id } },
      data: { name, ...rules, isActive },
    });
    for (const option of options) {
      if (option.id) {
        await tx.restaurantModifierOption.update({
          where: { companyId_id: { companyId: scopedCompanyId, id: option.id } },
          data: {
            name: option.name,
            priceAdjustment: option.priceAdjustment,
            displayOrder: option.displayOrder,
            isAvailable: option.isAvailable,
          },
        });
        await saveModifierStockEffects(tx, scopedCompanyId, option.id, option.stockEffects);
      } else {
        const optionId = generateObjectId();
        await tx.restaurantModifierOption.create({
          data: {
            id: optionId,
            companyId: scopedCompanyId,
            groupId: id,
            name: option.name,
            priceAdjustment: option.priceAdjustment,
            displayOrder: option.displayOrder,
            isAvailable: option.isAvailable,
          },
        });
        await saveModifierStockEffects(tx, scopedCompanyId, optionId, option.stockEffects);
      }
    }
    const removedIds = [...currentIds].filter((optionId) => !submittedIds.has(optionId));
    if (removedIds.length) {
      await tx.restaurantModifierOption.updateMany({
        where: { companyId: scopedCompanyId, groupId: id, id: { in: removedIds } },
        data: { isAvailable: false },
      });
    }
    return tx.restaurantModifierGroup.findFirst({ where: { id, companyId: scopedCompanyId } });
  });
}

async function createFloorArea(companyId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const name = normalizeName(body?.name, 'Area name', 80);
  const displayOrder = normalizeSortOrder(body?.sortOrder);
  return auditedTransaction(scopedCompanyId, actor, 'floor_area.created', 'restaurant_floor_area', null, async (tx) => (
    tx.restaurantFloorArea.create({
      data: { id: generateObjectId(), companyId: scopedCompanyId, name, displayOrder, isActive: true },
    })
  ));
}

async function updateFloorArea(companyId, areaId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const id = normalizeId(areaId, 'floor area');
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const data = {};
  if (Object.prototype.hasOwnProperty.call(source, 'name')) data.name = normalizeName(source.name, 'Area name', 80);
  if (Object.prototype.hasOwnProperty.call(source, 'sortOrder')) data.displayOrder = normalizeSortOrder(source.sortOrder);
  if (Object.prototype.hasOwnProperty.call(source, 'isActive')) data.isActive = normalizeBoolean(source.isActive, 'Area status');
  if (!Object.keys(data).length) throw setupError('RESTAURANT_SETUP_INVALID', 'Provide at least one floor area change.');
  return auditedTransaction(scopedCompanyId, actor, 'floor_area.updated', 'restaurant_floor_area', id, async (tx) => {
    await findOwned(tx, 'restaurantFloorArea', scopedCompanyId, id, 'Floor area');
    if (data.isActive === false) {
      const busyTables = await tx.restaurantTable.count({
        where: { companyId: scopedCompanyId, areaId: id, state: { not: 'free' } },
      });
      if (busyTables) throw setupError('RESTAURANT_AREA_IN_USE', 'Move or clear occupied tables before archiving this area.', 409);
    }
    return tx.restaurantFloorArea.update({
      where: { companyId_id: { companyId: scopedCompanyId, id } },
      data,
    });
  });
}

function normalizeSeats(value, fallback = 2) {
  const seats = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(seats) || seats < 1 || seats > 100) {
    throw setupError('RESTAURANT_SETUP_INVALID', 'Table capacity must be a whole number between 1 and 100.');
  }
  return seats;
}

async function createTable(companyId, areaId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const scopedAreaId = normalizeId(areaId, 'floor area');
  const name = normalizeName(body?.name, 'Table name', 40);
  const capacity = normalizeSeats(body?.seats ?? body?.capacity);
  const displayOrder = normalizeSortOrder(body?.sortOrder);
  return auditedTransaction(scopedCompanyId, actor, 'table.created', 'restaurant_table', null, async (tx) => {
    const area = await tx.restaurantFloorArea.findFirst({
      where: { id: scopedAreaId, companyId: scopedCompanyId, isActive: true },
      select: { id: true },
    });
    if (!area) throw setupError('RESTAURANT_AREA_NOT_FOUND', 'Choose an active floor area belonging to this company.', 404);
    return tx.restaurantTable.create({
      data: {
        id: generateObjectId(),
        companyId: scopedCompanyId,
        areaId: scopedAreaId,
        name,
        capacity,
        displayOrder,
        state: 'free',
        guestCount: 0,
        version: 1,
      },
    });
  });
}

async function updateTable(companyId, tableId, body, actor) {
  const scopedCompanyId = requireCompany(companyId);
  const id = normalizeId(tableId, 'table');
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const data = {};
  if (Object.prototype.hasOwnProperty.call(source, 'name')) data.name = normalizeName(source.name, 'Table name', 40);
  if (Object.prototype.hasOwnProperty.call(source, 'seats') || Object.prototype.hasOwnProperty.call(source, 'capacity')) {
    data.capacity = normalizeSeats(source.seats ?? source.capacity);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'sortOrder')) data.displayOrder = normalizeSortOrder(source.sortOrder);
  if (Object.prototype.hasOwnProperty.call(source, 'areaId')) data.areaId = normalizeId(source.areaId, 'floor area');
  if (!Object.keys(data).length) throw setupError('RESTAURANT_SETUP_INVALID', 'Provide at least one table change.');
  return auditedTransaction(scopedCompanyId, actor, 'table.updated', 'restaurant_table', id, async (tx) => {
    const current = await findOwned(tx, 'restaurantTable', scopedCompanyId, id, 'Table');
    const identityChanged = ['name', 'capacity', 'areaId'].some((key) => Object.prototype.hasOwnProperty.call(data, key));
    if (identityChanged && (current.state !== 'free' || current.guestCount > 0 || current.mergedIntoTableId)) {
      throw setupError('RESTAURANT_TABLE_IN_USE', 'Only a free table can be renamed, moved, or resized.', 409);
    }
    if (data.areaId) {
      const area = await tx.restaurantFloorArea.findFirst({
        where: { id: data.areaId, companyId: scopedCompanyId, isActive: true },
        select: { id: true },
      });
      if (!area) throw setupError('RESTAURANT_AREA_NOT_FOUND', 'Choose an active floor area belonging to this company.', 404);
    }
    return tx.restaurantTable.update({
      where: { companyId_id: { companyId: scopedCompanyId, id } },
      data: { ...data, version: { increment: 1 } },
    });
  });
}

function createActor(req) {
  return {
    userId: String(req.user?.id || req.user?._id || ''),
    ip: requestIp(req),
  };
}

module.exports = {
  DEFAULT_STATIONS,
  assertRestaurantConfigured,
  bulkAssignCategoryClassification,
  createActor,
  createCourse,
  createFloorArea,
  createMenuCategory,
  createMenuItem,
  createModifierGroup,
  createTable,
  getSetup,
  setupError,
  updateFloorArea,
  updateMenuCategory,
  updateMenuItem,
  updateModifierGroup,
  updateCourse,
  updateInventorySettings,
  updateTable,
};
