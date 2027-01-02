import mongoose from 'mongoose';
import { validateProcurementDivision } from '../services/prDivisions.js';
import { deriveDivisionsFromShopfloors, shopfloorKeyForGroup } from './shopfloorDivisionRules.js';
import { explicitFloorKey } from './shopfloorPolicy.js';

/**
 * Division isolation — "Transformer people see Transformer work; Medical people
 * see Medical work."
 *
 * A division is a business line defined by Product Master groups and/or product
 * categories (TRANSFORMER = groups A–E: transformer, compact sub-station, MV
 * panel, LV panel, bus duct; MEDICAL = medical equipment). Every document of the
 * order chain carries `division`, derived — never typed — from its parent
 * (quotation → sales order → work order → requisition → PO → GRN → issue …) or
 * from the products on its lines; failing both, from its creator's primary
 * division. A sales document may not mix divisions.
 *
 * Users hold one or more divisions (or all, for management). Every query,
 * count, aggregate, update and delete on these models is ANDed with
 * `division ∈ the user's divisions + active exceptions`, at the same layer as
 * plant isolation and record ownership. Exceptions are granted by management /
 * administrators only, never to oneself, with a reason and an expiry.
 *
 * Roll-out safety: nothing is filtered until the access policy is activated
 * (src/seed/setupAccess.js --activate), which refuses while any active user has
 * no division or any document has none. Scripts and system work are unscoped.
 */

export const PARENTS = {
  Lead: [], LeadEvent: ['lead:Lead'], Handoff: ['salesOrder:SalesOrder', 'quotation:Quotation', 'lead:Lead'],
  FollowUp: ['quotation:Quotation', 'lead:Lead'], CustomerResponse: ['quotation:Quotation'],
  Quotation: ['parentQuotation:Quotation', 'lead:Lead', 'enquiry:Lead'], ProformaInvoice: ['salesOrder:SalesOrder', 'quotation:Quotation'],
  SalesOrder: ['inquiry:OrderInquiry', 'quotation:Quotation'], OrderInquiry: [], DeliveryChallan: ['salesOrder:SalesOrder', 'workOrder:WorkOrder'],
  SalesInvoice: ['salesOrder:SalesOrder', 'workOrder:WorkOrder'], CreditNote: ['invoice:SalesInvoice', 'salesInvoice:SalesInvoice'],
  SalesReturn: ['invoice:SalesInvoice', 'salesInvoice:SalesInvoice', 'salesOrder:SalesOrder'], CustomerReceipt: ['invoice:SalesInvoice', 'salesInvoice:SalesInvoice'],
  CostingRequest: ['inquiry:OrderInquiry', 'quotation:Quotation', 'salesOrder:SalesOrder', 'product:Item', 'item:Item'],
  WorkOrder: ['salesOrder:SalesOrder', 'item:Item'], Bom: ['item:Item'], WoBomChange: ['workOrder:WorkOrder'],
  DesignPackage: ['workOrder:WorkOrder', 'item:Item'], DesignRevision: ['package:DesignPackage', 'designPackage:DesignPackage'],
  MaterialRequest: ['workOrder:WorkOrder', 'salesOrder:SalesOrder'], Rfq: ['materialRequest:MaterialRequest'], SupplierQuotation: ['rfq:Rfq'],
  PurchaseOrder: ['materialRequest:MaterialRequest', 'rfq:Rfq', 'workOrder:WorkOrder'], PurchaseComparison: [],
  GateEntry: ['purchaseOrder:PurchaseOrder'], Grn: ['purchaseOrder:PurchaseOrder'], VendorBill: ['purchaseOrder:PurchaseOrder', 'grn:Grn'],
  PurchaseReturn: ['purchaseOrder:PurchaseOrder', 'grn:Grn'], IncomingInspection: ['grn:Grn', 'purchaseOrder:PurchaseOrder'],
  MaterialIssue: ['workOrder:WorkOrder'], ProductionEntry: ['workOrder:WorkOrder'], Inspection: ['workOrder:WorkOrder', 'grn:Grn'],
  Ncr: ['workOrder:WorkOrder', 'inspection:Inspection'], Shipment: ['workOrder:WorkOrder', 'salesOrder:SalesOrder'],
  /* Linked to any record by entityType + entityId: an approval or an attachment follows its record. */
  ApprovalRequest: [], BusinessDocument: [], DocumentTransmittal: [],
};
/** These may have no division (an attachment of a supplier, an approval of a policy): visible as before. */
const ENTITY_LINKED = new Set(['ApprovalRequest', 'BusinessDocument', 'DocumentTransmittal']);
/**
 * Records that may legitimately belong to no business line: a vehicle logged at
 * the gate with no PO (returnable material coming back, a visitor's delivery).
 * One with a division is filtered as usual; one without stays visible in its
 * plant — otherwise the store could never receive what the guard logged.
 */
