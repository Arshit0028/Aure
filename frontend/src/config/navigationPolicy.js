/** Effective VIEW permissions only. A shared child screen must not unlock another desk. */
export const MODULE_READ = Object.freeze({
  overview: [],
  projects: ['projects.read'],
  equipment: ['projects.read', 'sales.read', 'production.read'],
  sop: ['projects.read', 'production.read', 'sales.read', 'accounts.read', 'inventory.read', 'quality.read', 'dispatch.read'],
  sales: ['sales.read'],
  hr: ['hr.read'],
  costing: ['design.read', 'costing.read'],
  purchase: ['purchase.read'],
  store: ['inventory.read'],
  production: ['production.read'],
  quality: ['quality.read'],
  upkeep: ['maintenance.read'],
  dispatch: ['dispatch.read'],
  finance: ['accounts.read'],
  financePortal: ['finance.read'],
  admin: ['admin.read'],
  gate: ['gate.read'],
});

/**
 * Job-role to authorized ModuleShell module mapping used for strict National Portal enforcement.
 * Background cross-desk `*.read` permissions (e.g. Purchase reading stock/accounts for PO lookups)
 * continue to power in-screen lookups without cluttering the user's sidebar with ungranted modules.
 */
export const ROLE_MODULES = Object.freeze({
  ADMIN: ['*'],
  PLANT_HEAD: ['*'],
  MANAGEMENT: ['*'],
  PROJECT_SUPERVISOR: ['projects', 'sop'],
  PROJECT_POINT_MANAGER: ['projects'],
  PROJECT_MANAGER: ['projects', 'equipment', 'sop'],
  PROJECT_APPROVER: ['projects'],
  PROJECT_STORE: ['projects', 'store'],
  PROJECT_ACCOUNTS: ['projects', 'finance'],
  PROJECT_VIEWER: ['projects'],
  SALES: ['sales', 'equipment'],
  SALES_MANAGER: ['sales', 'equipment', 'sop'],
  DESIGN_ENGINEERING: ['costing', 'equipment'],
  DESIGN_APPROVER: ['costing', 'equipment'],
  COSTING: ['costing'],
  COSTING_ADMIN: ['costing'],
  COSTING_USER: ['costing'],
  PURCHASE: ['purchase'],
  PURCHASE_MANAGER: ['purchase'],
  STORE: ['store'],
  STORE_MANAGER: ['store', 'sop'],
  PRODUCTION_OPERATOR: ['production', 'sop'],
  PRODUCTION_PLANNER: ['production', 'equipment', 'sop'],
  PRODUCTION_MANAGER: ['production', 'equipment', 'sop'],
  QUALITY: ['quality', 'sop'],
  MAINTENANCE: ['upkeep'],
  DISPATCH: ['dispatch', 'sop'],
  ACCOUNTS: ['finance'],
  ACCOUNTS_MANAGER: ['finance'],
  FINANCE_VIEWER: ['financePortal'],
  FINANCE_OFFICER: ['financePortal'],
  FINANCE_MANAGER: ['financePortal'],
  HR_EXECUTIVE: ['hr'],
  HR_MANAGER: ['hr'],
});

/** Permission domains that confer active operational ownership of each module in National Portal. */
export const MODULE_DOMAINS = Object.freeze({
  projects: ['projects'],
  equipment: ['sales', 'production', 'design'],
  sop: ['production', 'quality', 'dispatch'],
  sales: ['sales'],
  hr: ['hr'],
  costing: ['design', 'costing'],
  purchase: ['purchase'],
  store: ['inventory'],
  production: ['production'],
  quality: ['quality'],
  upkeep: ['maintenance'],
  dispatch: ['dispatch'],
  finance: ['accounts'],
  financePortal: ['finance'],
  admin: ['admin'],
  gate: ['gate'],
});

const ACTIVE_ACTIONS = new Set(['create', 'update', 'post', 'approve', 'cancel', 'import', 'delete', 'export']);
const DIRECT_MODULES = new Set([
  'projects', 'sales', 'hr', 'costing', 'purchase', 'store',
  'production', 'quality', 'upkeep', 'dispatch', 'finance', 'financePortal', 'admin', 'gate',
]);

export function moduleReadAllowed(module, allowed) {
  if (module.always) return true;
  if (allowed.has('*')) return true;
  const keys = MODULE_READ[module.id] || [];
  return keys.some((k) => allowed.has(k));
}

