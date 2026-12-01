'use strict';

const { randomBytes } = require('crypto');
const { prisma } = require('../lib/prisma');
const { normalizeSettings } = require('../services/posPharmacySettingsService');
const { writePosAuditLog, requestIp } = require('../services/posAuditService');
const { FEATURE_REGISTRY, PHARMACY_PERMISSIONS, PHARMACY_ROLES } =
  require('../services/posPharmacyFeatureRegistry');
const {
  getPharmacyReport,
  normalizeReportRange,
} = require('../services/pharmacyReportsService');
const { generateObjectId } = require('../utils/objectId');
const { isRegisteredPharmacist } = require('../services/pharmacyProfessionalService');
const {
  getControlledLedgerData,
  recordControlledStockMovement,
} = require('../services/pharmacyControlledLedgerService');
const { listBranchProfiles, saveBranchProfile, getEffectiveBranchProfile, controlledMedicineAuthorized } = require('../services/pharmacyBranchProfileService');
const { exportPharmacyReport } = require('../services/pharmacyReportExportService');

const companyIdFor = (req) => String(req.company?._id || req.company?.id || req.user?.company?._id || req.user?.companyId || '');
const userIdFor = (req) => String(req.user?.id || req.user?._id || '');

function parseLicenseExpiry(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? null : parsed;
}

function pharmacyStaffWhere(companyId) {
  return {
    isActive: true,
    OR: [
      { companyId },
      { companyUsers: { some: { companyId, status: 'active' } } },
    ],
  };
}

function providerInput(value, { partial = false } = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const code = String(source.code ?? '').trim().toUpperCase();
  const name = String(source.name ?? '').trim();
  const email = String(source.email ?? '').trim();
  if ((!partial || source.code !== undefined) && !/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(code)) {
    throw Object.assign(new Error('Provider code must be 2–40 letters, numbers, dashes, or underscores.'), {
      status: 400,
      code: 'PHARMACY_INSURANCE_PROVIDER_CODE_INVALID',
    });
  }
  if ((!partial || source.name !== undefined)
    && (!name || name.length > 160 || /[\u0000-\u001f\u007f]/.test(name))) {
    throw Object.assign(new Error('Enter an insurer name up to 160 characters.'), {
      status: 400,
      code: 'PHARMACY_INSURANCE_PROVIDER_NAME_INVALID',
    });
  }
  if (email && (email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw Object.assign(new Error('Enter a valid insurer email address.'), {
      status: 400,
      code: 'PHARMACY_INSURANCE_PROVIDER_EMAIL_INVALID',
    });
  }
  const text = (field, max, allowNewlines = false) => {
    const raw = source[field];
    if (raw == null) return null;
    const result = String(raw).trim();
    const invalidControl = allowNewlines
      ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(result)
      : /[\u0000-\u001f\u007f]/.test(result);
    if (result.length > max || invalidControl) {
      throw Object.assign(new Error(`${field} must be no more than ${max} characters.`), {
        status: 400,
        code: 'PHARMACY_INSURANCE_PROVIDER_FIELD_INVALID',
      });
    }
    return result || null;
  };
  for (const field of ['requiresPreauthorization', 'enforceFormulary', 'isActive']) {
    if (source[field] !== undefined && typeof source[field] !== 'boolean') {
      throw Object.assign(new Error(`${field} must be a boolean value.`), {
        status: 400,
        code: 'PHARMACY_INSURANCE_PROVIDER_FIELD_INVALID',
      });
    }
  }
  return {
    ...(source.code !== undefined || !partial ? { code } : {}),
    ...(source.name !== undefined || !partial ? { name } : {}),
    ...(source.contactName !== undefined || !partial ? { contactName: text('contactName', 160) } : {}),
    ...(source.phone !== undefined || !partial ? { phone: text('phone', 40) } : {}),
    ...(source.email !== undefined || !partial ? { email: email || null } : {}),
    ...(source.submissionInstructions !== undefined || !partial
      ? { submissionInstructions: text('submissionInstructions', 1000, true) } : {}),
    ...(source.requiresPreauthorization !== undefined || !partial
      ? { requiresPreauthorization: source.requiresPreauthorization === true } : {}),
    ...(source.enforceFormulary !== undefined || !partial
      ? { enforceFormulary: source.enforceFormulary === true } : {}),
    ...(source.isActive !== undefined || !partial
      ? { isActive: source.isActive !== false } : {}),
  };
}

exports.getSettings = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    const row = await prisma.systemSettings.findUnique({
      where: { companyId },
      select: { posPharmacySettings: true },
    });
    return res.json({
      success: true,
      data: {
        settings: normalizeSettings(row?.posPharmacySettings),
        features: FEATURE_REGISTRY,
        permissions: PHARMACY_PERMISSIONS,
        roles: PHARMACY_ROLES,
        regulatoryStatus: 'not_verified',
      },
    });
  } catch (error) {
    return next(error);
  }
};

