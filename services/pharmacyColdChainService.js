'use strict';

const { generateObjectId } = require('../utils/objectId');
const { prisma: defaultPrisma } = require('../lib/prisma');
const { writePosAuditLog, requestIp } = require('./posAuditService');

const COLD_CHAIN_STATUS = Object.freeze({
  AWAITING: 'awaiting_reading',
  NORMAL: 'normal',
  EXCURSION: 'excursion',
  REVIEW: 'review_required',
});

function coldChainError(status, code, message) {
  return Object.assign(new Error(message), { status, statusCode: status, code });
}

function unitCode(value) {
  return String(value || '').normalize('NFKC').trim().toUpperCase();
}

function cleanText(value, maxLength) {
  return String(value || '').normalize('NFKC').trim().slice(0, maxLength);
}

function validateUnitInput(input = {}, { partial = false } = {}) {
  const code = unitCode(input.code);
  const name = cleanText(input.name, 120);
  const warehouseId = String(input.warehouseId || '').trim();
  const min = Number(input.minimumTemperatureC);
  const max = Number(input.maximumTemperatureC);
  const interval = Number(input.maximumLogIntervalMinutes ?? 60);
  if (!partial && !/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(code)) {
    throw coldChainError(422, 'PHARMACY_COLD_CHAIN_UNIT_INVALID', 'Unit code must contain 2 to 40 letters, numbers, dashes, or underscores.');
  }
  if (!partial && (name.length < 2 || /[\u0000-\u001f\u007f]/.test(name))) {
    throw coldChainError(422, 'PHARMACY_COLD_CHAIN_UNIT_INVALID', 'Give the monitored storage unit a name.');
  }
  if (!partial && !/^[a-f\d]{24}$/i.test(warehouseId)) {
    throw coldChainError(422, 'PHARMACY_COLD_CHAIN_UNIT_INVALID', 'Choose a valid stock warehouse.');
  }
  const minProvided = input.minimumTemperatureC !== undefined;
  const maxProvided = input.maximumTemperatureC !== undefined;
  if ((!partial || minProvided || maxProvided)
    && (!Number.isFinite(min) || !Number.isFinite(max) || min < -100 || max > 100 || min >= max)) {
    throw coldChainError(422, 'PHARMACY_COLD_CHAIN_RANGE_INVALID', 'Enter a safe minimum and maximum temperature in Celsius, with minimum below maximum.');
  }
  if ((!partial || input.maximumLogIntervalMinutes !== undefined)
    && (!Number.isInteger(interval) || interval < 1 || interval > 1440)) {
    throw coldChainError(422, 'PHARMACY_COLD_CHAIN_INTERVAL_INVALID', 'Temperature reading interval must be from 1 to 1440 minutes.');
  }
  if (input.isActive !== undefined && typeof input.isActive !== 'boolean') {
    throw coldChainError(422, 'PHARMACY_COLD_CHAIN_UNIT_INVALID', 'isActive must be true or false.');
  }
  return {
    ...(input.code !== undefined || !partial ? { code } : {}),
    ...(input.name !== undefined || !partial ? { name } : {}),
    ...(input.warehouseId !== undefined || !partial ? { warehouseId } : {}),
    ...(input.minimumTemperatureC !== undefined || !partial ? { minimumTemperatureC: min } : {}),
    ...(input.maximumTemperatureC !== undefined || !partial ? { maximumTemperatureC: max } : {}),
    ...(input.maximumLogIntervalMinutes !== undefined || !partial ? { maximumLogIntervalMinutes: interval } : {}),
    ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
  };
}

async function listColdStorageUnits(client, companyId) {
  const [warehouses, units] = await Promise.all([
    client.warehouse.findMany({
      where: { companyId: String(companyId), isActive: true },
      select: { id: true, name: true, code: true },
      orderBy: { name: 'asc' },
      take: 500,
    }),
    client.pharmacyColdStorageUnit.findMany({
      where: { companyId: String(companyId) },
      include: {
        warehouse: { select: { id: true, name: true, code: true } },
        temperatureLogs: { orderBy: { recordedAt: 'desc' }, take: 10 },
      },
      orderBy: [{ isActive: 'desc' }, { code: 'asc' }],
      take: 300,
    }),
  ]);
  return { warehouses, units };
}

