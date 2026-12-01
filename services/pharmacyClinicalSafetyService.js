'use strict';

const { createHash } = require('crypto');
const { generateObjectId } = require('../utils/objectId');
const { decryptClinicalData } = require('./pharmacyClinicalDataProtection');

const HISTORY_STATUSES = Object.freeze({
  allergy: new Set(['UNKNOWN', 'NONE_KNOWN', 'RECORDED']),
  medication: new Set(['UNKNOWN', 'NONE_REPORTED', 'RECORDED']),
});
const RULE_SEVERITIES = new Set(['INFO', 'MODERATE', 'HIGH', 'CONTRAINDICATED']);

function normalizeIngredientKey(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 180);
}

function normalizeIngredientList(value) {
  if (!Array.isArray(value)) return [];
  const byKey = new Map();
  for (const item of value.slice(0, 20)) {
    const name = typeof item === 'string' ? item : item?.name;
    const key = normalizeIngredientKey(name);
    if (!key || byKey.has(key)) continue;
    byKey.set(key, {
      key,
      name: String(name).trim().slice(0, 160),
      strength: typeof item === 'object' && item ? String(item.strength || '').trim().slice(0, 80) : '',
    });
  }
  return [...byKey.values()];
}

function statusFor(value, kind) {
  const status = String(value || 'UNKNOWN').trim().toUpperCase();
  return HISTORY_STATUSES[kind].has(status) ? status : 'UNKNOWN';
}

