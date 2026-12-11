const { PermissionService, resolveUserRoles } = require('./authorize');
const { registerPermission } = require('../utils/permissionCatalog');

const ROLE_ONLY_MOUNTS = new Set([
  '/auth', '/companies', '/access', '/backups', '/subscriptions', '/testimonials',
]);

const POS_ACTIVITY_FEATURES = ['pos_retail', 'pos_wholesale', 'pos_pharmacy', 'pos_restaurant', 'pos_supermarket'];
const TENANT_FEATURE_BY_MOUNT = new Map([
  ['/products', 'inventory'], ['/categories', 'inventory'], ['/stock', 'inventory'],
  ['/stock/warehouses', 'inventory'], ['/stock/advanced', 'inventory'], ['/stock-transfers', 'inventory'],
  ['/stock-audits', 'inventory'], ['/batches', 'inventory'], ['/serial-numbers', 'inventory'],
  ['/suppliers', 'purchases'], ['/purchases', 'purchases'], ['/purchase-returns', 'purchases'],
  ['/clients', 'sales'], ['/customers', 'sales'], ['/quotations', 'sales'], ['/sales-orders', 'sales'],
  ['/pick-packs', 'sales'], ['/sales-invoices', 'sales'], ['/sales-legacy', 'sales'], ['/credit-notes', 'sales'],
  ['/delivery-notes', 'sales'], ['/recurring-templates', 'sales'], ['/recurring-invoices', 'sales'],
  ['/pos', 'sales'], ['/tills', 'sales'],
  ['/reports', 'reports'], ['/reports/daily', 'reports'], ['/reports/weekly', 'reports'],
  ['/reports/monthly', 'reports'], ['/reports/annual', 'reports'],
  ['/bank-accounts', 'finance'], ['/bank-reconciliation', 'finance'], ['/loans', 'finance'],
  ['/budgets', 'finance'], ['/expenses', 'finance'], ['/prepaid-expenses', 'finance'],
  ['/deferred-revenue', 'finance'], ['/petty-cash', 'finance'], ['/payables', 'purchases'],
  ['/ar', 'sales'], ['/ap', 'purchases'], ['/ar-reconciliation', 'sales'], ['/ap-reconciliation', 'purchases'],
  ['/interest', 'finance'], ['/journal-entries', 'finance'], ['/accounting', 'finance'],
  ['/account-mappings', 'finance'], ['/chart-of-accounts', 'finance'], ['/reconciliation', 'finance'],
  ['/gl-financials', 'reports'], ['/opening-balances', 'finance'], ['/periods', 'reports'],
  ['/taxes', 'finance'], ['/fixed-assets', 'finance'], ['/asset-categories', 'finance'],
  ['/payroll', 'payroll'], ['/payroll-runs', 'payroll'], ['/timesheets', 'payroll'],
  ['/employees', 'payroll'], ['/employee-advances', 'payroll'],
  ['/projects', 'projects'], ['/chat', 'ai_assistant'], ['/ai', 'ai_assistant'],
  ['/ai/reports', 'ai_assistant'], ['/ai/forecasts', 'ai_assistant'], ['/ai/observability', 'ai_assistant'],
]);

