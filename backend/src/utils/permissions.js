/**
 * The permission vocabulary, and the roles built from it.
 *
 * Format is `<module>.<action>`, checked server-side on every request. The
 * client receives the expanded set and uses it to hide what it cannot reach,
 * but that is a courtesy — nothing is enforced there and nothing needs to be.
 *
 * ── What changed, and why ──────────────────────────────────────────────────
 *
 * The previous templates had a structural hole: only ADMIN and MANAGEMENT held
 * any `*.approve` permission. Every approval in the plant — a sales order, a
 * requisition, a purchase order, a design revision — funnelled through the same
 * two roles. In practice that means one of two things happens, and both are
 * bad. Either approvals queue behind whoever holds the admin login, or everyone
 * who needs to approve anything is made an admin, and the permission model
 * stops describing reality.
 *
 * So approving is now its own role per desk. A buyer raises; a purchase manager
 * approves. The two are deliberately not the same person, because the entire
 * point of an approval gate is that someone other than the requester looks at
 * it. A plant small enough that one person does both can assign both roles to
 * them — that is a decision they make explicitly, rather than one the software
 * makes for them by accident.
 *
 * ── Rules that shaped the grants ───────────────────────────────────────────
 *
 * Read across, write down. Most desks need to *see* neighbouring modules to do
 * their own job: the store cannot plan without seeing purchase orders inbound.
 * Almost none of them need to write there. So `*.read` is granted generously
 * and `create`/`update`/`post` narrowly.
 *
 * `post` is separated from `update` throughout. Posting writes the stock ledger
 * or the journal, and those are append-only — a mistake is corrected with a
 * reversing entry, never an edit. Someone who can amend a draft is not
 * automatically someone who can commit it.
 *
 * Store does not get `purchase.create`. It raises requisitions through
 * `inventory.update`, which is the permission for "I work in the store". If it
 * held `purchase.create` it could also raise purchase orders, which is the
 * buyer's job and sits on the far side of the approval gate.
 */

export const MODULES = [
  "admin",
  "sales",
  "projects",
  "purchase",
  "inventory",
  "accounts",
  "finance",
  "production",
  "design",
  "quality",
  "maintenance",
  "dispatch",
  "reports",
  "ai",
  "approvals",
  "files",
  "costing",
  "profit",
  "hr",
  "gate",
];

/** Human labels, used by the roles screen so nobody has to decode `ai.read`. */
export const MODULE_META = {
  admin: {
    label: "Administration",
    hint: "Users, roles, policies and plant setup",
  },
  sales: { label: "Sales", hint: "Leads, quotations, orders, invoices" },
  projects: { label: "National projects", hint: "National-only project BOQ, materials, billing and approval controls" },
  costing: { label: "Costing & pricing", hint: "Costing requests, cost sheets, price floors" },
  gate: { label: "Gate security", hint: "Vehicles in and out, inward entries, outward gate passes" },
  hr: { label: "HR", hint: "Employees, attendance, leave, holidays — personal data" },
  profit: { label: "Profit & margins", hint: "Profit per work order and product — admin and finance only" },
  purchase: {
    label: "Purchase",
    hint: "Requisitions, enquiries, orders, bills",
  },
  inventory: { label: "Store", hint: "Stock, movements and the ledger" },
  accounts: { label: "Finance", hint: "Journals, ledgers and reports" },
  finance: { label: "Finance Portal", hint: "Bank guarantees, financial vaults, compliance & obligations — Admin & authorised users only" },
  production: { label: "Production", hint: "BOMs, work orders, output" },
  design: { label: "Design control", hint: "Drawing packages and revisions" },
  quality: { label: "Quality", hint: "Inspections and non-conformance" },
  maintenance: { label: "Maintenance", hint: "Machines and breakdowns" },
  dispatch: { label: "Dispatch", hint: "Shipments and delivery" },
  reports: { label: "Reports", hint: "Cross-module reporting" },
  ai: { label: "Copilot", hint: "AI assistance and extraction" },
  approvals: { label: "Approvals", hint: "The approval queue itself" },
  files: { label: "Files", hint: "Attachments and uploads" },
};

