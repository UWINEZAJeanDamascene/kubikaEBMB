'use strict';

jest.mock('../services/posAuditService', () => ({
  writePosAuditLog: jest.fn().mockResolvedValue(undefined),
  requestIp: jest.fn(() => '127.0.0.1'),
}));

const { writePosAuditLog } = require('../services/posAuditService');
const {
  COLD_CHAIN_STATUS,
  assertColdChainSaleable,
  recordTemperatureReading,
  resolveTemperatureExcursion,
  validateUnitInput,
} = require('../services/pharmacyColdChainService');

function tempClient(unit, affectedRows = [{ id: 'b'.repeat(24) }]) {
  const tx = {
    $queryRawUnsafe: jest.fn(async (query) => (
      String(query).includes('UPDATE stock_batches') ? affectedRows : [{ id: unit.id }]
    )),
    pharmacyColdStorageUnit: {
      findFirst: jest.fn().mockResolvedValue(unit),
      update: jest.fn(async ({ data }) => ({ ...unit, ...data })),
    },
    pharmacyTemperatureLog: {
      create: jest.fn(async ({ data }) => ({ ...data })),
    },
    user: { findMany: jest.fn().mockResolvedValue([{ id: 'm'.repeat(24) }]) },
    notification: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
  };
  return { tx, client: { $transaction: jest.fn((callback) => callback(tx)) } };
}

describe('Pharmacy cold-chain monitoring', () => {
  beforeEach(() => jest.clearAllMocks());

  test('validates ranges, monitored-unit code, and logging interval', () => {
    expect(validateUnitInput({
      warehouseId: 'd'.repeat(24), code: 'fridge_1', name: 'Dispensary fridge',
      minimumTemperatureC: 2, maximumTemperatureC: 8, maximumLogIntervalMinutes: 30,
    })).toMatchObject({ code: 'FRIDGE_1', minimumTemperatureC: 2, maximumTemperatureC: 8 });
    expect(() => validateUnitInput({
      warehouseId: 'd'.repeat(24), code: 'FRIDGE', name: 'Fridge',
      minimumTemperatureC: 8, maximumTemperatureC: 2,
    })).toThrow(expect.objectContaining({ code: 'PHARMACY_COLD_CHAIN_RANGE_INVALID' }));
  });

  test('logs an out-of-range reading and quarantines matching cold-chain batches atomically', async () => {
    const unit = {
      id: 'u'.repeat(24), companyId: 'c'.repeat(24), warehouseId: 'w'.repeat(24), code: 'FRIDGE_1',
      minimumTemperatureC: 2, maximumTemperatureC: 8, maximumLogIntervalMinutes: 60,
      isActive: true, status: COLD_CHAIN_STATUS.NORMAL,
    };
    const { client, tx } = tempClient(unit);
    const result = await recordTemperatureReading({
      client, companyId: unit.companyId, userId: 'a'.repeat(24), unitId: unit.id,
      req: { headers: {} }, input: { temperatureC: 11, note: 'Door left open.' },
    });

    expect(result.log).toMatchObject({ status: 'excursion', quarantinedBatchCount: 1, temperatureC: 11 });
    expect(result.unit.status).toBe(COLD_CHAIN_STATUS.EXCURSION);
    expect(tx.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining("quarantine_reason = 'temperature_excursion'"), unit.companyId, unit.warehouseId, unit.code);
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({ event: 'PHARMACY_COLD_CHAIN_TEMPERATURE_LOGGED' }), tx);
    expect(tx.notification.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([expect.objectContaining({ type: 'pharmacy_cold_chain_excursion', severity: 'critical', link: '/pos/admin/pharmacy-setup' })]),
    }));
  });

  test('requires an in-range reading after excursion and a documented stock review before release', async () => {
    const unit = {
      id: 'u'.repeat(24), companyId: 'c'.repeat(24), warehouseId: 'w'.repeat(24), code: 'FRIDGE_1',
      minimumTemperatureC: 2, maximumTemperatureC: 8, maximumLogIntervalMinutes: 60,
      isActive: true, status: COLD_CHAIN_STATUS.REVIEW,
      lastTemperatureC: 5, lastLoggedAt: new Date('2026-11-30T10:05:00Z'),
      lastExcursionAt: new Date('2026-11-30T10:00:00Z'),
    };
    const { client, tx } = tempClient(unit);
    await expect(resolveTemperatureExcursion({
      client, companyId: unit.companyId, userId: 'a'.repeat(24), unitId: unit.id, req: { headers: {} },
      reason: 'Checked affected medicine; discard decision is documented.',
    })).resolves.toMatchObject({ releasedBatchCount: 1, unit: { status: COLD_CHAIN_STATUS.NORMAL } });
    expect(tx.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining("quarantine_reason = 'temperature_excursion'"), unit.companyId, unit.warehouseId, unit.code);
    expect(writePosAuditLog).toHaveBeenCalledWith(expect.objectContaining({ event: 'PHARMACY_COLD_CHAIN_QUARANTINE_RELEASED' }), tx);
  });

  test('blocks sales while a unit is awaiting readings, under excursion review, or has stale logs', async () => {
    const now = new Date();
    const client = { $queryRawUnsafe: jest.fn().mockResolvedValue([{ id: 'u'.repeat(24) }]), pharmacyColdStorageUnit: { findFirst: jest.fn().mockResolvedValue({
      code: 'FRIDGE_1', status: COLD_CHAIN_STATUS.REVIEW,
      minimumTemperatureC: 2, maximumTemperatureC: 8, maximumLogIntervalMinutes: 60,
      lastTemperatureC: 5, lastLoggedAt: now,
    }) } };
    const product = { name: 'Insulin', customFields: { pharmacy: { coldChain: true, coldChainStorageUnitCode: 'fridge_1' } } };
    await expect(assertColdChainSaleable(client, { companyId: 'c'.repeat(24), warehouseId: 'w'.repeat(24), product }))
      .rejects.toMatchObject({ code: 'PHARMACY_COLD_CHAIN_SALE_BLOCKED' });
    expect(client.pharmacyColdStorageUnit.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ code: 'FRIDGE_1', isActive: true }),
    }));
  });
});
