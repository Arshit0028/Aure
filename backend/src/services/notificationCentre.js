import mongoose from "mongoose";
import { resolveRecipients, eventAudience, notificationScope } from "./notifications/recipients.js";
import { EVENTS } from "./notifications/events.js";
import { logger } from "../config/logger.js";
import { writeNotifications, pushUnreadCount } from "./notificationStore.js";
import { notificationVisibilityStages, visibleUnread, projectNotificationCondition } from "./notifications/recordAccess.js";
import { reasonForNotification } from "./notifications/routingDirectory.js";

/**
 * The notification centre — one bell for every module.
 *
 * ── What was already here, and what was not ───────────────────────────────
 *
 * `services/notifications/` is good and stays. It resolves recipients by
 * permission key rather than by name — "everyone who can approve a purchase",
 * not a hardcoded list that goes stale when somebody leaves — renders an email
 * and attaches the printed document. That is the right design and nothing below
 * replaces it.
 *
 * Two gaps. It covered seven events, all in purchase, store and production; and
 * it sent email only. In-app notifications existed but were a Sales feature:
 * `SalesNotification` rows written by the sales module, read by one sales
 * screen. So a storekeeper got an email about a shortage and had nothing in the
 * app, while a salesperson got a bell that knew nothing about production.
 *
 * ── What this adds ────────────────────────────────────────────────────────
 *
 * Every notification now lands in both places, from one call. Email for the
 * things worth interrupting someone over; an in-app row always, because email is
 * where notifications go to be ignored and the bell is where someone looks when
 * they sit down.
 *
 * The same recipient resolution serves both, so the two can never disagree about
 * who should have been told — which is the failure that makes people stop
 * trusting either.
 *
 * ── Why in-app is never fire-and-forget the way email is ──────────────────
 *
 * An email that fails to send is a nuisance. An in-app row that fails to write
 * is a person who never finds out, with nothing anywhere to say so. Email is
 * dispatched async and unawaited; the in-app write is awaited and its failure is
 * logged loudly.
 */

/** Severity per event family. Drives the bell's colour and the sort order. */
const SEVERITY = {
  shortage: "WARNING",
  rejected: "WARNING",
  overdue: "WARNING",
  failed: "CRITICAL",
  breach: "CRITICAL",
  approved: "SUCCESS",
  released: "SUCCESS",
  completed: "SUCCESS",
  accepted: "SUCCESS",
};

function severityFor(eventKey) {
  const tail = String(eventKey).split(".")[1] || "";
  for (const [needle, level] of Object.entries(SEVERITY)) {
    if (tail.toLowerCase().includes(needle)) return level;
  }
  return "INFO";
}

/** Module inferred from the event's entity, so the bell can group by desk. */
const MODULE_OF = {
  MaterialRequest: "purchase",
  StoreRequisition: "inventory",
  PurchaseOrder: "purchase",
  Rfq: "purchase",
  Grn: "purchase",
  WorkOrder: "production",
  ProductionEntry: "production",
  Bom: "production",
  Inspection: "quality",
  NonConformance: "quality",
  Ncr: "quality",
  IncomingInspection: "quality",
  DeliveryChallan: "dispatch",
  Shipment: "dispatch",
  Quotation: "sales",
  SalesOrder: "sales",
  ProformaInvoice: "sales",
  SalesInvoice: "sales",
  Lead: "sales",
  JournalEntry: "accounts",
  VendorBill: "accounts",
  StockLedgerEntry: "inventory",
  Item: "inventory",
  GatePass: "inventory",
  CostingRequest: "design",
  NationalProject: "projects",
  User: "admin",
};

/**
 * Fires one notification: an in-app row (and the phone push for urgent ones).
 * No e-mail — see round 121 below.
 *
 * `doc` is the document the event is about; `ctx.actor` is whoever caused it.
 * The actor is excluded from their own notification by default — telling someone
 * they did the thing they just did is how a bell becomes noise.
 */
