'use strict';

const crypto = require('crypto');
const { prisma } = require('../lib/prisma');
const { generateObjectId } = require('../utils/objectId');
const restaurantSetupService = require('./posRestaurantSetupService');
const restaurantInventoryService = require('./posRestaurantInventoryService');
const {
  resolveRestaurantMenuPrice,
  resolveRestaurantMenuTax,
} = require('./posRestaurantPricingService');
const moduleEntitlementService = require('./moduleEntitlementService');
const socketService = require('./socketService');
const { writePosAuditLog } = require('./posAuditService');
const { resolveHardwareSettings } = require('./posDrawerPolicyService');

const ID_PATTERN = /^[a-f0-9]{24}$/i;
const STATIONS = new Set(['kitchen', 'bar', 'grill']);
const OPEN_ORDER_STATUS = 'open';
const ACTIVE_ORDER_STATUSES = ['open', 'billed'];
const ACTIVE_TICKET_STATUSES = ['queued', 'preparing', 'ready'];

function fail(code, message, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function normalizeCustomItemPrice(value) {
  if (value == null || String(value).trim() === '') {
    throw fail('RESTAURANT_CUSTOM_ITEM_PRICE_INVALID', 'Enter a valid custom-item price.');
  }
  const price = Number(value);
  if (!Number.isSafeInteger(price) || price < 0 || price > 1000000000) {
    throw fail('RESTAURANT_CUSTOM_ITEM_PRICE_INVALID', 'Enter a valid custom-item price.');
  }
  return String(price);
}

function requireCompany(value) {
  const companyId = String(value || '').trim();
  if (!ID_PATTERN.test(companyId)) {
    throw fail('RESTAURANT_COMPANY_REQUIRED', 'A valid company context is required.', 400);
  }
  return companyId;
}

function requireActor(actor) {
  const userId = String(actor?.userId || '').trim();
  if (!ID_PATTERN.test(userId)) {
    throw fail('RESTAURANT_ACTOR_REQUIRED', 'A valid signed-in POS user is required.', 401);
  }
  const registerId = String(actor?.registerId || '').trim();
  if (!ID_PATTERN.test(registerId)) {
    throw fail('RESTAURANT_REGISTER_REQUIRED', 'A valid POS register is required.', 401);
  }
  return { ...actor, userId, registerId };
}

function requireCustomItemManager(actor) {
  if (!Array.isArray(actor.permissions) || !actor.permissions.includes('pos.payment.reconcile')) {
    throw fail('RESTAURANT_CUSTOM_ITEM_MANAGER_REQUIRED', 'A manager must review custom items before billing.', 403);
  }
}

function normalizeId(value, label) {
  const id = String(value || '').trim();
  if (!ID_PATTERN.test(id)) throw fail('RESTAURANT_ORDER_INVALID', `Choose a valid ${label}.`);
  return id;
}

function normalizeText(value, label, maxLength, { required = false } = {}) {
  const text = String(value ?? '').normalize('NFKC').trim();
  if (required && !text) throw fail('RESTAURANT_ORDER_INVALID', `${label} is required.`);
  if (text.length > maxLength) throw fail('RESTAURANT_ORDER_INVALID', `${label} must be ${maxLength} characters or fewer.`);
  return text;
}

function normalizeExpectedVersion(value) {
  const version = Number(value);
  if (!Number.isInteger(version) || version < 1) {
    throw fail('RESTAURANT_ORDER_VERSION_REQUIRED', 'Refresh the order before making this change.', 409);
  }
  return version;
}

function emptySnapshot(trainingMode = false) {
  return { items: [], rounds: [], trainingMode: Boolean(trainingMode) };
}

function readSnapshot(event) {
  const payload = event?.payloadJson;
  const snapshot = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload.snapshot
    : null;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return emptySnapshot();
  return {
    items: Array.isArray(snapshot.items) ? snapshot.items : [],
    rounds: Array.isArray(snapshot.rounds) ? snapshot.rounds : [],
    heldCourseIds: Array.isArray(snapshot.heldCourseIds)
      ? [...new Set(snapshot.heldCourseIds.filter((id) => typeof id === 'string' && ID_PATTERN.test(id)))]
      : [],
    trainingMode: Boolean(snapshot.trainingMode),
    ...(typeof snapshot.trainingTableId === 'string' && ID_PATTERN.test(snapshot.trainingTableId)
      ? { trainingTableId: snapshot.trainingTableId }
      : {}),
  };
}

async function findOrder(tx, companyId, orderId) {
  const order = await tx.restaurantOrder.findFirst({
    where: { id: orderId, companyId },
  });
  if (!order) throw fail('RESTAURANT_ORDER_NOT_FOUND', 'This order is not available in this company.', 404);
  return order;
}

async function findSnapshot(tx, companyId, order) {
  const event = await tx.restaurantOrderEvent.findFirst({
    where: { companyId, orderId: order.id, version: order.version },
  });
  return readSnapshot(event);
}

function orderView(order, snapshot) {
  return {
    id: order.id,
    companyId: order.companyId,
    registerId: order.registerId,
    tableId: order.tableId || snapshot.trainingTableId || null,
    orderKind: order.orderKind,
    status: order.status,
    version: order.version,
    guestCount: order.guestCount,
    waiterId: order.waiterId,
    tabName: order.tabName,
    customerName: order.customerName || null,
    customerPhone: order.customerPhone || null,
    deliveryAddress: order.deliveryAddress || null,
    openedAt: order.openedAt,
    updatedAt: order.updatedAt,
    items: snapshot.items.map(({ modifierStockEffects, ...item }) => item),
    rounds: snapshot.rounds,
    heldCourseIds: snapshot.heldCourseIds || [],
    trainingMode: snapshot.trainingMode,
  };
}

function reservationView(reservation) {
  return {
    id: reservation.id,
    tableId: reservation.tableId,
    guestName: reservation.guestName,
    guestPhone: reservation.guestPhone,
    guestCount: reservation.guestCount,
    startsAt: reservation.startsAt,
    endsAt: reservation.endsAt,
    status: reservation.status,
    seatedOrderId: reservation.seatedOrderId || null,
  };
}

async function listShiftHandoverOrders(client, companyId, registerId) {
  const orders = await client.restaurantOrder.findMany({
    where: { companyId, registerId, status: { in: ACTIVE_ORDER_STATUSES } },
    orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
  });
  if (!orders.length) return [];

  const [events, tables] = await Promise.all([
    client.restaurantOrderEvent.findMany({
      where: { companyId, orderId: { in: orders.map((order) => order.id) } },
      orderBy: [{ orderId: 'asc' }, { version: 'desc' }],
    }),
    client.restaurantTable.findMany({
      where: { companyId, id: { in: orders.map((order) => order.tableId).filter(Boolean) } },
      select: { id: true, name: true },
    }),
  ]);
  const snapshots = new Map();
  for (const event of events) {
    if (!snapshots.has(event.orderId)) snapshots.set(event.orderId, readSnapshot(event));
  }
  const tableNames = new Map(tables.map((table) => [table.id, table.name]));

  return orders.filter((order) => !(snapshots.get(order.id) || emptySnapshot()).trainingMode).map((order) => {
    const snapshot = snapshots.get(order.id) || emptySnapshot();
    return {
      id: order.id,
      orderKind: order.orderKind,
      status: order.status,
      tableId: order.tableId,
      tableName: order.tableId ? tableNames.get(order.tableId) || null : null,
      tabName: order.tabName,
      waiterId: order.waiterId,
      openedAt: order.openedAt,
      itemCount: snapshot.items.filter((item) => item.status !== 'voided')
        .reduce((count, item) => count + Number(item.quantity || 0), 0),
    };
  });
}

async function carryOpenOrdersForShiftHandover(tx, {
  companyId,
  registerId,
  fromUserId,
  toUserId,
  shiftId,
  toShiftId,
}) {
  const openOrders = await tx.restaurantOrder.findMany({
    where: { companyId, registerId, status: { in: ACTIVE_ORDER_STATUSES } },
    orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
  });
  const activeOrders = [];
  for (const order of openOrders) {
    const snapshot = await findSnapshot(tx, companyId, order);
    if (!snapshot.trainingMode) activeOrders.push({ order, snapshot });
  }
  const transferredChecks = [];
  for (const { order } of activeOrders.filter(({ order: activeOrder }) => activeOrder.status === 'billed')) {
    const bills = await tx.restaurantBill.findMany({
      where: { companyId, orderId: order.id, status: 'pending_payment', invoiceId: { not: null } },
      select: { id: true, invoiceId: true },
    });
    for (const bill of bills) {
      const invoice = await tx.invoice.findFirst({
        where: { id: bill.invoiceId, companyId, posOrigin: true },
        select: { id: true, status: true, cashierId: true, shiftId: true, referenceNo: true },
      });
      if (!invoice || invoice.status !== 'PENDING_PAYMENT') {
        throw fail('RESTAURANT_BILL_HANDOVER_STATE_INVALID', 'A billed check is not in a transferable unpaid state. Resolve it before cashier handover.', 409);
      }
      await tx.invoice.update({
        where: { id: invoice.id },
        data: {
          cashierId: toUserId,
          ...(toShiftId ? { shiftId: toShiftId } : {}),
        },
      });
      transferredChecks.push({ billId: bill.id, invoiceId: invoice.id, referenceNo: invoice.referenceNo });
    }
  }
  if (transferredChecks.length) {
    await writePosAuditLog({
      companyId,
      registerId,
      userId: fromUserId,
      event: 'RESTAURANT_BILLS_HANDED_OVER',
      metadata: {
        fromUserId,
        toUserId,
        fromShiftId: shiftId,
        toShiftId: toShiftId || shiftId,
        checks: transferredChecks,
      },
    }, tx);
  }

  const carriedOrders = [];
  for (const { order, snapshot } of activeOrders) {
    if (order.waiterId === toUserId) continue;
    const updated = await writeOrderVersion(
      tx,
      order,
      snapshot,
      'TAB_CARRIED',
      {
        handover: {
          shiftId,
          fromUserId,
          toUserId,
        },
      },
      { userId: fromUserId },
      `shift-handover:${shiftId}:${order.id}:${order.version + 1}`,
      { waiterId: toUserId },
    );
    carriedOrders.push(orderView(updated, snapshot));
  }
  return { orders: carriedOrders };
}

function notifyHandoverOrders(companyId, orders) {
  for (const order of orders) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId: order.id,
      version: order.version,
      change: 'tab_carried',
    });
  }
}

function decimalText(value) {
  return value == null ? '0' : String(value);
}

async function ticketRecipeMap(tx, companyId, items) {
  const productIds = [...new Set(items.map((item) => String(item.productId || '')).filter(Boolean))];
  if (!productIds.length) return new Map();
  const menuItems = await tx.restaurantMenuItem.findMany({
    where: { companyId, productId: { in: productIds }, isAvailable: true },
  });
  const menuItemIds = menuItems.map((item) => item.id);
  const ingredients = menuItemIds.length
    ? await tx.restaurantRecipeIngredient.findMany({
      where: { companyId, menuItemId: { in: menuItemIds } },
    })
    : [];
  const stockProductIds = [...new Set([
    ...menuItems.map((item) => item.barStockProductId).filter(Boolean),
    ...ingredients.map((ingredient) => ingredient.productId),
  ])];
  const products = stockProductIds.length
    ? await tx.product.findMany({
      where: { companyId, id: { in: stockProductIds } },
      select: { id: true, name: true, unit: true, customFields: true },
    })
    : [];
  const menuByProductId = new Map(menuItems.map((item) => [item.productId, item]));
  const ingredientsByMenuItemId = new Map();
  for (const ingredient of ingredients) {
    const list = ingredientsByMenuItemId.get(ingredient.menuItemId) || [];
    list.push(ingredient);
    ingredientsByMenuItemId.set(ingredient.menuItemId, list);
  }
  const productById = new Map(products.map((product) => [product.id, product]));
  const recipeByProductId = new Map();
  for (const item of items) {
    const menuItem = menuByProductId.get(item.productId);
    if (!menuItem) continue;
    const recipe = (ingredientsByMenuItemId.get(menuItem.id) || []).map((ingredient) => {
      const product = productById.get(ingredient.productId);
      const unit = ingredient.unitCode === 'base'
        ? product?.unit || ingredient.unitCode
        : product?.customFields?.purchaseUnits?.find((entry) => entry.code === ingredient.unitCode)?.label
          || ingredient.unitCode;
      return {
        productId: ingredient.productId,
        name: product?.name || 'Stock item',
        quantity: String(ingredient.quantity),
        unit,
      };
    });
    recipeByProductId.set(item.productId, recipe);
  }
  return recipeByProductId;
}

function normalizeQuantity(value) {
  const quantity = Number(value);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
    throw fail('RESTAURANT_ORDER_INVALID', 'Item quantity must be a whole number from 1 to 99.');
  }
  return quantity;
}

function eventKey(value) {
  const key = String(value || '').trim();
  if (!key || key.length > 160) throw fail('POS_IDEMPOTENCY_KEY_REQUIRED', 'Refresh and retry this action.');
  return key;
}

async function writeOrderVersion(
  tx,
  order,
  snapshot,
  eventType,
  eventPayload,
  actor,
  key,
  extraData = {},
  expectedStatus = OPEN_ORDER_STATUS,
) {
  const nextVersion = order.version + 1;
  const now = new Date();
  const updated = await tx.restaurantOrder.updateMany({
    where: {
      id: order.id,
      companyId: order.companyId,
      status: expectedStatus,
      version: order.version,
    },
    data: { ...extraData, version: nextVersion, updatedAt: now },
  });
  if (updated.count !== 1) {
    throw fail('RESTAURANT_ORDER_VERSION_CONFLICT', 'Another staff member changed this order. Refresh and try again.', 409);
  }
  await tx.restaurantOrderEvent.create({
    data: {
      id: generateObjectId(),
      companyId: order.companyId,
      orderId: order.id,
      version: nextVersion,
      idempotencyKey: key,
      eventType,
      payloadJson: { ...eventPayload, snapshot },
      actorId: actor.userId,
      createdAt: now,
    },
  });
  const auditEventByType = {
    ITEMS_UPDATED: 'RESTAURANT_ORDER_ITEMS_UPDATED',
    ROUND_SENT: 'RESTAURANT_ORDER_ROUND_SENT',
    BILL_ISSUED: 'RESTAURANT_ORDER_BILL_ISSUED',
    BILL_PAID: 'RESTAURANT_ORDER_BILL_PAID',
    CUSTOM_ITEM_PRICED: 'RESTAURANT_CUSTOM_ITEM_PRICED',
    COURSE_HELD: 'RESTAURANT_COURSE_HOLD_UPDATED',
    COURSE_RELEASED: 'RESTAURANT_COURSE_HOLD_UPDATED',
    TICKET_STATUS_UPDATED: 'RESTAURANT_TICKET_STATUS_UPDATED',
  };
  const auditEvent = auditEventByType[eventType];
  if (auditEvent) {
    await writePosAuditLog({
      companyId: order.companyId,
      registerId: actor.registerId,
      userId: actor.userId,
      event: auditEvent,
      entityType: 'restaurant_order',
      entityId: order.id,
      metadata: {
        orderId: order.id,
        orderVersion: nextVersion,
        eventType,
        ...(eventType === 'ROUND_SENT' && Number.isInteger(eventPayload?.roundNumber)
          ? { roundNumber: eventPayload.roundNumber, ticketCount: eventPayload.ticketIds?.length || 0 }
          : {}),
        ...(eventType === 'CUSTOM_ITEM_PRICED'
          ? {
            itemId: eventPayload.itemId,
            productId: eventPayload.productId,
            unitPrice: eventPayload.unitPrice,
          }
          : {}),
        ...(['COURSE_HELD', 'COURSE_RELEASED'].includes(eventType)
          ? { courseId: eventPayload.courseId, held: eventType === 'COURSE_HELD' }
          : {}),
      },
    }, tx);
  }
  return { ...order, ...extraData, version: nextVersion, updatedAt: now };
}

