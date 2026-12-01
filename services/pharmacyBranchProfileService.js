'use strict';

const { generateObjectId } = require('../utils/objectId');

function failure(message, code, status = 400) {
  return Object.assign(new Error(message), { code, status, statusCode: status });
}

function dateValue(value) {
  if (!value) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw failure('License expiry must be a valid date.', 'PHARMACY_BRANCH_LICENSE_EXPIRY_INVALID');
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw failure('License expiry must be a valid date.', 'PHARMACY_BRANCH_LICENSE_EXPIRY_INVALID');
  }
  return date;
}

function text(value, name, maximum = 120) {
  const normalized = String(value ?? '').trim();
  if (normalized.length > maximum || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw failure(`${name} must be no more than ${maximum} characters.`, 'PHARMACY_BRANCH_PROFILE_FIELD_INVALID');
  }
  return normalized;
}

function serialize(profile, branch) {
  return {
    id: profile?.id || null,
    branchId: branch.id,
    branchName: branch.name,
    branchCode: branch.code,
    pharmacyLicenseNumber: profile?.pharmacyLicenseNumber || '',
    licenseIssuer: profile?.licenseIssuer || '',
    licenseExpiry: profile?.licenseExpiry ? new Date(profile.licenseExpiry).toISOString().slice(0, 10) : null,
    premisesPermit: profile?.premisesPermit || '',
    responsiblePharmacistName: profile?.responsiblePharmacistName || '',
    responsiblePharmacistId: profile?.responsiblePharmacistId || '',
    controlledMedicineAuthorized: Boolean(profile?.controlledMedicineAuthorized),
    insurerProviderIds: profile?.insurerProviderIds || [],
    priceListId: profile?.priceListId || null,
    reviewStatus: profile?.reviewStatus || 'draft',
    updatedAt: profile?.updatedAt || null,
  };
}

