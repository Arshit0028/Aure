import { AsyncLocalStorage } from 'node:async_hooks';
import * as ownerScope from './ownerScope.js';
import * as divisionScope from './divisionScope.js';
import * as shopfloorScope from './shopfloorScope.js';
import mongoose from 'mongoose';
import { UserPlantAccess } from '../models/userPlantAccess.js';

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
 * derivation). A user with no plant-access record sees every plant until
 * PLANT_SCOPE_STRICT=true.
 */

const als = new AsyncLocalStorage();
/* Record ownership (tenancy/ownerScope.js) reads the same request store. */
ownerScope.bindStore(() => als.getStore());
divisionScope.bindStore(() => als.getStore());
shopfloorScope.bindStore(() => als.getStore());
ownerScope.useDenialLog(divisionScope.installDenialLog);
/* Strict = a user with no plant assignment sees no plant. Switched by PLANT_SCOPE_STRICT=true or, after its
   pre-flight, from Setup › Plant setup (accesspolicy.plantStrict). */
const STRICT = () => process.env.PLANT_SCOPE_STRICT === 'true' || Boolean(divisionScope.cachedPolicy()?.plantStrict);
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
  'NumberSeries', 'Counter', 'IdempotencyKey', 'Migration', 'Lock', 'Job',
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

const CACHE_MS = 30_000;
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
  store.bypass += 1;
  try { return await fn(); } finally { store.bypass -= 1; }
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
  if (hit && Date.now() - hit.at < CACHE_MS) { store.access = narrowToSelected(hit.access, selectedOf(store.req)); return store.access; }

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
        acc = { restricted: true, ids, home: a.defaultPlant ? oid(a.defaultPlant) : ids[0] || null };
      }
      cache.set(key, { at: Date.now(), access: acc });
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
let sole = { at: 0, id: null };
export async function solePlant() {
  if (Date.now() - sole.at < 60_000) return sole.id;
  const Plant = mongoose.models.Plant;
  if (!Plant) return null;
  const rows = await Plant.find({}).select('_id').limit(2).setOptions({ skipPlantScope: true }).lean();
  sole = { at: Date.now(), id: rows.length === 1 ? rows[0]._id : null };
  return sole.id;
}
export const forgetSolePlant = () => { sole = { at: 0, id: null }; };

const unscoped = (q) => q.setOptions({ skipPlantScope: true });

async function plantOfRef(modelName, id) {
  const Model = mongoose.models[modelName];
  if (!Model || !id || !mongoose.isValidObjectId(String(id?._id || id))) return null;
  const mode = MODES.get(modelName);
  if (mode === 'plant' || mode === 'added' || modelName === 'Warehouse') {
    const d = await unscoped(Model.findById(id?._id || id).select('plant')).lean();
    return d?.plant || null;
  }
  if (mode === 'warehouse') {
    const paths = Model.schema.$plantScopePaths || [];
    const d = await unscoped(Model.findById(id?._id || id).select(paths.join(' '))).lean();
    for (const p of paths) { const pl = await plantOfRef('Warehouse', d?.[p]); if (pl) return pl; }
  }
  return null;
}

/**
 * The plant a record belongs to, from what it references. Exported so the
 * backfill script assigns legacy rows exactly as live writes are assigned.
 */
export async function derivePlant(modelName, doc) {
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
    const pl = await plantOfRef(ref, v);
    if (pl) return pl;
  }
  for (const [typeField, idField] of POLY_REFS) {
    const type = get(typeField);
    const id = get(idField);
    if (type && id && MODES.get(type) && MODES.get(type) !== 'shared') {
      const pl = await plantOfRef(type, id);
      if (pl) return pl;
    }
  }
  return null;
}

/**
 * The plant a record's strict parent is in, with that parent's name — or null.
 * Used to refuse a record whose plant contradicts its own work order or PO.
 */
async function strictParent(modelName, doc) {
  const Model = mongoose.models[modelName];
  if (!Model) return null;
  const get = (p) => (typeof doc.get === 'function' ? doc.get(p) : doc[p]);
  for (const p of STRICT_PARENTS) {
    const ref = Model.schema.path(p)?.options?.ref;
    const v = get(p);
    if (!ref || !v) continue;
    const plant = await plantOfRef(ref, v);
    if (plant) return { path: p, ref, plant };
  }
  return null;
}

