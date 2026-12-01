'use strict';

const PRESCRIPTION_STATUSES = new Set(['OTC', 'PRESCRIPTION', 'RESTRICTED']);
const DOSAGE_FORMS = new Set(['tablet', 'capsule', 'syrup', 'suspension', 'injection', 'cream', 'ointment', 'drops', 'inhaler', 'powder', 'solution', 'other']);
const MAX_ACTIVE_INGREDIENTS = 20;
const ATC_CODE_PATTERN = /^(?:[A-Z]|[A-Z]\d{2}|[A-Z]\d{2}[A-Z]|[A-Z]\d{2}[A-Z]{2}|[A-Z]\d{2}[A-Z]{2}\d{2})$/;
const ATC_LEVEL_NAMES = Object.freeze({
  1: 'Anatomical main group',
  3: 'Therapeutic subgroup',
  4: 'Pharmacological subgroup',
  5: 'Chemical subgroup',
  7: 'Chemical substance',
});

function cleanText(value, maximumLength = 120) {
  return String(value ?? '').trim().slice(0, maximumLength);
}

function normalizeActiveIngredients(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_ACTIVE_INGREDIENTS + 1).map((entry) => ({
    name: cleanText(entry && typeof entry === 'object' ? entry.name : '', 160),
    strength: cleanText(entry && typeof entry === 'object' ? entry.strength : '', 80),
  }));
}

function atcLevelForCode(value) {
  const code = cleanText(value, 12).toUpperCase();
  return ATC_CODE_PATTERN.test(code) ? (ATC_LEVEL_NAMES[code.length] || null) : null;
}

function buildMedicineSearchText(value) {
  const ingredients = Array.isArray(value.activeIngredients) ? value.activeIngredients : [];
  return [
    value.genericName,
    value.brandName,
    value.manufacturerName,
    value.strength,
    value.dosageForm,
    value.pharmacologicalCategory,
    value.therapeuticCategory,
    value.atcCode,
    value.atcName,
    ...ingredients.flatMap((ingredient) => [ingredient.name, ingredient.strength]),
  ].filter(Boolean).join(' ').normalize('NFKC').toLocaleLowerCase().slice(0, 1600);
}

function normalizeMedicine(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const branchPrices = source.branchPrices && typeof source.branchPrices === 'object' && !Array.isArray(source.branchPrices)
    ? Object.fromEntries(Object.entries(source.branchPrices).map(([branchId, price]) => [
      cleanText(branchId, 24),
      Math.max(0, Number(price) || 0),
    ]).filter(([branchId]) => Boolean(branchId)))
    : {};

  const medicine = {
    genericName: cleanText(source.genericName, 160),
    brandName: cleanText(source.brandName, 160),
    manufacturerName: cleanText(source.manufacturerName, 160),
    activeIngredients: normalizeActiveIngredients(source.activeIngredients),
    atcCode: cleanText(source.atcCode, 12).toUpperCase(),
    atcName: cleanText(source.atcName, 180),
    atcLevel: atcLevelForCode(source.atcCode),
    strength: cleanText(source.strength, 80),
    dosageForm: cleanText(source.dosageForm, 40).toLowerCase(),
    route: cleanText(source.route, 80),
    packSize: cleanText(source.packSize, 80),
    pharmacologicalCategory: cleanText(source.pharmacologicalCategory, 120),
    therapeuticCategory: cleanText(source.therapeuticCategory, 120),
    prescriptionStatus: String(source.prescriptionStatus || 'OTC').trim().toUpperCase(),
    restrictedStatus: Boolean(source.restrictedStatus),
    requiresPharmacistReview: Boolean(source.requiresPharmacistReview),
    coldChain: Boolean(source.coldChain),
    storageTemperature: cleanText(source.storageTemperature, 80),
    coldChainStorageUnitCode: cleanText(source.coldChainStorageUnitCode, 40).toUpperCase(),
    lightSensitive: Boolean(source.lightSensitive),
    humiditySensitive: Boolean(source.humiditySensitive),
    rwandaFdaRegistrationNumber: cleanText(source.rwandaFdaRegistrationNumber, 80),
    rwandaFdaRegistrationExpiry: source.rwandaFdaRegistrationExpiry
      ? cleanText(source.rwandaFdaRegistrationExpiry, 10)
      : null,
    dispensingLimit: Math.max(0, Number(source.dispensingLimit) || 0),
    regulatedPriceCeilingRwf: source.regulatedPriceCeilingRwf == null || source.regulatedPriceCeilingRwf === ''
      ? null : Number(source.regulatedPriceCeilingRwf),
    minimumStock: Math.max(0, Number(source.minimumStock) || 0),
    maximumStock: Math.max(0, Number(source.maximumStock) || 0),
    safetyWarning: cleanText(source.safetyWarning, 500),
    substitutionGroup: cleanText(source.substitutionGroup, 120),
    salesUnits: Array.isArray(source.salesUnits) ? source.salesUnits : [],
    salesUnitTiers: Array.isArray(source.salesUnitTiers) ? source.salesUnitTiers : [],
    customerGroupPrices: Array.isArray(source.customerGroupPrices) ? source.customerGroupPrices : [],
    branchPrices,
    searchText: '',
  };
  medicine.searchText = buildMedicineSearchText(medicine);
  return medicine;
}