async function listBranchProfiles(client, companyId) {
  const [registers, profiles, providers, priceLists] = await Promise.all([
    client.posRegister.findMany({
      where: { companyId, systemTillType: 'pharmacy', branchId: { not: null } },
      select: { branchId: true },
    }),
    client.pharmacyBranchProfile.findMany({ where: { companyId } }),
    client.pharmacyInsuranceProvider.findMany({
      where: { companyId, isActive: true },
      select: { id: true, code: true, name: true },
      orderBy: { name: 'asc' },
    }),
    client.priceList.findMany({
      where: { companyId, isActive: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
  ]);
  const branchIds = [...new Set(registers.map((register) => String(register.branchId || '')).filter(Boolean))];
  const warehouses = branchIds.length
    ? await client.warehouse.findMany({
      where: { companyId, isActive: true, id: { in: branchIds } },
      select: { id: true, name: true, code: true },
      orderBy: { name: 'asc' },
    })
    : [];
  const profilesByBranch = new Map(profiles.map((profile) => [String(profile.branchId), profile]));
  return {
    branches: warehouses.map((branch) => serialize(profilesByBranch.get(String(branch.id)), branch)),
    providers,
    priceLists,
  };
}

async function saveBranchProfile(client, { companyId, branchId, userId, input }) {
  const branch = await client.warehouse.findFirst({
    where: { id: branchId, companyId, isActive: true },
    select: { id: true, name: true, code: true },
  });
  if (!branch) throw failure('Select an active branch owned by this company.', 'PHARMACY_BRANCH_NOT_FOUND', 404);

  const licenseExpiry = dateValue(input?.licenseExpiry);
  const providerIds = Array.isArray(input?.insurerProviderIds)
    ? [...new Set(input.insurerProviderIds.map((value) => String(value || '').trim()).filter(Boolean))]
    : [];
  if (providerIds.some((id) => !/^[a-f\d]{24}$/i.test(id))) {
    throw failure('One or more insurer selections are invalid.', 'PHARMACY_BRANCH_INSURER_INVALID');
  }
  if (providerIds.length) {
    const matchingProviders = await client.pharmacyInsuranceProvider.count({ where: { companyId, id: { in: providerIds }, isActive: true } });
    if (matchingProviders !== providerIds.length) {
      throw failure('Insurer contracts must reference active providers belonging to this company.', 'PHARMACY_BRANCH_INSURER_INVALID');
    }
  }

  const responsiblePharmacistId = String(input?.responsiblePharmacistId || '').trim() || null;
  let responsiblePharmacistName = text(input?.responsiblePharmacistName, 'Responsible pharmacist name');
  if (responsiblePharmacistId) {
    const pharmacist = await client.pharmacyRegisteredPharmacist.findFirst({
      where: {
        companyId,
        userId: responsiblePharmacistId,
        verifiedAt: { not: null },
        licenseExpiresAt: { gte: new Date() },
      },
      select: { user: { select: { name: true } } },
    });
    if (!pharmacist) throw failure('The branch pharmacist must have a verified, unexpired registration.', 'PHARMACY_BRANCH_PHARMACIST_INVALID');
    responsiblePharmacistName ||= pharmacist.user?.name || '';
  }

  const priceListId = String(input?.priceListId || '').trim() || null;
  if (priceListId) {
    const priceList = await client.priceList.findFirst({ where: { id: priceListId, companyId, isActive: true }, select: { id: true } });
    if (!priceList) throw failure('The selected price list is inactive or belongs to another company.', 'PHARMACY_BRANCH_PRICE_LIST_INVALID');
  }

  const payload = {
    pharmacyLicenseNumber: text(input?.pharmacyLicenseNumber, 'Pharmacy license number', 80),
    licenseIssuer: text(input?.licenseIssuer, 'License issuer'),
    licenseExpiry,
    premisesPermit: text(input?.premisesPermit, 'Premises permit'),
    responsiblePharmacistName,
    responsiblePharmacistId,
    controlledMedicineAuthorized: input?.controlledMedicineAuthorized === true,
    insurerProviderIds: providerIds,
    priceListId,
    reviewStatus: ['draft', 'prepared', 'approved'].includes(input?.reviewStatus) ? input.reviewStatus : 'draft',
    updatedById: userId || null,
  };
  const existing = await client.pharmacyBranchProfile.findUnique({
    where: { companyId_branchId: { companyId, branchId } },
    select: { id: true },
  });
  const profile = existing
    ? await client.pharmacyBranchProfile.update({ where: { id: existing.id }, data: payload })
    : await client.pharmacyBranchProfile.create({ data: { id: generateObjectId(), companyId, branchId, ...payload } });
  return serialize(profile, branch);
}

async function getEffectiveBranchProfile(client, companyId, branchId) {
  if (!branchId) return null;
  return client.pharmacyBranchProfile.findUnique({
    where: { companyId_branchId: { companyId, branchId } },
    select: {
      branchId: true,
      insurerProviderIds: true,
      priceListId: true,
      responsiblePharmacistId: true,
      responsiblePharmacistName: true,
      licenseExpiry: true,
      reviewStatus: true,
      controlledMedicineAuthorized: true,
    },
  });
}

async function assertBranchInsurerAllowed(client, companyId, branchId, providerId) {
  if (!branchId) return;
  const profile = await getEffectiveBranchProfile(client, companyId, branchId);
  // Tenants without a branch profile keep their existing company-wide insurer setup.
  if (!profile) return;
  if (!profile.insurerProviderIds.includes(String(providerId))) {
    throw failure('This insurer is not contracted for the active Pharmacy branch.', 'PHARMACY_BRANCH_INSURER_NOT_CONFIGURED', 409);
  }
}

async function controlledMedicineAuthorized(client, companyId, branchId, companyDefault = false) {
  const profile = await getEffectiveBranchProfile(client, companyId, branchId);
  return profile ? profile.controlledMedicineAuthorized === true : companyDefault === true;
}

module.exports = { listBranchProfiles, saveBranchProfile, getEffectiveBranchProfile, assertBranchInsurerAllowed, controlledMedicineAuthorized };