const NO_DIVISION_VISIBLE = new Set(['GateEntry']);
/** Sales documents are for one division; their product lines decide it. */
const SINGLE_DIVISION_LINES = new Set(['Quotation', 'SalesOrder', 'ProformaInvoice', 'SalesInvoice', 'WorkOrder', 'CostingRequest', 'OrderInquiry']);
const QUERY_OPS = ['find', 'findOne', 'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace', 'countDocuments', 'count', 'distinct', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'replaceOne'];
const ALWAYS_ALL = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const S = (v) => String(v?._id || v || '');
const SYS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true };

let getStore = () => null;
export function bindStore(fn) { getStore = fn; }
const db = () => mongoose.connection.db;

/* ------------------------------ policy & caches ------------------------------ */

let cache = { at: 0, policy: null, divisions: [] };
/** Last loaded policy, synchronously (plant isolation reads it inside its own lookup). */
export function cachedPolicy() { return cache.policy || {}; }
export function invalidateAccess() { cache = { at: 0, policy: null, divisions: [] }; userCache.clear(); }
export function primeAccess({ policy, divisions }) { cache = { at: Date.now() + 3600e3, policy, divisions }; } // tests
export async function loadAccess() {
  if (Date.now() - cache.at < 30_000) return cache;
  if (!db()) return cache;
  const [policy, divisions] = await Promise.all([
    db().collection('accesspolicy').findOne({ _id: 'policy' }).catch(() => null),
    db().collection('divisions').find({ active: { $ne: false } }).toArray().catch(() => []),
  ]);
  cache = { at: Date.now(), policy: policy || {}, divisions };
  return cache;
}
const userCache = new Map();
/** Tests: a user's divisions without a database. */
export function primeUser(userId, v) { userCache.set(S(userId), { at: Date.now() + 3600e3, v }); }
/** A user's divisions: own assignment + shopfloor-derived operational divisions + active, unexpired exceptions. */
export async function userDivisions(user) {
  const k = S(user._id);
  const hit = userCache.get(k);
  if (hit && Date.now() - hit.at < 30_000) return hit.v;
  const [u, grants, accessState] = await Promise.all([
    db().collection('users').findOne(
      { _id: new mongoose.Types.ObjectId(k) },
      { projection: { divisions: 1, allDivisions: 1, primaryDivision: 1, shopfloors: 1 } },
    ),
    db().collection('accessgrants').find({ user: new mongoose.Types.ObjectId(k), kind: 'DIVISION', revokedAt: null, expiresAt: { $gt: new Date() } }).toArray().catch(() => []),
    loadAccess(),
  ]);
  const storedOwn = (u?.divisions || []).map((d) => String(d).toUpperCase());
  const floors = Array.isArray(u?.shopfloors) ? u.shopfloors : [];
  const derived = floors.length
    ? deriveDivisionsFromShopfloors(floors, accessState?.divisions || [], { preferredPrimary: u?.primaryDivision })
    : null;
  // When an employee has assigned shopfloors, derive their effective divisions dynamically from those shopfloors
  // while preserving any explicitly configured divisions if no shopfloors are assigned (shared teams).
  const own = derived ? derived.divisions : storedOwn;
  const primary = derived ? (derived.primaryDivision || u?.primaryDivision || own[0] || null) : (u?.primaryDivision || own[0] || null);
  const v = {
    all: Boolean(u?.allDivisions),
    own,
    shopfloors: derived ? derived.shopfloors : [],
    granted: grants.map((g) => g.division),
    primary,
  };
  userCache.set(k, { at: Date.now(), v });
  return v;
}

/* ---------------------------- pure rules (tested) ---------------------------- */

/** Which division a product belongs to, by Product Master group letter, category text, or explicit shopfloor. */
export function divisionOfProduct(product, divisions, groupOf) {
  if (!product) return null;
  const g = groupOf ? groupOf(product)?.letter : null;
  const text = `${product.category || ''} ${product.subCategory || ''} ${product.name || ''}`;
  for (const d of divisions || []) {
    if (g && g !== 'Z' && (d.groups || []).includes(g)) return d.code;
    if (d.categoryPattern && new RegExp(d.categoryPattern, 'i').test(text)) return d.code;
  }
  const specGroup = (product.specSheet || []).find((s) => String(s?.label || '').toLowerCase() === 'group')?.value;
  const explicit = explicitFloorKey(specGroup || product.category);
  if (explicit) return explicit;
  if (g && g !== 'Z') return shopfloorKeyForGroup(g);
  return null;
}

