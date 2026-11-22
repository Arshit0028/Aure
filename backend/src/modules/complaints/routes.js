import { Router } from "express";
import { authenticate, requirePermission } from "../../middleware/auth.js";
import { asyncHandler, ok, created } from "../../utils/http.js";
import svc from "../../services/complaints.js";

/**
 * Customer complaints.
 *
 * Sales raises them, because Sales is who the customer rings. Deciding what to
 * do about one is a different job: assigning, resolving and closing take
 * `sales.update`, which the executive who raised it also holds — this is a
 * service desk, not an approval gate, and making a sales executive wait for a
 * manager to acknowledge a phone call would only mean complaints stop being
 * logged. What stops a complaint being quietly buried is that every move is
 * written to `events` with a name against it, and that closing one is refused
 * until there is a resolution on the record.
 *
 * Quality and Management read them (`quality.read`, `admin.read`) so a product
 * fault that keeps coming back is visible outside Sales.
 */

const router = Router();
router.use(authenticate);

const canRead = requirePermission("sales.read", "quality.read", "admin.read");
const canWrite = requirePermission("sales.create", "sales.update");
const canAct = requirePermission("sales.update", "quality.update", "admin.update");

/* ok(res, data, meta) builds the envelope itself, so the page goes out as the
   second argument. Handing it the whole { data, meta } nested one envelope
   inside another and the list rendered empty while the counts were right. */
router.get("/", canRead, asyncHandler(async (req, res) => {
  const { data, meta } = await svc.listComplaints(req.query);
  ok(res, data, meta);
}));

router.get("/summary", canRead, asyncHandler(async (req, res) =>
  ok(res, await svc.complaintSummary())));

router.get("/:id", canRead, asyncHandler(async (req, res) =>
  ok(res, await svc.getComplaint(req.params.id))));

router.post("/", canWrite, asyncHandler(async (req, res) =>
  created(res, await svc.createComplaint({ payload: req.body, actor: req.user }))));

router.post("/:id/assign", canAct, asyncHandler(async (req, res) =>
  ok(res, await svc.assignComplaint({ id: req.params.id, payload: req.body, actor: req.user }))));

router.post("/:id/investigate", canAct, asyncHandler(async (req, res) =>
  ok(res, await svc.investigateComplaint({ id: req.params.id, payload: req.body, actor: req.user }))));

router.post("/:id/resolve", canAct, asyncHandler(async (req, res) =>
  ok(res, await svc.resolveComplaint({ id: req.params.id, payload: req.body, actor: req.user }))));

router.post("/:id/close", canAct, asyncHandler(async (req, res) =>
  ok(res, await svc.closeComplaint({ id: req.params.id, payload: req.body, actor: req.user }))));

router.post("/:id/reject", canAct, asyncHandler(async (req, res) =>
  ok(res, await svc.rejectComplaint({ id: req.params.id, payload: req.body, actor: req.user }))));

router.post("/:id/attachments", canWrite, asyncHandler(async (req, res) =>
  ok(res, await svc.attachToComplaint({
    id: req.params.id,
    fileIds: req.body?.fileIds || req.body?.attachments,
    actor: req.user,
  }))));

export default router;
