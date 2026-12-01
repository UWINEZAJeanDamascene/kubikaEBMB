'use strict';

jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../services/posRestaurantSetupService', () => ({ getSetup: jest.fn() }));
jest.mock('../services/moduleEntitlementService', () => ({
  hasModule: jest.fn().mockResolvedValue(false),
}));
jest.mock('../services/socketService', () => ({
  emitToCompany: jest.fn(),
  emitToRestaurantPos: jest.fn(),
  emitToRestaurantStation: jest.fn(),
  hasRestaurantDisplay: jest.fn(() => false),
}));
jest.mock('../services/posAuditService', () => ({ writePosAuditLog: jest.fn() }));

const { prisma } = require('../lib/prisma');
const socketService = require('../services/socketService');
const setupService = require('../services/posRestaurantSetupService');
const moduleEntitlementService = require('../services/moduleEntitlementService');
const { writePosAuditLog } = require('../services/posAuditService');
const orderService = require('../services/posRestaurantOrderService');

const COMPANY_ID = 'a'.repeat(24);
const REGISTER_ID = 'b'.repeat(24);
const USER_ID = 'c'.repeat(24);
const ORDER_ID = 'd'.repeat(24);
const TABLE_ID = 'e'.repeat(24);
const PRODUCT_ID = 'f'.repeat(24);
const MENU_ITEM_ID = '1'.repeat(24);
const TICKET_ID = '2'.repeat(24);

