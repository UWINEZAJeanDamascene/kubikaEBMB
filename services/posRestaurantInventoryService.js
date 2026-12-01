'use strict';

const { generateObjectId } = require('../utils/objectId');
const { resolvePurchaseUnit, toBaseQuantity } = require('../utils/purchaseUnitRules');

const ID_PATTERN = /^[a-f\d]{24}$/i;

function inventoryError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

function decimal(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw inventoryError('RESTAURANT_RECIPE_INVALID', 'A recipe quantity is invalid.', 400);
  return parsed;
}

function roundedCost(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw inventoryError('RESTAURANT_STOCK_COST_INVALID', 'A stock cost is invalid.', 409);
  return Number(parsed.toFixed(4));
}

function currentUnitCost(level, product) {
  const parsed = Number(level.avgCost || product.averageCost || 0);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw inventoryError('RESTAURANT_STOCK_COST_INVALID', `The average stock cost for ${product.name} is invalid.`, 409);
  }
  return Number(parsed.toFixed(6));
}

function committedUnitCost(commitment, level, product) {
  if (commitment.unitCost == null) return currentUnitCost(level, product);
  const parsed = Number(commitment.unitCost);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw inventoryError('RESTAURANT_STOCK_COST_INVALID', `The saved stock cost for ${product.name} is invalid.`, 409);
  }
  return Number(parsed.toFixed(6));
}

function toStockQuantity(quantity, unit, errorCode = 'RESTAURANT_RECIPE_UNIT_INVALID') {
  try {
    return toBaseQuantity(quantity, unit);
  } catch (error) {
    throw inventoryError(errorCode, error.message, 400);
  }
}

async function lockStockLevel(tx, companyId, productId, warehouseId) {
  await tx.stockLevel.upsert({
    where: { companyId_productId_warehouseId: { companyId, productId, warehouseId } },
    create: {
      id: generateObjectId(),
      companyId,
      productId,
      warehouseId,
      qtyOnHand: 0,
      qtyReserved: 0,
      qtyOnOrder: 0,
      avgCost: 0,
      totalValue: 0,
    },
    update: {},
  });
  await tx.$queryRawUnsafe(
    'SELECT id FROM stock_levels WHERE company_id = $1 AND product_id = $2 AND warehouse_id = $3 FOR UPDATE',
    companyId,
    productId,
    warehouseId,
  );
  const level = await tx.stockLevel.findUnique({
    where: { companyId_productId_warehouseId: { companyId, productId, warehouseId } },
  });
  if (!level) throw inventoryError('RESTAURANT_STOCK_LEVEL_MISSING', 'The stock level could not be locked. Refresh and retry.');
  return level;
}

function groupComponents(components) {
  const grouped = new Map();
  for (const component of components) {
    const key = `${component.orderItemId}:${component.productId}:${component.warehouseId}:${component.sourceType}`;
    const current = grouped.get(key);
    if (current) {
      current.quantity += component.quantity;
      current.servingCount += component.servingCount || 0;
    }
    else grouped.set(key, { ...component });
  }
  return [...grouped.values()];
}

