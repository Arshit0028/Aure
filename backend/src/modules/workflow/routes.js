import { workOrderBomPicker } from "../../services/workOrderBomPicker.js";
import { Router } from "express";
import mongoose from "mongoose";
import { authenticate, requirePermission } from "../../middleware/auth.js";
import { guard, withPolicy, notRequester } from "../../middleware/authz.js";
import { idempotent } from "../../middleware/idempotency.js";
import { upload } from "../../middleware/upload.js";
import { asyncHandler, ok, created } from "../../utils/http.js";
import { badRequest, notFound } from "../../utils/errors.js";
import {
  PurchaseOrder,
  MaterialRequest,
  Supplier,
  SupplierQuotation,
  WorkOrder,
} from "../../models/index.js";
import ow from "../../services/orderWorkflow.js";
import bi from "../../services/bomIngest.js";
import pw from "../../services/procurementWorkflow.js";
import { issuePurchaseOrderPdf } from "../../services/pdf/purchaseOrderPdf.js";
import { recordAudit } from "../../services/audit.js";
import ea from "../../services/engineeringApproval.js";
import { store as storeFile } from "../../services/salesFiles.js";
import plan from "../../services/woMaterialPlan.js";

/**
 * The order → production → store → purchase chain, as one router.
 *
 * Why a module of its own rather than endpoints spread across production,
 * inventory and purchase: this chain crosses four desks, and every one of them
 * needs to see the whole thing to do their part. A storekeeper opening a
 * shortage needs the work order, the BOM and the sales order in one response; a
 * buyer holding a requisition needs to know which job is waiting on it. Splitting
 * those reads across three modules means three round trips and three chances for
 * the pieces to disagree.
 *
 * The existing module routers are untouched. Nothing here replaces
 * `/api/production/work-orders/:id/release` — that gate still owns the stock
 * reservation and remains the only way material gets committed.
 *
 * Permissions are the plant's existing `<module>.<action>` keys. Where a step is
 * genuinely worked by two desks the route accepts either, because a small plant
 * runs stores and purchasing from one chair, and refusing the storekeeper the
 * ability to raise the requisition they just discovered helps nobody.
 */

const router = Router();
router.use(authenticate);

/*
 * Desk guards.
 *
 * `store` used to read `requirePermission("inventory.update", "inventory.read", ...)`.
 * `requirePermission` is any-of, so the weakest key in the list decides — and
 * `inventory.read` is granted to purchase, production, sales, quality, dispatch
 * and design on purpose, because every one of those desks needs to see stock.
 * The result was that `POST /work-orders/:id/material-check`, which persists,
 * was open to nine of the nineteen roles. `guard` refuses to mix a read key with
 * a write key at all now, which is what turns that class of mistake from a
 * silent grant into a boot failure.
 *
 * `reader` keeps its read-only list: these are genuinely shared screens, and
 * every one of them is a GET.
 */
/*
 * Production PLANNING — accepting a handover, uploading a BOM, opening a work order, attaching its
 * BOM and drawing, recalculating, moving it to production. Planners and production managers hold
 * production.create. It was "update or create", and update is
 * what the floor operator holds to book output — so the operator could plan work orders too
 * (round 99). Not production.approve either: that is management's, who approve and do not plan.
 * Floor work stays on production.update / post on its own routes.
 */
const production = (...extra) =>
  guard("production.create", ...extra);
const store = (...extra) => guard("inventory.update", ...extra);
const buyer = (...extra) => guard("purchase.create", "purchase.update", ...extra);
const reader = guard(
  "production.read",
  "inventory.read",
  "purchase.read",
  "sales.read",
  "admin.read",
);

/* ========================================================================== *
 * 1. The shared queue — what production and store both see
 * ========================================================================== */

router.get(
  "/orders",
  reader,
  asyncHandler(async (req, res) => {
    const rows = await ow.listOrderQueue({
      status: req.query.status,
      customer: req.query.customer,
      search: req.query.search || req.query.q,
      limit: req.query.limit,
    });
    ok(res, rows, { count: rows.length });
  }),
);

/* ========================================================================== *
 * 1b. Accept the order, and get a BOM onto it
 *
 * The gap this fills: an order arrives confirmed from sales with no BOM in the
 * system, and somebody has the bill of materials in a spreadsheet. Before this,
 * the only route was to leave the chain, build a BOM by hand on the production
 * screens, get it approved, and come back — at which point most people give up
 * and phone the store instead.
 * ========================================================================== */

/**
 * Production accepts the order.
 *
 * Explicit rather than implied by opening a work order, because "we have seen
 * this and we are taking it" is a real event that the sales desk wants
 * answered, and it happens before anyone knows how the thing will be made.
 */
router.post(
  "/orders/:id/accept",
  production(),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await ow.acceptOrder({
        orderId: req.params.id,
        note: req.body?.note,
        actor: req.user,
      }),
    );
  }),
);

