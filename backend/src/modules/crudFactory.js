import { registerRead } from '../services/registerReads.js';
import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import { guard } from '../middleware/authz.js';
import { asyncHandler, ok, created, parseQuery, paginate } from '../utils/http.js';
import { notFound, forbidden } from '../utils/errors.js';
import { recordAudit, diff } from '../services/audit.js';
import { nextNumber } from '../services/numberSeries.js';

/**
 * Generates a complete, permission-checked, audited REST resource.
 * Used for master data and for documents that have no special posting rules.
 * Business documents with lifecycle rules get their own hand-written controller.
 *
 * ── Two things changed here, and both were holes ──────────────────────────
 *
 * 1. Every guard used to read `requirePermission('<module>.<action>', 'admin.update')`.
 *    `admin.update` bought nothing for an administrator — ADMIN holds `*`, which
 *    expands to every `<module>.<action>` key, so they already passed the first
 *    check. What it did buy was a lateral grant: anyone given `admin.update` so
 *    they could maintain users and taxes silently gained create, update and
 *    delete on accounts, inventory, production and every other module, on every
 *    resource built by this factory. The escape hatch was only ever an escape
 *    hatch for the wrong people. Removed.
 *
 * 2. `Object.assign(existing, req.body)` wrote whatever arrived. On a document
 *    with a lifecycle that means `PATCH /api/sales/orders/:id` with
 *    `{"status":"APPROVED","approval":{"status":"APPROVED"}}` walks straight
 *    past the approval engine — the gate is enforced on /submit and /decision,
 *    and nothing was stopping a caller from not using them. On User it means
 *    `{"extraPermissions":["*"]}` or a chosen `passwordHash`. Lifecycle and
 *    security fields are now refused by name, on create and on update, and the
 *    refusal is explicit rather than a silent drop so the caller learns which
 *    endpoint they should have used.
 */

/**
 * Fields no generic CRUD write may ever set. Each one has a dedicated endpoint
 * that enforces the rule the field represents.
 */
const PROTECTED_FIELDS = [
  // Lifecycle — owned by /submit, /decision, /post, /cancel.
  'status', 'approval', 'postedAt', 'postedBy', 'approvedAt', 'approvedBy',
  'rejectedAt', 'rejectedBy', 'frozenAt', 'closedAt',
  // Identity and access — owned by /auth and the roles screen's own handlers.
  'passwordHash', 'refreshTokenHash', 'sessions', 'permissions', 'extraPermissions',
  'deniedPermissions', 'roles', 'isSystem',
  // Provenance — set by the server, never by the caller.
  'createdBy', 'updatedBy', 'createdAt', 'updatedAt', 'tenant'
];

/** Resources whose own controller legitimately owns a normally-protected field. */
const PROTECTED_EXCEPTIONS = {
  Role: ['permissions'],
  User: ['roles']
};

function assertNoProtectedFields(body, { entityType, allow = [] }) {
  /* provenance-ignored */
  /* Provenance is set by the server on every write. A form that loads a record
     and saves it back sends these unchanged; drop them rather than refuse the
     save. Lifecycle and access fields below are still refused by name. */
  if (body && typeof body === 'object') {
    for (const f of ['createdBy', 'updatedBy', 'createdAt', 'updatedAt', '_id', '__v', 'id']) delete body[f];
  }

  const permitted = new Set([...(PROTECTED_EXCEPTIONS[entityType] || []), ...allow]);
  const offending = PROTECTED_FIELDS.filter((f) => !permitted.has(f) && Object.hasOwn(body || {}, f));
  if (!offending.length) return;

  throw forbidden(
    `These fields cannot be set through the generic ${entityType} endpoint: ${offending.join(', ')}. ` +
    'They are owned by the workflow endpoints (submit, decision, post, cancel) or by the auth module, ' +
    'which is where the rules attached to them are enforced.'
  );
}