exports.updateSettings = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    if (!companyId) return res.status(400).json({ success: false, code: 'COMPANY_REQUIRED', message: 'A company is required.' });
    const settings = normalizeSettings(req.body?.settings);
    const row = await prisma.systemSettings.upsert({
      where: { companyId },
      create: {
        id: randomBytes(12).toString('hex'),
        companyId,
        posPharmacySettings: settings,
        lastUpdatedBy: String(req.user?.id || req.user?._id || ''),
      },
      update: {
        posPharmacySettings: settings,
        lastUpdatedBy: String(req.user?.id || req.user?._id || ''),
      },
      select: { posPharmacySettings: true },
    });
    await writePosAuditLog({
      companyId,
      registerId: null,
      userId: String(req.user?.id || req.user?._id || ''),
      event: 'PHARMACY_SETTINGS_UPDATED',
      metadata: { reviewStatus: settings.reviewStatus, regulatoryStatus: 'not_verified' },
      ip: requestIp(req),
    });
    return res.json({ success: true, data: { settings: normalizeSettings(row.posPharmacySettings) } });
  } catch (error) {
    return next(error);
  }
};

exports.getBranchProfiles = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    if (!companyId) return res.status(400).json({ success: false, code: 'COMPANY_REQUIRED', message: 'A company is required.' });
    const data = await listBranchProfiles(prisma, companyId);
    return res.json({ success: true, data });
  } catch (error) {
    return next(error);
  }
};

exports.updateBranchProfile = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    if (!companyId) return res.status(400).json({ success: false, code: 'COMPANY_REQUIRED', message: 'A company is required.' });
    const profile = await saveBranchProfile(prisma, {
      companyId,
      branchId: String(req.params?.branchId || ''),
      userId: userIdFor(req),
      input: req.body?.profile || req.body,
    });
    await writePosAuditLog({
      companyId,
      registerId: null,
      userId: userIdFor(req),
      event: 'PHARMACY_BRANCH_PROFILE_UPDATED',
      metadata: {
        branchId: profile.branchId,
        reviewStatus: profile.reviewStatus,
        insurerCount: profile.insurerProviderIds.length,
        priceListConfigured: Boolean(profile.priceListId),
        responsiblePharmacistAssigned: Boolean(profile.responsiblePharmacistId),
      },
      ip: requestIp(req),
    });
    return res.json({ success: true, data: { profile } });
  } catch (error) {
    if (error?.status) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    return next(error);
  }
};

exports.getActiveBranchProfile = async (req, res, next) => {
  try {
    const context = req.posAuthContext;
    const companyId = String(context?.session?.companyId || '');
    const branchId = String(context?.register?.branchId || '');
    const profile = await getEffectiveBranchProfile(prisma, companyId, branchId);
    return res.json({ success: true, data: { branchId: branchId || null, profile } });
  } catch (error) {
    return next(error);
  }
};

exports.getRegisteredPharmacists = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    if (!companyId) return res.status(400).json({ success: false, code: 'COMPANY_REQUIRED', message: 'A company is required.' });
    const [users, registrations] = await Promise.all([
      prisma.user.findMany({
        where: pharmacyStaffWhere(companyId),
        select: { id: true, name: true, email: true, role: true },
        orderBy: { name: 'asc' },
        take: 500,
      }),
      prisma.pharmacyRegisteredPharmacist.findMany({
        where: { companyId },
        select: { userId: true, registrationNumber: true, licenseExpiresAt: true, verifiedAt: true, verifiedById: true },
      }),
    ]);
    const byUserId = new Map(registrations.map((row) => [String(row.userId), row]));
    return res.json({
      success: true,
      data: {
        staff: users.map((user) => {
          const registration = byUserId.get(String(user.id));
          return {
            userId: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            registrationNumber: registration?.registrationNumber || '',
            licenseExpiresAt: registration?.licenseExpiresAt?.toISOString().slice(0, 10) || '',
            verifiedAt: registration?.verifiedAt || null,
            verifiedById: registration?.verifiedById || null,
          };
        }),
      },
    });
  } catch (error) {
    return next(error);
  }
};