/*
 * Accept the whole order and open its work orders in one step (round 116,
 * services/orderAcceptance.js): what it would do (GET), then do it (POST) — every
 * line still to plan gets its work order, through the same gate as one at a
 * time, each on its product's shop floor. The planner's call, as before.
 */
router.get(
  "/orders/:id/accept-plan",
  production(),
  asyncHandler(async (req, res) => {
    const oa = await import("../../services/orderAcceptance.js");
    ok(res, await oa.plan(req.params.id));
  }),
);
router.post(
  "/orders/:id/accept-and-open",
  production(),
  idempotent,
  asyncHandler(async (req, res) => {
    const oa = await import("../../services/orderAcceptance.js");
    const held = req.user.permissionSet;
    ok(
      res,
      await oa.acceptAndOpen({
        soId: req.params.id,
        lineIds: req.body?.lineIds,
        priority: req.body?.priority,
        requiredBy: req.body?.requiredBy,
        note: req.body?.note,
        mayMakeBoms: Boolean(held?.has("production.create") || held?.has("design.create") || held?.has("design.update")),
        actor: req.user,
      }),
    );
  }),
);

/**
 * Reads a BOM spreadsheet and matches it against the Store Master. Writes
 * nothing — this is the preview a planner reviews before committing.
 *
 * `quantity` scales the requirement to the order line, so the shortage shown is
 * for the job in hand rather than for one unit.
 */
router.post(
  "/bom/extract",
  production("production.import"),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    if (!req.file) throw badRequest("Attach the BOM as a .csv or .xlsx file.");
    ok(
      res,
      await bi.previewBom({
        buffer: req.file.buffer,
        filename: req.file.originalname,
        sheet: req.body?.sheet,
        quantity: Number(req.body?.quantity || 1),
        warehouse: req.body?.warehouse,
        overrides: req.body?.overrides ? JSON.parse(req.body.overrides) : {},
      }),
    );
  }),
);

/**
 * Writes the BOM, and optionally opens the work order against the order line in
 * the same call.
 *
 * One call because they are one decision. Splitting them leaves a plant with
 * orphan BOMs from planners who were interrupted between the two steps.
 */
router.post(
  "/orders/:orderId/bom",
  production("production.import"),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    created(
      res,
      await ow.attachBomFromFile({
        orderId: req.params.orderId,
        lineId: req.body?.lineId,
        file: req.file,
        body: req.body,
        actor: req.user,
      }),
    );
  }),
);

/* ========================================================================== *
 * 2. Production — open the work order, attach BOM and drawing
 * ========================================================================== */

router.post(
  "/orders/:orderId/work-orders",
  production(),
  asyncHandler(async (req, res) => {
    const wo = await ow.openWorkOrder({
      orderId: req.params.orderId,
      lineId: req.body.lineId,
      payload: req.body,
      actor: req.user,
    });
    created(res, wo);
  }),
);

/**
 * The order's material plan: per line ordered / on work orders / left to plan;
 * per work order its BOM revision, reconciliation and component figures; per
 * item the demand across the order's work orders against stock pooled once.
 */
router.get(
  "/orders/:id/material-plan",
  reader,
  asyncHandler(async (req, res) => {
    ok(res, await plan.orderMaterialPlan(req.params.id));
  }),
);

router.get(
  "/work-orders",
  reader,
  asyncHandler(async (req, res) => {
    const rows = await ow.listWorkOrders({
      stage: req.query.stage,
      materialStatus: req.query.materialStatus,
      engineeringStatus: req.query.engineeringStatus,
      salesOrder: req.query.salesOrder,
      search: req.query.search || req.query.q,
      limit: req.query.limit,
    });
    ok(res, rows, { count: rows.length });
  }),
);

router.get(
  "/work-orders/:id",
  reader,
  asyncHandler(async (req, res) => {
    ok(res, await ow.getWorkOrder(req.params.id));
  }),
);

/** What engineering is allowed to attach — approved BOMs and approved drawings only. */
router.get(
  "/work-orders/:id/engineering-options",
  requirePermission("production.read", "design.read"),
  asyncHandler(async (req, res) => {
    const options = await ow.engineeringOptions(req.params.id);
    ok(res, options, {
      hint: options.boms.length
        ? undefined
        : "No approved BOM exists for this product. Create and approve one before the work order can move on.",
    });
  }),
);

/*
 * Attaching a BOM is production's call: production decides what material the
 * order is made from. Drawings stay with design as before, so a request that
 * carries only drawings keeps the old guard.
 */
const attachBomGuard = production();
router.get(
  "/work-orders/:id/approved-boms",
  attachBomGuard,
  asyncHandler(async (req, res) => {
    ok(res, await workOrderBomPicker(req.params.id));
  }),
);
const attachDrawingGuard = production("design.create", "design.update");
router.patch(
  "/work-orders/:id/engineering",
  (req, res, next) => (req.body?.bomId ? attachBomGuard : attachDrawingGuard)(req, res, next),
  asyncHandler(async (req, res) => {
    const out = await ow.attachEngineering({
      workOrderId: req.params.id,
      bomId: req.body.bomId,
      designPackageId: req.body.designPackageId,
      designRevisionId: req.body.designRevisionId,
      drawings: req.body.drawings,
      actor: req.user,
      manual: true,
    });
    ok(res, out);
  }),
);

