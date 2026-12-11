'use strict';

const { prisma } = require('../lib/prisma');
const salesLegacyController = require('./salesLegacyController');
const { generateObjectId } = require('../utils/objectId');
const StockBatch = require('../models/StockBatch');
const {
  calculatePosLineAmounts,
  isValidPosQuantity,
  resolveProductTaxRate,
  roundMoney,
} = require('../services/posCheckoutCoreService');
const { isExpiredOn } = require('../services/pharmacyBatchSafetyService');
const { findAvailableSerialsOutsideQuarantine } = require('../services/posTrackedStockService');
const posDiscountApplicationController = require('./posDiscountApplicationController');
const posPaymentsV2Controller = require('./posPaymentsV2Controller');
const customerService = require('../services/customerService');
const {
  DEFAULT_DISCOUNT_SETTINGS,
  getTillTypeFeatures,
  normalizeStoredDiscountSettings,
} = require('../services/posDiscountSettingsService');

const ID_PATTERN = /^[a-f\d]{24}$/i;
const MAX_CATALOG_PAGE_SIZE = 50;

function getScopedContext(req, res) {
  const context = req.posAuthContext;
  const companyId = String(context?.company?.id || '');
  const assignedWarehouseId = String(context?.register?.branchId || '');
  const requestedWarehouseId = String(req.query?.warehouseId || req.body?.warehouseId || '').trim();
  const warehouseId = requestedWarehouseId || assignedWarehouseId;
  const userId = String(context?.user?.id || '');

  if (!companyId || !ID_PATTERN.test(companyId) || !userId || !ID_PATTERN.test(userId)) {
    res.status(403).json({
      success: false,
      code: 'POS_SUPERMARKET_SESSION_INVALID',
      message: 'A valid Supermarket Till session is required.',
    });
    return null;
  }
  if (!warehouseId || !ID_PATTERN.test(warehouseId)) {
    res.status(409).json({
      success: false,
      code: 'POS_SUPERMARKET_STORE_REQUIRED',
      message: 'Select an active store before loading the catalog.',
    });
    return null;
  }

  return { context, companyId, warehouseId, assignedWarehouseId, requestedWarehouseId, userId };
}

function pageSize(query, res) {
  const raw = query.limit == null ? 40 : Number(query.limit);
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_CATALOG_PAGE_SIZE) {
    res.status(400).json({
      success: false,
      code: 'POS_SUPERMARKET_PAGE_SIZE_INVALID',
      message: `Choose a catalog page size from 1 to ${MAX_CATALOG_PAGE_SIZE}.`,
    });
    return null;
  }
  return raw;
}

async function ensureActiveStore(companyId, warehouseId) {
  return prisma.warehouse.findFirst({
    where: { id: warehouseId, companyId, isActive: true },
    select: { id: true },
  });
}

async function findActiveShift(companyId, registerId) {
  return prisma.posShift.findFirst({
    where: { companyId, registerId, status: { in: ['open', 'reopened'] } },
    orderBy: { openedAt: 'desc' },
    select: { id: true, status: true, openedAt: true, openedById: true, openingFloat: true },
  });
}

function quoteError(res, status, code, message, details = {}) {
  return res.status(status).json({ success: false, code, message, ...details });
}

function getQuoteItems(body, res) {
  if (!Array.isArray(body?.items) || body.items.length < 1 || body.items.length > 100) {
    quoteError(res, 400, 'POS_SUPERMARKET_QUOTE_ITEMS_INVALID', 'A quote must contain between 1 and 100 products.');
    return null;
  }
  const seenProductIds = new Set();
  const items = [];
  for (const item of body.items) {
    const productId = String(item?.productId || '').trim().toLowerCase();
    const quantity = Number(item?.quantity);
    if (!ID_PATTERN.test(productId) || !isValidPosQuantity(item?.quantity) || seenProductIds.has(productId)) {
      quoteError(res, 400, 'POS_SUPERMARKET_QUOTE_ITEM_INVALID', 'Each quote line needs a unique product and a valid positive quantity.');
      return null;
    }
    if (item?.serialNumbers != null && !Array.isArray(item.serialNumbers)) {
      quoteError(res, 400, 'POS_SUPERMARKET_SERIALS_INVALID', 'Serial numbers must be provided as a list.');
      return null;
    }
    seenProductIds.add(productId);
    items.push({
      productId,
      quantity,
      serialNumbers: Array.isArray(item.serialNumbers)
        ? item.serialNumbers.map((serial) => String(serial || '').trim().toUpperCase()).filter(Boolean)
        : [],
    });
  }
  return items;
}