exports.updateRegisteredPharmacist = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    const actorId = userIdFor(req);
    const userId = String(req.params.userId || '');
    if (!companyId || !actorId) return res.status(400).json({ success: false, code: 'COMPANY_REQUIRED', message: 'A company and signed-in administrator are required.' });
    if (!/^[0-9a-f]{24}$/i.test(userId)) {
      return res.status(400).json({ success: false, code: 'PHARMACY_STAFF_ID_INVALID', message: 'Choose a valid staff member.' });
    }
    const registrationNumber = String(req.body?.registrationNumber || '').trim();
    const expiryValue = String(req.body?.licenseExpiresAt || '').trim();
    const verified = req.body?.verified;
    if (verified !== undefined && typeof verified !== 'boolean') {
      return res.status(422).json({ success: false, code: 'PHARMACY_PHARMACIST_VERIFICATION_INVALID', message: 'Confirm whether you checked this pharmacist registration.' });
    }
    if (registrationNumber.length > 80 || /[\u0000-\u001f\u007f]/.test(registrationNumber)) {
      return res.status(422).json({ success: false, code: 'PHARMACY_PHARMACIST_REGISTRATION_INVALID', message: 'Enter a pharmacist registration number up to 80 characters.' });
    }
    const staff = await prisma.user.findFirst({
      where: { id: userId, ...pharmacyStaffWhere(companyId) },
      select: { id: true },
    });
    if (!staff) return res.status(404).json({ success: false, code: 'PHARMACY_STAFF_NOT_FOUND', message: 'This staff member is not active in your company.' });

    if (!registrationNumber) {
      await prisma.pharmacyRegisteredPharmacist.deleteMany({ where: { companyId, userId } });
      await writePosAuditLog({
        companyId,
        registerId: null,
        userId: actorId,
        event: 'PHARMACY_PHARMACIST_REGISTRATION_REVOKED',
        metadata: { pharmacistUserId: userId },
        ip: requestIp(req),
      });
      return res.json({ success: true, data: { userId, registrationNumber: '', licenseExpiresAt: '', verifiedAt: null, verifiedById: null } });
    }

    const licenseExpiresAt = parseLicenseExpiry(expiryValue);
    if (!licenseExpiresAt) {
      return res.status(422).json({ success: false, code: 'PHARMACY_PHARMACIST_LICENSE_EXPIRY_INVALID', message: 'Enter a valid pharmacist licence expiry date.' });
    }
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    if (verified === true && licenseExpiresAt < today) {
      return res.status(422).json({ success: false, code: 'PHARMACY_PHARMACIST_LICENSE_EXPIRED', message: 'An expired pharmacist licence cannot be marked as verified.' });
    }
    const registration = await prisma.pharmacyRegisteredPharmacist.upsert({
      where: { companyId_userId: { companyId, userId } },
      create: {
        id: generateObjectId(),
        companyId,
        userId,
        registrationNumber,
        licenseExpiresAt,
        verifiedAt: verified === true ? new Date() : null,
        verifiedById: verified === true ? actorId : null,
      },
      update: {
        registrationNumber,
        licenseExpiresAt,
        verifiedAt: verified === true ? new Date() : null,
        verifiedById: verified === true ? actorId : null,
      },
      select: { userId: true, registrationNumber: true, licenseExpiresAt: true, verifiedAt: true, verifiedById: true },
    });
    await writePosAuditLog({
      companyId,
      registerId: null,
      userId: actorId,
      event: verified === true ? 'PHARMACY_PHARMACIST_REGISTRATION_VERIFIED' : 'PHARMACY_PHARMACIST_REGISTRATION_UPDATED',
      metadata: {
        pharmacistUserId: userId,
        registrationNumber: registration.registrationNumber,
        licenseExpiresAt: registration.licenseExpiresAt.toISOString().slice(0, 10),
        verified: Boolean(registration.verifiedAt),
      },
      ip: requestIp(req),
    });
    return res.json({ success: true, data: { ...registration, licenseExpiresAt: registration.licenseExpiresAt.toISOString().slice(0, 10) } });
  } catch (error) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ success: false, code: 'PHARMACY_PHARMACIST_REGISTRATION_DUPLICATE', message: 'That pharmacist registration number is already recorded for another staff member in this company.' });
    }
    return next(error);
  }
};

