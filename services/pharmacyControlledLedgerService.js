'use strict';

const { generateObjectId } = require('../utils/objectId');

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

function quantity(value, { allowNegative = false } = {}) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > Number.MAX_SAFE_INTEGER
    || (!allowNegative && parsed <= 0) || (allowNegative && parsed === 0)) return null;
  return Math.round(parsed * 10000) / 10000;
}

function controlledMedicine(product) {
  const pharmacy = product?.customFields?.pharmacy;
  return Boolean(pharmacy && (
    pharmacy.restrictedStatus === true
    || String(pharmacy.prescriptionStatus || '').trim().toUpperCase() === 'RESTRICTED'
  ));
}

async function lockScope(tx, companyId, warehouseId, productId) {
  const key = `pharmacy-controlled:${companyId}:${warehouseId}:${productId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}

async function latestEntry(tx, companyId, warehouseId, productId) {
  return tx.pharmacyControlledLedgerEntry.findFirst({
    where: { companyId, warehouseId, productId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
}

async function stockLevel(tx, companyId, warehouseId, productId) {
  return tx.stockLevel.findUnique({
    where: { companyId_productId_warehouseId: { companyId, productId, warehouseId } },
    select: { qtyOnHand: true },
  });
}

async function ensureOpeningBalance(tx, {
  companyId, warehouseId, productId, registerId, recordedById, occurredAt,
}) {
  let current = await latestEntry(tx, companyId, warehouseId, productId);
  if (current) return current;
  const level = await stockLevel(tx, companyId, warehouseId, productId);
  const opening = Number(level?.qtyOnHand || 0);
  if (opening > 0) {
    current = await tx.pharmacyControlledLedgerEntry.create({
      data: {
        id: generateObjectId(), companyId, registerId: registerId || null,
        warehouseId, productId, movementType: 'OPENING',
        quantity: opening, balanceAfter: opening,
        reason: 'Opening controlled stock captured when the ledger was initialized.',
        recordedById: recordedById || null, occurredAt,
      },
    });
  }
  return current;
}

async function recordControlledDispenseEntries(tx, {
  companyId, registerId, warehouseId, userId, dispenseId,
  prescription, dispenseLines, controlledReference, occurredAt = new Date(),
}) {
  const controlledLines = (dispenseLines || []).filter((line) => line.controlled);
  if (!controlledLines.length) return;
  if (!warehouseId) {
    throw fail(422, 'PHARMACY_CONTROLLED_WAREHOUSE_REQUIRED', 'Choose the dispensing warehouse for the controlled-medicine ledger.');
  }
  for (const line of controlledLines) {
    const productId = String(line.productId || '');
    const amount = quantity(line.quantity);
    if (!productId || amount === null) {
      throw fail(422, 'PHARMACY_CONTROLLED_LEDGER_LINE_INVALID', 'A controlled dispense needs a medicine and a positive quantity.');
    }
    await lockScope(tx, companyId, warehouseId, productId);
    const opening = await ensureOpeningBalance(tx, {
      companyId, warehouseId, productId, registerId, recordedById: userId, occurredAt,
    });
    const previous = opening?.balanceAfter ?? 0;
    const balanceAfter = Number(previous) - amount;
    if (balanceAfter < -0.00005) {
      throw fail(409, 'PHARMACY_CONTROLLED_LEDGER_INSUFFICIENT', `The controlled ledger balance for ${line.productName || 'this medicine'} is too low. Record the verified opening stock or receipt before dispensing.`);
    }
    const sourceKey = `${dispenseId}:${line.dispenseLineId}`.slice(0, 100);
    await tx.pharmacyControlledLedgerEntry.create({
      data: {
        id: generateObjectId(), companyId, registerId, warehouseId, productId,
        movementType: 'DISPENSE', quantity: -amount, balanceAfter: Math.max(0, balanceAfter),
        sourceKey, prescriptionId: String(prescription.id),
        prescriptionNumber: prescription.prescriptionNumber || null,
        prescriptionLineId: String(line.prescriptionLineId),
        patientName: prescription.patient?.fullName || null,
        patientCode: prescription.patient?.patientCode || null,
        prescriberName: prescription.prescriberName || null,
        prescriberLicense: prescription.prescriberLicense || null,
        controlledReference: controlledReference || null,
        batchNo: line.batchNo || null,
        reason: `Dispensed ${line.quantity} ${line.productName || 'controlled medicine'} against prescription ${prescription.prescriptionNumber || prescription.id}.`,
        recordedById: userId, occurredAt,
      },
    });
  }
}

async function recordControlledStockMovement({
  client, companyId, registerId, userId, productId, warehouseId,
  movementType, quantity: inputQuantity, reason, batchNo,
}) {
  const type = String(movementType || '').trim().toUpperCase();
  const delta = quantity(inputQuantity, { allowNegative: type === 'ADJUSTMENT' });
  if (!['OPENING', 'RECEIPT', 'ADJUSTMENT'].includes(type) || delta === null) {
    throw fail(422, 'PHARMACY_CONTROLLED_MOVEMENT_INVALID', 'Choose an opening balance, receipt, or non-zero adjustment with a valid quantity.');
  }
  const note = String(reason || '').normalize('NFKC').trim();
  if (note.length < 3 || note.length > 500) {
    throw fail(422, 'PHARMACY_CONTROLLED_MOVEMENT_REASON_REQUIRED', 'Enter a reason between 3 and 500 characters.');
  }
  if (!companyId || !warehouseId || !productId || !userId) {
    throw fail(422, 'PHARMACY_CONTROLLED_MOVEMENT_CONTEXT_INVALID', 'A medicine, warehouse, and signed-in pharmacist are required.');
  }
  if (type !== 'ADJUSTMENT' && delta < 0) {
    throw fail(422, 'PHARMACY_CONTROLLED_MOVEMENT_INVALID', 'Opening balances and receipts must be positive quantities.');
  }

  return client.$transaction(async (tx) => {
    const [product, warehouse] = await Promise.all([
      tx.product.findFirst({
        where: { id: productId, companyId, isActive: true, isArchived: false },
        select: { id: true, name: true, unit: true, customFields: true },
      }),
      tx.warehouse.findFirst({ where: { id: warehouseId, companyId, isActive: true }, select: { id: true } }),
    ]);
    if (!product || !controlledMedicine(product)) {
      throw fail(422, 'PHARMACY_CONTROLLED_PRODUCT_REQUIRED', 'Select an active Pharmacy product classified as restricted/controlled.');
    }
    if (!warehouse) throw fail(404, 'PHARMACY_CONTROLLED_WAREHOUSE_NOT_FOUND', 'The selected warehouse is not available for this tenant.');
    await lockScope(tx, companyId, warehouseId, productId);
    const [previous, level] = await Promise.all([
      latestEntry(tx, companyId, warehouseId, productId),
      stockLevel(tx, companyId, warehouseId, productId),
    ]);
    if (type === 'OPENING' && previous) {
      throw fail(409, 'PHARMACY_CONTROLLED_OPENING_ALREADY_RECORDED', 'An opening balance already exists for this medicine and warehouse. Use a receipt or adjustment.');
    }
    const previousBalance = Number(previous?.balanceAfter || 0);
    const balanceAfter = previousBalance + delta;
    if (balanceAfter < -0.00005) {
      throw fail(409, 'PHARMACY_CONTROLLED_LEDGER_INSUFFICIENT', 'This adjustment would make the controlled stock balance negative.');
    }
    if (delta > 0 && balanceAfter - previousBalance > Number(level?.qtyOnHand || 0) - previousBalance + 0.00005) {
      throw fail(409, 'PHARMACY_CONTROLLED_STOCK_NOT_RECEIVED', 'Record a receipt only after the matching quantity is present in this warehouse stock.');
    }
    if (batchNo && tx.stockBatch) {
      const batch = await tx.stockBatch.findFirst({
        where: { companyId, warehouseId, productId, batchNo: String(batchNo).trim(), isQuarantined: false },
        select: { id: true, qtyOnHand: true },
      });
      if (!batch) throw fail(422, 'PHARMACY_CONTROLLED_BATCH_NOT_FOUND', 'The batch number is not an available stock batch for this medicine and warehouse.');
    }
    if (type === 'OPENING' && delta > Number(level?.qtyOnHand || 0) + 0.00005) {
      throw fail(409, 'PHARMACY_CONTROLLED_STOCK_NOT_RECEIVED', 'Opening balance cannot exceed the on-hand quantity in this warehouse.');
    }
    return tx.pharmacyControlledLedgerEntry.create({
      data: {
        id: generateObjectId(), companyId, registerId: registerId || null,
        warehouseId, productId, movementType: type,
        quantity: delta, balanceAfter: Math.max(0, balanceAfter),
        batchNo: batchNo ? String(batchNo).trim().slice(0, 120) : null,
        reason: note, recordedById: userId,
      },
      include: { product: { select: { name: true, unit: true } } },
    });
  });
}

async function getControlledLedgerData(companyId, client) {
  const [entries, levels] = await Promise.all([
    client.pharmacyControlledLedgerEntry.findMany({
      where: { companyId },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: 500,
      include: {
        product: { select: { name: true, unit: true } },
      },
    }),
    client.stockLevel.findMany({
      where: { companyId, qtyOnHand: { gt: 0 } },
      include: {
        product: { select: { id: true, name: true, unit: true, customFields: true } },
        warehouse: { select: { id: true, name: true } },
      },
      orderBy: [{ warehouseId: 'asc' }, { productId: 'asc' }],
    }),
  ]);
  const stockOptions = levels
    .filter((level) => controlledMedicine(level.product))
    .map((level) => ({
      productId: level.productId,
      productName: level.product.name,
      unit: level.product.unit || 'unit',
      warehouseId: level.warehouseId,
      warehouseName: level.warehouse?.name || 'Warehouse',
      onHand: Number(level.qtyOnHand || 0),
    }));
  return { entries, stockOptions };
}

module.exports = {
  controlledMedicine,
  getControlledLedgerData,
  recordControlledDispenseEntries,
  recordControlledStockMovement,
};