/*
 * The engineering package: the BOM and the drawing attached together, in one step — both or
 * neither (round 101). Production's call, like attaching the BOM.
 */
router.post(
  "/work-orders/:id/engineering/package",
  attachBomGuard,
  asyncHandler(async (req, res) => {
    ok(res, await ow.attachPackage({
      workOrderId: req.params.id,
      bomId: req.body?.bomId,
      designPackageId: req.body?.designPackageId,
      designRevisionId: req.body?.designRevisionId,
      actor: req.user,
    }));
  }),
);

/*
 * A BOM uploaded for this work order that is still a draft (or was rejected):
 * send it to the approvers. Production's call, like attaching it.
 */
router.post(
  "/work-orders/:id/bom/submit",
  attachBomGuard,
  asyncHandler(async (req, res) => {
    ok(res, await ea.resendPendingBom({ workOrderId: req.params.id, actor: req.user }));
  }),
);

/*
 * Change the attached BOM: the next version is drafted from it, linked to this
 * work order, and opened for editing. Sent for approval like any BOM; once
 * approved it replaces the current version on the work order.
 */
router.post(
  "/work-orders/:id/bom/revise",
  attachBomGuard,
  asyncHandler(async (req, res) => {
    created(res, await ea.reviseBomForWorkOrder({ workOrderId: req.params.id, changeReason: req.body?.changeReason, actor: req.user }));
  }),
);

/*
 * Upload the drawing for this work order: it becomes a revision of the
 * product's design package (tagged with the customer), goes for approval, and
 * is attached to the work order once approved. Production or design.
 */
router.post(
  "/work-orders/:id/design-upload",
  attachDrawingGuard,
  upload.array("files", 10),
  asyncHandler(async (req, res) => {
    if (!req.files?.length) throw badRequest("Attach the drawing file(s).");
    const files = [];
    for (const f of req.files) {
      const asset = await storeFile({
        buffer: f.buffer, filename: f.originalname, mimeType: f.mimetype, size: f.size,
        uploadedBy: req.user._id, folder: "design", category: "design",
      });
      files.push({ file: asset._id, name: f.originalname, mimeType: f.mimetype, size: f.size });
    }
    created(res, await ea.sendDesignForWorkOrder({
      workOrderId: req.params.id, files, changeReason: req.body?.changeReason, actor: req.user,
    }));
  }),
);

/** Every component recomputed from the locked BOM revision and compared (read-only). */
router.get(
  "/work-orders/:id/reconciliation",
  reader,
  asyncHandler(async (req, res) => {
    ok(res, await plan.reconcileWorkOrder(req.params.id));
  }),
);

/** "1 NOS of this item = 0.35 KG": the item's own conversion for a BOM unit no unit table relates; logged. */
router.post(
  "/items/:id/uom-conversions",
  guard("production.update", "production.create", "inventory.update", "admin.update"),
  asyncHandler(async (req, res) => {
    ok(res, await plan.setItemUomConversion({ itemId: req.params.id, uom: req.body?.uom, factor: req.body?.factor, note: req.body?.note, actor: req.user }));
  }),
);

/** Re-explode the locked revision onto a work order that drifted — nothing issued yet; logged. */
router.post(
  "/work-orders/:id/recalculate",
  production(),
  asyncHandler(async (req, res) => {
    ok(res, await plan.recalculateFromBom({ workOrderId: req.params.id, reason: req.body?.reason, actor: req.user }));
  }),
);

router.post(
  "/work-orders/:id/move-to-production",
  production(),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await ow.moveToProduction({
        workOrderId: req.params.id,
        actor: req.user,
        note: req.body?.note,
      }),
    );
  }),
);

/* ========================================================================== *
 * 3. Store — check the BOM against stock, raise the requisition
 * ========================================================================== */

/** Read-only by default; `?refresh=true` writes the snapshot back onto the work order. */
router.get(
  "/work-orders/:id/material-check",
  reader,
  asyncHandler(async (req, res) => {
    ok(
      res,
      await ow.materialCheck({
        workOrderId: req.params.id,
        actor: req.user,
        /* A GET under read permission must not write: ?refresh=true persists only for
           people who could POST the same check (the store, as on the POST route). */
        persist: req.query.refresh === "true" && ["inventory.update", "inventory.post"].some((k) => req.user.permissionSet?.has(k)),
      }),
    );
  }),
);

router.post(
  "/work-orders/:id/material-check",
  store("inventory.post"),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await ow.materialCheck({
        workOrderId: req.params.id,
        actor: req.user,
        persist: true,
      }),
    );
  }),
);

/**
 * Issue material against the BOM.
 *
 * Needs `inventory.post` on its own — this writes to the stock ledger, and the
 * looser store permissions elsewhere on this router deliberately do not carry
 * that. Production keeps its own issue screen; both end in the same ledger.
 */