async function getOverview(companyIdValue, actor = {}) {
  const companyId = requireCompany(companyIdValue);
  const setup = await restaurantSetupService.getSetup(companyId);
  const reservations = actor.trainingMode === true
    ? []
    : await prisma.restaurantReservation.findMany({
      where: { companyId, status: 'reserved', endsAt: { gt: new Date() } },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        tableId: true,
        guestName: true,
        guestPhone: true,
        guestCount: true,
        startsAt: true,
        endsAt: true,
        status: true,
        seatedOrderId: true,
      },
    });
  const reservedTableIds = new Set(reservations.map((reservation) => reservation.tableId));
  const mergedSeatsByTarget = new Map();
  for (const area of setup.areas) {
    for (const table of area.tables) {
      if (table.mergedIntoTableId) {
        mergedSeatsByTarget.set(
          table.mergedIntoTableId,
          (mergedSeatsByTarget.get(table.mergedIntoTableId) || 0) + Number(table.seats || 0),
        );
      }
    }
  }
  const areas = setup.areas
    .filter((area) => area.isActive)
    .map((area) => ({
      ...area,
      tables: area.tables.map((table) => ({
        ...table,
        seats: Number(table.seats || 0) + (mergedSeatsByTarget.get(table.id) || 0),
        state: table.state === 'free' && reservedTableIds.has(table.id) ? 'reserved' : table.state,
      })),
    }));
  const orders = await prisma.restaurantOrder.findMany({
    where: { companyId, status: { in: ACTIVE_ORDER_STATUSES } },
    orderBy: [{ updatedAt: 'desc' }, { openedAt: 'desc' }],
  });
  const orderIds = orders.map((order) => order.id);
  const [events, readyTickets] = await Promise.all([
    orderIds.length
      ? prisma.restaurantOrderEvent.findMany({
        where: { companyId, orderId: { in: orderIds } },
        orderBy: { version: 'desc' },
      })
      : [],
    prisma.restaurantKitchenTicket.findMany({
      where: { companyId, status: 'ready' },
      orderBy: [{ updatedAt: 'desc' }],
    }),
  ]);
  const activeOrderIds = new Set(orderIds);
  const missingReadyTicketOrderIds = [...new Set(
    readyTickets
      .map((ticket) => ticket.orderId)
      .filter((orderId) => !activeOrderIds.has(orderId)),
  )];
  const readyTicketOrders = missingReadyTicketOrderIds.length
    ? await prisma.restaurantOrder.findMany({
      where: { companyId, id: { in: missingReadyTicketOrderIds } },
    })
    : [];
  const readyTicketEvents = readyTicketOrders.length
    ? await prisma.restaurantOrderEvent.findMany({
      where: {
        companyId,
        OR: readyTicketOrders.map((order) => ({ orderId: order.id, version: order.version })),
      },
    })
    : [];
  const ordersById = new Map([...orders, ...readyTicketOrders].map((order) => [order.id, order]));
  const snapshots = new Map();
  for (const event of [...events, ...readyTicketEvents]) {
    if (!snapshots.has(event.orderId)) snapshots.set(event.orderId, readSnapshot(event));
  }
  const visibleOrders = orders.filter((order) => {
    const trainingMode = snapshots.get(order.id)?.trainingMode === true;
    return trainingMode
      ? actor.trainingMode === true && String(order.registerId) === String(actor.registerId || '')
      : actor.trainingMode !== true;
  });
  const waiterIds = [...new Set(visibleOrders.map((order) => order.waiterId).filter(Boolean).map(String))];
  const waiters = waiterIds.length
    ? await prisma.user.findMany({
      where: { companyId, id: { in: waiterIds } },
      select: { id: true, name: true },
    })
    : [];
  const waiterNameById = new Map(waiters.map((waiter) => [String(waiter.id), waiter.name]));
  const enabledMenuCategoryIds = new Set(
    setup.categories.filter((category) => category.isEnabled)
      .map((category) => category.id),
  );
  const availableMenuItems = setup.menuItems.filter((item) => item.isAvailable && enabledMenuCategoryIds.has(item.menuCategoryId));
  const menuItems = await restaurantInventoryService.getMenuStockAvailability(prisma, {
    companyId,
    registerId: actor.registerId,
    menuItems: availableMenuItems,
    inventorySettings: setup.inventorySettings,
  });

  return {
    companyTimeZone: setup.companyTimeZone,
    categories: setup.categories.filter((category) => category.isEnabled),
    menuItems: menuItems.map((item) => ({
      ...item,
      isBarFavorite: Array.isArray(item.favoriteRegisterIds)
        && item.favoriteRegisterIds.includes(String(actor.registerId || '')),
    })),
    courses: setup.courses.filter((course) => course.isActive),
    areas,
    reservations,
    orders: visibleOrders.map((order) => ({
      ...orderView(order, snapshots.get(order.id) || emptySnapshot()),
      waiterName: order.waiterId ? waiterNameById.get(String(order.waiterId)) || null : null,
    })),
    readyTickets: actor.trainingMode === true
      ? []
      : readyTickets.filter((ticket) => ordersById.has(ticket.orderId)
        && snapshots.get(ticket.orderId)?.trainingMode !== true),
    displays: {
      kitchen: socketService.hasRestaurantDisplay(companyId, 'kitchen'),
      bar: socketService.hasRestaurantDisplay(companyId, 'bar'),
      grill: socketService.hasRestaurantDisplay(companyId, 'grill'),
    },
  };
}

async function getOrder(companyIdValue, orderIdValue, actorValue) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const actor = requireActor(actorValue);
  return prisma.$transaction(async (tx) => {
    const order = await findOrder(tx, companyId, orderId);
    const snapshot = await findSnapshot(tx, companyId, order);
    assertTrainingMode(actor, snapshot, order);
    const tickets = await tx.restaurantKitchenTicket.findMany({
      where: { companyId, orderId },
      orderBy: [{ roundNumber: 'asc' }, { station: 'asc' }],
    });
    return { ...orderView(order, snapshot), tickets };
  });
}

async function createReservation(companyIdValue, body, actorValue) {
  const companyId = requireCompany(companyIdValue);
  const actor = requireActor(actorValue);
  if (actor.trainingMode) {
    throw fail('RESTAURANT_TRAINING_ORDER', 'Reservations cannot be changed in training mode.', 409);
  }
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const tableId = normalizeId(source.tableId, 'table');
  const reservationId = source.offlineReservationId
    ? normalizeId(source.offlineReservationId, 'reservation')
    : generateObjectId();
  const guestName = normalizeText(source.guestName, 'Guest name', 120, { required: true });
  const guestPhone = normalizeText(source.guestPhone, 'Guest phone', 32, { required: true });
  const guestCount = Number(source.guestCount);
  if (!Number.isInteger(guestCount) || guestCount < 1 || guestCount > 100) {
    throw fail('RESTAURANT_RESERVATION_INVALID', 'Guest count must be a whole number from 1 to 100.');
  }
  const startsAt = typeof source.startsAt === 'string' ? new Date(source.startsAt) : null;
  const endsAt = typeof source.endsAt === 'string' ? new Date(source.endsAt) : null;
  if (!startsAt || Number.isNaN(startsAt.getTime()) || !endsAt || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) {
    throw fail('RESTAURANT_RESERVATION_INVALID', 'Enter a valid reservation start and end time.');
  }
  const now = new Date();
  if (endsAt <= now) {
    throw fail('RESTAURANT_RESERVATION_INVALID', 'The reservation end time must be in the future.');
  }

  const reservation = await prisma.$transaction(async (tx) => {
    if (source.offlineReservationId) {
      const existing = await tx.restaurantReservation.findFirst({
        where: { id: reservationId, companyId },
      });
      if (existing) {
        const sameRequest = existing.tableId === tableId
          && existing.guestName === guestName
          && existing.guestPhone === guestPhone
          && existing.guestCount === guestCount
          && new Date(existing.startsAt).getTime() === startsAt.getTime()
          && new Date(existing.endsAt).getTime() === endsAt.getTime();
        if (sameRequest) return existing;
        throw fail(
          'RESTAURANT_RESERVATION_ID_CONFLICT',
          'This offline reservation ID was already used for different reservation details.',
          409,
        );
      }
    }

    const locked = await tx.$queryRawUnsafe(
      'SELECT "id" FROM "restaurant_tables" WHERE "id" = $1 AND "company_id" = $2 FOR UPDATE',
      tableId,
      companyId,
    );
    if (!locked.length) {
      throw fail('RESTAURANT_TABLE_NOT_FOUND', 'This table is not available in this company.', 404);
    }
    const table = await tx.restaurantTable.findFirst({
      where: { id: tableId, companyId },
      select: { id: true, capacity: true, mergedIntoTableId: true, state: true },
    });
    if (!table || table.mergedIntoTableId) {
      throw fail('RESTAURANT_TABLE_NOT_FOUND', 'This table is not available for reservations.', 404);
    }
    if (guestCount > table.capacity) {
      throw fail('RESTAURANT_RESERVATION_INVALID', 'Guest count cannot exceed the table capacity.');
    }
    if (startsAt <= now && table.state !== 'free') {
      throw fail('RESTAURANT_TABLE_IN_USE', 'This table is not available at the reservation start time.', 409);
    }
    const conflict = await tx.restaurantReservation.findFirst({
      where: {
        companyId,
        tableId,
        status: 'reserved',
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
      },
      select: { id: true },
    });
    if (conflict) {
      throw fail('RESTAURANT_RESERVATION_CONFLICT', 'This table already has an overlapping reservation.', 409);
    }
    const created = await tx.restaurantReservation.create({
      data: {
        id: reservationId,
        companyId,
        tableId,
        guestName,
        guestPhone,
        guestCount,
        startsAt,
        endsAt,
        status: 'reserved',
        createdById: actor.userId,
        createdAt: now,
        updatedAt: now,
      },
    });
    await writePosAuditLog({
      companyId,
      registerId: actor.registerId,
      userId: actor.userId,
      event: 'RESTAURANT_RESERVATION_CREATED',
      entityType: 'restaurant_reservation',
      entityId: created.id,
      metadata: { tableId, startsAt, endsAt, guestCount },
    }, tx);
    return created;
  });
  socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
    change: 'reservation_created',
    reservationId: reservation.id,
  });
  return reservationView(reservation);
}

async function cancelReservation(companyIdValue, reservationIdValue, actorValue) {
  const companyId = requireCompany(companyIdValue);
  const actor = requireActor(actorValue);
  if (actor.trainingMode) {
    throw fail('RESTAURANT_TRAINING_ORDER', 'Reservations cannot be changed in training mode.', 409);
  }
  const reservationId = normalizeId(reservationIdValue, 'reservation');
  const result = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRawUnsafe(
      'SELECT "id" FROM "restaurant_reservations" WHERE "id" = $1 AND "company_id" = $2 FOR UPDATE',
      reservationId,
      companyId,
    );
    if (!locked.length) {
      throw fail('RESTAURANT_RESERVATION_NOT_FOUND', 'This reservation is not available in this company.', 404);
    }
    const reservation = await tx.restaurantReservation.findFirst({
      where: { id: reservationId, companyId },
    });
    if (!reservation) {
      throw fail('RESTAURANT_RESERVATION_NOT_FOUND', 'This reservation is not available in this company.', 404);
    }
    if (reservation.status === 'cancelled') return reservation;
    if (reservation.status !== 'reserved') {
      throw fail('RESTAURANT_RESERVATION_CONFLICT', 'A seated reservation cannot be cancelled.', 409);
    }
    const cancelled = await tx.restaurantReservation.updateMany({
      where: { id: reservationId, companyId, status: 'reserved' },
      data: { status: 'cancelled', updatedAt: new Date() },
    });
    if (cancelled.count !== 1) {
      throw fail('RESTAURANT_RESERVATION_CONFLICT', 'This reservation changed before it could be cancelled.', 409);
    }
    await writePosAuditLog({
      companyId,
      registerId: actor.registerId,
      userId: actor.userId,
      event: 'RESTAURANT_RESERVATION_CANCELLED',
      entityType: 'restaurant_reservation',
      entityId: reservationId,
      metadata: { tableId: reservation.tableId },
    }, tx);
    return { ...reservation, status: 'cancelled', updatedAt: new Date() };
  });
  socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
    change: 'reservation_cancelled',
    reservationId: result.id,
  });
  return reservationView(result);
}

async function markTableCleaned(companyIdValue, tableIdValue, actorValue) {
  const companyId = requireCompany(companyIdValue);
  const actor = requireActor(actorValue);
  if (actor.trainingMode) {
    throw fail('RESTAURANT_TRAINING_ORDER', 'Tables cannot be changed in training mode.', 409);
  }
  const tableId = normalizeId(tableIdValue, 'table');
  const table = await prisma.$transaction(async (tx) => {
    const updated = await tx.restaurantTable.updateMany({
      where: { id: tableId, companyId, state: 'needs_cleaning' },
      data: { state: 'free', version: { increment: 1 }, lastChangedById: actor.userId, updatedAt: new Date() },
    });
    if (updated.count !== 1) {
      const current = await tx.restaurantTable.findFirst({
        where: { id: tableId, companyId },
        select: { id: true, state: true },
      });
      if (!current) throw fail('RESTAURANT_TABLE_NOT_FOUND', 'This table is not available in this company.', 404);
      throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'Only a table marked for cleaning can be returned to service.', 409);
    }
    await tx.restaurantTable.updateMany({
      where: { companyId, mergedIntoTableId: tableId, state: { in: ['merged', 'needs_cleaning'] } },
      data: {
        state: 'free',
        guestCount: 0,
        mergedIntoTableId: null,
        version: { increment: 1 },
        lastChangedById: actor.userId,
        updatedAt: new Date(),
      },
    });
    await writePosAuditLog({
      companyId,
      registerId: actor.registerId,
      userId: actor.userId,
      event: 'RESTAURANT_TABLE_CLEANED',
      entityType: 'restaurant_table',
      entityId: tableId,
      metadata: {},
    }, tx);
    return { id: tableId, state: 'free' };
  });
  socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
    change: 'table_cleaned',
    tableId,
  });
  return table;
}