exports.getInsuranceProviders = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    if (!companyId) return res.status(400).json({ success: false, code: 'COMPANY_REQUIRED', message: 'A company is required.' });
    const providers = await prisma.pharmacyInsuranceProvider.findMany({
      where: { companyId },
      select: {
        id: true,
        code: true,
        name: true,
        contactName: true,
        phone: true,
        email: true,
        submissionInstructions: true,
        requiresPreauthorization: true,
        enforceFormulary: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    });
    return res.json({ success: true, data: { providers } });
  } catch (error) {
    return next(error);
  }
};

exports.createInsuranceProvider = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    const userId = userIdFor(req);
    if (!companyId || !userId) return res.status(400).json({ success: false, code: 'COMPANY_REQUIRED', message: 'A company and signed-in user are required.' });
    const data = providerInput(req.body);
    const provider = await prisma.pharmacyInsuranceProvider.create({
      data: { id: randomBytes(12).toString('hex'), companyId, createdById: userId, ...data },
      select: { id: true, code: true, name: true, contactName: true, phone: true, email: true, submissionInstructions: true, requiresPreauthorization: true, enforceFormulary: true, isActive: true },
    });
    await writePosAuditLog({
      companyId,
      registerId: null,
      userId,
      event: 'PHARMACY_INSURANCE_PROVIDER_CREATED',
      metadata: { providerId: provider.id, providerCode: provider.code, requiresPreauthorization: provider.requiresPreauthorization },
      ip: requestIp(req),
    });
    return res.status(201).json({ success: true, data: { provider } });
  } catch (error) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ success: false, code: 'PHARMACY_INSURANCE_PROVIDER_CODE_EXISTS', message: 'An insurer with this provider code already exists.' });
    }
    if (error?.status === 400) {
      return res.status(400).json({ success: false, code: error.code, message: error.message });
    }
    return next(error);
  }
};

exports.updateInsuranceProvider = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    const userId = userIdFor(req);
    const providerId = String(req.params.providerId || '');
    if (!companyId || !userId) return res.status(400).json({ success: false, code: 'COMPANY_REQUIRED', message: 'A company and signed-in user are required.' });
    if (!/^[0-9a-f]{24}$/i.test(providerId)) {
      return res.status(400).json({ success: false, code: 'PHARMACY_INSURANCE_PROVIDER_ID_INVALID', message: 'The insurer record could not be found.' });
    }
    const data = providerInput(req.body, { partial: true });
    if (!Object.keys(data).length) {
      return res.status(400).json({ success: false, code: 'PHARMACY_INSURANCE_PROVIDER_UPDATE_EMPTY', message: 'Change at least one insurer setting.' });
    }
    const updated = await prisma.pharmacyInsuranceProvider.updateMany({
      where: { id: providerId, companyId },
      data,
    });
    if (updated.count !== 1) {
      return res.status(404).json({ success: false, code: 'PHARMACY_INSURANCE_PROVIDER_NOT_FOUND', message: 'The insurer record could not be found in this workspace.' });
    }
    const provider = await prisma.pharmacyInsuranceProvider.findFirst({
      where: { id: providerId, companyId },
      select: { id: true, code: true, name: true, contactName: true, phone: true, email: true, submissionInstructions: true, requiresPreauthorization: true, enforceFormulary: true, isActive: true },
    });
    await writePosAuditLog({
      companyId,
      registerId: null,
      userId,
      event: 'PHARMACY_INSURANCE_PROVIDER_UPDATED',
      metadata: { providerId, providerCode: provider.code, changedFields: Object.keys(data) },
      ip: requestIp(req),
    });
    return res.json({ success: true, data: { provider } });
  } catch (error) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ success: false, code: 'PHARMACY_INSURANCE_PROVIDER_CODE_EXISTS', message: 'An insurer with this provider code already exists.' });
    }
    if (error?.status === 400) {
      return res.status(400).json({ success: false, code: error.code, message: error.message });
    }
    return next(error);
  }
};