export async function announce(eventKey, doc, ctx = {}) {
  const event = EVENTS[eventKey];
  if (!event) {
    logger.warn({ eventKey }, "[announce] unknown event — nothing sent");
    return null;
  }

  const Notification = mongoose.models.SalesNotification || mongoose.models.Notification;
  if (!Notification) return null;

  let recipients = [], resolved, audience, scope = {};
  try {
    /*
     * resolveRecipients returns { to, cc, bcc } — the email shape. This used
     * to call .filter() on that object, which threw, so every in-app row from
     * announce() was silently lost and only the emails went out. The bell gets
     * the people in `to` and `cc` (known users only; bare addresses and the
     * archive bcc have no inbox).
     */
    audience=await eventAudience(eventKey,event,doc,ctx);
    scope=await notificationScope(event,doc) || {};
    resolved=await resolveRecipients(audience.spec,{...scope,actor:ctx.actor?._id});
    recipients = Array.isArray(resolved) ? resolved : [...(resolved.to || []), ...(resolved.cc || [])];
  } catch (err) {
    logger.error({ err, eventKey }, "[announce] could not resolve recipients");
    return null;
  }

  /* Round 121: no notification e-mail. Mail leaves only from a person's own Gmail when they press
     Send, and the ERP has no mailbox of its own — so automatic notifications are the bell and the
     phone push below, never a mail. */
  if (!recipients.length) logger.warn({eventKey,entityId:doc?._id}, "[announce] no eligible recipients; check assignment/submission");

  const action = event.action?.(doc) || {};
  const entityType = event.entityType || doc?.constructor?.modelName || "Document";
  const severity = ctx.severity || (eventKey==="Approval.decided" ? (doc.status==="APPROVED"?"SUCCESS":"WARNING") : severityFor(eventKey));
  const rowPlant = ctx.plant?._id || ctx.plant || scope?.plant?._id || scope?.plant || doc?.plant?._id || doc?.plant || undefined;

  const seen = new Set();
  const rows = recipients
    .filter((r) => r?._id && !seen.has(String(r._id)) && seen.add(String(r._id)))
    .filter((r) => audience.spec.privateOutcome || String(r._id) !== String(ctx.actor?._id))
    .map((r) => ({
      recipient: r._id,
      ...(rowPlant ? { plant: rowPlant } : {}),
      module: ctx.module || doc.module || MODULE_OF[entityType] || "admin",
      ...(audience.dedupeKey ? {dedupeKey:audience.dedupeKey}:{}),
      type: eventKey,
      title: typeof event.subject === "function" ? event.subject(doc, ctx) : eventKey,
      body: typeof event.intro === "function" ? event.intro(doc, ctx) : "",
      severity,
      entityType,
      entityId: doc?._id,
      entityNumber: doc?.number || doc?.code || "",
      link: action.path || (entityType==="ApprovalRequest" ? "/approvals" : ""),
      createdBy: ctx.actor?._id,
    }));

  if (!rows.length) return { recipients: 0 };

  /* Deduplicated, prioritised and pushed live; logs loudly on failure. */
  await writeNotifications(rows.map((r) => ({ ...r, priority: ctx.priority || event.priority })));

  return { recipients: rows.length, severity };
}

/** Announce without making the caller wait or handle failure. */
export function announceAsync(eventKey, doc, ctx = {}) {
  announce(eventKey, doc, ctx).catch((err) =>
    logger.error({ err, eventKey }, "[announce] failed"),
  );
}

/* -------------------------------------------------------------------------- *
 * Reading
 * -------------------------------------------------------------------------- */

/**
 * One person's notifications.
 *
 * Scoped to `recipient: user._id` and nothing else — the row scope is the
 * permission, which is why these endpoints need no separate guard.
 */
export async function inbox(userId, { unreadOnly = false, module, limit = 30, before, beforeId, priority, q } = {}) {
  const Notification = mongoose.models.SalesNotification || mongoose.models.Notification;
  if (!Notification) return { rows: [], unread: 0, byModule: {} };

  const filter = { recipient: new mongoose.Types.ObjectId(String(userId)) };
  if (unreadOnly) filter.isRead = false;
  if (module) filter.module = { $in: String(module).split(",") };
  if (priority) filter.priority = { $in: String(priority).split(",") };
  /* History: older pages by cursor (createdAt of the last row seen). */
  if(before&&!Number.isNaN(Date.parse(before))){const at=new Date(before);if(/^[a-f\d]{24}$/i.test(String(beforeId||"")))filter.$and=[{$or:[{createdAt:{$lt:at}},{createdAt:at,_id:{$lt:new mongoose.Types.ObjectId(String(beforeId))}}]}];else filter.createdAt={$lt:at};}
  if (q) {
    const rx = new RegExp(String(q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ title: rx }, { body: rx }, { entityNumber: rx }];
  }

  /* The unread total is the sum of the per-module counts — one query, not two. */
  const visibility=await notificationVisibilityStages(userId);
  const [rows, byModule] = await Promise.all([
    Notification.aggregate([{$match:filter},...visibility,{$sort:{createdAt:-1,_id:-1}},{$limit:Math.max(1,Math.min(Math.floor(Number(limit)||30),100))}]),
    visibleUnread(Notification,userId,visibility),
  ]);

  return {
    rows: rows.map((r) => ({ ...r, ...reasonForNotification(r) })),
    unread: byModule.reduce((t, m) => t + m.count, 0),
    byModule: Object.fromEntries(byModule.map((m) => [m._id || "other", m.count])),
  };
}

/** Marks some or all of a person's notifications read. Never touches anyone else's. */
export async function markRead(userId, ids = []) {
  const Notification = mongoose.models.SalesNotification || mongoose.models.Notification;
  if (!Notification) return { updated: 0 };

  const filter = { recipient: userId, isRead: false, ...await projectNotificationCondition(userId) };
  if (ids.length) filter._id = { $in: ids };

  const result = await Notification.updateMany(filter, {
    $set: { isRead: true, readAt: new Date() },
  });
  /* The person's other open tabs update their bell too. */
  pushUnreadCount(userId).catch(() => {});
  return { updated: result.modifiedCount || 0 };
}

export async function unreadCounts(userId){
 const Notification=mongoose.models.SalesNotification||mongoose.models.Notification;
 if(!Notification)return {unread:0,byModule:{}};
 const rows=await visibleUnread(Notification,userId);
 return {unread:rows.reduce((n,r)=>n+r.count,0),byModule:Object.fromEntries(rows.map(r=>[r._id||"other",r.count]))};
}
export default { announce, announceAsync, inbox, markRead, unreadCounts };