async function createColdStorageUnit({ client = defaultPrisma, companyId, userId, req, input }) {
  const values = validateUnitInput(input);
  const warehouse = await client.warehouse.findFirst({
    where: { id: values.warehouseId, companyId: String(companyId), isActive: true },
    select: { id: true },
  });
  if (!warehouse) throw coldChainError(404, 'PHARMACY_COLD_CHAIN_WAREHOUSE_NOT_FOUND', 'The selected active warehouse was not found in this company.');
  const created = await client.$transaction(async (tx) => {
    const unit = await tx.pharmacyColdStorageUnit.create({
      data: {
        id: generateObjectId(),
        companyId: String(companyId),
        warehouseId: values.warehouseId,
        code: values.code,
        name: values.name,
        minimumTemperatureC: values.minimumTemperatureC,
        maximumTemperatureC: values.maximumTemperatureC,
        maximumLogIntervalMinutes: values.maximumLogIntervalMinutes,
        status: COLD_CHAIN_STATUS.AWAITING,
        createdById: String(userId),
      },
      include: { warehouse: { select: { id: true, name: true, code: true } } },
    });
    await writePosAuditLog({
      companyId: String(companyId), userId: String(userId),
      event: 'PHARMACY_COLD_STORAGE_UNIT_CREATED', entityType: 'pharmacy_cold_storage_unit',
      entityId: unit.id, metadata: { code: unit.code, warehouseId: unit.warehouseId }, ip: requestIp(req),
    }, tx);
    return unit;
  });
  return created;
}

async function updateColdStorageUnit({ client = defaultPrisma, companyId, userId, req, unitId, input }) {
  const values = validateUnitInput(input, { partial: true });
  const unit = await client.pharmacyColdStorageUnit.findFirst({ where: { id: String(unitId), companyId: String(companyId) } });
  if (!unit) throw coldChainError(404, 'PHARMACY_COLD_CHAIN_UNIT_NOT_FOUND', 'Cold storage unit not found.');
  if (unit.status === COLD_CHAIN_STATUS.EXCURSION || unit.status === COLD_CHAIN_STATUS.REVIEW) {
    throw coldChainError(409, 'PHARMACY_COLD_CHAIN_REVIEW_REQUIRED', 'Resolve the current temperature excursion before changing this unit.');
  }
  const nextMin = values.minimumTemperatureC ?? Number(unit.minimumTemperatureC);
  const nextMax = values.maximumTemperatureC ?? Number(unit.maximumTemperatureC);
  if (unit.lastTemperatureC != null
    && (Number(unit.lastTemperatureC) < nextMin || Number(unit.lastTemperatureC) > nextMax)) {
    throw coldChainError(409, 'PHARMACY_COLD_CHAIN_READING_OUTSIDE_RANGE', 'Record and assess the current temperature before saving a range that excludes it.');
  }
  const updated = await client.$transaction(async (tx) => {
    const current = await tx.pharmacyColdStorageUnit.findFirst({
      where: { id: String(unitId), companyId: String(companyId) },
    });
    if (!current || current.status === COLD_CHAIN_STATUS.EXCURSION || current.status === COLD_CHAIN_STATUS.REVIEW) {
      throw coldChainError(409, 'PHARMACY_COLD_CHAIN_REVIEW_REQUIRED', 'Resolve the current temperature excursion before changing this unit.');
    }
    const row = await tx.pharmacyColdStorageUnit.update({
      where: { id: current.id },
      data: {
        ...(values.name !== undefined ? { name: values.name } : {}),
        ...(values.isActive !== undefined ? { isActive: values.isActive } : {}),
        ...(values.minimumTemperatureC !== undefined ? { minimumTemperatureC: values.minimumTemperatureC } : {}),
        ...(values.maximumTemperatureC !== undefined ? { maximumTemperatureC: values.maximumTemperatureC } : {}),
        ...(values.maximumLogIntervalMinutes !== undefined ? { maximumLogIntervalMinutes: values.maximumLogIntervalMinutes } : {}),
        updatedById: String(userId),
      },
      include: { warehouse: { select: { id: true, name: true, code: true } } },
    });
    await writePosAuditLog({
      companyId: String(companyId), userId: String(userId),
      event: 'PHARMACY_COLD_STORAGE_UNIT_UPDATED', entityType: 'pharmacy_cold_storage_unit',
      entityId: row.id, metadata: { code: row.code, isActive: row.isActive }, ip: requestIp(req),
    }, tx);
    return row;
  });
  return updated;
}