export const ACTIONS = [
  "read",
  "create",
  "update",
  "delete",
  "approve",
  "post",
  "cancel",
  "import",
  "export",
];

export const ACTION_META = {
  read: { label: "View", hint: "See records and reports" },
  create: { label: "Create", hint: "Raise new documents" },
  update: { label: "Edit", hint: "Amend a document before it is committed" },
  delete: { label: "Delete", hint: "Soft-delete a record" },
  approve: {
    label: "Approve",
    hint: "Decide on a document someone else raised",
  },
  post: {
    label: "Post",
    hint: "Commit to the stock ledger or the journals — cannot be edited afterwards",
  },
  cancel: {
    label: "Cancel",
    hint: "Withdraw a document that has not been actioned",
  },
  import: { label: "Import", hint: "Bulk load from a file" },
  export: { label: "Export", hint: "Download data out of the system" },
};

export const ALL_PERMISSIONS = MODULES.flatMap((m) =>
  ACTIONS.map((a) => `${m}.${a}`),
);

/* -------------------------------------------------------------------------- *
 * Building blocks
 *
 * Named fragments rather than repeated literals, because the cost of the old
 * templates was not their length — it was that `'files.create', 'files.read'`
 * appeared eleven times and one of them was going to be missed.
 * -------------------------------------------------------------------------- */

/**
 * Everyone who logs in needs these. Attachments, and their own approval queue.
 *
 * `approvals.read` is the queue screen. `approvals.approve` is deliberately not
 * here and is not granted to desk managers either: it means "may decide on any
 * document in the queue, whichever module raised it", which is a cross-desk
 * power. A purchase manager approves purchase documents through
 * `purchase.approve`. Handing them `approvals.approve` as well would let them
 * sign off a design revision, which nobody intended.
 */
const BASE = ["files.read", "files.create", "approvals.read"];

/** Desk roles that read reports and use the assistant. */
const DESK = [...BASE, "reports.read", "ai.read"];

const readOnly = (...mods) => mods.map((m) => `${m}.read`);

/* -------------------------------------------------------------------------- *
 * Roles
 * -------------------------------------------------------------------------- */