async function getMenuStockAvailability(db, {
  companyId,
  registerId,
  menuItems,
  inventorySettings,
}) {
  const trackedItems = menuItems.filter((item) => item.classification !== 'service' && (
    item.stockMode === 'recipe'
    || item.stockMode === 'goods'
    || Boolean(item.barMeasure)
    || (item.classification === 'goods' && item.stockMode === 'none')
  ));
  const statusByItemId = new Map(menuItems.map((item) => [item.id, {
    status: 'not_tracked',
    blocksOrder: false,
  }]));
  if (!trackedItems.length) {
    return menuItems.map((item) => ({
      ...item,
      stockAvailability: statusByItemId.get(item.id),
    }));
  }

  const recipeItemIds = trackedItems
    .filter((item) => item.stockMode === 'recipe')
    .map((item) => item.id);
  const recipeIngredients = recipeItemIds.length
    ? trackedItems.flatMap((item) => item.stockMode === 'recipe'
      ? (Array.isArray(item.recipeIngredients) ? item.recipeIngredients : [])
        .map((ingredient) => ({ ...ingredient, menuItemId: item.id }))
      : [])
    : [];
  const productIds = [...new Set([
    ...trackedItems.map((item) => (
      item.stockMode === 'goods'
        || (item.classification === 'goods' && item.stockMode === 'none')
        ? item.productId
        : null
    )),
    ...recipeIngredients.map((ingredient) => ingredient.productId),
    ...trackedItems.map((item) => item.barMeasure?.stockProductId),
  ].filter(Boolean))];
  const validRegisterId = ID_PATTERN.test(String(registerId || ''));
  const [register, products] = await Promise.all([
    validRegisterId
      ? db.posRegister.findFirst({
        where: { id: registerId, companyId },
        select: { branchId: true },
      })
      : null,
    productIds.length
      ? db.product.findMany({
        where: { companyId, id: { in: productIds }, isActive: true, isArchived: false },
        select: { id: true, name: true, unit: true, customFields: true, isStockable: true },
      })
      : [],
  ]);
  const productsById = new Map(products.map((product) => [product.id, product]));
  const warehouseOverrides = inventorySettings?.stationWarehouseOverrides
    && typeof inventorySettings.stationWarehouseOverrides === 'object'
    && !Array.isArray(inventorySettings.stationWarehouseOverrides)
    ? inventorySettings.stationWarehouseOverrides
    : {};
  const requirementsByItemId = new Map();
  const levelKeys = new Set();
  const shortageMode = inventorySettings?.recipeShortageMode || 'block';

  const addRequirement = (itemId, productId, warehouseId, quantity, hardBlock) => {
    const key = `${productId}:${warehouseId}`;
    const requirements = requirementsByItemId.get(itemId) || [];
    const existing = requirements.find((requirement) => requirement.key === key);
    if (existing) {
      existing.quantity = Number((existing.quantity + quantity).toFixed(6));
      existing.hardBlock = existing.hardBlock || hardBlock;
    } else {
      requirements.push({ key, productId, warehouseId, quantity, hardBlock });
    }
    requirementsByItemId.set(itemId, requirements);
    levelKeys.add(key);
  };

  for (const item of trackedItems) {
    const warehouseId = String(warehouseOverrides[item.stationId || ''] || register?.branchId || '');
    if (!ID_PATTERN.test(warehouseId)) {
      statusByItemId.set(item.id, {
        status: 'setup_required',
        blocksOrder: true,
        reason: 'Assign an active stock warehouse to the register or preparation station.',
      });
      continue;
    }
    let setupRequired = false;
    let setupReason = null;
    if (item.stockMode === 'recipe') {
      const ingredients = Array.isArray(item.recipeIngredients) ? item.recipeIngredients : [];
      if (!ingredients.length) {
        setupRequired = true;
        setupReason = 'Add at least one valid recipe ingredient.';
      }
      for (const ingredient of ingredients) {
        const product = productsById.get(ingredient.productId);
        if (!product || product.isStockable === false) {
          setupRequired = true;
          setupReason = 'The recipe contains an inactive or non-stockable ingredient.';
          break;
        }
        try {
          const unit = resolvePurchaseUnit(product, ingredient.unitCode);
          const quantity = toStockQuantity(decimal(ingredient.quantity), unit);
          addRequirement(item.id, product.id, warehouseId, quantity, false);
        } catch (error) {
          setupRequired = true;
          setupReason = error.message;
          break;
        }
      }
    }
    if (item.barMeasure) {
      const product = productsById.get(item.barMeasure.stockProductId);
      const servingVolume = Number(item.barMeasure.servingVolume);
      if (!item.barMeasure.stockProductId || !product || product.isStockable === false
        || !Number.isFinite(servingVolume) || servingVolume <= 0
        || item.barMeasure.needsSetup === true
        || (item.barMeasure.bottleVolume != null && servingVolume > Number(item.barMeasure.bottleVolume))) {
        setupRequired = true;
        setupReason = setupReason || 'Complete the bar measure stock configuration.';
      } else {
        addRequirement(item.id, product.id, warehouseId, servingVolume, false);
      }
    }
    const sellsStockedGoods = item.stockMode === 'goods'
      || (item.classification === 'goods' && item.stockMode === 'none');
    if (sellsStockedGoods) {
      const product = productsById.get(item.productId);
      if (!product) {
        setupRequired = true;
        setupReason = setupReason || 'The menu product is not an active stock product.';
      } else if (product.isStockable !== false) {
        addRequirement(item.id, product.id, warehouseId, 1, true);
      }
    }
    if (setupRequired) {
      statusByItemId.set(item.id, {
        status: 'setup_required',
        blocksOrder: true,
        reason: setupReason || 'Complete the menu item stock configuration.',
      });
    }
  }

  const levelPairs = [...levelKeys].map((key) => key.split(':'));
  const productIdsWithLevels = [...new Set(levelPairs.map(([productId]) => productId))];
  const warehouseIds = [...new Set(levelPairs.map(([, warehouseId]) => warehouseId))];
  const levels = productIdsWithLevels.length
    ? await db.stockLevel.findMany({
      where: {
        companyId,
        productId: { in: productIdsWithLevels },
        warehouseId: { in: warehouseIds },
      },
      select: { productId: true, warehouseId: true, qtyOnHand: true, qtyReserved: true },
    })
    : [];
  const levelsByKey = new Map(levels.map((level) => [
    `${level.productId}:${level.warehouseId}`,
    level,
  ]));

  for (const item of trackedItems) {
    if (statusByItemId.get(item.id)?.status === 'setup_required') continue;
    const requirements = requirementsByItemId.get(item.id) || [];
    if (!requirements.length) {
      statusByItemId.set(item.id, { status: 'not_tracked', blocksOrder: false });
      continue;
    }
    let shortage = false;
    let blocksOrder = false;
    for (const requirement of requirements) {
      const level = levelsByKey.get(requirement.key);
      const available = Number(level?.qtyOnHand || 0) - Number(level?.qtyReserved || 0);
      if (available < requirement.quantity) {
        shortage = true;
        blocksOrder = blocksOrder || requirement.hardBlock || shortageMode === 'block';
      }
    }
    statusByItemId.set(item.id, {
      status: shortage ? 'shortage' : 'available',
      blocksOrder,
    });
  }

  return menuItems.map((item) => ({
    ...item,
    stockAvailability: statusByItemId.get(item.id),
  }));
}

