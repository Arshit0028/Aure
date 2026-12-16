import { AsyncLocalStorage } from 'node:async_hooks';
import * as ownerScope from './ownerScope.js';
import * as divisionScope from './divisionScope.js';
import * as shopfloorScope from './shopfloorScope.js';
import mongoose from 'mongoose';
import { UserPlantAccess } from '../models/userPlantAccess.js';
import { resolveWritePlant, plantUpdateFields } from './plantWritePolicy.js';
import { catalogueIsolationEnabled, catalogueFilter, ownsCatalogue, LEGACY_CODE, NATIONAL_CODE, nationalStockPairAllowed } from './cataloguePolicy.js';
import { preserveInsertManySession, insertManySession } from './insertManyContext.js';

/**
 * Plant isolation for every collection, enforced where the data is read and
 * written.
 *
 * ── Every model is classified once, by name, as it compiles ───────────────
 *
 *   plant       has a `plant` field                    scoped by plant
 *   warehouse   stock-ledger records                    scoped by their warehouse's plant
 *               (balances, ledger entries, movements, reservations, bins,
 *               cycle counts — a transfer is visible to both plants)
 *   added       neither — a `plant` field is ADDED     scoped by plant
 *               before the model compiles (sales orders, POs, requisitions,
 *               GRNs, issues, gate passes, production entries, invoices,
 *               journals, inspections, audit events, …)
 *   shared      master and system data                 not scoped
 *               (users, roles, plants, items, customers, suppliers, chart of
 *               accounts, BOMs, number series, company settings)
 *
 * The full classification is logged at boot and printed by
 * `node src/seed/checkPlantIsolation.js <email>`. Adjust it without code:
 *
 *   PLANT_SHARED_MODELS=Foo,Bar        force these to shared
 *   PLANT_SCOPED_MODELS=Bom,Item       force these to be plant-owned
 *   PLANT_WAREHOUSE_MODELS=Foo         scope these through their warehouse
 *
 * ── How classification hooks in ───────────────────────────────────────────
 *
 * Every model compile goes through Mongoose's `_model(name, schema)` — also
 * for `import { model } from 'mongoose'`. Wrapping it gives the model name
 * (needed to tell masters from transactions) and the ROOT schema only, so
 * embedded line schemas never get a plant field. It must run before the
 * models compile, which is why app.js imports this file first.
 *
 * ── Who is asking ─────────────────────────────────────────────────────────
 *
 * `plantContext` (mounted early in app.js) opens an AsyncLocalStorage scope
 * holding the request. Routes authenticate later, so the user's access is
 * resolved lazily at the first query, once per request, and cached 30 s.
 *
 * ── New records get a plant automatically ─────────────────────────────────
 *
 * When a record is created without a plant, it takes the plant of what it
 * references — its work order, sales order, purchase order, requisition,
 * warehouse, or the entity an audit line is about — and only failing that,
 * the user's home plant (Setup › Access), or the company's only plant when it
 * has just one. A restricted user can never create a record in a plant they
 * are not assigned to.
 *
 * ── Rollout ───────────────────────────────────────────────────────────────
 *
 * Records created before this have no plant and are invisible to restricted
 * users until `node src/seed/backfillPlant.js` assigns them (it uses the same
 * derivation). A non-exempt user with no plant-access record sees no plant.
 */

const als = new AsyncLocalStorage();
/* Record ownership (tenancy/ownerScope.js) reads the same request store. */
ownerScope.bindStore(() => als.getStore());
divisionScope.bindStore(() => als.getStore());
shopfloorScope.bindStore(() => als.getStore());
ownerScope.useDenialLog(divisionScope.installDenialLog);
/* Strict = a user with no plant assignment sees no plant. Switched by PLANT_SCOPE_STRICT=true or, after its
   pre-flight, from Setup › Plant setup (accesspolicy.plantStrict). */
const STRICT = () => true; // Unassigned operational users must never inherit every plant.
const ALWAYS_ALL_ROLES = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((r) => r.trim().toUpperCase());
const list = (v) => new Set(String(v || '').split(',').map((s) => s.trim()).filter(Boolean));
/** Whether a person with no plant assignment sees nothing (production) — for screens that say so. */
export const strictPlantScope = () => STRICT();
/** Roles never restricted by plant (administrators, management). */
export const unrestrictedRoles = () => ALWAYS_ALL_ROLES();

/* -------------------------------------------------------------------------- *
 * Classification
 * -------------------------------------------------------------------------- */

const SHARED = new Set([
  /* identity and access */
  'User', 'Role', 'Permission', 'UserPlantAccess', 'Session', 'RefreshToken', 'ApiKey', 'PasswordReset', 'Invite',
  /* Google sign-in and Gmail sending (round 119): a person's, not a plant's */
  'GoogleAccount', 'OAuthState', 'OAuthTicket',
  /* plant structure */
  'Plant',
  /* masters used by every plant */
  'Item', 'Product', 'ItemCategory', 'Category', 'ProductCategory', 'MaterialGroup', 'Uom', 'UOM', 'UnitOfMeasure',
  'Customer', 'Supplier', 'Vendor', 'Contact', 'Account', 'ChartOfAccount', 'TaxRate', 'TaxCode', 'HsnCode', 'Currency',
  'Bom', 'BOM', 'BillOfMaterial', 'BomRevision', 'DesignPackage', 'DesignRevision', 'Routing',
  'ApprovalPolicy', 'InspectionPlan',
  /* reference lists every plant picks from */
  'Department', 'Tax', 'FiscalPeriod', 'DocumentType', 'DowntimeReason', 'LeaveType', 'MailSetting', 'EmailOtp',
  /* per-user or attached-to-something records, protected through their owner */
  'LoginHistory', 'FileAsset', 'ProductMediaBlob',
  /* company-wide documents and settings */
  'CompanyProfile', 'SalesCompanyProfile', 'DocumentSettings', 'BrandAsset',
  'TermsTemplate', 'SalesTermsTemplate', 'DocumentTermsTemplate', 'Setting', 'Settings', 'AppSetting',
  /* the register of issued PDFs: checked by anyone holding a copy, without a plant */
  'DocumentIssue',
  /* addressed to a recipient already; filtering by plant would hide a person's own mail */
  'Notification', 'SalesNotification', 'EmailLog', 'EmailTemplate',
  /* sequencing and infrastructure */
  'NumberSeries', 'NumberReservation', 'Counter', 'IdempotencyKey', 'Migration', 'Lock', 'Job',
]);
const SYSTEM_PATTERN = /(Token|Session|Idempotency|Counter|Series|Migration|Lock|Cache|Queue)$/;