function createTransactionClient() {
  return {
    restaurantOrder: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    restaurantOrderEvent: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    restaurantKitchenTicket: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    restaurantTable: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    restaurantReservation: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    restaurantBill: { findMany: jest.fn() },
    invoice: { findFirst: jest.fn(), update: jest.fn() },
    restaurantMenuItem: { findMany: jest.fn().mockResolvedValue([]) },
    restaurantMenuVariant: { findMany: jest.fn().mockResolvedValue([]) },
    restaurantMenuVariantRecipeIngredient: { findMany: jest.fn().mockResolvedValue([]) },
    restaurantMenuComboGroup: { findMany: jest.fn().mockResolvedValue([]) },
    restaurantMenuComboOption: { findMany: jest.fn().mockResolvedValue([]) },
    restaurantCourse: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    restaurantRecipeIngredient: { findMany: jest.fn().mockResolvedValue([]) },
    restaurantHappyHourPromotion: { findMany: jest.fn().mockResolvedValue([]) },
    restaurantInventorySettings: { findUnique: jest.fn().mockResolvedValue(null) },
    restaurantStockCommitment: {
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    stockLevel: {
      upsert: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    stockMovement: { create: jest.fn() },
    company: { findUnique: jest.fn().mockResolvedValue({ timezone: 'Africa/Kigali', ebmEnabled: false }) },
    posRegister: { findFirst: jest.fn().mockResolvedValue({ id: REGISTER_ID, systemTillType: 'restaurant', branchId: REGISTER_ID }) },
    systemSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    posPrintPrinter: { findFirst: jest.fn().mockResolvedValue(null) },
    posPrintJob: { create: jest.fn() },
    product: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    restaurantMenuCategory: { findMany: jest.fn() },
    restaurantMenuItemModifierGroup: { findMany: jest.fn() },
    taxRate: { findMany: jest.fn().mockResolvedValue([]) },
    restaurantModifierGroup: { findMany: jest.fn() },
    restaurantModifierOption: { findMany: jest.fn() },
    restaurantModifierStockEffect: { findMany: jest.fn() },
  };
}

const actor = { userId: USER_ID, registerId: REGISTER_ID, name: 'Waiter', trainingMode: false };

describe('Restaurant order service', () => {
  let tx;

  beforeEach(() => {
    jest.clearAllMocks();
    moduleEntitlementService.hasModule.mockResolvedValue(false);
    tx = createTransactionClient();
    prisma.product = { findMany: jest.fn().mockResolvedValue([]) };
    prisma.user = { findMany: jest.fn().mockResolvedValue([]) };
    prisma.restaurantReservation = { findMany: jest.fn().mockResolvedValue([]) };
    tx.stockLevel.findUnique.mockResolvedValue({
      qtyOnHand: 0,
      qtyReserved: 0,
      avgCost: 0,
    });
    tx.$queryRawUnsafe = jest.fn().mockResolvedValue([{}]);
    prisma.$transaction = jest.fn((callback) => callback(tx));
  });

  test('claims a free table atomically and records the opening snapshot', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue(null);
    tx.restaurantTable.findFirst.mockResolvedValue({ id: TABLE_ID, state: 'free', capacity: 4 });
    tx.restaurantTable.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantOrder.create.mockImplementation(({ data }) => Promise.resolve(data));

    const order = await orderService.openOrder(COMPANY_ID, {
      orderKind: 'dining',
      tableId: TABLE_ID,
      guestCount: 2,
    }, actor, 'restaurant-open-order-0001');

    expect(tx.restaurantTable.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TABLE_ID, companyId: COMPANY_ID, state: 'free' },
      data: expect.objectContaining({ state: 'occupied', guestCount: 2 }),
    }));
    expect(tx.restaurantOrderEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        companyId: COMPANY_ID,
        orderId: order.id,
        eventType: 'ORDER_OPENED',
        payloadJson: expect.objectContaining({ snapshot: { items: [], rounds: [], trainingMode: false } }),
      }),
    }));
  });

  test('keeps a ready station ticket visible after its order is closed and the table is free', async () => {
    const closedOrderId = '9'.repeat(24);
    const ticket = {
      id: '8'.repeat(24),
      orderId: closedOrderId,
      station: 'bar',
      status: 'ready',
      payloadJson: { tableName: 'T3', items: [{ name: 'Tea' }] },
    };
    setupService.getSetup.mockResolvedValue({
      companyTimeZone: 'Africa/Kigali',
      categories: [],
      courses: [],
      menuItems: [],
      areas: [{
        id: 'a'.repeat(24),
        name: 'Main dining',
        isActive: true,
        tables: [{ id: TABLE_ID, state: 'free' }],
      }],
      inventorySettings: {},
    });
    prisma.restaurantOrder = {
      findMany: jest.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{
          id: closedOrderId,
          registerId: REGISTER_ID,
          status: 'paid',
          version: 3,
        }]),
    };
    prisma.restaurantOrderEvent = {
      findMany: jest.fn().mockResolvedValue([{
        orderId: closedOrderId,
        version: 3,
        payloadJson: { snapshot: { items: [], rounds: [], trainingMode: false } },
      }]),
    };
    prisma.restaurantKitchenTicket = {
      findMany: jest.fn().mockResolvedValue([ticket]),
    };

    const overview = await orderService.getOverview(COMPANY_ID, actor);

    expect(overview.areas[0].tables[0].state).toBe('free');
    expect(overview.orders).toEqual([]);
    expect(overview.readyTickets).toEqual([ticket]);
  });

  test('includes the assigned waiter name in the order overview', async () => {
    setupService.getSetup.mockResolvedValue({
      companyTimeZone: 'Africa/Kigali',
      categories: [],
      courses: [],
      menuItems: [],
      areas: [],
      inventorySettings: {},
    });
    prisma.restaurantOrder = {
      findMany: jest.fn().mockResolvedValue([{
        id: ORDER_ID,
        companyId: COMPANY_ID,
        registerId: REGISTER_ID,
        status: 'open',
        version: 1,
        waiterId: USER_ID,
        orderKind: 'quick_sale',
      }]),
    };
    prisma.restaurantOrderEvent = {
      findMany: jest.fn().mockResolvedValue([{
        orderId: ORDER_ID,
        payloadJson: { snapshot: { items: [], rounds: [], trainingMode: false } },
      }]),
    };
    prisma.restaurantKitchenTicket = { findMany: jest.fn().mockResolvedValue([]) };
    prisma.user.findMany.mockResolvedValue([{ id: USER_ID, name: 'Aline' }]);

    const overview = await orderService.getOverview(COMPANY_ID, actor);

    expect(prisma.user.findMany).toHaveBeenCalledWith({
      where: { companyId: COMPANY_ID, id: { in: [USER_ID] } },
      select: { id: true, name: true },
    });
    expect(overview.orders[0].waiterName).toBe('Aline');
  });

  test('reuses an empty open order and releases its stale table claim', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: TABLE_ID,
      status: 'open',
      version: 1,
      guestCount: 2,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: { snapshot: { items: [], rounds: [], trainingMode: false } },
    });
    tx.restaurantTable.findFirst.mockResolvedValue({ id: TABLE_ID, state: 'occupied' });
    tx.restaurantTable.updateMany.mockResolvedValue({ count: 1 });

    const order = await orderService.openOrder(COMPANY_ID, {
      orderKind: 'dining',
      tableId: TABLE_ID,
      guestCount: 2,
    }, actor, 'restaurant-reuse-empty-order-0001');

    expect(order.id).toBe(ORDER_ID);
    expect(tx.restaurantOrder.create).not.toHaveBeenCalled();
    expect(tx.restaurantTable.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TABLE_ID, companyId: COMPANY_ID, state: 'occupied' },
      data: expect.objectContaining({ state: 'free', guestCount: 0 }),
    }));
  });

  test('keeps a training dining order off the real table state', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue(null);
    tx.restaurantTable.findFirst.mockResolvedValue({ id: TABLE_ID, state: 'free', capacity: 4 });
    tx.restaurantOrder.create.mockImplementation(({ data }) => Promise.resolve(data));

    const trainingActor = { ...actor, trainingMode: true };
    const order = await orderService.openOrder(COMPANY_ID, {
      orderKind: 'dining',
      tableId: TABLE_ID,
      guestCount: 2,
    }, trainingActor, 'restaurant-training-open-0001');

    expect(tx.restaurantTable.updateMany).not.toHaveBeenCalled();
    expect(tx.restaurantOrder.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ tableId: null }),
    }));
    expect(order.tableId).toBe(TABLE_ID);
    expect(order.trainingMode).toBe(true);
    expect(tx.restaurantOrderEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        payloadJson: expect.objectContaining({
          snapshot: expect.objectContaining({ trainingMode: true, trainingTableId: TABLE_ID }),
        }),
      }),
    }));
    expect(socketService.emitToRestaurantPos).not.toHaveBeenCalled();
  });

  test('persists counter orders using the database quick-sale kind', async () => {
    tx.restaurantOrder.create.mockImplementation(({ data }) => Promise.resolve(data));

    const order = await orderService.openOrder(COMPANY_ID, {
      orderKind: 'counter',
    }, actor, 'restaurant-counter-order-0001');

    expect(tx.restaurantOrder.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ orderKind: 'quick_sale', tableId: null }),
    }));
    expect(order.orderKind).toBe('quick_sale');
  });

  test('persists takeaway orders using the distinct takeaway kind', async () => {
    tx.restaurantOrder.create.mockImplementation(({ data }) => Promise.resolve(data));

    const order = await orderService.openOrder(COMPANY_ID, {
      orderKind: 'takeaway',
      customerName: 'Aline',
      customerPhone: '+250700000000',
    }, actor, 'restaurant-takeaway-order-0001');

    expect(tx.restaurantOrder.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        orderKind: 'takeaway',
        customerName: 'Aline',
        customerPhone: '+250700000000',
        tableId: null,
      }),
    }));
    expect(order.orderKind).toBe('takeaway');
  });

  test('requires contact details for delivery orders', async () => {
    await expect(orderService.openOrder(COMPANY_ID, {
      orderKind: 'delivery',
      customerPhone: '',
      deliveryAddress: '',
    }, actor, 'restaurant-delivery-invalid-0001')).rejects.toMatchObject({
      code: 'RESTAURANT_ORDER_INVALID',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('captures delivery details on the order', async () => {
    tx.restaurantOrder.create.mockImplementation(({ data }) => Promise.resolve(data));

    const order = await orderService.openOrder(COMPANY_ID, {
      orderKind: 'delivery',
      customerName: 'Aline',
      customerPhone: '+250700000000',
      deliveryAddress: 'KG 12 Ave',
    }, actor, 'restaurant-delivery-order-0001');

    expect(tx.restaurantOrder.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        orderKind: 'delivery',
        customerName: 'Aline',
        customerPhone: '+250700000000',
        deliveryAddress: 'KG 12 Ave',
      }),
    }));
    expect(order.customerPhone).toBe('+250700000000');
  });

  test('merges additive offline item submissions from separate devices against the latest order snapshot', async () => {
    const order = {
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: null,
      orderKind: 'bar_tab',
      status: 'open',
      version: 1,
      guestCount: 1,
      waiterId: USER_ID,
    };
    let snapshot = { items: [], rounds: [], trainingMode: false };
    tx.$queryRawUnsafe.mockResolvedValue([{ id: ORDER_ID }]);
    tx.restaurantMenuCategory.findMany.mockResolvedValue([]);
    tx.restaurantMenuItemModifierGroup.findMany.mockResolvedValue([]);
    tx.restaurantOrder.findFirst.mockImplementation(async () => ({ ...order }));
    tx.restaurantOrderEvent.findFirst.mockImplementation(async () => ({
      payloadJson: { snapshot },
    }));
    tx.restaurantOrder.updateMany.mockImplementation(async ({ data }) => {
      order.version = data.version;
      return { count: 1 };
    });
    tx.restaurantOrderEvent.create.mockImplementation(async ({ data }) => {
      snapshot = data.payloadJson.snapshot;
      return data;
    });

    await orderService.addUnsentItems(COMPANY_ID, ORDER_ID, {
      items: [{ type: 'custom', name: 'First device item', station: 'kitchen', quantity: 1 }],
    }, actor, 'restaurant-device-one-add-0001');
    const secondDeviceResult = await orderService.addUnsentItems(COMPANY_ID, ORDER_ID, {
      items: [{ type: 'custom', name: 'Second device item', station: 'bar', quantity: 1 }],
    }, { ...actor, userId: '6'.repeat(24) }, 'restaurant-device-two-add-0001');

    expect(secondDeviceResult.version).toBe(3);
    expect(secondDeviceResult.items.map((item) => item.name)).toEqual([
      'First device item',
      'Second device item',
    ]);
  });

  test('creates a scheduled reservation with its stable offline ID after checking capacity and overlap', async () => {
    tx.restaurantTable.findFirst.mockResolvedValue({
      id: TABLE_ID,
      capacity: 4,
      mergedIntoTableId: null,
      state: 'free',
    });
    tx.restaurantReservation.findFirst.mockResolvedValue(null);
    tx.restaurantReservation.create.mockImplementation(({ data }) => Promise.resolve(data));
    const startsAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const endsAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

    const reservation = await orderService.createReservation(COMPANY_ID, {
      tableId: TABLE_ID,
      guestName: 'Aline',
      guestPhone: '+250700000000',
      guestCount: 3,
      startsAt,
      endsAt,
      offlineReservationId: '0123456789abcdef01234567',
    }, actor);

    expect(tx.restaurantReservation.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        id: '0123456789abcdef01234567',
        tableId: TABLE_ID,
        guestName: 'Aline',
        guestCount: 3,
        status: 'reserved',
      }),
    }));
    expect(reservation.status).toBe('reserved');
  });

  test('returns an existing reservation for an exact retry of its offline ID', async () => {
    const startsAt = new Date(Date.now() + 60 * 60 * 1000);
    const endsAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    tx.restaurantReservation.findFirst.mockResolvedValueOnce({
      id: '0123456789abcdef01234567',
      tableId: TABLE_ID,
      guestName: 'Aline',
      guestPhone: '+250700000000',
      guestCount: 2,
      startsAt,
      endsAt,
      status: 'reserved',
      seatedOrderId: null,
    });

    await expect(orderService.createReservation(COMPANY_ID, {
      tableId: TABLE_ID,
      guestName: 'Aline',
      guestPhone: '+250700000000',
      guestCount: 2,
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
      offlineReservationId: '0123456789abcdef01234567',
    }, actor)).resolves.toMatchObject({
      id: '0123456789abcdef01234567',
      status: 'reserved',
    });
    expect(tx.restaurantReservation.create).not.toHaveBeenCalled();
  });

  test('rejects overlapping reservations for the same table', async () => {
    tx.restaurantTable.findFirst.mockResolvedValue({
      id: TABLE_ID,
      capacity: 4,
      mergedIntoTableId: null,
      state: 'free',
    });
    tx.restaurantReservation.findFirst.mockResolvedValue({ id: ORDER_ID });

    await expect(orderService.createReservation(COMPANY_ID, {
      tableId: TABLE_ID,
      guestName: 'Aline',
      guestPhone: '+250700000000',
      guestCount: 2,
      startsAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      endsAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    }, actor)).rejects.toMatchObject({ code: 'RESTAURANT_RESERVATION_CONFLICT' });
    expect(tx.restaurantReservation.create).not.toHaveBeenCalled();
  });

  test('cancels a reservation without changing its table assignment', async () => {
    const reservationId = '9'.repeat(24);
    tx.restaurantReservation.findFirst.mockResolvedValue({
      id: reservationId,
      companyId: COMPANY_ID,
      tableId: TABLE_ID,
      guestName: 'Aline',
      guestPhone: '+250700000000',
      guestCount: 2,
      startsAt: new Date(Date.now() + 60 * 60 * 1000),
      endsAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      status: 'reserved',
      seatedOrderId: null,
    });
    tx.restaurantReservation.updateMany.mockResolvedValue({ count: 1 });

    const cancelled = await orderService.cancelReservation(COMPANY_ID, reservationId, actor);

    expect(tx.restaurantReservation.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: reservationId, companyId: COMPANY_ID, status: 'reserved' },
      data: expect.objectContaining({ status: 'cancelled' }),
    }));
    expect(cancelled).toEqual(expect.objectContaining({ id: reservationId, tableId: TABLE_ID, status: 'cancelled' }));
  });

  test('seats a due reservation into a dining order', async () => {
    const reservationId = '9'.repeat(24);
    tx.restaurantOrder.findFirst.mockResolvedValue(null);
    tx.restaurantReservation.findFirst.mockResolvedValue({ id: reservationId });
    tx.restaurantReservation.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantTable.findFirst.mockResolvedValue({
      id: TABLE_ID,
      state: 'free',
      capacity: 4,
      mergedIntoTableId: null,
    });
    tx.restaurantTable.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantOrder.create.mockImplementation(({ data }) => Promise.resolve(data));

    const order = await orderService.openOrder(COMPANY_ID, {
      orderKind: 'dining',
      tableId: TABLE_ID,
      reservationId,
      guestCount: 3,
    }, actor, 'restaurant-seat-reservation-0001');

    expect(tx.restaurantReservation.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: reservationId, status: 'reserved' }),
      data: expect.objectContaining({ status: 'seated', seatedOrderId: order.id }),
    }));
    expect(tx.restaurantOrderEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'ORDER_OPENED',
        payloadJson: expect.objectContaining({ reservationId }),
      }),
    }));
  });

  test('returns a cleaned table to service', async () => {
    tx.restaurantTable.updateMany.mockResolvedValue({ count: 1 });

    await expect(orderService.markTableCleaned(COMPANY_ID, TABLE_ID, actor))
      .resolves.toEqual({ id: TABLE_ID, state: 'free' });
    expect(tx.restaurantTable.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TABLE_ID, companyId: COMPANY_ID, state: 'needs_cleaning' },
      data: expect.objectContaining({ state: 'free' }),
    }));
  });

  test('keeps training orders and tickets out of production overviews', async () => {
    const trainingOrderId = '6'.repeat(24);
    const productionOrderId = '7'.repeat(24);
    const trainingRegisterId = '8'.repeat(24);
    setupService.getSetup.mockResolvedValue({ categories: [], courses: [], menuItems: [], areas: [] });
    prisma.restaurantOrder = {
      findMany: jest.fn().mockResolvedValue([
        { id: trainingOrderId, registerId: trainingRegisterId, version: 1 },
        { id: productionOrderId, registerId: REGISTER_ID, version: 1 },
      ]),
    };
    prisma.restaurantOrderEvent = {
      findMany: jest.fn().mockResolvedValue([
        { orderId: trainingOrderId, payloadJson: { snapshot: { items: [], rounds: [], trainingMode: true } } },
        { orderId: productionOrderId, payloadJson: { snapshot: { items: [], rounds: [], trainingMode: false } } },
      ]),
    };
    prisma.restaurantKitchenTicket = {
      findMany: jest.fn().mockResolvedValue([
        { id: '9'.repeat(24), orderId: trainingOrderId },
        { id: 'a'.repeat(24), orderId: productionOrderId },
      ]),
    };

    const productionOverview = await orderService.getOverview(COMPANY_ID, actor);
    expect(productionOverview.orders.map((order) => order.id)).toEqual([productionOrderId]);
    expect(productionOverview.readyTickets.map((ticket) => ticket.orderId)).toEqual([productionOrderId]);

    const trainingOverview = await orderService.getOverview(COMPANY_ID, {
      ...actor,
      registerId: trainingRegisterId,
      trainingMode: true,
    });
    expect(trainingOverview.orders.map((order) => order.id)).toEqual([trainingOrderId]);
    expect(trainingOverview.readyTickets).toEqual([]);
  });

  test('returns active reservations and marks their floor tables reserved', async () => {
    setupService.getSetup.mockResolvedValue({
      companyTimeZone: 'Africa/Kigali',
      categories: [],
      courses: [],
      menuItems: [],
      areas: [{
        id: 'a'.repeat(24),
        name: 'Dining room',
        isActive: true,
        tables: [{ id: TABLE_ID, state: 'free' }],
      }],
      inventorySettings: {},
    });
    prisma.restaurantOrder = { findMany: jest.fn().mockResolvedValue([]) };
    prisma.restaurantKitchenTicket = { findMany: jest.fn().mockResolvedValue([]) };
    prisma.restaurantReservation.findMany.mockResolvedValue([{
      id: '9'.repeat(24),
      tableId: TABLE_ID,
      guestName: 'Aline',
      guestPhone: '+250700000000',
      guestCount: 2,
      startsAt: new Date(Date.now() + 60 * 60 * 1000),
      endsAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      status: 'reserved',
      seatedOrderId: null,
    }]);

    const overview = await orderService.getOverview(COMPANY_ID, actor);

    expect(overview.companyTimeZone).toBe('Africa/Kigali');
    expect(overview.areas[0].tables[0].state).toBe('reserved');
    expect(overview.reservations[0]).toEqual(expect.objectContaining({
      tableId: TABLE_ID,
      guestName: 'Aline',
      status: 'reserved',
    }));
  });

  test('filters available menu items by Restaurant section instead of product category', async () => {
    const menuSectionId = '2'.repeat(24);
    const productCategoryId = '3'.repeat(24);
    const disabledSectionId = '4'.repeat(24);
    setupService.getSetup.mockResolvedValue({
      categories: [
        { id: menuSectionId, name: 'Bar', isEnabled: true },
        { id: disabledSectionId, name: 'Hidden', isEnabled: false },
      ],
      courses: [],
      menuItems: [
        {
          id: '5'.repeat(24),
          productId: PRODUCT_ID,
          menuCategoryId: menuSectionId,
          isAvailable: true,
          stationId: 'bar',
          stockMode: 'goods',
          classification: 'goods',
          barMeasure: null,
          recipeIngredients: [],
        },
        { id: '6'.repeat(24), menuCategoryId: productCategoryId, isAvailable: true },
        { id: '7'.repeat(24), menuCategoryId: disabledSectionId, isAvailable: true },
      ],
      areas: [],
      inventorySettings: { recipeShortageMode: 'block', stationWarehouseOverrides: {} },
    });
    prisma.restaurantOrder = { findMany: jest.fn().mockResolvedValue([]) };
    prisma.restaurantOrderEvent = { findMany: jest.fn().mockResolvedValue([]) };
    prisma.restaurantKitchenTicket = { findMany: jest.fn().mockResolvedValue([]) };
    prisma.posRegister = { findFirst: jest.fn().mockResolvedValue({ branchId: REGISTER_ID }) };
    prisma.product = { findMany: jest.fn().mockResolvedValue([{
      id: PRODUCT_ID,
      name: 'Tea',
      unit: 'item',
      customFields: null,
      isStockable: true,
    }]) };
    prisma.stockLevel = { findMany: jest.fn().mockResolvedValue([]) };

    const overview = await orderService.getOverview(COMPANY_ID, actor);

    expect(overview.categories.map((category) => category.id)).toEqual([menuSectionId]);
    expect(overview.menuItems.map((item) => item.id)).toEqual(['5'.repeat(24)]);
    expect(overview.menuItems[0].stockAvailability).toEqual({ status: 'shortage', blocksOrder: true });
  });

  test.each([
    ['a production register', actor],
    ['another training register', { ...actor, trainingMode: true, registerId: '9'.repeat(24) }],
  ])('blocks direct access to a training order from %s', async (_label, requestActor) => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: { snapshot: { items: [], rounds: [], trainingMode: true } },
    });

    await expect(orderService.getOrder(COMPANY_ID, ORDER_ID, requestActor))
      .rejects.toMatchObject({ code: 'RESTAURANT_TRAINING_MODE_MISMATCH', statusCode: 403 });
    expect(tx.restaurantKitchenTicket.findMany).not.toHaveBeenCalled();
  });

  test('rejects stale order versions before validating or writing lines', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      status: 'open',
      version: 3,
    });

    await expect(orderService.updateUnsentItems(COMPANY_ID, ORDER_ID, {
      expectedVersion: 2,
      items: [],
    }, actor, 'restaurant-update-items-0001')).rejects.toMatchObject({
      code: 'RESTAURANT_ORDER_VERSION_CONFLICT',
      statusCode: 409,
    });
    expect(tx.restaurantOrderEvent.findFirst).not.toHaveBeenCalled();
    expect(tx.restaurantOrder.updateMany).not.toHaveBeenCalled();
  });

  test('saves a custom Kitchen request without requiring a menu product', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      status: 'open',
      version: 1,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: { snapshot: { items: [], rounds: [], trainingMode: false } },
    });
    tx.restaurantMenuCategory.findMany.mockResolvedValue([]);
    tx.restaurantMenuItemModifierGroup.findMany.mockResolvedValue([]);
    tx.restaurantModifierGroup.findMany.mockResolvedValue([]);
    tx.restaurantModifierOption.findMany.mockResolvedValue([]);
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const order = await orderService.updateUnsentItems(COMPANY_ID, ORDER_ID, {
      expectedVersion: 1,
      items: [{
        type: 'custom',
        name: 'Vegetable curry, no coconut',
        station: 'kitchen',
        quantity: 2,
        note: 'Customer request',
      }],
    }, actor, 'restaurant-custom-item-0001');

    expect(order.items).toEqual([expect.objectContaining({
      isCustom: true,
      customPricingStatus: 'pending',
      productId: null,
      name: 'Vegetable curry, no coconut',
      station: 'kitchen',
      quantity: 2,
      status: 'unsent',
    })]);
    expect(tx.product.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { in: [] } }) }));
  });

  test('snapshots Restaurant price and tax on order lines so later product changes do not rewrite the open order', async () => {
      let savedEvent;
      const order = {
        id: ORDER_ID,
        companyId: COMPANY_ID,
        registerId: REGISTER_ID,
        status: 'open',
        version: 1,
        guestCount: 1,
        openedAt: new Date('2026-11-21T00:00:00.000Z'),
        updatedAt: new Date('2026-11-21T00:00:00.000Z'),
        orderKind: 'dining',
      };
      tx.restaurantOrder.findFirst.mockResolvedValue(order);
      tx.restaurantOrderEvent.findFirst.mockImplementation(async () => savedEvent || {
        payloadJson: { snapshot: { items: [], rounds: [], trainingMode: false } },
      });
      tx.restaurantOrderEvent.create.mockImplementation(async ({ data }) => { savedEvent = data; });
      tx.restaurantMenuItem.findMany.mockResolvedValue([{
        id: MENU_ITEM_ID,
        productId: PRODUCT_ID,
        restaurantMenuCategoryId: '9'.repeat(24),
        restaurantPrice: '12.50',
        restaurantTaxRateId: '4'.repeat(24),
        classification: 'goods',
        isAvailable: true,
        stockMode: 'none',
        station: 'kitchen',
      }]);
      tx.product.findMany.mockResolvedValue([{
        id: PRODUCT_ID,
        name: 'Tea',
        sku: 'TEA',
        categoryId: '5'.repeat(24),
        sellingPrice: '10.00',
        taxCode: 'A',
        taxRate: '18',
      }]);
      tx.restaurantMenuCategory.findMany.mockResolvedValue([{ id: '9'.repeat(24) }]);
      tx.restaurantMenuItemModifierGroup.findMany.mockResolvedValue([]);
      tx.restaurantHappyHourPromotion.findMany.mockResolvedValue([]);
      tx.taxRate.findMany.mockResolvedValue([{ id: '4'.repeat(24), code: 'B', ratePct: 0 }]);
      moduleEntitlementService.hasModule.mockResolvedValue(false);
      tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

      const savedOrder = await orderService.updateUnsentItems(COMPANY_ID, ORDER_ID, {
        expectedVersion: 1,
        items: [{ productId: PRODUCT_ID, quantity: 1 }],
      }, actor, 'restaurant-order-price-tax-snapshot-1');

      expect(savedOrder.items[0]).toMatchObject({
        unitPrice: '12.5',
        priceSource: 'restaurant',
        taxCode: 'B',
        taxRate: '0',
        taxRateId: '4'.repeat(24),
        taxSource: 'restaurant',
        classification: 'goods',
      });

      tx.product.findMany.mockResolvedValue([{
        id: PRODUCT_ID,
        name: 'Tea',
        sku: 'TEA',
        categoryId: '5'.repeat(24),
        sellingPrice: '15.00',
        taxCode: 'C',
        taxRate: '10',
      }]);
      tx.restaurantOrder.findFirst.mockResolvedValue({ ...order, version: 2 });
      const reopenedOrder = await orderService.getOrder(COMPANY_ID, ORDER_ID, actor);
      expect(reopenedOrder.items[0]).toMatchObject({
        unitPrice: '12.5',
        taxCode: 'B',
        taxRate: '0',
        taxRateId: '4'.repeat(24),
        classification: 'goods',
      });
    });

  test('falls back to product tax and flags a stale Restaurant override while EBM is on', async () => {
      tx.restaurantOrder.findFirst.mockResolvedValue({
        id: ORDER_ID,
        companyId: COMPANY_ID,
        status: 'open',
        version: 1,
      });
      tx.restaurantOrderEvent.findFirst.mockResolvedValue({
        payloadJson: { snapshot: { items: [], rounds: [], trainingMode: false } },
      });
      tx.restaurantMenuItem.findMany.mockResolvedValue([{
        id: MENU_ITEM_ID,
        productId: PRODUCT_ID,
        restaurantMenuCategoryId: '9'.repeat(24),
        restaurantTaxRateId: '4'.repeat(24),
        isAvailable: true,
        station: 'kitchen',
      }]);
      tx.product.findMany.mockResolvedValue([{
        id: PRODUCT_ID,
        name: 'Tea',
        sku: 'TEA',
        categoryId: '5'.repeat(24),
        sellingPrice: '10.00',
        taxCode: 'A',
        taxRate: '18',
      }]);
      tx.restaurantMenuCategory.findMany.mockResolvedValue([{ id: '9'.repeat(24) }]);
      tx.restaurantMenuItemModifierGroup.findMany.mockResolvedValue([]);
      tx.restaurantHappyHourPromotion.findMany.mockResolvedValue([]);
      tx.taxRate.findMany.mockResolvedValue([{ id: '4'.repeat(24), code: 'B', ratePct: 0 }]);
      moduleEntitlementService.hasModule.mockResolvedValue(true);
      tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

      const result = await orderService.updateUnsentItems(COMPANY_ID, ORDER_ID, {
        expectedVersion: 1,
        items: [{ productId: PRODUCT_ID, quantity: 1 }],
      }, actor, 'restaurant-order-stale-tax-fallback-1');

      expect(result.items[0]).toMatchObject({
        taxCode: 'A',
        taxRate: '18',
        taxRateId: null,
        taxSource: 'product',
        taxOverrideStatus: 'mismatch',
      });
    });
  test('snapshots selected modifier stock effects without exposing them in the order view', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      status: 'open',
      version: 1,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: { snapshot: { items: [], rounds: [], trainingMode: false } },
    });
    tx.restaurantMenuItem.findMany.mockResolvedValue([{
      id: MENU_ITEM_ID,
      productId: PRODUCT_ID,
      restaurantMenuCategoryId: '9'.repeat(24),
      isAvailable: true,
      stockMode: 'recipe',
      station: 'kitchen',
    }]);
    tx.product.findMany.mockResolvedValue([{
      id: PRODUCT_ID,
      name: 'Soup',
      sku: 'SOUP',
      categoryId: '4'.repeat(24),
      sellingPrice: '5.00',
      taxCode: 'A',
      taxRate: '0',
    }]);
    tx.restaurantMenuCategory.findMany.mockResolvedValue([{ id: '9'.repeat(24) }]);
    tx.restaurantHappyHourPromotion.findMany.mockResolvedValue([]);
    tx.restaurantMenuItemModifierGroup.findMany.mockResolvedValue([{
      menuItemId: MENU_ITEM_ID,
      modifierGroupId: '5'.repeat(24),
    }]);
    tx.restaurantModifierGroup.findMany.mockResolvedValue([{
      id: '5'.repeat(24),
      name: 'Extras',
      isActive: true,
      minSelections: 1,
      maxSelections: 1,
    }]);
    tx.restaurantModifierOption.findMany.mockResolvedValue([{
      id: '6'.repeat(24),
      groupId: '5'.repeat(24),
      name: 'Extra cheese',
      priceAdjustment: '1.00',
      isAvailable: true,
    }]);
    tx.restaurantModifierStockEffect.findMany.mockResolvedValue([{
      modifierOptionId: '6'.repeat(24),
      productId: '7'.repeat(24),
      effectType: 'consume',
      quantity: '25',
      unitCode: 'base',
    }]);
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await orderService.updateUnsentItems(COMPANY_ID, ORDER_ID, {
      expectedVersion: 1,
      items: [{ productId: PRODUCT_ID, quantity: 1, modifierOptionIds: ['6'.repeat(24)] }],
    }, actor, 'restaurant-modifier-stock-0001');

    expect(result.items[0]).toMatchObject({
      productId: PRODUCT_ID,
      modifiers: [expect.objectContaining({ name: 'Extra cheese' })],
    });
    expect(result.items[0]).not.toHaveProperty('modifierStockEffects');
    expect(tx.restaurantOrderEvent.create.mock.calls[0][0].data.payloadJson.snapshot.items[0].modifierStockEffects)
      .toEqual([{
        productId: '7'.repeat(24),
        effectType: 'consume',
        quantity: '25',
        unitCode: 'base',
      }]);
  });

  test('releases the table when the last unsent line is removed', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: TABLE_ID,
      status: 'open',
      version: 1,
      guestCount: 2,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          items: [{
            id: '3'.repeat(24),
            productId: PRODUCT_ID,
            quantity: 1,
            status: 'unsent',
            roundNumber: null,
          }],
          rounds: [],
          trainingMode: false,
        },
      },
    });
    tx.restaurantTable.findFirst.mockResolvedValue({ id: TABLE_ID, state: 'occupied' });
    tx.restaurantTable.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const order = await orderService.updateUnsentItems(COMPANY_ID, ORDER_ID, {
      expectedVersion: 1,
      items: [],
    }, actor, 'restaurant-clear-empty-order-0001');

    expect(order.items).toEqual([]);
    expect(tx.restaurantTable.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TABLE_ID, companyId: COMPANY_ID, state: 'occupied' },
      data: expect.objectContaining({ state: 'free', guestCount: 0 }),
    }));
  });

  test('requires a manager to map and price a custom request before billing', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      status: 'open',
      version: 2,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [{
            id: '3'.repeat(24),
            isCustom: true,
            customPricingStatus: 'pending',
            productId: null,
            name: 'Vegetable curry',
            quantity: 1,
            station: 'kitchen',
            modifiers: [],
            note: '',
            status: 'sent',
            roundNumber: 1,
          }],
        },
      },
    });
    tx.product.findFirst.mockResolvedValue({
      id: PRODUCT_ID,
      name: 'Restaurant custom sale',
      sku: 'CUSTOM',
      taxCode: 'B',
      taxRate: 18,
    });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await orderService.approveCustomItemPricing(
      COMPANY_ID,
      ORDER_ID,
      '3'.repeat(24),
      { expectedVersion: 2, productId: PRODUCT_ID, unitPrice: 7500 },
      { ...actor, permissions: ['pos.payment.reconcile'] },
      'restaurant-custom-pricing-0001',
    );

    expect(result.items[0]).toMatchObject({
      isCustom: true,
      customPricingStatus: 'approved',
      productId: PRODUCT_ID,
      unitPrice: '7500',
      taxCode: 'B',
      taxRate: '18',
      customPricing: expect.objectContaining({ approvedById: USER_ID }),
    });
    expect(tx.restaurantOrderEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ eventType: 'CUSTOM_ITEM_PRICED' }),
    }));
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'RESTAURANT_CUSTOM_ITEM_PRICED',
      metadata: expect.objectContaining({
        eventType: 'CUSTOM_ITEM_PRICED',
        productId: PRODUCT_ID,
        unitPrice: '7500',
      }),
    }), tx);
  });

  test('prevents non-managers from searching catalog products for custom pricing', async () => {
    await expect(orderService.searchCustomItemProducts(COMPANY_ID, 'custom', actor))
      .rejects.toMatchObject({ code: 'RESTAURANT_CUSTOM_ITEM_MANAGER_REQUIRED', statusCode: 403 });
    expect(prisma.product.findMany).not.toHaveBeenCalled();
  });

  test('blocks bill claim while a custom item still needs manager review', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      status: 'open',
      version: 1,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [{
            id: '3'.repeat(24),
            isCustom: true,
            customPricingStatus: 'pending',
            productId: null,
            name: 'Vegetable curry',
            quantity: 1,
            status: 'sent',
          }],
        },
      },
    });

    await expect(orderService.claimBill(COMPANY_ID, ORDER_ID, actor, 'restaurant-custom-bill-0001'))
      .rejects.toMatchObject({ code: 'RESTAURANT_CUSTOM_ITEM_REVIEW_REQUIRED', statusCode: 409 });
    expect(tx.restaurantOrder.updateMany).not.toHaveBeenCalled();
  });

  test('requires every sent item to have a valid seat and at least two seats in a seat-split bill', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      status: 'open',
      version: 1,
      guestCount: 2,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [
            { id: '3'.repeat(24), status: 'sent', seatNumber: 1 },
            { id: '4'.repeat(24), status: 'sent' },
          ],
        },
      },
    });

    await expect(orderService.claimBill(
      COMPANY_ID,
      ORDER_ID,
      actor,
      'restaurant-invalid-seat-bill-0001',
      { splitBySeat: true, maxSeatCount: 20 },
    )).rejects.toMatchObject({
      code: 'RESTAURANT_SEAT_ASSIGNMENT_REQUIRED',
      statusCode: 409,
    });
    expect(tx.restaurantOrder.updateMany).not.toHaveBeenCalled();
  });

  test('claims a seat-split bill when sent items cover multiple valid seats', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      status: 'open',
      version: 1,
      guestCount: 2,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [
            { id: '3'.repeat(24), status: 'sent', seatNumber: 1 },
            { id: '4'.repeat(24), status: 'sent', seatNumber: 2 },
          ],
        },
      },
    });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await orderService.claimBill(
      COMPANY_ID,
      ORDER_ID,
      actor,
      'restaurant-valid-seat-bill-0001',
      { splitBySeat: true, maxSeatCount: 20 },
    );

    expect(result.status).toBe('billed');
    expect(tx.restaurantOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'billed', version: 2 }),
    }));
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'RESTAURANT_ORDER_BILL_ISSUED',
      metadata: expect.objectContaining({ eventType: 'BILL_ISSUED', orderVersion: 2 }),
    }), tx);
  });

  test('routes a mixed round into separate price-free Kitchen and Bar tickets', async () => {
    const order = {
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: null,
      status: 'open',
      version: 1,
      guestCount: 1,
      openedById: USER_ID,
      waiterId: USER_ID,
      openedAt: new Date('2026-11-21T00:00:00.000Z'),
      updatedAt: new Date('2026-11-21T00:00:00.000Z'),
      orderKind: 'quick_sale',
      tabName: null,
    };
    tx.restaurantOrder.findFirst.mockResolvedValue(order);
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [
            { id: '3'.repeat(24), productId: PRODUCT_ID, name: 'Soup', quantity: 1, unitPrice: '5.00', station: 'kitchen', prepTimeMinutes: 12, modifiers: [], note: '', status: 'unsent', roundNumber: null },
            { id: '4'.repeat(24), productId: '5'.repeat(24), name: 'Juice', quantity: 2, unitPrice: '3.00', station: 'bar', modifiers: [], note: 'No ice', status: 'unsent', roundNumber: null },
          ],
        },
      },
    });
    tx.restaurantMenuItem.findMany.mockResolvedValue([
      { id: '6'.repeat(24), productId: PRODUCT_ID, station: 'kitchen', isAvailable: true, stockMode: 'none' },
      { id: '7'.repeat(24), productId: '5'.repeat(24), station: 'bar', isAvailable: true, stockMode: 'none' },
    ]);
    tx.restaurantRecipeIngredient.findMany.mockResolvedValue([
      { menuItemId: '6'.repeat(24), productId: '8'.repeat(24), quantity: '0.25', unitCode: 'base' },
    ]);
    tx.restaurantInventorySettings.findUnique.mockResolvedValue({
      recipeShortageMode: 'warn',
      stationWarehouseOverrides: {},
    });
    tx.product.findMany.mockResolvedValue([
      { id: '8'.repeat(24), name: 'Tomatoes', unit: 'kg', customFields: {} },
    ]);
    tx.restaurantKitchenTicket.create.mockImplementation(({ data }) => Promise.resolve(data));
    tx.systemSettings.findUnique.mockResolvedValue({
      posHardwareSettings: {
        companyDefaults: {
          printerRoles: { kitchen: 'role:kitchen', bar: 'role:bar' },
        },
      },
    });
    tx.posPrintPrinter.findFirst.mockImplementation(({ where }) => Promise.resolve(
      where.role
        ? { id: where.role === 'kitchen' ? '8'.repeat(24) : '9'.repeat(24), agentId: '7'.repeat(24), role: where.role, name: `${where.role} printer` }
        : null
    ));
    tx.posPrintJob.create.mockImplementation(({ data }) => Promise.resolve({ ...data }));
    tx.restaurantKitchenTicket.update.mockImplementation(({ data }) => Promise.resolve(data));
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await orderService.sendRound(COMPANY_ID, ORDER_ID, { expectedVersion: 1 }, actor, 'restaurant-round-send-0001');

    expect(result.tickets.map((ticket) => ticket.station).sort()).toEqual(['bar', 'kitchen']);
    expect(result.tickets.find((ticket) => ticket.station === 'kitchen').payloadJson.items.map((item) => item.name)).toEqual(['Soup']);
    expect(result.tickets.find((ticket) => ticket.station === 'bar').payloadJson.items.map((item) => item.name)).toEqual(['Juice']);
    expect(result.tickets.find((ticket) => ticket.station === 'kitchen').payloadJson.items[0].recipe).toEqual([
      expect.objectContaining({ name: 'Tomatoes', quantity: '0.25', unit: 'kg' }),
    ]);
    expect(result.tickets.find((ticket) => ticket.station === 'kitchen').payloadJson.items[0].prepTimeMinutes).toBe(12);
    for (const ticket of result.tickets) {
      expect(ticket.payloadJson.items[0]).not.toHaveProperty('unitPrice');
      expect(ticket.lastError).toContain('printer ticket was queued');
    }
    expect(tx.restaurantKitchenTicket.create).toHaveBeenCalledTimes(2);
    expect(tx.posPrintJob.create).toHaveBeenCalledTimes(2);
    expect(socketService.emitToRestaurantStation).toHaveBeenCalledTimes(2);
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'RESTAURANT_ORDER_ROUND_SENT',
      metadata: expect.objectContaining({ eventType: 'ROUND_SENT', roundNumber: 1 }),
    }), tx);
  });

  test('does not save a transient offline warning on a ticket without printer fallback', async () => {
    const order = {
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: null,
      status: 'open',
      version: 1,
      guestCount: 1,
      openedById: USER_ID,
      waiterId: USER_ID,
      openedAt: new Date('2026-11-21T00:00:00.000Z'),
      updatedAt: new Date('2026-11-21T00:00:00.000Z'),
      orderKind: 'quick_sale',
      tabName: null,
    };
    tx.restaurantOrder.findFirst.mockResolvedValue(order);
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [
            { id: '3'.repeat(24), productId: PRODUCT_ID, name: 'Soup', quantity: 1, unitPrice: '5.00', station: 'kitchen', modifiers: [], note: '', status: 'unsent', roundNumber: null },
          ],
        },
      },
    });

    tx.restaurantMenuItem.findMany.mockResolvedValue([
      { id: MENU_ITEM_ID, productId: PRODUCT_ID, station: 'kitchen', isAvailable: true, stockMode: 'none' },
    ]);
    tx.restaurantKitchenTicket.create.mockImplementation(({ data }) => Promise.resolve(data));
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await orderService.sendRound(
      COMPANY_ID,
      ORDER_ID,
      { expectedVersion: 1 },
      actor,
      'restaurant-round-offline-display-0001',
    );

    expect(result.stationDelivery.kitchen.online).toBe(false);
    expect(result.tickets[0].lastError).toBeNull();
    expect(tx.restaurantKitchenTicket.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ lastError: null }),
    }));
  });

  test('blocks sending unclassified menu items when the company policy is block', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      status: 'open',
      version: 1,
      orderKind: 'dining',
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [{
            id: '3'.repeat(24),
            productId: PRODUCT_ID,
            name: 'Tea',
            quantity: 1,
            classification: null,
            status: 'unsent',
            roundNumber: null,
          }],
        },
      },
    });
    tx.restaurantInventorySettings.findUnique.mockResolvedValue({ unclassifiedItemMode: 'block' });

    await expect(orderService.sendRound(
      COMPANY_ID,
      ORDER_ID,
      { expectedVersion: 1 },
      actor,
      'restaurant-unclassified-block-0001',
    )).rejects.toMatchObject({ code: 'RESTAURANT_ITEM_CLASSIFICATION_REQUIRED', statusCode: 409 });

    expect(tx.restaurantKitchenTicket.create).not.toHaveBeenCalled();
  });

  test('does not deliver a training round to production stations', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: null,
      status: 'open',
      version: 1,
      guestCount: 1,
      openedById: USER_ID,
      waiterId: USER_ID,
      openedAt: new Date('2026-11-21T00:00:00.000Z'),
      updatedAt: new Date('2026-11-21T00:00:00.000Z'),
      orderKind: 'quick_sale',
      tabName: null,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: true,
          rounds: [],
          items: [{
            id: '3'.repeat(24),
            productId: PRODUCT_ID,
            name: 'Soup',
            quantity: 1,
            unitPrice: '5.00',
            station: 'kitchen',
            modifiers: [],
            note: '',
            status: 'unsent',
            roundNumber: null,
          }],
        },
      },
    });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await orderService.sendRound(
      COMPANY_ID,
      ORDER_ID,
      { expectedVersion: 1 },
      { ...actor, trainingMode: true },
      'restaurant-training-round-0001',
    );

    expect(result.tickets).toEqual([]);
    expect(result.stationDelivery.kitchen.ticketCreated).toBe(false);
    expect(tx.restaurantKitchenTicket.create).not.toHaveBeenCalled();
    expect(socketService.emitToRestaurantStation).not.toHaveBeenCalled();
    expect(tx.restaurantOrderEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'ROUND_SENT',
        payloadJson: expect.objectContaining({ trainingMode: true }),
      }),
    }));
  });

  test('rejects sending an order through a register in the wrong mode', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      status: 'open',
      version: 1,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: { snapshot: { items: [], rounds: [], trainingMode: true } },
    });

    await expect(orderService.sendRound(
      COMPANY_ID,
      ORDER_ID,
      { expectedVersion: 1 },
      actor,
      'restaurant-training-mismatch-0001',
    )).rejects.toMatchObject({ code: 'RESTAURANT_TRAINING_MODE_MISMATCH', statusCode: 403 });
    expect(tx.restaurantOrder.updateMany).not.toHaveBeenCalled();
    expect(tx.restaurantKitchenTicket.create).not.toHaveBeenCalled();
  });

  test('queues a void request without changing stock before an independent manager approves it', async () => {
    const itemId = '3'.repeat(24);
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      status: 'open',
      version: 1,
      orderKind: 'quick_sale',
      openedAt: new Date('2026-11-21T00:00:00.000Z'),
      updatedAt: new Date('2026-11-21T00:00:00.000Z'),
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [{
            id: itemId,
            productId: PRODUCT_ID,
            name: 'Soda',
            quantity: 1,
            status: 'sent',
          }],
        },
      },
    });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await orderService.voidSentItem(
      COMPANY_ID,
      ORDER_ID,
      itemId,
      { decision: 'return', reason: 'Wrong item' },
      { ...actor, permissions: ['pos.till.sell'] },
      'restaurant-return-request-0001',
    );

    expect(result.items[0].status).toBe('sent');
    expect(result.items[0].actionApproval).toMatchObject({
      action: 'void',
      status: 'pending',
      reason: 'Wrong item',
      decision: 'return',
      requestedById: USER_ID,
    });
    expect(tx.restaurantStockCommitment.findMany).not.toHaveBeenCalled();
    expect(tx.restaurantOrder.updateMany).toHaveBeenCalledTimes(1);
  });

  test('rejects self-approval and retains a comp request without consuming more stock', async () => {
    const itemId = '3'.repeat(24);
    const compRequestedBy = '8'.repeat(24);
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      status: 'open',
      version: 1,
      orderKind: 'quick_sale',
      openedAt: new Date('2026-11-21T00:00:00.000Z'),
      updatedAt: new Date('2026-11-21T00:00:00.000Z'),
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [{
            id: itemId,
            productId: PRODUCT_ID,
            name: 'Soda',
            quantity: 1,
            status: 'sent',
            actionApproval: {
              action: 'comp',
              status: 'pending',
              reason: 'Service recovery',
              requestedById: compRequestedBy,
              requestedAt: '2026-11-21T00:00:00.000Z',
            },
          }],
        },
      },
    });
    tx.restaurantKitchenTicket.findMany.mockResolvedValue([{
      id: TICKET_ID,
      station: 'kitchen',
      status: 'queued',
      payloadJson: { items: [{ id: itemId, orderItemId: itemId, name: 'Soda', status: 'sent' }] },
    }]);

    await expect(orderService.resolveSentItemAction(
      COMPANY_ID,
      ORDER_ID,
      itemId,
      { approved: true },
      { ...actor, userId: compRequestedBy, permissions: ['pos.till.void'] },
      'restaurant-comp-self-approval-0001',
    )).rejects.toMatchObject({
      code: 'RESTAURANT_ITEM_ACTION_SELF_APPROVAL_DENIED',
      statusCode: 403,
    });
    expect(tx.restaurantOrder.updateMany).not.toHaveBeenCalled();

    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });
    const approved = await orderService.resolveSentItemAction(
      COMPANY_ID,
      ORDER_ID,
      itemId,
      { approved: true, decisionReason: 'Manager confirmed service recovery' },
      { ...actor, userId: '9'.repeat(24), permissions: ['pos.till.void'] },
      'restaurant-comp-approved-0001',
    );

    expect(approved.items[0]).toMatchObject({
      status: 'sent',
      comped: true,
      compReason: 'Service recovery',
      compedById: compRequestedBy,
      compApprovedById: '9'.repeat(24),
      actionApproval: { action: 'comp', status: 'approved' },
    });
    expect(tx.restaurantStockCommitment.findMany).not.toHaveBeenCalled();
    expect(tx.restaurantOrder.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.restaurantKitchenTicket.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TICKET_ID },
      data: expect.objectContaining({
        payloadJson: expect.objectContaining({
          items: [expect.objectContaining({ comped: true, compReason: 'Service recovery' })],
        }),
      }),
    }));
  });

  test('persists pickup acknowledgement when the associated order has already been paid', async () => {
    tx.restaurantKitchenTicket.findFirst.mockResolvedValue({
      id: TICKET_ID,
      companyId: COMPANY_ID,
      orderId: ORDER_ID,
      station: 'bar',
      status: 'ready',
      payloadJson: { tableName: 'T3', items: [{ name: 'Tea' }] },
    });
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      status: 'paid',
      version: 4,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: { snapshot: { items: [], rounds: [], trainingMode: false } },
    });
    tx.restaurantKitchenTicket.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const ticket = await orderService.updateTicketStatus(
      COMPANY_ID,
      TICKET_ID,
      { status: 'picked_up' },
      actor,
      'restaurant-ticket-paid-pickup-0001',
    );

    expect(ticket.status).toBe('picked_up');
    expect(tx.restaurantKitchenTicket.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TICKET_ID, companyId: COMPANY_ID, status: 'ready' },
      data: expect.objectContaining({ status: 'picked_up' }),
    }));
    expect(tx.restaurantOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: ORDER_ID, status: 'paid', version: 4 }),
    }));
  });

  test('marks a station ticket ready independently and accepts waiter pickup acknowledgement', async () => {
    tx.restaurantKitchenTicket.findFirst
      .mockResolvedValueOnce({
        id: TICKET_ID,
        companyId: COMPANY_ID,
        orderId: ORDER_ID,
        station: 'bar',
        status: 'preparing',
        payloadJson: { tableName: 'Patio 2', items: [{ name: 'Juice' }] },
      })
      .mockResolvedValueOnce({
        id: TICKET_ID,
        companyId: COMPANY_ID,
        orderId: ORDER_ID,
        station: 'bar',
        status: 'ready',
        payloadJson: { tableName: 'Patio 2', items: [{ name: 'Juice' }] },
      });
    tx.restaurantOrder.findFirst
      .mockResolvedValueOnce({
        id: ORDER_ID,
        companyId: COMPANY_ID,
        status: 'open',
        version: 2,
      })
      .mockResolvedValueOnce({
        id: ORDER_ID,
        companyId: COMPANY_ID,
        status: 'open',
        version: 3,
      });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: { snapshot: { items: [], rounds: [], trainingMode: false } },
    });
    tx.restaurantKitchenTicket.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const ticket = await orderService.updateTicketStatus(
      COMPANY_ID,
      TICKET_ID,
      { status: 'ready' },
      actor,
      'restaurant-ticket-ready-0001',
    );

    expect(ticket.status).toBe('ready');
    expect(socketService.emitToRestaurantPos).toHaveBeenCalledWith(COMPANY_ID, 'restaurant:ticket-ready', expect.objectContaining({
      ticketId: TICKET_ID,
      station: 'bar',
    }));

    const pickedUp = await orderService.updateTicketStatus(
      COMPANY_ID,
      TICKET_ID,
      { status: 'picked_up' },
      actor,
      'restaurant-ticket-picked-up-0001',
    );

    expect(pickedUp.status).toBe('picked_up');
    expect(tx.restaurantKitchenTicket.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: TICKET_ID, companyId: COMPANY_ID, status: 'ready' },
      data: expect.objectContaining({ status: 'picked_up' }),
    }));
    expect(socketService.emitToRestaurantPos).toHaveBeenCalledTimes(3);
  });

  test('marks a billed order paid and releases its table using the billed state guard', async () => {
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: TABLE_ID,
      status: 'billed',
      version: 3,
      guestCount: 2,
      waiterId: USER_ID,
      openedAt: new Date('2026-11-21T00:00:00.000Z'),
      updatedAt: new Date('2026-11-21T00:00:00.000Z'),
      orderKind: 'dining',
      tabName: null,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [{ id: '3'.repeat(24), status: 'sent' }],
        },
      },
    });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantTable.updateMany.mockResolvedValue({ count: 1 });

    const paid = await orderService.markBillPaid(
      tx,
      COMPANY_ID,
      ORDER_ID,
      actor,
      'restaurant-bill-paid-order-0001',
    );

    expect(tx.restaurantOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'billed', version: 3 }),
      data: expect.objectContaining({ status: 'paid', version: 4 }),
    }));
    expect(tx.restaurantOrderEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ eventType: 'BILL_PAID', version: 4 }),
    }));
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'RESTAURANT_ORDER_BILL_PAID',
      metadata: expect.objectContaining({ eventType: 'BILL_PAID', orderVersion: 4 }),
    }), tx);
    expect(tx.restaurantTable.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TABLE_ID, companyId: COMPANY_ID, state: { in: ['bill_printed', 'occupied'] } },
      data: expect.objectContaining({ state: 'needs_cleaning', guestCount: 0 }),
    }));
    expect(paid.status).toBe('paid');
  });

  test('carries open orders to the incoming cashier as a versioned tab event', async () => {
    tx.restaurantOrder.findMany.mockResolvedValue([{
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: TABLE_ID,
      status: 'open',
      version: 2,
      guestCount: 2,
      waiterId: USER_ID,
      openedAt: new Date('2026-11-21T00:00:00.000Z'),
      updatedAt: new Date('2026-11-21T00:00:00.000Z'),
      orderKind: 'dining',
      tabName: null,
    }]);
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          rounds: [],
          items: [{ id: '3'.repeat(24), status: 'sent', quantity: 2 }],
        },
      },
    });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await orderService.carryOpenOrdersForShiftHandover(tx, {
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      fromUserId: USER_ID,
      toUserId: '4'.repeat(24),
      shiftId: '5'.repeat(24),
    });

    expect(result.orders).toHaveLength(1);
    expect(tx.restaurantOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: 'open', version: 2 }),
      data: expect.objectContaining({ waiterId: '4'.repeat(24), version: 3 }),
    }));
    expect(tx.restaurantOrderEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'TAB_CARRIED',
        version: 3,
        payloadJson: expect.objectContaining({
          handover: expect.objectContaining({ fromUserId: USER_ID, toUserId: '4'.repeat(24) }),
        }),
      }),
    }));
  });

  test('excludes training orders from shift handover', async () => {
    tx.restaurantOrder.findMany.mockResolvedValue([{
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: null,
      status: 'open',
      version: 1,
      waiterId: USER_ID,
      openedAt: new Date('2026-11-21T00:00:00.000Z'),
      orderKind: 'quick_sale',
      tabName: null,
    }]);
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: { snapshot: { items: [], rounds: [], trainingMode: true } },
    });

    const result = await orderService.carryOpenOrdersForShiftHandover(tx, {
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      fromUserId: USER_ID,
      toUserId: '4'.repeat(24),
      shiftId: '5'.repeat(24),
    });

    expect(result).toEqual({ orders: [] });
    expect(tx.restaurantOrder.updateMany).not.toHaveBeenCalled();
    expect(tx.restaurantOrderEvent.create).not.toHaveBeenCalled();
  });

  test('transfers issued unpaid bill ownership to the incoming cashier and shift', async () => {
    tx.restaurantOrder.findMany.mockResolvedValue([{
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: TABLE_ID,
      status: 'billed',
      version: 2,
      guestCount: 2,
      waiterId: USER_ID,
      openedAt: new Date('2026-11-21T00:00:00.000Z'),
      updatedAt: new Date('2026-11-21T00:00:00.000Z'),
      orderKind: 'dining',
      tabName: null,
    }]);
    tx.restaurantOrderEvent.findMany.mockResolvedValue([]);
    tx.restaurantTable.findMany.mockResolvedValue([]);
    tx.restaurantBill.findMany.mockResolvedValue([{ id: '6'.repeat(24), invoiceId: '7'.repeat(24) }]);
    tx.invoice.findFirst.mockResolvedValue({
      id: '7'.repeat(24),
      status: 'PENDING_PAYMENT',
      cashierId: USER_ID,
      shiftId: '5'.repeat(24),
      referenceNo: 'INV-REST-01',
    });
    tx.invoice.update.mockResolvedValue({});
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: { snapshot: { trainingMode: false, items: [], rounds: [] } },
    });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await orderService.carryOpenOrdersForShiftHandover(tx, {
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      fromUserId: USER_ID,
      toUserId: '4'.repeat(24),
      shiftId: '5'.repeat(24),
      toShiftId: '8'.repeat(24),
    });

    expect(result.orders).toHaveLength(1);
    expect(tx.invoice.update).toHaveBeenCalledWith({
      where: { id: '7'.repeat(24) },
      data: { cashierId: '4'.repeat(24), shiftId: '8'.repeat(24) },
    });
    expect(tx.restaurantOrder.updateMany).toHaveBeenCalled();
  });

  test('holds an unsent course as a versioned order change', async () => {
    const courseId = '3'.repeat(24);
    tx.restaurantOrder.findFirst.mockResolvedValue({
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      status: 'open',
      version: 1,
      orderKind: 'dining',
      guestCount: 2,
    });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: {
        snapshot: {
          trainingMode: false,
          items: [{ id: '4'.repeat(24), courseId, status: 'unsent' }],
          rounds: [],
        },
      },
    });
    tx.restaurantCourse.findFirst.mockResolvedValue({ id: courseId });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await orderService.setCourseHold(COMPANY_ID, ORDER_ID, courseId, {
      expectedVersion: 1,
      held: true,
    }, actor, 'restaurant-course-hold-0001');

    expect(result.heldCourseIds).toEqual([courseId]);
    expect(tx.restaurantOrderEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'COURSE_HELD',
        payloadJson: expect.objectContaining({ snapshot: expect.objectContaining({ heldCourseIds: [courseId] }) }),
      }),
    }));
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'RESTAURANT_COURSE_HOLD_UPDATED',
      metadata: expect.objectContaining({ eventType: 'COURSE_HELD', courseId, held: true }),
    }), tx);
  });

  test('records an audit event when an active station ticket is retried', async () => {
    const ticket = {
      id: TICKET_ID,
      companyId: COMPANY_ID,
      orderId: ORDER_ID,
      station: 'bar',
      status: 'queued',
      retryCount: 2,
    };
    tx.restaurantKitchenTicket.findFirst.mockResolvedValue(ticket);
    tx.restaurantKitchenTicket.update.mockResolvedValue({ ...ticket, retryCount: 3 });

    const result = await orderService.retryTicket(COMPANY_ID, TICKET_ID, actor);

    expect(result.ticket.retryCount).toBe(3);
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'RESTAURANT_TICKET_RETRY_REQUESTED',
      entityType: 'restaurant_ticket',
      entityId: TICKET_ID,
      metadata: expect.objectContaining({
        orderId: ORDER_ID,
        station: 'bar',
        retryCount: 3,
      }),
    }), tx);
  });

  test('transfers an open dining order and its table claim to a free table', async () => {
    const targetTableId = '3'.repeat(24);
    const order = {
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: TABLE_ID,
      status: 'open',
      orderKind: 'dining',
      version: 1,
      guestCount: 2,
    };
    tx.restaurantOrder.findFirst
      .mockResolvedValueOnce(order)
      .mockResolvedValueOnce(null);
    tx.restaurantTable.findFirst
      .mockResolvedValueOnce({ id: TABLE_ID, name: 'A1', state: 'occupied', mergedIntoTableId: null })
      .mockResolvedValueOnce({ id: targetTableId, name: 'A2', state: 'free', capacity: 4, mergedIntoTableId: null });
    tx.restaurantOrderEvent.findFirst.mockResolvedValue({
      payloadJson: { snapshot: { trainingMode: false, items: [], rounds: [] } },
    });
    tx.restaurantTable.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantKitchenTicket.findMany.mockResolvedValue([]);

    const result = await orderService.transferOrderToTable(COMPANY_ID, ORDER_ID, {
      targetTableId,
      expectedVersion: 1,
    }, actor, 'restaurant-table-transfer-0001');

    expect(result.tableId).toBe(targetTableId);
    expect(tx.restaurantTable.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: TABLE_ID, companyId: COMPANY_ID, state: 'occupied', mergedIntoTableId: null },
      data: expect.objectContaining({ state: 'free', guestCount: 0 }),
    }));
    expect(tx.restaurantTable.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: targetTableId, companyId: COMPANY_ID, state: 'free', mergedIntoTableId: null },
      data: expect.objectContaining({ state: 'occupied', guestCount: 2 }),
    }));
  });

  test('merges orders while retaining seat and course-round assignments', async () => {
    const sourceOrderId = '3'.repeat(24);
    const sourceTableId = '4'.repeat(24);
    const sourceItemId = '5'.repeat(24);
    const targetItemId = '6'.repeat(24);
    const sourceOrder = {
      id: sourceOrderId,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: sourceTableId,
      status: 'open',
      orderKind: 'dining',
      version: 1,
      guestCount: 1,
    };
    const targetOrder = {
      id: ORDER_ID,
      companyId: COMPANY_ID,
      registerId: REGISTER_ID,
      tableId: TABLE_ID,
      status: 'open',
      orderKind: 'dining',
      version: 1,
      guestCount: 2,
    };
    const sourceSnapshot = {
      trainingMode: false,
      items: [{ id: sourceItemId, status: 'sent', seatNumber: 1, roundNumber: 1 }],
      rounds: [{ roundNumber: 1, ticketIds: [] }],
    };
    const targetSnapshot = {
      trainingMode: false,
      items: [{ id: targetItemId, status: 'sent', seatNumber: 1, roundNumber: 1 }],
      rounds: [{ roundNumber: 1, ticketIds: [] }],
    };
    tx.restaurantOrder.findFirst
      .mockResolvedValueOnce(sourceOrder)
      .mockResolvedValueOnce(targetOrder);
    tx.restaurantTable.findFirst
      .mockResolvedValueOnce({ id: sourceTableId, name: 'A1', state: 'occupied', capacity: 2, mergedIntoTableId: null })
      .mockResolvedValueOnce({ id: TABLE_ID, name: 'A2', state: 'occupied', capacity: 2, guestCount: 2, mergedIntoTableId: null });
    tx.restaurantOrderEvent.findFirst.mockImplementation(async ({ where }) => ({
      payloadJson: { snapshot: where.orderId === sourceOrderId ? sourceSnapshot : targetSnapshot },
    }));
    tx.restaurantOrder.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantTable.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantStockCommitment.updateMany.mockResolvedValue({ count: 1 });
    tx.restaurantKitchenTicket.findMany.mockResolvedValue([]);

    const result = await orderService.mergeRestaurantOrders(COMPANY_ID, sourceOrderId, {
      targetOrderId: ORDER_ID,
      expectedVersion: 1,
      targetExpectedVersion: 1,
    }, actor, 'restaurant-table-merge-0001');

    expect(result.guestCount).toBe(3);
    expect(result.items.find((item) => item.id === sourceItemId)).toMatchObject({
      seatNumber: 3,
      roundNumber: 2,
    });
    expect(tx.restaurantStockCommitment.updateMany).toHaveBeenCalledWith({
      where: { companyId: COMPANY_ID, orderId: sourceOrderId },
      data: { orderId: ORDER_ID },
    });
    expect(tx.restaurantOrderEvent.create.mock.calls.map(([call]) => call.data.eventType)).toEqual(
      expect.arrayContaining(['ORDERS_MERGED', 'ORDER_MERGED']),
    );
  });
});