async function prepareRoundCommitments(tx, {
  companyId,
  order,
  items,
  actor,
  stockApprovalReason,
}) {
  const stockItems = items.flatMap((item) => Array.isArray(item.comboComponents) && item.comboComponents.length
    ? item.comboComponents.map((component) => ({
      ...component,
      id: item.id,
      quantity: Number(item.quantity) * Number(component.quantity),
      modifierStockEffects: [],
    }))
    : [item]);
  const menuProductIds = [...new Set(stockItems.map((item) => item.productId))];
  if (!menuProductIds.length) return { warnings: [], commitments: [] };
  const [menuItems, settings, register] = await Promise.all([
    tx.restaurantMenuItem.findMany({
      where: { companyId, productId: { in: menuProductIds }, isAvailable: true },
    }),
    tx.restaurantInventorySettings.findUnique({ where: { companyId } }),
    tx.posRegister.findFirst({
      where: { id: order.registerId, companyId },
      select: { branchId: true },
    }),
  ]);
  const menuByProductId = new Map(menuItems.map((item) => [item.productId, item]));
  const menuItemIds = menuItems.map((item) => item.id);
  const recipeIngredients = menuItemIds.length
    ? await tx.restaurantRecipeIngredient.findMany({
      where: { companyId, menuItemId: { in: menuItemIds } },
    })
    : [];
  const recipesByMenuItemId = new Map();
  for (const ingredient of recipeIngredients) {
    const list = recipesByMenuItemId.get(ingredient.menuItemId) || [];
    list.push(ingredient);
    recipesByMenuItemId.set(ingredient.menuItemId, list);
  }
  const ingredientProductIds = [...new Set([
    ...recipeIngredients.map((ingredient) => ingredient.productId),
    ...menuItems.map((item) => item.barStockProductId).filter(Boolean),
    ...stockItems.filter((item) => {
      const menuItem = menuByProductId.get(item.productId);
      const stockMode = item.stockMode || menuItem?.stockMode;
      return stockMode === 'goods'
        || (item.classification === 'goods' && stockMode === 'none');
    }).map((item) => item.productId),
    ...stockItems.flatMap((item) => Array.isArray(item.recipeIngredients)
      ? item.recipeIngredients.map((ingredient) => ingredient.productId)
      : []),
    ...stockItems.map((item) => item.barStockProductId).filter(Boolean),
    ...stockItems.flatMap((item) => Array.isArray(item.modifierStockEffects)
      ? item.modifierStockEffects.map((effect) => effect.productId)
      : []),
  ])];
  const stockProducts = ingredientProductIds.length
    ? await tx.product.findMany({
      where: { companyId, id: { in: ingredientProductIds }, isActive: true, isArchived: false },
      select: { id: true, name: true, unit: true, customFields: true, isStockable: true, averageCost: true },
    })
    : [];
  const productById = new Map(stockProducts.map((product) => [product.id, product]));
  const overrides = settings?.stationWarehouseOverrides && typeof settings.stationWarehouseOverrides === 'object'
    ? settings.stationWarehouseOverrides
    : {};
  const defaultWarehouseId = String(register?.branchId || '');
  const components = [];

  for (const item of stockItems) {
    const menuItem = menuByProductId.get(item.productId);
    if (!menuItem) throw inventoryError('RESTAURANT_MENU_ITEM_UNAVAILABLE', 'A sent item is no longer available on the Restaurant menu.');
    if (item.classification === 'service') continue;
    const warehouseId = String(overrides[menuItem.station] || defaultWarehouseId);
    const itemRecipes = Array.isArray(item.recipeIngredients)
      ? item.recipeIngredients
      : (recipesByMenuItemId.get(menuItem.id) || []);
    const modifierStockEffects = Array.isArray(item.modifierStockEffects) ? item.modifierStockEffects : [];
    const barStockProductId = item.barStockProductId === undefined
      ? menuItem.barStockProductId
      : item.barStockProductId;
    const barPurchaseUnitCode = item.barPurchaseUnitCode === undefined
      ? menuItem.barPurchaseUnitCode
      : item.barPurchaseUnitCode;
    const barServingVolume = item.barServingVolume === undefined
      ? menuItem.barServingVolume
      : item.barServingVolume;
    const barServingUnit = item.barServingUnit === undefined
      ? menuItem.barServingUnit
      : item.barServingUnit;
    const stockMode = item.stockMode || menuItem.stockMode;
    const requiresWarehouse = itemRecipes.length > 0
      || modifierStockEffects.length > 0
      || Boolean(barStockProductId)
      || stockMode === 'goods'
      || (item.classification === 'goods' && stockMode === 'none');
    if (requiresWarehouse && !ID_PATTERN.test(warehouseId)) {
      throw inventoryError('POS_REGISTER_WAREHOUSE_REQUIRED', 'Assign a stock warehouse to this register or preparation station before sending this order.');
    }

    const baseRecipeByProductId = new Map();
    for (const recipe of itemRecipes) {
      const product = productById.get(recipe.productId);
      if (!product || product.isStockable === false) {
        throw inventoryError('RESTAURANT_RECIPE_PRODUCT_NOT_FOUND', 'A recipe ingredient is no longer an active stock product.');
      }
      let purchaseUnit;
      try {
        purchaseUnit = resolvePurchaseUnit(product, recipe.unitCode);
      } catch (error) {
        throw inventoryError('RESTAURANT_RECIPE_UNIT_INVALID', error.message, 400);
      }
      const baseQuantity = toStockQuantity(decimal(recipe.quantity), purchaseUnit);
      baseRecipeByProductId.set(
        product.id,
        Number(((baseRecipeByProductId.get(product.id) || 0) + baseQuantity).toFixed(6)),
      );
    }

    const additionsByProductId = new Map();
    const removalsByProductId = new Map();
    for (const effect of modifierStockEffects) {
      const product = productById.get(effect.productId);
      const quantity = Number(effect.quantity);
      const effectType = String(effect.effectType || '').trim().toLowerCase();
      if (!product || product.isStockable === false
        || !Number.isFinite(quantity) || quantity <= 0
        || !['consume', 'remove'].includes(effectType)) {
        throw inventoryError('RESTAURANT_MODIFIER_STOCK_EFFECT_INVALID', 'A selected modifier has an invalid or unavailable stock effect.', 409);
      }
      let purchaseUnit;
      try {
        purchaseUnit = resolvePurchaseUnit(product, effect.unitCode);
      } catch (error) {
        throw inventoryError('RESTAURANT_MODIFIER_STOCK_UNIT_INVALID', error.message, 400);
      }
      const baseQuantity = toStockQuantity(quantity, purchaseUnit, 'RESTAURANT_MODIFIER_STOCK_UNIT_INVALID');
      const target = effectType === 'remove' ? removalsByProductId : additionsByProductId;
      target.set(
        product.id,
        Number(((target.get(product.id) || 0) + baseQuantity).toFixed(6)),
      );
    }

    for (const [productId, removeQuantity] of removalsByProductId) {
      const baseQuantity = baseRecipeByProductId.get(productId) || 0;
      if (removeQuantity > baseQuantity + 0.000001) {
        throw inventoryError(
          'RESTAURANT_MODIFIER_REMOVAL_EXCEEDS_RECIPE',
          'A selected modifier removes more stock than the menu item recipe contains.',
          409,
        );
      }
      baseRecipeByProductId.set(productId, Math.max(0, Number((baseQuantity - removeQuantity).toFixed(6))));
    }

    for (const productId of new Set([
      ...baseRecipeByProductId.keys(),
      ...additionsByProductId.keys(),
    ])) {
      const quantityPerItem = Number(
        ((baseRecipeByProductId.get(productId) || 0) + (additionsByProductId.get(productId) || 0)).toFixed(6),
      );
      if (quantityPerItem <= 0) continue;
      const product = productById.get(productId);
      if (!product || product.isStockable === false) {
        throw inventoryError('RESTAURANT_MODIFIER_STOCK_PRODUCT_NOT_FOUND', 'A modifier stock product is no longer active and stockable.', 409);
      }
      components.push({
        orderId: order.id,
        orderItemId: item.id,
        productId,
        productName: product.name,
        warehouseId,
        station: menuItem.station,
        sourceType: 'recipe',
        quantity: Number((quantityPerItem * Number(item.quantity)).toFixed(6)),
      });
    }

    if (barStockProductId) {
      const product = productById.get(barStockProductId);
      const servingVolume = Number(barServingVolume);
      let bottleUnit;
      try {
        bottleUnit = resolvePurchaseUnit(product, barPurchaseUnitCode);
      } catch (error) {
        throw inventoryError('RESTAURANT_BAR_PURCHASE_UNIT_INVALID', error.message, 400);
      }
      if (!product || product.isStockable === false || !Number.isFinite(servingVolume) || servingVolume <= 0
        || String(barServingUnit || '').toLowerCase() !== String(product.unit || '').toLowerCase()
        || bottleUnit.code === 'base' || servingVolume > bottleUnit.baseQuantity) {
        throw inventoryError('RESTAURANT_BAR_MEASURE_SETUP_REQUIRED', 'Complete the bar measure stock product, serving volume, and matching base unit before sending this item.');
      }
      components.push({
        orderId: order.id,
        orderItemId: item.id,
        productId: product.id,
        productName: product.name,
        warehouseId,
        station: menuItem.station,
        sourceType: 'bar_measure',
        servingCount: Number(item.quantity),
        purchaseUnitCode: bottleUnit.code,
        purchaseUnitVolume: bottleUnit.baseQuantity,
        quantity: toStockQuantity(servingVolume * Number(item.quantity), {
          code: 'base',
          label: product.unit || 'unit',
          baseQuantity: 1,
        }),
      });
    }

    if (stockMode === 'goods'
      || (item.classification === 'goods' && stockMode === 'none')) {
      const product = productById.get(item.productId);
      if (!product || product.isStockable === false) continue;
      const level = await lockStockLevel(tx, companyId, product.id, warehouseId);
      const available = Number(level.qtyOnHand || 0) - Number(level.qtyReserved || 0);
      if (available < Number(item.quantity)) {
        throw inventoryError(
          'RESTAURANT_GOODS_STOCK_SHORTAGE',
          `${product.name} has insufficient stock for this goods sale. Ask a manager to record the stock adjustment, then retry.`,
        );
      }
    }
  }

  const commitments = groupComponents(components);
  const warnings = [];
  const shortageMode = settings?.recipeShortageMode || 'block';
  const approvalReason = String(stockApprovalReason || '').normalize('NFKC').trim();
  for (const commitment of commitments) {
    const level = await lockStockLevel(tx, companyId, commitment.productId, commitment.warehouseId);
    const available = Number(level.qtyOnHand || 0) - Number(level.qtyReserved || 0);
    const stockProduct = productById.get(commitment.productId);
    if (!stockProduct) {
      throw inventoryError('RESTAURANT_STOCK_PRODUCT_NOT_FOUND', 'A recipe or bar stock product is unavailable.', 409);
    }
    const unitCost = currentUnitCost(level, stockProduct);
    const totalCost = roundedCost(commitment.quantity * unitCost);
    if (available < commitment.quantity) {
      const warning = {
        productId: commitment.productId,
        productName: commitment.productName,
        unit: productById.get(commitment.productId)?.unit || '',
        warehouseId: commitment.warehouseId,
        required: commitment.quantity,
        available: Math.max(0, available),
        shortage: commitment.quantity - Math.max(0, available),
      };
      if (shortageMode === 'block') {
        throw inventoryError(
          'RESTAURANT_RECIPE_STOCK_SHORTAGE',
          `${commitment.productName} has insufficient available stock. Reduce the order or ask a manager to update the stock record.`,
        );
      }
      if (shortageMode === 'require_manager'
        && (!actor.permissions?.includes('pos.till.void') || !approvalReason || approvalReason.length > 500)) {
        throw inventoryError(
          'RESTAURANT_STOCK_MANAGER_APPROVAL_REQUIRED',
          'A manager must approve this stock shortage with a reason before the round can be sent.',
          403,
        );
      }
      warnings.push(warning);
    }

    await tx.restaurantStockCommitment.create({
      data: {
        id: generateObjectId(),
        companyId,
        orderId: order.id,
        orderItemId: commitment.orderItemId,
        productId: commitment.productId,
        warehouseId: commitment.warehouseId,
        quantity: String(commitment.quantity),
        sourceType: commitment.sourceType || 'recipe',
        servingCount: commitment.servingCount || 0,
        purchaseUnitCode: commitment.purchaseUnitCode || null,
        purchaseUnitVolume: commitment.purchaseUnitVolume == null ? null : String(commitment.purchaseUnitVolume),
        status: 'committed',
        unitCost: String(unitCost),
        totalCost: String(totalCost),
        committedAt: new Date(),
      },
    });
    await tx.stockLevel.update({
      where: { companyId_productId_warehouseId: {
        companyId,
        productId: commitment.productId,
        warehouseId: commitment.warehouseId,
      } },
      data: { qtyReserved: { increment: commitment.quantity } },
    });
  }

  return {
    warnings,
    commitments,
    approval: warnings.length && shortageMode === 'require_manager'
      ? { reason: approvalReason, approvedById: actor.userId }
      : null,
  };
}