const WAREHOUSE_PATHS = ['warehouse', 'fromWarehouse', 'toWarehouse', 'sourceWarehouse', 'targetWarehouse', 'destinationWarehouse'];

/*
 * Scoped THROUGH the warehouse: only stock-ledger records, which always carry
 * one. A document whose warehouse is optional (a PO, a requisition, a
 * production entry) would vanish for restricted users whenever the field is
 * empty — those carry their own plant instead, inherited from the warehouse,
 * work order or PO they reference.
 */
const WAREHOUSE_SCOPED = new Set(['StockBalance', 'StockLedgerEntry', 'StockMovement', 'StockReservation', 'Bin', 'CycleCount', 'StockTransfer']);

/* References whose plant a new record should inherit, most specific first. */
const INHERIT_FROM = ['workOrder', 'productionEntry', 'salesOrder', 'purchaseOrder', 'materialRequest', 'grn',
  'quotation', 'proforma', 'rfq', 'shipment', 'deliveryChallan', 'invoice', 'salesInvoice', 'machine', 'workCenter',
  'warehouse', 'targetWarehouse', 'sourceWarehouse', 'fromWarehouse', 'toWarehouse', 'destinationWarehouse'];
/*
 * Parents a record must AGREE with. A production entry, inspection, requisition
 * or GRN is physically part of its work order / PO — it cannot be in another
 * plant. (Sales orders are deliberately not here: one order can be built in
 * two plants, so its lines' work orders may legitimately differ from it.)
 */
export const STRICT_PARENTS = ['workOrder', 'productionEntry', 'purchaseOrder', 'materialRequest', 'grn'];

/* Polymorphic references (audit lines, journals): [typeField, idField]. */
const POLY_REFS = [['entityType', 'entityId'], ['referenceType', 'referenceId'], ['refModel', 'refId']];

export const MODES = new Map(); // model name → 'plant' | 'warehouse' | 'added' | 'shared'

const refsWarehouse = (schema, p) => {
  const t = schema.path(p);
  if (!t) return false;
  const ref = t.options?.ref || t.caster?.options?.ref;
  return ref === 'Warehouse' || (!ref && t.instance === 'ObjectId');
};

function classify(name, schema) {
  if (catalogueIsolationEnabled() && ['Item', 'Bom'].includes(name)) return 'catalogue';
  const forceShared = list(process.env.PLANT_SHARED_MODELS);
  const forceScoped = list(process.env.PLANT_SCOPED_MODELS);
  if (forceShared.has(name)) return 'shared';
  if (!forceScoped.has(name) && (SHARED.has(name) || SYSTEM_PATTERN.test(name))) return 'shared';
  if (schema.path('plant')) return 'plant';
  const forceWarehouse = list(process.env.PLANT_WAREHOUSE_MODELS);
  if ((WAREHOUSE_SCOPED.has(name) || forceWarehouse.has(name)) && WAREHOUSE_PATHS.some((p) => refsWarehouse(schema, p))) return 'warehouse';
  return 'added';
}

/* -------------------------------------------------------------------------- *
 * Request context and the user's access
 * -------------------------------------------------------------------------- */

const CACHE_MS = Math.max(0, Number(process.env.PLANT_ACCESS_CACHE_SECONDS || 0)) * 1000;
const cache = new Map(); // userId -> { at, access }
export function invalidatePlantScope(userId) {
  if (userId) cache.delete(String(userId)); else cache.clear();
}

/** The current request's store ({ req, … }) — read by services/perf.js to attribute database time. */
export const getRequestStore = () => als.getStore();

/** Express middleware — opens the per-request scope. Mount once, early. */
export function plantContext(req, res, next) {
  als.run({ req, bypass: 0, access: undefined }, next);
}

/** Runs fn with plant scoping off — for system lookups inside a request. */
export async function withoutPlantScope(fn) {
  const store = als.getStore();
  if (!store) return fn();
  return als.run({ ...store, bypass: (store.bypass || 0) + 1 }, fn);
}

function forbidden(message) {
  return Object.assign(new Error(message), { status: 403, statusCode: 403, code: 'PLANT_FORBIDDEN', expose: true });
}

const oid = (v) => new mongoose.Types.ObjectId(String(v?._id || v));

/**
 * The working plant the screen asked for (header X-Plant: <plant id>), or null.
 * It can only NARROW: a person assigned to NEMR001 + NILS002 may work in one of
 * them; a plant they are not assigned to is ignored, never added. Administrators
 * and all-plant users may pick any one plant. Pure; tested.
 */
