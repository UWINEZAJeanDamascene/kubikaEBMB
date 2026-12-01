'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const migration = fs.readFileSync(
  path.join(root, 'prisma/migrations/20261227000000_restaurant_order_event_types/migration.sql'),
  'utf8',
);

describe('Restaurant order event-type migration', () => {
  test('allows all event values emitted by current Restaurant order workflows', () => {
    const check = migration.match(/CHECK\s*\(event_type\s+IN\s*\(([\s\S]*?)\)\)/i);
    expect(check).not.toBeNull();
    const allowed = new Set([...check[1].matchAll(/'([A-Z_]+)'/g)].map((match) => match[1]));

    for (const eventType of [
      'ORDER_OPENED',
      'ITEM_ADDED',
      'ITEM_VOIDED',
      'ROUND_SENT',
      'ORDER_CANCELLED',
      'TABLE_TRANSFERRED',
      'TABLE_MERGED',
      'TAB_CARRIED',
      'TAB_WRITTEN_OFF',
      'ITEMS_UPDATED',
      'TICKET_STATUS_UPDATED',
      'SENT_ITEM_VOIDED',
      'BILL_ISSUED',
      'BILL_PAID',
      'ORDER_TABLE_TRANSFERRED',
      'ORDER_MERGED',
      'ORDERS_MERGED',
      'RESERVATION_SEATED',
      'CUSTOM_ITEM_PRICED',
      'COURSE_HELD',
      'COURSE_RELEASED',
      'RESTAURANT_ITEM_ACTION_REQUESTED',
      'RESTAURANT_ITEM_ACTION_REJECTED',
      'SENT_ITEM_COMPED',
    ]) {
      expect(allowed.has(eventType)).toBe(true);
    }
  });
});