const TENANT_MODULE_BY_MOUNT = new Map([
  ['/products', 'Products and categories'], ['/categories', 'Products and categories'],
  ['/stock/warehouses', 'Warehouses'], ['/stock', 'Stock levels and movements'],
  ['/stock/advanced', 'Stock levels and movements'], ['/stock-transfers', 'Stock transfers'],
  ['/stock-audits', 'Stock audits'], ['/batches', 'Batches'], ['/serial-numbers', 'Serial numbers'],
  ['/suppliers', 'Suppliers'], ['/purchases', 'Purchase orders'], ['/purchase-returns', 'Purchase orders'],
  ['/clients', 'Clients'], ['/customers', 'Clients'], ['/quotations', 'Quotations'],
  ['/sales-orders', 'Sales orders'], ['/pick-packs', 'Pick and pack'], ['/sales-invoices', 'Invoices'],
  ['/sales-legacy', 'POS'], ['/pos', 'POS'], ['/tills', 'POS'], ['/credit-notes', 'Credit notes'],
  ['/delivery-notes', 'Delivery notes'], ['/recurring-templates', 'Recurring invoices'],
  ['/recurring-invoices', 'Recurring invoices'], ['/reports', 'Reports hub'],
  ['/reports/daily', 'Reports hub'], ['/reports/weekly', 'Reports hub'],
  ['/reports/monthly', 'Reports hub'], ['/reports/annual', 'Reports hub'],
  ['/bank-accounts', 'Bank accounts'], ['/bank-reconciliation', 'Bank accounts'],
  ['/journal-entries', 'Journal entries'], ['/accounting', 'Chart of accounts'],
  ['/account-mappings', 'Chart of accounts'], ['/chart-of-accounts', 'Chart of accounts'],
  ['/reconciliation', 'Chart of accounts'], ['/gl-financials', 'Financial reports'],
  ['/opening-balances', 'Chart of accounts'], ['/periods', 'Financial reports'],
  ['/petty-cash', 'Petty cash'], ['/expenses', 'Expenses'], ['/prepaid-expenses', 'Expenses'],
  ['/deferred-revenue', 'Expenses'], ['/payables', 'AR and AP'], ['/ar', 'AR and AP'], ['/ap', 'AR and AP'],
  ['/ar-reconciliation', 'AR and AP'], ['/ap-reconciliation', 'AR and AP'], ['/interest', 'Liabilities'],
  ['/fixed-assets', 'Fixed assets'], ['/asset-categories', 'Fixed assets'], ['/loans', 'Liabilities'],
  ['/budgets', 'Budgets'], ['/projects', 'Projects'], ['/payroll', 'Payroll runs'],
  ['/payroll-runs', 'Payroll runs'], ['/timesheets', 'Employees'], ['/employees', 'Employees'],
  ['/employee-advances', 'Employees'], ['/departments', 'Employees'], ['/backups', 'Backups and bulk data'],
]);

function normalizeApiMountPath(value) {
  return String(value || '')
    .replace(/^\/api(?:\/v1)?(?=\/|$)/, '')
    .replace(/\/+$/, '') || '/';
}

function posFeatureForType(value) {
  const type = String(value || '').trim().toLowerCase();
  if (type === 'pharmacy') return 'pos_pharmacy';
  if (type === 'restaurant' || type === 'bar' || type === 'resto') return 'pos_restaurant';
  if (type === 'wholesale' || type === 'wholesaler') return 'pos_wholesale';
  if (type === 'retail') return 'pos_retail';
  if (type === 'supermarket') return 'pos_supermarket';
  return null;
}

function sidebarAccessId(sectionId, href) {
  return `sidebar:${sectionId}:${href}`;
}