function getTierUnitPrice(product, quantity) {
  const tiers = Array.isArray(product.wholesale?.tiers) ? product.wholesale.tiers : [];
  const tier = tiers
    .filter((candidate) => Number(candidate.minBaseQuantity) <= quantity)
    .sort((left, right) => Number(right.minBaseQuantity) - Number(left.minBaseQuantity))[0];
  const tierPrice = Number(tier?.unitPrice);
  return tier && Number.isFinite(tierPrice) && tierPrice >= 0
    ? tierPrice
    : Number(product.sellingPrice);
}

async function getEligibleBatchAllocations(companyId, productId, warehouseId, quantity) {
  const batches = await StockBatch.find({
    company: companyId,
    product: productId,
    warehouse: warehouseId,
    qtyOnHand: { $gt: 0 },
    isQuarantined: false,
  }).sort({ expiryDate: 1, createdAt: 1 }).lean();
  const now = new Date();
  const eligible = batches.filter((batch) => (
    String(batch.recallStatus || 'active').toLowerCase() === 'active'
    && (!batch.expiryDate || !isExpiredOn(batch.expiryDate, now))
  ));
  let remaining = quantity;
  const availableQuantity = eligible.reduce((sum, batch) => (
    sum + Math.max(0, Number(batch.qtyOnHand || 0) - Number(batch.reservedQuantity || 0))
  ), 0);
  const allocations = [];
  for (const batch of eligible) {
    const availableQuantity = Math.max(0, Number(batch.qtyOnHand || 0) - Number(batch.reservedQuantity || 0));
    const allocatedQuantity = Math.min(availableQuantity, remaining);
    if (allocatedQuantity <= 0) continue;
    allocations.push({
      batchId: String(batch._id || batch.id),
      batchNo: String(batch.batchNo || ''),
      quantity: allocatedQuantity,
      expiryDate: batch.expiryDate || null,
    });
    remaining -= allocatedQuantity;
    if (remaining <= 0.0000001) break;
  }
  return {
    availableQuantity,
    allocations,
    shortage: remaining,
  };
}