function formularyDate(value, field) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw Object.assign(new Error(`${field} must use YYYY-MM-DD.`), { status: 400, code: 'PHARMACY_FORMULARY_DATE_INVALID' });
  }
  const date = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw Object.assign(new Error(`${field} must be a real calendar date.`), { status: 400, code: 'PHARMACY_FORMULARY_DATE_INVALID' });
  }
  return date;
}

function formularyInput(body = {}) {
  const productId = String(body.productId || '').trim();
  const price = Number(body.reimbursableUnitPrice);
  const maxQuantity = body.maxQuantityPerClaim == null || body.maxQuantityPerClaim === ''
    ? null : Number(body.maxQuantityPerClaim);
  if (!/^[a-f\d]{24}$/i.test(productId)) {
    throw Object.assign(new Error('Choose a Pharmacy medicine.'), { status: 400, code: 'PHARMACY_FORMULARY_PRODUCT_INVALID' });
  }
  if (typeof body.isCovered !== 'boolean' || typeof body.isActive !== 'boolean') {
    throw Object.assign(new Error('Coverage and active status must be selected.'), { status: 400, code: 'PHARMACY_FORMULARY_STATUS_INVALID' });
  }
  if (body.requiresAuthorization !== undefined && typeof body.requiresAuthorization !== 'boolean') {
    throw Object.assign(new Error('Authorization requirement must be a boolean value.'), { status: 400, code: 'PHARMACY_FORMULARY_STATUS_INVALID' });
  }
  if (!Number.isFinite(price) || price < 0 || price > 1_000_000_000 || Math.abs(price * 10000 - Math.round(price * 10000)) > 0.000001
    || body.isCovered && price <= 0) {
    throw Object.assign(new Error('Enter a positive insurer price per base unit for covered medicines.'), { status: 400, code: 'PHARMACY_FORMULARY_PRICE_INVALID' });
  }
  if (maxQuantity != null && (!Number.isFinite(maxQuantity) || maxQuantity <= 0 || maxQuantity > 1_000_000)) {
    throw Object.assign(new Error('Maximum claim quantity must be positive or left blank.'), { status: 400, code: 'PHARMACY_FORMULARY_QUANTITY_INVALID' });
  }
  const effectiveFrom = formularyDate(body.effectiveFrom, 'Effective from');
  const effectiveTo = formularyDate(body.effectiveTo, 'Effective to');
  if (effectiveFrom && effectiveTo && effectiveTo < effectiveFrom) {
    throw Object.assign(new Error('Effective to must be on or after effective from.'), { status: 400, code: 'PHARMACY_FORMULARY_DATE_RANGE_INVALID' });
  }
  return {
    productId,
    isCovered: body.isCovered,
    isActive: body.isActive,
    reimbursableUnitPrice: price,
    requiresAuthorization: body.requiresAuthorization === true,
    maxQuantityPerClaim: maxQuantity,
    effectiveFrom,
    effectiveTo,
  };
}

exports.getInsuranceFormulary = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    const providerId = String(req.params.providerId || '');
    if (!companyId || !/^[a-f\d]{24}$/i.test(providerId)) {
      return res.status(400).json({ success: false, code: 'PHARMACY_INSURANCE_PROVIDER_ID_INVALID', message: 'Choose a valid insurer.' });
    }
    const provider = await prisma.pharmacyInsuranceProvider.findFirst({ where: { id: providerId, companyId }, select: { id: true, name: true, enforceFormulary: true } });
    if (!provider) return res.status(404).json({ success: false, code: 'PHARMACY_INSURANCE_PROVIDER_NOT_FOUND', message: 'The insurer was not found in this workspace.' });
    const items = await prisma.pharmacyInsuranceFormularyItem.findMany({
      where: { companyId, providerId },
      include: { product: { select: { id: true, name: true, sku: true, customFields: true } } },
      orderBy: [{ isActive: 'desc' }, { product: { name: 'asc' } }],
    });
    return res.json({ success: true, data: { provider, items } });
  } catch (error) {
    return next(error);
  }
};

