'use strict';

const PHARMACY_PERMISSIONS = Object.freeze([
  'pharmacy.till.sell',
  'pharmacy.dispensing.review',
  'pharmacy.prescription.capture',
  'pharmacy.prescription.view',
  'pharmacy.patient.view',
  'pharmacy.settings.manage',
  'pharmacy.audit.read',
  'pharmacy.insurance.view',
  'pharmacy.insurance.coverage',
  'pharmacy.insurance.claims',
  'pharmacy.insurance.settlement',
  'pharmacy.credit.sell',
]);

const PHARMACY_ROLES = Object.freeze({
  cashier: Object.freeze([
    ...PHARMACY_PERMISSIONS,
  ]),
  pharmacist: Object.freeze([
    'pharmacy.till.sell',
    'pharmacy.dispensing.review',
    'pharmacy.prescription.capture',
    'pharmacy.prescription.view',
    'pharmacy.patient.view',
    'pharmacy.insurance.view',
    'pharmacy.insurance.coverage',
    'pharmacy.insurance.claims',
  ]),
  manager: Object.freeze([
    'pharmacy.till.sell',
    'pharmacy.dispensing.review',
    'pharmacy.prescription.capture',
    'pharmacy.prescription.view',
    'pharmacy.patient.view',
    'pharmacy.settings.manage',
    'pharmacy.audit.read',
    'pharmacy.insurance.view',
    'pharmacy.insurance.coverage',
    'pharmacy.insurance.claims',
    'pharmacy.insurance.settlement',
    'pharmacy.credit.sell',
  ]),
  owner: Object.freeze([
    ...PHARMACY_PERMISSIONS,
  ]),
});

const FEATURE_REGISTRY = Object.freeze([
  Object.freeze({
    code: 'pharmacy.base',
    name: 'Pharmacy Till foundation',
    category: 'foundation',
    status: 'implemented',
    requiredByStage: 1,
  }),
  Object.freeze({
    code: 'pharmacy.prescription-dispensing',
    name: 'Prescription review and dispensing records',
    category: 'clinical-workflow',
    status: 'implemented',
    requiredByStage: 5,
  }),
  Object.freeze({
    code: 'pharmacy.insurance-credit',
    name: 'Manual insurer claims and customer credit',
    category: 'insurance-and-credit',
    status: 'implemented',
    requiredByStage: 7,
  }),
  Object.freeze({
    code: 'pharmacy.returns-recalls-corrections',
    name: 'Returns, recalls, and safe stock corrections',
    category: 'returns-and-safety',
    status: 'implemented',
    requiredByStage: 8,
  }),
  Object.freeze({
    code: 'pharmacy.reports-automation',
    name: 'Pharmacy operational reports and daily snapshots',
    category: 'reports-and-automation',
    status: 'implemented',
    requiredByStage: 9,
  }),
  Object.freeze({
    code: 'pharmacy.batch-customer-trace',
    name: 'Invoice-to-batch recall trace',
    category: 'inventory-and-recall',
    status: 'implemented',
    requiredByStage: 8,
  }),
  Object.freeze({
    code: 'pharmacy.cold-chain-monitoring',
    name: 'Temperature logs, excursion alerts, and quarantine review',
    category: 'inventory-and-safety',
    status: 'implemented',
    requiredByStage: 8,
  }),
]);

module.exports = {
  FEATURE_REGISTRY,
  PHARMACY_PERMISSIONS,
  PHARMACY_ROLES,
};