async function createBasketQuote(req, res, next) {
  try {
    const scoped = getScopedContext(req, res);
    if (!scoped) return;
    const { companyId, warehouseId } = scoped;
    const requestedWarehouseId = String(req.body?.warehouseId || '').trim();
    if (requestedWarehouseId && requestedWarehouseId !== warehouseId) {
      return quoteError(res, 403, 'POS_SUPERMARKET_STORE_MISMATCH', 'Quotes are restricted to the selected store.');
    }

    const items = getQuoteItems(req.body, res);
    if (!items) return;
    const store = await ensureActiveStore(companyId, warehouseId);
    if (!store) {
      return quoteError(res, 409, 'POS_SUPERMARKET_STORE_UNAVAILABLE', 'The selected store is inactive or unavailable.');
    }
    const registerId = String(scoped.context.register?.id || '');
    const shift = await findActiveShift(companyId, registerId);
    if (!shift) {
      return quoteError(res, 409, 'POS_SUPERMARKET_SHIFT_REQUIRED', 'Open a shift before requesting a basket quote.');
    }

    const catalogRequest = {
      ...req,
      query: {
        productIds: items.map((item) => item.productId).join(','),
        limit: String(items.length),
      },
    };
    bindLegacyCatalogRequest(catalogRequest, companyId, warehouseId);
    catalogRequest.query.limit = String(items.length);
    const result = await runLegacyCatalogSearch(catalogRequest);
    if (result.statusCode >= 400) return res.status(result.statusCode).json(result.body);
    if (!result.body?.success || !Array.isArray(result.body.data)) {
      return quoteError(res, 502, 'POS_SUPERMARKET_CATALOG_UNAVAILABLE', 'The product catalog could not be loaded for quoting.');
    }
    const productsById = new Map(result.body.data.map((product) => [String(product._id), product]));
    const missingProduct = items.find((item) => !productsById.has(item.productId));
    if (missingProduct) {
      return quoteError(res, 409, 'POS_SUPERMARKET_PRODUCT_UNAVAILABLE', 'A basket product is no longer active or available at this company.', {
        productId: missingProduct.productId,
      });
    }

    const lines = [];
    let subtotal = 0;
    let discountAmount = 0;
    let tax = 0;
    let total = 0;
    for (const item of items) {
      const product = productsById.get(item.productId);
      const trackingType = product.trackingType === 'serial' || product.trackSerialNumbers
        ? 'serial'
        : product.trackingType === 'batch' || product.trackBatch
          ? 'batch'
          : 'none';
      const unitPrice = getTierUnitPrice(product, item.quantity);
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        return quoteError(res, 409, 'POS_SUPERMARKET_PRICE_UNAVAILABLE', `${product.name} does not have a valid selling price.`, {
          productId: item.productId,
        });
      }

      let availableQuantity = Math.max(0, Number(product.currentStock) || 0);
      let tracking = { type: trackingType, serialNumbers: [], batches: [] };
      if (product.isStockable !== false && trackingType === 'batch') {
        const batchResult = await getEligibleBatchAllocations(companyId, item.productId, warehouseId, item.quantity);
        availableQuantity = batchResult.availableQuantity;
        if (batchResult.shortage > 0.0000001) {
          return quoteError(res, 409, 'POS_SUPERMARKET_BATCH_STOCK_UNAVAILABLE', `Eligible, unreserved batch stock is insufficient for ${product.name}.`, {
            productId: item.productId,
            requestedQuantity: item.quantity,
            availableQuantity,
          });
        }
        tracking = { ...tracking, batches: batchResult.allocations };
      } else if (product.isStockable !== false && trackingType === 'serial') {
        const hasExplicitSerials = item.serialNumbers.length > 0;
        if (!Number.isInteger(item.quantity) || (hasExplicitSerials && (
          item.serialNumbers.length !== item.quantity
          || new Set(item.serialNumbers).size !== item.serialNumbers.length
        ))) {
          return quoteError(res, 409, 'POS_SUPERMARKET_SERIALS_REQUIRED', `Enter exactly ${item.quantity} unique serial number(s) for ${product.name}.`, {
            productId: item.productId,
            requiredSerialCount: item.quantity,
          });
        }
        const availableSerials = await findAvailableSerialsOutsideQuarantine({
          companyId,
          productId: item.productId,
          warehouseId,
          ...(hasExplicitSerials
            ? { serialNumbers: item.serialNumbers }
            : { limit: item.quantity }),
        });
        if (!hasExplicitSerials && availableSerials.length < item.quantity) {
          return quoteError(res, 409, 'POS_SUPERMARKET_SERIAL_STOCK_UNAVAILABLE', `Not enough available serial-tracked units are in stock for ${product.name}.`, {
            productId: item.productId,
            requestedQuantity: item.quantity,
            availableQuantity: availableSerials.length,
          });
        }
        const selectedSerialNumbers = availableSerials.map((serial) => String(serial.serialNo || '').trim().toUpperCase());
        if (hasExplicitSerials) {
          const availableSerialNumbers = new Set(selectedSerialNumbers);
          const unavailableSerials = item.serialNumbers.filter((serial) => !availableSerialNumbers.has(serial));
          if (unavailableSerials.length) {
            return quoteError(res, 409, 'POS_SUPERMARKET_SERIAL_UNAVAILABLE', `Serial number(s) are unavailable at this store for ${product.name}: ${unavailableSerials.join(', ')}.`, {
              productId: item.productId,
              unavailableSerials,
            });
          }
        }
        tracking = { ...tracking, serialNumbers: selectedSerialNumbers };
      } else if (item.serialNumbers.length) {
        return quoteError(res, 400, 'POS_SUPERMARKET_SERIALS_NOT_ALLOWED', `${product.name} is not configured for serial tracking.`, {
          productId: item.productId,
        });
      }

      if (product.isStockable !== false && item.quantity > availableQuantity + 0.0000001) {
        return quoteError(res, 409, 'POS_SUPERMARKET_STOCK_SHORTAGE', `Only ${availableQuantity} ${product.unit || 'unit(s)'} of ${product.name} are available at this store.`, {
          productId: item.productId,
          requestedQuantity: item.quantity,
          availableQuantity,
        });
      }

      const taxRate = resolveProductTaxRate(product);
      const amounts = calculatePosLineAmounts({
        quantity: item.quantity,
        unitPrice,
        discountPct: 0,
        taxRate,
      });
      subtotal = roundMoney(subtotal + amounts.subtotal);
      discountAmount = roundMoney(discountAmount + amounts.discountAmount);
      tax = roundMoney(tax + amounts.taxAmount);
      total = roundMoney(total + amounts.lineTotal);
      lines.push({
        productId: item.productId,
        name: String(product.name || ''),
        unit: String(product.unit || ''),
        quantity: item.quantity,
        unitPrice,
        taxRate,
        ...amounts,
        availableQuantity,
        tracking,
      });
    }

    return res.json({
      success: true,
      data: {
        warehouseId,
        registerId,
        shiftId: String(shift.id),
        quotedAt: new Date().toISOString(),
        lines,
        totals: { subtotal, discountAmount, tax, total },
      },
    });
  } catch (error) {
    return next(error);
  }
}