/**
 * Sets the store a work order draws from.
 *
 * The field existed and nothing could write it. `openWorkOrder` takes it at
 * creation, so a work order raised without one — which is every work order
 * raised from the order screen, because that form does not ask — had no way to
 * acquire it, and the issue screen refused with "set a source warehouse on it
 * first" pointing at a field no screen exposed.
 */
router.patch(
  "/work-orders/:id/source-warehouse",
  store("production.update"),
  asyncHandler(async (req, res) => {
    if (!req.body.warehouse) throw badRequest("Name the warehouse.");

    const wh = await mongoose.model("Warehouse")
      .findById(req.body.warehouse)
      .select("code name type isActive")
      .lean();
    if (!wh) throw badRequest("That warehouse does not exist.");
    if (!wh.isActive) throw badRequest(`${wh.code} is deactivated.`);

    /* A work order cannot issue out of finished goods or quarantine — those
       hold output, not the material that goes into it. Saying so beats letting
       someone pick it and fail at the first issue. */
    if (["FG", "QUARANTINE"].includes(wh.type)) {
      throw badRequest(
        `${wh.code} is a ${wh.type.toLowerCase()} store. Material is issued from a raw-material or general store.`,
      );
    }

    const wo = await WorkOrder.findByIdAndUpdate(
      req.params.id,
      { $set: { warehouseSource: wh._id, updatedBy: req.user._id } },
      { new: true },
    ).select("number warehouseSource");
    if (!wo) throw notFound("Work order not found");

    ok(res, { workOrder: wo.number, warehouse: { _id: wh._id, code: wh.code, name: wh.name } });
  }),
);

/* Material issue & return against a work order is strictly a Store operation (inventory.post only). */
router.post(
  "/work-orders/:id/issue-material",
  guard("inventory.post"),
  idempotent,
  asyncHandler(async (req, res) => {
    ok(
      res,
      await ow.issueMaterial({
        workOrderId: req.params.id,
        lines: req.body?.lines,
        direction: req.body?.direction || "ISSUE",
        overrideReason: req.body?.overrideReason,
        warehouse: req.body?.warehouse,
        actor: req.user,
      }),
    );
  }),
);

router.get(
  "/work-orders/:id/material-issues",
  reader,
  asyncHandler(async (req, res) => {
    const rows = await ow.listMaterialIssues(req.params.id);
    ok(res, rows, { count: rows.length });
  }),
);

router.post(
  "/work-orders/:id/requisition",
  /* Purchase requisitions are raised by the store only (for a work order or by
     hand). Purchase works on them — approval, RFQ, PO — but never raises one. */
  requirePermission("inventory.create", "inventory.update"),
  asyncHandler(async (req, res) => {
    /* { send: true } raises it and sends it to the purchase desk in the same act (optionally to a
       named buyer). Without it the requisition is saved as a draft, as before. */
    const doc = await ow.raiseRequisition({
      workOrderId: req.params.id,
      lines: req.body?.lines,
      requiredBy: req.body?.requiredBy,
      priority: req.body?.priority,
      remarks: req.body?.remarks,
      send: req.body?.send === true,
      assignTo: req.body?.assignTo,
      note: req.body?.note,
      actor: req.user,
    });
    created(res, doc, { sent: doc.status === "PENDING_APPROVAL" });
  }),
);

/* ========================================================================== *
 * 4. Purchase — approve the requisition, then RFQ or straight to order
 * ========================================================================== */

router.get(
  "/requisitions",
  requirePermission("purchase.read", "inventory.read"),
  asyncHandler(async (req, res) => {
    const rows = await pw.listRequisitions({
      status: req.query.status,
      procurementStatus: req.query.procurementStatus,
      workOrder: req.query.workOrder,
      source: req.query.source,
      search: req.query.search || req.query.q,
      assigned: req.query.assigned,
      actor: req.user,
      limit: req.query.limit,
    });
    ok(res, rows, { count: rows.length });
  }),
);

/**
 * How many requisitions stand at each step — for the tabs, and for the two things that leave a
 * requisition waiting on nobody: a draft the store has not sent, and one sent to the desk that no
 * buyer has been given. Counted through the same visibility as the list.
 */
router.get(
  "/requisitions/counts",
  requirePermission("purchase.read", "inventory.read"),
  asyncHandler(async (req, res) => {
    ok(res, await pw.requisitionCounts({ actor: req.user }));
  }),
);

/** Send several drafts to the purchase desk at once — the store's, like sending one. */
router.post(
  "/requisitions/send",
  requirePermission("inventory.create", "inventory.update"),
  asyncHandler(async (req, res) => {
    ok(res, await pw.sendRequisitions({ ids: req.body?.ids, assignTo: req.body?.assignTo, note: req.body?.note, actor: req.user }));
  }),
);

