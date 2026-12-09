import mongoose from 'mongoose';

/**
 * Record ownership — "my data is mine".
 *
 * Working documents (leads, follow-ups, quotations, proformas, sales orders,
 * requisitions, RFQs, supplier quotes, purchase orders, costing requests) carry
 * an `owner`: the user who created them, or to whom they were assigned or
 * transferred. What each person sees is set per role and per module
 * (Setup › Record visibility):
 *
 *   OWN   records they own, plus records shared with them
 *   TEAM  their own and their team's (everyone who reports to them, any depth)
 *   ALL   everything in their plants (the default — nothing changes until set)
 *
 * Administrators and management always see ALL. A user who can approve in a
 * module also sees what is waiting for approval there. The rule is applied
 * here, on every query, count, aggregate, update and delete of those models —
 * the same layer as plant isolation — so a screen, report, export or API call
 * cannot show what the database layer will not return. It ANDs with the plant
 * rule; it never widens it. Scripts and withoutPlantScope() (system work) run
 * unrestricted.
 */

export const OWNED = {
  Lead: 'sales', FollowUp: 'sales', Quotation: 'sales', ProformaInvoice: 'sales', SalesOrder: 'sales', OrderInquiry: 'sales',
  MaterialRequest: 'purchase', Rfq: 'purchase', SupplierQuotation: 'purchase', PurchaseOrder: 'purchase', PurchaseComparison: 'purchase',
  CostingRequest: 'costing',
};
/** For backfills: where an older record keeps its author when it has no owner yet. */
export const AUTHOR_FIELDS = { MaterialRequest: ['requestedBy', 'createdBy'], CostingRequest: ['requestedBy', 'createdBy'] };
export const MODULES = {
  sales: 'Sales — leads, follow-ups, quotations, proformas, sales orders',
  purchase: 'Purchase — requisitions, RFQs, supplier quotations, purchase orders',
  costing: 'Costing — costing requests',
};
export const LEVELS = ['OWN', 'TEAM', 'ALL'];
/**
 * Records a module's approver sees in full, whatever their visibility level: the purchase manager
 * (purchase.approve) sees every requisition — assigned to anyone or to no one — to assign and
 * oversee them, and every RFQ, supplier quotation and purchase order the team raises (under OWN
 * they saw only their own and those waiting for approval, so the team's POs were invisible to the
 * person who signs them off). Everything else keeps the rule above.
 */
export const APPROVER_SEES_ALL = {
  MaterialRequest: 'purchase.approve', Rfq: 'purchase.approve', SupplierQuotation: 'purchase.approve', PurchaseOrder: 'purchase.approve', PurchaseComparison: 'purchase.approve',
  /* The costing approver (the Design Head: design.approve brings costing.approve) approves and sends
     the engineers' costings — under OWN they saw only their own, so nothing reached them to approve. */
  CostingRequest: 'costing.approve',
};
const approverSeesAll = (name) => {
  const key = APPROVER_SEES_ALL[name];
  return Boolean(key && getStore()?.req?.user?.permissionSet?.has?.(key));
};
export const INDIVIDUAL_LEVELS = ['NONE', ...LEVELS];
const RANK = { OWN: 0, TEAM: 1, ALL: 2 };
const ALWAYS_ALL = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const QUERY_OPS = ['find', 'findOne', 'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace', 'countDocuments', 'count', 'distinct', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'replaceOne'];

let getStore = () => null;
/** plantScope hands over its request store (one AsyncLocalStorage for both rules). */
export function bindStore(fn) { getStore = fn; }

/* ---------------------------- pure rules (tested) ---------------------------- */