const SIDEBAR_IDS_BY_API_MOUNT = new Map([
  ['/products', [sidebarAccessId('inventory', '/products')]],
  ['/categories', [sidebarAccessId('inventory', '/categories')]],
  ['/stock', [sidebarAccessId('inventory', '/stock-levels'), sidebarAccessId('inventory', '/stock-movements')]],
  ['/stock/warehouses', [sidebarAccessId('inventory', '/warehouses'), sidebarAccessId('inventory', '/price-lists')]],
  ['/stock/advanced', [sidebarAccessId('inventory', '/stock-levels'), sidebarAccessId('inventory', '/stock-movements')]],
  ['/stock-transfers', [sidebarAccessId('inventory', '/stock-transfers')]],
  ['/stock-audits', [sidebarAccessId('inventory', '/stock-audits')]],
  ['/batches', [sidebarAccessId('inventory', '/batches')]],
  ['/serial-numbers', [sidebarAccessId('inventory', '/serial-numbers')]],
  ['/suppliers', [sidebarAccessId('supply', '/suppliers')]],
  ['/purchases', [sidebarAccessId('supply', '/purchase-orders'), sidebarAccessId('supply', '/purchases'), sidebarAccessId('supply', '/purchase-returns'), sidebarAccessId('supply', '/grn')]],
  ['/purchase-returns', [sidebarAccessId('supply', '/purchase-returns')]],
  ['/clients', [sidebarAccessId('sales', '/clients'), sidebarAccessId('pos-back-office', '/clients')]],
  ['/customers', [sidebarAccessId('sales', '/clients'), sidebarAccessId('pos-back-office', '/clients')]],
  ['/quotations', [sidebarAccessId('sales', '/quotations')]],
  ['/sales-orders', [sidebarAccessId('sales', '/sales-orders')]],
  ['/pick-packs', [sidebarAccessId('sales', '/pick-packs')]],
  ['/sales-invoices', [sidebarAccessId('sales', '/invoices')]],
  ['/sales-legacy', [sidebarAccessId('pos-till', '/pos/till'), sidebarAccessId('pos-till', '/pos/auth')]],
  ['/credit-notes', [sidebarAccessId('sales', '/credit-notes')]],
  ['/delivery-notes', [sidebarAccessId('sales', '/delivery-notes')]],
  ['/recurring-templates', [sidebarAccessId('sales', '/recurring-invoices')]],
  ['/recurring-invoices', [sidebarAccessId('sales', '/recurring-invoices')]],
  ['/reports', [sidebarAccessId('reports', '/reports')]],
  ['/reports/daily', [sidebarAccessId('reports', '/reports')]],
  ['/reports/weekly', [sidebarAccessId('reports', '/reports')]],
  ['/reports/monthly', [sidebarAccessId('reports', '/reports')]],
  ['/reports/annual', [sidebarAccessId('reports', '/reports')]],
  ['/bank-accounts', [sidebarAccessId('finance', '/bank-accounts')]],
  ['/bank-reconciliation', [sidebarAccessId('finance', '/bank-accounts')]],
  ['/chart-of-accounts', [sidebarAccessId('finance', '/chart-of-accounts')]],
  ['/account-mappings', [sidebarAccessId('finance', '/chart-of-accounts')]],
  ['/journal-entries', [sidebarAccessId('finance', '/journal')]],
  ['/accounting', [sidebarAccessId('finance', '/chart-of-accounts'), sidebarAccessId('finance', '/journal')]],
  ['/petty-cash', [sidebarAccessId('finance', '/petty-cash')]],
  ['/fixed-assets', [sidebarAccessId('finance', '/assets')]],
  ['/asset-categories', [sidebarAccessId('finance', '/assets')]],
  ['/loans', [sidebarAccessId('finance', '/liabilities')]],
  ['/expenses', [sidebarAccessId('finance', '/expenses')]],
  ['/budgets', [sidebarAccessId('projects', '/budgets'), sidebarAccessId('projects', '/budgets/settings')]],
  ['/projects', [sidebarAccessId('projects', '/projects')]],
  ['/payroll', [sidebarAccessId('payroll', '/payroll'), sidebarAccessId('payroll', '/payroll-runs')]],
  ['/payroll-runs', [sidebarAccessId('payroll', '/payroll-runs')]],
  ['/periods', [sidebarAccessId('reports', '/periods')]],
  ['/employees', [sidebarAccessId('payroll', '/employees')]],
  ['/timesheets', [sidebarAccessId('projects', '/timesheets'), sidebarAccessId('payroll', '/my-payroll')]],
  ['/departments', [sidebarAccessId('system', '/departments'), sidebarAccessId('payroll', '/employees')]],
  ['/users', [sidebarAccessId('system', '/users'), sidebarAccessId('system', '/roles')]],
  ['/roles', [sidebarAccessId('system', '/roles'), sidebarAccessId('pos-back-office', '/roles')]],
  ['/backups', [sidebarAccessId('system', '/backups')]],
  ['/imports', [sidebarAccessId('system', '/imports')]],
  ['/audit-trail', [sidebarAccessId('system', '/audit-trail')]],
  ['/audit-logs', [sidebarAccessId('system', '/audit-trail')]],
  ['/notifications', [sidebarAccessId('system', '/notifications/list')]],
  ['/currencies', [sidebarAccessId('system', '/currency-settings')]],
  ['/exchange-rates', [sidebarAccessId('system', '/currency-settings')]],
  ['/settings', [sidebarAccessId('system', '/company-settings')]],
  ['/ebm', [sidebarAccessId('system', '/ebm/control-center')]],
  ['/access', [sidebarAccessId('system', '/roles')]],
  ['/reports/daily', [sidebarAccessId('reports', '/reports')]],
  ['/reports/weekly', [sidebarAccessId('reports', '/reports')]],
  ['/reports/monthly', [sidebarAccessId('reports', '/reports')]],
  ['/reports/annual', [sidebarAccessId('reports', '/reports')]],
  ['/ar', [sidebarAccessId('sales', '/ar-receipts'), sidebarAccessId('sales', '/ar-aging')]],
  ['/ap', [sidebarAccessId('supply', '/ap-payments')]],
  ['/payables', [sidebarAccessId('supply', '/ap-payments')]],
  ['/ar-reconciliation', [sidebarAccessId('sales', '/ar-receipts'), sidebarAccessId('sales', '/ar-aging')]],
  ['/ap-reconciliation', [sidebarAccessId('supply', '/ap-payments')]],
  ['/prepaid-expenses', [sidebarAccessId('finance', '/expenses')]],
  ['/deferred-revenue', [sidebarAccessId('finance', '/expenses')]],
  ['/interest', [sidebarAccessId('finance', '/liabilities')]],
  ['/taxes', [sidebarAccessId('finance', '/expenses')]],
  ['/opening-balances', [sidebarAccessId('finance', '/chart-of-accounts')]],
  ['/reconciliation', [sidebarAccessId('finance', '/chart-of-accounts'), sidebarAccessId('finance', '/bank-accounts')]],
  ['/gl-financials', [sidebarAccessId('reports', '/reports')]],
  ['/employee-advances', [sidebarAccessId('payroll', '/employees')]],
  ['/payroll-runs', [sidebarAccessId('payroll', '/payroll-runs')]],
  ['/timesheets', [sidebarAccessId('projects', '/timesheets')]],
  ['/departments', [sidebarAccessId('system', '/departments'), sidebarAccessId('payroll', '/employees')]],
  ['/import', [sidebarAccessId('system', '/imports')]],
  ['/export', [sidebarAccessId('system', '/imports')]],
  ['/audit-logs', [sidebarAccessId('system', '/audit-trail')]],
]);