/** The purchase employees a requisition can be assigned to (in its plant). */
router.get(
  "/requisitions/buyers",
  requirePermission("purchase.read", "inventory.read"),
  asyncHandler(async (req, res) => {
    let plant = null;
    if (/^[a-f0-9]{24}$/i.test(String(req.query.requisition || ""))) plant = (await MaterialRequest.findById(req.query.requisition).select("plant").lean())?.plant || null;
    ok(res, await pw.listBuyers({ plant }));
  }),
);

/**
 * Store Photo Purchase Requisition (Groq Vision AI):
 *   1. POST /requisitions/photo/preview — reads photo, matches Item Master, drafts missing items
 *   2. POST /requisitions/photo/commit  — creates missing items, raises PR, assigns purchaser, optionally emails
 */
router.post(
  "/requisitions/photo/preview",
  guard("inventory.create", "inventory.update"),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    if (!req.file?.buffer?.length) {
      throw badRequest("Upload or capture a photo of the purchase requisition first.");
    }
    const { previewRequisitionPhoto } = await import("../../services/requisitionPhotoImport.js");
    const out = await previewRequisitionPhoto({
      buffer: req.file.buffer,
      filename: req.file.originalname,
      mimeType: req.file.mimetype,
      actor: req.user,
    });
    ok(res, out);
  }),
);

router.post(
  "/requisitions/photo/commit",
  guard("inventory.create", "inventory.update"),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    const { commitRequisitionPhoto } = await import("../../services/requisitionPhotoImport.js");
    const out = await commitRequisitionPhoto({
      buffer: req.file?.buffer || null,
      filename: req.file?.originalname || "",
      mimeType: req.file?.mimetype || "",
      payload: req.body?.payload ?? req.body,
      actor: req.user,
    });
    created(res, out);
  }),
);

/**
 * Assign or reassign a requisition to a purchase employee: the purchase manager
 * (purchase.approve) at any time, the store (inventory.create / update) until purchase has started.
 */
router.post(
  "/requisitions/:id/assign",
  requirePermission("purchase.approve", "inventory.create", "inventory.update", "admin.update"),
  asyncHandler(async (req, res) => {
    ok(res, await pw.assignRequisition({ id: req.params.id, userId: req.body?.userId, note: req.body?.note, actor: req.user }));
  }),
);

/** ERP Document Mail for a Purchase Requisition (to the assigned purchaser / purchase team). */
router.get(
  "/requisitions/:id/mail",
  guard("inventory.create", "inventory.update", "purchase.create", "purchase.update", "purchase.approve"),
  asyncHandler(async (req, res) => {
    const { default: dm } = await import("../../services/mail/documentMail.js");
    ok(res, await dm.composeRequisitionMail(req.params.id, req.user));
  }),
);

router.post(
  "/requisitions/:id/mail",
  guard("inventory.create", "inventory.update", "purchase.create", "purchase.update", "purchase.approve"),
  asyncHandler(async (req, res) => {
    const { default: dm } = await import("../../services/mail/documentMail.js");
    ok(res, await dm.sendRequisitionMail({ id: req.params.id, body: req.body || {}, actor: req.user }));
  }),
);

/** Securely serve an attachment (such as the scanned PR photo) belonging to a Purchase Requisition. */
router.get(
  "/requisitions/:id/attachments/:fileId",
  requirePermission("purchase.read", "inventory.read"),
  asyncHandler(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.fileId)) {
      throw notFound("Attachment not found");
    }
    const mr = await MaterialRequest.findById(req.params.id).select("attachments").lean();
    if (!mr) throw notFound("Purchase requisition not found");
    const owns = (mr.attachments || []).some((a) => String(a?._id || a) === String(req.params.fileId));
    if (!owns) throw notFound("Attachment not found on this requisition");
    const { readFileAsset } = await import("../../services/fileService.js");
    const file = await readFileAsset(req.params.fileId);
    const safeName = String(file.filename || "attachment").replace(/["\\\r\n]/g, "_");
    const inlineSafe = /^(image\/(jpeg|png|webp|gif)|application\/pdf)$/i.test(String(file.mimeType || ""));
    res.setHeader("Content-Type", file.mimeType || "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("Content-Disposition", `${inlineSafe ? "inline" : "attachment"}; filename="${safeName}"`);
    res.send(file.buffer);
  }),
);

router.get(
  "/requisitions/:id",
  requirePermission("purchase.read", "inventory.read"),
  asyncHandler(async (req, res) => {
    ok(res, await pw.getRequisition(req.params.id));
  }),
);

/** A requisition with no work order behind it — consumables, tooling, a spare. */
router.post(
  "/requisitions",
  requirePermission("inventory.create", "inventory.update"),
  asyncHandler(async (req, res) => {
    created(
      res,
      await pw.createRequisition({ payload: req.body, actor: req.user }),
    );
  }),
);

router.patch(
  "/requisitions/:id",
  requirePermission("inventory.create", "inventory.update"),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await pw.updateRequisition({
        id: req.params.id,
        payload: req.body,
        actor: req.user,
      }),
    );
  }),
);

router.post(
  "/requisitions/:id/cancel",
  requirePermission("inventory.update", "inventory.cancel"),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await pw.cancelRequisition({
        id: req.params.id,
        reason: req.body?.reason,
        actor: req.user,
      }),
    );
  }),
);