async function recordTemperatureReading({ client = defaultPrisma, companyId, userId, req, unitId, input }) {
  const temperatureC = Number(input?.temperatureC);
  const note = input?.note == null ? null : cleanText(input.note, 500);
  if (!Number.isFinite(temperatureC) || temperatureC < -100 || temperatureC > 100) {
    throw coldChainError(422, 'PHARMACY_COLD_CHAIN_TEMPERATURE_INVALID', 'Temperature must be a number from -100 to 100 degrees Celsius.');
  }
  if (input?.note != null && String(input.note).trim().length > 500) {
    throw coldChainError(422, 'PHARMACY_COLD_CHAIN_NOTE_INVALID', 'Temperature note must be 500 characters or fewer.');
  }

  return client.$transaction(async (tx) => {
    const locked = await tx.$queryRawUnsafe(
      'SELECT id FROM pharmacy_cold_storage_units WHERE company_id = $1 AND id = $2 FOR UPDATE',
      String(companyId), String(unitId),
    );
    if (!locked.length) throw coldChainError(404, 'PHARMACY_COLD_CHAIN_UNIT_NOT_FOUND', 'Cold storage unit not found.');
    const unit = await tx.pharmacyColdStorageUnit.findFirst({
      where: { id: String(unitId), companyId: String(companyId) },
    });
    if (!unit || !unit.isActive) throw coldChainError(409, 'PHARMACY_COLD_CHAIN_UNIT_INACTIVE', 'Activate this cold storage unit before recording a reading.');

    const min = Number(unit.minimumTemperatureC);
    const max = Number(unit.maximumTemperatureC);
    const excursion = temperatureC < min || temperatureC > max;
    const recordedAt = new Date();
    let quarantinedBatchCount = 0;
    if (excursion) {
      const affected = await tx.$queryRawUnsafe(
        `UPDATE stock_batches AS sb
            SET is_quarantined = TRUE,
                quarantine_reason = 'temperature_excursion',
                updated_at = CURRENT_TIMESTAMP
           FROM products AS p
          WHERE p.id = sb.product_id
            AND p.company_id = sb.company_id
            AND sb.company_id = $1
            AND sb.warehouse_id = $2
            AND sb.is_quarantined = FALSE
            AND sb.recall_status = 'active'
            AND p.custom_fields #>> '{pharmacy,coldChain}' = 'true'
            AND upper(COALESCE(p.custom_fields #>> '{pharmacy,coldChainStorageUnitCode}', '')) = upper($3)
          RETURNING sb.id`,
        String(companyId), String(unit.warehouseId), unit.code,
      );
      quarantinedBatchCount = affected.length;
    }
    const nextStatus = excursion
      ? COLD_CHAIN_STATUS.EXCURSION
      : [COLD_CHAIN_STATUS.EXCURSION, COLD_CHAIN_STATUS.REVIEW].includes(unit.status)
        ? COLD_CHAIN_STATUS.REVIEW
        : COLD_CHAIN_STATUS.NORMAL;
    const log = await tx.pharmacyTemperatureLog.create({
      data: {
        id: generateObjectId(),
        companyId: String(companyId),
        storageUnitId: String(unit.id),
        temperatureC,
        minimumTemperatureC: min,
        maximumTemperatureC: max,
        status: excursion ? 'excursion' : 'in_range',
        quarantinedBatchCount,
        note,
        recordedById: String(userId),
        recordedAt,
      },
    });
    const updated = await tx.pharmacyColdStorageUnit.update({
      where: { id: unit.id },
      data: {
        lastTemperatureC: temperatureC,
        lastLoggedAt: recordedAt,
        status: nextStatus,
        ...(excursion ? { lastExcursionAt: recordedAt, lastResolutionAt: null, lastResolutionById: null, lastResolutionReason: null } : {}),
        updatedById: String(userId),
      },
    });
    await writePosAuditLog({
      companyId: String(companyId), userId: String(userId),
      event: 'PHARMACY_COLD_CHAIN_TEMPERATURE_LOGGED', entityType: 'pharmacy_temperature_log',
      entityId: log.id,
      metadata: {
        unitCode: unit.code, warehouseId: unit.warehouseId, temperatureC,
        minimumTemperatureC: min, maximumTemperatureC: max,
        status: log.status, quarantinedBatchCount,
      },
      ip: requestIp(req),
    }, tx);
    if (excursion && unit.status !== COLD_CHAIN_STATUS.EXCURSION) {
      const users = await tx.user.findMany({
        where: {
          companyId: String(companyId),
          isActive: true,
          role: { in: ['admin', 'owner', 'manager', 'store_manager'] },
        },
        select: { id: true },
        take: 200,
      });
      const recipients = new Set([String(userId), ...users.map((user) => String(user.id))]);
      await tx.notification.createMany({
        data: [...recipients].map((recipientId) => ({
          id: generateObjectId(),
          companyId: String(companyId),
          userId: recipientId,
          type: 'pharmacy_cold_chain_excursion',
          title: `Cold storage temperature excursion: ${unit.code}`,
          message: `A reading of ${temperatureC} °C is outside the configured ${min}–${max} °C range. ${quarantinedBatchCount} batch(es) were quarantined. Review the cold-chain record before releasing stock.`,
          severity: 'critical',
          link: '/pos/admin/pharmacy-setup',
          metadata: { storageUnitId: unit.id, unitCode: unit.code, warehouseId: unit.warehouseId, temperatureLogId: log.id, quarantinedBatchCount },
        })),
      });
    }
    return { log, unit: updated, quarantinedBatchCount };
  });
}