async function lockRestaurantRows(tx, companyId, orderIds, tableIds) {
  for (const id of [...new Set(tableIds.filter(Boolean))].sort()) {
    const locked = await tx.$queryRawUnsafe(
      'SELECT "id" FROM "restaurant_tables" WHERE "id" = $1 AND "company_id" = $2 FOR UPDATE',
      id,
      companyId,
    );
    if (!locked.length) throw fail('RESTAURANT_TABLE_NOT_FOUND', 'A table is no longer available in this company.', 404);
  }
  for (const id of [...new Set(orderIds.filter(Boolean))].sort()) {
    const locked = await tx.$queryRawUnsafe(
      'SELECT "id" FROM "restaurant_orders" WHERE "id" = $1 AND "company_id" = $2 FOR UPDATE',
      id,
      companyId,
    );
    if (!locked.length) throw fail('RESTAURANT_ORDER_NOT_FOUND', 'An order is no longer available in this company.', 404);
  }
}

async function assertTablesHaveNoFutureReservations(tx, companyId, tableIds) {
  const reservation = await tx.restaurantReservation.findFirst({
    where: {
      companyId,
      tableId: { in: [...new Set(tableIds)] },
      status: 'reserved',
      endsAt: { gt: new Date() },
    },
    select: { id: true },
  });
  if (reservation) {
    throw fail('RESTAURANT_TABLE_RESERVED', 'Cancel or seat the upcoming reservation before changing these tables.', 409);
  }
}

async function updateActiveTicketLocation(tx, companyId, sourceOrderId, {
  targetOrderId = sourceOrderId,
  tableId,
  tableName,
  roundOffset = 0,
  seatOffset = 0,
}) {
  const tickets = await tx.restaurantKitchenTicket.findMany({
    where: { companyId, orderId: sourceOrderId, status: { in: ['queued', 'preparing', 'ready'] } },
  });
  const moved = [];
  for (const ticket of tickets) {
    const payload = ticket.payloadJson && typeof ticket.payloadJson === 'object' && !Array.isArray(ticket.payloadJson)
      ? ticket.payloadJson
      : {};
    const nextRoundNumber = Number(ticket.roundNumber) + roundOffset;
    await tx.restaurantKitchenTicket.update({
      where: { id: ticket.id },
      data: {
        orderId: targetOrderId,
        roundNumber: nextRoundNumber,
        payloadJson: {
          ...payload,
          orderId: targetOrderId,
          tableId,
          tableName,
          roundNumber: nextRoundNumber,
          items: Array.isArray(payload.items)
            ? payload.items.map((item) => ({
              ...item,
              ...(item.seatNumber ? { seatNumber: Number(item.seatNumber) + seatOffset } : {}),
            }))
            : [],
        },
      },
    });
    moved.push({ id: ticket.id, station: ticket.station, orderId: targetOrderId, roundNumber: nextRoundNumber });
  }
  return moved;
}

async function transferOrderToTable(companyIdValue, orderIdValue, body, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const targetTableId = normalizeId(body?.targetTableId, 'target table');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  const expectedVersion = normalizeExpectedVersion(body?.expectedVersion);
  if (actor.trainingMode) {
    throw fail('RESTAURANT_TRAINING_ORDER', 'Training orders cannot be transferred between tables.', 409);
  }
  const result = await prisma.$transaction(async (tx) => {
    const order = await findOrder(tx, companyId, orderId);
    if (order.status !== OPEN_ORDER_STATUS || order.orderKind !== 'dining' || !order.tableId) {
      throw fail('RESTAURANT_ORDER_TRANSFER_INVALID', 'Only an open, unbilled dining order assigned to a table can be transferred.', 409);
    }
    if (order.version !== expectedVersion) {
      throw fail('RESTAURANT_ORDER_VERSION_CONFLICT', 'Another staff member changed this order. Refresh and try again.', 409);
    }
    if (String(order.registerId) !== actor.registerId) {
      throw fail('RESTAURANT_ORDER_REGISTER_MISMATCH', 'Transfer this order on the register that created it.', 403);
    }
    if (targetTableId === order.tableId) {
      throw fail('RESTAURANT_ORDER_TRANSFER_INVALID', 'Choose a different table for this order.', 400);
    }
    await lockRestaurantRows(tx, companyId, [orderId], [order.tableId, targetTableId]);
    const [sourceTable, targetTable, targetOrder] = await Promise.all([
      tx.restaurantTable.findFirst({
        where: { id: order.tableId, companyId },
        select: { id: true, name: true, state: true, mergedIntoTableId: true },
      }),
      tx.restaurantTable.findFirst({
        where: { id: targetTableId, companyId },
        select: { id: true, name: true, state: true, capacity: true, mergedIntoTableId: true },
      }),
      tx.restaurantOrder.findFirst({
        where: { companyId, tableId: targetTableId, status: { in: ACTIVE_ORDER_STATUSES } },
        select: { id: true },
      }),
    ]);
    if (!sourceTable || !targetTable) throw fail('RESTAURANT_TABLE_NOT_FOUND', 'A selected table is no longer available.', 404);
    if (sourceTable.state !== 'occupied' || sourceTable.mergedIntoTableId
      || targetTable.state !== 'free' || targetTable.mergedIntoTableId || targetOrder) {
      throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'Transfer requires the source table to be occupied and the destination table to be free.', 409);
    }
    if (Number(order.guestCount) > Number(targetTable.capacity)) {
      throw fail('RESTAURANT_ORDER_INVALID', 'The destination table does not have enough seats for this party.', 409);
    }
    await assertTablesHaveNoFutureReservations(tx, companyId, [order.tableId, targetTableId]);
    const sourceReleased = await tx.restaurantTable.updateMany({
      where: { id: order.tableId, companyId, state: 'occupied', mergedIntoTableId: null },
      data: { state: 'free', guestCount: 0, version: { increment: 1 }, lastChangedById: actor.userId },
    });
    const targetClaimed = await tx.restaurantTable.updateMany({
      where: { id: targetTableId, companyId, state: 'free', mergedIntoTableId: null },
      data: { state: 'occupied', guestCount: order.guestCount, version: { increment: 1 }, lastChangedById: actor.userId },
    });
    if (sourceReleased.count !== 1 || targetClaimed.count !== 1) {
      throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'A table changed during transfer. Refresh and try again.', 409);
    }
    const snapshot = await findSnapshot(tx, companyId, order);
    assertTrainingMode(actor, snapshot, order);
    const updatedOrder = await writeOrderVersion(
      tx,
      order,
      snapshot,
      'ORDER_TABLE_TRANSFERRED',
      { fromTableId: sourceTable.id, toTableId: targetTableId },
      actor,
      key,
      { tableId: targetTableId },
    );
    const tickets = await updateActiveTicketLocation(tx, companyId, orderId, {
      tableId: targetTableId,
      tableName: targetTable.name,
    });
    await writePosAuditLog({
      companyId,
      registerId: actor.registerId,
      userId: actor.userId,
      event: 'RESTAURANT_ORDER_TRANSFERRED',
      entityType: 'restaurant_order',
      entityId: orderId,
      metadata: { fromTableId: sourceTable.id, toTableId: targetTableId },
    }, tx);
    return { order: orderView(updatedOrder, snapshot), tickets };
  });
  socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
    orderId,
    version: result.order.version,
    change: 'table-transfer',
  });
  for (const ticket of result.tickets) {
    socketService.emitToRestaurantStation(companyId, ticket.station, 'restaurant:ticket-updated', ticket);
  }
  return result.order;
}

async function mergeRestaurantOrders(companyIdValue, sourceOrderIdValue, body, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const sourceOrderId = normalizeId(sourceOrderIdValue, 'source order');
  const targetOrderId = normalizeId(body?.targetOrderId, 'target order');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  const sourceExpectedVersion = normalizeExpectedVersion(body?.expectedVersion);
  const targetExpectedVersion = normalizeExpectedVersion(body?.targetExpectedVersion);
  if (sourceOrderId === targetOrderId) {
    throw fail('RESTAURANT_ORDER_MERGE_INVALID', 'Choose a different open order to merge into.', 400);
  }
  if (actor.trainingMode) {
    throw fail('RESTAURANT_TRAINING_ORDER', 'Training orders cannot be merged between tables.', 409);
  }
  const result = await prisma.$transaction(async (tx) => {
    const sourceOrder = await findOrder(tx, companyId, sourceOrderId);
    const targetOrder = await findOrder(tx, companyId, targetOrderId);
    if ([sourceOrder, targetOrder].some((order) => (
      order.status !== OPEN_ORDER_STATUS || order.orderKind !== 'dining' || !order.tableId
    ))) {
      throw fail('RESTAURANT_ORDER_MERGE_INVALID', 'Only open, unbilled dining orders assigned to tables can be merged.', 409);
    }
    if (sourceOrder.version !== sourceExpectedVersion || targetOrder.version !== targetExpectedVersion) {
      throw fail('RESTAURANT_ORDER_VERSION_CONFLICT', 'An order changed during the merge. Refresh both tables and try again.', 409);
    }
    if (sourceOrder.registerId !== targetOrder.registerId || sourceOrder.registerId !== actor.registerId) {
      throw fail('RESTAURANT_ORDER_REGISTER_MISMATCH', 'Both orders must belong to this same register before they can be merged.', 403);
    }
    if (sourceOrder.tableId === targetOrder.tableId) {
      throw fail('RESTAURANT_ORDER_MERGE_INVALID', 'The selected orders are already on the same table.', 409);
    }
    await lockRestaurantRows(tx, companyId, [sourceOrderId, targetOrderId], [sourceOrder.tableId, targetOrder.tableId]);
    const [sourceTable, targetTable] = await Promise.all([
      tx.restaurantTable.findFirst({
        where: { id: sourceOrder.tableId, companyId },
        select: { id: true, name: true, state: true, capacity: true, mergedIntoTableId: true },
      }),
      tx.restaurantTable.findFirst({
        where: { id: targetOrder.tableId, companyId },
        select: { id: true, name: true, state: true, capacity: true, guestCount: true, mergedIntoTableId: true },
      }),
    ]);
    if (!sourceTable || !targetTable || sourceTable.state !== 'occupied' || targetTable.state !== 'occupied'
      || sourceTable.mergedIntoTableId || targetTable.mergedIntoTableId) {
      throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'Merge requires two active, occupied tables that are not already merged.', 409);
    }
    const sourceSnapshot = await findSnapshot(tx, companyId, sourceOrder);
    const targetSnapshot = await findSnapshot(tx, companyId, targetOrder);
    assertTrainingMode(actor, sourceSnapshot, sourceOrder);
    assertTrainingMode(actor, targetSnapshot, targetOrder);
    const targetGuestCount = Number(targetOrder.guestCount);
    const sourceGuestCount = Number(sourceOrder.guestCount);
    const totalGuestCount = targetGuestCount + sourceGuestCount;
    if (totalGuestCount > Number(targetTable.capacity) + Number(sourceTable.capacity)) {
      throw fail('RESTAURANT_ORDER_INVALID', 'The combined party exceeds the seating capacity of both tables.', 409);
    }
    await assertTablesHaveNoFutureReservations(tx, companyId, [sourceTable.id, targetTable.id]);
    const targetItemIds = new Set(targetSnapshot.items.map((item) => item.id));
    if (sourceSnapshot.items.some((item) => targetItemIds.has(item.id))) {
      throw fail('RESTAURANT_ORDER_MERGE_INVALID', 'These orders contain duplicate item identifiers and cannot be merged safely.', 409);
    }
    const roundOffset = targetSnapshot.rounds.reduce(
      (max, round) => Math.max(max, Number(round.roundNumber) || 0),
      0,
    );
    const mergedItems = sourceSnapshot.items.map((item) => ({
      ...item,
      ...(item.seatNumber ? { seatNumber: Number(item.seatNumber) + targetGuestCount } : {}),
      ...(item.roundNumber ? { roundNumber: Number(item.roundNumber) + roundOffset } : {}),
    }));
    const targetSnapshotNext = {
      ...targetSnapshot,
      items: [...targetSnapshot.items, ...mergedItems],
      heldCourseIds: [...new Set([
        ...(targetSnapshot.heldCourseIds || []),
        ...(sourceSnapshot.heldCourseIds || []),
      ])],
      rounds: [
        ...targetSnapshot.rounds,
        ...sourceSnapshot.rounds.map((round) => ({
          ...round,
          roundNumber: Number(round.roundNumber) + roundOffset,
        })),
      ],
    };
    const mergeSourceKey = crypto.createHash('sha256').update(`${key}:source`).digest('hex');
    const mergeTargetKey = crypto.createHash('sha256').update(`${key}:target`).digest('hex');
    const targetUpdated = await writeOrderVersion(
      tx,
      targetOrder,
      targetSnapshotNext,
      'ORDERS_MERGED',
      { sourceOrderId, sourceTableId: sourceTable.id },
      actor,
      mergeTargetKey,
      { guestCount: totalGuestCount },
    );
    await writeOrderVersion(
      tx,
      sourceOrder,
      sourceSnapshot,
      'ORDER_MERGED',
      { targetOrderId, targetTableId: targetTable.id },
      actor,
      mergeSourceKey,
      { status: 'merged', mergedIntoOrderId: targetOrderId, tableId: targetTable.id },
    );
    const sourceTableMerged = await tx.restaurantTable.updateMany({
      where: { id: sourceTable.id, companyId, state: 'occupied', mergedIntoTableId: null },
      data: { state: 'merged', mergedIntoTableId: targetTable.id, guestCount: 0, version: { increment: 1 }, lastChangedById: actor.userId },
    });
    const targetGuestCountUpdated = await tx.restaurantTable.updateMany({
      where: { id: targetTable.id, companyId, state: 'occupied', mergedIntoTableId: null },
      data: { guestCount: totalGuestCount, version: { increment: 1 }, lastChangedById: actor.userId },
    });
    if (sourceTableMerged.count !== 1 || targetGuestCountUpdated.count !== 1) {
      throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'A table changed during the merge. Refresh and try again.', 409);
    }
    await tx.restaurantStockCommitment.updateMany({
      where: { companyId, orderId: sourceOrderId },
      data: { orderId: targetOrderId },
    });
    const tickets = await updateActiveTicketLocation(tx, companyId, sourceOrderId, {
      targetOrderId,
      tableId: targetTable.id,
      tableName: targetTable.name,
      roundOffset,
      seatOffset: targetGuestCount,
    });
    await writePosAuditLog({
      companyId,
      registerId: actor.registerId,
      userId: actor.userId,
      event: 'RESTAURANT_ORDERS_MERGED',
      entityType: 'restaurant_order',
      entityId: targetOrderId,
      metadata: { sourceOrderId, sourceTableId: sourceTable.id, targetTableId: targetTable.id },
    }, tx);
    return { order: orderView(targetUpdated, targetSnapshotNext), tickets, sourceOrderId };
  });
  for (const orderId of [sourceOrderId, targetOrderId]) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId,
      change: 'table-merge',
    });
  }
  for (const ticket of result.tickets) {
    socketService.emitToRestaurantStation(companyId, ticket.station, 'restaurant:ticket-updated', ticket);
  }
  return result.order;
}