async function getDiscountSettings(req, res, next) {
  try {
    const scoped = getScopedContext(req, res);
    if (!scoped) return;
    const { companyId, warehouseId } = scoped;
    const store = await ensureActiveStore(companyId, warehouseId);
    if (!store) {
      return quoteError(res, 409, 'POS_SUPERMARKET_STORE_UNAVAILABLE', 'The selected store is inactive or unavailable.');
    }
    const settingsRow = await prisma.systemSettings.findUnique({
      where: { companyId },
      select: { posDiscountSettings: true },
    });
    const settings = normalizeStoredDiscountSettings(settingsRow?.posDiscountSettings || DEFAULT_DISCOUNT_SETTINGS);
    const features = getTillTypeFeatures(settings, scoped.context.register?.systemTillType || 'supermarket');
    return res.json({
      success: true,
      data: {
        features: { manualDiscounts: features.manualDiscounts },
        discountReasons: settings.discountReasons,
      },
    });
  } catch (error) {
    return next(error);
  }
}

async function applyBasketDiscount(req, res, next) {
  try {
    const scoped = getScopedContext(req, res);
    if (!scoped) return;
    const { companyId, warehouseId } = scoped;
    const requestedWarehouseId = String(req.body?.warehouseId || '').trim();
    if (requestedWarehouseId !== warehouseId) {
      return quoteError(res, 403, 'POS_SUPERMARKET_STORE_MISMATCH', 'Discounts are restricted to the selected store.');
    }
    const store = await ensureActiveStore(companyId, warehouseId);
    if (!store) {
      return quoteError(res, 409, 'POS_SUPERMARKET_STORE_UNAVAILABLE', 'The selected store is inactive or unavailable.');
    }
    const shift = await findActiveShift(companyId, String(scoped.context.register?.id || ''));
    if (!shift) {
      return quoteError(res, 409, 'POS_SUPERMARKET_SHIFT_REQUIRED', 'Open a shift before applying a basket discount.');
    }
    req.body = {
      ...(req.body || {}),
      warehouseId,
      tillSession: {
        id: String(shift.id),
        openedAt: shift.openedAt instanceof Date ? shift.openedAt.toISOString() : String(shift.openedAt || ''),
        openingFloat: Number(shift.openingFloat) || 0,
        status: String(shift.status || ''),
      },
    };
    return posDiscountApplicationController.apply(req, res, next);
  } catch (error) {
    return next(error);
  }
}

function bindLegacyCatalogRequest(req, companyId, warehouseId) {
  req.user = {
    ...(req.user || {}),
    company: {
      ...(req.user?.company || {}),
      _id: companyId,
    },
  };
  req.query = {
    ...(req.query || {}),
    warehouseId,
    excludeArchived: 'true',
    supermarketSearch: 'true',
  };
}

function runLegacyCatalogSearch(req) {
  return new Promise((resolve, reject) => {
    const bufferedResponse = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        resolve({ statusCode: this.statusCode, body });
        return this;
      },
    };
    Promise.resolve(salesLegacyController.getPosProducts(req, bufferedResponse, reject)).catch(reject);
  });
}

async function addFavoriteFlags(products, companyId, warehouseId, userId) {
  const productIds = products.map((product) => String(product._id));
  if (!productIds.length) return products;

  const favorites = await prisma.posSupermarketFavorite.findMany({
    where: {
      companyId,
      productId: { in: productIds },
      OR: [
        { ownerType: 'STORE', warehouseId, ownerId: warehouseId },
        { ownerType: 'CASHIER', warehouseId: null, ownerId: userId },
      ],
    },
    select: { productId: true, ownerType: true },
  });
  const storeFavorites = new Set(favorites.filter((favorite) => favorite.ownerType === 'STORE').map((favorite) => favorite.productId));
  const cashierFavorites = new Set(favorites.filter((favorite) => favorite.ownerType === 'CASHIER').map((favorite) => favorite.productId));
  return products.map((product) => ({
    ...product,
    supermarketFavorites: {
      store: storeFavorites.has(String(product._id)),
      personal: cashierFavorites.has(String(product._id)),
    },
  }));
}

