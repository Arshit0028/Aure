import mongoose from 'mongoose';
import { hasSalesPermission, scopeQuery } from '../../../config/salesPermissions.js';

/**
 * Shared route plumbing for the sales v2 endpoints.
 *
 * Three things every route in this module needs and should not repeat: a permission check
 * that understands the sales matrix, a loader that respects row-level scope, and a query
 * parser that turns the front-end's filter panel into a Mongo query without letting a caller
 * inject arbitrary operators.
 */

export const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const badRequest = (m, d) => new HttpError(400, m, d);
export const forbidden = (m) => new HttpError(403, m);
export const notFound = (m) => new HttpError(404, m);
export const conflict = (m) => new HttpError(409, m);

/** Requires any one of the supplied permission keys. */
export const can = (...keys) => (req, res, next) => {
  if (!req.user) return next(new HttpError(401, 'Sign in to continue.'));
  const matched = keys.find((k) => hasSalesPermission(req.user, k));
  /* Recorded like guard() does, so the coverage sentinel sees sales writes as checked. */
  req.authz = { decision: matched ? 'ALLOW' : 'DENY', keys, matched, module: 'sales', at: new Date() };
  if (matched) return next();
  return next(forbidden(
    `You need ${keys.length > 1 ? 'one of ' : ''}${keys.join(' or ')} to do this. Ask an administrator if you should have it.`
  ));
};

/**
 * Loads a document by id, applies the caller's row scope, and attaches it as req.doc.
 * `scopeField` is the ownership field for this collection — pass null to skip scoping.
 */
export const load = (modelName, { scopeField = 'owner', populate = [], allowDeleted = false } = {}) =>
  asyncRoute(async (req, res, next) => {
    const Model = mongoose.models[modelName] || mongoose.model(modelName);
    if (!mongoose.isValidObjectId(req.params.id)) throw badRequest('That is not a valid record id.');

    const query = { _id: req.params.id, ...(allowDeleted ? {} : { deletedAt: null }) };
    let q = Model.findOne(query);
    for (const p of populate) q = q.populate(p);
    const doc = await q;

    if (!doc) throw notFound(`No ${modelName.replace(/([A-Z])/g, ' $1').trim().toLowerCase()} with that id.`);

    if (scopeField) {
      const scope = scopeQuery(req.user, scopeField);
      const restricted = scope[scopeField];
      if (restricted) {
        const allowed = restricted.$in
          ? restricted.$in.map(String).includes(String(doc[scopeField]))
          : String(restricted) === String(doc[scopeField]);
        if (!allowed) throw forbidden(`${doc.number || 'That record'} belongs to another user's territory.`);
      }
    }

    req.doc = doc;
    next();
  });

const SORTABLE = /^-?[a-zA-Z0-9_.]+$/;

/**
 * Turns query-string filters into a safe Mongo query.
 *
 * Only fields named in `allowed` are honoured. Values of the form `a,b` become $in, and
 * from/to become a date range — everything else is compared literally, so a caller cannot
 * smuggle in an operator object.
 */
export function buildQuery(req, { searchable = [], allowed = [], scopeField = 'owner', defaultSort = '-createdAt' } = {}) {
  const q = { deletedAt: null };
  const { search, sort, page = 1, limit = 25, from, to, dateField = 'createdAt', ...rest } = req.query;

  if (search && searchable.length) {
    const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    q.$or = searchable.map((f) => ({ [f]: rx }));
  }

  for (const [key, raw] of Object.entries(rest)) {
    if (!allowed.includes(key) || raw === '' || raw == null) continue;
    const value = String(raw);
    if (value.includes(',')) q[key] = { $in: value.split(',').map((v) => v.trim()) };
    else if (value === 'true' || value === 'false') q[key] = value === 'true';
    else q[key] = value;
  }

  if (from || to) {
    q[dateField] = {};
    if (from) q[dateField].$gte = new Date(from);
    if (to) q[dateField].$lte = new Date(`${to}T23:59:59.999Z`);
  }

  Object.assign(q, scopeField ? scopeQuery(req.user, scopeField) : {});

  const sortSpec = sort && SORTABLE.test(sort) ? sort : defaultSort;
  return {
    query: q,
    sort: sortSpec.replace(/,/g, ' '),
    skip: (Math.max(Number(page), 1) - 1) * Math.min(Number(limit), 200),
    limit: Math.min(Number(limit), 200),
    page: Math.max(Number(page), 1)
  };
}