/** The widest level any of the user's roles grants for the module. No rule for a role = ALL. */
export function effectiveLevel({ roleCodes = [], permissions = new Set(), rules = [], module, defaultLevel = 'ALL', individual = {} }) {
  if (permissions.has?.('admin.update') || roleCodes.some((r) => ALWAYS_ALL().includes(r))) return 'ALL';
  if (INDIVIDUAL_LEVELS.includes(individual?.[module])) return individual[module];
  if (!roleCodes.length) return 'OWN';
  /*
   * Ownership is a rule inside a department (a salesperson sees their own leads and orders). Someone
   * with no permission in the module at all reads its records as another department — the Design
   * Head opening the orders handed to Design — through that department's own permission. Narrowing
   * them to "records they own" left the design approver an empty desk; plant and division isolation
   * still apply to them.
   */
  const inModule = ['read', 'create', 'update', 'approve', 'delete'].some((a) => permissions.has?.(`${module}.${a}`)) || permissions.has?.(`${module}.*`);
  if (permissions.size && !inModule) return 'ALL';
  let best = -1;
  for (const code of roleCodes) {
    const rule = rules.find((x) => x.role === code && x.module === module);
    /* No rule for the role: ALL until the access policy is activated, then deny-by-default (OWN). */
    const lvl = rule ? RANK[rule.level] ?? 0 : RANK[defaultLevel] ?? 2;
    best = Math.max(best, lvl);
  }
  return LEVELS[best] || 'ALL';
}

/** The filter a user's reads and writes are ANDed with; null = no restriction. */
export function conditionFor({ level, userId, team = [], canApprove = false }) {
  if (level === 'NONE') return { _id: { $in: [] } };
  if (level === 'ALL' || !userId) return null;
  const me = new mongoose.Types.ObjectId(String(userId));
  const ids = level === 'TEAM' ? [me, ...team.map((t) => new mongoose.Types.ObjectId(String(t)))] : [me];
  const ors = [{ owner: { $in: ids } }, { owner: null, createdBy: { $in: ids } }, { sharedWith: me }];
  if (canApprove) ors.push({ status: 'PENDING_APPROVAL' });
  return { $or: ors };
}

/* --------------------------- per-request resolution -------------------------- */

const RULE_TTL = 30_000;
let ruleCache = { at: 0, rules: [] };
export function invalidateVisibility() { ruleCache = { at: 0, rules: [] }; teamCache.clear(); }
/** Tests: install a rule set without a database. */
export function primeRules(rules) { ruleCache = { at: Date.now() + 3600e3, rules }; }
async function loadRules() {
  if (Date.now() - ruleCache.at < RULE_TTL) return ruleCache.rules;
  const db = mongoose.connection.db;
  if (!db) return ruleCache.rules; // not connected yet (tests, start-up): no rules = everyone sees all
  const rules = await db.collection('visibilityrules').find({}).project({ role: 1, module: 1, level: 1 }).toArray();
  ruleCache = { at: Date.now(), rules };
  return rules;
}
const teamCache = new Map();
/** Everyone who reports to this user, at any depth (users.reportsTo). */
export async function teamOf(userId) {
  const k = String(userId);
  // Team revocations must take effect across all server instances, without a TTL window.
  const users = mongoose.connection.db.collection('users');
  const seen = new Set([k]); let frontier = [new mongoose.Types.ObjectId(k)]; const ids = [];
  for (let depth = 0; depth < 8 && frontier.length; depth += 1) {
    const rows = await users.find({ reportsTo: { $in: frontier }, isActive: { $ne: false }, deletedAt: null }).project({ _id: 1 }).toArray();
    frontier = rows.map((r) => r._id).filter((id) => !seen.has(String(id)));
    frontier.forEach((id) => { seen.add(String(id)); ids.push(id); });
  }
  return ids;
}