async function releaseCommitment(tx, commitment, {
  companyId,
  actorId,
  reason,
  decision,
  prepared,
}) {
  if (decision === 'return' && (prepared || !actorId)) {
    throw inventoryError(
      'RESTAURANT_VOID_RETURN_NOT_ALLOWED',
      prepared
        ? 'A prepared or poured item cannot be returned to stock. Record it as waste.'
        : 'A manager must approve an unprepared stock return.',
      403,
    );
  }
  const product = await tx.product.findFirst({
    where: { id: commitment.productId, companyId },
    select: { id: true, name: true, currentStock: true, averageCost: true },
  });
  if (!product) throw inventoryError('RESTAURANT_STOCK_PRODUCT_NOT_FOUND', 'A committed stock product is no longer available.');
  const level = await lockStockLevel(tx, companyId, commitment.productId, commitment.warehouseId);
  const quantity = Number(commitment.quantity);
  const previousStock = Number(level.qtyOnHand || 0);
  const unitCost = committedUnitCost(commitment, level, product);
  const totalCost = roundedCost(quantity * unitCost);
  const isWaste = decision === 'waste';
  await tx.stockLevel.update({
    where: { companyId_productId_warehouseId: {
      companyId,
      productId: commitment.productId,
      warehouseId: commitment.warehouseId,
    } },
    data: {
      qtyReserved: { decrement: quantity },
      ...(isWaste ? {
        qtyOnHand: { decrement: quantity },
        totalValue: { decrement: totalCost },
        lastMovementAt: new Date(),
        lastMovementType: 'dispatch',
      } : {}),
    },
  });
  if (isWaste) {
    await tx.product.update({
      where: { id: commitment.productId },
      data: { currentStock: { decrement: quantity } },
    });
    await tx.stockMovement.create({
      data: {
        id: generateObjectId(),
        companyId,
        productId: commitment.productId,
        type: 'out',
        reason: 'restaurant_recipe',
        quantity: String(quantity),
        previousStock: String(previousStock),
        newStock: String(previousStock - quantity),
        unitCost: String(unitCost),
        totalCost: String(totalCost),
        warehouseId: commitment.warehouseId,
        referenceType: 'other',
        referenceNumber: `Restaurant order ${commitment.orderId}`,
        referenceDocumentId: commitment.orderId,
        referenceModel: 'RestaurantOrder',
        performedById: actorId,
        notes: `Restaurant item ${commitment.orderItemId} voided as waste: ${reason}`,
      },
    });
  }
  await tx.restaurantStockCommitment.update({
    where: { id: commitment.id },
    data: {
      status: isWaste ? 'waste' : 'returned',
      unitCost: String(unitCost),
      totalCost: String(totalCost),
      voidedAt: new Date(),
      voidDecision: decision,
    },
  });
  return { quantity, unitCost, totalCost, productName: product.name };
}