function sendEmptyCatalog(res, limit, nextCursor = null) {
  return res.json({
    success: true,
    data: {
      products: [],
      pagination: { limit, hasMore: false, nextCursor },
    },
  });
}

async function getCatalog(req, res, next, exactOnly = false) {
  try {
    const scoped = getScopedContext(req, res);
    if (!scoped) return;
    const { companyId, warehouseId, userId } = scoped;
    const limit = pageSize(req.query || {}, res);
    if (!limit) return;

    const search = String(exactOnly ? req.query.code || '' : req.query.search || '').trim();
    if (search.length > 100) {
      return res.status(400).json({
        success: false,
        code: 'POS_SUPERMARKET_SEARCH_TOO_LONG',
        message: 'Search terms must be 100 characters or fewer.',
      });
    }
    if (exactOnly && !search) {
      return res.status(400).json({
        success: false,
        code: 'POS_SUPERMARKET_SCAN_REQUIRED',
        message: 'Scan or enter a barcode or SKU to look up a product.',
      });
    }

    const store = await ensureActiveStore(companyId, warehouseId);
    if (!store) {
      return res.status(409).json({
        success: false,
        code: 'POS_SUPERMARKET_STORE_UNAVAILABLE',
        message: 'The selected store is inactive or unavailable.',
      });
    }

    bindLegacyCatalogRequest(req, companyId, warehouseId);
    req.query.limit = String(limit);
    delete req.query.productIds;
    delete req.query.exactOnly;
    if (exactOnly) {
      req.query.search = search;
      req.query.exactOnly = 'true';
      delete req.query.code;
      delete req.query.cursor;
      delete req.query.category;
      delete req.query.favoriteScope;
    }

    let favoritePagination = null;
    const favoriteScope = String(req.query.favoriteScope || '').trim().toUpperCase();
    if (favoriteScope) {
      if (!['STORE', 'CASHIER'].includes(favoriteScope) || search || req.query.category) {
        return res.status(400).json({
          success: false,
          code: 'POS_SUPERMARKET_FAVORITE_FILTER_INVALID',
          message: 'Choose either a catalog search or one favorite list.',
        });
      }
      const rawCursor = String(req.query.cursor || '').trim();
      if (rawCursor && !ID_PATTERN.test(rawCursor)) {
        return res.status(400).json({
          success: false,
          code: 'POS_SUPERMARKET_FAVORITE_CURSOR_INVALID',
          message: 'The favorite list cursor is invalid.',
        });
      }
      const ownerId = favoriteScope === 'STORE' ? warehouseId : userId;
      const favoriteRows = await prisma.posSupermarketFavorite.findMany({
        where: {
          companyId,
          ownerType: favoriteScope,
          ownerId,
          ...(favoriteScope === 'STORE' ? { warehouseId } : { warehouseId: null }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...(rawCursor ? { cursor: { id: rawCursor }, skip: 1 } : {}),
        take: limit + 1,
        select: { id: true, productId: true },
      });
      const hasMore = favoriteRows.length > limit;
      const pageRows = favoriteRows.slice(0, limit);
      favoritePagination = {
        limit,
        hasMore,
        nextCursor: hasMore ? pageRows[pageRows.length - 1].id : null,
      };
      if (!pageRows.length) return sendEmptyCatalog(res, limit);
      req.query.productIds = pageRows.map((favorite) => favorite.productId).join(',');
      delete req.query.cursor;
    } else if (req.query.favoriteScope) {
      delete req.query.favoriteScope;
    }

    const result = await runLegacyCatalogSearch(req);
    if (result.statusCode >= 400) return res.status(result.statusCode).json(result.body);
    const payload = result.body || {};
    if (!payload.success) return res.status(502).json({
      success: false,
      code: 'POS_SUPERMARKET_CATALOG_UNAVAILABLE',
      message: 'The product catalog could not be loaded.',
    });
    const products = await addFavoriteFlags(
      Array.isArray(payload.data) ? payload.data : [],
      companyId,
      warehouseId,
      userId,
    );
    return res.json({
      success: true,
      data: {
        products,
        pagination: favoritePagination || payload.pagination,
      },
    });
  } catch (error) {
    return next(error);
  }
}

async function updateFavorite(req, res, next, ownerType, remove = false) {
  try {
    const scoped = getScopedContext(req, res);
    if (!scoped) return;
    const { companyId, warehouseId, userId } = scoped;
    const productId = String(req.params.productId || '').trim();
    if (!ID_PATTERN.test(productId)) {
      return res.status(400).json({
        success: false,
        code: 'POS_SUPERMARKET_PRODUCT_ID_INVALID',
        message: 'The product identifier is invalid.',
      });
    }

    const store = await ensureActiveStore(companyId, warehouseId);
    if (!store) {
      return res.status(409).json({
        success: false,
        code: 'POS_SUPERMARKET_STORE_UNAVAILABLE',
        message: 'The selected store is inactive or unavailable.',
      });
    }
    const product = await prisma.product.findFirst({
      where: { id: productId, companyId, isActive: true, isArchived: false },
      select: { id: true },
    });
    if (!product) {
      return res.status(404).json({
        success: false,
        code: 'POS_SUPERMARKET_PRODUCT_UNAVAILABLE',
        message: 'This product is no longer active in the company catalog.',
      });
    }

    const ownerId = ownerType === 'STORE' ? warehouseId : userId;
    const favoriteWarehouseId = ownerType === 'STORE' ? warehouseId : null;
    const scope = { companyId, warehouseId: favoriteWarehouseId, ownerType, ownerId, productId };
    if (remove) {
      await prisma.posSupermarketFavorite.deleteMany({ where: scope });
    } else {
      await prisma.posSupermarketFavorite.upsert({
        where: { companyId_ownerType_ownerId_productId: {
          companyId,
          ownerType,
          ownerId,
          productId,
        } },
        update: {},
        create: { id: generateObjectId(), ...scope, createdById: userId },
      });
    }
    return res.json({
      success: true,
      data: { productId, scope: ownerType, favorite: !remove },
    });
  } catch (error) {
    return next(error);
  }
}

exports.getAccess = async (req, res, next) => {
  try {
    const context = req.posAuthContext;
    const companyId = String(context.company.id);
    const register = context.register;
    const registerId = String(register.id);
    const branchId = register.branchId ? String(register.branchId) : null;

    const [branch, shift, stores] = await Promise.all([
      branchId
        ? prisma.warehouse.findFirst({
          where: { id: branchId, companyId, isActive: true },
          select: { id: true, name: true },
        })
        : null,
      prisma.posShift.findFirst({
        where: { companyId, registerId, status: { in: ['open', 'reopened'] } },
        orderBy: { openedAt: 'desc' },
        select: { id: true, shiftNumber: true, status: true },
      }),
      prisma.warehouse.findMany({
        where: { companyId, isActive: true },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, code: true },
        take: 100,
      }),
    ]);

    return res.json({
      success: true,
      data: {
        register: {
          id: registerId,
          code: register.code,
          name: register.name,
        },
        store: branch
          ? { id: branch.id, name: branch.name, assigned: true }
          : { id: null, name: null, assigned: false },
        stores: stores.map((store) => ({ id: store.id, name: store.name, code: store.code || '' })),
        cashier: {
          id: String(context.user.id),
          name: context.user.name,
        },
        shift: shift || null,
      },
    });
  } catch (error) {
    return next(error);
  }
};

exports.getCatalog = (req, res, next) => getCatalog(req, res, next);
exports.scanCatalog = (req, res, next) => getCatalog(req, res, next, true);
exports.createBasketQuote = createBasketQuote;
exports.getDiscountSettings = getDiscountSettings;
exports.applyBasketDiscount = applyBasketDiscount;

exports.getCategories = async (req, res, next) => {
  try {
    const scoped = getScopedContext(req, res);
    if (!scoped) return;
    const { companyId, warehouseId } = scoped;
    const store = await ensureActiveStore(companyId, warehouseId);
    if (!store) {
      return res.status(409).json({
        success: false,
        code: 'POS_SUPERMARKET_STORE_UNAVAILABLE',
        message: 'The selected store is inactive or unavailable.',
      });
    }
    const categories = await prisma.category.findMany({
      where: {
        companyId,
        isActive: true,
        products: { some: { isActive: true, isArchived: false } },
      },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, parentId: true },
    });
    return res.json({ success: true, data: categories });
  } catch (error) {
    return next(error);
  }
};

