import mongoose from 'mongoose';

/**
 * Audit wrapper for the sales module.
 *
 * The codebase already has services/audit.js#recordAudit(). This adds the two things the
 * sales workflow needs on top of it: a field-level before/after diff, and a guarantee that
 * an audit failure can never abort the business transaction that produced it.
 */

const REDACT = new Set(['password', 'passwordHash', 'refreshToken', 'trackingToken', 'apiKey', 'smtpPassword']);
const IGNORE = new Set(['updatedAt', 'createdAt', '__v', 'statusHistory', 'lastActivityAt']);

const isObj = (v) => v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v);

const norm = (v) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (v instanceof mongoose.Types.ObjectId) return String(v);
  if (Array.isArray(v)) return v.map(norm);
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)]));
  return v;
};

/** Flat, dot-notated diff. Arrays are compared whole — a line-item edit reads as one change. */
export function diffDocuments(before = {}, after = {}, prefix = '') {
  const changes = [];
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);

  for (const key of keys) {
    if (IGNORE.has(key)) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (REDACT.has(key)) {
      if (JSON.stringify(norm(before?.[key])) !== JSON.stringify(norm(after?.[key]))) {
        changes.push({ field: path, from: '***', to: '***' });
      }
      continue;
    }
    const a = norm(before?.[key]);
    const b = norm(after?.[key]);
    if (isObj(a) && isObj(b)) { changes.push(...diffDocuments(before[key], after[key], path)); continue; }
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    changes.push({ field: path, from: a, to: b });
  }
  return changes;
}

/**
 * Writes one audit row. Uses the existing AuditLog model when present so the sales module
 * shows up in the company-wide audit screen rather than a silo.
 */
export async function audit({
  action, entityType, entityId, entityNumber, actor, message,
  before, after, changes, module: mod = 'sales', req, meta, session
}) {
  try {
    // This repo calls it AuditEvent; other deployments call it AuditLog or Audit.
    const AuditLog = mongoose.models.AuditEvent || mongoose.models.AuditLog || mongoose.models.Audit;
    if (!AuditLog) return null;

    const computed = changes || (before || after ? diffDocuments(before, after) : undefined);
    const row = {
      action, module: mod, entityType, entityId, entityNumber,
      actor: actor?._id || actor,
      actorName: actor?.name || actor?.fullName,
      actorRole: actor?.role?.name || actor?.roleName,
      message,
      changes: computed,
      changeCount: computed?.length,
      ip: req?.ip || req?.headers?.['x-forwarded-for'],
      userAgent: req?.headers?.['user-agent'],
      meta,
      at: new Date()
    };
    // Audit is a side effect of a business transaction, never its purpose. Anything the
    // target schema does not declare is dropped rather than allowed to fail the write.
    const declared = new Set(Object.keys(AuditLog.schema.paths).map((k) => k.split('.')[0]));
    const safe = Object.fromEntries(Object.entries(row).filter(([k, v]) => declared.has(k) && v !== undefined));

    const [doc] = await AuditLog.create([safe], session ? { session } : {});
    return doc;
  } catch (err) {
    console.error('[sales-v2] audit write failed:', err.message, { action, entityType });
    return null;
  }
}

/** Convenience for route handlers: snapshot → mutate → audit the delta. */
export function snapshot(doc) {
  if (!doc) return {};
  return JSON.parse(JSON.stringify(typeof doc.toObject === 'function' ? doc.toObject() : doc));
}

/**
 * Appends a row to a document's `statusHistory` and returns the same document. Status history
 * is append-only by convention everywhere in this module — nothing ever rewrites a past row.
 */
export function pushStatus(doc, to, { by, reason, meta } = {}) {
  const from = doc.status;
  doc.statusHistory = doc.statusHistory || [];
  doc.statusHistory.push({
    from, to, at: new Date(),
    by: by?._id || by, byName: by?.name || by?.fullName,
    reason, meta
  });
  doc.status = to;
  return doc;
}

export default { audit, diffDocuments, snapshot, pushStatus };