async function resolveTemperatureExcursion({ client = defaultPrisma, companyId, userId, req, unitId, reason }) {
  const resolutionReason = cleanText(reason, 500);
  if (resolutionReason.length < 15) {
    throw coldChainError(422, 'PHARMACY_COLD_CHAIN_RESOLUTION_REASON_REQUIRED', 'Document at least 15 characters explaining the stock assessment before release.');
  }
  return client.$transaction(async (tx) => {
    const locked = await tx.$queryRawUnsafe(
      'SELECT id FROM pharmacy_cold_storage_units WHERE company_id = $1 AND id = $2 FOR UPDATE',
      String(companyId), String(unitId),
    );
    if (!locked.length) throw coldChainError(404, 'PHARMACY_COLD_CHAIN_UNIT_NOT_FOUND', 'Cold storage unit not found.');
    const unit = await tx.pharmacyColdStorageUnit.findFirst({
      where: { id: String(unitId), companyId: String(companyId) },
    });
    if (!unit || unit.status !== COLD_CHAIN_STATUS.REVIEW || !unit.lastLoggedAt || !unit.lastExcursionAt) {
      throw coldChainError(409, 'PHARMACY_COLD_CHAIN_REVIEW_REQUIRED', 'Log an in-range temperature after the excursion before reviewing stock for release.');
    }
    if (new Date(unit.lastLoggedAt) <= new Date(unit.lastExcursionAt)
      || Number(unit.lastTemperatureC) < Number(unit.minimumTemperatureC)
      || Number(unit.lastTemperatureC) > Number(unit.maximumTemperatureC)) {
      throw coldChainError(409, 'PHARMACY_COLD_CHAIN_REVIEW_REQUIRED', 'The latest temperature must be in range and recorded after the excursion.');
    }
    const released = await tx.$queryRawUnsafe(
      `UPDATE stock_batches AS sb
          SET is_quarantined = FALSE,
              quarantine_reason = NULL,
              updated_at = CURRENT_TIMESTAMP
         FROM products AS p
        WHERE p.id = sb.product_id
          AND p.company_id = sb.company_id
          AND sb.company_id = $1
          AND sb.warehouse_id = $2
          AND sb.is_quarantined = TRUE
          AND sb.quarantine_reason = 'temperature_excursion'
          AND sb.recall_status = 'active'
          AND p.custom_fields #>> '{pharmacy,coldChain}' = 'true'
          AND upper(COALESCE(p.custom_fields #>> '{pharmacy,coldChainStorageUnitCode}', '')) = upper($3)
        RETURNING sb.id`,
      String(companyId), String(unit.warehouseId), unit.code,
    );
    const now = new Date();
    const updated = await tx.pharmacyColdStorageUnit.update({
      where: { id: unit.id },
      data: {
        status: COLD_CHAIN_STATUS.NORMAL,
        lastResolutionAt: now,
        lastResolutionById: String(userId),
        lastResolutionReason: resolutionReason,
        updatedById: String(userId),
      },
    });
    await writePosAuditLog({
      companyId: String(companyId), userId: String(userId),
      event: 'PHARMACY_COLD_CHAIN_QUARANTINE_RELEASED', entityType: 'pharmacy_cold_storage_unit',
      entityId: unit.id,
      metadata: { unitCode: unit.code, warehouseId: unit.warehouseId, releasedBatchCount: released.length, resolutionReason },
      ip: requestIp(req),
    }, tx);
    return { unit: updated, releasedBatchCount: released.length };
  });
}

