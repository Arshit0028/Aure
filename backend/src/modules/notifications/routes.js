import { Router } from "express";
import mongoose from "mongoose";
import { authenticate, requirePermission } from "../../middleware/auth.js";
import { asyncHandler, ok } from "../../utils/http.js";
import nc from "../../services/notificationCentre.js";
import { eventKeys } from "../../services/notifications/events.js";
import { buildRoutingDirectory } from "../../services/notifications/routingDirectory.js";

/**
 * The bell, for every module.
 *
 * No permission guards on the read endpoints, and that is deliberate rather than
 * an omission: every query here is scoped to `recipient: req.user._id`, so the
 * row scope *is* the permission. A guard would add nothing except a second place
 * to get it wrong. The `authz:exempt` markers say so at each route, so the
 * permission doctor reads them as a claim somebody made rather than as silence.
 */

const router = Router();
router.use(authenticate);

// authz:exempt — scoped to `recipient: req.user._id`; the row scope is the permission
router.get("/", asyncHandler(async (req, res) =>
  ok(res, await nc.inbox(req.user._id, {
    unreadOnly: req.query.unread === "true",
    module: req.query.module,
    limit: req.query.limit,
    before: req.query.before,
    beforeId: req.query.beforeId,
    priority: req.query.priority,
    q: req.query.q,
  })),
));

// authz:exempt — counts only the caller's own unread rows
router.get("/unread-count", asyncHandler(async (req, res) => {
  const { unread, byModule } = await nc.unreadCounts(req.user._id);
  ok(res, { unread, byModule });
}));

// authz:exempt — shows each user what notifications their own role receives; live plant roster is gated to admin.read / hr.read
router.get("/routing", asyncHandler(async (req, res) =>
  ok(res, await buildRoutingDirectory(req.user, { desk: req.query.desk || undefined })),
));

// authz:exempt — marks the caller's own notifications read; no other rows are reachable
router.post("/read", asyncHandler(async (req, res) => {
  if (req.body?.ids !== undefined && (!Array.isArray(req.body.ids) || req.body.ids.length===0)) return ok(res,{updated:0});
  const asked = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const ids = asked.filter((id) => /^[a-f\d]{24}$/i.test(String(id))).slice(0, 500);
  /* An empty list means "all"; a list of nothing valid must not turn into "all". */
  if (asked.length && !ids.length) return ok(res, { updated: 0 });
  ok(res, await nc.markRead(req.user._id, ids));
}));

/* ---------------------------------------------------------------------------
 * Phones
 *
 * A device registers its FCM token after sign-in and drops it on sign-out.
 * Same scoping rule as the rest of this file: every query is pinned to
 * `req.user._id`, so a caller can only ever see or change their own phones.
 *
 * The token is the identity, not the row id. It is issued by Google to one
 * install on one device, so an upsert on it is what makes a shared phone
 * behave: when the next person signs in, the row's owner changes and the
 * previous one stops being buzzed, rather than two rows fighting over it.
 * ------------------------------------------------------------------------- */

const PLATFORMS = new Set(["android", "ios", "web"]);
const devices = () => mongoose.models.PushDevice;

// authz:exempt — every query is pinned to `recipient`/`user` = req.user._id
router.get("/devices", asyncHandler(async (req, res) => {
  const PushDevice = devices();
  const rows = PushDevice
    ? await PushDevice.find({ user: req.user._id }).select("token platform appId enabled lastSeenAt").lean()
    : [];
  ok(res, { devices: rows, enabled: rows.some((d) => d.enabled) });
}));

// authz:exempt — registers a phone against the caller and nobody else
router.post("/devices", asyncHandler(async (req, res) => {
  const PushDevice = devices();
  const token = String(req.body?.token || "").trim();
  /* FCM tokens are long opaque strings; anything short is a client bug or a
     probe, and storing it would only earn a failed send later. */
  if (!PushDevice || token.length < 32 || token.length > 4096) {
    return ok(res, { registered: false, reason: "token missing or malformed" });
  }
  const platform = PLATFORMS.has(req.body?.platform) ? req.body.platform : "android";
  await PushDevice.updateOne(
    { token },
    {
      $set: {
        user: req.user._id,
        platform,
        appId: String(req.body?.appId || "").slice(0, 200),
        lastSeenAt: new Date(),
        failureCount: 0,
      },
      $setOnInsert: { enabled: true },
    },
    { upsert: true },
  );
  ok(res, { registered: true });
}));

// authz:exempt — the app's own on/off switch, for the caller's phones only
router.post("/devices/enabled", asyncHandler(async (req, res) => {
  const PushDevice = devices();
  if (!PushDevice) return ok(res, { enabled: false });
  const enabled = req.body?.enabled !== false;
  const token = String(req.body?.token || "").trim();
  /* With a token, this phone only; without one, every phone this person has. */
  const filter = token ? { user: req.user._id, token } : { user: req.user._id };
  const { modifiedCount } = await PushDevice.updateMany(filter, { $set: { enabled } });
  ok(res, { enabled, updated: modifiedCount || 0 });
}));

// authz:exempt — can only delete a row that is already the caller's
router.delete("/devices", asyncHandler(async (req, res) => {
  const PushDevice = devices();
  const token = String(req.body?.token || req.query?.token || "").trim();
  if (!PushDevice || !token) return ok(res, { removed: 0 });
  const { deletedCount } = await PushDevice.deleteOne({ user: req.user._id, token });
  ok(res, { removed: deletedCount || 0 });
}));

/*
 * The registry, so an admin screen can show what the system will tell people
 * about. Unlike everything above, this is not scoped to the caller — it is the
 * system's own configuration — so it takes a real guard. The doctor caught this
 * one, which is the whole point of the doctor.
 */
router.get("/events", requirePermission("admin.read"), asyncHandler(async (req, res) =>
  ok(res, { events: eventKeys() })));

export default router;