router.post(
  "/requisitions/:id/submit",
  requirePermission("inventory.create", "inventory.update"),
  asyncHandler(async (req, res) => {
    const out = await pw.submitRequisition({
      id: req.params.id,
      assignTo: req.body?.assignTo,
      note: req.body?.note,
      actor: req.user,
    });
    ok(res, out.requisition, { approvalRequired: out.approvalRequired });
  }),
);

/*
 * Approving a requisition needs `purchase.approve`, and you may not approve one
 * you raised yourself.
 *
 * The role split was doing this job on its own: PURCHASE holds `create` without
 * `approve`, PURCHASE_MANAGER holds `approve` without `create`. That works right
 * up until a plant small enough to need it assigns both roles to one person —
 * which is a legitimate thing for them to do, and the moment they do it the gate
 * becomes decorative with nothing to say so. `notRequester` moves the rule from
 * the role to the document, where it holds either way.
 *
 * `purchase.approve` and nothing else.
 *
 * `approvals.approve` used to be accepted here as an alternative. Because
 * `requirePermission` is any-of, that quietly let every desk manager who held it
 * sign off purchase documents — a sales manager approving a requisition for bar
 * stock. Module approvals belong to the module.
 */
router.post(
  "/requisitions/:id/decision",
  /* The purchase desk reviews: accept, reject or return to the store — the purchase team, or
     the buyer it is assigned to (a buyer holding purchase.create; the service checks the
     assignment). No approval chain applies to requisitions. */
  ...withPolicy(
    guard("purchase.approve", "purchase.update", "purchase.create"),
    [notRequester("createdBy"), notRequester("raisedBy")],
    { load: (req) => MaterialRequest.findById(req.params.id).lean() },
  ),
  asyncHandler(async (req, res) => {
    if (!req.body?.action)
      throw badRequest(
        "Say what you are doing: ACCEPT, REJECT or RETURN (to the store).",
      );
    const out = await pw.decideRequisition({
      id: req.params.id,
      action: req.body.action,
      comment: req.body.comment,
      actor: req.user,
    });
    ok(res, out.requisition, { approvalStatus: out.approvalStatus });
  }),
);

/* ------------------------------ RFQ round ------------------------------- */

/**
 * Suppliers that may be asked: only those approved for at least one item on
 * the requisition (Item.approvedSuppliers / preferredSupplier), each with the
 * items it covers. Nothing else is offered.
 */
router.get(
  "/requisitions/:id/suppliers",
  requirePermission("purchase.read"),
  asyncHandler(async (req, res) => {
    const mr = await pw.getRequisition(req.params.id);
    const { eligibleSuppliers } = await import("../../services/supplierItems.js");
    /* ?lines=a,b — only the ticked lines (round 111): each supplier says which of them it is approved for. */
    const only = String(req.query.lines || "").split(",").filter(Boolean);
    const lines = (mr.lines || []).filter((l) => l.status !== "CANCELLED" && (!only.length || only.includes(String(l._id))));
    const rows = await eligibleSuppliers(lines.map((l) => l.item?._id || l.item),{includeBlocked:req.query.diagnostics==='true'});
    const preferred = new Set(lines.map((l) => String(l.item?.preferredSupplier || "")).filter(Boolean));
    ok(res, rows.map((s) => ({ ...s, isPreferred: preferred.has(String(s._id)) })), { items: lines.length });
  }),
);

router.post(
  "/requisitions/:id/rfq",
  buyer(),
  asyncHandler(async (req, res) => {
    const rfq = await pw.createRfq({
      requisitionId: req.params.id,
      supplierIds: req.body?.supplierIds,
      lineIds: req.body?.lineIds,
      dueDate: req.body?.dueDate,
      remarks: req.body?.remarks,
      actor: req.user,
    });
    created(res, rfq);
  }),
);

router.get(
  "/rfqs",
  requirePermission("purchase.read"),
  asyncHandler(async (req, res) => {
    const rows = await pw.listRfqs({
      status: req.query.status,
      materialRequest: req.query.materialRequest,
      workOrder: req.query.workOrder,
      search: req.query.search || req.query.q,
      limit: req.query.limit,
    });
    ok(res, rows, { count: rows.length });
  }),
);

router.patch(
  "/rfqs/:id",
  buyer(),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await pw.updateRfq({
        id: req.params.id,
        payload: req.body,
        actor: req.user,
      }),
    );
  }),
);

router.post(
  "/rfqs/:id/cancel",
  requirePermission("purchase.cancel", "purchase.update"),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await pw.cancelRfq({
        id: req.params.id,
        reason: req.body?.reason,
        actor: req.user,
      }),
    );
  }),
);

/* Round 122 — mail the enquiry to one supplier at a time (lines, quantities, due date; no other
   supplier named), from the sender's own Gmail (services/mail/documentMail.js). */
