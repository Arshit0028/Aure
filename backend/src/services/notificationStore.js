import { dispatchCritical } from './push/whatsapp.js';
import { mapLimited } from './notifications/mapLimited.js';
import mongoose from 'mongoose';
import { logger } from '../config/logger.js';
import { emitToUser } from './realtime.js';
import { pushNotifications } from './push/dispatch.js';
import { filterNewNotifications, visibleUnread } from './notifications/recordAccess.js';

/**
 * The one place in-app notification rows are written.
 *
 *   priority     URGENT / HIGH / NORMAL / LOW — from severity unless given
 *   no repeats   the same event about the same record, while the person has
 *                not read it yet, updates that row (repeatCount + 1, newest
 *                text and time) instead of adding another. A unique partial
 *                index makes this hold even when two requests race.
 *   live         every written row is pushed to its recipient's open tabs
 *
 * Never throws: a notification failure must not undo the business action
 * that caused it. Failures are logged loudly.
 */

const PRIORITY_OF = { CRITICAL: 'URGENT', WARNING: 'HIGH', SUCCESS: 'NORMAL', INFO: 'NORMAL' };

const model = () => mongoose.models.SalesNotification || mongoose.models.Notification;

/** Pure. Tested. */
export function priorityFor(row) {
  return row.priority || PRIORITY_OF[row.severity] || 'NORMAL';
}

/** Pure. Tested. Same type + same record (or same title when there is no record). */
export function dedupeKeyFor(row) {
  if (row.dedupeKey) return String(row.dedupeKey);
  const subject = row.entityId ? `${row.entityType || ''}:${row.entityId}` : `title:${row.title || ''}`;
  return `${row.type}|${subject}`;
}

export async function writeNotifications(rows = []) {
  const Notification = model();
  if (!Notification || !rows.length) return [];
  const now = new Date();
  let allowed;
  try { allowed = await filterNewNotifications(rows.filter(r=>r?.recipient && r.type && r.title)); }
  catch(err){logger.error({err},'[notifications] access verification failed');return [];}
  const prepared = allowed.map((r) => ({
    ...r, recipient: String(r.recipient?._id || r.recipient), priority: priorityFor(r), dedupeKey: dedupeKeyFor(r),
  }));
  /* Within one call, one row per person per key. */
  const unique = [...new Map(prepared.map((r) => [`${r.recipient}|${r.dedupeKey}`, r])).values()];
  if (!unique.length) return [];

  const ops = unique.map((r) => {
    const { title, body, severity, priority, link, entityNumber, ...rest } = r;
    return {
      updateOne: {
        filter: { recipient: r.recipient, dedupeKey: r.dedupeKey, isRead: false },
        update: {
          $setOnInsert: { ...rest, isRead: false, createdAt: now },
          $set: { title, body: body || '', severity: severity || 'INFO', priority, link: link || '', entityNumber: entityNumber || '', lastOccurredAt: now, updatedAt: now },
          $inc: { repeatCount: 1 },
        },
        upsert: true,
      },
    };
  });
  /* repeatCount starts at 1 on insert: $inc on an upsert creates it at 1. */
  let inserted;
  try {
    const result = await Notification.bulkWrite(ops, { ordered: false, timestamps: false });
    inserted = new Set(Object.values(result?.upsertedIds || {}).map(String));
  } catch (err) {
    /* E11000: a parallel request wrote the same unread row first — that row stands. */
    if (err?.code !== 11000 && !(err?.writeErrors?.length && err.writeErrors.every((e) => e.code === 11000))) {
      logger.error({ err, count: ops.length }, '[notifications] write failed');
      return [];
    }
  }

  let written = [];
  try {
    written = await Notification.find({ $or: unique.map((r) => ({ recipient: r.recipient, dedupeKey: r.dedupeKey, isRead: false })) }).lean();
    written = await filterNewNotifications(written);
    const recipients = [...new Set(written.map((w) => String(w.recipient)))];
    for (const w of written) emitToUser(String(w.recipient), 'notification:new', w);
    /* Open tabs are already told; phones are not. URGENT and HIGH only, and
       deliberately not awaited — a slow Google must not be added to the time it
       takes to confirm an order. Everything inside is caught. */
    // Only inserts win deduplication. Repeated unread events must not send again.
    if (inserted?.size) dispatchCritical(written.filter(row => inserted.has(String(row._id))))
      .catch(() => logger.warn('[notifications] WhatsApp delivery failed, check the business sender'));
    pushNotifications(written).catch((err) => logger.warn({ err }, '[notifications] push fan-out failed'));
    await mapLimited(recipients, 8, async (id) => {
      const unread = (await visibleUnread(Notification,id)).reduce((n,r)=>n+r.count,0);
      emitToUser(id, 'notification:count', { unread });
    });
  } catch (err) {
    logger.warn({ err }, '[notifications] live push failed — the bell will pick them up on its next poll');
  }
  return written;
}

/** After marking read: push the new count to the person's other tabs. */
export async function pushUnreadCount(userId) {
  const Notification = model();
  if (!Notification) return;
  const unread = (await visibleUnread(Notification,userId)).reduce((n,r)=>n+r.count,0);
  emitToUser(String(userId), 'notification:count', { unread, read: true });
}

export default { writeNotifications, pushUnreadCount, priorityFor, dedupeKeyFor };
