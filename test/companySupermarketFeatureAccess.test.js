const CompanyService = require('../services/CompanyService');

describe('Supermarket platform feature access', () => {
  test('keeps Supermarket off by default until a platform administrator grants it', () => {
    const access = CompanyService.buildFeatureAccess('enterprise', {});

    expect(access).toHaveProperty('pos_supermarket', false);
  });

  test('persists an explicit Supermarket package grant and respects revocation', () => {
    expect(CompanyService.buildFeatureAccess('enterprise', { pos_supermarket: true }).pos_supermarket).toBe(true);
    expect(CompanyService.buildFeatureAccess('enterprise', { pos_supermarket: false }).pos_supermarket).toBe(false);
  });
});