async function claimBill(companyIdValue, orderIdValue, actorValue, idempotencyKeyValue, options = {}) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  const result = await prisma.$transaction(async (tx) => {
    const order = await findOrder(tx, companyId, orderId);
    if (String(order.registerId) !== actor.registerId) {
      throw fail('RESTAURANT_ORDER_REGISTER_MISMATCH', 'Open this order on the register that created it.', 403);
    }
    const snapshot = await findSnapshot(tx, companyId, order);
    if (order.status === 'billed') return { order: orderView(order, snapshot), changed: false };
    if (order.status !== OPEN_ORDER_STATUS) {
      throw fail('RESTAURANT_ORDER_CLOSED', 'This order is no longer available for billing.', 409);
    }
    if (actor.trainingMode || snapshot.trainingMode) {
      throw fail('RESTAURANT_TRAINING_ORDER', 'Training orders cannot be billed as real sales.', 409);
    }
    if (snapshot.items.some((item) => item.status === 'unsent')) {
      throw fail('RESTAURANT_ORDER_UNSENT_ITEMS', 'Send or remove every unsent item before issuing the bill.', 409);
    }
    if (snapshot.items.some((item) => item.actionApproval?.status === 'pending')) {
      throw fail('RESTAURANT_ITEM_ACTION_APPROVAL_PENDING', 'Resolve every pending void or comp request before issuing the bill.', 409);
    }
    if (!snapshot.items.some((item) => item.status === 'sent')) {
      throw fail('RESTAURANT_ORDER_EMPTY', 'Add and send at least one item before issuing the bill.', 409);
    }
    if (options.splitBySeat === true) {
      const sentItems = snapshot.items.filter((item) => item.status === 'sent');
      const seats = new Set();
      if (Number(order.guestCount) > Number(options.maxSeatCount || 20)
        || sentItems.some((item) => {
          const seat = Number(item.seatNumber);
          if (!Number.isInteger(seat) || seat < 1 || seat > Number(order.guestCount)) return true;
          seats.add(seat);
          return false;
        })
        || seats.size < 2) {
        throw fail(
          'RESTAURANT_SEAT_ASSIGNMENT_REQUIRED',
          'Assign every sent item to at least two valid seats before splitting the bill by seat.',
          409,
        );
      }
    }
    if (snapshot.items.some((item) => item.status !== 'voided'
      && item.isCustom === true
      && (item.customPricingStatus !== 'approved' || !ID_PATTERN.test(String(item.productId || ''))))) {
      throw fail('RESTAURANT_CUSTOM_ITEM_REVIEW_REQUIRED', 'A manager must assign a catalog product, price, and tax category to every custom item before billing.', 409);
    }

    const billedOrder = await writeOrderVersion(
      tx,
      order,
      snapshot,
      'BILL_ISSUED',
      {},
      actor,
      key,
      { status: 'billed' },
    );
    if (order.tableId) {
      const table = await tx.restaurantTable.updateMany({
        where: { id: order.tableId, companyId, state: 'occupied' },
        data: { state: 'bill_printed', version: { increment: 1 } },
      });
      if (table.count !== 1) {
        throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'Refresh the floor before issuing this bill.', 409);
      }
    }
    return { order: orderView(billedOrder, snapshot), changed: true };
  });
  if (result.changed) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId,
      version: result.order.version,
      change: 'bill',
    });
  }
  return result.order;
}

async function markBillPaid(tx, companyIdValue, orderIdValue, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  const order = await findOrder(tx, companyId, orderId);
  const snapshot = await findSnapshot(tx, companyId, order);
  if (String(order.registerId) !== actor.registerId) {
    throw fail('RESTAURANT_ORDER_REGISTER_MISMATCH', 'Complete payment on the register that created this order.', 403);
  }
  if (order.status === 'paid') return orderView(order, snapshot);
  if (order.status !== 'billed') {
    throw fail('RESTAURANT_ORDER_BILL_REQUIRED', 'Issue a bill before completing payment.', 409);
  }

  await restaurantInventoryService.closeOrderCommitments(tx, {
    companyId,
    orderId,
    actorId: actor.userId,
  });
  const paidOrder = await writeOrderVersion(
    tx,
    order,
    snapshot,
    'BILL_PAID',
    {},
    actor,
    key,
    { status: 'paid' },
    'billed',
  );
  if (order.tableId) {
    const table = await tx.restaurantTable.updateMany({
      where: { id: order.tableId, companyId, state: { in: ['bill_printed', 'occupied'] } },
      data: { state: 'needs_cleaning', guestCount: 0, version: { increment: 1 } },
    });
    if (table.count !== 1) {
      throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'The paid sale completed, but its table could not be marked for cleaning. Refresh or ask a manager to review the floor.', 409);
    }
    await tx.restaurantTable.updateMany({
      where: { companyId, mergedIntoTableId: order.tableId, state: 'merged' },
      data: { state: 'needs_cleaning', version: { increment: 1 }, lastChangedById: actor.userId },
    });
  }
  return orderView(paidOrder, snapshot);
}

async function openOrder(companyIdValue, body, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const requestedOrderKind = String(source.orderKind || '');
  const orderKind = requestedOrderKind === 'counter' ? 'quick_sale' : requestedOrderKind;
  if (!['dining', 'bar_tab', 'quick_sale', 'takeaway', 'delivery'].includes(orderKind)) {
    throw fail('RESTAURANT_ORDER_INVALID', 'Choose table service, a bar tab, a counter, takeaway, or delivery order.');
  }
  const tableId = source.tableId ? normalizeId(source.tableId, 'table') : null;
  const reservationId = source.reservationId ? normalizeId(source.reservationId, 'reservation') : null;
  if (tableId && orderKind !== 'dining') {
    throw fail('RESTAURANT_ORDER_INVALID', 'Only a dining order can be assigned to a table.');
  }
  if (reservationId && (orderKind !== 'dining' || actor.trainingMode)) {
    throw fail('RESTAURANT_RESERVATION_INVALID', 'A reservation can only be seated as a live dining order.');
  }
  if (orderKind === 'dining' && !tableId) {
    throw fail('RESTAURANT_ORDER_INVALID', 'Choose a table for table service.');
  }
  if (reservationId && !tableId) {
    throw fail('RESTAURANT_ORDER_INVALID', 'Choose the reserved table.');
  }
  const tabName = orderKind === 'bar_tab'
    ? normalizeText(source.tabName, 'Tab name', 120, { required: true })
    : null;
  const customerName = !actor.trainingMode && ['takeaway', 'delivery'].includes(orderKind)
    ? normalizeText(source.customerName, 'Customer name', 120)
    : null;
  const customerPhone = !actor.trainingMode && ['takeaway', 'delivery'].includes(orderKind)
    ? normalizeText(source.customerPhone, 'Customer phone', 32, { required: orderKind === 'delivery' })
    : null;
  const deliveryAddress = !actor.trainingMode && orderKind === 'delivery'
    ? normalizeText(source.deliveryAddress, 'Delivery address', 500, { required: true })
    : null;
  const guestCount = Number(source.guestCount ?? 1);
  const offlineOrderId = source.offlineOrderId ? normalizeId(source.offlineOrderId, 'order') : null;
  if (!Number.isInteger(guestCount) || guestCount < 1 || guestCount > 100) {
    throw fail('RESTAURANT_ORDER_INVALID', 'Guest count must be a whole number from 1 to 100.');
  }
  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    if (tableId) {
      let reservation = null;
      if (!actor.trainingMode) {
        const locked = await tx.$queryRawUnsafe(
          'SELECT "id" FROM "restaurant_tables" WHERE "id" = $1 AND "company_id" = $2 FOR UPDATE',
          tableId,
          companyId,
        );
        if (!locked.length) {
          throw fail('RESTAURANT_TABLE_NOT_FOUND', 'This table is not available in this company.', 404);
        }
        reservation = reservationId
          ? await tx.restaurantReservation.findFirst({
            where: { id: reservationId, companyId, tableId, status: 'reserved', startsAt: { lte: now }, endsAt: { gt: now } },
          })
          : null;
        if (reservationId && !reservation) {
          throw fail('RESTAURANT_RESERVATION_INVALID', 'This reservation is not available to seat yet.', 409);
        }
        if (!reservationId) {
          const upcomingReservation = await tx.restaurantReservation.findFirst({
            where: { companyId, tableId, status: 'reserved', endsAt: { gt: now } },
            select: { id: true },
          });
          if (upcomingReservation) {
            throw fail('RESTAURANT_TABLE_RESERVED', 'This table is reserved. Seat the reservation or choose another table.', 409);
          }
        }
      }
      const active = await tx.restaurantOrder.findFirst({
        where: { companyId, tableId, status: { in: ACTIVE_ORDER_STATUSES } },
      });
      if (active) {
        const snapshot = await findSnapshot(tx, companyId, active);
        if (active.status === OPEN_ORDER_STATUS && snapshot.items.length === 0 && snapshot.rounds.length === 0) {
          if (reservationId) {
            const table = await tx.restaurantTable.updateMany({
              where: { id: tableId, companyId, state: { in: ['free', 'occupied'] } },
              data: { state: 'occupied', guestCount, version: { increment: 1 } },
            });
            if (table.count !== 1) {
              throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'Refresh the floor before seating this reservation.', 409);
            }
            const seatedOrder = await writeOrderVersion(
              tx,
              active,
              snapshot,
              'RESERVATION_SEATED',
              { reservationId },
              actor,
              key,
              { guestCount },
              OPEN_ORDER_STATUS,
            );
            const seated = await tx.restaurantReservation.updateMany({
              where: { id: reservationId, companyId, tableId, status: 'reserved', endsAt: { gt: now } },
              data: { status: 'seated', seatedOrderId: active.id, updatedAt: now },
            });
            if (seated.count !== 1) {
              throw fail('RESTAURANT_RESERVATION_CONFLICT', 'This reservation changed before it could be seated. Refresh and try again.', 409);
            }
            await writePosAuditLog({
              companyId,
              registerId: actor.registerId,
              userId: actor.userId,
              event: 'RESTAURANT_RESERVATION_SEATED',
              entityType: 'restaurant_reservation',
              entityId: reservationId,
              metadata: { tableId, orderId: active.id },
            }, tx);
            return orderView(seatedOrder, snapshot);
          }
          if (!actor.trainingMode) {
            const table = await tx.restaurantTable.findFirst({
              where: { id: tableId, companyId },
              select: { id: true, state: true },
            });
            if (!table) throw fail('RESTAURANT_TABLE_NOT_FOUND', 'This order table is no longer available.', 404);
            if (table.state === 'occupied') {
              const released = await tx.restaurantTable.updateMany({
                where: { id: tableId, companyId, state: 'occupied' },
                data: { state: 'free', guestCount: 0, version: { increment: 1 } },
              });
              if (released.count !== 1) {
                throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'Refresh the floor before reopening this table.', 409);
              }
            } else if (table.state !== 'free') {
              throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'This table is not available for an empty order. Refresh the floor.', 409);
            }
          }
          return orderView(active, snapshot);
        }
        throw fail('RESTAURANT_TABLE_IN_USE', 'This table already has an open order. Open that order instead.', 409);
      }
      const table = await tx.restaurantTable.findFirst({
        where: { id: tableId, companyId },
        select: { id: true, state: true, capacity: true, mergedIntoTableId: true },
      });
      if (!table) throw fail('RESTAURANT_TABLE_NOT_FOUND', 'This table is not available in this company.', 404);
      if (table.mergedIntoTableId) throw fail('RESTAURANT_TABLE_IN_USE', 'This table is no longer active. Refresh the floor and choose another table.', 409);
      if (table.state !== 'free') throw fail('RESTAURANT_TABLE_IN_USE', 'This table is not free. Refresh the floor and try again.', 409);
      if (guestCount > table.capacity) throw fail('RESTAURANT_ORDER_INVALID', 'Guest count cannot exceed the table capacity.');
      if (!actor.trainingMode) {
        const claimed = await tx.restaurantTable.updateMany({
          where: { id: tableId, companyId, state: 'free' },
          data: { state: 'occupied', guestCount, version: { increment: 1 } },
        });
        if (claimed.count !== 1) throw fail('RESTAURANT_TABLE_IN_USE', 'Another staff member opened this table. Refresh the floor.', 409);
      }
    }

    const storedTableId = actor.trainingMode ? null : tableId;
    const order = await tx.restaurantOrder.create({
      data: {
        id: offlineOrderId || generateObjectId(),
        companyId,
        registerId: actor.registerId,
        tableId: storedTableId,
        status: OPEN_ORDER_STATUS,
        version: 1,
        guestCount,
        openedById: actor.userId,
        waiterId: actor.userId,
        openedAt: now,
        updatedAt: now,
        orderKind,
        tabName,
        customerName: customerName || null,
        customerPhone: customerPhone || null,
        deliveryAddress: deliveryAddress || null,
      },
    });
    if (reservationId) {
      const seated = await tx.restaurantReservation.updateMany({
        where: { id: reservationId, companyId, tableId, status: 'reserved', endsAt: { gt: now } },
        data: { status: 'seated', seatedOrderId: order.id, updatedAt: now },
      });
      if (seated.count !== 1) {
        throw fail('RESTAURANT_RESERVATION_CONFLICT', 'This reservation changed before it could be seated. Refresh and try again.', 409);
      }
      await writePosAuditLog({
        companyId,
        registerId: actor.registerId,
        userId: actor.userId,
        event: 'RESTAURANT_RESERVATION_SEATED',
        entityType: 'restaurant_reservation',
        entityId: reservationId,
        metadata: { tableId, orderId: order.id },
      }, tx);
    }
    const snapshot = {
      ...emptySnapshot(actor.trainingMode),
      ...(actor.trainingMode && tableId ? { trainingTableId: tableId } : {}),
    };
    await tx.restaurantOrderEvent.create({
      data: {
        id: generateObjectId(),
        companyId,
        orderId: order.id,
        version: 1,
        idempotencyKey: key,
        eventType: 'ORDER_OPENED',
        payloadJson: { snapshot, tableId, orderKind, reservationId, customerName, customerPhone, deliveryAddress },
        actorId: actor.userId,
        createdAt: now,
      },
    });
    await writePosAuditLog({
      companyId,
      registerId: actor.registerId,
      userId: actor.userId,
      event: 'RESTAURANT_ORDER_OPENED',
      entityType: 'restaurant_order',
      entityId: order.id,
      metadata: { orderId: order.id, orderKind },
    }, tx);
    return orderView(order, snapshot);
  });
  if (!result.trainingMode) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId: result.id,
      version: result.version,
      change: 'opened',
    });
  }
  return result;
}