async function assertColdChainSaleable(client, { companyId, warehouseId, product }) {
  const pharmacy = product?.customFields?.pharmacy;
  if (!pharmacy || pharmacy.coldChain !== true) return null;
  const code = unitCode(pharmacy.coldChainStorageUnitCode);
  if (!code) throw coldChainError(409, 'PHARMACY_COLD_CHAIN_UNIT_REQUIRED', `${product.name || 'This medicine'} needs a monitored cold storage unit before sale.`);
  // Keep sale validation and stock deduction serialized against excursion logs.
  // If an excursion is already being recorded, checkout waits for its quarantine
  // transaction and then sees the blocked state; if checkout holds this lock
  // first, the excursion is recorded after that sale has committed.
  await client.$queryRawUnsafe(
    'SELECT id FROM pharmacy_cold_storage_units WHERE company_id = $1 AND warehouse_id = $2 AND code = $3 AND is_active = TRUE FOR SHARE',
    String(companyId), String(warehouseId), code,
  );
  const unit = await client.pharmacyColdStorageUnit.findFirst({
    where: {
      companyId: String(companyId),
      warehouseId: String(warehouseId),
      code,
      isActive: true,
    },
    select: {
      id: true,
      code: true,
      status: true,
      minimumTemperatureC: true,
      maximumTemperatureC: true,
      maximumLogIntervalMinutes: true,
      lastTemperatureC: true,
      lastLoggedAt: true,
    },
  });
  if (!unit) throw coldChainError(409, 'PHARMACY_COLD_CHAIN_UNIT_NOT_CONFIGURED', `${product.name || 'This medicine'} is assigned to cold storage unit ${code}, which is not configured at this warehouse.`);
  if (unit.status !== COLD_CHAIN_STATUS.NORMAL || !unit.lastLoggedAt || unit.lastTemperatureC == null) {
    throw coldChainError(409, 'PHARMACY_COLD_CHAIN_SALE_BLOCKED', `Sale is blocked for ${product.name || 'this medicine'} until cold storage unit ${code} has an in-range reading and any excursion is reviewed.`);
  }
  const ageMs = Date.now() - new Date(unit.lastLoggedAt).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > Number(unit.maximumLogIntervalMinutes) * 60_000) {
    throw coldChainError(409, 'PHARMACY_COLD_CHAIN_READING_STALE', `Record a current temperature for cold storage unit ${code} before selling ${product.name || 'this medicine'}.`);
  }
  const temperature = Number(unit.lastTemperatureC);
  if (temperature < Number(unit.minimumTemperatureC) || temperature > Number(unit.maximumTemperatureC)) {
    throw coldChainError(409, 'PHARMACY_COLD_CHAIN_SALE_BLOCKED', `Sale is blocked because the latest reading for cold storage unit ${code} is outside its safe range.`);
  }
  return unit;
}

module.exports = {
  COLD_CHAIN_STATUS,
  assertColdChainSaleable,
  coldChainError,
  createColdStorageUnit,
  listColdStorageUnits,
  recordTemperatureReading,
  resolveTemperatureExcursion,
  updateColdStorageUnit,
  validateUnitInput,
};