export function crudRouter({
  model,
  module,
  entityType,
  searchable = [],
  filters = [],
  populate = [],
  detailPopulate = [],
  numberField = null,
  beforeCreate,
  createDocument,
  afterCreate,
  beforeRead,
  beforeUpdate,
  beforeDelete,
  softDelete = true,
  /** Fields this resource may legitimately set despite being on the protected list. */
  writableProtectedFields = [],
  /**
   * A fixed slice of the collection this resource is, enforced here rather than
   * by the caller's query: `{ filter, onCreate, outside }`. Lists only return it,
   * reads and writes outside it are "not found", and creates are put into it.
   */
  scope = null,
  /** Adjusts a list query's filter before it runs (e.g. a "none" choice meaning "not set"). */
  listFilter = null,
  /**
   * Who may do what, when it is not simply `<module>.<action>` (round 66: goods receipts are read
   * by Purchase, Accounts and Quality but written and posted by the store). `{ read, create,
   * update, delete }`, each a list of keys of which any one is enough. Unset: the module's keys.
   */
  access = {},
  extend
}) {
  const router = Router();
  const type = entityType || model.modelName;
  const label = `crudRouter(${type})`;
  const inScope = (id) => (scope ? model.findOne({ _id: id, ...scope.filter }) : model.findById(id));
  const missing = () => notFound(scope?.outside || `${type} not found`);

  router.use(authenticate);

  router.get('/', guard(...(access.read || [`${module}.read`]), { label }), asyncHandler(async (req, res) => {
    const q = parseQuery(req, { searchable, allowed: filters });
    if (listFilter) q.filter = (await listFilter(q.filter, req)) || q.filter;
    if (scope) q.filter = { ...q.filter, ...scope.filter };
    const view = registerRead(model.modelName, req.query.register, populate);
    const result = await paginate(model, q, view.populate, view.projection);
    ok(res, result.data, result.meta);
  }));

  router.get('/:id', guard(...(access.read || [`${module}.read`]), { label }), asyncHandler(async (req, res) => {
    let query = inScope(req.params.id);
    for (const pop of [...populate, ...detailPopulate]) query = query.populate(pop);
    const doc = await query.lean();
    if (!doc) throw missing();
    if (beforeRead) await beforeRead(doc, req);
    ok(res, doc);
  }));

  router.post('/', guard(...(access.create || [`${module}.create`]), { label }), asyncHandler(async (req, res) => {
    assertNoProtectedFields(req.body, { entityType: type, allow: writableProtectedFields });

    const payload = { ...req.body, createdBy: req.user._id };
    if (scope?.onCreate) scope.onCreate(payload);
    if (numberField && !payload[numberField]) payload[numberField] = await nextNumber(type);
    if (beforeCreate) await beforeCreate(payload, req);
    const doc = createDocument ? await createDocument(payload, req) : await model.create(payload);
    if (afterCreate) await afterCreate(doc, req);
    await recordAudit({
      action: 'CREATE', module, entityType: type, entityId: doc._id,
      entityNumber: doc[numberField] || doc.code || doc.name,
      actor: req.user, after: doc.toObject(), ip: req.ip, requestId: req.id
    });
    created(res, doc);
  }));

  router.patch('/:id', guard(...(access.update || [`${module}.update`]), { label }), asyncHandler(async (req, res) => {
    assertNoProtectedFields(req.body, { entityType: type, allow: writableProtectedFields });

    const existing = await inScope(req.params.id);
    if (!existing) throw missing();
    const before = existing.toObject();
    if (beforeUpdate) await beforeUpdate(existing, req.body, req);
    Object.assign(existing, req.body, { updatedBy: req.user._id });
    await existing.save();
    await recordAudit({
      action: 'UPDATE', module, entityType: type, entityId: existing._id,
      entityNumber: existing[numberField] || existing.code || existing.name,
      actor: req.user, before, after: existing.toObject(),
      changes: diff(before, existing.toObject(), Object.keys(req.body)), ip: req.ip, requestId: req.id
    });
    ok(res, existing);
  }));

  router.delete('/:id', guard(...(access.delete || [`${module}.delete`]), { label }), asyncHandler(async (req, res) => {
    const existing = await inScope(req.params.id);
    if (!existing) throw missing();
    if (beforeDelete) await beforeDelete(existing, req);
    if (softDelete) {
      existing.isActive = false;
      existing.updatedBy = req.user._id;
      await existing.save();
    } else {
      await model.deleteOne({ _id: existing._id });
    }
    await recordAudit({
      action: 'DELETE', module, entityType: type, entityId: existing._id,
      entityNumber: existing[numberField] || existing.code || existing.name,
      actor: req.user, before: existing.toObject(), ip: req.ip, requestId: req.id,
      message: softDelete ? 'Deactivated' : 'Hard deleted'
    });
    ok(res, { id: existing._id, deactivated: softDelete });
  }));

  if (extend) extend(router, { model, module, entityType: type });
  return router;
}