export const ROLE_TEMPLATES = {
  /** National site/project supervisor: executes assigned BOQ points, creates projects/requisitions/expenses/draft RA bills, reports to Project Manager. */
  PROJECT_SUPERVISOR: [
    ...BASE,
    "projects.read",
    "projects.create",
    "projects.update",
    "inventory.read",
  ],
  /** National project manager: oversees Project Supervisors, creates/imports tender projects, assigns BOQ points, approves supervisor requests (maker-checker enforced per record), manages requisitions and RA/Final bills. */
  PROJECT_MANAGER: [
    ...DESK,
    "projects.read",
    "projects.create",
    "projects.update",
    "projects.approve",
    "projects.import",
    "projects.export",
    ...readOnly("inventory", "purchase"),
  ],
  PROJECT_POINT_MANAGER: [...BASE, "projects.read", "projects.update"],
  PROJECT_APPROVER: [...BASE, "projects.read", "projects.approve", "projects.export"],
  PROJECT_STORE: [...BASE, "projects.read", "projects.post"],
  PROJECT_ACCOUNTS: [...BASE, "projects.read", "projects.post", "projects.export"],
  PROJECT_VIEWER: ["projects.read"],
  /** Unrestricted. Should be held by one or two people, not a department. */
  ADMIN: ["*"],

  /**
   * Sees everything, changes nothing, approves across desks.
   *
   * Deliberately has no `create` or `post` anywhere: a plant head who can raise
   * and approve their own purchase order has an approval gate in name only.
   */
  PLANT_HEAD: [
    ...DESK,
    ...readOnly(...MODULES.filter((m) => !["profit", "hr"].includes(m))),
    "costing.approve",
    "sales.approve",
    "purchase.approve",
    "production.approve",
    "accounts.approve",
    "design.approve",
    "quality.approve",
    "approvals.approve",
    "reports.export",
  ],

  /** Kept for existing installs; PLANT_HEAD is the same thing better named. */
  MANAGEMENT: [
    ...DESK,
    ...readOnly(...MODULES.filter((m) => !["profit", "hr"].includes(m))),
    "costing.approve",
    "sales.approve",
    "purchase.approve",
    "production.approve",
    "accounts.approve",
    "design.approve",
    "approvals.approve",
  ],

  /* ---------------------------------- HR ---------------------------------- */

  /** HR manager: everything in HR, including exits, PAN / bank and leave adjustments. */
  HR_MANAGER: [...DESK, "hr.read", "hr.create", "hr.update", "hr.approve", "hr.export", "hr.delete"],
  /** HR executive: keeps records, marks attendance, applies leave on behalf. */
  HR_EXECUTIVE: [...DESK, "hr.read", "hr.create", "hr.update", "hr.export"],

  /* --------------------------- Costing & pricing ------------------------- */

  /**
   * The costing desk: takes requests from sales, builds the cost sheet (from the
   * BOM where there is one), sets the recommended and floor price and sends it
   * back. Reads what it needs to cost; cannot quote or sell.
   */
  COSTING_ADMIN: [...DESK, "costing.read", "costing.import", "costing.post", "costing.export"],
  COSTING_USER: [...DESK, "costing.read", "costing.post", "costing.export"],
  COSTING: [
    ...DESK,
    "costing.read",
    "costing.create",
    "costing.update",
    "costing.approve",
    "costing.export",
    ...readOnly("sales", "inventory", "production", "design", "purchase"),
  ],

  /* --------------------------------- Sales -------------------------------- */

  SALES: [
    ...DESK,
    "costing.read",
    "costing.create",
    "sales.read",
    "sales.create",
    "sales.update",
    "sales.cancel",
    "sales.export",
    ...readOnly("inventory", "production", "dispatch"),
  ],

  SALES_MANAGER: [
    ...DESK,
    "costing.read",
    "costing.create",
    "sales.read",
    "sales.create",
    "sales.update",
    "sales.cancel",
    "sales.approve",
    "sales.export",
    ...readOnly("inventory", "production", "dispatch", "accounts"),
  ],

  /* ------------------------------- Purchase ------------------------------- */

  /** The buyer. Raises enquiries and orders; cannot approve either. */
  PURCHASE: [
    ...DESK,
    "purchase.read",
    "purchase.create",
    "purchase.update",
    "purchase.cancel",
    "purchase.export",
    ...readOnly("inventory", "production", "quality", "accounts"),
  ],

  /**
   * The approver at the purchase desk.
   *
   * The flow reads "the requisition is sent for approval to Purchase", and this
   * is the role that receives it. It holds `approve` without `create`, so the
   * person signing off a requisition is not the person who raised it.
   */
  PURCHASE_MANAGER: [
    ...DESK,
    "purchase.read",
    "purchase.update",
    "purchase.approve",
    "purchase.cancel",
    "purchase.export",
    ...readOnly("inventory", "production", "accounts", "quality"),
  ],

  /* --------------------------------- Store -------------------------------- */

  /**
   * Runs the warehouse. Checks BOMs against stock, issues material, raises
   * requisitions for shortfalls.
   *
   * `inventory.update` is what authorises raising a requisition — see the note
   * at the top about why this is not `purchase.create`.
   */
  STORE: [
    ...DESK,
    "inventory.read",
    "inventory.create",
    "inventory.update",
    "inventory.post",
    "inventory.export",
    ...readOnly("purchase", "production", "sales", "quality", "dispatch"),
  ],

  STORE_MANAGER: [
    ...DESK,
    "inventory.read",
    "inventory.create",
    "inventory.update",
    "inventory.post",
    "inventory.cancel",
    "inventory.approve",
    "inventory.export",
    "inventory.import",
    ...readOnly("purchase", "production", "sales", "quality", "dispatch"),
  ],

  /* ------------------------------ Production ------------------------------ */

  PRODUCTION_PLANNER: [
    ...DESK,
    "production.read",
    "production.create",
    "production.update",
    "production.post",
    "production.import",
    ...readOnly("inventory", "design", "quality", "sales", "purchase"),
  ],

  /** On the floor. Books output; does not open or plan work orders. */
  PRODUCTION_OPERATOR: [
    ...BASE,
    "production.read",
    "production.update",
    "production.post",
    ...readOnly("inventory", "design", "quality"),
  ],

  PRODUCTION_MANAGER: [
    ...DESK,
    "production.read",
    "production.create",
    "production.update",
    "production.post",
    "production.approve",
    "production.cancel",
    "production.import",
    ...readOnly(
      "inventory",
      "design",
      "quality",
      "sales",
      "purchase",
      "maintenance",
    ),
  ],

  /* -------------------------------- Design -------------------------------- */

  DESIGN_ENGINEERING: [
    ...DESK,
    "design.read",
    "design.create",
    "design.update",
    ...readOnly("production", "inventory", "quality", "sales"),
  ],

  DESIGN_APPROVER: [
    ...DESK,
    "design.read",
    "design.update",
    "design.approve",
    ...readOnly("production", "inventory", "quality"),
  ],

  /* -------------------------------- Quality ------------------------------- */

  QUALITY: [
    ...DESK,
    "quality.read",
    "quality.create",
    "quality.update",
    "quality.approve",
    ...readOnly("production", "inventory", "purchase", "design"),
  ],

  /* ------------------------------ Maintenance ----------------------------- */

  MAINTENANCE: [
    ...BASE,
    "reports.read",
    "maintenance.read",
    "maintenance.create",
    "maintenance.update",
    ...readOnly("production", "inventory"),
  ],

  /* -------------------------------- Dispatch ------------------------------ */

  DISPATCH: [
    ...BASE,
    "reports.read",
    "dispatch.read",
    "dispatch.create",
    "dispatch.update",
    ...readOnly("sales", "inventory", "quality"),
  ],

  /* -------------------------------- Finance ------------------------------- */

  ACCOUNTS: [
    "profit.read",
    "profit.export",
    ...DESK,
    "accounts.read",
    "accounts.create",
    "accounts.update",
    "accounts.post",
    "accounts.export",
    ...readOnly("sales", "purchase", "inventory"),
  ],

  ACCOUNTS_MANAGER: [
    "profit.read",
    "profit.export",
    "costing.read",
    ...DESK,
    "accounts.read",
    "accounts.create",
    "accounts.update",
    "accounts.post",
    "accounts.approve",
    "accounts.cancel",
    "accounts.export",
    ...readOnly("sales", "purchase", "inventory", "production"),
  ],

  /* Dedicated Enterprise Finance Portal roles — strictly independent of Accounts. */
  FINANCE_VIEWER: [
    "finance.read",
    "finance.export",
  ],

  FINANCE_OFFICER: [
    "finance.read",
    "finance.create",
    "finance.update",
    "finance.import",
    "finance.export",
  ],

  FINANCE_MANAGER: [
    "finance.read",
    "finance.update",
    "finance.approve",
    "finance.post",
    "finance.export",
  ],
};

