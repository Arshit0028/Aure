import { Router } from "express";
import { authenticate, requirePermission } from "../../middleware/auth.js";
import { asyncHandler, ok } from "../../utils/http.js";
import nc from "../../services/notificationCentre.js";
import { eventKeys } from "../../services/notifications/events.js";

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
  })),
));

// authz:exempt — counts only the caller's own unread rows
router.get("/unread-count", asyncHandler(async (req, res) => {
  const { unread, byModule } = await nc.inbox(req.user._id, { unreadOnly: true, limit: 1 });
  ok(res, { unread, byModule });
}));

// authz:exempt — marks the caller's own notifications read; no other rows are reachable
router.post("/read", asyncHandler(async (req, res) =>
  ok(res, await nc.markRead(req.user._id, req.body?.ids || [])),
));

/*
 * The registry, so an admin screen can show what the system will tell people
 * about. Unlike everything above, this is not scoped to the caller — it is the
 * system's own configuration — so it takes a real guard. The doctor caught this
 * one, which is the whole point of the doctor.
 */
router.get("/events", requirePermission("admin.read"), asyncHandler(async (req, res) =>
  ok(res, { events: eventKeys() })));

export default router;