/** Individual rules are read on each request; no cross-process cache or migration. */
export async function individualLevels(userId) {
  const db = mongoose.connection.db;
  if (!db || !userId) return {};
  const row = await db.collection('employeevisibility').findOne({_id:new mongoose.Types.ObjectId(String(userId))},{projection:{levels:1}});
  return row?.levels || {};
}
async function individualForRequest(store,user) {
  store.individualVisibility ||= individualLevels(user._id);
  return store.individualVisibility;
}
async function scopeFor(module, name) {
  const store = getStore();
  if (!store || store.bypass > 0 || store.ownerBypass > 0) return null;
  const user = store.req?.user;
  if (!user?._id) return null;
  store.ownerScope ||= {};
  const scopeKey = `${module}:${name}`;
  if (store.ownerScope[scopeKey] !== undefined) return store.ownerScope[scopeKey];
  const { policy } = await (await import('./divisionScope.js')).loadAccess();
  const individual = await individualForRequest(store,user);
  const explicit = INDIVIDUAL_LEVELS.includes(individual[module]);
  // Preserve legacy approval exceptions only where no individual rule is configured.
  if (!explicit && approverSeesAll(name)) return null;
  const level = effectiveLevel({ roleCodes: user.roleCodes || [], permissions: user.permissionSet || new Set(), rules: await loadRules(), module, defaultLevel: policy?.ownerDefault || 'ALL', individual });
  const cond = level === 'ALL' ? null : conditionFor({
    level, userId: user._id, team: level === 'TEAM' ? await teamOf(user._id) : [], canApprove: !explicit && Boolean(user.permissionSet?.has?.(`${module}.approve`)),
  });
  store.ownerScope[scopeKey] = cond;
  return cond;
}

/** The current user's levels, for screens that say "you see only your own records". */
export async function myVisibility(user) {
  const rules = await loadRules();
  const individual = await individualLevels(user?._id);
  const { policy } = await (await import('./divisionScope.js')).loadAccess();
  return Object.fromEntries(Object.keys(MODULES).map((m) => [m, effectiveLevel({ roleCodes: user?.roleCodes || [], permissions: user?.permissionSet || new Set(), rules, module: m, defaultLevel: policy?.ownerDefault || 'ALL', individual })]));
}

/** Runs fn with ownership not applied (system lookups that must see every owner). */
export async function withoutOwnerScope(fn) {
  const store = getStore();
  if (!store) return fn();
  store.ownerBypass = (store.ownerBypass || 0) + 1;
  try { return await fn(); } finally { store.ownerBypass -= 1; }
}

/* ---------------------------------- install ---------------------------------- */

export function install(name, schema) {
  const module = OWNED[name];
  if (!module || schema.$ownerScoped) return;
  schema.$ownerScoped = module;
  if (!schema.path('owner')) schema.add({ owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true } });
  if (!schema.path('sharedWith')) schema.add({ sharedWith: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], default: undefined } });
  if (!schema.path('createdBy')) schema.add({ createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' } });

  schema.pre(QUERY_OPS, { document: false, query: true }, async function ownerQuery() {
    if (this.getOptions?.().skipOwnerScope) return;
    const cond = await scopeFor(module, name);
    if (cond) { this.$accessScoped = true; this.and([cond]); }
  });
  schema.pre('aggregate', async function ownerAggregate() {
    if (this.options?.skipOwnerScope) return;
    const cond = await scopeFor(module, name);
    if (!cond) return;
    const first = this.pipeline()[0];
    if (first && (first.$geoNear || first.$search || first.$vectorSearch)) throw Object.assign(new Error('This search cannot enforce record visibility.'), {status:403,statusCode:403,code:'RECORD_SCOPE_REQUIRED',expose:true});
    this.pipeline().unshift({ $match: cond });
  });
  /* A new record belongs to whoever creates it, unless it names an owner. */
  schema.pre('save', function stampOwner() {
    if (!this.isNew || this.owner) return;
    const user = getStore()?.req?.user;
    this.owner = user?._id || this.createdBy || undefined;
  });
  schema.pre('insertMany', function stampMany(next, docs) {
    const user = getStore()?.req?.user;
    for (const d of [].concat(docs || [])) if (!d.owner) d.owner = user?._id || d.createdBy || undefined;
    next();
  });
  denialLog?.(name, schema);
}
let denialLog = null;
/** divisionScope supplies the logger for look-ups the scope hid (it is installed after this file loads). */
export function useDenialLog(fn) { denialLog = fn; }

export default { OWNED, MODULES, LEVELS, effectiveLevel, conditionFor, install, bindStore, myVisibility, withoutOwnerScope, teamOf, invalidateVisibility };