/** Display & reporting hierarchy metadata for the roles and employee access screens. */
export const ROLE_META = {
  PROJECT_SUPERVISOR: {
    label: "Project supervisor",
    module: "projects",
    portal: "NATIONAL",
    level: 1,
    reportsTo: "PROJECT_MANAGER",
    summary: "Executes BOQ lines on site, raises BOQ purchase requisitions, logs expenses & draft RA bills, and updates floor SOP & DPR.",
  },
  PROJECT_MANAGER: {
    label: "Project manager",
    module: "projects",
    portal: "NATIONAL",
    level: 2,
    reportsTo: "PROJECT_APPROVER",
    oversees: ["PROJECT_SUPERVISOR", "PROJECT_POINT_MANAGER"],
    summary: "Creates & imports tender projects, assigns Project Supervisors to BOQ lines, approves supervisor requests, manages budgets, requisitions & RA/Final bills.",
  },
  PROJECT_POINT_MANAGER: {
    label: "BOQ point manager",
    module: "projects",
    portal: "NATIONAL",
    level: 1,
    reportsTo: "PROJECT_MANAGER",
    summary: "Manages execution and material takeoff for assigned BOQ line items.",
  },
  PROJECT_APPROVER: {
    label: "Project approver",
    module: "projects",
    portal: "NATIONAL",
    level: 3,
    reportsTo: "PLANT_HEAD",
    oversees: ["PROJECT_MANAGER"],
    summary: "Commercial approver for BOQ revisions, excess limits, high-value expenses, RA/Final bills & project closure.",
  },
  PROJECT_STORE: {
    label: "Project store",
    module: "projects",
    portal: "NATIONAL",
    level: 1,
    reportsTo: "STORE_MANAGER",
    summary: "Issues approved raw materials against project BOQ material takeoffs.",
  },
  PROJECT_ACCOUNTS: {
    label: "Project accounts",
    module: "projects",
    portal: "NATIONAL",
    level: 1,
    reportsTo: "ACCOUNTS_MANAGER",
    summary: "Reconciles RA bills, client receipts, and vendor payment allocations in Accounts.",
  },
  PROJECT_VIEWER: {
    label: "Project viewer",
    module: "projects",
    portal: "NATIONAL",
    level: 0,
    summary: "Read-only access to explicitly shared National tender projects.",
  },
  HR_MANAGER: { label: "HR manager", module: "hr", level: 2, reportsTo: "PLANT_HEAD", oversees: ["HR_EXECUTIVE"] },
  HR_EXECUTIVE: { label: "HR executive", module: "hr", level: 1, reportsTo: "HR_MANAGER" },
  COSTING: { label: "Costing & pricing", module: "costing", level: 2, reportsTo: "PLANT_HEAD" },
  ADMIN: { label: "Administrator", module: "admin", level: 4 },
  PLANT_HEAD: { label: "Plant head", module: "admin", level: 4 },
  MANAGEMENT: { label: "Management", module: "admin", level: 4 },
  SALES: { label: "Sales executive", module: "sales", level: 1, reportsTo: "SALES_MANAGER" },
  SALES_MANAGER: { label: "Sales manager", module: "sales", level: 2, reportsTo: "PLANT_HEAD", oversees: ["SALES"] },
  PURCHASE: { label: "Buyer", module: "purchase", level: 1, reportsTo: "PURCHASE_MANAGER" },
  PURCHASE_MANAGER: { label: "Purchase manager", module: "purchase", level: 2, reportsTo: "PLANT_HEAD", oversees: ["PURCHASE"] },
  STORE: { label: "Storekeeper", module: "inventory", level: 1, reportsTo: "STORE_MANAGER" },
  STORE_MANAGER: { label: "Store manager", module: "inventory", level: 2, reportsTo: "PLANT_HEAD", oversees: ["STORE", "PROJECT_STORE"] },
  PRODUCTION_PLANNER: { label: "Production planner", module: "production", level: 2, reportsTo: "PRODUCTION_MANAGER", oversees: ["PRODUCTION_OPERATOR"] },
  PRODUCTION_OPERATOR: { label: "Machine operator", module: "production", level: 1, reportsTo: "PRODUCTION_PLANNER" },
  PRODUCTION_MANAGER: { label: "Production manager", module: "production", level: 3, reportsTo: "PLANT_HEAD", oversees: ["PRODUCTION_PLANNER", "PRODUCTION_OPERATOR"] },
  DESIGN_ENGINEERING: { label: "Design engineer", module: "design", level: 1, reportsTo: "DESIGN_APPROVER" },
  DESIGN_APPROVER: { label: "Design approver", module: "design", level: 2, reportsTo: "PLANT_HEAD", oversees: ["DESIGN_ENGINEERING"] },
  QUALITY: { label: "Quality engineer", module: "quality", level: 2, reportsTo: "PLANT_HEAD" },
  MAINTENANCE: { label: "Maintenance technician", module: "maintenance", level: 1, reportsTo: "PLANT_HEAD" },
  DISPATCH: { label: "Dispatch clerk", module: "dispatch", level: 1, reportsTo: "PLANT_HEAD" },
  ACCOUNTS: { label: "Accountant", module: "accounts", level: 1, reportsTo: "ACCOUNTS_MANAGER" },
  ACCOUNTS_MANAGER: { label: "Finance manager", module: "accounts", level: 2, reportsTo: "PLANT_HEAD", oversees: ["ACCOUNTS", "PROJECT_ACCOUNTS"] },
  FINANCE_VIEWER: {
    label: "Finance Portal viewer",
    module: "finance",
    level: 1,
    reportsTo: "FINANCE_MANAGER",
    summary: "Read-only and export access to the dedicated Finance Portal vault, Bank Guarantees and compliance reports.",
  },
  FINANCE_OFFICER: {
    label: "Finance Portal officer",
    module: "finance",
    level: 2,
    reportsTo: "FINANCE_MANAGER",
    summary: "Uploads financial vault documents, registers Bank Guarantees & obligations, triggers AI extraction and raises amendment requests.",
  },
  FINANCE_MANAGER: {
    label: "Finance Portal approver",
    module: "finance",
    level: 3,
    reportsTo: "PLANT_HEAD",
    oversees: ["FINANCE_OFFICER", "FINANCE_VIEWER"],
    summary: "Verifies AI-extracted financial records, approves amendments & extensions, manages escalation rules and audits Finance Portal compliance.",
  },
};