async function buildLines(tx, companyId, inputItems, { guestCount, orderKind } = {}) {
  if (!Array.isArray(inputItems) || inputItems.length > 100) {
    throw fail('RESTAURANT_ORDER_INVALID', 'An order can contain up to 100 unsent lines.');
  }
  if (!inputItems.length) return [];

  const prepared = inputItems.map((item) => {
    const source = item && typeof item === 'object' && !Array.isArray(item) ? item : {};
    if (source.type === 'custom') {
      const station = String(source.station || '').trim().toLowerCase();
      if (!STATIONS.has(station)) {
        throw fail('RESTAURANT_ORDER_INVALID', 'Choose Kitchen, Bar, or Grill for a custom item.');
      }
      return {
        isCustom: true,
        name: normalizeText(source.name, 'Custom item description', 120, { required: true }),
        station,
        quantity: normalizeQuantity(source.quantity),
        note: normalizeText(source.note, 'Item note', 240),
        courseId: source.courseId ? normalizeId(source.courseId, 'course') : null,
        seatNumber: source.seatNumber == null || source.seatNumber === '' ? null : Number(source.seatNumber),
      };
    }
    return {
      productId: normalizeId(source.productId, 'menu item'),
      quantity: normalizeQuantity(source.quantity),
      variantId: source.variantId ? normalizeId(source.variantId, 'size variant') : null,
      note: normalizeText(source.note, 'Item note', 240),
      courseId: source.courseId ? normalizeId(source.courseId, 'course') : null,
      seatNumber: source.seatNumber == null || source.seatNumber === '' ? null : Number(source.seatNumber),
      modifierOptionIds: Array.isArray(source.modifierOptionIds)
        ? [...new Set(source.modifierOptionIds.map((id) => normalizeId(id, 'modifier choice')))]
        : [],
      comboSelections: Array.isArray(source.comboSelections)
        ? source.comboSelections.map((selection) => ({
          optionId: normalizeId(selection?.optionId, 'combo choice'),
          variantId: selection?.variantId ? normalizeId(selection.variantId, 'component size variant') : null,
        }))
        : [],
    };
  });
  const menuLines = prepared.filter((item) => !item.isCustom);
  const productIds = [...new Set(menuLines.map((item) => item.productId))];
  const [menuItems, products] = await Promise.all([
    tx.restaurantMenuItem.findMany({
      where: { companyId, productId: { in: productIds }, isAvailable: true },
    }),
    tx.product.findMany({
      where: { companyId, id: { in: productIds }, isActive: true, isArchived: false },
      select: { id: true, name: true, sku: true, categoryId: true, sellingPrice: true, taxCode: true, taxRate: true },
    }),
  ]);
  const menuByProductId = new Map(menuItems.map((item) => [item.productId, item]));
  const productById = new Map(products.map((product) => [product.id, product]));
  if (productIds.some((id) => !menuByProductId.has(id) || !productById.has(id))) {
    throw fail('RESTAURANT_MENU_ITEM_UNAVAILABLE', 'A selected item is no longer available. Refresh the menu.', 409);
  }

  const menuItemIds = [...new Set(menuItems.map((item) => item.id))];
  const menuCategoryIds = [...new Set(menuItems.map((item) => item.restaurantMenuCategoryId))];
  const taxRateIds = [...new Set(menuItems.map((item) => item.restaurantTaxRateId).filter(Boolean))];
  const [menuCategories, assignments, taxClasses] = await Promise.all([
    tx.restaurantMenuCategory.findMany({
      where: { companyId, id: { in: menuCategoryIds }, isEnabled: true },
      select: { id: true, name: true },
    }),
    tx.restaurantMenuItemModifierGroup.findMany({
      where: { companyId, menuItemId: { in: menuItemIds } },
    }),
    taxRateIds.length
      ? tx.taxRate.findMany({
        where: {
          companyId,
          id: { in: taxRateIds },
          isActive: true,
          effectiveFrom: { lte: new Date() },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date() } }],
        },
        select: { id: true, code: true, ratePct: true },
      })
      : [],
  ]);
  const taxClassesById = new Map(taxClasses.map((taxClass) => [taxClass.id, taxClass]));
  const ebmEnabled = taxRateIds.length
    ? await moduleEntitlementService.hasModule(companyId, 'fiscal.ebm')
    : false;
  const enabledMenuCategoryIds = new Set(menuCategories.map((category) => category.id));
  const menuCategoryById = new Map(menuCategories.map((category) => [category.id, category]));
  if (menuItems.some((item) => !enabledMenuCategoryIds.has(item.restaurantMenuCategoryId))) {
    throw fail('RESTAURANT_MENU_ITEM_UNAVAILABLE', 'A selected menu section is disabled. Refresh the menu.', 409);
  }
  const groupIds = [...new Set(assignments.map((assignment) => assignment.modifierGroupId))];
  const [groups, options] = groupIds.length
    ? await Promise.all([
      tx.restaurantModifierGroup.findMany({
        where: { companyId, id: { in: groupIds }, isActive: true },
      }),
      tx.restaurantModifierOption.findMany({
        where: { companyId, groupId: { in: groupIds }, isAvailable: true },
      }),
    ])
    : [[], []];
  const modifierStockEffects = options.length
    ? await tx.restaurantModifierStockEffect.findMany({
      where: { companyId, modifierOptionId: { in: options.map((option) => option.id) } },
      orderBy: [{ modifierOptionId: 'asc' }, { productId: 'asc' }, { effectType: 'asc' }],
    })
    : [];
  const stockEffectsByOptionId = new Map();
  for (const effect of modifierStockEffects) {
    const current = stockEffectsByOptionId.get(effect.modifierOptionId) || [];
    current.push({
      productId: effect.productId,
      effectType: effect.effectType,
      quantity: String(effect.quantity),
      unitCode: effect.unitCode,
    });
    stockEffectsByOptionId.set(effect.modifierOptionId, current);
  }
  const groupById = new Map(groups.map((group) => [group.id, group]));
  const optionById = new Map(options.map((option) => [option.id, option]));
  const assignmentsByMenuItem = new Map();
  for (const assignment of assignments) {
    if (!groupById.has(assignment.modifierGroupId)) continue;
    const current = assignmentsByMenuItem.get(assignment.menuItemId) || [];
    current.push(assignment.modifierGroupId);
    assignmentsByMenuItem.set(assignment.menuItemId, current);
  }

  const [promotions, company, activeCourses, comboGroups, parentVariants] = await Promise.all([
    menuItemIds.length
      ? tx.restaurantHappyHourPromotion.findMany({
        where: { companyId, menuItemId: { in: menuItemIds }, isEnabled: true },
      })
      : [],
    tx.company.findUnique({ where: { id: companyId }, select: { timezone: true } }),
    tx.restaurantCourse.findMany({
      where: { companyId, isActive: true },
      orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
    }),
    menuItemIds.length
      ? tx.restaurantMenuComboGroup.findMany({
        where: { companyId, menuItemId: { in: menuItemIds } },
        orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
      })
      : [],
    menuItemIds.length
      ? tx.restaurantMenuVariant.findMany({
        where: { companyId, menuItemId: { in: menuItemIds } },
        orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
      })
      : [],
  ]);
  const comboGroupIds = comboGroups.map((group) => group.id);
  const comboOptions = comboGroupIds.length
    ? await tx.restaurantMenuComboOption.findMany({
      where: { companyId, groupId: { in: comboGroupIds } },
      orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    })
    : [];
  const componentMenuItemIds = [...new Set(comboOptions.map((option) => option.componentMenuItemId))];
  const componentMenuItems = componentMenuItemIds.length
    ? await tx.restaurantMenuItem.findMany({
        where: { companyId, id: { in: componentMenuItemIds }, isAvailable: true },
      })
    : [];
  const componentProductIds = [...new Set(componentMenuItems.map((item) => item.productId))];
  const componentProducts = componentProductIds.length
    ? await tx.product.findMany({
        where: { companyId, id: { in: componentProductIds }, isActive: true, isArchived: false },
        select: { id: true, name: true, sku: true, sellingPrice: true, taxCode: true, taxRate: true },
      })
    : [];
  const componentById = new Map(componentMenuItems.map((item) => [item.id, item]));
  const componentProductById = new Map(componentProducts.map((product) => [product.id, product]));
  const activeComponentIds = componentMenuItems.map((item) => item.id);
  const allMenuItemIds = [...new Set([...menuItemIds, ...activeComponentIds])];
  const componentCategoryIds = [...new Set(componentMenuItems.map((item) => item.restaurantMenuCategoryId))];
  const enabledComponentCategories = componentCategoryIds.length
    ? await tx.restaurantMenuCategory.findMany({
      where: { companyId, id: { in: componentCategoryIds }, isEnabled: true },
      select: { id: true },
    })
    : [];
  const enabledComponentCategoryIds = new Set(enabledComponentCategories.map((category) => category.id));
  if (componentMenuItems.some((item) => !enabledComponentCategoryIds.has(item.restaurantMenuCategoryId))) {
    throw fail('RESTAURANT_MENU_ITEM_UNAVAILABLE', 'A selected combo component belongs to a disabled menu section.', 409);
  }
  const componentVariants = activeComponentIds.length
    ? await tx.restaurantMenuVariant.findMany({
      where: { companyId, menuItemId: { in: activeComponentIds } },
      orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
    })
    : [];
  const allVariants = [...new Map([...parentVariants, ...componentVariants]
    .map((variant) => [variant.id, variant])).values()];
  const allVariantIds = [...new Set(allVariants.map((variant) => variant.id))];
  const [allRecipes, variantRecipeRows] = await Promise.all([
    allMenuItemIds.length
      ? tx.restaurantRecipeIngredient.findMany({
        where: { companyId, menuItemId: { in: allMenuItemIds } },
      })
      : [],
    allVariantIds.length
      ? tx.restaurantMenuVariantRecipeIngredient.findMany({
        where: { companyId, variantId: { in: allVariantIds } },
      })
      : [],
  ]);
  const recipeProductIds = [...new Set([
    ...allRecipes.map((ingredient) => ingredient.productId),
    ...variantRecipeRows.map((ingredient) => ingredient.productId),
  ])];
  const recipeProducts = recipeProductIds.length
    ? await tx.product.findMany({
      where: { companyId, id: { in: recipeProductIds }, isActive: true, isArchived: false },
      select: { id: true, name: true, unit: true, customFields: true },
    })
    : [];
  const recipeProductById = new Map(recipeProducts.map((product) => [product.id, product]));
  const recipeDto = (ingredient) => {
    const product = recipeProductById.get(ingredient.productId);
    const unit = ingredient.unitCode === 'base'
      ? product?.unit || ingredient.unitCode
      : product?.customFields?.purchaseUnits?.find((entry) => entry.code === ingredient.unitCode)?.label
        || ingredient.unitCode;
    return {
      productId: ingredient.productId,
      productName: product?.name || 'Stock item',
      quantity: decimalText(ingredient.quantity),
      unitCode: ingredient.unitCode,
      unit,
    };
  };
  const recipesByMenuItemId = new Map();
  for (const ingredient of allRecipes) {
    const current = recipesByMenuItemId.get(ingredient.menuItemId) || [];
    current.push(recipeDto(ingredient));
    recipesByMenuItemId.set(ingredient.menuItemId, current);
  }
  const recipesByVariantId = new Map();
  for (const ingredient of variantRecipeRows) {
    const current = recipesByVariantId.get(ingredient.variantId) || [];
    current.push(recipeDto(ingredient));
    recipesByVariantId.set(ingredient.variantId, current);
  }
  const variantsByMenuItemId = new Map();
  const variantById = new Map();
  for (const variant of allVariants) {
    variantById.set(variant.id, variant);
    const current = variantsByMenuItemId.get(variant.menuItemId) || [];
    current.push(variant);
    variantsByMenuItemId.set(variant.menuItemId, current);
  }
  const comboGroupsByMenuItemId = new Map();
  const comboGroupById = new Map();
  for (const group of comboGroups) {
    comboGroupById.set(group.id, group);
    const current = comboGroupsByMenuItemId.get(group.menuItemId) || [];
    current.push(group);
    comboGroupsByMenuItemId.set(group.menuItemId, current);
  }
  const comboOptionsById = new Map(comboOptions.map((option) => [option.id, option]));
  const comboOptionsByGroupId = new Map();
  for (const option of comboOptions) {
    const current = comboOptionsByGroupId.get(option.groupId) || [];
    current.push(option);
    comboOptionsByGroupId.set(option.groupId, current);
  }
  const courseById = new Map(activeCourses.map((course) => [course.id, course]));
  const resolveCourseAndSeat = (input) => {
    const course = input.courseId
      ? courseById.get(input.courseId)
      : (orderKind === 'dining' ? activeCourses[0] : null);
    if (input.courseId && !course) {
      throw fail('RESTAURANT_COURSE_UNAVAILABLE', 'Choose an active course and refresh the order.', 409);
    }
    let seatNumber = input.seatNumber;
    if (orderKind === 'dining') {
      seatNumber = seatNumber == null ? 1 : seatNumber;
      if (!Number.isInteger(seatNumber) || seatNumber < 1 || seatNumber > Number(guestCount || 1)) {
        throw fail('RESTAURANT_SEAT_INVALID', 'Choose a seat between 1 and the guest count for this table.', 400);
      }
    } else {
      seatNumber = null;
    }
    return {
      courseId: course?.id || null,
      courseName: course?.name || null,
      seatNumber,
    };
  };
  const promotionsByMenuItem = new Map();
  for (const promotion of promotions) {
    const current = promotionsByMenuItem.get(promotion.menuItemId) || [];
    current.push(promotion);
    promotionsByMenuItem.set(promotion.menuItemId, current);
  }

  return prepared.map((input) => {
    if (input.isCustom) {
      const seating = resolveCourseAndSeat(input);
      return {
        id: generateObjectId(),
        isCustom: true,
        customPricingStatus: 'pending',
        productId: null,
        name: input.name,
        sku: '',
        quantity: input.quantity,
        unitPrice: null,
        taxCode: null,
        taxRate: null,
        serviceChargeExempt: false,
        stockMode: 'none',
        barStockProductId: null,
        station: input.station,
        ...seating,
        modifiers: [],
        modifierStockEffects: [],
        note: input.note,
        status: 'unsent',
        roundNumber: null,
      };
    }
    const menuItem = menuByProductId.get(input.productId);
    const product = productById.get(input.productId);
    const itemVariants = (variantsByMenuItemId.get(menuItem.id) || []).filter((variant) => variant.isAvailable);
    const variant = input.variantId ? variantById.get(input.variantId) : null;
    if ((itemVariants.length && !variant) || (input.variantId
      && (!variant || variant.menuItemId !== menuItem.id || !variant.isAvailable))) {
      throw fail('RESTAURANT_VARIANT_INVALID', 'Choose an available size variant for this menu item.', 409);
    }
    const comboGroupsForItem = comboGroupsByMenuItemId.get(menuItem.id) || [];
    const selectedComboOptions = input.comboSelections.map((selection) => ({
      selection,
      option: comboOptionsById.get(selection.optionId),
    }));
    if (!comboGroupsForItem.length && selectedComboOptions.length) {
      throw fail('RESTAURANT_COMBO_INVALID', 'This menu item does not have configured combo components.');
    }
    if (selectedComboOptions.some(({ selection, option }) => (
      !option
      || !comboGroupById.has(option.groupId)
      || !comboGroupsForItem.some((group) => group.id === option.groupId)
      || selectedComboOptions.filter((entry) => entry.selection.optionId === selection.optionId).length > 1
    ))) {
      throw fail('RESTAURANT_COMBO_INVALID', 'A selected combo choice is no longer available.');
    }
    for (const group of comboGroupsForItem) {
      const count = selectedComboOptions.filter(({ option }) => option?.groupId === group.id).length;
      if (count < group.minSelections || count > group.maxSelections) {
        throw fail('RESTAURANT_COMBO_REQUIRED', `Choose between ${group.minSelections} and ${group.maxSelections} component(s) for ${group.name}.`);
      }
    }
    const assignedGroups = new Set(assignmentsByMenuItem.get(menuItem.id) || []);
    const selected = input.modifierOptionIds.map((id) => optionById.get(id));
    if (selected.some((option) => !option || !assignedGroups.has(option.groupId))) {
      throw fail('RESTAURANT_MODIFIER_INVALID', 'A selected modifier is not available for this item.');
    }
    for (const groupId of assignedGroups) {
      const group = groupById.get(groupId);
      const count = selected.filter((option) => option.groupId === groupId).length;
      if (count < group.minSelections || count > group.maxSelections) {
        throw fail('RESTAURANT_MODIFIER_REQUIRED', `Choose ${group.minSelections === group.maxSelections ? group.minSelections : `between ${group.minSelections} and ${group.maxSelections}`} option(s) for ${group.name}.`);
      }
    }
    const modifiers = selected.map((option) => ({
      id: option.id,
      groupId: option.groupId,
      groupName: groupById.get(option.groupId).name,
      name: option.name,
      priceAdjustment: decimalText(option.priceAdjustment),
    }));
    const selectedStockEffects = selected.flatMap((option) => stockEffectsByOptionId.get(option.id) || []);
    const comboComponents = selectedComboOptions.map(({ selection, option }) => {
      const component = componentById.get(option.componentMenuItemId);
      const componentProduct = componentProductById.get(component?.productId);
      if (!component || !componentProduct) {
        throw fail('RESTAURANT_MENU_ITEM_UNAVAILABLE', 'A selected combo component is no longer available.', 409);
      }
      const variantsForComponent = (variantsByMenuItemId.get(component.id) || [])
        .filter((componentVariant) => componentVariant.isAvailable);
      const componentVariant = selection.variantId ? variantById.get(selection.variantId) : null;
      if ((variantsForComponent.length && !componentVariant) || (selection.variantId
        && (!componentVariant || componentVariant.menuItemId !== component.id || !componentVariant.isAvailable))) {
        throw fail('RESTAURANT_VARIANT_INVALID', `Choose a size for ${component.menuName || componentProduct.name}.`, 409);
      }
      return {
        optionId: option.id,
        groupId: option.groupId,
        menuItemId: component.id,
        productId: component.productId,
        name: `${component.menuName || componentProduct.name}${componentVariant ? ` (${componentVariant.name})` : ''}`,
        quantity: decimalText(option.quantity),
        variantId: componentVariant?.id || null,
        variantName: componentVariant?.name || null,
        station: STATIONS.has(component.station) ? component.station : 'none',
        prepTimeMinutes: component.prepTimeMinutes == null ? null : Number(component.prepTimeMinutes),
        classification: component.classification || null,
        stockMode: componentVariant && (recipesByVariantId.get(componentVariant.id) || []).length
          ? 'recipe'
          : (component.stockMode || 'none'),
        recipeIngredients: componentVariant
          ? (recipesByVariantId.get(componentVariant.id) || [])
          : (recipesByMenuItemId.get(component.id) || []),
        barStockProductId: componentVariant ? null : (component.barStockProductId || null),
        barPurchaseUnitCode: componentVariant ? null : (component.barPurchaseUnitCode || null),
        barServingVolume: componentVariant ? null : (component.barServingVolume == null ? null : decimalText(component.barServingVolume)),
        barServingUnit: componentVariant ? null : (component.barServingUnit || null),
      };
    });
    const seating = resolveCourseAndSeat(input);
    const now = new Date();
    const pricedMenuItem = variant ? { ...menuItem, restaurantPrice: variant.price } : menuItem;
    const pricing = resolveRestaurantMenuPrice({
      menuItem: pricedMenuItem,
      product,
      promotions: promotionsByMenuItem.get(menuItem.id) || [],
      now,
      timeZone: company?.timezone || 'Africa/Kigali',
    });
    const tax = resolveRestaurantMenuTax({
      menuItem,
      product,
      taxClass: taxClassesById.get(menuItem.restaurantTaxRateId),
      ebmEnabled,
    });
    return {
      id: generateObjectId(),
      productId: product.id,
      name: `${menuItem.menuName || product.name}${variant ? ` (${variant.name})` : ''}`,
      sku: product.sku,
      quantity: input.quantity,
      variantId: variant?.id || null,
      variantName: variant?.name || null,
      comboComponents,
      ...seating,
      unitPrice: decimalText(pricing.unitPrice),
      promotionSnapshot: pricing.promotionSnapshot,
      priceSource: pricing.priceSource,
      taxCode: tax.taxCode,
      taxRate: tax.taxRate == null ? null : decimalText(tax.taxRate),
      taxRateId: tax.taxRateId,
      taxSource: tax.taxSource,
      taxOverrideStatus: tax.taxOverrideStatus,
      classification: menuItem.classification || null,
      menuCategoryId: menuItem.restaurantMenuCategoryId,
      menuCategoryName: menuCategoryById.get(menuItem.restaurantMenuCategoryId)?.name || 'Uncategorized',
      serviceChargeExempt: menuItem.serviceChargeExempt === true,
      stockMode: comboGroupsForItem.length
        ? 'none'
        : (variant && (recipesByVariantId.get(variant.id) || []).length ? 'recipe' : (menuItem.stockMode || 'none')),
      recipeIngredients: variant ? (recipesByVariantId.get(variant.id) || []) : undefined,
      barStockProductId: comboGroupsForItem.length || variant ? null : (menuItem.barStockProductId || null),
      station: STATIONS.has(menuItem.station) ? menuItem.station : 'none',
      prepTimeMinutes: menuItem.prepTimeMinutes == null ? null : Number(menuItem.prepTimeMinutes),
      modifiers,
      modifierStockEffects: selectedStockEffects,
      note: input.note,
      status: 'unsent',
      roundNumber: null,
    };
  });
}