exports.addStoreFavorite = (req, res, next) => updateFavorite(req, res, next, 'STORE');
exports.removeStoreFavorite = (req, res, next) => updateFavorite(req, res, next, 'STORE', true);
exports.addPersonalFavorite = (req, res, next) => updateFavorite(req, res, next, 'CASHIER');
exports.removePersonalFavorite = (req, res, next) => updateFavorite(req, res, next, 'CASHIER', true);

async function getSupermarketCustomerScope(req, res) {
  const scoped = getScopedContext(req, res);
  if (!scoped) return null;
  const store = await ensureActiveStore(scoped.companyId, scoped.warehouseId);
  if (!store) {
    quoteError(res, 409, 'POS_SUPERMARKET_STORE_UNAVAILABLE', 'The selected store is inactive or unavailable.');
    return null;
  }
  return scoped;
}

exports.searchCustomers = async (req, res, next) => {
  try {
    const scoped = await getSupermarketCustomerScope(req, res);
    if (!scoped) return;
    const results = await customerService.searchCustomers({
      companyId: scoped.companyId,
      query: req.query?.search || '',
      limit: req.query?.limit,
    });
    return res.json({ success: true, data: results.filter((customer) => !customer.isWalkIn) });
  } catch (error) {
    return next(error);
  }
};