exports.upsertInsuranceFormularyItem = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    const userId = userIdFor(req);
    const providerId = String(req.params.providerId || '');
    if (!companyId || !userId || !/^[a-f\d]{24}$/i.test(providerId)) {
      return res.status(400).json({ success: false, code: 'PHARMACY_INSURANCE_PROVIDER_ID_INVALID', message: 'Choose a valid insurer and signed-in account.' });
    }
    const values = formularyInput({ ...req.body, productId: req.params.productId });
    const [provider, product] = await Promise.all([
      prisma.pharmacyInsuranceProvider.findFirst({ where: { id: providerId, companyId }, select: { id: true, code: true } }),
      prisma.product.findFirst({ where: { id: values.productId, companyId, isArchived: false }, select: { id: true, name: true, customFields: true } }),
    ]);
    if (!provider) return res.status(404).json({ success: false, code: 'PHARMACY_INSURANCE_PROVIDER_NOT_FOUND', message: 'The insurer was not found in this workspace.' });
    if (!product || !product.customFields?.pharmacy) {
      return res.status(422).json({ success: false, code: 'PHARMACY_FORMULARY_PRODUCT_REQUIRED', message: 'Formulary entries can only reference Pharmacy medicine products in this workspace.' });
    }
    const item = await prisma.pharmacyInsuranceFormularyItem.upsert({
      where: { providerId_productId: { providerId, productId: values.productId } },
      create: { id: generateObjectId(), companyId, providerId, ...values, updatedById: userId },
      update: { ...values, updatedById: userId },
      include: { product: { select: { id: true, name: true, sku: true, customFields: true } } },
    });
    await writePosAuditLog({
      companyId, registerId: null, userId, event: 'PHARMACY_INSURANCE_FORMULARY_UPDATED',
      metadata: { providerId, providerCode: provider.code, productId: product.id, isCovered: item.isCovered, isActive: item.isActive, requiresAuthorization: item.requiresAuthorization, reimbursableUnitPrice: Number(item.reimbursableUnitPrice) },
      ip: requestIp(req),
    });
    return res.json({ success: true, data: { item } });
  } catch (error) {
    if (error?.status === 400) return res.status(400).json({ success: false, code: error.code, message: error.message });
    return next(error);
  }
};

exports.getDashboard = async (req, res, next) => {
  try {
    const register = req.posAuthContext?.register;
    if (String(register?.systemTillType || '').toLowerCase() !== 'pharmacy') {
      return res.status(403).json({
        success: false,
        code: 'POS_PHARMACY_REGISTER_REQUIRED',
        message: 'This action is available only on a Pharmacy register.',
      });
    }
    return res.json({
      success: true,
      data: {
        tillType: 'pharmacy',
        registerId: register.id,
        registerName: register.name,
        branchId: register.branchId || null,
        workflow: 'prescription_dispensing',
        readiness: 'stage_5',
        capabilities: {
          catalogue: 'implemented',
          prescriptions: 'implemented',
          dispensing: 'implemented',
          batchFEFO: 'pending',
        },
      },
    });
  } catch (error) {
    return next(error);
  }
};

