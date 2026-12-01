'use strict';

const {
  normalizeMedicine,
  validateMedicine,
  medicineIdentity,
  resolveBranchPrice,
} = require('../services/pharmacyMedicineCatalogService');

describe('Pharmacy Stage 2 medicine catalogue', () => {
  test('normalizes prescription, restricted, cold-chain and branch fields', () => {
    const medicine = normalizeMedicine({
      genericName: '  Paracetamol ',
      strength: '500 mg',
      dosageForm: 'TABLET',
      route: 'oral',
      prescriptionStatus: 'restricted',
      restrictedStatus: true,
      coldChain: true,
      coldChainStorageUnitCode: 'PHARM_FRIDGE_1',
      minimumStock: 10,
      maximumStock: 100,
      branchPrices: { 'branch-1': 1200 },
    });
    expect(medicine.genericName).toBe('Paracetamol');
    expect(medicine.dosageForm).toBe('tablet');
    expect(medicine.prescriptionStatus).toBe('RESTRICTED');
    expect(validateMedicine(medicine)).toEqual({});
  });

  test('stores manufacturer, structured ingredients, ATC level and a searchable catalogue value', () => {
    const medicine = normalizeMedicine({
      genericName: 'Amoxicillin / clavulanic acid',
      brandName: 'Co-Amoxiclav',
      manufacturerName: '  Example Labs  ',
      activeIngredients: [
        { name: 'Amoxicillin', strength: '500 mg' },
        { name: 'Clavulanic acid', strength: '125 mg' },
      ],
      atcCode: 'j01cr02',
      atcName: 'Amoxicillin and beta-lactamase inhibitor',
      therapeuticCategory: '  Antibacterial  ',
      pharmacologicalCategory: 'Beta-lactam antibacterial',
    });

    expect(medicine).toMatchObject({
      manufacturerName: 'Example Labs',
      activeIngredients: [
        { name: 'Amoxicillin', strength: '500 mg' },
        { name: 'Clavulanic acid', strength: '125 mg' },
      ],
      atcCode: 'J01CR02',
      atcName: 'Amoxicillin and beta-lactamase inhibitor',
      atcLevel: 'Chemical substance',
      therapeuticCategory: 'Antibacterial',
      pharmacologicalCategory: 'Beta-lactam antibacterial',
    });
    expect(medicine.searchText).toContain('clavulanic acid 125 mg');
    expect(medicine.searchText).toContain('example labs');
    expect(medicine.searchText).toContain('j01cr02');
    expect(medicine.searchText).toContain('antibacterial');
    expect(validateMedicine(medicine)).toEqual({});
  });

  test('rejects incomplete or duplicate ingredients and malformed or unlabelled ATC classifications', () => {
    const source = {
      activeIngredients: [
        { name: 'Amoxicillin', strength: '500 mg' },
        { name: 'amoxicillin', strength: '250 mg' },
        { name: 'Clavulanic acid', strength: '' },
      ],
      atcCode: 'J01CR0X',
      atcName: '',
    };
    const medicine = normalizeMedicine(source);
    const errors = validateMedicine(medicine, source);
    expect(errors.activeIngredients).toBeDefined();
    expect(errors.atcCode).toBeDefined();
    expect(errors.atcName).toBeDefined();
  });

  test('rejects ingredient lists over the catalog limit', () => {
    const ingredients = Array.from({ length: 21 }, (_, index) => ({ name: `Ingredient ${index}`, strength: '1 mg' }));
    expect(validateMedicine(normalizeMedicine({ activeIngredients: ingredients }), { activeIngredients: ingredients }).activeIngredients)
      .toMatch(/no more than 20/);
  });

  test('rejects invalid dosage, stock and status combinations', () => {
    const errors = validateMedicine(normalizeMedicine({
      dosageForm: 'unknown',
      prescriptionStatus: 'OTC',
      restrictedStatus: true,
      minimumStock: 20,
      maximumStock: 10,
    }));
    expect(errors.dosageForm).toBeDefined();
    expect(errors.restrictedStatus).toBeDefined();
    expect(errors.maximumStock).toBeDefined();
  });

  test('rejects oversized therapeutic and pharmacological category labels', () => {
    const source = {
      therapeuticCategory: 't'.repeat(121),
      pharmacologicalCategory: 'p'.repeat(121),
    };
    const errors = validateMedicine(normalizeMedicine(source), source);
    expect(errors.therapeuticCategory).toBeDefined();
    expect(errors.pharmacologicalCategory).toBeDefined();
  });

  test('uses generic, strength, form and route as a unique medicine identity', () => {
    const identity = medicineIdentity(normalizeMedicine({
      genericName: 'Paracetamol',
      strength: '500 mg',
      dosageForm: 'tablet',
      route: 'oral',
    }));
    expect(identity).toBe('paracetamol|500 mg|tablet|oral');
  });

  test('resolves a branch price before the normal product price', () => {
    const medicine = normalizeMedicine({ branchPrices: { 'branch-1': 1350 } });
    expect(resolveBranchPrice(medicine, 'branch-1', 1200)).toBe(1350);
    expect(resolveBranchPrice(medicine, 'branch-2', 1200)).toBe(1200);
  });
});