export function narrowToSelected(acc, selected) {
  if (!acc || !selected || !mongoose.isValidObjectId(String(selected))) return acc;
  const p = String(selected);
  if (acc.restricted && !acc.ids.some((id) => String(id) === p)) return { ...acc, selectedIgnored: p };
  return { restricted: true, ids: [oid(p)], home: oid(p), selected: p, assigned: acc };
}
const selectedOf = (req) => {
  const v = req?.headers?.['x-plant'];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};

/**
 * The signed-in user's access, once per request:
 *   { restricted: bool, ids: [ObjectId], home: ObjectId|null }
 * or null when nobody is signed in (or the caller opted out).
 * Narrowed to the working plant when the request names one.
 */
async function access() {
  const store = als.getStore();
  if (!store || store.bypass > 0) return null;
  const user = store.req?.user;
  if (!user?._id) return null;
  if (store.access !== undefined) return store.access;

  const key = String(user._id);
  const hit = cache.get(key);
  if (CACHE_MS && hit && Date.now() - hit.at < CACHE_MS) { store.access = narrowToSelected(hit.access, selectedOf(store.req)); return store.access; }

  if (!store.pending) {
    /* The access policy and this person's plant assignment are two independent reads. They
       used to be chained, which cost a second round trip to the database on every request
       whose 30-second caches had gone cold — unnoticeable beside a local database, a quarter
       of a second each on a hosted one. */
    store.pending = Promise.all([
      divisionScope.loadAccess().catch(() => null),
      UserPlantAccess.findOne({ user: user._id }).lean(),
    ]).then(([, a]) => {
      let acc;
      /* Administrators and management are never locked out by a missing assignment. */
      const unrestrictedRole = user.permissionSet?.has?.('admin.update') || (user.roleCodes || []).some((r) => ALWAYS_ALL_ROLES().includes(r));
      if (!a) acc = STRICT() && !unrestrictedRole ? { restricted: true, ids: [], home: null } : { restricted: false, ids: [], home: null };
      else if (a.allPlants) acc = { restricted: false, ids: [], home: a.defaultPlant ? oid(a.defaultPlant) : null };
      else {
        const ids = (a.plants || []).map(oid);
        acc = { restricted: true, ids, home: a.defaultPlant && ids.some(id => String(id) === String(a.defaultPlant)) ? oid(a.defaultPlant) : ids[0] || null };
      }
      if (CACHE_MS) cache.set(key, { at: Date.now(), access: acc });
      store.access = narrowToSelected(acc, selectedOf(store.req));
      return store.access;
    });
  }
  return store.pending;
}

/**
 * The plant this request belongs to: the working plant when one is selected, otherwise the user's
 * default. The same value the save hook stamps a new record with when it has nothing to inherit
 * from, exported so a document can be priced for the plant it is about to be saved in.
 */
export async function homePlant() {
  return (await access())?.home || null;
}

/**
 * The current request's scope.
 *   null                          unrestricted
 *   { ids: [ObjectId], default }  restricted to these plants
 */
export async function currentPlantScope() {
  const a = await access();
  const header=selectedOf(als.getStore()?.req);
  if (a && header && !mongoose.isValidObjectId(header)) throw forbidden('Invalid working plant. Select a plant again.');
  if (a?.selectedIgnored) throw forbidden('The selected working plant is not assigned to you. Choose an authorized plant.');
  if (a?.restricted && a.ids.length > 1 && !a.selected) {
    const home = a.home && inSet(a.ids, a.home) ? a.home : null;
    return { ids: home ? [home] : [], default: home };
  }
  return a?.restricted ? { ids: a.ids, default: a.home } : null;
}

/**
 * What the user is ASSIGNED, ignoring the working plant — for the plant picker,
 * which must offer every plant they may switch to. Same shape as currentPlantScope(),
 * plus the working plant in force (or the one that was refused).
 */
export async function assignedPlantScope() {
  const a = await access();
  const base = a?.assigned || a;
  return {
    scope: base?.restricted ? { ids: base.ids, default: base.home } : null,
    selected: a?.selected || null,
    selectedIgnored: a?.selectedIgnored || null,
  };
}

/** Plant ids the current user may use, or null for "all". */
export async function allowedPlantIds() {
  const s = await currentPlantScope();
  return s ? s.ids.map(String) : null;
}

/** Throws 404 when the plant is outside the user's scope. Use around raw driver reads. */
export async function assertPlantAccess(plantId, what = 'This record') {
  const s = await currentPlantScope();
  if (!s) return;
  if (!plantId || !s.ids.some((id) => String(id) === String(plantId?._id || plantId))) {
    /* Same answer as "not found": confirming another plant's record exists is itself a leak. */
    throw Object.assign(new Error(`${what} was not found.`), { status: 404, statusCode: 404, expose: true });
  }
}

/* -------------------------------------------------------------------------- *
 * Deriving a record's plant
 * -------------------------------------------------------------------------- */

/*
 * The company's only plant, when it has exactly one (cached a minute). A record with nothing to
 * inherit from, created by someone without a home plant (administrators and management see every
 * plant and usually have none), used to be saved with NO plant — and with strict plant access that
 * record is invisible to everyone assigned to the plant: a manual PO or a requisition raised by
 * management never reached Purchase. With one plant there is no other place it could belong.
 */
export async function solePlant() {
  const store=als.getStore();
  const lookup=async()=> {
    const Plant=mongoose.models.Plant;
    if(!Plant) return null;
    const rows=await Plant.find({}).select('_id').limit(2).setOptions({skipPlantScope:true}).lean();
    return rows.length===1 ? rows[0]._id : null;
  };
  if(!store) return lookup();
  return store.solePlantPromise ||= lookup();
}
export const forgetSolePlant = () => { const store=als.getStore(); if(store) delete store.solePlantPromise; };