/** Ordered reporting chains exposed to Setup › Employee Access for clear hierarchy assignment. */
export const ROLE_HIERARCHY = Object.freeze({
  nationalProjects: [
    { code: "PROJECT_SUPERVISOR", tier: "Site & Floor Execution", reportsTo: "PROJECT_MANAGER" },
    { code: "PROJECT_POINT_MANAGER", tier: "BOQ Line Execution", reportsTo: "PROJECT_MANAGER" },
    { code: "PROJECT_MANAGER", tier: "Project Leadership", reportsTo: "PROJECT_APPROVER" },
    { code: "PROJECT_APPROVER", tier: "Commercial Sign-Off", reportsTo: "PLANT_HEAD" },
    { code: "PROJECT_STORE", tier: "Project Material Issue", reportsTo: "STORE_MANAGER" },
    { code: "PROJECT_ACCOUNTS", tier: "Project Billing & Cash", reportsTo: "ACCOUNTS_MANAGER" },
    { code: "PROJECT_VIEWER", tier: "Stakeholder View", reportsTo: "PROJECT_MANAGER" },
  ],
  manufacturing: [
    { department: "Sales & Marketing", chain: ["SALES", "SALES_MANAGER"] },
    { department: "Design & BOM", chain: ["DESIGN_ENGINEERING", "DESIGN_APPROVER", "COSTING"] },
    { department: "Store & Inventory", chain: ["STORE", "STORE_MANAGER"] },
    { department: "Purchase", chain: ["PURCHASE", "PURCHASE_MANAGER"] },
    { department: "SS & Clean Room Production", chain: ["PRODUCTION_OPERATOR", "PRODUCTION_PLANNER", "PRODUCTION_MANAGER"] },
    { department: "Quality & Validation", chain: ["QUALITY"] },
    { department: "Dispatch & Gate", chain: ["DISPATCH", "MAINTENANCE"] },
    { department: "Accounts", chain: ["ACCOUNTS", "ACCOUNTS_MANAGER"] },
    { department: "Finance Portal (Vault & BGs)", chain: ["FINANCE_VIEWER", "FINANCE_OFFICER", "FINANCE_MANAGER"] },
    { department: "HR", chain: ["HR_EXECUTIVE", "HR_MANAGER"] },
  ],
});

