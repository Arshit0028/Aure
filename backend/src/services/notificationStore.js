import { dispatchCritical } from './push/whatsapp.js';
import { mapLimited } from './notifications/mapLimited.js';
import mongoose from 'mongoose';
import { logger } from '../config/logger.js';
import { emitToUser } from './realtime.js';
import { pushNotifications } from './push/dispatch.js';
import { filterNewNotifications, visibleUnread } from './notifications/recordAccess.js';
import { homePlant, currentPlantScope } from '../tenancy/plantScope.js';

/**
 * The one place in-app notification rows are written.
 *
 *   priority     URGENT / HIGH / NORMAL / LOW — from severity unless given
 *   plant        stamped on every row so notifications stay strictly parallel per plant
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

async function resolvePlantForRow(row, entityCache, fallbackPlant) {
  const rawPlant = row.plant?._id || row.plant;
  if (rawPlant && mongoose.isValidObjectId(String(rawPlant))) {
    return new mongoose.Types.ObjectId(String(rawPlant));
  }
  const eType = String(row.entityType || '').trim();
  const eId = row.entityId?._id || row.entityId;
  if (eType && eId && mongoose.isValidObjectId(String(eId))) {
    const cacheKey = `${eType}:${eId}`;
    if (!entityCache.has(cacheKey)) {
      entityCache.set(cacheKey, (async () => {
        try {
          const M = mongoose.models[eType];
          if (!M?.collection) return null;
          const doc = await M.collection.findOne(
            { _id: new mongoose.Types.ObjectId(String(eId)) },
            { projection: { plant: 1, warehouse: 1, entityType: 1, entityId: 1 } },
          );
          if (!doc) return null;
          if (doc.plant && mongoose.isValidObjectId(String(doc.plant))) {
            return new mongoose.Types.ObjectId(String(doc.plant));
          }
          if (eType === 'ApprovalRequest' && doc.entityType && doc.entityId && doc.entityType !== 'ApprovalRequest') {
            const Sub = mongoose.models[doc.entityType];
            if (Sub?.collection && mongoose.isValidObjectId(String(doc.entityId))) {
              const subDoc = await Sub.collection.findOne(
                { _id: new mongoose.Types.ObjectId(String(doc.entityId)) },
                { projection: { plant: 1 } },
              );
              if (subDoc?.plant && mongoose.isValidObjectId(String(subDoc.plant))) {
                return new mongoose.Types.ObjectId(String(subDoc.plant));
              }
            }
          }
          if (doc.warehouse && mongoose.models.Warehouse?.collection && mongoose.isValidObjectId(String(doc.warehouse))) {
            const wh = await mongoose.models.Warehouse.collection.findOne(
              { _id: new mongoose.Types.ObjectId(String(doc.warehouse)) },
              { projection: { plant: 1 } },
            );
            if (wh?.plant && mongoose.isValidObjectId(String(wh.plant))) {
              return new mongoose.Types.ObjectId(String(wh.plant));
            }
          }
        } catch {
          return null;
        }
        return null;
      })());
    }
    const found = await entityCache.get(cacheKey);
    if (found) return found;
  }
  if (fallbackPlant && mongoose.isValidObjectId(String(fallbackPlant))) {
    return new mongoose.Types.ObjectId(String(fallbackPlant));
  }
  return undefined;
}

export async function writeNotifications(rows = []) {
  const Notification = model();
  if (!Notification || !rows.length) return [];
  const now = new Date();
  let allowed;
  try { allowed = await filterNewNotifications(rows.filter(r => r?.recipient && r.type && r.title)); }
  catch (err) { logger.error({ err }, '[notifications] access verification failed'); return []; }
  if (!allowed.length) return [];

  const fallbackPlant = await homePlant().catch(() => null);
  const entityCache = new Map();
  const prepared = await Promise.all(allowed.map(async (r) => {
    const resolvedPlant = await resolvePlantForRow(r, entityCache, fallbackPlant);
    return {
      ...r,
      ...(resolvedPlant ? { plant: resolvedPlant } : {}),
      recipient: String(r.recipient?._id || r.recipient),
      priority: priorityFor(r),
      dedupeKey: dedupeKeyFor(r),
    };
  }));

  /* Within one call, one row per person per key. */
  const unique = [...new Map(prepared.map((r) => [`${r.recipient}|${r.dedupeKey}`, r])).values()];
  if (!unique.length) return [];

  const ops = unique.map((r) => {
    const { title, body, severity, priority, link, entityNumber, plant, ...rest } = r;
    return {
      updateOne: {
        filter: { recipient: r.recipient, dedupeKey: r.dedupeKey, isRead: false },
        update: {
          $setOnInsert: { ...rest, isRead: false, createdAt: now },
          $set: {
            title,
            body: body || '',
            severity: severity || 'INFO',
            priority,
            link: link || '',
            entityNumber: entityNumber || '',
            ...(plant ? { plant } : {}),
            lastOccurredAt: now,
            updatedAt: now,
          },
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
    const writtenPlantsByRecipient = new Map();
    for (const w of written) {
      const rid = String(w.recipient);
      if (!writtenPlantsByRecipient.has(rid)) writtenPlantsByRecipient.set(rid, new Set());
      if (w.plant) writtenPlantsByRecipient.get(rid).add(String(w.plant));
    }
    await mapLimited(recipients, 8, async (id) => {
      const plantIds = [...(writtenPlantsByRecipient.get(id) || [])];
      emitToUser(id, 'notification:count', { refresh: true, plants: plantIds });
    });
  } catch (err) {
    logger.warn({ err }, '[notifications] live push failed — the bell will pick them up on its next poll');
  }
  return written;
}

/** After marking read: tell the person's other tabs to refresh their plant-scoped count. */
export async function pushUnreadCount(userId, plantId = null) {
  const Notification = model();
  if (!Notification) return;
  const activePlant = plantId || (await currentPlantScope().catch(() => null))?.ids?.[0] || null;
  const unread = (await visibleUnread(Notification, userId)).reduce((n, r) => n + r.count, 0);
  emitToUser(String(userId), 'notification:count', { unread, read: true, ...(activePlant ? { plant: String(activePlant) } : {}) });
}

export default { writeNotifications, pushUnreadCount, priorityFor, dedupeKeyFor };