router.get(
  "/rfqs/:id/mail",
  buyer(),
  asyncHandler(async (req, res) => {
    const { default: dm } = await import("../../services/mail/documentMail.js");
    ok(res, await dm.composeRfq(req.params.id, req.user, { supplier: req.query.supplier }));
  }),
);

router.post(
  "/rfqs/:id/mail",
  buyer(),
  asyncHandler(async (req, res) => {
    const { default: dm } = await import("../../services/mail/documentMail.js");
    ok(res, await dm.sendRfq({ id: req.params.id, body: req.body || {}, actor: req.user }));
  }),
);

router.get(
  "/rfqs/:id",
  requirePermission("purchase.read"),
  asyncHandler(async (req, res) => {
    ok(res, await pw.getRfq(req.params.id));
  }),
);

router.post(
  "/rfqs/:id/quotations",
  buyer(),
  asyncHandler(async (req, res) => {
    const quote = await pw.recordSupplierQuotation({
      rfqId: req.params.id,
      supplierId: req.body?.supplier,
      lines: req.body?.lines,
      leadTimeDays: req.body?.leadTimeDays,
      validUntil: req.body?.validUntil,
      paymentTermDays: req.body?.paymentTermDays,
      supplierRefNo: req.body?.supplierRefNo,
      freight: req.body?.freight,
      otherCharges: req.body?.otherCharges,
      remarks: req.body?.remarks,
      actor: req.user,
    });
    created(res, quote);
  }),
);

/** The comparison sheet. */
router.get(
  "/rfqs/:id/comparison",
  requirePermission("purchase.read"),
  asyncHandler(async (req, res) => {
    ok(res, await pw.buildComparison(req.params.id));
  }),
);

router.post(
  "/quotations/:id/qualify",
  buyer(),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await pw.qualifyQuotation({
        quotationId: req.params.id,
        qualified: req.body?.qualified,
        reason: req.body?.reason,
        actor: req.user,
      }),
    );
  }),
);

router.post(
  "/quotations/:id/select",
  buyer(),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await pw.selectQuotation({
        quotationId: req.params.id,
        reason: req.body?.reason,
        actor: req.user,
      }),
    );
  }),
);

/**
 * Award by line (round 68): { lines: [{ lineId, quotationId, quantity? }], reason }.
 * One purchase order per winning supplier, raised in one transaction.
 */
router.post(
  "/rfqs/:id/award",
  buyer(),
  asyncHandler(async (req, res) => {
    created(
      res,
      await pw.awardRfqLines({
        rfqId: req.params.id,
        lines: req.body?.lines,
        reason: req.body?.reason,
        /* Round 111: what the buyer confirmed on the Review & Confirm screen, per quotation. */
        orders: req.body?.orders,
        actor: req.user,
      }),
    );
  }),
);

/* Round 111: the purchase orders an award would raise — for the Review & Confirm screen. Saves nothing. */
router.post(
  "/rfqs/:id/award/preview",
  buyer(),
  asyncHandler(async (req, res) => {
    ok(res, await pw.awardRfqLines({ rfqId: req.params.id, lines: req.body?.lines, reason: req.body?.reason, orders: req.body?.orders, actor: req.user, dryRun: true }));
  }),
);

router.get(
  "/quotations/:id",
  requirePermission("purchase.read"),
  asyncHandler(async (req, res) => {
    const doc = await SupplierQuotation.findById(req.params.id)
      .populate("supplier", "code name email phone rating")
      .populate("lines.item", "sku name")
      .populate("rfq", "number dueDate")
      .lean();
    if (!doc) throw notFound("Supplier quotation not found");
    ok(res, doc);
  }),
);

/* ========================================================================== *
 * 5. Purchase order — raise, send to admin, print
 * ========================================================================== */

router.post(
  "/requisitions/:id/purchase-order",
  buyer(),
  asyncHandler(async (req, res) => {
    const po = await pw.createPurchaseOrder({
      requisitionId: req.params.id,
      supplierQuotationId: req.body?.supplierQuotation,
      supplierId: req.body?.supplier,
      lines: req.body?.lines,
      expectedDate: req.body?.expectedDate,
      remarks: req.body?.remarks,
      /* The store the goods are delivered into, when the requisition does not name one. */
      warehouse: req.body?.warehouse,
      /* Round 111: as confirmed on the Review & Confirm screen. */
      paymentTerms: req.body?.paymentTerms,
      paymentTermDays: req.body?.paymentTermDays,
      deliveryTerms: req.body?.deliveryTerms, termsTemplate: req.body?.termsTemplate, termsVersion: req.body?.termsVersion,
      freight: req.body?.freight,
      requestKey: req.body?.requestKey,
      actor: req.user,
    });
    created(res, po);
  }),
);