/* -------------------------------------------------------------------------- *
 * Resolution
 * -------------------------------------------------------------------------- */

/** Expands `*` and `<module>.*` wildcards into concrete permission strings. */
export function expand(permissions = []) {
  if (permissions.includes("*")) return new Set(ALL_PERMISSIONS);
  const set = new Set();
  for (const p of permissions) {
    if (typeof p !== "string") continue;
    if (p.endsWith(".*")) {
      const mod = p.split(".")[0];
      ACTIONS.forEach((a) => set.add(`${mod}.${a}`));
    } else set.add(p);
  }
  return set;
}

/*
 * The design department does the costing and pricing: the design engineer makes the design and the
 * BOM and finalises the order's actual cost (with the other cost heads), and the design head approves
 * it. So each design permission brings the matching costing one, wherever costing is checked — order
 * costing (O2C-301…303), the work-order cost sheet and the costing requests from Sales.
 * Applied when a user's permissions are resolved, before explicit denies: denying costing.* still wins.
 */
export const IMPLIED = Object.freeze({
  "design.read": ["costing.read"],
  "design.update": ["costing.update"],
  "design.approve": ["costing.approve"],
  "design.export": ["costing.export"],
});

/** Every key that grants `permission`: itself plus the ones that imply it (costing.update ← design.update). */
export function grantingKeys(permission) {
  return [permission, ...Object.entries(IMPLIED).filter(([, grants]) => grants.includes(permission)).map(([held]) => held)];
}

