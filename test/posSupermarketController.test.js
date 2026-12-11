'use strict';

jest.mock('../lib/prisma', () => ({
  prisma: {
    warehouse: { findFirst: jest.fn(), findMany: jest.fn() },
    posShift: { findFirst: jest.fn() },
    tillSession: { findFirst: jest.fn() },
    category: { findMany: jest.fn() },
    systemSettings: { findUnique: jest.fn() },
    product: { findFirst: jest.fn() },
    posSupermarketFavorite: {
      findMany: jest.fn(),
      upsert: jest.fn(),
      deleteMany: jest.fn(),
    },
  },
}));

jest.mock('../models/StockBatch', () => ({ find: jest.fn() }));
jest.mock('../services/posTrackedStockService', () => ({
  findAvailableSerialsOutsideQuarantine: jest.fn(),
}));
jest.mock('../controllers/salesLegacyController', () => ({
  getPosProducts: jest.fn(),
  createDirectSale: jest.fn(),
}));
jest.mock('../controllers/posDiscountApplicationController', () => ({
  apply: jest.fn(),
}));
jest.mock('../controllers/posPaymentsV2Controller', () => ({
  createPendingSale: jest.fn(),
}));
jest.mock('../services/customerService', () => ({
  searchCustomers: jest.fn(),
  quickAddCustomer: jest.fn(),
}));

const { prisma } = require('../lib/prisma');
const customerService = require('../services/customerService');
const StockBatch = require('../models/StockBatch');
const { findAvailableSerialsOutsideQuarantine } = require('../services/posTrackedStockService');
const salesLegacyController = require('../controllers/salesLegacyController');
const posDiscountApplicationController = require('../controllers/posDiscountApplicationController');
const posPaymentsV2Controller = require('../controllers/posPaymentsV2Controller');
const {
  getAccess,
  getCatalog,
  scanCatalog,
  createBasketQuote,
  getDiscountSettings,
  applyBasketDiscount,
  getCategories,
  addStoreFavorite,
  addPersonalFavorite,
  searchCustomers,
  quickAddCustomer,
  createSale,
  createPendingSale,
} = require('../controllers/posSupermarketController');

const COMPANY_ID = 'a'.repeat(24);
const STORE_ID = 'b'.repeat(24);
const USER_ID = 'c'.repeat(24);
const PRODUCT_ID = 'd'.repeat(24);
const FAVORITE_ID = 'e'.repeat(24);

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function catalogRequest(query = {}, params = {}) {
  return {
    query,
    params,
    posAuthContext: {
      company: { id: COMPANY_ID },
      register: { id: 'register-1', branchId: STORE_ID },
      user: { id: USER_ID, name: 'Cashier' },
    },
  };
}

function mockCatalogResult(products) {
  salesLegacyController.getPosProducts.mockImplementation(async (_req, res) => res.json({
    success: true,
    pagination: { limit: 40, hasMore: false, nextCursor: null },
    data: products,
  }));
}