exports.quickAddCustomer = async (req, res, next) => {
  try {
    const scoped = await getSupermarketCustomerScope(req, res);
    if (!scoped) return;
    const customer = await customerService.quickAddCustomer({
      companyId: scoped.companyId,
      userId: scoped.userId,
      input: { name: req.body?.name, phone: req.body?.phone },
    });
    return res.status(201).json({ success: true, data: customer });
  } catch (error) {
    return next(error);
  }
};

async function bindSupermarketCheckoutContext(req, res) {
  const scoped = getScopedContext(req, res);
  if (!scoped) return false;
  const { context, companyId, warehouseId, userId } = scoped;
  const store = await ensureActiveStore(companyId, warehouseId);
  if (!store) {
    quoteError(res, 409, 'POS_SUPERMARKET_STORE_UNAVAILABLE', 'The selected store is inactive or unavailable.');
    return false;
  }
  const registerId = String(context.register?.id || '');
  const shift = await findActiveShift(companyId, registerId);
  if (!shift) {
    quoteError(res, 409, 'POS_SUPERMARKET_SHIFT_REQUIRED', 'Open a shift before completing a Supermarket sale.');
    return false;
  }
  const tillSession = await prisma.tillSession.findFirst({
    where: {
      companyId,
      registerId: String(context.register.code || ''),
      openedById: shift.openedById,
      openedAt: shift.openedAt,
      status: 'open',
    },
    select: { id: true },
  });
  if (!tillSession) {
    quoteError(res, 409, 'POS_SUPERMARKET_SHIFT_LINK_MISSING', 'The active cashier till could not be matched to this register shift. Refresh and verify the active cashier session.');
    return false;
  }
  const requestedWarehouseId = String(req.body?.warehouseId || '').trim();
  if (requestedWarehouseId && requestedWarehouseId !== warehouseId) {
    quoteError(res, 403, 'POS_SUPERMARKET_STORE_MISMATCH', 'Sales are restricted to the selected store.');
    return false;
  }

  req.user = {
    ...context.user,
    id: userId,
    company: { _id: companyId },
  };
  req.body = {
    ...req.body,
    registerId: String(context.register.code || ''),
    deviceId: String(context.posDevice?.deviceId || context.register.claimedDeviceId || ''),
    warehouseId,
    tillSession: {
      id: String(tillSession.id),
      openedAt: shift.openedAt,
      openingFloat: shift.openingFloat,
      status: shift.status,
    },
  };
  return true;
}

exports.createSale = async (req, res, next) => {
  try {
    if (!await bindSupermarketCheckoutContext(req, res)) return;
    return salesLegacyController.createDirectSale(req, res, next);
  } catch (error) {
    return next(error);
  }
};

exports.createPendingSale = async (req, res, next) => {
  try {
    if (!await bindSupermarketCheckoutContext(req, res)) return;
    return posPaymentsV2Controller.createPendingSale(req, res, next);
  } catch (error) {
    return next(error);
  }
};
