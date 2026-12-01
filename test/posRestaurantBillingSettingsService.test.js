'use strict';

jest.mock('../lib/prisma', () => ({ prisma: {} }));
jest.mock('../services/moduleEntitlementService', () => ({
  hasModule: jest.fn().mockResolvedValue(true),
}));

const {
  normalizeSettings,
  assertFiscalTreatmentApproved,
  isFiscalGateOpen,
  FISCAL_TREATMENT_BLOCK_MESSAGE,
  saveSettings,
} = require('../services/posRestaurantBillingSettingsService');
const moduleEntitlementService = require('../services/moduleEntitlementService');

describe('Restaurant billing settings for cash tips', () => {
  test('defaults tips to disabled and assigns the check-closing waiter by default', () => {
    expect(normalizeSettings({})).toMatchObject({
      tipsEnabled: false,
      tipAttribution: 'closing_waiter',
      largeTipConfirmationPct: 100,
    });
  });

  test('accepts table-waiter attribution and a bounded large-tip threshold', () => {
    expect(normalizeSettings({
      tipsEnabled: true,
      tipAttribution: 'table_waiter',
      largeTipConfirmationPct: 150,
    })).toMatchObject({
      tipsEnabled: true,
      tipAttribution: 'table_waiter',
      largeTipConfirmationPct: 150,
    });
  });

  test.each([
    { tipAttribution: 'anyone' },
    { largeTipConfirmationPct: 0 },
    { largeTipConfirmationPct: 1001 },
  ])('rejects invalid tip settings: %j', (settings) => {
    expect(() => normalizeSettings(settings)).toThrow(expect.objectContaining({
      code: 'RESTAURANT_BILLING_SETTINGS_INVALID',
    }));
  });

  test.each([
    { tipsEnabled: true, serviceChargeMode: 'off' },
    { tipsEnabled: false, serviceChargeMode: 'income' },
    { tipsEnabled: false, serviceChargeMode: 'pass-through' },
  ])('blocks fiscal treatments for EBM-enabled tenants: %j', (settings) => {
    expect(() => assertFiscalTreatmentApproved(settings)).toThrow(expect.objectContaining({
      code: 'RESTAURANT_FISCAL_TREATMENT_UNAPPROVED',
      statusCode: 409,
      message: FISCAL_TREATMENT_BLOCK_MESSAGE,
    }));
  });

  test('opens the billing feature gate for a tenant without EBM', async () => {
    moduleEntitlementService.hasModule.mockResolvedValueOnce(false);
    await expect(isFiscalGateOpen('a'.repeat(24))).resolves.toBe(true);
    expect(moduleEntitlementService.hasModule).toHaveBeenCalledWith(
      'a'.repeat(24),
      'fiscal.ebm',
      { useCache: false },
    );
    expect(() => assertFiscalTreatmentApproved({ tipsEnabled: true, serviceChargeMode: 'off' }, true))
      .not.toThrow();
  });

  test('allows the safe disabled settings while approval is pending', () => {
    expect(() => assertFiscalTreatmentApproved({
      tipsEnabled: false,
      serviceChargeMode: 'off',
    })).not.toThrow();
  });

  test.each([
    { tipsEnabled: true },
    {
      serviceChargeMode: 'income',
      serviceChargeRatePct: 10,
      serviceChargeTaxable: false,
      serviceChargeTaxRateId: 'c'.repeat(24),
    },
  ])('refuses to save unapproved fiscal settings: %j', async (settings) => {
    await expect(saveSettings('a'.repeat(24), 'b'.repeat(24), settings))
      .rejects.toMatchObject({
        code: 'RESTAURANT_FISCAL_TREATMENT_UNAPPROVED',
        statusCode: 409,
      });
  });
});
