import { AuditEvent } from '../models/index.js';
import { logger } from '../config/logger.js';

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
      before: payload.before,
      after: payload.after,
      changes: payload.changes,
      message: payload.message,
      ip: payload.ip,
      requestId: payload.requestId
    };
    const [created] = await AuditEvent.create([doc], session ? { session } : {});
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