function posSidebarIds(req, systemTillType) {
  const path = String(req.path || '').toLowerCase();
  if (path.includes('/supermarket')) {
    return [sidebarAccessId('supermarket-till', '/pos/supermarket/till')];
  }
  if (path.includes('/restaurant')) {
    if (path.includes('/display/bar') || path.includes('/stations/bar')) return [sidebarAccessId('restaurant-till', '/pos/restaurant/display/bar')];
    if (path.includes('/display/grill') || path.includes('/stations/grill')) return [sidebarAccessId('restaurant-till', '/pos/restaurant/display/grill')];
    if (path.includes('/display') || path.includes('/stations')) return [sidebarAccessId('restaurant-till', '/pos/restaurant/display/kitchen')];
    if (path.includes('/reports')) return [sidebarAccessId('restaurant-till', '/pos/restaurant/reports')];
    if (path.includes('restaurant-setup') || path.includes('/admin/')) return [sidebarAccessId('restaurant-till', '/pos/admin/restaurant-setup')];
    return [sidebarAccessId('restaurant-till', '/pos/restaurant/orders')];
  }
  if (path.includes('/pharmacy')) {
    if (path.includes('/reports')) return [sidebarAccessId('pharmacy-till', '/pos/pharmacy/reports')];
    if (path.includes('pharmacy-setup') || path.includes('pharmacy-settings') || path.includes('/admin/')) {
      return [sidebarAccessId('pharmacy-till', '/pos/admin/pharmacy-setup')];
    }
    if (path.includes('/checkout')) return [sidebarAccessId('pharmacy-till', '/pos/pharmacy/checkout')];
    return [sidebarAccessId('pharmacy-till', '/pos/pharmacy/till')];
  }
  if (path.startsWith('/admin/')) {
    if (path.includes('restaurant-setup')) return [sidebarAccessId('restaurant-till', '/pos/admin/restaurant-setup')];
    if (path.includes('pharmacy-setup')) return [sidebarAccessId('pharmacy-till', '/pos/admin/pharmacy-setup')];
    if (path.includes('/offline')) return [sidebarAccessId('pos-back-office', '/pos/admin/offline')];
    if (path.includes('/register')) return [sidebarAccessId('pos-back-office', '/pos/register-settings')];
    if (path.includes('/devices')) return [sidebarAccessId('pos-back-office', '/pos/admin/devices')];
    if (path.includes('/discount-settings')) return [sidebarAccessId('pos-back-office', '/pos/admin/discount-settings')];
    if (path.includes('/accounting-settings')) return [sidebarAccessId('pos-back-office', '/pos/admin/accounting-settings')];
    if (path.includes('/shifts')) return [sidebarAccessId('pos-back-office', '/pos/admin/shifts')];
    if (path.includes('/approvals')) return [sidebarAccessId('pos-back-office', '/pos/admin/approvals')];
    if (path.includes('/reports')) return [sidebarAccessId('pos-back-office', '/pos/admin/reports')];
    if (path.includes('/audit')) return [sidebarAccessId('pos-back-office', '/pos/admin/audit')];
    if (path.includes('/security')) return [sidebarAccessId('pos-back-office', '/pos/admin/security')];
    return [sidebarAccessId('pos-back-office', '/pos/admin')];
  }
  if (path.startsWith('/auth')) {
    const requestedTillType = systemTillType || req.body?.systemTillType || req.body?.system_till_type || req.body?.tillType;
    const requestedTillFeature = posFeatureForType(requestedTillType);
    if (requestedTillFeature === 'pos_restaurant') return [sidebarAccessId('restaurant-till', '/pos/restaurant/orders')];
    if (requestedTillFeature === 'pos_pharmacy') return [sidebarAccessId('pharmacy-till', '/pos/pharmacy/till')];
    if (requestedTillFeature === 'pos_supermarket') return [sidebarAccessId('supermarket-till', '/pos/supermarket/till')];
    return [sidebarAccessId('pos-till', '/pos/auth')];
  }
  if (path.startsWith('/till')) {
    return [sidebarAccessId('pos-till', '/pos/till')];
  }
  const requestedTillType = systemTillType || req.body?.systemTillType || req.body?.system_till_type || req.body?.tillType;
  const requestedTillFeature = posFeatureForType(requestedTillType);
  if (requestedTillFeature === 'pos_restaurant') return [sidebarAccessId('restaurant-till', '/pos/restaurant/orders')];
  if (requestedTillFeature === 'pos_pharmacy') return [sidebarAccessId('pharmacy-till', '/pos/pharmacy/checkout')];
  if (requestedTillFeature === 'pos_supermarket') return [sidebarAccessId('supermarket-till', '/pos/supermarket/till')];
  if (requestedTillFeature === 'pos_retail' || requestedTillFeature === 'pos_wholesale') {
    return [sidebarAccessId('pos-till', '/pos/till')];
  }
  return [
    sidebarAccessId('pos-till', '/pos/till'),
    sidebarAccessId('restaurant-till', '/pos/restaurant/orders'),
    sidebarAccessId('pharmacy-till', '/pos/pharmacy/checkout'),
    sidebarAccessId('pos-back-office', '/pos/admin'),
  ];
}