async function updateUnsentItems(companyIdValue, orderIdValue, body, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  const expectedVersion = normalizeExpectedVersion(body?.expectedVersion);
  const updated = await prisma.$transaction(async (tx) => {
    const order = await findOrder(tx, companyId, orderId);
    if (order.status !== OPEN_ORDER_STATUS) throw fail('RESTAURANT_ORDER_CLOSED', 'This order is no longer open.', 409);
    if (order.version !== expectedVersion) throw fail('RESTAURANT_ORDER_VERSION_CONFLICT', 'Another staff member changed this order. Refresh and try again.', 409);
    const snapshot = await findSnapshot(tx, companyId, order);
    assertTrainingMode(actor, snapshot, order);
    const newLines = await buildLines(tx, companyId, body?.items, {
      guestCount: order.guestCount,
      orderKind: order.orderKind,
    });
    const sentLines = snapshot.items.filter((item) => item.status !== 'unsent');
    const nextSnapshot = {
      ...snapshot,
      items: [...sentLines, ...newLines],
    };
    if (order.tableId && !actor.trainingMode) {
      const table = await tx.restaurantTable.findFirst({
        where: { id: order.tableId, companyId },
        select: { id: true, state: true },
      });
      if (!table) throw fail('RESTAURANT_TABLE_NOT_FOUND', 'This order table is no longer available.', 404);
      if (nextSnapshot.items.length === 0) {
        if (table.state === 'occupied') {
          const released = await tx.restaurantTable.updateMany({
            where: { id: order.tableId, companyId, state: 'occupied' },
            data: { state: 'free', guestCount: 0, version: { increment: 1 } },
          });
          if (released.count !== 1) {
            throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'Refresh the floor before removing the last item.', 409);
          }
        }
      } else if (table.state === 'free') {
        const claimed = await tx.restaurantTable.updateMany({
          where: { id: order.tableId, companyId, state: 'free' },
          data: { state: 'occupied', guestCount: order.guestCount, version: { increment: 1 } },
        });
        if (claimed.count !== 1) {
          throw fail('RESTAURANT_TABLE_IN_USE', 'Another staff member opened this table. Refresh the floor.', 409);
        }
      } else if (table.state !== 'occupied') {
        throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'This table is not available for an open order. Refresh the floor.', 409);
      }
    }
    const savedOrder = await writeOrderVersion(tx, order, nextSnapshot, 'ITEMS_UPDATED', {}, actor, key);
    return orderView(savedOrder, nextSnapshot);
  });
  if (!updated.trainingMode) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId,
      version: updated.version,
      change: 'items',
    });
  }
  return updated;
}

async function addUnsentItems(companyIdValue, orderIdValue, body, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  const added = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRawUnsafe(
      'SELECT "id" FROM "restaurant_orders" WHERE "id" = $1 AND "company_id" = $2 FOR UPDATE',
      orderId,
      companyId,
    );
    if (!locked.length) throw fail('RESTAURANT_ORDER_NOT_FOUND', 'This order is not available in this company.', 404);
    const order = await findOrder(tx, companyId, orderId);
    if (order.status !== OPEN_ORDER_STATUS) throw fail('RESTAURANT_ORDER_CLOSED', 'This order is no longer open.', 409);
    const snapshot = await findSnapshot(tx, companyId, order);
    assertTrainingMode(actor, snapshot, order);
    const additions = await buildLines(tx, companyId, body?.items, {
      guestCount: order.guestCount,
      orderKind: order.orderKind,
    });
    if (!additions.length) throw fail('RESTAURANT_ORDER_INVALID', 'Add at least one item to the order.');
    const nextSnapshot = {
      ...snapshot,
      items: [...snapshot.items, ...additions],
    };
    if (order.tableId && !actor.trainingMode) {
      const table = await tx.restaurantTable.findFirst({
        where: { id: order.tableId, companyId },
        select: { state: true },
      });
      if (!table || table.state !== 'occupied') {
        throw fail('RESTAURANT_TABLE_STATE_CONFLICT', 'The order table is no longer available. Refresh before adding items.', 409);
      }
    }
    const savedOrder = await writeOrderVersion(tx, order, nextSnapshot, 'ITEMS_ADDED', {
      itemIds: additions.map((item) => item.id),
    }, actor, key);
    return orderView(savedOrder, nextSnapshot);
  });
  if (!added.trainingMode) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId,
      version: added.version,
      change: 'items',
    });
  }
  return added;
}

async function searchCustomItemProducts(companyIdValue, queryValue, actorValue) {
  const companyId = requireCompany(companyIdValue);
  const actor = requireActor(actorValue);
  requireCustomItemManager(actor);
  const query = normalizeText(queryValue, 'Search', 80).trim();
  if (query.length < 2) return [];
  const products = await prisma.product.findMany({
    where: {
      companyId,
      isActive: true,
      isArchived: false,
      OR: [
        { name: { contains: query, mode: 'insensitive' } },
        { sku: { contains: query, mode: 'insensitive' } },
      ],
    },
    select: { id: true, name: true, sku: true, sellingPrice: true, taxCode: true, taxRate: true },
    orderBy: { name: 'asc' },
    take: 20,
  });
  return products.map((product) => ({
    id: product.id,
    name: product.name,
    sku: product.sku,
    sellingPrice: decimalText(product.sellingPrice),
    taxCode: String(product.taxCode || 'A'),
    taxRate: decimalText(product.taxRate),
  }));
}

async function approveCustomItemPricing(companyIdValue, orderIdValue, itemIdValue, body, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const itemId = normalizeId(itemIdValue, 'order item');
  const actor = requireActor(actorValue);
  requireCustomItemManager(actor);
  const key = eventKey(idempotencyKeyValue);
  const expectedVersion = normalizeExpectedVersion(body?.expectedVersion);
  const productId = normalizeId(body?.productId, 'catalog product');
  const unitPrice = normalizeCustomItemPrice(body?.unitPrice);
  const updated = await prisma.$transaction(async (tx) => {
    const order = await findOrder(tx, companyId, orderId);
    if (order.status !== OPEN_ORDER_STATUS) {
      throw fail('RESTAURANT_ORDER_CLOSED', 'This order is no longer open for custom-item review.', 409);
    }
    if (order.version !== expectedVersion) {
      throw fail('RESTAURANT_ORDER_VERSION_CONFLICT', 'Another staff member changed this order. Refresh and try again.', 409);
    }
    const snapshot = await findSnapshot(tx, companyId, order);
    assertTrainingMode(actor, snapshot, order);
    const item = snapshot.items.find((candidate) => candidate.id === itemId);
    if (!item || item.isCustom !== true || item.status !== 'sent') {
      throw fail('RESTAURANT_CUSTOM_ITEM_NOT_REVIEWABLE', 'Only a sent custom item can be reviewed.', 409);
    }
    const product = await tx.product.findFirst({
      where: { id: productId, companyId, isActive: true, isArchived: false },
      select: { id: true, name: true, sku: true, taxCode: true, taxRate: true },
    });
    if (!product) {
      throw fail('RESTAURANT_CUSTOM_ITEM_PRODUCT_UNAVAILABLE', 'Choose an active catalog product for this custom item.', 409);
    }
    const now = new Date();
    const pricedItem = {
      ...item,
      productId: product.id,
      sku: product.sku,
      unitPrice,
      taxCode: String(product.taxCode || 'A'),
      taxRate: decimalText(product.taxRate),
      customPricingStatus: 'approved',
      customPricing: {
        productName: product.name,
        approvedById: actor.userId,
        approvedAt: now.toISOString(),
      },
    };
    const nextSnapshot = {
      ...snapshot,
      items: snapshot.items.map((candidate) => candidate.id === itemId ? pricedItem : candidate),
    };
    const savedOrder = await writeOrderVersion(
      tx,
      order,
      nextSnapshot,
      'CUSTOM_ITEM_PRICED',
      { itemId, productId: product.id, unitPrice, taxCode: pricedItem.taxCode, taxRate: pricedItem.taxRate },
      actor,
      key,
    );
    return orderView(savedOrder, nextSnapshot);
  });
  if (!updated.trainingMode) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId,
      version: updated.version,
      change: 'custom-item-priced',
    });
  }
  return updated;
}

function stationTicketItems(items, station) {
  return items.flatMap((item) => {
    if (Array.isArray(item.comboComponents) && item.comboComponents.length) {
      return item.comboComponents
        .filter((component) => component.station === station)
        .map((component, index) => ({
          ...item,
          id: `${item.id}-${index + 1}`,
          orderItemId: item.id,
          productId: component.productId,
          name: `${item.name}: ${component.name}`,
          quantity: Number(item.quantity) * Number(component.quantity),
          station: component.station,
          prepTimeMinutes: component.prepTimeMinutes,
          recipeIngredients: component.recipeIngredients,
        }));
    }
    return item.station === station ? [{ ...item, orderItemId: item.id }] : [];
  });
}

function ticketPayload(order, roundNumber, station, items, tableName, waiterName, createdAt, recipeByProductId = new Map()) {
  return {
    orderId: order.id,
    orderKind: order.orderKind,
    tableId: order.tableId,
    tableName,
    tabName: order.tabName,
    customerName: order.customerName || null,
    waiterName,
    roundNumber,
    station,
    sentAt: createdAt.toISOString(),
    items: items.map((item) => ({
      id: item.id,
      orderItemId: item.orderItemId || item.id,
      productId: item.productId || null,
      name: item.name,
      quantity: item.quantity,
      modifiers: item.modifiers,
      note: item.note,
      status: item.status,
      variantName: item.variantName || null,
      seatNumber: item.seatNumber || null,
      courseName: item.courseName || null,
      prepTimeMinutes: item.prepTimeMinutes == null ? null : Number(item.prepTimeMinutes),
      comped: item.comped === true,
      compReason: item.comped ? String(item.compReason || '') : null,
      actionApproval: item.actionApproval || null,
      recipe: Array.isArray(item.recipeIngredients)
        ? item.recipeIngredients.map((ingredient) => ({
          productId: ingredient.productId,
          name: ingredient.productName || 'Stock item',
          quantity: String(ingredient.quantity),
          unit: ingredient.unit || ingredient.unitCode || '',
        }))
        : (recipeByProductId.get(item.productId) || []),
    })),
  };
}

