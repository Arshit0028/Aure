/**
 * Sales permissions, expressed in terms of the permissions this application already has.
 *
 * The application's scheme is `<module>.<action>` — `sales.read`, `sales.approve`,
 * `production.update` — expanded from role templates, with `*` meaning everything. This
 * module keeps its own granular vocabulary because it reads precisely at the call site
 * (`can('sales.quotation.revise')` says what it means), but every key resolves to the native
 * permissions that actually grant it. Nothing needs seeding, and a role edited in the
 * existing admin screen immediately means what it says here.
 *
 * Inventing a parallel vocabulary was tried and does not work: `expand(['*'])` produces only
 * the two-part keys, so even a full administrator failed every check.
 */

export const SALES_RESOURCES = [
  'lead', 'customer', 'followup', 'quotation', 'revision', 'annexure', 'email',
  'proforma', 'order', 'production', 'store', 'handoff', 'dispatch', 'invoice',
  'attachment', 'report', 'template'
];

/**
 * Actions this module distinguishes.
 *
 * `accept`, `reject`, `revise`, `convert`, `punch`, `handoff` and `send` are workflow verbs
 * rather than CRUD ones. They map onto native actions below, but keeping them separate here
 * means a route says what it is doing rather than what database operation it happens to use.
 */
export const SALES_ACTIONS = [
  'view', 'create', 'edit', 'delete', 'duplicate', 'cancel', 'export',
  'send', 'accept', 'reject', 'revise', 'convert', 'punch', 'handoff',
  /*
   * `approve` is new, and it is the only action here that maps to the native
   * `approve` rather than to `update`. Everything else in this list is work a
   * salesperson does; approving is the moment somebody else signs off — a terms
   * template going live, a discount past the desk's limit. Mapping it to
   * `update` like its neighbours would have meant anyone who can edit can also
   * approve, which is the gate not existing.
   */
  'approve'
];

/** Granular action → native action. */
const ACTION_TO_NATIVE = {
  view: 'read',
  create: 'create',
  edit: 'update',
  delete: 'delete',
  cancel: 'cancel',
  export: 'export',
  // Duplicating writes a new document, so it needs create rather than read.
  duplicate: 'create',
  // Emailing a document changes its state — it locks and records a send.
  send: 'update',
  // Recording what a customer decided is an edit to the quotation.
  accept: 'update',
  reject: 'update',
  approve: 'approve',
  // A revision is a new document in an existing chain.
  revise: 'create',
  // Converting and punching create a downstream document.
  convert: 'create',
  punch: 'create',
  handoff: 'update'
};

/**
 * Which native module owns each resource.
 *
 * Production and store are the interesting cases: those desks are worked by people whose
 * roles carry no `sales.*` beyond read. Listing several modules means any one grants it,
 * which lets a planner acknowledge a handoff without gaining the ability to edit a quotation.
 */
const RESOURCE_MODULES = {
  lead: ['sales'],
  customer: ['sales'],
  followup: ['sales'],
  quotation: ['sales'],
  revision: ['sales'],
  annexure: ['sales'],
  email: ['sales'],
  proforma: ['sales', 'accounts'],
  order: ['sales'],
  invoice: ['sales', 'accounts'],
  attachment: ['sales', 'files'],
  /* Sales never hands work to Production or the store directly: an order reaches them through
     Design (design handover → production handover). Raising or progressing a handoff is the
     production / store desk's own permission; Sales keeps read access to see where it stands. */
  production: ['production'],
  store: ['inventory'],
  /*
   * `handoff` is the board itself rather than either leg of it.
   *
   * It exists because the frontend was already asking for `sales.handoff.edit`
   * in HandoffBoard.jsx and HandoffDetail.jsx, and there was no such resource —
   * `hasSalesPermission` fails closed on an unknown key, so those buttons were
   * hidden from every production and store user who is meant to press them, and
   * visible only to administrators, who reach them through `sales.admin`. The
   * routes behind the buttons check `sales.production.handoff` /
   * `sales.store.handoff`, both of which are real, so the API would have
   * honoured a click the UI never offered.
   *
   * Rather than edit the two screens to name one desk — which would mean
   * choosing which of production and store to lie to — the resource is the board
   * and either desk's write permission grants it.
   */
  handoff: ['production', 'inventory'],
  dispatch: ['dispatch', 'sales'],
  report: ['reports', 'sales'],
  /*
   * Configuration templates sat under `admin` alone, which made
   * `sales.template.approve` resolve to admin-only — so the one person who
   * understands what a payment-terms clause commits the company to, the sales
   * manager, could not sign one off. Adding `sales` lets the desk that owns the
   * terms approve them; an administrator still can, through admin.
   */
  template: ['admin', 'sales']
};