const unscoped = (q) => q.setOptions({ skipPlantScope: true });

async function plantOfRef(modelName, id, session = null) {
  const Model = mongoose.models[modelName];
  if (!Model || !id || !mongoose.isValidObjectId(String(id?._id || id))) return null;
  const mode = MODES.get(modelName);
  if (mode === 'plant' || mode === 'added' || modelName === 'Warehouse') {
    const d = await Model.collection.findOne({ _id: oid(id) }, { projection: {plant:1}, ...(session ? {session} : {}) });
    return d?.plant || null;
  }
  if (mode === 'warehouse') {
    const paths = Model.schema.$plantScopePaths || [];
    const d = await Model.collection.findOne({ _id: oid(id) }, { projection: Object.fromEntries(paths.map(p=>[p,1])), ...(session ? {session} : {}) });
    const plants=[];
    for (const p of paths) if(d?.[p]) plants.push(await plantOfRef('Warehouse', d[p], session));
    return plants.length && plants.every(Boolean) && new Set(plants.map(String)).size===1 ? plants[0] : null;
  }
  return null;
}

/**
 * The plant a record belongs to, from what it references. Exported so the
 * backfill script assigns legacy rows exactly as live writes are assigned.
 */
export async function derivePlant(modelName, doc, session = null) {
  const Model = mongoose.models[modelName];
  if (!Model || !doc) return null;
  const schema = Model.schema;
  const get = (p) => (typeof doc.get === 'function' ? doc.get(p) : doc[p]);

  const candidates = [...INHERIT_FROM, ...Object.keys(schema.paths)]
    .filter((p, i, all) => all.indexOf(p) === i && !p.includes('.') && p !== '_id' && p !== 'plant');
  for (const p of candidates) {
    const t = schema.path(p);
    const ref = t?.options?.ref;
    if (!ref || typeof ref !== 'string' || ref === 'Plant' || MODES.get(ref) === 'shared') continue;
    const v = get(p);
    if (!v) continue;
    const pl = await plantOfRef(ref, v, session);
    if (pl) return pl;
  }
  for (const [typeField, idField] of POLY_REFS) {
    const type = get(typeField);
    const id = get(idField);
    if (type && id && MODES.get(type) && MODES.get(type) !== 'shared') {
      const pl = await plantOfRef(type, id, session);
      if (pl) return pl;
    }
  }
  return null;
}

/**
 * The plant a record's strict parent is in, with that parent's name — or null.
 * Used to refuse a record whose plant contradicts its own work order or PO.
 */
export async function linkedPlants(modelName, doc, session = null, requireComplete = false) {
  const Model = mongoose.models[modelName];
  if (!Model || !doc) return [];
  const get = p => typeof doc.get === 'function' ? doc.get(p) : doc[p];
  const out=[];
  // Check each explicit operational parent, not simply the first match.
  for (const p of new Set([...STRICT_PARENTS, ...INHERIT_FROM, 'lead','invoice','gateEntry','employee','requisition','orderPackage'])) {
    const ref = Model.schema.path(p)?.options?.ref;
    const v = get(p);
    if (!ref || !v || !['plant','added','warehouse'].includes(MODES.get(ref))) continue;
    const plant = await plantOfRef(ref, v, session);
    if (!plant) { if(requireComplete) throw forbidden('A linked document has no verified plant. Review its original record.'); out.push(null); }
    else out.push(plant);
  }
  for (const [typeField,idField] of POLY_REFS) {
    const type=get(typeField), id=get(idField);
    if(type && id && MODES.get(type) && MODES.get(type)!=='shared') {
      const plant=await plantOfRef(type,id,session);
      if(!plant) { if(requireComplete) throw forbidden('A linked document has no verified plant. Review its original record.'); out.push(null); }
      else out.push(plant);
    }
  }
  return out;
}

async function verifyPlant(plant,session=null) {
  const store=als.getStore();
  const key=String(plant);
  const lookup=async()=> {
    const Plant=mongoose.models.Plant;
    if(!Plant || !mongoose.isValidObjectId(key)) throw forbidden('Unknown plant.');
    const row=await Plant.collection.findOne({_id:oid(plant),isActive:{$ne:false}},{projection:{_id:1},...(session?{session}:{})});
    if(!row) throw forbidden('The plant does not exist or is inactive.');
  };
  // Plant lookup is shared only within one request, never across users.
  if(session || !store) return lookup();
  store.verifiedPlants ||= new Map();
  if(!store.verifiedPlants.has(key)) store.verifiedPlants.set(key,lookup());
  return store.verifiedPlants.get(key);
}

async function stampPlant(name, doc, session, isNew=true) {
  const store=als.getStore();
  const actor=store?.bypass ? null : store?.req?.user;
  const audit=name==='AuditEvent';
  try {
    const a=await access();
    const c=await currentPlantScope();
    const working=a?.selected ? a.home : c?.default || a?.home || null;
    const parents=await linkedPlants(name,doc,session,Boolean(actor)&&!audit);
    if(!parents.length) {
      const inherited=await derivePlant(name,doc,session);
      if(inherited) parents.push(inherited);
    }
    // Audit records with unresolved or contradictory context are retained without plant.
    if(audit && parents.some(v=>!v)) {doc.plant=undefined;return null;}
    const explicit=doc.plant;
    const plant=resolveWritePlant({parentPlants:parents,explicit,working,
      sole: audit || parents.length || explicit || working ? null : await solePlant(),
      allowed:c?.ids??null,requirePlant:Boolean(actor)&&!audit});
    if(actor && plant) await verifyPlant(plant,session);
    if(plant && (isNew || !doc.plant)) doc.plant=plant;
    return plant;
  } catch(e) {
    if(audit && ['PLANT_MISMATCH','PLANT_FORBIDDEN','PLANT_REQUIRED'].includes(e.code)) {doc.plant=undefined;return null;}
    throw e;
  }
}