async function voidItemCommitments(tx, { companyId, itemId, actorId, reason, decision, prepared }) {
  const commitments = await tx.restaurantStockCommitment.findMany({
    where: { companyId, orderItemId: itemId, status: 'committed' },
    orderBy: [{ productId: 'asc' }, { warehouseId: 'asc' }],
  });
  const results = [];
  for (const commitment of commitments) {
    results.push(await releaseCommitment(tx, commitment, {
      companyId,
      actorId,
      reason,
      decision,
      prepared,
    }));
  }
  return results;
}

async function closeOrderCommitments(tx, { companyId, orderId, actorId }) {
  const commitments = await tx.restaurantStockCommitment.findMany({
    where: { companyId, orderId, status: 'committed' },
    orderBy: [{ productId: 'asc' }, { warehouseId: 'asc' }, { orderItemId: 'asc' }],
  });
  for (const commitment of commitments) {
    const product = await tx.product.findFirst({
      where: { id: commitment.productId, companyId },
      select: { id: true, name: true, currentStock: true, averageCost: true },
    });
    if (!product) throw inventoryError('RESTAURANT_STOCK_PRODUCT_NOT_FOUND', 'A committed recipe ingredient is no longer available.');
    const level = await lockStockLevel(tx, companyId, commitment.productId, commitment.warehouseId);
    const quantity = Number(commitment.quantity);
    const previousStock = Number(level.qtyOnHand || 0);
    const unitCost = committedUnitCost(commitment, level, product);
    const totalCost = roundedCost(quantity * unitCost);
    await tx.stockLevel.update({
      where: { companyId_productId_warehouseId: {
        companyId,
        productId: commitment.productId,
        warehouseId: commitment.warehouseId,
      } },
      data: {
        qtyOnHand: { decrement: quantity },
        qtyReserved: { decrement: quantity },
        totalValue: { decrement: totalCost },
        lastMovementAt: new Date(),
        lastMovementType: 'dispatch',
      },
    });
    await tx.product.update({
      where: { id: commitment.productId },
      data: { currentStock: { decrement: quantity }, lastSaleDate: new Date() },
    });
    await tx.stockMovement.create({
      data: {
        id: generateObjectId(),
        companyId,
        productId: commitment.productId,
        type: 'out',
        reason: 'restaurant_recipe',
        quantity: String(quantity),
        previousStock: String(previousStock),
        newStock: String(previousStock - quantity),
        unitCost: String(unitCost),
        totalCost: String(totalCost),
        warehouseId: commitment.warehouseId,
        referenceType: 'other',
        referenceNumber: `Restaurant order ${orderId}`,
        referenceDocumentId: orderId,
        referenceModel: 'RestaurantOrder',
        performedById: actorId,
        notes: `Restaurant recipe/measure consumption at order close for item ${commitment.orderItemId}`,
      },
    });
    await tx.restaurantStockCommitment.update({
      where: { id: commitment.id },
      data: {
        status: 'deducted',
        unitCost: String(unitCost),
        totalCost: String(totalCost),
        closedAt: new Date(),
      },
    });
  }
  return commitments.length;
}

module.exports = {
  closeOrderCommitments,
  getMenuStockAvailability,
  prepareRoundCommitments,
  voidItemCommitments,
};