function mismatch(modelName, parent, plant) {
  return Object.assign(
    new Error(`This ${modelName} is for plant ${String(plant)} but its ${parent.path} is in another plant. ` +
      'A record belongs to the plant of its work order / purchase order.'),
    { status: 409, statusCode: 409, code: 'PLANT_MISMATCH', expose: true },
  );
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
    return { s, allowed: w, cond: ors.length === 1 ? ors[0] : { $or: ors } };
  }

  schema.pre(QUERY_OPS, { document: false, query: true }, async function scopeQuery() {
    if (this.getOptions?.().skipPlantScope) return;
    const c = await condition();
    if (UPSERTING.has(this.op) && byPlant && this.getOptions?.().upsert) {
      /* An upsert that inserts must still land in a plant. */
      const update = this.getUpdate() || {};
      /* The filter names the plant too ({ plant: X, kind: 'LOGO' }): MongoDB inserts with that plant.
         Adding the user's home plant on top would OVERRIDE it — plant 2's logo, counter or profile
         landed on plant 1 ("plant … already exists"). */
      const f = this.getFilter?.() || {};
      const inFilter = f.plant != null && (typeof f.plant !== 'object' || f.plant instanceof mongoose.Types.ObjectId || f.plant.$eq != null);
      const named = update.plant || update.$set?.plant || update.$setOnInsert?.plant || inFilter;
      if (!named) {
        const a = await access();
        const home = c?.s.default || a?.home || (await solePlant()) || null;
        if (home) this.setUpdate({ ...update, $setOnInsert: { ...(update.$setOnInsert || {}), plant: home } });
      }
    }
    if (!c) return;
    if (UPSERTING.has(this.op)) for (const p of schema.$plantScopePaths) assertFilterWithin(this.getFilter(), p, c.allowed);
    this.and([c.cond]);
  });

  schema.pre('aggregate', async function scopeAggregate() {
    if (this.options?.skipPlantScope) return;
    const c = await condition();
    if (!c) return;
    const first = this.pipeline()[0];
    if (first && (first.$geoNear || first.$search || first.$vectorSearch)) return;
    this.pipeline().unshift({ $match: c.cond });
  });

  schema.pre('save', async function stampAndCheck() {
    if (byPlant) {
      if (!this.plant && this.isNew) {
        const a = await access();
        this.plant = (await derivePlant(name, this)) || a?.home || (await solePlant()) || undefined;
      } else if (this.plant && (this.isNew || this.isModified('plant') || STRICT_PARENTS.some((p) => this.isModified?.(p)))) {
        /* Accuracy, not only isolation: it must agree with its own work order / PO. */
        const parent = await strictParent(name, this);
        if (parent && String(parent.plant) !== String(this.plant)) throw mismatch(name, parent, this.plant);
      }
      const c = await condition();
      if (!c) return;
      if ((this.isNew || this.isModified('plant')) && !inSet(c.allowed, this.plant)) {
        throw forbidden(this.plant
          ? 'You cannot create or move records into a plant you are not assigned to.'
          : 'This record needs a plant, and you have no default plant. Ask an administrator to set one on Setup › Access.');
      }
      return;
    }
    const c = await condition();
    if (!c) return;
    /* Warehouse-scoped: at least one side must be the user's (a storekeeper may
       receive a transfer from another plant, not post into another plant's store). */
    const touched = whPaths.filter((p) => this.get(p) && (this.isNew || this.isModified(p)));
    if (touched.length && !whPaths.some((p) => inSet(c.allowed, this.get(p)))) {
      throw forbidden('That store belongs to a plant you are not assigned to.');
    }
  });

  /* insertMany hooks receive (next, docs); callback-style for an unambiguous signature. */
  schema.pre('insertMany', function checkMany(next, docs) {
    (async () => {
      const a = await access();
      const c = await condition();
      for (const d of [].concat(docs || [])) {
        if (byPlant) {
          if (!d.plant) d.plant = (await derivePlant(name, d)) || a?.home || (await solePlant()) || undefined;
          else {
            const parent = await strictParent(name, d);
            if (parent && String(parent.plant) !== String(d.plant)) throw mismatch(name, parent, d.plant);
          }
          if (c && !inSet(c.allowed, d.plant)) throw forbidden('One or more rows name a plant you are not assigned to.');
        } else if (c && !whPaths.some((p) => inSet(c.allowed, d[p]))) {
          throw forbidden('One or more rows name a store you are not assigned to.');
        }
      }
    })().then(() => next(), next);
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
      if (mode !== 'shared') install(name, schema, mode);
    } else if (typeof name === 'string' && schema?.$plantScoped) {
      MODES.set(name, schema.$plantScoped); // recompiled (sales upgrade) — same schema, same mode
    }
    return original.call(this, name, schema, ...rest);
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