/* -------------------------------------------------------------------------- *
 * Hooks
 * -------------------------------------------------------------------------- */

const QUERY_OPS = [
  'find', 'findOne', 'countDocuments', 'distinct',
  'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace',
  'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'replaceOne',
];
const UPSERTING = new Set(['findOneAndUpdate', 'findOneAndReplace', 'updateOne', 'updateMany', 'replaceOne']);

const inSet = (set, v) => v != null && set.some((x) => String(x) === String(v?._id || v));

/**
 * Warehouses of the user's plants, resolved once per request.
 *
 * Every read of a stock collection asks this before it may run, so it sits in front of a
 * great many queries. It used to remember the ANSWER, which is only there once the lookup has
 * come back — so the dozen stock queries a dashboard starts together all found nothing
 * remembered and each sent its own. Remembering the PROMISE instead means the first one to ask
 * does the lookup and the rest wait on it: one round trip for the request, not one per query.
 *
 * Keyed by the plants in scope, because a request that narrows to one plant must not be
 * answered with the warehouses of all of them.
 */
async function allowedWarehouses(scope) {
  const store = als.getStore();
  const key = (scope.ids || []).map(String).sort().join(',');
  if (store?.warehousesFor?.key === key) return store.warehousesFor.promise;
  const Warehouse = mongoose.models.Warehouse;
  if (!Warehouse) return [];
  const promise = unscoped(Warehouse.find({ plant: { $in: scope.ids } }).select('_id')).lean()
    .then((ws) => ws.map((w) => w._id))
    /* A failed lookup must not be remembered, or the whole request fails on one hiccup. */
    .catch((err) => { if (store?.warehousesFor?.key === key) delete store.warehousesFor; throw err; });
  if (store) store.warehousesFor = { key, promise };
  return promise;
}

/**
 * An explicit equality on a scoped path that points outside the user's scope
 * is refused rather than filtered: filtering would make an upsert miss the
 * existing row and insert a duplicate (two stock balances for one item and
 * warehouse is how ledgers stop reconciling).
 */
function assertFilterWithin(filter, path, allowed) {
  const v = filter?.[path];
  if (v == null) return;
  const isOid = v instanceof mongoose.Types.ObjectId || typeof v === 'string';
  const values = isOid ? [v] : v.$in ? v.$in : v.$eq ? [v.$eq] : null;
  if (values && values.some((x) => !inSet(allowed, x))) throw forbidden('That belongs to a plant you are not assigned to.');
}

/** Request-local catalogue owner. Unselected all-plant admins see the legacy catalogue;
 * selecting National is required before seeing or changing its masters. No backfill. */
async function catalogueContext() {
  const store = als.getStore();
  if (!store?.req?.user || store.bypass) return null;
  const s = await currentPlantScope();
  if (!store.catalogueLegacy) store.catalogueLegacy = mongoose.models.Plant.collection.findOne({code: LEGACY_CODE, isActive: {$ne:false}}, {projection:{_id:1}});
  const legacy = (await store.catalogueLegacy)?._id;
  if (!legacy) throw forbidden('Legacy plant NEMR001 was not verified. Catalogue isolation is blocked.');
  const working = s ? (s.ids.length === 1 ? s.ids[0] : null) : legacy;
  return { working, legacy, cond: catalogueFilter(working, legacy), isLegacy: String(working) === String(legacy) };
}
export async function nationalCatalogueSelected() {
  if (!catalogueIsolationEnabled()) return false;
  const c = await catalogueContext(); if (!c?.working) return false;
  const p = await mongoose.models.Plant.collection.findOne({_id:c.working, code:NATIONAL_CODE, isActive:{$ne:false}}, {projection:{_id:1}});
  return Boolean(p);
}
/** Final stock mutation guard, including callers using raw item ids rather than a picker. */
export async function assertCatalogueStockPair(item, warehouse, session) {
  if (!catalogueIsolationEnabled()) return;
  const store = als.getStore();
  if (store?.bypass) throw forbidden('Stock posting cannot bypass catalogue ownership.');
  const options = {projection:{plant:1}, ...(session ? {session} : {})};
  // MongoDB transactions do not support parallel commands on the same session.
  const n = await mongoose.models.Plant.collection.findOne({code:NATIONAL_CODE, isActive:{$ne:false}}, {projection:{_id:1}});
  const c = await catalogueContext();
  const i = await mongoose.models.Item.collection.findOne({_id:oid(item)}, options);
  const w = await mongoose.models.Warehouse.collection.findOne({_id:oid(warehouse)}, options);
  if (!n || !i || !w) throw forbidden('Item, warehouse or National plant ownership could not be verified.');
  if (!nationalStockPairAllowed(i.plant, w.plant, n._id, c?.working)) throw forbidden('National stock requires National-owned item and warehouse in the selected National plant.');
}

