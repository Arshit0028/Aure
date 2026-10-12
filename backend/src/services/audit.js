import { AuditEvent } from '../models/index.js';
import { logger } from '../config/logger.js';
import { emitEntityChange, afterCommit } from './realtime.js';

/*
 * Secrets never reach the audit trail. Creating a user or resetting a password
 * through the generic CRUD router used to store the argon2 hash in `after`,
 * and audit rows are readable from more screens than the users table is.
 * Matched by key name at any depth, in before/after and in field diffs.
 */
const SECRET_KEYS = new Set([
  'password', 'passwordhash', 'refreshtoken', 'refreshtokenhash', 'accesstoken',
  'trackingtoken', 'apikey', 'apisecret', 'secret', 'smtppassword', 'otp', 'codehash'
]);
const isSecretKey = (k) => SECRET_KEYS.has(String(k).toLowerCase());

export function redact(value, depth = 0) {
  if (value == null || typeof value !== 'object' || depth > 12) return value;
  if (value instanceof Date || Buffer.isBuffer(value) || value._bsontype) return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = isSecretKey(k) ? (v == null ? v : '[redacted]') : redact(v, depth + 1);
  }
  return out;
}

const redactChanges = (changes) => (Array.isArray(changes)
  ? changes.map((c) => (c && isSecretKey(String(c.field || '').split('.').pop())
    ? { ...c, from: c.from == null ? c.from : '[redacted]', to: c.to == null ? c.to : '[redacted]' }
    : redact(c)))
  : changes);

/**
 * Append-only business event log. Never throws into the caller's transaction —
 * a failed audit write is logged loudly but must not roll back the business event
 * that already succeeded. (Change this to `throw` if your compliance posture
 * requires audit-or-nothing semantics.)
 */
export async function recordAudit(payload, session = null) {
  try {
    const doc = {
      action: payload.action,
      module: payload.module,
      entityType: payload.entityType,
      entityId: payload.entityId,
      entityNumber: payload.entityNumber,
      actor: payload.actor?._id || payload.actor,
      actorName: payload.actor?.name || payload.actorName,
      before: redact(payload.before),
      after: redact(payload.after),
      changes: redactChanges(payload.changes),
      message: payload.message,
      ip: payload.ip,
      requestId: payload.requestId
    };
    const [created] = await AuditEvent.create([doc], session ? { session } : {});
    /* Screens showing this module refresh themselves (no data travels — see realtime.js). */
    if (!['LOGIN', 'LOGOUT', 'EXPORT', 'VIEW', 'DOWNLOAD'].includes(doc.action)) {
      emitEntityChange(doc, session);
      /* Workflow alerts that hang off a committed write (GRN posted, dispatch, NCR …). */
      afterCommit(session, () => import('./workflowAlerts.js').then((m) => m.alertFromAudit({ ...doc, actor: payload.actor })).catch(() => {}));
    }
    return created;
  } catch (err) {
    logger.error({ err, payload: { action: payload.action, entityType: payload.entityType } }, 'audit write failed');
    return null;
  }
}

export function diff(before = {}, after = {}, fields) {
  const keys = fields || Array.from(new Set([...Object.keys(before), ...Object.keys(after)]));
  const changes = [];
  for (const k of keys) {
    const a = before?.[k];
    const b = after?.[k];
    if (JSON.stringify(a) !== JSON.stringify(b)) changes.push({ field: k, from: a, to: b });
  }
  return changes;
}