describe('Supermarket Till access context', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.warehouse.findFirst.mockResolvedValue({ id: STORE_ID });
    prisma.warehouse.findMany.mockResolvedValue([]);
    prisma.posShift.findFirst.mockResolvedValue({
      id: 'shift-1',
      status: 'open',
      openedAt: new Date('2025-01-01T10:00:00.000Z'),
      openedById: USER_ID,
      openingFloat: 0,
    });
    prisma.tillSession.findFirst.mockResolvedValue({ id: 'till-session-1' });
    StockBatch.find.mockImplementation(() => ({
      sort: () => ({
        lean: async () => [],
      }),
    }));
  });

  test('returns only the authenticated company/register store and active shift context', async () => {
    prisma.warehouse.findFirst.mockResolvedValue({ id: 'store-1', name: 'Kigali Store' });
    prisma.warehouse.findMany.mockResolvedValue([{ id: 'store-1', name: 'Kigali Store', code: 'KGL' }]);
    prisma.posShift.findFirst.mockResolvedValue({ id: 'shift-1', shiftNumber: 8, status: 'open' });
    const req = {
      posAuthContext: {
        company: { id: 'company-1' },
        register: { id: 'register-1', code: 'SM-01', name: 'Checkout 1', branchId: 'store-1' },
        user: { id: 'cashier-1', name: 'Aline' },
      },
    };
    const res = response();

    await getAccess(req, res, jest.fn());

    expect(prisma.warehouse.findFirst).toHaveBeenCalledWith({
      where: { id: 'store-1', companyId: 'company-1', isActive: true },
      select: { id: true, name: true },
    });
    expect(prisma.posShift.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyId: 'company-1', registerId: 'register-1', status: { in: ['open', 'reopened'] } },
    }));
    expect(res.body.data).toEqual({
      register: { id: 'register-1', code: 'SM-01', name: 'Checkout 1' },
      store: { id: 'store-1', name: 'Kigali Store', assigned: true },
      stores: [{ id: 'store-1', name: 'Kigali Store', code: 'KGL' }],
      cashier: { id: 'cashier-1', name: 'Aline' },
      shift: { id: 'shift-1', shiftNumber: 8, status: 'open' },
    });
  });

  test('searches company customers for the active Supermarket store and omits walk-in records', async () => {
    customerService.searchCustomers.mockResolvedValue([
      { id: 'walk-in', name: 'Walk-in', isWalkIn: true },
      { id: 'customer-1', name: 'Aline', isWalkIn: false },
    ]);
    const req = catalogRequest({ search: 'aline', warehouseId: STORE_ID, limit: '20' });
    const res = response();

    await searchCustomers(req, res, jest.fn());

    expect(customerService.searchCustomers).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      query: 'aline',
      limit: '20',
    });
    expect(res.body).toEqual({ success: true, data: [{ id: 'customer-1', name: 'Aline', isWalkIn: false }] });
  });

  test('quick-adds a customer within the authenticated company and returns the created record', async () => {
    const customer = { id: 'customer-2', name: 'Aline', phone: '+250781234567', isWalkIn: false };
    customerService.quickAddCustomer.mockResolvedValue(customer);
    const req = {
      ...catalogRequest(),
      body: { warehouseId: STORE_ID, name: 'Aline', phone: '0781234567' },
    };
    const res = response();

    await quickAddCustomer(req, res, jest.fn());

    expect(customerService.quickAddCustomer).toHaveBeenCalledWith({
      companyId: COMPANY_ID,
      userId: USER_ID,
      input: { name: 'Aline', phone: '0781234567' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual({ success: true, data: customer });
  });

  test('binds legacy checkout to the assigned store, active register, cashier, and shift', async () => {
    const req = {
      body: { warehouseId: STORE_ID, items: [{ productId: PRODUCT_ID, quantity: 1 }] },
      posAuthContext: {
        company: { id: COMPANY_ID },
        register: { id: 'register-1', code: 'SM-01', branchId: STORE_ID, claimedDeviceId: 'device-1' },
        posDevice: { deviceId: 'device-1' },
        user: { id: USER_ID, name: 'Cashier' },
      },
    };
    const res = response();
    salesLegacyController.createDirectSale.mockImplementation((_req, responseObject) => responseObject.json({ success: true }));

    await createSale(req, res, jest.fn());

    expect(salesLegacyController.createDirectSale).toHaveBeenCalledWith(req, res, expect.any(Function));
    expect(req.user).toMatchObject({ id: USER_ID, company: { _id: COMPANY_ID } });
    expect(req.body).toMatchObject({
      registerId: 'SM-01',
      deviceId: 'device-1',
      warehouseId: STORE_ID,
      tillSession: { id: 'till-session-1', status: 'open' },
    });
    expect(prisma.tillSession.findFirst).toHaveBeenCalledWith({
      where: {
        companyId: COMPANY_ID,
        registerId: 'SM-01',
        openedById: USER_ID,
        openedAt: expect.any(Date),
        status: 'open',
      },
      select: { id: true },
    });
  });

  test('routes a Supermarket pending sale through the canonical Payments V2 controller', async () => {
    const req = {
      body: { warehouseId: STORE_ID, items: [{ productId: PRODUCT_ID, quantity: 1 }] },
      posAuthContext: {
        company: { id: COMPANY_ID },
        register: { id: 'register-1', code: 'SM-01', branchId: STORE_ID, claimedDeviceId: 'device-1' },
        posDevice: { deviceId: 'device-1' },
        user: { id: USER_ID, name: 'Cashier' },
      },
    };
    const res = response();
    posPaymentsV2Controller.createPendingSale.mockImplementation((_req, responseObject) => responseObject.json({ success: true }));

    await createPendingSale(req, res, jest.fn());

    expect(posPaymentsV2Controller.createPendingSale).toHaveBeenCalledWith(req, res, expect.any(Function));
    expect(req.body).toMatchObject({ warehouseId: STORE_ID, registerId: 'SM-01', deviceId: 'device-1' });
    expect(req.body.tillSession.id).toBe('till-session-1');
    expect(prisma.tillSession.findFirst).toHaveBeenCalledWith({
      where: {
        companyId: COMPANY_ID,
        registerId: 'SM-01',
        openedById: USER_ID,
        openedAt: expect.any(Date),
        status: 'open',
      },
      select: { id: true },
    });
  });

  test('binds checkout to a client-selected active store', async () => {
    const selectedStoreId = 'f'.repeat(24);
    prisma.warehouse.findFirst.mockResolvedValue({ id: selectedStoreId });
    salesLegacyController.createDirectSale.mockImplementation((_req, responseObject) => responseObject.json({ success: true }));
    const req = {
      body: { warehouseId: selectedStoreId, items: [{ productId: PRODUCT_ID, quantity: 1 }] },
      posAuthContext: {
        company: { id: COMPANY_ID },
        register: { id: 'register-1', code: 'SM-01', branchId: STORE_ID },
        user: { id: USER_ID, name: 'Cashier' },
      },
    };
    const res = response();

    await createSale(req, res, jest.fn());

    expect(prisma.warehouse.findFirst).toHaveBeenCalledWith({
      where: { id: selectedStoreId, companyId: COMPANY_ID, isActive: true },
      select: { id: true },
    });
    expect(req.body.warehouseId).toBe(selectedStoreId);
    expect(salesLegacyController.createDirectSale).toHaveBeenCalledWith(req, res, expect.any(Function));
  });

  test('blocks legacy checkout when the active till is not linked to the register shift', async () => {
    prisma.tillSession.findFirst.mockResolvedValue(null);
    const req = {
      body: { warehouseId: STORE_ID, items: [{ productId: PRODUCT_ID, quantity: 1 }] },
      posAuthContext: {
        company: { id: COMPANY_ID },
        register: { id: 'register-1', code: 'SM-01', branchId: STORE_ID },
        user: { id: USER_ID, name: 'Cashier' },
      },
    };
    const res = response();

    await createSale(req, res, jest.fn());

    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('POS_SUPERMARKET_SHIFT_LINK_MISSING');
    expect(salesLegacyController.createDirectSale).not.toHaveBeenCalled();
  });

  describe('Supermarket Till catalog', () => {
    beforeEach(() => {
      jest.clearAllMocks();
      prisma.warehouse.findFirst.mockResolvedValue({ id: STORE_ID });
      prisma.posShift.findFirst.mockResolvedValue({ id: 'shift-1' });
      StockBatch.find.mockImplementation(() => ({
        sort: () => ({
          lean: async () => [],
        }),
      }));
      findAvailableSerialsOutsideQuarantine.mockResolvedValue([]);
    });

    test('binds catalog search to the authenticated company and assigned active store', async () => {
      prisma.warehouse.findFirst.mockResolvedValue({ id: STORE_ID });
      prisma.posSupermarketFavorite.findMany.mockResolvedValue([{ productId: PRODUCT_ID, ownerType: 'STORE' }]);
      mockCatalogResult([{ _id: PRODUCT_ID, name: 'Apples', isAvailable: true }]);
      const req = catalogRequest({ search: 'apple', limit: '20' });
      const res = response();

      await getCatalog(req, res, jest.fn());

      expect(prisma.warehouse.findFirst).toHaveBeenCalledWith({
        where: { id: STORE_ID, companyId: COMPANY_ID, isActive: true },
        select: { id: true },
      });
      expect(salesLegacyController.getPosProducts.mock.calls[0][0]).toMatchObject({
        user: { company: { _id: COMPANY_ID } },
        query: { search: 'apple', warehouseId: STORE_ID, excludeArchived: 'true', supermarketSearch: 'true', limit: '20' },
      });
      expect(res.body.data.products[0].supermarketFavorites).toEqual({ store: true, personal: false });
    });

    test('loads the catalog for a selected active store in the authenticated company', async () => {
      const selectedStoreId = 'f'.repeat(24);
      prisma.warehouse.findFirst.mockResolvedValue({ id: selectedStoreId });
      prisma.posSupermarketFavorite.findMany.mockResolvedValue([]);
      mockCatalogResult([{ _id: PRODUCT_ID, name: 'Apples', isAvailable: true }]);
      const req = catalogRequest({ warehouseId: selectedStoreId, search: 'apple', limit: '20' });
      const res = response();

      await getCatalog(req, res, jest.fn());

      expect(prisma.warehouse.findFirst).toHaveBeenCalledWith({
        where: { id: selectedStoreId, companyId: COMPANY_ID, isActive: true },
        select: { id: true },
      });
      expect(salesLegacyController.getPosProducts.mock.calls[0][0].query.warehouseId).toBe(selectedStoreId);
      expect(res.body.data.products[0]._id).toBe(PRODUCT_ID);
    });

    test('binds catalog search to a client-selected active store', async () => {
      const selectedStoreId = 'f'.repeat(24);
      prisma.warehouse.findFirst.mockResolvedValue({ id: selectedStoreId });
      prisma.posSupermarketFavorite.findMany.mockResolvedValue([]);
      mockCatalogResult([]);
      const req = catalogRequest({ warehouseId: selectedStoreId });
      const res = response();

      await getCatalog(req, res, jest.fn());

      expect(prisma.warehouse.findFirst).toHaveBeenCalledWith({
        where: { id: selectedStoreId, companyId: COMPANY_ID, isActive: true },
        select: { id: true },
      });
      expect(salesLegacyController.getPosProducts.mock.calls[0][0].query.warehouseId).toBe(selectedStoreId);
    });

    test('uses exact-only product lookup for scanner input', async () => {
      prisma.warehouse.findFirst.mockResolvedValue({ id: STORE_ID });
      prisma.posSupermarketFavorite.findMany.mockResolvedValue([]);
      mockCatalogResult([]);
      const req = catalogRequest({ code: '0123456789' });
      const res = response();

      await scanCatalog(req, res, jest.fn());

      expect(salesLegacyController.getPosProducts.mock.calls[0][0].query).toMatchObject({
        search: '0123456789',
        exactOnly: 'true',
        warehouseId: STORE_ID,
        excludeArchived: 'true',
      });
      expect(res.body.data.products).toEqual([]);
    });

    test('quotes server prices, quantity tiers, tax, and assigned store stock', async () => {
      mockCatalogResult([{
        _id: PRODUCT_ID,
        name: 'Apples',
        unit: 'kg',
        sellingPrice: 1200,
        wholesale: { tiers: [{ minBaseQuantity: 0.5, unitPrice: 1000 }] },
        taxCode: 'B',
        currentStock: 3,
        isStockable: true,
        trackingType: 'none',
      }]);
      const req = {
        ...catalogRequest(),
        body: { warehouseId: STORE_ID, items: [{ productId: PRODUCT_ID, quantity: 0.75 }] },
      };
      const res = response();

      await createBasketQuote(req, res, jest.fn());

      expect(salesLegacyController.getPosProducts.mock.calls[0][0].query).toMatchObject({
        productIds: PRODUCT_ID,
        warehouseId: STORE_ID,
        excludeArchived: 'true',
        supermarketSearch: 'true',
      });
      expect(res.body.data.lines[0]).toMatchObject({
        productId: PRODUCT_ID,
        quantity: 0.75,
        unitPrice: 1000,
        subtotal: 750,
        taxRate: 18,
        taxAmount: 135,
        lineTotal: 885,
        availableQuantity: 3,
      });
      expect(res.body.data.totals).toEqual({ subtotal: 750, discountAmount: 0, tax: 135, total: 885 });
    });

    test('quotes a basket against the client-selected active store', async () => {
      const selectedStoreId = 'f'.repeat(24);
      prisma.warehouse.findFirst.mockResolvedValue({ id: selectedStoreId });
      mockCatalogResult([{
        _id: PRODUCT_ID, name: 'Bread', unit: 'loaf', sellingPrice: 500,
        currentStock: 5, isStockable: true, trackingType: 'none',
      }]);
      const res = response();
      await createBasketQuote({
        ...catalogRequest(),
        body: { warehouseId: selectedStoreId, items: [{ productId: PRODUCT_ID, quantity: 1 }] },
      }, res, jest.fn());

      expect(prisma.warehouse.findFirst).toHaveBeenCalledWith({
        where: { id: selectedStoreId, companyId: COMPANY_ID, isActive: true },
        select: { id: true },
      });
      expect(salesLegacyController.getPosProducts.mock.calls[0][0].query.warehouseId).toBe(selectedStoreId);
      expect(res.statusCode).toBe(200);
    });

    test('rejects basket quantity above server-available stock', async () => {
      mockCatalogResult([{
        _id: PRODUCT_ID, name: 'Bread', unit: 'loaf', sellingPrice: 500,
        currentStock: 1, isStockable: true, trackingType: 'none',
      }]);
      const res = response();
      await createBasketQuote({
        ...catalogRequest(),
        body: { items: [{ productId: PRODUCT_ID, quantity: 2 }] },
      }, res, jest.fn());

      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({
        code: 'POS_SUPERMARKET_STOCK_SHORTAGE',
        requestedQuantity: 2,
        availableQuantity: 1,
      });
    });

    test('automatically selects available serials for serialized units', async () => {
      mockCatalogResult([{
        _id: PRODUCT_ID, name: 'Phone', unit: 'piece', sellingPrice: 10000,
        currentStock: 2, isStockable: true, trackingType: 'serial',
      }]);
      findAvailableSerialsOutsideQuarantine.mockResolvedValue([{ serialNo: 'SERIAL-001' }]);
      const res = response();
      await createBasketQuote({
        ...catalogRequest(),
        body: { items: [{ productId: PRODUCT_ID, quantity: 1 }] },
      }, res, jest.fn());

      expect(res.statusCode).toBe(200);
      expect(res.body.data.lines[0].tracking).toEqual({
        type: 'serial',
        serialNumbers: ['SERIAL-001'],
        batches: [],
      });
      expect(findAvailableSerialsOutsideQuarantine).toHaveBeenCalledWith({
        companyId: COMPANY_ID,
        productId: PRODUCT_ID,
        warehouseId: STORE_ID,
        limit: 1,
      });
    });

    test('blocks the quote when fewer serials are available than the requested quantity', async () => {
      mockCatalogResult([{
        _id: PRODUCT_ID, name: 'Phone', unit: 'piece', sellingPrice: 10000,
        currentStock: 3, isStockable: true, trackingType: 'serial',
      }]);
      findAvailableSerialsOutsideQuarantine.mockResolvedValue([{ serialNo: 'SERIAL-001' }]);
      const res = response();

      await createBasketQuote({
        ...catalogRequest(),
        body: { items: [{ productId: PRODUCT_ID, quantity: 2 }] },
      }, res, jest.fn());

      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({
        code: 'POS_SUPERMARKET_SERIAL_STOCK_UNAVAILABLE',
        requestedQuantity: 2,
        availableQuantity: 1,
      });
    });

    test('rejects selected serials that are no longer available at the assigned store', async () => {
      mockCatalogResult([{
        _id: PRODUCT_ID, name: 'Phone', unit: 'piece', sellingPrice: 10000,
        currentStock: 2, isStockable: true, trackingType: 'serial',
      }]);
      findAvailableSerialsOutsideQuarantine.mockResolvedValue([]);
      const res = response();
      await createBasketQuote({
        ...catalogRequest(),
        body: { items: [{ productId: PRODUCT_ID, quantity: 1, serialNumbers: ['serial-a'] }] },
      }, res, jest.fn());

      expect(res.statusCode).toBe(409);
      expect(res.body).toMatchObject({
        code: 'POS_SUPERMARKET_SERIAL_UNAVAILABLE',
        unavailableSerials: ['SERIAL-A'],
      });
      expect(findAvailableSerialsOutsideQuarantine).toHaveBeenCalledWith({
        companyId: COMPANY_ID,
        productId: PRODUCT_ID,
        warehouseId: STORE_ID,
        serialNumbers: ['SERIAL-A'],
      });
    });

    test('returns a quote for a selected serial that is available at the assigned store', async () => {
      mockCatalogResult([{
        _id: PRODUCT_ID, name: 'Phone', unit: 'piece', sellingPrice: 10000,
        currentStock: 2, isStockable: true, trackingType: 'serial',
      }]);
      findAvailableSerialsOutsideQuarantine.mockResolvedValue([{ serialNo: 'SERIAL-001' }]);
      const res = response();

      await createBasketQuote({
        ...catalogRequest(),
        body: { items: [{ productId: PRODUCT_ID, quantity: 1, serialNumbers: ['serial-001'] }] },
      }, res, jest.fn());

      expect(res.body.data.lines[0].tracking).toEqual({
        type: 'serial',
        serialNumbers: ['SERIAL-001'],
        batches: [],
      });
    });

    test('previews FEFO lot allocation while excluding recalled, expired, and reserved quantity', async () => {
      const now = Date.now();
      const eligibleFirst = {
        _id: '1'.repeat(24), batchNo: 'LOT-A', qtyOnHand: 3, reservedQuantity: 1,
        expiryDate: new Date(now + 86_400_000), recallStatus: 'active', isQuarantined: false,
      };
      const eligibleNext = {
        _id: '2'.repeat(24), batchNo: 'LOT-B', qtyOnHand: 4, reservedQuantity: 0,
        expiryDate: new Date(now + 2 * 86_400_000), recallStatus: 'active', isQuarantined: false,
      };
      StockBatch.find.mockImplementation(() => ({
        sort: () => ({
          lean: async () => [
            eligibleFirst,
            eligibleNext,
            { _id: '3'.repeat(24), batchNo: 'RECALLED', qtyOnHand: 9, recallStatus: 'recalled', expiryDate: null },
            { _id: '4'.repeat(24), batchNo: 'EXPIRED', qtyOnHand: 9, recallStatus: 'active', expiryDate: new Date(now - 86_400_000) },
          ],
        }),
      }));
      mockCatalogResult([{
        _id: PRODUCT_ID, name: 'Canned goods', unit: 'can', sellingPrice: 1000,
        currentStock: 20, isStockable: true, trackingType: 'batch',
      }]);
      const res = response();

      await createBasketQuote({
        ...catalogRequest(),
        body: { items: [{ productId: PRODUCT_ID, quantity: 4 }] },
      }, res, jest.fn());

      expect(res.body.data.lines[0]).toMatchObject({
        availableQuantity: 6,
        tracking: {
          type: 'batch',
          batches: [
            { batchId: eligibleFirst._id, batchNo: 'LOT-A', quantity: 2 },
            { batchId: eligibleNext._id, batchNo: 'LOT-B', quantity: 2 },
          ],
        },
      });
      expect(StockBatch.find).toHaveBeenCalledWith({
        company: COMPANY_ID,
        product: PRODUCT_ID,
        warehouse: STORE_ID,
        qtyOnHand: { $gt: 0 },
        isQuarantined: false,
      });
    });

    test('returns discount reasons and feature flags from the company settings for the supermarket till', async () => {
      prisma.systemSettings.findUnique.mockResolvedValue({
        posDiscountSettings: {
          discountReasons: ['Damaged packaging'],
          tillTypeFeatures: { supermarket: { manualDiscounts: true } },
        },
      });
      const res = response();

      await getDiscountSettings(catalogRequest(), res, jest.fn());

      expect(prisma.systemSettings.findUnique).toHaveBeenCalledWith({
        where: { companyId: COMPANY_ID },
        select: { posDiscountSettings: true },
      });
      expect(res.body.data).toMatchObject({
        features: { manualDiscounts: true },
        discountReasons: ['Damaged packaging'],
      });
    });

    test('binds discount application to the register store and authoritative active shift', async () => {
      const openedAt = new Date('2025-01-01T10:00:00.000Z');
      prisma.posShift.findFirst.mockResolvedValue({
        id: 'shift-1',
        status: 'open',
        openedAt,
        openingFloat: 2000,
      });
      posDiscountApplicationController.apply.mockImplementation(async (req, res) => res.json({
        success: true,
        data: { request: req.body },
      }));
      const req = {
        ...catalogRequest(),
        body: {
          warehouseId: STORE_ID,
          items: [{ productId: PRODUCT_ID, quantity: 1 }],
          cartDiscountPct: 10,
          cartDiscountReason: 'Damaged packaging',
          tillSession: { id: 'forged-shift', status: 'open' },
        },
      };
      const res = response();

      await applyBasketDiscount(req, res, jest.fn());

      expect(posDiscountApplicationController.apply).toHaveBeenCalledTimes(1);
      expect(req.body).toMatchObject({
        warehouseId: STORE_ID,
        tillSession: {
          id: 'shift-1',
          status: 'open',
          openedAt: openedAt.toISOString(),
          openingFloat: 2000,
        },
      });
      expect(res.body.data.request.tillSession.id).toBe('shift-1');
    });

    test('forwards discount requests for a client-selected active store', async () => {
      const selectedStoreId = 'f'.repeat(24);
      prisma.warehouse.findFirst.mockResolvedValue({ id: selectedStoreId });
      posDiscountApplicationController.apply.mockImplementation(async (req, res) => res.json({
        success: true,
        data: { request: req.body },
      }));
      const res = response();

      await applyBasketDiscount({
        ...catalogRequest(),
        body: { warehouseId: selectedStoreId, items: [] },
      }, res, jest.fn());

      expect(prisma.warehouse.findFirst).toHaveBeenCalledWith({
        where: { id: selectedStoreId, companyId: COMPANY_ID, isActive: true },
        select: { id: true },
      });
      expect(posDiscountApplicationController.apply).toHaveBeenCalledTimes(1);
      expect(res.body.data.request.warehouseId).toBe(selectedStoreId);
    });

    test('lists only active categories from the authenticated company', async () => {
      prisma.warehouse.findFirst.mockResolvedValue({ id: STORE_ID });
      prisma.category.findMany.mockResolvedValue([{ id: PRODUCT_ID, name: 'Produce', parentId: null }]);
      const res = response();

      await getCategories(catalogRequest(), res, jest.fn());

      expect(prisma.category.findMany).toHaveBeenCalledWith({
        where: {
          companyId: COMPANY_ID,
          isActive: true,
          products: { some: { isActive: true, isArchived: false } },
        },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, parentId: true },
      });
      expect(res.body.data).toEqual([{ id: PRODUCT_ID, name: 'Produce', parentId: null }]);
    });

    test('saves store favorites using the assigned store as owner, not a client-provided scope', async () => {
      prisma.warehouse.findFirst.mockResolvedValue({ id: STORE_ID });
      prisma.product.findFirst.mockResolvedValue({ id: PRODUCT_ID });
      prisma.posSupermarketFavorite.upsert.mockResolvedValue({});
      const req = catalogRequest({}, { productId: PRODUCT_ID });
      const res = response();

      await addStoreFavorite(req, res, jest.fn());

      expect(prisma.product.findFirst).toHaveBeenCalledWith({
        where: { id: PRODUCT_ID, companyId: COMPANY_ID, isActive: true, isArchived: false },
        select: { id: true },
      });
      expect(prisma.posSupermarketFavorite.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          companyId_ownerType_ownerId_productId: {
            companyId: COMPANY_ID,
            ownerType: 'STORE',
            ownerId: STORE_ID,
            productId: PRODUCT_ID,
          },
        },
        create: expect.objectContaining({ companyId: COMPANY_ID, warehouseId: STORE_ID, ownerType: 'STORE', ownerId: STORE_ID, productId: PRODUCT_ID }),
      }));
      expect(res.body.data).toEqual({ productId: PRODUCT_ID, scope: 'STORE', favorite: true });
    });

    test('stores personal favorites by cashier across store assignments', async () => {
      prisma.warehouse.findFirst.mockResolvedValue({ id: STORE_ID });
      prisma.product.findFirst.mockResolvedValue({ id: PRODUCT_ID });
      prisma.posSupermarketFavorite.upsert.mockResolvedValue({});
      const req = catalogRequest({}, { productId: PRODUCT_ID });
      const res = response();

      await addPersonalFavorite(req, res, jest.fn());

      expect(prisma.posSupermarketFavorite.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          companyId_ownerType_ownerId_productId: {
            companyId: COMPANY_ID,
            ownerType: 'CASHIER',
            ownerId: USER_ID,
            productId: PRODUCT_ID,
          },
        },
        create: expect.objectContaining({
          companyId: COMPANY_ID,
          warehouseId: null,
          ownerType: 'CASHIER',
          ownerId: USER_ID,
          productId: PRODUCT_ID,
        }),
      }));
    });

    test('pages favorite products with a bounded cursor and returns the next favorite cursor', async () => {
      prisma.warehouse.findFirst.mockResolvedValue({ id: STORE_ID });
      prisma.posSupermarketFavorite.findMany
        .mockResolvedValueOnce([
          { id: FAVORITE_ID, productId: PRODUCT_ID },
          { id: 'f'.repeat(24), productId: '9'.repeat(24) },
        ])
        .mockResolvedValueOnce([{ productId: PRODUCT_ID, ownerType: 'STORE' }]);
      mockCatalogResult([{ _id: PRODUCT_ID, name: 'Apples', isAvailable: true }]);
      const res = response();

      await getCatalog(catalogRequest({ favoriteScope: 'STORE', limit: '1' }), res, jest.fn());

      expect(prisma.posSupermarketFavorite.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
        where: { companyId: COMPANY_ID, warehouseId: STORE_ID, ownerType: 'STORE', ownerId: STORE_ID },
        take: 2,
        select: { id: true, productId: true },
      }));
      expect(res.body.data.pagination).toEqual({ limit: 1, hasMore: true, nextCursor: FAVORITE_ID });
      expect(salesLegacyController.getPosProducts.mock.calls[0][0].query.productIds).toBe(PRODUCT_ID);
    });
  });

  test('reports missing store and shift without substituting another company or register', async () => {
    prisma.warehouse.findFirst.mockResolvedValue(null);
    prisma.posShift.findFirst.mockResolvedValue(null);
    const req = {
      posAuthContext: {
        company: { id: 'company-2' },
        register: { id: 'register-2', code: 'SM-02', name: 'Checkout 2', branchId: 'foreign-store' },
        user: { id: 'cashier-2', name: 'Jean' },
      },
    };
    const res = response();

    await getAccess(req, res, jest.fn());

    expect(prisma.warehouse.findFirst).toHaveBeenCalledWith({
      where: { id: 'foreign-store', companyId: 'company-2', isActive: true },
      select: { id: true, name: true },
    });
    expect(prisma.posShift.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyId: 'company-2', registerId: 'register-2', status: { in: ['open', 'reopened'] } },
    }));
    expect(res.body.data.stores).toEqual([]);
    expect(res.body.data.store).toEqual({ id: null, name: null, assigned: false });
    expect(res.body.data.shift).toBeNull();
  });

  test('forwards persistence failures instead of returning a success-shaped context', async () => {
    const error = new Error('database unavailable');
    prisma.posShift.findFirst.mockRejectedValue(error);
    const next = jest.fn();

    await getAccess({
      posAuthContext: {
        company: { id: 'company-1' },
        register: { id: 'register-1', name: 'Checkout 1', branchId: null },
        user: { id: 'cashier-1', name: 'Aline' },
      },
    }, response(), next);

    expect(next).toHaveBeenCalledWith(error);
  });
});