function getRequiredSidebarIds(req, mountPath, systemTillType) {
  const path = String(req.path || '').toLowerCase();
  if (mountPath === '/pos') return posSidebarIds(req, systemTillType);
  if (mountPath === '/tills') {
    if (path.includes('pharmacy-mode')) return [sidebarAccessId('pharmacy-till', '/pos/pharmacy/till')];
    if (path.includes('restaurant-mode')) return [sidebarAccessId('restaurant-till', '/pos/restaurant/orders')];
    if (path.includes('/devices')) return [sidebarAccessId('pos-back-office', '/pos/admin/devices')];
    if (path.includes('/shifts')) return [sidebarAccessId('pos-back-office', '/pos/admin/shifts')];
    return [sidebarAccessId('pos-back-office', '/pos/register-settings')];
  }
  if (mountPath === '/stock') {
    const movementFeature = path.includes('movement') || path.includes('adjust') || path.includes('opening');
    return [sidebarAccessId('inventory', movementFeature ? '/stock-movements' : '/stock-levels')];
  }
  if (mountPath === '/stock/warehouses') {
    return [sidebarAccessId('inventory', path.includes('price-list') ? '/price-lists' : '/warehouses')];
  }
  if (mountPath === '/purchases') {
    if (path.includes('payment')) return [sidebarAccessId('supply', '/ap-payments')];
    if (path.includes('receive') || path.includes('receipt') || path.includes('grn') || path.includes('goods-received')) return [sidebarAccessId('supply', '/grn')];
    if (path.includes('return')) return [sidebarAccessId('supply', '/purchase-returns')];
    if (path.includes('purchase-order')) return [sidebarAccessId('supply', '/purchase-orders')];
    return [sidebarAccessId('supply', '/purchases'), sidebarAccessId('supply', '/purchase-orders')];
  }
  if (mountPath === '/users') {
    return path.includes('role')
      ? [sidebarAccessId('system', '/roles'), sidebarAccessId('pos-back-office', '/roles')]
      : [sidebarAccessId('system', '/users')];
  }
  if (mountPath === '/reports') {
    if (path.includes('pos-accounting')) return [sidebarAccessId('reports', '/reports/pos-accounting')];
    if (path.includes('profit-loss')) return [sidebarAccessId('reports', '/reports/profit-loss')];
    if (path.includes('balance-sheet')) return [sidebarAccessId('reports', '/reports/balance-sheet')];
    if (path.includes('cash-flow')) return [sidebarAccessId('reports', '/reports/cash-flow')];
    if (path.includes('financial-ratios')) return [sidebarAccessId('reports', '/reports/financial-ratios')];
    if (path.includes('debt-maturity')) return [sidebarAccessId('reports', '/reports/debt-maturity')];
    if (path.includes('period')) return [sidebarAccessId('reports', '/periods')];
  }
  if (mountPath === '/budgets' && (path.includes('setting') || path.includes('config'))) {
    return [sidebarAccessId('projects', '/budgets/settings')];
  }
  if (mountPath === '/ar' && (path.includes('aging') || path.includes('ageing'))) {
    return [sidebarAccessId('sales', '/ar-aging')];
  }
  if (mountPath === '/ar' && (path.includes('receipt') || path.includes('payment'))) {
    return [sidebarAccessId('sales', '/ar-receipts')];
  }
  return SIDEBAR_IDS_BY_API_MOUNT.get(mountPath) || [];
}