function installCatalogue(name, schema) {
  schema.$plantScoped = 'catalogue';
  schema.add({ plant: { type: mongoose.Schema.Types.ObjectId, ref: 'Plant', index: true } });
  schema.$plantScopePaths = ['plant'];
  async function checkBom(doc, c, session) {
    if (name !== 'Bom') return;
    const ids = [doc.item, ...(doc.components || []).map(x => x.item)].filter(Boolean).map(oid);
    if (!ids.length) return;
    const items = await mongoose.models.Item.collection.find({_id:{$in:ids}}, {projection:{plant:1}, ...(session?{session}:{})}).toArray();
    if (items.length !== new Set(ids.map(String)).size || items.some(i=>!ownsCatalogue(i.plant,c.working,c.legacy))) throw forbidden('BOM product and all materials must belong to the working catalogue.');
  }
  async function checkWarehouse(doc,c,session) {
    if(name!=='Item' || !doc.defaultWarehouse)return;
    const w=await mongoose.models.Warehouse.collection.findOne({_id:oid(doc.defaultWarehouse)}, {projection:{plant:1},...(session?{session}:{})});
    if(!w || !ownsCatalogue(w.plant,c.working,c.legacy))throw forbidden('The default warehouse must belong to the working plant.');
  }
  async function newDoc(doc, c, session) {
    if (!c) return;
    if (!c.working) throw forbidden('Select an authorized working plant.');
    if (doc.plant && String(doc.plant) !== String(c.working)) throw forbidden('Catalogue ownership cannot be supplied for another plant.');
    await verifyPlant(c.working, session);
    // Preserve existing legacy creation semantics and ownership; explicit ownership for new other-plant records.
    if (!c.isLegacy) doc.plant = c.working;
    await checkBom(doc,c,session);
    await checkWarehouse(doc,c,session);
  }
  schema.pre(QUERY_OPS, {document:false, query:true}, async function catalogueQuery() {
    const c = await catalogueContext(); if (!c) return;
    // Do not honor request-level skipPlantScope for the catalogue; only trusted ALS bypass.
    if (UPSERTING.has(this.op)) {
      const u = this.getUpdate() || {};
      if (Array.isArray(u) || ['replaceOne','findOneAndReplace'].includes(this.op)) throw forbidden('Catalogue replacement/pipeline updates are not permitted.');
      if (plantUpdateFields(u,['plant']).length) throw forbidden('Existing catalogue ownership is immutable.');
      if (this.getOptions().upsert && !c.isLegacy) throw forbidden('Create National catalogue entries explicitly, not through upsert.');
      if (name==='Item') {
        for(const m of plantUpdateFields(u,['defaultWarehouse'])) {
          if(!['$set','$unset'].includes(m.op) || m.key.includes('.')) throw forbidden('Choose a complete default warehouse reference.');
          if(m.op==='$set') await checkWarehouse({defaultWarehouse:m.value},c,this.getOptions().session);
        }
      }
      if (name === 'Bom') {
        const changes = plantUpdateFields(u,['item','components']);
        if (changes.length) {
          if (changes.some(m=>!['$set'].includes(m.op) || m.key.includes('.'))) throw forbidden('Save a complete BOM revision instead of patching references.');
          const patch = Object.fromEntries(changes.map(m=>[m.key,m.value]));
          await checkBom(patch,c,this.getOptions().session);
        }
      }
    }
    this.and([c.cond]);
  });
  schema.pre('aggregate', async function catalogueAggregate() {
    const c=await catalogueContext(); if(!c)return;
    const first=this.pipeline()[0];
    if(first && (first.$search || first.$geoNear || first.$vectorSearch)) throw forbidden('Catalogue search must be plant scoped.');
    this.pipeline().unshift({$match:c.cond});
  });
  schema.pre('save', async function catalogueSave() {
    const c=await catalogueContext(); if(!c)return;
    if(this.isNew) return newDoc(this,c,this.$session());
    if(this.isModified('plant') || !ownsCatalogue(this.plant,c.working,c.legacy)) throw forbidden('Catalogue ownership is immutable or outside the working plant.');
    if(name==='Bom' && (this.isModified('item') || this.isModified('components'))) await checkBom(this,c,this.$session());
    if(name==='Item' && this.isModified('defaultWarehouse')) await checkWarehouse(this,c,this.$session());
  });
  schema.pre('deleteOne',{document:true,query:false},async function catalogueDelete(){const c=await catalogueContext();if(c&&!ownsCatalogue(this.plant,c.working,c.legacy))throw forbidden('Catalogue entry is outside the working plant.');});
  schema.pre('insertMany', async function catalogueInsert(docs) {
    const c=await catalogueContext(); if(!c)return;
    for(const doc of docs) await newDoc(doc,c,insertManySession());
  });
  // Mongoose bulkWrite does not run query/save middleware. Scope legacy writes and block
  // new National bulk mutations until each operation can be validated by the ordinary paths.
  schema.pre('bulkWrite', async function catalogueBulk(ops) {
    const c=await catalogueContext(); if(!c)return;
    if(!c.isLegacy || name==='Bom') throw forbidden('Use verified catalogue create/update operations instead of bulkWrite.');
    for(const op of ops || []) {
      const [kind,v]=Object.entries(op)[0] || [];
      if(kind==='insertOne') {await newDoc(v.document,c,null); continue;}
      if(!['updateOne','updateMany','deleteOne','deleteMany'].includes(kind) || Array.isArray(v.update) || plantUpdateFields(v.update || {},['plant']).length) throw forbidden('Unsafe catalogue bulk operation.');
      if(plantUpdateFields(v.update||{},['defaultWarehouse']).length)throw forbidden('Set a default warehouse through the verified catalogue edit.');
      v.filter={$and:[v.filter||{},c.cond]};
    }
  });
}

