'use strict';

const {
  getControlledLedgerData,
  recordControlledDispenseEntries,
  recordControlledStockMovement,
} = require('../services/pharmacyControlledLedgerService');

function ledgerTx({ onHand = 10, latest = null } = {}) {
  const rows = latest ? [latest] : [];
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    stockLevel: {
      findUnique: jest.fn().mockResolvedValue({ qtyOnHand: onHand }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    pharmacyControlledLedgerEntry: {
      findFirst: jest.fn(async () => rows.at(-1) || null),
      create: jest.fn(async ({ data, include }) => {
        const row = { ...data, createdAt: new Date('2026-11-30T10:00:00.000Z') };
        rows.push(row);
        return include ? { ...row, product: { name: 'Morphine', unit: 'tablet' } } : row;
      }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    product: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'product-1', name: 'Morphine', unit: 'tablet',
        customFields: { pharmacy: { prescriptionStatus: 'RESTRICTED' } },
      }),
    },
    warehouse: { findFirst: jest.fn().mockResolvedValue({ id: 'warehouse-1' }) },
    stockBatch: { findFirst: jest.fn().mockResolvedValue({ id: 'batch-1', qtyOnHand: 10 }) },
  };
  return { tx, rows };
}

describe('pharmacy controlled substances ledger', () => {
  test('records a running balance with patient and prescriber details on each controlled dispense', async () => {
    const { tx, rows } = ledgerTx({ onHand: 10 });
    await recordControlledDispenseEntries(tx, {
      companyId: 'company-1', registerId: 'register-1', warehouseId: 'warehouse-1',
      userId: 'pharmacist-2', dispenseId: 'dispense-1', controlledReference: 'CTRL-1',
      prescription: {
        id: 'prescription-1', prescriptionNumber: 'RX-1',
        prescriberName: 'Dr Example', prescriberLicense: 'LIC-1',
        patient: { fullName: 'Patient Example', patientCode: 'PAT-1' },
      },
      dispenseLines: [{
        dispenseLineId: 'dispense-line-1', productId: 'product-1', productName: 'Morphine',
        prescriptionLineId: 'prescription-line-1', quantity: 2, controlled: true,
      }],
    });

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ movementType: 'OPENING', quantity: 10, balanceAfter: 10 });
    expect(rows[1]).toMatchObject({
      movementType: 'DISPENSE', quantity: -2, balanceAfter: 8,
      patientName: 'Patient Example', patientCode: 'PAT-1',
      prescriptionNumber: 'RX-1', prescriberName: 'Dr Example', prescriberLicense: 'LIC-1',
      controlledReference: 'CTRL-1', recordedById: 'pharmacist-2',
    });
  });

  test('blocks a controlled dispense that would make the ledger negative', async () => {
    const { tx, rows } = ledgerTx({ onHand: 1 });
    await expect(recordControlledDispenseEntries(tx, {
      companyId: 'company-1', registerId: 'register-1', warehouseId: 'warehouse-1',
      userId: 'pharmacist-2', dispenseId: 'dispense-1',
      prescription: { id: 'rx-1', patient: {} },
      dispenseLines: [{ dispenseLineId: 'line-1', productId: 'product-1', quantity: 2, controlled: true }],
    })).rejects.toMatchObject({ code: 'PHARMACY_CONTROLLED_LEDGER_INSUFFICIENT' });
    expect(rows).toHaveLength(1);
  });

  test('accepts recorded receipts only when the stock is present in the selected warehouse', async () => {
    const { tx } = ledgerTx({ onHand: 6, latest: { balanceAfter: 5, id: 'opening-1' } });
    const client = { $transaction: (callback) => callback(tx) };
    await expect(recordControlledStockMovement({
      client, companyId: 'company-1', registerId: 'register-1', userId: 'pharmacist-2',
      productId: 'product-1', warehouseId: 'warehouse-1', movementType: 'RECEIPT',
      quantity: 2, reason: 'GRN receipt', batchNo: 'LOT-1',
    })).rejects.toMatchObject({ code: 'PHARMACY_CONTROLLED_STOCK_NOT_RECEIVED' });
    expect(tx.pharmacyControlledLedgerEntry.create).not.toHaveBeenCalled();
  });
});