/** Runs a paginated find and returns the envelope every list endpoint in this module uses. */
export async function paginate(Model, spec, populate = [], select) {
  let find = Model.find(spec.query).sort(spec.sort).skip(spec.skip).limit(spec.limit);
  if (select) find = find.select(select);
  for (const p of populate) find = find.populate(p);

  const [data, total] = await Promise.all([find.lean(), Model.countDocuments(spec.query)]);
  return {
    data,
    meta: {
      total,
      page: spec.page,
      limit: spec.limit,
      pages: Math.ceil(total / spec.limit) || 1,
      hasMore: spec.skip + data.length < total
    }
  };
}

/** Soft delete. Nothing in the sales module is ever removed from the database. */
export async function softDelete(doc, actor, reason) {
  doc.deletedAt = new Date();
  doc.deletedBy = actor._id;
  if (reason && 'cancelReason' in doc) doc.cancelReason = reason;
  await doc.save();
  return doc;
}

/**
 * Runs a handler inside a transaction when the deployment supports one.
 *
 * The subtlety that matters: the handler must run EXACTLY ONCE. An earlier version tried a
 * transaction, caught the "transactions are only allowed on a replica set" error, and re-ran
 * the handler without a session. On a standalone mongod that meant every write executed
 * twice — and because the first attempt had already mutated the in-memory Mongoose document,
 * the second pass saw a document in a state the first pass had put it in. Submitting a
 * quotation would auto-approve it on attempt one, then fail on attempt two with "is approved
 * and cannot be edited directly", leaving the database showing a draft.
 *
 * So support is probed once per process with a no-op transaction, and the answer is cached.
 * After that, every call takes one path or the other and the handler runs a single time.
 */
let txSupported = null;

/**
 * Detect whether the connected MongoDB topology supports multi-document
 * transactions.
 *
 * Important: an empty withTransaction() is NOT a valid capability probe.
 * MongoDB can accept an empty transaction callback without sending any
 * transactional command to the server. The first real write can then fail
 * with code 20 on a standalone mongod.
 *
 * Prefer the driver's topology description because it is available immediately
 * after connection and does not perform a write. A replica set member and a
 * mongos support transactions; a standalone server does not.
 */
function detectTransactionSupport() {
  const topology = mongoose.connection?.client?.topology;
  const description = topology?.description;

  if (!description) return false;

  const type = description.type;
  const supports = new Set([
    'ReplicaSetWithPrimary',
    'ReplicaSetNoPrimary',
    'Sharded'
  ]);

  return supports.has(type);
}

async function probeTransactionSupport() {
  if (txSupported !== null) return txSupported;

  txSupported = detectTransactionSupport();

  if (!txSupported) {
    console.warn(
      '[sales-v2] MongoDB transactions are unavailable; using non-transactional ' +
      'single-pass writes. For atomic multi-document workflows, run MongoDB as a ' +
      'single-node replica set or through mongos.'
    );
  }

  return txSupported;
}

export async function inTransaction(fn) {
  if (!(await probeTransactionSupport())) return fn(null);

  const session = await mongoose.connection.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await fn(session); });
    return result;
  } finally {
    await session.endSession();
  }
}

export const ok = (res, data, meta) => res.json({ success: true, data, ...(meta ? { meta } : {}) });
export const created = (res, data) => res.status(201).json({ success: true, data });
