'use strict';

jest.mock('../lib/prisma', () => ({
  prisma: {
    $transaction: jest.fn(),
    restaurantBill: { findFirst: jest.fn() },
    restaurantBillingSettings: { findUnique: jest.fn() },
  },
}));
jest.mock('../services/posRestaurantBillingSettingsService', () => ({
  isFiscalGateOpen: jest.fn().mockResolvedValue(false),
  assertFiscalTreatmentApproved: jest.fn((settings, fiscalGateOpen = false) => {
    if (!fiscalGateOpen && (settings?.tipsEnabled === true || settings?.serviceChargeMode !== 'off')) {
      throw Object.assign(new Error('Fiscal treatment is unapproved.'), {
        code: 'RESTAURANT_FISCAL_TREATMENT_UNAPPROVED',
        statusCode: 409,
      });
    }
  }),
}));

const { prisma } = require('../lib/prisma');
const tipService = require('../services/posRestaurantTipService');
const billingSettingsService = require('../services/posRestaurantBillingSettingsService');
const { normalizeCaptureInput } = tipService;

describe('Restaurant cash-tip capture input', () => {
  test('keeps only the cash tender excess separate from the bill payment', () => {
    expect(normalizeCaptureInput({
      captureMode: 'keep_change',
      cashTendered: 1000,
      tipMethod: 'CASH',
    }, 850)).toEqual({
      amount: 150,
      captureMode: 'keep_change',
      tenderedAmount: 1000,
    });
  });

  test.each(['CARD', 'MTN_MOMO', 'AIRTEL_MONEY'])(
    'rejects %s tips instead of adding them to the bill tender',
    (tipMethod) => {
      expect(() => normalizeCaptureInput({
        amount: 100,
        tipMethod,
      }, 850)).toThrow(expect.objectContaining({
        code: 'RESTAURANT_TIP_CASH_ONLY',
      }));
    },
  );

  test('rejects zero, fractional, and over-range cash tips', () => {
    for (const amount of [0, 1.5, 2147483648]) {
      expect(() => normalizeCaptureInput({ amount }, 850)).toThrow(
        expect.objectContaining({ code: 'RESTAURANT_TIP_AMOUNT_INVALID' }),
      );
    }
  });

  test('rejects keep-change amounts that do not exceed the bill total', () => {
    expect(() => normalizeCaptureInput({
      captureMode: 'keep_change',
      cashTendered: 850,
    }, 850)).toThrow(expect.objectContaining({
      code: 'RESTAURANT_TIP_AMOUNT_INVALID',
    }));
  });

  test('hides cash-tip capture when its fiscal receipt treatment is unapproved', async () => {
    prisma.restaurantBillingSettings.findUnique.mockResolvedValue({
      tipsEnabled: true,
      largeTipConfirmationPct: 100,
    });

    await expect(tipService.getCaptureSettings({
      posAuthContext: {
        company: { id: 'a'.repeat(24) },
        session: { userId: 'b'.repeat(24) },
        register: { id: 'c'.repeat(24) },
      },
    })).resolves.toEqual({
      tipsEnabled: false,
      largeTipConfirmationPct: 100,
    });
  });

  test('exposes cash-tip capture for a tenant without EBM when tips are enabled', async () => {
    billingSettingsService.isFiscalGateOpen.mockResolvedValueOnce(true);
    prisma.restaurantBillingSettings.findUnique.mockResolvedValueOnce({
      tipsEnabled: true,
      largeTipConfirmationPct: 125,
    });

    await expect(tipService.getCaptureSettings({
      posAuthContext: {
        company: { id: 'a'.repeat(24) },
        session: { userId: 'b'.repeat(24) },
        register: { id: 'c'.repeat(24) },
      },
    })).resolves.toEqual({
      tipsEnabled: true,
      largeTipConfirmationPct: 125,
    });
  });

  test('rejects a cash-tip capture even when legacy settings enable tips', async () => {
    const companyId = 'a'.repeat(24);
    const billId = 'd'.repeat(24);
    prisma.restaurantBill.findFirst.mockResolvedValue({
      id: billId,
      status: 'paid',
      invoiceId: 'e'.repeat(24),
      orderId: 'f'.repeat(24),
      totalAmount: 500,
    });
    const transaction = {
      $queryRawUnsafe: jest.fn(),
      restaurantBillingSettings: {
        findUnique: jest.fn().mockResolvedValue({ tipsEnabled: true }),
      },
      restaurantTip: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    prisma.$transaction.mockImplementation((callback) => callback(transaction));

    await expect(tipService.captureCashTip({
      body: { amount: 50 },
      headers: { 'idempotency-key': 'cash-tip-gate-test-0001' },
      get(name) {
        return this.headers[String(name).toLowerCase()];
      },
      posAuthContext: {
        company: { id: companyId },
        session: { userId: 'b'.repeat(24), registerId: 'c'.repeat(24) },
        register: { id: 'c'.repeat(24) },
      },
    }, billId)).rejects.toMatchObject({
      code: 'RESTAURANT_FISCAL_TREATMENT_UNAPPROVED',
      statusCode: 409,
    });

    expect(transaction.restaurantBillingSettings.findUnique).toHaveBeenCalled();
  });
});