function validateMedicine(medicine, sourceValue = medicine) {
  const errors = {};
  const source = sourceValue && typeof sourceValue === 'object' && !Array.isArray(sourceValue) ? sourceValue : {};
  if (!PRESCRIPTION_STATUSES.has(medicine.prescriptionStatus)) {
    errors.prescriptionStatus = 'Prescription status must be OTC, PRESCRIPTION, or RESTRICTED.';
  }
  if (medicine.dosageForm && !DOSAGE_FORMS.has(medicine.dosageForm)) {
    errors.dosageForm = 'Select a supported dosage form.';
  }
  if (medicine.minimumStock > 0 && medicine.maximumStock > 0
    && medicine.minimumStock > medicine.maximumStock) {
    errors.maximumStock = 'Maximum stock must be greater than or equal to minimum stock.';
  }
  if (medicine.regulatedPriceCeilingRwf != null
    && (!Number.isFinite(medicine.regulatedPriceCeilingRwf) || medicine.regulatedPriceCeilingRwf <= 0 || medicine.regulatedPriceCeilingRwf > 1_000_000_000)) {
    errors.regulatedPriceCeilingRwf = 'Regulated selling-price ceiling must be a positive RWF amount up to 1,000,000,000, or blank.';
  }
  if (medicine.restrictedStatus && medicine.prescriptionStatus !== 'RESTRICTED') {
    errors.restrictedStatus = 'Restricted medicines must use the RESTRICTED prescription status.';
  }
  if (medicine.coldChain && !/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(medicine.coldChainStorageUnitCode)) {
    errors.coldChainStorageUnitCode = 'Assign cold-chain medicine to a configured monitored storage unit code.';
  }
  if (medicine.rwandaFdaRegistrationExpiry
    && !/^\d{4}-\d{2}-\d{2}$/.test(medicine.rwandaFdaRegistrationExpiry)) {
    errors.rwandaFdaRegistrationExpiry = 'Rwanda FDA registration expiry must use YYYY-MM-DD.';
  }
  if (source.manufacturerName != null && (typeof source.manufacturerName !== 'string' || source.manufacturerName.trim().length > 160)) {
    errors.manufacturerName = 'Manufacturer must be text with no more than 160 characters.';
  }
  if (source.atcCode != null && (typeof source.atcCode !== 'string' || source.atcCode.trim().length > 12)) {
    errors.atcCode = 'ATC code must be text with no more than 12 characters.';
  }
  if (source.atcName != null && (typeof source.atcName !== 'string' || source.atcName.trim().length > 180)) {
    errors.atcName = 'ATC classification name must be text with no more than 180 characters.';
  }
  for (const [field, label] of [
    ['therapeuticCategory', 'Therapeutic category'],
    ['pharmacologicalCategory', 'Pharmacological category'],
  ]) {
    if (source[field] != null && (typeof source[field] !== 'string' || source[field].trim().length > 120)) {
      errors[field] = `${label} must be text with no more than 120 characters.`;
    }
  }
  if (source.activeIngredients != null && !Array.isArray(source.activeIngredients)) {
    errors.activeIngredients = 'Active ingredients must be provided as a list.';
  } else if (Array.isArray(source.activeIngredients)) {
    if (source.activeIngredients.length > MAX_ACTIVE_INGREDIENTS) {
      errors.activeIngredients = `A medicine can have no more than ${MAX_ACTIVE_INGREDIENTS} active ingredients.`;
    }
    const seenIngredients = new Set();
    for (const ingredient of source.activeIngredients) {
      if (!ingredient || typeof ingredient !== 'object' || Array.isArray(ingredient)
        || typeof ingredient.name !== 'string' || !ingredient.name.trim()
        || ingredient.name.trim().length > 160
        || typeof ingredient.strength !== 'string' || !ingredient.strength.trim()
        || ingredient.strength.trim().length > 80) {
        errors.activeIngredients = 'Each active ingredient needs a name and strength (up to 160 and 80 characters).';
        break;
      }
      const normalizedName = ingredient.name.trim().normalize('NFKC').toLocaleLowerCase();
      if (seenIngredients.has(normalizedName)) {
        errors.activeIngredients = 'Active ingredient names must be unique within a medicine.';
        break;
      }
      seenIngredients.add(normalizedName);
    }
  }
  if (medicine.atcCode && !ATC_CODE_PATTERN.test(medicine.atcCode)) {
    errors.atcCode = 'Enter a valid ATC code at level 1, 2, 3, 4, or 5 (for example A, A10, A10B, A10BA, or A10BA02).';
  }
  if (Boolean(medicine.atcCode) !== Boolean(medicine.atcName)) {
    errors.atcName = 'Enter both the ATC code and its classification name, or leave both blank.';
  }
  return errors;
}

function medicineIdentity(medicine) {
  return [
    medicine.genericName.toLowerCase(),
    medicine.strength.toLowerCase(),
    medicine.dosageForm.toLowerCase(),
    medicine.route.toLowerCase(),
  ].filter(Boolean).join('|');
}

function resolveBranchPrice(medicine, branchId, fallbackPrice) {
  const normalized = normalizeMedicine(medicine);
  const branchPrice = normalized.branchPrices[String(branchId || '')];
  if (branchPrice != null && Number.isFinite(Number(branchPrice))) {
    return Math.max(0, Number(branchPrice));
  }
  return Math.max(0, Number(fallbackPrice) || 0);
}

module.exports = {
  ATC_CODE_PATTERN,
  MAX_ACTIVE_INGREDIENTS,
  DOSAGE_FORMS,
  PRESCRIPTION_STATUSES,
  atcLevelForCode,
  buildMedicineSearchText,
  normalizeActiveIngredients,
  normalizeMedicine,
  validateMedicine,
  medicineIdentity,
  resolveBranchPrice,
};
