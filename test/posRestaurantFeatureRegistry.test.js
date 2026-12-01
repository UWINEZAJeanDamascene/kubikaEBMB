'use strict';

const {
  FEATURE_CODES,
  FEATURE_REGISTRY,
  FEATURE_STATUS,
  PACK_MANIFESTS,
  PACK_STATUS,
  RESTAURANT_PACK,
  isRestaurantPackAssignable,
} = require('../services/posRestaurantFeatureRegistry');

const featuresByCode = new Map(FEATURE_REGISTRY.map((feature) => [feature.code, feature]));

describe('Restaurant and Bar Till feature registry', () => {
  test('registers unique Restaurant-only feature codes and valid dependencies', () => {
    expect(new Set(FEATURE_CODES).size).toBe(FEATURE_CODES.length);
    for (const feature of FEATURE_REGISTRY) {
      expect(feature.code).toMatch(/^restaurant\./);
      for (const dependency of feature.dependencies) {
        expect(featuresByCode.has(dependency)).toBe(true);
      }
    }
  });

  test('defines independent Kitchen and Bar displays and audible ticket alerts', () => {
    expect(featuresByCode.get('restaurant.kitchen_display')).toBeDefined();
    expect(featuresByCode.get('restaurant.bar_display')).toBeDefined();
    expect(featuresByCode.get('restaurant.ticket_alerts').dependencies).toEqual([
      'restaurant.kitchen_display',
      'restaurant.bar_display',
    ]);
  });

  test('marks the Restaurant & Bar Till assignable when its required features are implemented', () => {
    expect(PACK_MANIFESTS['pack.restaurant']).toBe(RESTAURANT_PACK);
    expect(RESTAURANT_PACK).toMatchObject({
      code: 'pack.restaurant',
      name: 'Restaurant & Bar Till',
      status: PACK_STATUS.AVAILABLE,
    });
    expect(RESTAURANT_PACK.requiredFeatures).toEqual(FEATURE_CODES);
    expect(FEATURE_REGISTRY.every((feature) => feature.status === FEATURE_STATUS.IMPLEMENTED)).toBe(true);
    expect(isRestaurantPackAssignable()).toBe(true);
  });

  test('maps implemented features to their routes, screens, and permissions', () => {
    for (const feature of FEATURE_REGISTRY) {
      expect(feature.status).toBe(FEATURE_STATUS.IMPLEMENTED);
      expect(feature.routes.length).toBeGreaterThan(0);
      expect(feature.uiComponents.length).toBeGreaterThan(0);
      expect(feature.permissions.length).toBeGreaterThan(0);
      expect(Array.isArray(feature.jobs)).toBe(true);
      expect(feature.jobs).toEqual([]);
      expect(feature.tenantToggleable).toBe(false);
      for (const dependency of feature.dependencies) {
        expect(featuresByCode.get(dependency).status).toBe(FEATURE_STATUS.IMPLEMENTED);
      }
    }
  });

  test('records implemented order, report, and station-display entry points', () => {
    expect(featuresByCode.get('restaurant.orders')).toMatchObject({
      routes: expect.arrayContaining(['/pos/restaurant/orders', 'GET /restaurant/orders/overview']),
      uiComponents: ['RestaurantOrdersPage'],
      permissions: ['pos.till.sell'],
    });
    expect(featuresByCode.get('restaurant.reports')).toMatchObject({
      routes: expect.arrayContaining(['/pos/restaurant/reports', 'GET /restaurant/reports']),
      uiComponents: ['RestaurantReportsPage'],
      permissions: ['pos.report.x'],
    });
    expect(featuresByCode.get('restaurant.kitchen_display')).toMatchObject({
      routes: expect.arrayContaining(['/pos/restaurant/display/kitchen', 'GET /restaurant/stations/:station/tickets']),
      uiComponents: ['RestaurantStationDisplayPage'],
      permissions: ['pos.till.sell'],
    });
    expect(featuresByCode.get('restaurant.bar_display').routes).toContain('/pos/restaurant/display/bar');
  });

  test('maps training mode to register settings and restaurant order handling', () => {
    expect(featuresByCode.get('restaurant.training_mode')).toMatchObject({
      routes: expect.arrayContaining([
        '/pos/register-settings',
        'PATCH /registers/:registerId/training-mode',
        '/pos/restaurant/orders',
      ]),
      uiComponents: ['PosRegistersSettingsPage', 'RestaurantOrdersPage'],
      permissions: ['pos.admin:registers', 'pos.till.sell'],
    });
  });
});