exports.getReports = async (req, res, next) => {
  try {
    const companyId = String(req.posAuthContext?.session?.companyId || '');
    const register = req.posAuthContext?.register;
    if (!companyId) {
      return res.status(400).json({
        success: false,
        code: 'COMPANY_REQUIRED',
        message: 'A company is required to generate Pharmacy reports.',
      });
    }
    const range = normalizeReportRange(req.query?.from, req.query?.to);
    const report = await getPharmacyReport(companyId, range, prisma, {
      registerId: String(register?.id || ''),
      branchId: register?.branchId ? String(register.branchId) : null,
    });
    const format = String(req.query?.format || '').toLowerCase();
    if (format) {
      const { buffer, contentType, extension } = await exportPharmacyReport(report, format);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="pharmacy-operations-${report.period.from}-to-${report.period.to}.${extension}"`);
      return res.send(buffer);
    }
    // Daily snapshots are company-wide. Do not include them in a branch/register scoped POS response.
    const latestDailySnapshot = null;
    return res.json({ success: true, data: { report, latestDailySnapshot } });
  } catch (error) {
    if (error?.status) {
      return res.status(error.status).json({
        success: false,
        code: error.code || 'PHARMACY_REPORT_REQUEST_INVALID',
        message: error.message,
      });
    }
    return next(error);
  }
};

// Back-office users with POS report access can view Pharmacy aggregates without
// opening a cashier session. This route deliberately omits register and branch
// scope; the company header remains tenant-validated by requireCompanyHeader.
exports.getAdminReports = async (req, res, next) => {
  try {
    const companyId = companyIdFor(req);
    if (!companyId) {
      return res.status(400).json({
        success: false,
        code: 'COMPANY_REQUIRED',
        message: 'A company is required to generate Pharmacy reports.',
      });
    }
    const range = normalizeReportRange(req.query?.from, req.query?.to);
    const report = await getPharmacyReport(companyId, range, prisma);
    const format = String(req.query?.format || '').toLowerCase();
    if (format) {
      const { buffer, contentType, extension } = await exportPharmacyReport(report, format);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', `attachment; filename="pharmacy-operations-${report.period.from}-to-${report.period.to}.${extension}"`);
      return res.send(buffer);
    }
    return res.json({ success: true, data: { report, latestDailySnapshot: null } });
  } catch (error) {
    if (error?.status) {
      return res.status(error.status).json({
        success: false,
        code: error.code || 'PHARMACY_REPORT_REQUEST_INVALID',
        message: error.message,
      });
    }
    return next(error);
  }
};

exports.getControlledLedger = async (req, res, next) => {
  try {
    const context = req.posAuthContext;
    const companyId = String(context?.session?.companyId || context?.company?.id || '');
    if (!companyId) return res.status(400).json({ success: false, code: 'COMPANY_REQUIRED', message: 'A company is required to view the controlled-medicine ledger.' });
    const pharmacist = await isRegisteredPharmacist(prisma, companyId, String(context?.user?.id || ''));
    if (pharmacist.failure) return res.status(403).json({ success: false, ...pharmacist.failure });
    const data = await getControlledLedgerData(companyId, prisma);
    return res.json({ success: true, data });
  } catch (error) {
    return next(error);
  }
};

exports.recordControlledLedgerMovement = async (req, res, next) => {
  try {
    const context = req.posAuthContext;
    const companyId = String(context?.session?.companyId || context?.company?.id || '');
    const registerId = String(context?.register?.id || '');
    const userId = String(context?.user?.id || '');
    if (!companyId || !registerId || !userId) {
      return res.status(401).json({ success: false, code: 'POS_SESSION_INVALID', message: 'Sign in to this Pharmacy register again.' });
    }
    const pharmacist = await isRegisteredPharmacist(prisma, companyId, userId);
    if (pharmacist.failure) return res.status(403).json({ success: false, ...pharmacist.failure });
    const settingsRow = await prisma.systemSettings.findUnique({
      where: { companyId },
      select: { posPharmacySettings: true },
    });
    if (!(await controlledMedicineAuthorized(prisma, companyId, String(context?.register?.branchId || ''), normalizeSettings(settingsRow?.posPharmacySettings).profile.controlledMedicineAuthorized))) {
      return res.status(403).json({
        success: false,
        code: 'PHARMACY_CONTROLLED_NOT_AUTHORIZED',
        message: 'Controlled medicines are not enabled in the reviewed Pharmacy profile.',
      });
    }
    const entry = await recordControlledStockMovement({
      client: prisma,
      companyId,
      registerId,
      userId,
      productId: String(req.body?.productId || ''),
      warehouseId: String(req.body?.warehouseId || ''),
      movementType: req.body?.movementType,
      quantity: req.body?.quantity,
      reason: req.body?.reason,
      batchNo: req.body?.batchNo,
    });
    await writePosAuditLog({
      companyId,
      registerId,
      userId,
      event: 'PHARMACY_CONTROLLED_STOCK_MOVEMENT_RECORDED',
      entityType: 'pharmacy_controlled_ledger_entry',
      entityId: entry.id,
      metadata: {
        productId: entry.productId,
        warehouseId: entry.warehouseId,
        movementType: entry.movementType,
        quantity: String(entry.quantity),
        balanceAfter: String(entry.balanceAfter),
        batchNo: entry.batchNo,
        reason: entry.reason,
      },
      ip: requestIp(req),
    });
    return res.status(201).json({ success: true, data: entry });
  } catch (error) {
    if (error?.status && error?.code) {
      return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    }
    return next(error);
  }
};