function ticketKey(companyId, orderId, roundNumber, station, requestKey) {
  return crypto.createHash('sha256')
    .update(`${companyId}:${orderId}:${roundNumber}:${station}:${requestKey}`)
    .digest('hex');
}

function assertTrainingMode(actor, snapshot, order) {
  if (Boolean(actor.trainingMode) !== Boolean(snapshot.trainingMode)) {
    throw fail('RESTAURANT_TRAINING_MODE_MISMATCH', 'This order belongs to a different register mode.', 403);
  }
  if (snapshot.trainingMode && String(actor.registerId) !== String(order?.registerId || '')) {
    throw fail('RESTAURANT_TRAINING_MODE_MISMATCH', 'This training order belongs to a different register.', 403);
  }
}

async function createTicketFallbackJob(tx, companyId, registerId, ticket, displayOnline) {
  if (displayOnline) return ticket;
  const register = await tx.posRegister.findFirst({
    where: { id: registerId, companyId, isActive: true },
    select: { id: true, systemTillType: true },
  });
  if (!register) return ticket;
  const settings = tx.systemSettings?.findUnique
    ? await tx.systemSettings.findUnique({
      where: { companyId },
      select: { posHardwareSettings: true },
    })
    : null;
  const hardware = resolveHardwareSettings(
    settings?.posHardwareSettings,
    register.systemTillType,
    register.id,
  );
  const selector = hardware.printerRoles?.[ticket.station];
  const printerWhere = {
    companyId,
    role: ticket.station,
    status: 'ready',
    agent: { status: 'active', revokedAt: null, registerId: register.id },
  };
  let printer = selector && /^[a-f\d]{24}$/i.test(selector)
    ? await tx.posPrintPrinter.findFirst({
      where: { ...printerWhere, id: selector },
      select: { id: true, agentId: true, role: true, name: true },
    })
    : null;
  if (!printer && tx.posPrintPrinter?.findFirst) {
    printer = await tx.posPrintPrinter.findFirst({
      where: printerWhere,
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      select: { id: true, agentId: true, role: true, name: true },
    });
  }
  if (!printer) return ticket;

  const payload = ticket.payloadJson || {};
  const offPremiseLabel = payload.orderKind === 'delivery'
    ? 'DELIVERY'
    : payload.orderKind === 'takeaway'
      ? 'TAKEAWAY'
      : null;
  const payloadJson = {
    title: `${ticket.station.toUpperCase()} TICKET`,
    shopName: payload.shopName || 'KUBIKA',
    tableName: payload.tableName || payload.tabName || (offPremiseLabel
      ? [offPremiseLabel, payload.customerName].filter(Boolean).join(' - ')
      : null),
    waiterName: payload.waiterName,
    lines: (payload.items || []).map((item) => ({
      name: item.name,
      quantity: item.quantity,
      description: [
        item.modifiers?.length ? item.modifiers.join(', ') : null,
        item.note || null,
        item.comped ? `COMP: ${item.compReason || 'Manager-approved comp'}` : null,
      ].filter(Boolean).join(' - ') || undefined,
    })),
  };
  const payloadText = JSON.stringify(payloadJson);
  const now = new Date();
  const stationName = `${ticket.station[0].toUpperCase()}${ticket.station.slice(1)}`;
  const jobIdempotencyKey = `${ticket.idempotencyKey}:restaurant-ticket`;
  const printJob = await tx.posPrintJob.create({
    data: {
      id: generateObjectId(),
      companyId,
      registerId: register.id,
      agentId: printer.agentId,
      printerId: printer.id,
      jobType: 'restaurant-ticket',
      status: 'queued',
      idempotencyKey: jobIdempotencyKey,
      sourceDocumentId: ticket.id,
      payloadJson,
      payloadHash: crypto.createHash('sha256').update(payloadText).digest('hex'),
      maxAttempts: 12,
      expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      createdAt: now,
      updatedAt: now,
    },
  });
  const updated = await tx.restaurantKitchenTicket.update({
    where: { id: ticket.id },
    data: {
      printJobId: printJob.id,
      fallbackAgentId: printer.agentId,
      fallbackPrinterId: printer.id,
      fallbackAttempted: true,
      lastError: `${stationName} display is offline. A printer ticket was queued on ${printer.name}.`,
      updatedAt: now,
    },
  });
  return { ...ticket, ...(updated || {}) };
}

async function setCourseHold(companyIdValue, orderIdValue, courseIdValue, body, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const courseId = normalizeId(courseIdValue, 'course');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  const expectedVersion = normalizeExpectedVersion(body?.expectedVersion);
  if (typeof body?.held !== 'boolean') {
    throw fail('RESTAURANT_ORDER_INVALID', 'Choose whether this course should be held.');
  }
  const updated = await prisma.$transaction(async (tx) => {
    const order = await findOrder(tx, companyId, orderId);
    if (order.status !== OPEN_ORDER_STATUS) throw fail('RESTAURANT_ORDER_CLOSED', 'This order is no longer open.', 409);
    if (order.version !== expectedVersion) throw fail('RESTAURANT_ORDER_VERSION_CONFLICT', 'Another staff member changed this order. Refresh and try again.', 409);
    const snapshot = await findSnapshot(tx, companyId, order);
    assertTrainingMode(actor, snapshot, order);
    const courseExists = await tx.restaurantCourse.findFirst({
      where: { id: courseId, companyId },
      select: { id: true },
    });
    const hasCourseItems = snapshot.items.some((item) => item.courseId === courseId && item.status === 'unsent');
    if (!courseExists && !hasCourseItems) {
      throw fail('RESTAURANT_COURSE_UNAVAILABLE', 'This course is no longer available for the order.', 409);
    }
    const heldCourseIds = new Set(snapshot.heldCourseIds || []);
    if (body.held) heldCourseIds.add(courseId);
    else heldCourseIds.delete(courseId);
    const nextSnapshot = { ...snapshot, heldCourseIds: [...heldCourseIds] };
    const savedOrder = await writeOrderVersion(
      tx,
      order,
      nextSnapshot,
      body.held ? 'COURSE_HELD' : 'COURSE_RELEASED',
      { courseId, held: body.held },
      actor,
      key,
    );
    return orderView(savedOrder, nextSnapshot);
  });
  if (!updated.trainingMode) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId,
      version: updated.version,
      change: 'course-hold',
    });
  }
  return updated;
}

async function sendRound(companyIdValue, orderIdValue, body, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  const expectedVersion = normalizeExpectedVersion(body?.expectedVersion);
  const result = await prisma.$transaction(async (tx) => {
    const order = await findOrder(tx, companyId, orderId);
    if (order.status !== OPEN_ORDER_STATUS) throw fail('RESTAURANT_ORDER_CLOSED', 'This order is no longer open.', 409);
    if (order.version !== expectedVersion) throw fail('RESTAURANT_ORDER_VERSION_CONFLICT', 'Another staff member changed this order. Refresh and try again.', 409);
    const snapshot = await findSnapshot(tx, companyId, order);
    assertTrainingMode(actor, snapshot, order);
    const trainingMode = snapshot.trainingMode;
    const requestedCourseId = body?.courseId ? normalizeId(body.courseId, 'course') : null;
    const heldCourseIds = new Set(snapshot.heldCourseIds || []);
    const unsent = snapshot.items.filter((item) => item.status === 'unsent'
      && (requestedCourseId
        ? item.courseId === requestedCourseId
        : !item.courseId || !heldCourseIds.has(item.courseId)));
    if (!unsent.length) throw fail('RESTAURANT_ORDER_NO_UNSENT_ITEMS', 'Add items before sending a new round.');
    const roundNumber = snapshot.rounds.reduce((max, round) => Math.max(max, Number(round.roundNumber) || 0), 0) + 1;
    const now = new Date();
    const classificationSettings = trainingMode
      ? null
      : await tx.restaurantInventorySettings.findUnique({ where: { companyId } });
    const unclassifiedItems = trainingMode ? [] : unsent.filter((item) => (
      item.isCustom !== true && item.classification !== 'goods' && item.classification !== 'service'
    ));
    if (unclassifiedItems.length && classificationSettings?.unclassifiedItemMode === 'block') {
      throw fail(
        'RESTAURANT_ITEM_CLASSIFICATION_REQUIRED',
        'Classify every Restaurant menu item as goods or service before sending this round.',
        409,
      );
    }
    const classificationWarnings = unclassifiedItems.map((item) => ({
      itemId: item.id,
      name: item.name,
    }));
    const stockItems = unsent.filter((item) => item.isCustom !== true);
    const stockCommitment = trainingMode
      ? { warnings: [], commitments: [], approval: null }
      : await restaurantInventoryService.prepareRoundCommitments(tx, {
        companyId,
        order,
        items: stockItems,
        actor,
        stockApprovalReason: body?.stockApprovalReason,
      });
    const sendingItemIds = new Set(unsent.map((item) => item.id));
    const nextItems = snapshot.items.map((item) => sendingItemIds.has(item.id)
      ? { ...item, status: 'sent', roundNumber, sentAt: now.toISOString() }
      : item);
    const recipeByProductId = trainingMode
      ? new Map()
      : await ticketRecipeMap(tx, companyId, unsent);
    const tickets = [];
    const stations = trainingMode ? [] : [...STATIONS].filter((station) => unsent.some((item) => (
      item.station === station
      || (Array.isArray(item.comboComponents) && item.comboComponents.some((component) => component.station === station))
    )));
    const table = order.tableId
      ? await tx.restaurantTable.findFirst({ where: { id: order.tableId, companyId }, select: { name: true } })
      : null;
    for (const station of stations) {
      const id = generateObjectId();
      const ticketItems = stationTicketItems(
        nextItems.filter((item) => sendingItemIds.has(item.id)),
        station,
      );
      const payloadJson = ticketPayload(
        order,
        roundNumber,
        station,
        ticketItems,
        table?.name || null,
        actor.name || 'Staff',
        now,
        recipeByProductId,
      );
      const displayOnline = socketService.hasRestaurantDisplay(companyId, station);
      const ticket = await tx.restaurantKitchenTicket.create({
        data: {
          id,
          companyId,
          orderId,
          roundNumber,
          station,
          status: 'queued',
          idempotencyKey: ticketKey(companyId, orderId, roundNumber, station, key),
          payloadJson,
          reprintCount: 0,
          retryCount: 0,
          lastError: null,
          createdAt: now,
          updatedAt: now,
          fallbackAttempted: false,
        },
      });
      const fallbackTicket = await createTicketFallbackJob(tx, companyId, actor.registerId, ticket, displayOnline);
      tickets.push({ ...fallbackTicket, displayOnline });
    }
    const nextSnapshot = {
      ...snapshot,
      items: nextItems,
      heldCourseIds: requestedCourseId
        ? [...heldCourseIds].filter((id) => id !== requestedCourseId)
        : [...heldCourseIds],
      rounds: [...snapshot.rounds, { roundNumber, sentAt: now.toISOString(), ticketIds: tickets.map((ticket) => ticket.id) }],
    };
    const savedOrder = await writeOrderVersion(tx, order, nextSnapshot, 'ROUND_SENT', {
      roundNumber,
      ticketIds: tickets.map((ticket) => ticket.id),
      trainingMode,
      stockWarnings: stockCommitment.warnings,
      stockApproval: stockCommitment.approval,
      classificationWarnings,
    }, actor, key);
    return {
      order: {
        ...orderView(savedOrder, nextSnapshot),
        stockWarnings: stockCommitment.warnings,
        classificationWarnings,
      },
      stockWarnings: stockCommitment.warnings,
      classificationWarnings,
      tickets,
      stationDelivery: Object.fromEntries([...STATIONS].map((station) => [
        station,
        { online: socketService.hasRestaurantDisplay(companyId, station), ticketCreated: tickets.some((ticket) => ticket.station === station) },
      ])),
    };
  });
  if (!result.order.trainingMode) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId,
      version: result.order.version,
      change: 'round_sent',
    });
  }
  for (const ticket of result.tickets) {
    socketService.emitToRestaurantStation(companyId, ticket.station, 'restaurant:ticket-new', {
      ticketId: ticket.id,
      orderId,
      station: ticket.station,
      roundNumber: ticket.roundNumber,
    });
  }
  return result;
}

async function listStationTickets(companyIdValue, stationValue) {
  const companyId = requireCompany(companyIdValue);
  const station = String(stationValue || '').trim().toLowerCase();
  if (!STATIONS.has(station)) throw fail('RESTAURANT_STATION_INVALID', 'Choose Kitchen, Bar, or Grill.');
  const tickets = await prisma.restaurantKitchenTicket.findMany({
    where: { companyId, station, status: { in: ACTIVE_TICKET_STATUSES } },
    orderBy: [{ createdAt: 'asc' }, { roundNumber: 'asc' }],
  });
  let setup;
  try {
    setup = await restaurantSetupService.getSetup(companyId);
  } catch (_error) {
    setup = null;
  }
  const recipeByProductId = new Map();
  const menuByName = new Map();
  for (const menuItem of setup?.menuItems || []) {
    const recipe = (menuItem.recipeIngredients || []).map((ingredient) => ({
      productId: ingredient.productId,
      name: ingredient.productName || 'Stock item',
      quantity: String(ingredient.quantity),
      unit: ingredient.unit || ingredient.unitCode || '',
    }));
    recipeByProductId.set(menuItem.productId, recipe);
    menuByName.set(String(menuItem.menuName || menuItem.product?.name || '').trim().toLowerCase(), menuItem.productId);
  }
  const enrichedTickets = tickets.map((ticket) => {
    const payload = ticket.payloadJson && typeof ticket.payloadJson === 'object' ? ticket.payloadJson : {};
    if (!Array.isArray(payload.items)) return ticket;
    return {
      ...ticket,
      payloadJson: {
        ...payload,
        items: payload.items.map((item) => {
          if (Array.isArray(item.recipe)) return item;
          const productId = item.productId || menuByName.get(String(item.name || '').trim().toLowerCase());
          return { ...item, productId: productId || null, recipe: recipeByProductId.get(productId) || [] };
        }),
      },
    };
  });
  return {
    station,
    displayOnline: socketService.hasRestaurantDisplay(companyId, station),
    tickets: enrichedTickets,
  };
}

