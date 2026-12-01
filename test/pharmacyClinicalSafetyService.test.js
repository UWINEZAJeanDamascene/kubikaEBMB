'use strict';

const {
  cleanClinicalProfile,
  cleanInteractionRule,
  evaluatePharmacyClinicalSafety,
  normalizeIngredientKey,
  saveInteractionRule,
} = require('../services/pharmacyClinicalSafetyService');

function mockClient({ patient, rules = [] }) {
  return {
    pharmacyPatient: { findFirst: jest.fn().mockResolvedValue(patient) },
    pharmacyDrugInteractionRule: {
      findMany: jest.fn().mockResolvedValue(rules),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }) => data),
      update: jest.fn(async ({ data }) => data),
    },
  };
}

describe('Pharmacy clinical safety prompts', () => {
  test('normalizes ingredient spelling for exact matching', () => {
    expect(normalizeIngredientKey('  Acétyl-Salicylic Acid ')).toBe('acetyl salicylic acid');
  });

  test('validates and preserves patient allergy and current medicine records', () => {
    expect(cleanClinicalProfile({
      allergyHistoryStatus: 'RECORDED',
      medicationHistoryStatus: 'RECORDED',
      allergies: [{ allergen: 'Amoxicillin', reaction: 'Hives', severity: 'SEVERE', status: 'ACTIVE' }],
      currentMedications: [{ name: 'Medicine from another clinic', ingredients: [{ name: 'Warfarin', strength: '5 mg' }], status: 'ACTIVE' }],
    })).toMatchObject({
      allergyHistoryStatus: 'RECORDED',
      medicationHistoryStatus: 'RECORDED',
      allergies: [{ allergen: 'Amoxicillin', reaction: 'Hives', severity: 'SEVERE', status: 'ACTIVE' }],
      currentMedications: [{ name: 'Medicine from another clinic', ingredients: [{ name: 'Warfarin', strength: '5 mg' }], status: 'ACTIVE' }],
    });
    expect(() => cleanClinicalProfile({
      allergyHistoryStatus: 'NONE_KNOWN', medicationHistoryStatus: 'NONE_REPORTED',
      allergies: [{ allergen: 'Penicillin', severity: 'SEVERE', status: 'ACTIVE' }], currentMedications: [],
    })).toThrow(/Set allergy history to recorded/);
  });

  test('warns on unknown history, flags ingredient allergies, and checks interactions with reported current medicines', async () => {
    const client = mockClient({ patient: {
      id: 'patient-1',
      allergyHistoryStatus: 'UNKNOWN',
      medicationHistoryStatus: 'RECORDED',
      allergies: [{ allergen: 'Amoxicillin', reaction: 'Facial swelling', severity: 'SEVERE', status: 'ACTIVE' }],
      currentMedications: [{ id: 'med-1', name: 'Reported warfarin', ingredients: [{ name: 'Warfarin', strength: '5 mg' }], status: 'ACTIVE' }],
    }, rules: [{
      id: 'rule-1', companyId: 'company-1', ingredientA: 'Warfarin', ingredientAKey: 'warfarin',
      ingredientB: 'Ibuprofen', ingredientBKey: 'ibuprofen', severity: 'HIGH',
      description: 'Increased bleeding risk.', recommendedAction: 'Review the combination and consider an alternative.',
      sourceReference: 'https://example.test/clinical-reference', isActive: true,
    }] });

    const result = await evaluatePharmacyClinicalSafety({
      client, companyId: 'company-1', registerId: 'register-1', patientId: 'patient-1',
      lines: [
        { id: 'line-1', productName: 'Amoxicillin', activeIngredients: [{ name: 'Amoxicillin', strength: '500 mg' }] },
        { id: 'line-2', productName: 'Ibuprofen', activeIngredients: [{ name: 'Ibuprofen', strength: '200 mg' }] },
      ],
    });

    expect(result.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'ALLERGY_HISTORY_UNKNOWN', severity: 'HIGH' }),
      expect.objectContaining({ code: 'PATIENT_ALLERGY_MATCH', severity: 'CONTRAINDICATED' }),
      expect.objectContaining({ code: 'DRUG_INTERACTION_RULE_MATCH', ruleId: 'rule-1', severity: 'HIGH', sourceReference: 'https://example.test/clinical-reference' }),
    ]));
    expect(result.checkHash).toHaveLength(64);
    expect(client.pharmacyPatient.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'patient-1', companyId: 'company-1', registerId: 'register-1' } }));
  });

  test('emits a duplicate ingredient prompt across the order and patient medication history', async () => {
    const client = mockClient({ patient: {
      id: 'patient-1', allergyHistoryStatus: 'NONE_KNOWN', medicationHistoryStatus: 'RECORDED', allergies: [],
      currentMedications: [{ id: 'med-1', name: 'Patient reported', ingredients: [{ name: 'Paracetamol' }], status: 'ACTIVE' }],
    } });
    const result = await evaluatePharmacyClinicalSafety({
      client, companyId: 'company-1', registerId: 'register-1', patientId: 'patient-1',
      lines: [{ id: 'line-1', productName: 'Paracetamol brand', activeIngredients: [{ name: 'Paracetamol', strength: '500 mg' }] }],
    });
    expect(result.alerts).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'DUPLICATE_ACTIVE_INGREDIENT' })]));
  });

  test('changes the review hash when the recorded current-medicine history changes even if no rule matches', async () => {
    const patient = {
      id: 'patient-1', allergyHistoryStatus: 'NONE_KNOWN', medicationHistoryStatus: 'RECORDED', allergies: [],
      currentMedications: [],
    };
    const client = mockClient({ patient });
    const first = await evaluatePharmacyClinicalSafety({
      client, companyId: 'company-1', registerId: 'register-1', patientId: 'patient-1',
      lines: [{ id: 'line-1', productName: 'Example medicine', activeIngredients: [{ name: 'Ingredient A' }] }],
    });
    client.pharmacyPatient.findFirst.mockResolvedValue({
      ...patient,
      currentMedications: [{ id: 'current-1', name: 'Patient reported medicine', ingredients: [{ name: 'Unrelated ingredient' }], status: 'ACTIVE' }],
    });
    const second = await evaluatePharmacyClinicalSafety({
      client, companyId: 'company-1', registerId: 'register-1', patientId: 'patient-1',
      lines: [{ id: 'line-1', productName: 'Example medicine', activeIngredients: [{ name: 'Ingredient A' }] }],
    });
    expect(second.alerts).toHaveLength(0);
    expect(second.checkHash).not.toBe(first.checkHash);
  });
});