function createTenantPackageMiddleware() {
  const middleware = function tenantPackageAccess(req, res, next) {
    if (req.isPlatformAdmin || req.user?.role === 'platform_admin') return next();

    const mountPath = normalizeApiMountPath(req.baseUrl);
    const access = req.company?.feature_access || req.company?.featureAccess;
    const routePath = String(req.path || '').toLowerCase();
    const isPosMount = mountPath === '/pos' || mountPath === '/tills' || mountPath === '/sales-legacy';
    const explicitTillType = req.body?.systemTillType || req.body?.system_till_type || req.body?.tillType;
    let posFeature = null;
    let requireAnyPos = false;

    if (isPosMount) {
      if (routePath.includes('/restaurant') || routePath.includes('/bar')) posFeature = 'pos_restaurant';
      else if (routePath.includes('/pharmacy')) posFeature = 'pos_pharmacy';
      else if (routePath.includes('/supermarket')) posFeature = 'pos_supermarket';
      else if (explicitTillType) posFeature = posFeatureForType(explicitTillType);
      if (!posFeature) requireAnyPos = true;
    }

    const requiredFeature = TENANT_FEATURE_BY_MOUNT.get(mountPath);
    const requiredModule = TENANT_MODULE_BY_MOUNT.get(mountPath);
    const hasFeature = (key) => !access || typeof access !== 'object'
      || Object.keys(access).length === 0
      || !Object.prototype.hasOwnProperty.call(access, key)
      || Boolean(access[key]);

    if (requiredFeature && !hasFeature(requiredFeature)) {
      return res.status(404).json({ success: false, code: 'MODULE_NOT_FOUND', message: 'The requested module is not available.' });
    }
    if (posFeature && !hasFeature(posFeature)) {
      return res.status(404).json({ success: false, code: 'MODULE_NOT_FOUND', message: 'The requested till type is not available.' });
    }
    if (requireAnyPos && access && typeof access === 'object' && Object.keys(access).length > 0) {
      const configuredPosFeatures = POS_ACTIVITY_FEATURES.filter((key) => Object.prototype.hasOwnProperty.call(access, key));
      if (configuredPosFeatures.length > 0 && !configuredPosFeatures.some((key) => Boolean(access[key]))) {
        return res.status(404).json({ success: false, code: 'MODULE_NOT_FOUND', message: 'The requested till type is not available.' });
      }
    }

    const modules = req.company?.subscription_modules || req.company?.subscriptionModules;
    const hasExplicitSidebarPackage = Array.isArray(modules)
      && (modules.some((moduleName) => String(moduleName).startsWith('sidebar:')) || modules.includes('sidebar:__none__'));
    if (hasExplicitSidebarPackage) {
      const requiredSidebarIds = getRequiredSidebarIds(req, mountPath);
      const hasOnlyEmptySidebarPackage = modules.includes('sidebar:__none__')
        && !modules.some((moduleName) => String(moduleName).startsWith('sidebar:') && moduleName !== 'sidebar:__none__');
      if (hasOnlyEmptySidebarPackage && (requiredFeature || requiredModule || isPosMount || requiredSidebarIds.length > 0)) {
        return res.status(404).json({ success: false, code: 'MODULE_NOT_FOUND', message: 'No sidebar features are assigned to this company.' });
      }
      if (requiredSidebarIds.length > 0 && !requiredSidebarIds.some((id) => modules.includes(id))) {
        return res.status(404).json({ success: false, code: 'MODULE_NOT_FOUND', message: 'The requested sidebar feature is not available.' });
      }
    } else if (requiredModule && Array.isArray(modules) && modules.length > 0
      && !modules.some((moduleName) => String(moduleName).trim().toLowerCase() === requiredModule.toLowerCase())) {
      return res.status(404).json({ success: false, code: 'MODULE_NOT_FOUND', message: 'The requested module is not available.' });
    }

    return next();
  };
  middleware.tenantPackageAccessGuard = true;
  return middleware;
}

const tenantPackageMiddleware = createTenantPackageMiddleware();