const RESOURCE_LABELS = {
  lead: 'Leads', customer: 'Customers', followup: 'Follow-ups', quotation: 'Quotations',
  revision: 'Quotation revisions', annexure: 'Annexures', email: 'Customer email',
  proforma: 'Proforma invoices', order: 'Sales orders', production: 'Production handoff',
  store: 'Store handoff', dispatch: 'Dispatch', invoice: 'Invoices',
  attachment: 'Attachments', report: 'Reports & dashboard', template: 'Configuration',
  handoff: 'Handoff board'
};

function buildRequirements() {
  const map = {};

  for (const resource of SALES_RESOURCES) {
    const modules = RESOURCE_MODULES[resource] || ['sales'];
    for (const action of SALES_ACTIONS) {
      const native = ACTION_TO_NATIVE[action];
      const grants = modules.map((m) => `${m}.${native}`);

      // A read-only role should still be able to open a PDF or export a list.
      if (action === 'view' || action === 'export') grants.push('reports.read');

      map[`sales.${resource}.${action}`] = [...new Set([...grants, 'admin.update'])];
    }
  }

  map['sales.admin'] = ['admin.update'];
  map['sales.viewall'] = ['sales.read', 'admin.read'];
  map['sales.discount.extra'] = ['sales.approve', 'admin.update'];

  return map;
}

export const SALES_REQUIREMENTS = buildRequirements();
export const SALES_PERMISSION_KEYS = Object.keys(SALES_REQUIREMENTS);

export const SALES_PERMISSIONS = SALES_PERMISSION_KEYS.map((key) => {
  const [, resource, action] = key.split('.');
  return {
    key,
    module: 'sales',
    resource,
    action,
    label: RESOURCE_LABELS[resource] ? `${RESOURCE_LABELS[resource]} — ${action}` : key,
    grantedBy: SALES_REQUIREMENTS[key]
  };
});

/**
 * The seven roles the brief names, mapped onto the role codes this application actually has.
 *
 * Advisory only — nothing is written to the database. The roles already carry the native
 * permissions that matter, and this table exists so the admin screen and the documentation
 * can say which existing role plays which part.
 */
export const SALES_ROLE_PRESETS = [
  { role: 'Admin', code: 'ADMIN', note: 'Everything, including configuration.' },
  { role: 'Sales Manager', code: 'MANAGEMENT', note: 'Full sales access plus oversight of the team.' },
  { role: 'Salesperson', code: 'SALES', note: 'Leads, quotations, revisions, sending, acceptance, order punching.' },
  { role: 'Finance', code: 'ACCOUNTS', note: 'Proformas, advances, invoices. Reads the rest.' },
  { role: 'Production', code: 'PRODUCTION_PLANNER', note: 'Works production handoffs.' },
  { role: 'Store', code: 'STORE', note: 'Works material requirements.' },
  { role: 'Management', code: 'MANAGEMENT', note: 'Reads everything, owns reporting.' }
];

/* ------------------------------------------------------------------ *
 * Checks
 * ------------------------------------------------------------------ */

function heldBy(user) {
  if (user?.permissionSet instanceof Set) return user.permissionSet;
  return new Set(user?.permissions || []);
}

/** True when the user holds any native permission that grants this granular key. */
export function hasSalesPermission(user, key) {
  if (!user) return false;
  const held = heldBy(user);
  if (held.has('*') || held.has(key)) return true;

  const required = SALES_REQUIREMENTS[key];
  if (!required) {
    // Fail closed: a typo in a route should refuse, not wave the request through.
    console.warn(`[sales] Unknown permission key "${key}" — refusing. Add it to SALES_REQUIREMENTS.`);
    return false;
  }
  return required.some((native) => held.has(native));
}

/** Every granular key this user satisfies. Used by /whoami and by the frontend. */
export function grantedSalesPermissions(user) {
  return SALES_PERMISSION_KEYS.filter((key) => hasSalesPermission(user, key));
}

/**
 * Row-level scope.
 *
 * The brief asks that "sales users only access permitted leads and documents". This
 * application has no territory structure, so the boundary available is ownership: a
 * salesperson sees what they own, anyone with `sales.viewall` or a management-level role
 * sees everything. `user.scope` is set by the identity middleware.
 */
export function scopeQuery(user, field = 'owner') {
  const held = heldBy(user);
  if (held.has('*') || held.has('admin.read') || held.has('sales.viewall')) return {};

  const scope = user?.scope || 'ALL';
  if (scope === 'ALL') return {};
  if (scope === 'TEAM') {
    const team = (user.teamMemberIds || []).concat([user._id]);
    return { [field]: { $in: team } };
  }
  return { [field]: user._id };
}

export default {
  SALES_RESOURCES, SALES_ACTIONS, SALES_PERMISSIONS, SALES_PERMISSION_KEYS,
  SALES_REQUIREMENTS, SALES_ROLE_PRESETS,
  hasSalesPermission, grantedSalesPermissions, scopeQuery
};