/** The set with every implied permission added (mutates and returns it). */
export function withImplied(set) {
  for (const [held, grants] of Object.entries(IMPLIED)) {
    if (set.has(held)) for (const g of grants) set.add(g);
  }
  return set;
}

export const hasPermission = (userPerms, needed) =>
  expand(userPerms).has(needed);

/** True when the user holds any one of the listed permissions. */
export const hasAny = (userPerms, needed = []) => {
  const set = expand(userPerms);
  return [].concat(needed).some((p) => set.has(p));
};

export const moduleOf = (permission) => String(permission || "").split(".")[0];

export const permissionsForModule = (mod) => ACTIONS.map((a) => `${mod}.${a}`);

/** Which roles grant a permission. Answers "who approves purchase orders?" */
export const rolesWith = (permission) =>
  Object.entries(ROLE_TEMPLATES)
    .filter(([, perms]) => expand(perms).has(permission))
    .map(([code]) => code);

/**
 * Startup sanity check.
 *
 * A permission a route demands but no role grants is invisible until someone
 * hits a 403 they cannot explain — and the notification layer has the same
 * failure quietly, mailing an approval request to nobody. Cheap to detect,
 * miserable to debug.
 */
export function auditRoleCoverage(usedPermissions = []) {
  const orphans = [];
  const adminOnly = [];

  for (const p of new Set(usedPermissions)) {
    if (!ALL_PERMISSIONS.includes(p)) {
      orphans.push(p);
      continue;
    }
    const holders = rolesWith(p).filter((r) => r !== "ADMIN");
    if (!holders.length) adminOnly.push(p);
  }

  return { orphans, adminOnly };
}