const RESOURCE_ALIASES = new Map([
  ['/asset-categories', 'asset_categories'],
  ['/bank-reconciliation', 'bank_reconciliation'],
  ['/deferred-revenue', 'deferred_revenue'],
  ['/employees', 'employees'],
  ['/employee-advances', 'employee_advances'],
  ['/fixed-assets', 'fixed_assets'],
  ['/payables', 'ap_payments'],
  ['/purchase-returns', 'purchase_returns'],
  ['/recurring-templates', 'recurring_invoices'],
  ['/recurring-invoices', 'recurring_invoices'],
  ['/sales-legacy', 'sales'],
  ['/sales-invoices', 'sales_invoices'],
  ['/stock-audits', 'stock_audits'],
  ['/stock-transfers', 'stock_transfers'],
  ['/chart-of-accounts', 'chart_of_accounts'],
  ['/account-mappings', 'account_mappings'],
  ['/gl-financials', 'gl_financials'],
  ['/opening-balances', 'opening_balances'],
  ['/audit-logs', 'audit_logs'],
  ['/audit-trail', 'audit_trail'],
  ['/bank-accounts', 'bank_accounts'],
  ['/employee-advances', 'employee_advances'],
  // Payroll and payroll runs share the payroll permission contract in their
  // explicit route guards, so keep the inferred fallback aligned with it.
  ['/payroll-runs', 'payroll'],
  ['/timesheets', 'timesheets'],
  ['/petty-cash', 'petty_cash'],
  ['/ar-reconciliation', 'ar_reconciliation'],
  ['/ap-reconciliation', 'ap_reconciliation'],
  ['/periods', 'periods'],
  ['/tills', 'tills'],
  ['/pos', 'point_of_sale'],
  ['/stock/advanced', 'stock'],
  ['/stock/warehouses', 'warehouses'],
  ['/batches', 'stock'],
  ['/serial-numbers', 'stock'],
  ['/dashboard', 'reports'],
  ['/import', 'imports'],
  ['/export', 'exports'],
  ['/ar', 'ar_receipts'],
  ['/ap', 'ap_payments'],
  ['/ai/reports', 'ai_reports'],
  ['/ai/forecasts', 'ai_forecasts'],
  ['/ai/observability', 'ai_observability'],
]);

const WORKFLOW_ACTIONS = new Set([
  'acknowledge', 'approve', 'archive', 'assign', 'calculate', 'cancel', 'close',
  'confirm', 'delete', 'dispatch', 'export', 'file', 'generate', 'import', 'lock', 'open',
  'pay', 'post', 'process', 'receive', 'reconcile', 'remit', 'reopen', 'resolve',
  'restore', 'return', 'reverse', 'retry', 'run', 'send', 'submit', 'sync', 'unlock',
  'verify', 'void',
]);

function isSelfServiceRoute(mountPath, routePath) {
  const path = String(routePath || '').toLowerCase();
  if (path.split('/').some((segment) => segment === 'me' || segment === 'profile')) return true;
  if (mountPath === '/notifications' && [
    '/', '/unread-count', '/read-all', '/:id', '/:id/read',
  ].includes(path)) return true;
  return false;
}