function makeSafetyHash(alerts, fingerprint) {
  const stable = alerts.map((alert) => ({
    code: alert.code,
    severity: alert.severity,
    ingredientKeys: [...(alert.ingredientKeys || [])].sort(),
    ruleId: alert.ruleId || null,
    title: alert.title || '',
    message: alert.message || '',
    recommendedAction: alert.recommendedAction || '',
    sourceReference: alert.sourceReference || '',
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return createHash('sha256').update(JSON.stringify({ alerts: stable, fingerprint })).digest('hex');
}

function pairKey(left, right) {
  return [left, right].sort().join('|');
}

function validProfileArray(value, field, maximum = 100) {
  if (!Array.isArray(value) || value.length > maximum) {
    const error = new Error(`${field} must be a list with no more than ${maximum} entries.`);
    error.status = 422;
    error.code = 'PHARMACY_CLINICAL_PROFILE_INVALID';
    throw error;
  }
  return value;
}

function cleanClinicalProfile(input = {}) {
  const allergies = validProfileArray(input.allergies, 'Allergies', 100).map((entry, index) => {
    const allergen = String(entry?.allergen || '').normalize('NFKC').trim().slice(0, 160);
    const reaction = String(entry?.reaction || '').normalize('NFKC').trim().slice(0, 300);
    const severity = String(entry?.severity || 'UNKNOWN').trim().toUpperCase();
    const status = String(entry?.status || 'ACTIVE').trim().toUpperCase();
    if (allergen.length < 2 || !['UNKNOWN', 'MILD', 'MODERATE', 'SEVERE'].includes(severity)
      || !['ACTIVE', 'INACTIVE', 'UNCONFIRMED'].includes(status)) {
      const error = new Error(`Allergy ${index + 1} needs a valid allergen, severity, and status.`);
      error.status = 422;
      error.code = 'PHARMACY_CLINICAL_PROFILE_INVALID';
      throw error;
    }
    return {
      id: String(entry?.id || generateObjectId()).slice(0, 24),
      allergen,
      reaction: reaction || null,
      severity,
      status,
    };
  });
  const currentMedications = validProfileArray(input.currentMedications, 'Current medicines', 100).map((entry, index) => {
    const name = String(entry?.name || '').normalize('NFKC').trim().slice(0, 180);
    const ingredients = normalizeIngredientList(entry?.ingredients);
    const status = String(entry?.status || 'ACTIVE').trim().toUpperCase();
    if (name.length < 2 || !['ACTIVE', 'INACTIVE'].includes(status) || ingredients.length === 0) {
      const error = new Error(`Current medicine ${index + 1} needs a name, at least one active ingredient, and a valid status.`);
      error.status = 422;
      error.code = 'PHARMACY_CLINICAL_PROFILE_INVALID';
      throw error;
    }
    return {
      id: String(entry?.id || generateObjectId()).slice(0, 24),
      name,
      ingredients: ingredients.map(({ name: ingredientName, strength }) => ({ name: ingredientName, strength })),
      status,
    };
  });
  const allergyHistoryStatus = statusFor(input.allergyHistoryStatus, 'allergy');
  const medicationHistoryStatus = statusFor(input.medicationHistoryStatus, 'medication');
  if (allergies.some((entry) => entry.status !== 'INACTIVE') && allergyHistoryStatus !== 'RECORDED') {
    const error = new Error('Set allergy history to recorded when one or more allergies are listed.');
    error.status = 422;
    error.code = 'PHARMACY_CLINICAL_PROFILE_INVALID';
    throw error;
  }
  if (currentMedications.some((entry) => entry.status === 'ACTIVE') && medicationHistoryStatus !== 'RECORDED') {
    const error = new Error('Set medication history to recorded when current medicines are listed.');
    error.status = 422;
    error.code = 'PHARMACY_CLINICAL_PROFILE_INVALID';
    throw error;
  }
  return { allergies, currentMedications, allergyHistoryStatus, medicationHistoryStatus };
}

async function evaluatePharmacyClinicalSafety({ client, companyId, registerId, patientId, lines }) {
  const patient = await client.pharmacyPatient.findFirst({
    where: { id: String(patientId || ''), companyId: String(companyId), registerId: String(registerId) },
    select: {
      id: true,
      allergies: true,
      currentMedications: true,
      allergyHistoryStatus: true,
      medicationHistoryStatus: true,
    },
  });
  if (!patient) {
    const error = new Error('The selected patient is not available on this Pharmacy register.');
    error.status = 422;
    error.code = 'PHARMACY_PATIENT_NOT_FOUND';
    throw error;
  }

  const alerts = [];
  const allergyStatus = statusFor(patient.allergyHistoryStatus, 'allergy');
  const medicationStatus = statusFor(patient.medicationHistoryStatus, 'medication');
  if (allergyStatus === 'UNKNOWN') {
    alerts.push({ code: 'ALLERGY_HISTORY_UNKNOWN', severity: 'HIGH', title: 'Allergy history not recorded', message: 'Ask the patient about medicine allergies and sensitivities, then record the answer before dispensing.' });
  }
  if (medicationStatus === 'UNKNOWN') {
    alerts.push({ code: 'MEDICATION_HISTORY_UNKNOWN', severity: 'MODERATE', title: 'Current medicine history not recorded', message: 'Ask about current prescription, over-the-counter, and herbal medicines before dispensing.' });
  }

  const orderMedicines = (Array.isArray(lines) ? lines : []).map((line, index) => ({
    key: `order:${String(line?.id || line?.productId || index)}`,
    name: String(line?.productName || line?.name || 'Prescribed medicine').slice(0, 180),
    ingredients: normalizeIngredientList(line?.activeIngredients),
  }));
  const currentMedicines = decryptClinicalData(patient.currentMedications)
    .filter((entry) => String(entry?.status || 'ACTIVE').toUpperCase() === 'ACTIVE')
    .map((entry, index) => ({
      key: `patient:${String(entry?.id || index)}`,
      name: String(entry?.name || 'Patient-reported medicine').slice(0, 180),
      ingredients: normalizeIngredientList(entry?.ingredients),
    }));
  const allergyRecords = decryptClinicalData(patient.allergies)
    .filter((entry) => ['ACTIVE', 'UNCONFIRMED'].includes(String(entry?.status || 'ACTIVE').toUpperCase()));

  for (const medicine of orderMedicines) {
    for (const ingredient of medicine.ingredients) {
      const match = allergyRecords.find((allergy) => normalizeIngredientKey(allergy?.allergen) === ingredient.key);
      if (!match) continue;
      alerts.push({
        code: 'PATIENT_ALLERGY_MATCH',
        severity: String(match.severity || '').toUpperCase() === 'SEVERE' ? 'CONTRAINDICATED' : 'HIGH',
        title: `Recorded allergy: ${match.allergen}`,
        message: `${medicine.name} contains ${ingredient.name}, which matches a ${String(match.status || 'ACTIVE').toLowerCase()} patient allergy.${match.reaction ? ` Recorded reaction: ${match.reaction}` : ''}`,
        ingredientKeys: [ingredient.key],
      });
    }
  }

  const allMedicines = [...orderMedicines, ...currentMedicines];
  const sourcesByIngredient = new Map();
  for (const medicine of allMedicines) {
    for (const ingredient of medicine.ingredients) {
      const entries = sourcesByIngredient.get(ingredient.key) || [];
      if (!entries.some((entry) => entry.key === medicine.key)) entries.push({ key: medicine.key, name: medicine.name });
      sourcesByIngredient.set(ingredient.key, entries);
    }
  }
  for (const [ingredientKey, sources] of sourcesByIngredient.entries()) {
    if (sources.length > 1) {
      alerts.push({
        code: 'DUPLICATE_ACTIVE_INGREDIENT',
        severity: 'HIGH',
        title: 'Same active ingredient appears more than once',
        message: `${sources.map((entry) => entry.name).join(' and ')} contain the same active ingredient (${ingredientKey}). Check for duplicate therapy or combination products.`,
        ingredientKeys: [ingredientKey],
      });
    }
  }

  const rules = await client.pharmacyDrugInteractionRule.findMany({
    where: { companyId: String(companyId), isActive: true },
    orderBy: [{ severity: 'desc' }, { ingredientAKey: 'asc' }, { ingredientBKey: 'asc' }],
  });
  for (let leftIndex = 0; leftIndex < allMedicines.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < allMedicines.length; rightIndex += 1) {
      for (const leftIngredient of allMedicines[leftIndex].ingredients) {
        for (const rightIngredient of allMedicines[rightIndex].ingredients) {
          if (leftIngredient.key === rightIngredient.key) continue;
          const key = pairKey(leftIngredient.key, rightIngredient.key);
          const rule = rules.find((candidate) => pairKey(candidate.ingredientAKey, candidate.ingredientBKey) === key);
          if (!rule) continue;
          alerts.push({
            code: 'DRUG_INTERACTION_RULE_MATCH',
            ruleId: rule.id,
            severity: rule.severity,
            title: `${rule.ingredientA} + ${rule.ingredientB}`,
            message: rule.description,
            recommendedAction: rule.recommendedAction,
            sourceReference: rule.sourceReference,
            ingredientKeys: [leftIngredient.key, rightIngredient.key],
          });
        }
      }
    }
  }

  const deduplicated = [...new Map(alerts.map((alert) => [
    `${alert.code}:${alert.ruleId || ''}:${(alert.ingredientKeys || []).slice().sort().join('|')}:${alert.title}`,
    alert,
  ])).values()];
  const fingerprint = {
    allergyHistoryStatus: allergyStatus,
    medicationHistoryStatus: medicationStatus,
    allergies: allergyRecords.map((entry) => ({
      allergen: normalizeIngredientKey(entry?.allergen),
      severity: String(entry?.severity || 'UNKNOWN').toUpperCase(),
      status: String(entry?.status || 'ACTIVE').toUpperCase(),
      reaction: String(entry?.reaction || '').trim().toLocaleLowerCase(),
    })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    currentMedications: currentMedicines.map((medicine) => ({
      name: normalizeIngredientKey(medicine.name),
      ingredients: medicine.ingredients.map((ingredient) => ingredient.key).sort(),
    })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    orderMedicines: orderMedicines.map((medicine) => ({
      name: normalizeIngredientKey(medicine.name),
      ingredients: medicine.ingredients.map((ingredient) => ingredient.key).sort(),
    })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  };
  return { patientId: patient.id, alerts: deduplicated, checkHash: makeSafetyHash(deduplicated, fingerprint) };
}

function cleanInteractionRule(input = {}) {
  const ingredientA = String(input.ingredientA || '').normalize('NFKC').trim().slice(0, 160);
  const ingredientB = String(input.ingredientB || '').normalize('NFKC').trim().slice(0, 160);
  const ingredientAKey = normalizeIngredientKey(ingredientA);
  const ingredientBKey = normalizeIngredientKey(ingredientB);
  const severity = String(input.severity || '').trim().toUpperCase();
  const description = String(input.description || '').normalize('NFKC').trim().slice(0, 500);
  const recommendedAction = String(input.recommendedAction || '').normalize('NFKC').trim().slice(0, 500);
  const sourceReference = String(input.sourceReference || '').normalize('NFKC').trim().slice(0, 500);
  if (ingredientAKey.length < 2 || ingredientBKey.length < 2 || ingredientAKey === ingredientBKey
    || !RULE_SEVERITIES.has(severity) || description.length < 8
    || recommendedAction.length < 8 || sourceReference.length < 8) {
    const error = new Error('Add two different ingredients, severity, a clear warning and action, and a clinical source reference.');
    error.status = 422;
    error.code = 'PHARMACY_INTERACTION_RULE_INVALID';
    throw error;
  }
  const [first, second] = [
    { name: ingredientA, key: ingredientAKey },
    { name: ingredientB, key: ingredientBKey },
  ].sort((left, right) => left.key.localeCompare(right.key));
  return { ingredientA: first.name, ingredientAKey: first.key, ingredientB: second.name, ingredientBKey: second.key, severity, description, recommendedAction, sourceReference };
}

async function saveInteractionRule({ client, companyId, userId, ruleId, input }) {
  const data = cleanInteractionRule(input);
  const existing = ruleId
    ? await client.pharmacyDrugInteractionRule.findFirst({ where: { id: String(ruleId), companyId: String(companyId) }, select: { id: true } })
    : await client.pharmacyDrugInteractionRule.findFirst({ where: { companyId: String(companyId), ingredientAKey: data.ingredientAKey, ingredientBKey: data.ingredientBKey }, select: { id: true } });
  if (ruleId && !existing) {
    const error = new Error('This interaction rule is not available for this tenant.');
    error.status = 404;
    error.code = 'PHARMACY_INTERACTION_RULE_NOT_FOUND';
    throw error;
  }
  if (!ruleId && existing) {
    return client.pharmacyDrugInteractionRule.update({
      where: { id: existing.id },
      data: { ...data, isActive: input.isActive !== false, updatedById: userId },
    });
  }
  if (ruleId) {
    return client.pharmacyDrugInteractionRule.update({
      where: { id: existing.id },
      data: { ...data, isActive: input.isActive !== false, updatedById: userId },
    });
  }
  return client.pharmacyDrugInteractionRule.create({
    data: { id: generateObjectId(), companyId, ...data, createdById: userId },
  });
}

module.exports = {
  cleanClinicalProfile,
  cleanInteractionRule,
  evaluatePharmacyClinicalSafety,
  normalizeIngredientKey,
  normalizeIngredientList,
  saveInteractionRule,
};