function install(name, schema, mode) {
  schema.$plantScoped = mode;
  if (mode === 'added') {
    schema.add({ plant: { type: mongoose.Schema.Types.ObjectId, ref: 'Plant', index: true } });
  }
  const byPlant = mode !== 'warehouse';
  const whPaths = byPlant ? [] : WAREHOUSE_PATHS.filter((p) => refsWarehouse(schema, p));
  schema.$plantScopePaths = byPlant ? ['plant'] : whPaths;

  /* The condition every read and write is ANDed with — never assigned over the
     caller's own filter, which `where()` would do. */
  async function condition() {
    const s = await currentPlantScope();
    if (!s) return null;
    if (byPlant) return { s, allowed: s.ids, cond: { plant: { $in: s.ids } } };
    const w = await allowedWarehouses(s);
    const ors = whPaths.map((p) => ({ [p]: { $in: w } }));
    return { s, allowed: w, cond: ors.length === 1 ? ors[0] : { $and: [
      { $or: ors },
      ...whPaths.map(p=>({ $or: [{[p]:null},{[p]:{$in:w}}] })),
    ] } };
  }

  schema.pre(QUERY_OPS, { document: false, query: true }, async function scopeQuery() {
    if (this.getOptions?.().skipPlantScope) return;
    const c = await condition();
    const store=als.getStore();
    const actor=store?.bypass ? null : store?.req?.user;
    if (actor && UPSERTING.has(this.op)) {
      if (['replaceOne','findOneAndReplace'].includes(this.op)) throw forbidden('Replacing a plant-owned record is not permitted.');
      const update=this.getUpdate() || {};
      const mutations=plantUpdateFields(update, schema.$plantScopePaths);
      if(byPlant) {
        const parentPaths=[...new Set([...STRICT_PARENTS,...INHERIT_FROM,'lead','invoice','gateEntry','employee','requisition','orderPackage'])].filter(p=>schema.path(p)?.options?.ref && ['plant','added','warehouse'].includes(MODES.get(schema.path(p).options.ref)));
        for(const m of plantUpdateFields(update,parentPaths)) {
          if(!['$set','$setOnInsert','$unset'].includes(m.op) || m.key.includes('.')) throw forbidden('Unsupported change to a plant-linked reference.');
          if(!m.value || m.op==='$unset') continue;
          const ref=schema.path(m.key)?.options?.ref;
          const linked=await plantOfRef(ref,m.value,this.getOptions?.().session);
          if(!linked) throw forbidden('The linked record has no verified plant.');
          if(c && !inSet(c.allowed,linked)) throw forbidden('The linked record belongs to another plant.');
          this.and([{plant:linked}]);
          if(this.getOptions?.().upsert) {
            const existing=update.plant || update.$set?.plant || update.$setOnInsert?.plant;
            if(existing && String(existing)!==String(linked)) throw forbidden('The linked record conflicts with the document plant.');
            if(!existing) {update.$setOnInsert={...(update.$setOnInsert||{}),plant:linked};this.setUpdate(update);}
          }
        }
      }

      for(const m of mutations) {
        if (!['$set','$setOnInsert'].includes(m.op) || !mongoose.isValidObjectId(String(m.value?._id || m.value || ''))) throw forbidden('Plant and warehouse ownership cannot be removed or rewritten.');
        if (c && !inSet(c.allowed,m.value)) throw forbidden('That belongs to a different plant.');
        // Existing rows must already carry the exact ownership value being supplied.
        // This also prevents an administrator's ordinary update from replanting a record.
        if(m.op==='$set' || !this.getOptions?.().upsert) this.and([{[m.key]:m.value}]);
      }
    }
    if (UPSERTING.has(this.op) && byPlant && this.getOptions?.().upsert) {
      /* An upsert that inserts must still land in a plant. */
      const update = this.getUpdate() || {};
      /* The filter names the plant too ({ plant: X, kind: 'LOGO' }): MongoDB inserts with that plant.
         Adding the user's home plant on top would OVERRIDE it — plant 2's logo, counter or profile
         landed on plant 1 ("plant … already exists"). */
      const f = this.getFilter?.() || {};
      const inFilter = f.plant != null && (typeof f.plant !== 'object' || f.plant instanceof mongoose.Types.ObjectId || f.plant.$eq != null);
      const named = update.plant || update.$set?.plant || update.$setOnInsert?.plant || (inFilter ? (f.plant?.$eq || f.plant) : null);
      const namedValues=[update.plant,update.$set?.plant,update.$setOnInsert?.plant,inFilter?(f.plant?.$eq||f.plant):null].filter(Boolean);
      if(new Set(namedValues.map(String)).size>1) throw forbidden('Conflicting plants in upsert.');
      const a=await access();
      const working=a?.selected ? a.home : c?.s.default || a?.home || null;
      const plant=resolveWritePlant({explicit:named,working,sole:named||working?null:await solePlant(),allowed:c?.allowed??null,requirePlant:Boolean(actor)});
      if(plant) {
        if(actor) await verifyPlant(plant,this.getOptions?.().session);
        if(!named) this.setUpdate({ ...update, $setOnInsert: { ...(update.$setOnInsert || {}), plant } });
        this.and([{plant}]);
      }
    }
    if (!c) return;
    if (UPSERTING.has(this.op)) for (const p of schema.$plantScopePaths) assertFilterWithin(this.getFilter(), p, c.allowed);
    // MongoDB cannot extract $setOnInsert equality fields when the same
    // warehouse is repeated as both an equality and an $in predicate.
    // StockBalance upserts always identify one exact warehouse. The equality
    // already enforces the full warehouse scope after the check above; do not
    // add a redundant condition. Other writes retain the original guard.
    if (name === 'StockBalance' && this.getOptions?.().upsert && whPaths.length === 1) {
      const path = whPaths[0], raw = this.getFilter()?.[path];
      if ((typeof raw === 'string' || raw instanceof mongoose.Types.ObjectId) && mongoose.isValidObjectId(raw) && inSet(c.allowed, raw)) return;
    }
    this.and([c.cond]);
  });

  schema.pre('aggregate', async function scopeAggregate() {
    if (this.options?.skipPlantScope) return;
    const c = await condition();
    if (!c) return;
    const first = this.pipeline()[0];
    if (first && (first.$geoNear || first.$search || first.$vectorSearch)) throw forbidden('This search requires an explicitly plant-scoped pipeline.');
    this.pipeline().unshift({ $match: c.cond });
  });

  schema.pre('save', async function stampAndCheck() {
    const session=this.$session();
    const store=als.getStore();
    const actor=store?.bypass ? null : store?.req?.user;
    if (byPlant) {
      if(actor && !this.isNew && this.isModified('plant')) throw forbidden('Existing document plant ownership is immutable.');
      if(this.isNew || this.isModified('plant') || [...INHERIT_FROM,...STRICT_PARENTS,'lead','invoice','gateEntry','employee','requisition','orderPackage',...POLY_REFS.flat()].some(p=>this.isModified(p))) await stampPlant(name,this,session,this.isNew);
      if(name==='AuditEvent' && !this.plant) return;
      const c=await condition();
      if(c && !inSet(c.allowed,this.plant)) throw forbidden('The document is outside your working plant.');
      return;
    }
    const c=await condition();
    if(actor && !this.isNew && whPaths.some(p=>this.isModified(p))) throw forbidden('Existing stock warehouse ownership is immutable.');
    const values=whPaths.map(p=>this.get(p)).filter(Boolean);
    if(c && (!values.length || values.some(v=>!inSet(c.allowed,v)))) throw forbidden('Every warehouse on this transaction must belong to your working plant.');
    if(actor && this.isNew) {
      const plants=[]; for(const v of values) plants.push(await plantOfRef('Warehouse',v,session));
      if(!values.length || plants.some(v=>!v) || new Set(plants.map(String)).size!==1) throw forbidden('Stock transactions require warehouses in one verified plant. Use an approved cross-plant transfer procedure.');
      const parents=await linkedPlants(name,this,session,true);
      resolveWritePlant({parentPlants:parents,explicit:plants[0],working:c?.s.default||null,allowed:c?.s.ids??null});

    }
  });

  schema.pre('insertMany', async function checkMany(docs) {
    const c=name==='AuditEvent'?null:await condition();
    const store=als.getStore();
    const actor=store?.bypass ? null : store?.req?.user;
    const session=insertManySession();
    for(const d of [].concat(docs||[])) {
      if(byPlant) {
        await stampPlant(name,d,session,true);
        if(c && !(name==='AuditEvent' && !d.plant) && !inSet(c.allowed,d.plant)) throw forbidden('One or more rows are outside your working plant.');
      } else {
        const values=whPaths.map(p=>d[p]).filter(Boolean);
        if(c && (!values.length || values.some(v=>!inSet(c.allowed,v)))) throw forbidden('One or more rows name a warehouse outside the working plant.');
        if(actor) {
          const plants=[]; for(const v of values) plants.push(await plantOfRef('Warehouse',v,session));
          if(!values.length || plants.some(v=>!v) || new Set(plants.map(String)).size!==1) throw forbidden('Warehouse ownership could not be verified.');
          const parents=await linkedPlants(name,d,session,true);
          resolveWritePlant({parentPlants:parents,explicit:plants[0],working:c?.s.default||null,allowed:c?.s.ids??null});

        }
      }
    }
  });

}