async function updateTicketStatus(companyIdValue, ticketIdValue, body, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const ticketId = normalizeId(ticketIdValue, 'ticket');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  const targetStatus = String(body?.status || '').trim().toLowerCase();
  if (!['preparing', 'ready', 'picked_up'].includes(targetStatus)) {
    throw fail('RESTAURANT_TICKET_STATUS_INVALID', 'Choose Preparing, Ready, or Picked up.');
  }
  const result = await prisma.$transaction(async (tx) => {
    const ticket = await tx.restaurantKitchenTicket.findFirst({ where: { id: ticketId, companyId } });
    if (!ticket) throw fail('RESTAURANT_TICKET_NOT_FOUND', 'This ticket is not available in this company.', 404);
    if (ticket.status === targetStatus) return { ticket, orderVersion: null };
    const allowed = (ticket.status === 'queued' && targetStatus === 'preparing')
      || (ticket.status === 'preparing' && targetStatus === 'ready')
      || (ticket.status === 'ready' && targetStatus === 'picked_up');
    if (!allowed) throw fail('RESTAURANT_TICKET_STATUS_CONFLICT', 'This ticket has already changed. Refresh the station screen.', 409);
    const order = await findOrder(tx, companyId, ticket.orderId);
    const snapshot = await findSnapshot(tx, companyId, order);
    const now = new Date();
    const changed = await tx.restaurantKitchenTicket.updateMany({
      where: { id: ticketId, companyId, status: ticket.status },
      data: { status: targetStatus, updatedAt: now, lastError: null },
    });
    if (changed.count !== 1) throw fail('RESTAURANT_TICKET_STATUS_CONFLICT', 'Another staff member changed this ticket. Refresh and try again.', 409);
    const savedOrder = await writeOrderVersion(tx, order, snapshot, 'TICKET_STATUS_UPDATED', {
      ticketId,
      station: ticket.station,
      status: targetStatus,
    }, actor, key, {}, order.status);
    return {
      ticket: { ...ticket, status: targetStatus, updatedAt: now, lastError: null },
      orderVersion: savedOrder.version,
    };
  });
  socketService.emitToRestaurantPos(companyId, 'restaurant:ticket-updated', {
    ticketId,
    orderId: result.ticket.orderId,
    station: result.ticket.station,
    status: result.ticket.status,
    version: result.orderVersion,
  });
  if (targetStatus === 'ready') {
    socketService.emitToRestaurantPos(companyId, 'restaurant:ticket-ready', {
      ticketId,
      orderId: result.ticket.orderId,
      station: result.ticket.station,
      payload: result.ticket.payloadJson,
    });
  }
  return result.ticket;
}

async function retryTicket(companyIdValue, ticketIdValue, actorValue) {
  const companyId = requireCompany(companyIdValue);
  const ticketId = normalizeId(ticketIdValue, 'ticket');
  const actor = requireActor(actorValue);
  const result = await prisma.$transaction(async (tx) => {
    const ticket = await tx.restaurantKitchenTicket.findFirst({
      where: { id: ticketId, companyId },
    });
    if (!ticket) throw fail('RESTAURANT_TICKET_NOT_FOUND', 'This ticket is not available in this company.', 404);
    if (!ACTIVE_TICKET_STATUSES.includes(ticket.status)) {
      throw fail('RESTAURANT_TICKET_STATUS_CONFLICT', 'Only an active ticket can be retried.', 409);
    }
    const displayOnline = socketService.hasRestaurantDisplay(companyId, ticket.station);
    const updated = await tx.restaurantKitchenTicket.update({
      where: { id: ticket.id },
      data: {
        retryCount: { increment: 1 },
        lastError: null,
        updatedAt: new Date(),
      },
    });
    await writePosAuditLog({
      companyId,
      registerId: actor.registerId,
      userId: actor.userId,
      event: 'RESTAURANT_TICKET_RETRY_REQUESTED',
      entityType: 'restaurant_ticket',
      entityId: ticket.id,
      metadata: {
        orderId: ticket.orderId,
        station: ticket.station,
        status: ticket.status,
        retryCount: updated.retryCount,
        displayOnline,
      },
    }, tx);
    return { ticket, updated, displayOnline };
  });
  if (result.displayOnline) {
    socketService.emitToRestaurantStation(companyId, result.ticket.station, 'restaurant:ticket-new', {
      ticketId: result.ticket.id,
      orderId: result.ticket.orderId,
      station: result.ticket.station,
      retry: true,
    });
  }
  return {
    ticket: result.updated,
    displayOnline: result.displayOnline,
    message: result.displayOnline
      ? 'The saved ticket was sent to the station display again.'
      : 'The ticket remains saved. Connect the station display and retry.',
    requestedBy: actor.userId,
  };
}

async function requestSentItemAction(companyIdValue, orderIdValue, itemIdValue, body, actorValue, idempotencyKeyValue, action) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const itemId = normalizeId(itemIdValue, 'order item');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  if (!actor.permissions?.includes('pos.till.sell')) {
    throw fail('RESTAURANT_ITEM_ACTION_REQUEST_PERMISSION_REQUIRED', 'A POS user with sales permission must request this item action.', 403);
  }
  const reason = normalizeText(body?.reason, action === 'void' ? 'Void reason' : 'Comp reason', 240, { required: true });
  const decision = action === 'void' ? String(body?.decision || '').trim().toLowerCase() : null;
  if (action === 'void' && !['waste', 'return'].includes(decision)) {
    throw fail('RESTAURANT_VOID_DECISION_REQUIRED', 'Choose whether the item was wasted or returned.');
  }
  const result = await prisma.$transaction(async (tx) => {
    const order = await findOrder(tx, companyId, orderId);
    if (order.status !== OPEN_ORDER_STATUS) throw fail('RESTAURANT_ORDER_CLOSED', 'This order is no longer open.', 409);
    const snapshot = await findSnapshot(tx, companyId, order);
    assertTrainingMode(actor, snapshot, order);
    const item = snapshot.items.find((line) => line.id === itemId);
    if (!item || item.status !== 'sent') {
      throw fail(
        action === 'void' ? 'RESTAURANT_ORDER_ITEM_NOT_VOIDABLE' : 'RESTAURANT_ORDER_ITEM_NOT_COMPABLE',
        action === 'void' ? 'Only a sent, active item can be voided.' : 'Only a sent, active item can be comped.',
        409,
      );
    }
    if (item.comped || item.actionApproval?.status === 'pending') {
      throw fail('RESTAURANT_ITEM_ACTION_CONFLICT', 'This item is already comped or awaiting an approval decision.', 409);
    }
    const requestedAt = new Date().toISOString();
    const approval = {
      action,
      status: 'pending',
      reason,
      decision,
      requestedById: actor.userId,
      requestedAt,
    };
    const nextItem = { ...item, actionApproval: approval };
    const nextSnapshot = { ...snapshot, items: snapshot.items.map((line) => line.id === itemId ? nextItem : line) };
    const savedOrder = await writeOrderVersion(tx, order, nextSnapshot, 'RESTAURANT_ITEM_ACTION_REQUESTED', {
      itemId,
      action,
      reason,
      decision,
      requestedById: actor.userId,
    }, actor, key);
    await writePosAuditLog({
      companyId,
      registerId: actor.registerId,
      userId: actor.userId,
      event: action === 'void' ? 'RESTAURANT_VOID_REQUESTED' : 'RESTAURANT_COMP_REQUESTED',
      entityType: 'restaurant_order_item',
      entityId: itemId,
      metadata: { orderId, reason, decision },
    }, tx);
    return orderView(savedOrder, nextSnapshot);
  });
  if (!result.trainingMode) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId,
      version: result.version,
      change: `${action}-requested`,
    });
  }
  return result;
}

async function voidSentItem(companyIdValue, orderIdValue, itemIdValue, body, actorValue, idempotencyKeyValue) {
  return requestSentItemAction(companyIdValue, orderIdValue, itemIdValue, body, actorValue, idempotencyKeyValue, 'void');
}

async function compSentItem(companyIdValue, orderIdValue, itemIdValue, body, actorValue, idempotencyKeyValue) {
  return requestSentItemAction(companyIdValue, orderIdValue, itemIdValue, body, actorValue, idempotencyKeyValue, 'comp');
}

async function resolveSentItemAction(companyIdValue, orderIdValue, itemIdValue, body, actorValue, idempotencyKeyValue) {
  const companyId = requireCompany(companyIdValue);
  const orderId = normalizeId(orderIdValue, 'order');
  const itemId = normalizeId(itemIdValue, 'order item');
  const actor = requireActor(actorValue);
  const key = eventKey(idempotencyKeyValue);
  if (!actor.permissions?.includes('pos.till.void')) {
    throw fail('RESTAURANT_ITEM_ACTION_APPROVAL_PERMISSION_REQUIRED', 'A manager with void permission must approve or reject this request.', 403);
  }
  if (typeof body?.approved !== 'boolean') {
    throw fail('RESTAURANT_ITEM_ACTION_DECISION_REQUIRED', 'Choose whether to approve or reject this request.');
  }
  const decisionReason = normalizeText(body?.decisionReason, 'Manager decision reason', 500);
  if (!body.approved && decisionReason.length < 5) {
    throw fail('RESTAURANT_ITEM_ACTION_REJECTION_REASON_REQUIRED', 'Enter at least five characters explaining why this request was rejected.');
  }
  const result = await prisma.$transaction(async (tx) => {
    const order = await findOrder(tx, companyId, orderId);
    if (order.status !== OPEN_ORDER_STATUS) throw fail('RESTAURANT_ORDER_CLOSED', 'This order is no longer open.', 409);
    const snapshot = await findSnapshot(tx, companyId, order);
    assertTrainingMode(actor, snapshot, order);
    const item = snapshot.items.find((line) => line.id === itemId);
    const approval = item?.actionApproval;
    if (!item || item.status !== 'sent' || approval?.status !== 'pending') {
      throw fail('RESTAURANT_ITEM_ACTION_NOT_PENDING', 'This item no longer has a pending approval request.', 409);
    }
    if (approval.requestedById === actor.userId) {
      throw fail('RESTAURANT_ITEM_ACTION_SELF_APPROVAL_DENIED', 'The user who requested this action cannot approve it.', 403);
    }
    const now = new Date();
    let updatedItem;
    let stockChanges = [];
    let prepared = false;
    const tickets = await tx.restaurantKitchenTicket.findMany({ where: { companyId, orderId } });
    const itemTickets = tickets.filter((ticket) => {
      const payload = ticket.payloadJson && typeof ticket.payloadJson === 'object' ? ticket.payloadJson : {};
      return Array.isArray(payload.items) && payload.items.some((line) => line.orderItemId === itemId || line.id === itemId);
    });
    if (!body.approved) {
      updatedItem = {
        ...item,
        actionApproval: {
          ...approval,
          status: 'rejected',
          decidedById: actor.userId,
          decidedAt: now.toISOString(),
          decisionReason,
        },
      };
    } else {
      if (approval.action === 'void') {
        prepared = itemTickets.some((ticket) => ticket.status !== 'queued');
        stockChanges = await restaurantInventoryService.voidItemCommitments(tx, {
          companyId,
          itemId,
          actorId: actor.userId,
          reason: approval.reason,
          decision: approval.decision,
          prepared,
        });
        updatedItem = {
          ...item,
          status: 'voided',
          voidReason: approval.reason,
          voidDecision: approval.decision,
          voidedById: approval.requestedById,
          voidedAt: now.toISOString(),
          voidApprovedById: actor.userId,
          actionApproval: { ...approval, status: 'approved', decidedById: actor.userId, decidedAt: now.toISOString(), decisionReason },
        };
      } else if (approval.action === 'comp') {
        updatedItem = {
          ...item,
          comped: true,
          compReason: approval.reason,
          compedById: approval.requestedById,
          compedAt: now.toISOString(),
          compApprovedById: actor.userId,
          actionApproval: { ...approval, status: 'approved', decidedById: actor.userId, decidedAt: now.toISOString(), decisionReason },
        };
      } else {
        throw fail('RESTAURANT_ITEM_ACTION_INVALID', 'This item action is not supported.', 409);
      }
    }
    const nextSnapshot = { ...snapshot, items: snapshot.items.map((line) => line.id === itemId ? updatedItem : line) };
    for (const ticket of itemTickets) {
      const payload = ticket.payloadJson && typeof ticket.payloadJson === 'object' ? ticket.payloadJson : {};
      await tx.restaurantKitchenTicket.update({
        where: { id: ticket.id },
        data: {
          payloadJson: {
            ...payload,
            items: payload.items.map((line) => {
              if (line.orderItemId !== itemId && line.id !== itemId) return line;
              if (!body.approved) {
                return { ...line, actionApproval: updatedItem.actionApproval };
              }
              return approval.action === 'void'
                ? { ...line, status: 'voided', voidReason: approval.reason, actionApproval: updatedItem.actionApproval }
                : { ...line, comped: true, compReason: approval.reason, actionApproval: updatedItem.actionApproval };
            }),
          },
          updatedAt: now,
        },
      });
    }
    const action = approval.action;
    const eventType = !body.approved
      ? 'RESTAURANT_ITEM_ACTION_REJECTED'
      : action === 'void' ? 'SENT_ITEM_VOIDED' : 'SENT_ITEM_COMPED';
    const savedOrder = await writeOrderVersion(tx, order, nextSnapshot, eventType, {
      itemId,
      action,
      approved: body.approved,
      reason: approval.reason,
      decision: approval.decision,
      requestedById: approval.requestedById,
      decidedById: actor.userId,
      decisionReason,
      prepared,
      stockChanges,
    }, actor, key);
    await writePosAuditLog({
      companyId,
      registerId: actor.registerId,
      userId: actor.userId,
      event: !body.approved
        ? 'RESTAURANT_ITEM_ACTION_REJECTED'
        : action === 'void' ? 'RESTAURANT_SENT_ITEM_VOIDED' : 'RESTAURANT_SENT_ITEM_COMPED',
      entityType: 'restaurant_order_item',
      entityId: itemId,
      metadata: {
        orderId,
        action,
        reason: approval.reason,
        decision: approval.decision,
        requestedById: approval.requestedById,
        approvedById: body.approved ? actor.userId : null,
        decisionReason,
        stockChanges,
      },
    }, tx);
    return { order: orderView(savedOrder, nextSnapshot), tickets, action, approved: body.approved };
  });
  if (!result.order.trainingMode) {
    socketService.emitToRestaurantPos(companyId, 'restaurant:order-updated', {
      orderId,
      version: result.order.version,
      change: result.approved ? `${result.action}-approved` : `${result.action}-rejected`,
    });
  }
  for (const ticket of result.tickets) {
    socketService.emitToRestaurantStation(companyId, ticket.station, 'restaurant:ticket-updated', {
      ticketId: ticket.id,
      orderId,
      change: result.approved ? `${result.action}-approved` : `${result.action}-rejected`,
      itemId,
    });
  }
  return result.order;
}

module.exports = {
  approveCustomItemPricing,
  addUnsentItems,
  cancelReservation,
  carryOpenOrdersForShiftHandover,
  claimBill,
  compSentItem,
  createReservation,
  getOrder,
  getOverview,
  listShiftHandoverOrders,
  markTableCleaned,
  markBillPaid,
  listStationTickets,
  notifyHandoverOrders,
  mergeRestaurantOrders,
  openOrder,
  retryTicket,
  resolveSentItemAction,
  searchCustomItemProducts,
  setCourseHold,
  sendRound,
  transferOrderToTable,
  updateTicketStatus,
  updateUnsentItems,
  voidSentItem,
};