/** The filter for a user: null = unrestricted. Records with no division are hidden from restricted users. */
export function divisionCondition({ enforced, roleCodes = [], permissions = new Set(), access, nullable = false }) {
  if (!enforced) return null;
  if (permissions.has?.('admin.update') || roleCodes.some((r) => ALWAYS_ALL().includes(r)) || access?.all) return null;
  const allowed = [...new Set([...(access?.own || []), ...(access?.granted || [])])];
  return { division: { $in: nullable ? [...allowed, null] : allowed } };
}

/** One division per sales document. Throws on a mix. */
export function singleDivision(found, what) {
  const set = [...new Set(found.filter(Boolean))];
  if (set.length > 1) throw Object.assign(new Error(`One ${what} cannot mix divisions (${set.join(' and ')}). Raise one per division.`), { status: 400, statusCode: 400, expose: true, code: 'MIXED_DIVISION' });
  return set[0] || null;
}

/* ------------------------------- derivation ------------------------------- */

let groupOfFn = null;
async function productDivision(itemId, divisions) {
  if (!itemId) return null;
  groupOfFn ||= (await import('../services/productCatalog.js')).groupOf;
  const it = await db().collection('items').findOne({ _id: new mongoose.Types.ObjectId(S(itemId)) }, { projection: { category: 1, subCategory: 1, name: 1, specifications: 1, specSheet: 1, isProduct: 1 } });
  return it?.isProduct === false ? null : divisionOfProduct(it, divisions, groupOfFn);
}

/** The division a record should carry: parent → product lines → creator's primary. */
export async function deriveDivision(name, doc, { userId, lookup } = {}) {
  const { divisions } = await loadAccess();
  if (ENTITY_LINKED.has(name)) {
    const coll = doc.entityType && mongoose.models[doc.entityType]?.collection;
    if (!coll || !doc.entityId || !mongoose.isValidObjectId(String(doc.entityId))) return null;
    const planned = lookup?.(doc.entityType, S(doc.entityId));
    if (planned) return planned;
    const p = await coll.findOne({ _id: new mongoose.Types.ObjectId(S(doc.entityId)) }, { projection: { division: 1 } });
    return p?.division || null;
  }
  for (const spec of PARENTS[name] || []) {
    const [field, model] = spec.split(':');
    const id = doc[field];
    if (!id) continue;
    if (model === 'Item') { const d = await productDivision(id, divisions); if (d) return d; continue; }
    /* During a back-fill a parent resolved earlier in the same run counts, even before it is written. */
    const planned = lookup?.(model, S(id));
    if (planned) return planned;
    const coll = mongoose.models[model]?.collection;
    const p = coll ? await coll.findOne({ _id: new mongoose.Types.ObjectId(S(id)) }, { projection: { division: 1 } }) : null;
    if (p?.division) return p.division;
  }
  if (Array.isArray(doc.lines) && doc.lines.length) {
    const found = [];
    for (const l of doc.lines) found.push(await productDivision(l.item || l.product, divisions));
    const d = SINGLE_DIVISION_LINES.has(name) ? singleDivision(found, name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()) : found.find(Boolean);
    if (d) return d;
  }
  /* Nothing above decides (a store requisition for general materials): the division the person
     chose for it, then their own. The save check below still refuses one they do not hold. */
  if (doc.division) return String(doc.division).toUpperCase();
  const uid = userId || doc.owner || doc.createdBy;
  if (uid) {
    const u = await db().collection('users').findOne({ _id: new mongoose.Types.ObjectId(S(uid)) }, { projection: { primaryDivision: 1, divisions: 1, shopfloors: 1 } });
    if (u?.shopfloors?.length) {
      const derived = deriveDivisionsFromShopfloors(u.shopfloors, divisions, { preferredPrimary: u.primaryDivision });
      if (derived.primaryDivision) return derived.primaryDivision;
    }
    return u?.primaryDivision || u?.divisions?.[0] || null;
  }
  return null;
}

/* ---------------------------- denied look-ups ---------------------------- */

const seenDenials = new Map();
/** A lookup by id that the scope hid although the record exists: logged once per user · record · 10 min. */
async function logDenial(model, id, user) {
  const k = `${S(user?._id)}|${model}|${S(id)}`;
  if (Date.now() - (seenDenials.get(k) || 0) < 600_000) return;
  seenDenials.set(k, Date.now());
  await db().collection('auditevents').insertOne({
    action: 'ACCESS_DENIED', module: 'security', entityType: model, entityId: id, actor: user?._id || null, actorName: user?.name || null,
    message: `${user?.name || 'A user'} asked for ${model} ${S(id)} outside their access (division / ownership / plant)`, createdAt: new Date(), updatedAt: new Date(),
  }).catch(() => {});
}
export function installDenialLog(name, schema) {
  if (schema.$denialLogged) return;
  schema.$denialLogged = true;
  schema.post('findOne', async function denied(res) {
    if (res || !this.$accessScoped) return;
    const id = this.getFilter()?._id;
    if (!id || typeof id === 'object' && !(id instanceof mongoose.Types.ObjectId)) return;
    const exists = await this.model.collection.findOne({ _id: id }, { projection: { _id: 1 } }).catch(() => null);
    if (exists) await logDenial(name, id, getStore()?.req?.user);
  });
}