describe('pharmacist-managed interaction rules', () => {
  test('requires distinct ingredients, a clear warning/action, and a source', () => {
    expect(() => cleanInteractionRule({ ingredientA: 'warfarin', ingredientB: 'Warfarin', severity: 'HIGH', description: 'Warning is long.', recommendedAction: 'Action is long.', sourceReference: 'Reference is long.' })).toThrow();
    expect(() => cleanInteractionRule({ ingredientA: 'warfarin', ingredientB: 'ibuprofen', severity: 'HIGH', description: 'Warning is long.', recommendedAction: 'Action is long.' })).toThrow(/clinical source reference/);
  });

  test('saves a tenant-scoped rule with canonical ingredient ordering and pharmacist attribution', async () => {
    const client = mockClient({ patient: null });
    const saved = await saveInteractionRule({
      client, companyId: 'company-1', userId: 'pharmacist-1', input: {
        ingredientA: 'Ibuprofen', ingredientB: 'Warfarin', severity: 'HIGH',
        description: 'Increased bleeding risk.', recommendedAction: 'Check the treatment plan.',
        sourceReference: 'Verified product information section 7.',
      },
    });
    expect(saved).toMatchObject({ companyId: 'company-1', ingredientA: 'Ibuprofen', ingredientAKey: 'ibuprofen', ingredientBKey: 'warfarin', createdById: 'pharmacist-1' });
  });
});