/* Round 111: the purchase order as it would be raised — for the Review & Confirm screen. Saves nothing. */
router.post(
  "/requisitions/:id/purchase-order/preview",
  buyer(),
  asyncHandler(async (req, res) => {
    ok(res, await pw.createPurchaseOrder({
      requisitionId: req.params.id, supplierQuotationId: req.body?.supplierQuotation, supplierId: req.body?.supplier,
      lines: req.body?.lines, expectedDate: req.body?.expectedDate, remarks: req.body?.remarks, warehouse: req.body?.warehouse,
      paymentTerms: req.body?.paymentTerms, paymentTermDays: req.body?.paymentTermDays, deliveryTerms: req.body?.deliveryTerms, termsTemplate: req.body?.termsTemplate, termsVersion: req.body?.termsVersion, freight: req.body?.freight,
      actor: req.user, dryRun: true,
    }));
  }),
);

router.get(
  "/purchase-orders/:id",
  requirePermission("purchase.read"),
  asyncHandler(async (req, res) => {
    /* Each line with the last price paid for its item before this order — dearer red, cheaper green (round 65). */
    const { withPriceHistory } = await import("../../services/purchasePriceHistory.js");
    ok(res, await withPriceHistory(await pw.getPurchaseOrder(req.params.id)));
  }),
);

/** The last price paid for each item (?items=id,id&uoms=id,id in the same order) — for a new order's lines. */
router.get(
  "/items/last-purchase",
  requirePermission("purchase.read"),
  asyncHandler(async (req, res) => {
    const items = String(req.query.items || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 200);
    const units = String(req.query.uoms || "").split(",");
    const uoms = new Map(items.map((id, i) => [id, units[i] || null]).filter(([, u]) => /^[a-f0-9]{24}$/i.test(String(u || ""))));
    const { lastPurchases } = await import("../../services/purchasePriceHistory.js");
    const supplier=String(req.query.supplier||"");
    let plant=null;
    if(req.query.warehouse){const wh=await mongoose.models.Warehouse.findById(req.query.warehouse).select("plant").lean();if(!wh?.plant)return ok(res,{});plant=wh.plant;}
    const {allowedPlantIds}=await import("../../tenancy/plantScope.js");
    const allowed=await allowedPlantIds();
    if(!plant&&allowed?.length===1)plant=allowed[0];
    // All-plants view must choose a receiving warehouse before comparing.
    const map=plant?await lastPurchases({items,uoms,supplier,plant}):new Map();
    ok(res, Object.fromEntries([...map.entries()].map(([k, v]) => [k, { rate: v.rate, poNumber: v.poNumber, poId: v.poId, reference: v.reference || null, date: v.date, supplierName: v.supplierName || null, source: v.source }])));
  }),
);

router.post(
  "/purchase-orders/:id/submit",
  buyer(),
  asyncHandler(async (req, res) => {
    const out = await pw.submitPurchaseOrder({
      id: req.params.id,
      actor: req.user,
    });
    ok(res, out.purchaseOrder, { approvalRequired: out.approvalRequired });
  }),
);

/** Admin's final approval. `admin.update` is kept: this is the gate the flow
 *  explicitly routes to Admin, and ADMIN's wildcard covers it either way. */
router.post(
  "/purchase-orders/:id/decision",
  requirePermission("purchase.approve", "admin.update"),
  asyncHandler(async (req, res) => {
    if (!req.body?.action)
      throw badRequest(
        "Say what you are doing: ACCEPT, REJECT or RETURN (to the store).",
      );
    const out = await pw.decidePurchaseOrder({
      requestId: req.body.requestId,
      id: req.params.id,
      action: req.body.action,
      comment: req.body.comment,
      actor: req.user,
    });
    ok(res, out.purchaseOrder, { approvalStatus: out.approvalStatus });
  }),
);

/**
 * The printed order.
 *
 * An unapproved order still downloads, watermarked — a buyer walking a paper
 * copy to an approver is a real thing and blocking it just moves the work into
 * email. What it will not do is print clean before the approval lands.
 */
router.get(
  "/purchase-orders/:id/pdf",
  requirePermission("purchase.read"),
  asyncHandler(async (req, res) => {
    const po = await pw.getPurchaseOrder(req.params.id);
    const isApproved =
      po.status === "APPROVED" ||
      po.status === "PARTIAL" ||
      po.status === "COMPLETED" ||
      Boolean(po.approvedAt);

    const buffer = await issuePurchaseOrderPdf(po, { draft: !isApproved, actor: req.user });

    if (isApproved) {
      await PurchaseOrder.updateOne(
        { _id: po._id },
        {
          $set: { pdfGeneratedAt: new Date(), pdfGeneratedBy: req.user._id },
          $inc: { pdfDownloadCount: 1 },
        },
      );
      await recordAudit({
        action: "EXPORT",
        module: "purchase",
        entityType: "PurchaseOrder",
        entityId: po._id,
        entityNumber: po.number,
        actor: req.user,
        message: "Purchase order PDF downloaded",
      });
    }

    const filename = `${String(po.number).replace(/[^A-Za-z0-9._-]/g, "-")}${isApproved ? "" : "-DRAFT"}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Length", buffer.length);
    res.setHeader(
      "Content-Disposition",
      `${req.query.inline === "true" ? "inline" : "attachment"}; filename="${filename}"`,
    );
    res.end(buffer);
  }),
);

export default router;