function resourceForMount(mountPath) {
  if (RESOURCE_ALIASES.has(mountPath)) return RESOURCE_ALIASES.get(mountPath);
  if (mountPath.startsWith('/reports/')) return 'reports';
  if (mountPath.startsWith('/ai/')) {
    return `ai_${mountPath.slice(4).replace(/^\/+|\/+$/g, '').replace(/-/g, '_')}`;
  }
  return mountPath.replace(/^\/+|\/+$/g, '').replace(/-/g, '_').replace(/\//g, '_');
}

function actionFor(method, path) {
  const verb = String(method || '').toUpperCase();
  const segments = String(path || '').toLowerCase().split('/').filter(Boolean);
  const special = [...segments].reverse().find((part) => !part.startsWith(':') && WORKFLOW_ACTIONS.has(part));
  if (special && verb !== 'GET' && verb !== 'HEAD') return special;
  if ((segments.includes('export') || segments.includes('download')) && ['GET', 'HEAD'].includes(verb)) return 'export';
  if (verb === 'GET' || verb === 'HEAD') return 'read';
  if (verb === 'POST') return 'create';
  if (verb === 'PUT' || verb === 'PATCH') return 'update';
  if (verb === 'DELETE') return 'delete';
  return null;
}

function createModulePermissionMiddleware(resource, routePaths) {
  const middleware = async function modulePermissionFallback(req, res, next) {
    try {
      const roles = await resolveUserRoles(req.user);
      if (!roles.length) {
        return res.status(403).json({ success: false, error: 'ROLE_NOT_FOUND', message: 'User role not found' });
      }

      // Match the concrete route so e.g. POST /:id/approve requires approve,
      // while POST /:id still requires create only when that route was declared.
      const requestPath = req.path.replace(/\/+$/, '') || '/';
      const route = routePaths.find(({ method, path }) =>
        method === req.method.toLowerCase() && routePatternMatches(path, requestPath),
      );
      if (!route) return next();
      const action = route.action;

      if (!roles.some((role) => PermissionService.check(role, resource, action))) {
        return res.status(403).json({
          success: false,
          error: 'FORBIDDEN',
          message: `Your assigned roles do not allow '${action}' on '${resource}'.`,
          requiredPermission: { resource, action },
        });
      }

      req.userRoles = roles;
      req.userRole = roles[0];
      return next();
    } catch (error) {
      console.error('Module permission error:', error);
      return res.status(500).json({ success: false, error: 'AUTHORIZATION_ERROR', message: 'Could not verify module permissions.' });
    }
  };
  middleware.rbacPermissionGuard = true;
  return middleware;
}

function routePatternMatches(routePath, requestPath) {
  if (typeof routePath !== 'string') return false;
  const expected = routePath.split('/').filter(Boolean);
  const actual = requestPath.split('/').filter(Boolean);
  if (expected.length !== actual.length) return false;
  return expected.every((segment, index) => segment.startsWith(':') || segment === actual[index]);
}

/**
 * Add permission catalog entries and a default method-based guard to protected
 * API routers that have not declared any resource/action guards of their own.
 * New protected routers mounted under apiRouter are picked up automatically.
 */
function prepareMountedModule(router, mountPath) {
  if (!router || !Array.isArray(router.stack) || typeof mountPath !== 'string') return false;
  let protectIndex = router.stack.findIndex((layer) =>
    layer.handle?.name === 'protect' || layer.name === 'protect',
  );
  if (protectIndex < 0) {
    let inserted = false;
    for (const layer of router.stack) {
      const route = layer.route;
      if (!route || !Array.isArray(route.stack)) continue;
      for (let index = 0; index < route.stack.length; index += 1) {
        const authLayer = route.stack[index];
        if (authLayer.handle?.name !== 'protect' && authLayer.name !== 'protect') continue;
        if (route.stack[index + 1]?.handle?.tenantPackageAccessGuard) continue;
        const packageLayer = Object.assign(Object.create(Object.getPrototypeOf(authLayer)), authLayer);
        packageLayer.handle = tenantPackageMiddleware;
        packageLayer.name = tenantPackageMiddleware.name;
        route.stack.splice(index + 1, 0, packageLayer);
        inserted = true;
        index += 1;
      }
    }
    return inserted;
  }

  if (!router.stack.some((layer) => layer.handle?.tenantPackageAccessGuard)) {
    router.use(tenantPackageMiddleware);
    const packageLayer = router.stack.pop();
    router.stack.splice(protectIndex + 1, 0, packageLayer);
    protectIndex += 1;
  }
  if (ROLE_ONLY_MOUNTS.has(mountPath)) return true;

  const resource = resourceForMount(mountPath);
  const routePaths = [];
  const permissionPairs = [];
  for (let index = protectIndex + 1; index < router.stack.length; index += 1) {
    const route = router.stack[index].route;
    if (!route) continue;
    const paths = Array.isArray(route.path) ? route.path : [route.path];
    for (const method of Object.keys(route.methods || {})) {
      for (const path of paths) {
        if (isSelfServiceRoute(mountPath, path)) continue;
        const methodHandlers = (route.stack || []).filter((handler) =>
          !handler.method || handler.method === method,
        );
        const action = actionFor(method, path);
        if (!action) continue;
        // The route already declares its own permission contract; that
        // middleware registers its resource/action pair when the router loads.
        // Only infer a module permission for routes with no explicit guard.
        if (methodHandlers.some((handler) => handler.handle?.rbacPermissionGuard || handler.handle?.roleGuard)) continue;
        permissionPairs.push({ resource, action });
        routePaths.push({ method: method.toLowerCase(), path, action });
      }
    }
  }
  if (!routePaths.length) return false;

  for (const pair of permissionPairs) registerPermission(pair.resource, pair.action);

  // Append through Express so it creates a compatible router layer, then move
  // that layer directly after authentication and before protected endpoints.
  router.use(createModulePermissionMiddleware(resource, routePaths));
  const permissionLayer = router.stack.pop();
  router.stack.splice(protectIndex + 1, 0, permissionLayer);
  return true;
}

module.exports = { prepareMountedModule, getRequiredSidebarIds, posFeatureForType };
