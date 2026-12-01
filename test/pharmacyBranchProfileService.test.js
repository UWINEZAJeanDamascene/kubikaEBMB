'use strict';

const {
  listBranchProfiles,
  saveBranchProfile,
  getEffectiveBranchProfile,
  assertBranchInsurerAllowed,
} = require('../services/pharmacyBranchProfileService');

describe('pharmacyBranchProfileService', () => {
  test('lists only active stock branches assigned to Pharmacy registers in the same company', async () => {
    const client = {
      posRegister: { findMany: jest.fn().mockResolvedValue([{ branchId: '111111111111111111111111' }, { branchId: '111111111111111111111111' }, { branchId: null }]) },
      warehouse: { findMany: jest.fn().mockResolvedValue([{ id: '111111111111111111111111', name: 'Central', code: 'CEN' }]) },
      pharmacyBranchProfile: { findMany: jest.fn().mockResolvedValue([]) },
      pharmacyInsuranceProvider: { findMany: jest.fn().mockResolvedValue([{ id: '222222222222222222222222', code: 'INS', name: 'Insurer' }]) },
      priceList: { findMany: jest.fn().mockResolvedValue([{ id: '333333333333333333333333', name: 'Retail' }]) },
    };

    const result = await listBranchProfiles(client, 'company-1');

    expect(client.posRegister.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyId: 'company-1', systemTillType: 'pharmacy', branchId: { not: null } },
    }));
    expect(client.warehouse.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyId: 'company-1', isActive: true, id: { in: ['111111111111111111111111'] } },
    }));
    expect(result.branches).toEqual([expect.objectContaining({ branchId: '111111111111111111111111', branchName: 'Central', reviewStatus: 'draft' })]);
  });

  test('saves branch insurer and price-list assignments only after validating tenant ownership', async () => {
    const client = {
      warehouse: { findFirst: jest.fn().mockResolvedValue({ id: '111111111111111111111111', name: 'Central', code: 'CEN' }) },
      pharmacyInsuranceProvider: { count: jest.fn().mockResolvedValue(1) },
      pharmacyRegisteredPharmacist: { findFirst: jest.fn().mockResolvedValue({ user: { name: 'Pharmacist A' } }) },
      priceList: { findFirst: jest.fn().mockResolvedValue({ id: '333333333333333333333333' }) },
      pharmacyBranchProfile: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => ({ ...data, id: 'profile-1', updatedAt: new Date('2026-11-30T00:00:00Z') })),
      },
    };

    const profile = await saveBranchProfile(client, {
      companyId: 'company-1',
      branchId: '111111111111111111111111',
      userId: 'admin-1',
      input: {
        pharmacyLicenseNumber: 'LIC-1',
        licenseIssuer: 'Authority',
        licenseExpiry: '2027-12-31',
        responsiblePharmacistId: '444444444444444444444444',
        insurerProviderIds: ['222222222222222222222222'],
        priceListId: '333333333333333333333333',
        controlledMedicineAuthorized: true,
        reviewStatus: 'prepared',
      },
    });

    expect(client.pharmacyRegisteredPharmacist.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyId: 'company-1', userId: '444444444444444444444444', verifiedAt: { not: null } }),
    }));
    expect(client.priceList.findFirst).toHaveBeenCalledWith({
      where: { id: '333333333333333333333333', companyId: 'company-1', isActive: true }, select: { id: true },
    });
    expect(profile).toMatchObject({
      id: 'profile-1', branchId: '111111111111111111111111', responsiblePharmacistName: 'Pharmacist A',
      insurerProviderIds: ['222222222222222222222222'], priceListId: '333333333333333333333333', reviewStatus: 'prepared',
    });
  });

  test('blocks use of an insurer outside the active branch contract list', async () => {
    const client = { pharmacyBranchProfile: { findUnique: jest.fn().mockResolvedValue({ insurerProviderIds: ['222222222222222222222222'] }) } };
    await expect(assertBranchInsurerAllowed(client, 'company-1', '111111111111111111111111', '333333333333333333333333'))
      .rejects.toMatchObject({ code: 'PHARMACY_BRANCH_INSURER_NOT_CONFIGURED', statusCode: 409 });
    await expect(getEffectiveBranchProfile(client, 'company-1', '111111111111111111111111'))
      .resolves.toMatchObject({ insurerProviderIds: ['222222222222222222222222'] });
  });
});