/* -------------------------------------------------------------------------- *
 * Hook into model compilation
 * -------------------------------------------------------------------------- */

const proto = mongoose.Mongoose.prototype;
if (!proto._model.$plantWrapped) {
  const original = proto._model;
  const wrapped = function _model(name, schema, ...rest) {
    if (typeof name === 'string' && schema) { ownerScope.install(name, schema); divisionScope.install(name, schema); shopfloorScope.install(name, schema); } // whose record, which division
    if (typeof name === 'string' && schema && !schema.$plantScoped && !schema.$plantClassified) {
      const mode = classify(name, schema);
      schema.$plantClassified = true;
      MODES.set(name, mode);
      if (mode === 'catalogue') installCatalogue(name, schema);
      else if (mode !== 'shared') install(name, schema, mode);
    } else if (typeof name === 'string' && schema?.$plantScoped) {
      MODES.set(name, schema.$plantScoped); // recompiled (sales upgrade) — same schema, same mode
    }
    return preserveInsertManySession(original.call(this, name, schema, ...rest));
  };
  wrapped.$plantWrapped = true;
  proto._model = wrapped;

  /* Models compiled before this file loaded (its own UserPlantAccess import)
     cannot get hooks any more. Shared ones need none; anything else is left
     unclassified so scopedModels() reports it as NOT isolated. */
  for (const [name, model] of Object.entries(mongoose.models)) {
    if (!MODES.has(name) && classify(name, model.schema) === 'shared') MODES.set(name, 'shared');
  }
}

/** Classification of every compiled model, for boot logging and diagnostics. */
export function scopedModels() {
  const scoped = [];
  const shared = [];
  const missed = [];
  for (const [name, model] of Object.entries(mongoose.models)) {
    const mode = MODES.get(name);
    if (!mode) { missed.push(name); continue; }
    if (mode === 'shared') shared.push(name);
    else scoped.push(`${name}${mode === 'plant' ? '' : ` (${mode === 'warehouse' ? 'via warehouse' : 'plant added'})`}`);
  }
  return { scoped: scoped.sort(), shared: shared.sort(), missed: missed.sort() };
}

export default {
  plantContext, withoutPlantScope, currentPlantScope, assignedPlantScope, narrowToSelected, allowedPlantIds, assertPlantAccess,
  invalidatePlantScope, scopedModels, derivePlant, solePlant, MODES, STRICT_PARENTS,
};