/* --------------------------------- install --------------------------------- */

async function conditionNow(name) {
  const store = getStore();
  if (!store || store.bypass > 0 || store.divisionBypass > 0) return null;
  const user = store.req?.user;
  if (!user?._id) return null;
  const nullable = ENTITY_LINKED.has(name) || NO_DIVISION_VISIBLE.has(name);
  store.divisionCond ||= {};
  if (store.divisionCond[nullable] !== undefined) return store.divisionCond[nullable];
  const { policy } = await loadAccess();
  const unrestricted = user.permissionSet?.has?.('admin.update') || (user.roleCodes || []).some((r) => ALWAYS_ALL().includes(r));
  const cond = policy?.divisionEnforced && !unrestricted
    ? divisionCondition({ enforced: true, roleCodes: user.roleCodes || [], permissions: user.permissionSet || new Set(), access: await userDivisions(user), nullable })
    : null;
  store.divisionCond[nullable] = cond;
  return cond;
}
export async function withoutDivisionScope(fn) {
  const store = getStore();
  if (!store) return fn();
  store.divisionBypass = (store.divisionBypass || 0) + 1;
  try { return await fn(); } finally { store.divisionBypass -= 1; }
}

export function install(name, schema) {
  if (!(name in PARENTS) || schema.$divisionScoped) return;
  schema.$divisionScoped = true;
  if (!schema.path('division')) schema.add({ division: { type: String, uppercase: true, trim: true, index: true } });

  schema.pre(QUERY_OPS, { document: false, query: true }, async function divisionQuery() {
    if (this.getOptions?.().skipDivisionScope) return;
    const cond = await conditionNow(name);
    if (!cond) return;
    this.$accessScoped = true;
    this.and([cond]);
    /* An update may not move a record into a division the user does not hold. */
    const u = this.getUpdate?.();
    const target = u?.division ?? u?.$set?.division;
    if (target && !cond.division.$in.includes(String(target).toUpperCase())) {
      throw Object.assign(new Error('You cannot move a record into a division you are not assigned to.'), { status: 403, statusCode: 403, expose: true, code: 'DIVISION_FORBIDDEN' });
    }
  });
  schema.pre('aggregate', async function divisionAggregate() {
    if (this.options?.skipDivisionScope) return;
    const cond = await conditionNow(name);
    if (!cond) return;
    const first = this.pipeline()[0];
    if (first && (first.$geoNear || first.$search || first.$vectorSearch)) return;
    this.pipeline().unshift({ $match: cond });
  });
  schema.pre('save', async function stampDivision() {
    const parentsChanged = (PARENTS[name] || []).some((s) => this.isModified?.(s.split(':')[0])) || this.isModified?.('lines');
    if (!this.isNew && !parentsChanged) return;
    const user = getStore()?.req?.user;
    const derived = await deriveDivision(name, this, { userId: user?._id });
    if (derived) this.division = derived;
    // Validate the product line against the FINAL inherited division, not just the form input.
    // Preserve historical unclassified requisitions and never overwrite their security boundary.
    if (name === 'MaterialRequest' && this.procurementDivision) validateProcurementDivision(this.procurementDivision, this.division);
    const cond = await conditionNow(name);
    if (cond && (this.isNew || this.isModified('division')) && !cond.division.$in.includes(this.division ?? null)) {
      throw Object.assign(new Error(this.division
        ? `This belongs to the ${this.division} division, which you are not assigned to.`
        : 'Your account has no division, so this record has none to take (nothing it is raised against decides one). An administrator assigns divisions in Setup › Divisions & isolation.'), { status: 403, statusCode: 403, expose: true, code: 'DIVISION_FORBIDDEN' });
    }
  });
  schema.pre('insertMany', async function stampMany(docs) {
    const user = getStore()?.req?.user;
    const cond = await conditionNow(name);
    for (const d of [].concat(docs || [])) {
      if (!d.division) d.division = await deriveDivision(name, d, { userId: user?._id });
      if (name === 'MaterialRequest' && d.procurementDivision) validateProcurementDivision(d.procurementDivision, d.division);
      if (cond && !cond.division.$in.includes(d.division ?? null)) throw Object.assign(new Error('One or more rows belong to a division you are not assigned to.'), { status: 403, statusCode: 403, expose: true, code: 'DIVISION_FORBIDDEN' });
    }
  });
  installDenialLog(name, schema);
}

export { SYS };
export default { PARENTS, install, bindStore, loadAccess, userDivisions, divisionOfProduct, divisionCondition, singleDivision, deriveDivision, withoutDivisionScope, invalidateAccess, primeAccess };