function hasActivePermissionInModule(moduleId, allowed) {
  const domains = MODULE_DOMAINS[moduleId] || [];
  for (const perm of allowed) {
    if (perm === '*') return true;
    const dot = perm.indexOf('.');
    if (dot <= 0) continue;
    const domain = perm.slice(0, dot);
    const action = perm.slice(dot + 1);
    if (domains.includes(domain) && (action === '*' || ACTIVE_ACTIONS.has(action))) {
      return true;
    }
  }
  return false;
}

function extraGrantsModule(moduleId, extraSet) {
  if (!extraSet.size) return false;
  if (extraSet.has('*')) return true;
  // Explicit read-only exceptions unlock direct domain modules (not cross-cutting equipment/sop hubs unless operational).
  const domains = MODULE_DOMAINS[moduleId] || [];
  for (const perm of extraSet) {
    const dot = perm.indexOf('.');
    if (dot <= 0) continue;
    const domain = perm.slice(0, dot);
    const action = perm.slice(dot + 1);
    if (!domains.includes(domain)) continue;
    if (DIRECT_MODULES.has(moduleId)) return true;
    if (action === '*' || ACTIVE_ACTIONS.has(action)) return true;
  }
  return false;
}

/**
 * Computes the strict set of ModuleShell module IDs allowed for a National Portal user
 * based on Job Roles, active operational permissions, and explicit admin overrides.
 * Returns `null` when unrestricted (Admin / Plant Head / Management).
 */
export function authorizedNationalModules(permissions = [], roles = [], extraPermissions = []) {
  const allowed = new Set(permissions || []);
  const roleList = (roles || []).map((r) => String(r || '').toUpperCase());
  const extraSet = new Set(extraPermissions || []);

  if (
    allowed.has('*')
    || allowed.has('admin.read')
    || allowed.has('approvals.approve')
    || roleList.some((r) => ROLE_MODULES[r]?.includes('*'))
  ) {
    return null;
  }

  const granted = new Set(['overview']);
  let hasKnownRole = false;
  for (const code of roleList) {
    const mapped = ROLE_MODULES[code];
    if (mapped) {
      hasKnownRole = true;
      for (const modId of mapped) granted.add(modId);
    }
  }

  for (const modId of Object.keys(MODULE_DOMAINS)) {
    if (hasActivePermissionInModule(modId, allowed) || extraGrantsModule(modId, extraSet)) {
      granted.add(modId);
    }
  }

  // Fallback for custom read-only roles not listed in ROLE_MODULES (e.g. external client viewer role):
  // grant only the direct domain module(s) matching their read permission, never unrelated desks.
  if (!hasKnownRole && granted.size === 1) {
    for (const modId of DIRECT_MODULES) {
      const keys = MODULE_READ[modId] || [];
      if (keys.some((k) => allowed.has(k))) granted.add(modId);
    }
  }

  return granted;
}

export function filterNavigation(
  modules,
  permissions,
  roles = [],
  { national = false, strictNational = false, extraPermissions = [] } = {},
) {
  const allowed = new Set(permissions || []);
  const strictSet = national && strictNational
    ? authorizedNationalModules(permissions, roles, extraPermissions)
    : null;
  const plantOk = (x) => (!x.nationalOnly || national) && (!x.nemrOnly || !national);
  const moduleAuthorized = (m) => {
    if (!plantOk(m) || !moduleReadAllowed(m, allowed)) return false;
    if (!strictSet) return true;
    return m.always === true || strictSet.has(m.id);
  };
  const may = (i) =>
    plantOk(i)
    && (!i.roles || i.roles.some((r) => roles.includes(r)))
    && (!i.perm || [].concat(i.perm).some((p) => allowed.has(p) || allowed.has('*')));
  const menu = (i) =>
    !i.menu
    || (typeof i.menu === 'function'
      ? i.menu(allowed)
      : [].concat(i.menu).some((p) => allowed.has(p) || allowed.has('*')));

  return modules
    .filter(moduleAuthorized)
    .map((m) => {
      const sections = m.sections
        .map((s) => ({ ...s, items: s.items.filter((i) => !i.hidden && may(i) && menu(i)) }))
        .filter((s) => s.items.length);
      const items = sections.flatMap((s) => s.items);
      const home = items.some((i) => i.to === m.home) ? m.home : items[0]?.to;
      return { ...m, home, sections };
    })
    .filter((m) => m.home && m.sections.length);
}
