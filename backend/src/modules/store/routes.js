import { requireAnyRole as __anyRole } from "../../middleware/auth.js";
import { Router } from "express";
import { authenticate, requirePermission } from "../../middleware/auth.js";
import { idempotent } from "../../middleware/idempotency.js";
import { asyncHandler, ok, created } from "../../utils/http.js";
import { badRequest } from "../../utils/errors.js";
import si from "../../services/storeIssueService.js";
import smq from "../../services/storeMaterialQueue.js";
import sx from "../../services/stockIngest.js";
import fgs from "../../services/finishedGoods.js";
import fifo from "../../services/fifo.js";
import { upload } from "../../middleware/upload.js";
import ge from "../../services/gateEntryService.js";
import smr from "../../services/storeRequisition.js";

/**
 * The store's own documents.
 *
 * Everything the warehouse does that is not part of the order → production →
 * store → purchase chain: material drawn for upkeep, material leaving on a gate
 * pass, and material arriving at the gate.
 *
 * These lived on the workflow router while they were being built, which was
 * convenient and wrong. The workflow module exists for the cross-department
 * chain — documents that no single desk owns. These are owned squarely by the
 * store, and filing them under a router named for something else means the next
 * person looking for the gate register does not find it.
 *
 * Reads are open to the neighbouring desks that legitimately need them —
 * maintenance wants to see what was drawn against a machine, purchasing wants to
 * see whether a delivery arrived. Writes stay with the store.
 */

const router = Router();
router.use(authenticate);

const reader = requirePermission(
  "inventory.read",
  "purchase.read",
  "production.read",
  "maintenance.read",
  "dispatch.read",
);
const keeper = (...extra) =>
  requirePermission("inventory.create", "inventory.update", ...extra);

/* ========================================================================== *
 * Material against work orders
 *
 * Everything needed to issue against a BOM already existed on the workflow
 * router — the check, the issue, the requisition for the shortfall. What did
 * not exist was a way for a storekeeper to find it: the material screen hangs
 * off a work order, work orders live in Production, and the Store module's
 * navigation had no route into any of it.
 *
 * These two endpoints are the front door. They deliberately do not duplicate
 * the issue logic — issuing still goes to /api/workflow/work-orders/:id/
 * issue-material, which is where it belongs and where it is already correct.
 * This answers the prior question the store actually arrives with: which work
 * orders are waiting on me.
 * ========================================================================== */

router.get(
  "/material-queue",
  reader,
  asyncHandler(async (req, res) => {
    const rows = await smq.listMaterialQueue({
      stage: req.query.stage,
      materialStatus: req.query.materialStatus,
      includeEngineering: req.query.includeEngineering === "true",
      search: req.query.search || req.query.q,
      /* Live re-reads free stock per component. Off by default: the queue is
         read far more often than it is acted on, and the stored snapshot is
         enough to decide which row to open. */
      live: req.query.live === "true",
      limit: req.query.limit,
    });
    ok(res, rows, { count: rows.length });
  }),
);

router.get(
  "/material-queue/summary",
  reader,
  asyncHandler(async (req, res) => ok(res, await smq.materialQueueSummary())),
);

/* ========================================================================== *
 * Batches, FIFO and what the stock is worth
 *
 * Balances were always per batch; nothing showed them and nothing drew from
 * them in order. These are the three questions a storekeeper and a plant head
 * actually ask of batch tracking.
 * ========================================================================== */

/** The batches of an item here, oldest first — the order an issue will take them. */
router.get(
  "/batches/:item",
  reader,
  asyncHandler(async (req, res) => {
    if (!req.query.warehouse) throw badRequest("Name the warehouse.");
    const rows = await fifo.batchesFor(req.params.item, req.query.warehouse, {
      includeEmpty: req.query.includeEmpty === "true",
    });
    ok(res, rows, { count: rows.length });
  }),
);

/**
 * What an issue would draw, before it draws it.
 *
 * "37 from B-1041 at 98 and 13 from B-1102 at 104" is worth seeing before you
 * agree to it, and it is the same plan the posting will use — not an estimate
 * of it.
 */
router.get(
  "/issue-plan/:item",
  reader,
  asyncHandler(async (req, res) => {
    if (!req.query.warehouse) throw badRequest("Name the warehouse.");
    ok(res, await fifo.planIssue({
      item: req.params.item,
      warehouse: req.query.warehouse,
      quantity: Number(req.query.quantity) || 1,
      preferBatch: req.query.batchNo,
    }));
  }),
);

/** Stock value, batch by batch — the month-end number an average cannot give. */
router.get(
  "/stock-value",
  reader,
  asyncHandler(async (req, res) =>
    ok(res, await fifo.stockValue({ item: req.query.item, warehouse: req.query.warehouse }))),
);

/* ========================================================================== *
 * Finished goods
 *
 * Finished goods is a place, not a kind of item. Work order output lands in
 * quarantine; a final inspection is what releases it into the store dispatch
 * and invoicing can reach.
 *
 * The release is deliberately a decision somebody makes rather than something
 * that fires automatically when an inspection passes. Stock that can be sold
 * should cross that line because a person put their name to it, and an
 * inspection can be amended or superseded afterwards — auto-releasing on the
 * first FINAL record would leave a correction with no way to pull the goods
 * back.
 * ========================================================================== */

router.get(
  "/finished-goods/pending",
  reader,
  asyncHandler(async (req, res) => {
    const rows = await smq.listMaterialQueue({ stage: "IN_PRODUCTION,COMPLETED", limit: 100 });
    const out = [];
    for (const wo of rows) {
      const status = await fgs.quarantineStatus(wo._id);
      if (status.inQuarantine > 0 || status.releasableQty > 0) out.push({ ...wo, fg: status });
    }
    ok(res, out, { count: out.length });
  }),
);

/* FG stock explained: what production made vs what came in some other way. */
router.get(
  "/finished-goods/reconciliation",
  reader,
  asyncHandler(async (req, res) => ok(res, await fgs.fgReconciliation({ plant: req.query.plant || undefined }))),
);

router.get(
  "/finished-goods/:workOrder",
  reader,
  asyncHandler(async (req, res) => ok(res, await fgs.quarantineStatus(req.params.workOrder))),
);

/*
 * `inventory.post`, not `inventory.update`. This writes a matched pair of
 * ledger rows, and the ledger is the one thing here that cannot be edited
 * afterwards.
 */
router.post(
  "/finished-goods/:workOrder/release",
  requirePermission("inventory.post"),
  idempotent,
  asyncHandler(async (req, res) =>
    created(res, await fgs.releaseToFinishedGoods({
      workOrder: req.params.workOrder,
      quantity: req.body.quantity,
      batchNo: req.body.batchNo,
      remarks: req.body.remarks,
      actor: req.user,
    })),
  ),
);

/* ========================================================================== *
 * Stock on hand — out to a spreadsheet and back
 *
 * Three operations that look alike and are not. Export and item import are
 * routine. Opening stock is not: it asserts what was in the racks on day one,
 * every valuation afterwards is built on it, and posting it twice doubles the
 * stock. So it needs `inventory.post` — the same permission as any other
 * ledger-moving action — while the item import needs only `inventory.create`.
 *
 * Every import is preview-then-commit. The preview writes nothing and returns
 * what each row would do; the commit re-parses the same file and applies it.
 * Re-parsing rather than trusting a preview token means the file the operator
 * approved is the file that gets posted, with no server-side basket to expire.
 * ========================================================================== */

router.get(
  "/stock/export",
  reader,
  /* Item master and opening balances through Excel: admins and management only (STOCK_IO_ROLES). */
  __anyRole(...String(process.env.STOCK_IO_ROLES || "ADMIN,MANAGEMENT").split(",").map((r) => r.trim()).filter(Boolean)),
  asyncHandler(async (req, res) => {
    const { buffer, rowCount } = await sx.exportStock({
      warehouse: req.query.warehouse,
      itemType: req.query.itemType,
      includeZero: req.query.includeZero === "true",
    });

    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="stock-on-hand-${stamp}.xlsx"`);
    res.setHeader("Content-Length", buffer.length);
    res.setHeader("X-Row-Count", String(rowCount));
    res.end(buffer);
  }),
);

const sheetUpload = upload.single("file");

/** Rejects a missing or non-spreadsheet upload before any parsing is attempted. */
const requireSheet = (req, res, next) => {
  if (!req.file?.buffer) {
    return next(badRequest("Attach the spreadsheet as `file`."));
  }
  if (!/\.(xlsx|xlsm|xls|csv)$/i.test(req.file.originalname || "")) {
    return next(badRequest(`"${req.file.originalname}" is not a spreadsheet. Save it as .xlsx and try again.`));
  }
  next();
};

router.post(
  "/stock/import/items/preview",
  keeper(),
  /* Item master and opening balances through Excel: admins and management only (STOCK_IO_ROLES). */
  __anyRole(...String(process.env.STOCK_IO_ROLES || "ADMIN,MANAGEMENT").split(",").map((r) => r.trim()).filter(Boolean)),
  sheetUpload,
  requireSheet,
  asyncHandler(async (req, res) =>
    ok(res, await sx.previewItems({
      buffer: req.file.buffer,
      sheet: req.body.sheet,
      defaultType: req.body.defaultType || "RAW",
      mapping: req.body.mapping,
      /* The Product Master's import: rows become products, not stock items. */
      asProducts: String(req.body.asProducts) === "true",
      productStatus: req.body.productStatus,
    })),
  ),
);

router.post(
  "/stock/import/items",
  keeper(),
  /* Item master and opening balances through Excel: admins and management only (STOCK_IO_ROLES). */
  __anyRole(...String(process.env.STOCK_IO_ROLES || "ADMIN,MANAGEMENT").split(",").map((r) => r.trim()).filter(Boolean)),
  sheetUpload,
  requireSheet,
  idempotent,
  asyncHandler(async (req, res) =>
    created(res, await sx.commitItems({
      buffer: req.file.buffer,
      sheet: req.body.sheet,
      defaultType: req.body.defaultType || "RAW",
      mapping: req.body.mapping,
      /* The Product Master's import: rows become products, not stock items. */
      asProducts: String(req.body.asProducts) === "true",
      productStatus: req.body.productStatus,
      rows: req.body.rows ? JSON.parse(req.body.rows) : undefined,
      sourceFilename: req.file.originalname,
      actor: req.user,
    })),
  ),
);

router.post(
  "/stock/import/opening/preview",
  keeper(),
  /* Item master and opening balances through Excel: admins and management only (STOCK_IO_ROLES). */
  __anyRole(...String(process.env.STOCK_IO_ROLES || "ADMIN,MANAGEMENT").split(",").map((r) => r.trim()).filter(Boolean)),
  sheetUpload,
  requireSheet,
  asyncHandler(async (req, res) =>
    ok(res, await sx.previewOpeningStock({
      buffer: req.file.buffer,
      sheet: req.body.sheet,
      warehouse: req.body.warehouse,
      mapping: req.body.mapping,
    })),
  ),
);

/*
 * Posting the opening balance. `inventory.post` rather than `inventory.update`:
 * this writes ledger rows, and the ledger is the one thing in the system that
 * cannot be edited afterwards.
 */
router.post(
  "/stock/import/opening",
  requirePermission("inventory.post"),
  /* Item master and opening balances through Excel: admins and management only (STOCK_IO_ROLES). */
  __anyRole(...String(process.env.STOCK_IO_ROLES || "ADMIN,MANAGEMENT").split(",").map((r) => r.trim()).filter(Boolean)),
  sheetUpload,
  requireSheet,
  idempotent,
  asyncHandler(async (req, res) =>
    created(res, await sx.commitOpeningStock({
      buffer: req.file.buffer,
      sheet: req.body.sheet,
      warehouse: req.body.warehouse,
      mapping: req.body.mapping,
      rows: req.body.rows ? JSON.parse(req.body.rows) : undefined,
      asOf: req.body.asOf,
      sourceFilename: req.file.originalname,
      /* Only ever true because somebody typed it into this request. */
      force: String(req.body.force) === "true",
      actor: req.user,
    })),
  ),
);

/* ========================================================================== *
 * Store issues with no BOM behind them
 *
 * The BOM path above covers everything consumed making something. These cover
 * everything else the store moves: a bearing drawn for a breakdown, a fixture
 * out for plating, scrap sold off the yard.
 *
 * All three approve before they post. These are precisely the movements that go
 * unnoticed — a BOM issue is reconciled against production output, a consumable
 * drawn "for maintenance" is reconciled against nothing at all — so the approval
 * gate is the only check there is.
 * ========================================================================== */

/* ------------------------------ MRO issues ------------------------------- */

router.get(
  "/mro-issues",
  reader,
  asyncHandler(async (req, res) => {
    const rows = await si.listMroIssues({
      status: req.query.status,
      purpose: req.query.purpose,
      machine: req.query.machine,
      search: req.query.search || req.query.q,
      limit: req.query.limit,
    });
    ok(res, rows, { count: rows.length });
  }),
);

router.get(
  "/mro-issues/:id",
  reader,
  asyncHandler(async (req, res) => {
    ok(res, await si.getMroIssue(req.params.id));
  }),
);

router.post(
  "/mro-issues",
  requirePermission("inventory.create", "inventory.update"),
  asyncHandler(async (req, res) => {
    created(
      res,
      await si.createMroIssue({ payload: req.body, actor: req.user }),
    );
  }),
);

router.post(
  "/mro-issues/:id/submit",
  requirePermission("inventory.create", "inventory.update"),
  asyncHandler(async (req, res) => {
    const out = await si.submitMroIssue({ id: req.params.id, actor: req.user });
    ok(res, out.mroIssue, { approvalRequired: out.approvalRequired });
  }),
);

router.post(
  "/mro-issues/:id/decision",
  requirePermission("inventory.approve", "approvals.approve"),
  asyncHandler(async (req, res) => {
    if (!req.body?.action)
      throw badRequest(
        "Say what you are doing: approve, reject or request-changes.",
      );
    const out = await si.decideMroIssue({
      id: req.params.id,
      action: req.body.action,
      comment: req.body.comment,
      actor: req.user,
    });
    ok(res, out.mroIssue, { approvalStatus: out.approvalStatus });
  }),
);

router.post(
  "/mro-issues/:id/post",
  requirePermission("inventory.post"),
  idempotent,
  asyncHandler(async (req, res) => {
    ok(res, await si.postMroIssue({ id: req.params.id, actor: req.user }));
  }),
);

/* ------------------------------ Gate passes ------------------------------ */

router.get(
  "/gate-passes",
  reader,
  asyncHandler(async (req, res) => {
    const rows = await si.listGatePasses({
      type: req.query.type,
      status: req.query.status,
      returnStatus: req.query.returnStatus,
      overdue: req.query.overdue,
      search: req.query.search || req.query.q,
      limit: req.query.limit,
    });
    ok(res, rows, {
      count: rows.length,
      overdue: rows.filter((r) => r.isOverdue).length,
    });
  }),
);

/** Overdue returns: every RGP still out, how late, what is pending, reminders and escalations. Store and Accounts. */
router.get(
  "/gate-passes/overdue-dashboard",
  requirePermission("inventory.read", "accounts.read"),
  asyncHandler(async (req, res) => {
    const { overdueDashboard } = await import("../../services/gatePassReminders.js");
    ok(res, await overdueDashboard({ q: req.query.q }));
  }),
);

/** Return due-date defaults and reminder intervals. Read by Store and Accounts; changed by the store manager or Setup. */
router.get(
  "/gate-passes/reminder-settings",
  requirePermission("inventory.read", "accounts.read"),
  asyncHandler(async (req, res) => {
    const { settingsView } = await import("../../services/gatePassReminders.js");
    ok(res, await settingsView());
  }),
);
router.put(
  "/gate-passes/reminder-settings",
  requirePermission("inventory.approve", "admin.update"),
  asyncHandler(async (req, res) => {
    const { saveSettings } = await import("../../services/gatePassReminders.js");
    ok(res, await saveSettings({ value: req.body?.settings || {}, reason: req.body?.reason, actor: req.user }));
  }),
);

router.get(
  "/gate-passes/:id",
  reader,
  asyncHandler(async (req, res) => {
    ok(res, await si.getGatePass(req.params.id));
  }),
);

/*
 * Sales raises gate passes too, and that is why `sales.create` is here.
 *
 * A panel goes out to site for a trial, an instrument goes out for calibration
 * at a customer's insistence, a free replacement is sent — Sales knows about
 * all of these first and the store does not. Raising is not authorising:
 * everything a sales user raises still has to be released by the store and then
 * approved by whoever the approval policy names, and the approval engine
 * already refuses a decision from the person who submitted it.
 */
router.post(
  "/gate-passes",
  requirePermission("inventory.create", "inventory.update", "sales.create"),
  idempotent,
  asyncHandler(async (req, res) => {
    created(
      res,
      await si.createGatePass({ payload: req.body, actor: req.user }),
    );
  }),
);

router.post(
  "/gate-passes/:id/submit",
  requirePermission("inventory.create", "inventory.update", "sales.create"),
  asyncHandler(async (req, res) => {
    const out = await si.submitGatePass({ id: req.params.id, actor: req.user });
    ok(res, out.gatePass, { approvalRequired: out.approvalRequired });
  }),
);

/*
 * The store releases the material. Nothing is approved before this.
 *
 * `inventory.post` rather than `inventory.update`: releasing is a statement
 * about physical stock made by someone standing at the racks, and it is the
 * same right that lets a person move material out at posting.
 */
router.post(
  "/gate-passes/:id/release",
  requirePermission("inventory.post"),
  idempotent,
  asyncHandler(async (req, res) => {
    ok(
      res,
      await si.releaseGatePass({
        id: req.params.id,
        note: req.body?.note,
        actor: req.user,
      }),
    );
  }),
);

router.post(
  "/gate-passes/:id/decision",
  requirePermission("inventory.approve", "approvals.approve"),
  asyncHandler(async (req, res) => {
    if (!req.body?.action)
      throw badRequest(
        "Say what you are doing: approve, reject or request-changes.",
      );
    const out = await si.decideGatePass({
      id: req.params.id,
      action: req.body.action,
      comment: req.body.comment,
      actor: req.user,
    });
    ok(res, out.gatePass, { approvalStatus: out.approvalStatus });
  }),
);

/** Material physically leaves. */
router.post(
  "/gate-passes/:id/post",
  requirePermission("inventory.post"),
  idempotent,
  asyncHandler(async (req, res) => {
    ok(res, await si.postGatePass({ id: req.params.id, actor: req.user }));
  }),
);

/** Material comes back against an RGP. Additive — partial returns are the norm. */
router.post(
  "/gate-passes/:id/return",
  /* Sales sent the fixture out and Sales is who the customer hands it back to,
     so `sales.update` receives it. The return still posts through the same
     ledger path as a store-recorded one; only who may type it in widens. */
  requirePermission("inventory.post", "sales.update"),
  idempotent,
  asyncHandler(async (req, res) => {
    ok(
      res,
      await si.receiveGatePassReturn({
        id: req.params.id,
        lines: req.body?.lines,
        documentNo: req.body?.documentNo,
        remarks: req.body?.remarks,
        requestKey: req.body?.requestKey || req.headers["idempotency-key"],
        actor: req.user,
      }),
    );
  }),
);

/**
 * Cancels a pass. Before posting: nothing moved. Posted but still inside the gate: the outward
 * movement is reversed batch for batch — that reversal moves stock, so it takes inventory.cancel.
 */
router.post(
  "/gate-passes/:id/cancel",
  requirePermission("inventory.update", "inventory.cancel"),
  idempotent,
  asyncHandler(async (req, res) => {
    const gp = await si.getGatePass(req.params.id);
    if (gp.status === "POSTED" && !req.user?.permissionSet?.has?.("inventory.cancel"))
      throw Object.assign(new Error(`${gp.number} is posted — cancelling it reverses the stock movement, which needs the store manager (inventory.cancel).`), { status: 403, statusCode: 403, expose: true, code: "FORBIDDEN" });
    ok(res, await si.cancelGatePass({ id: req.params.id, reason: req.body?.reason, actor: req.user }));
  }),
);

/** Moves the expected return date, agreed with the party. Reminders restart from the new date. */
router.post(
  "/gate-passes/:id/return-date",
  requirePermission("inventory.update"),
  asyncHandler(async (req, res) => {
    ok(res, await si.extendReturnDate({ id: req.params.id, expectedReturnDate: req.body?.expectedReturnDate, reason: req.body?.reason, actor: req.user }));
  }),
);

/** Reminders, returns and closing of one pass — its escalation history. */
router.get(
  "/gate-passes/:id/history",
  requirePermission("inventory.read", "accounts.read"),
  asyncHandler(async (req, res) => {
    const { passHistory } = await import("../../services/gatePassReminders.js");
    ok(res, await passHistory(req.params.id));
  }),
);

/** Sends an overdue reminder now (at most one an hour per pass). */
router.post(
  "/gate-passes/:id/remind",
  requirePermission("inventory.update", "accounts.update"),
  asyncHandler(async (req, res) => {
    const { remindNow } = await import("../../services/gatePassReminders.js");
    ok(res, await remindNow({ id: req.params.id, note: req.body?.note, actor: req.user }));
  }),
);

/** Gives up on an RGP that is not coming back. Needs a reason. */
router.post(
  "/gate-passes/:id/write-off",
  /* `admin.update` was accepted here too. ADMIN holds `*`, which expands to
     inventory.approve, so it granted an administrator nothing — and granted a
     write-off to anyone given admin.update for user maintenance. */
  requirePermission("inventory.approve"),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await si.writeOffGatePass({
        id: req.params.id,
        reason: req.body?.reason,
        actor: req.user,
      }),
    );
  }),
);

/* ========================================================================== *
 * Inward gate entry
 *
 * A vehicle arrives against a purchase order. This records that it arrived and
 * what its paperwork claimed; the goods receipt records what was counted. Two
 * events, two documents — which is what lets the register answer "what is on
 * site that we have not taken into stock yet".
 *
 * Nothing here writes stock. The GRN owns that.
 * ========================================================================== */

/** Approved orders still expecting material — what the gate picks from. */
router.get(
  "/gate-entries/open-orders",
  requirePermission("inventory.read", "purchase.read"),
  asyncHandler(async (req, res) => {
    const rows = await ge.openPurchaseOrders({
      supplier: req.query.supplier,
      search: req.query.search || req.query.q,
      limit: req.query.limit,
    });
    ok(res, rows, { count: rows.length });
  }),
);

router.get(
  "/gate-entries",
  reader,
  asyncHandler(async (req, res) => {
    const rows = await ge.listGateEntries({
      gateStatus: req.query.gateStatus,
      sourceType: req.query.sourceType,
      purchaseOrder: req.query.purchaseOrder,
      search: req.query.search || req.query.q,
      limit: req.query.limit,
    });
    ok(res, rows, {
      count: rows.length,
      onSite: rows.filter((r) => ["OPEN", "RECEIVED"].includes(r.gateStatus))
        .length,
    });
  }),
);

router.get(
  "/gate-entries/:id",
  reader,
  asyncHandler(async (req, res) => {
    ok(res, await ge.getGateEntry(req.params.id));
  }),
);

/**
 * Vehicle in.
 *
 * `inventory.create` only — this is typed by security, not by a storekeeper, and
 * it commits nothing. Requiring an approval here would leave a lorry at the gate
 * waiting on a manager.
 */
router.post(
  "/gate-entries",
  requirePermission("inventory.create", "inventory.update"),
  asyncHandler(async (req, res) => {
    created(
      res,
      await ge.createGateEntry({ payload: req.body, actor: req.user }),
    );
  }),
);

router.post(
  "/gate-entries/:id/material-in",
  keeper(),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await ge.markMaterialIn({
        id: req.params.id,
        warehouse: req.body?.warehouse,
        actor: req.user,
      }),
    );
  }),
);

/** Raises the GRN, pre-filled with what the supplier's paperwork claimed — the store's (round 66). */
router.post(
  "/gate-entries/:id/grn",
  requirePermission("inventory.create", "inventory.update"),
  idempotent,
  asyncHandler(async (req, res) => {
    const out = await ge.createGrnFromEntry({
      id: req.params.id,
      warehouse: req.body?.warehouse,
      lines: req.body?.lines,
      actor: req.user,
    });
    created(res, out.grn, {
      gateEntry: out.gateEntry.number,
      gateStatus: out.gateEntry.gateStatus,
    });
  }),
);

router.post(
  "/gate-entries/:id/turn-away",
  keeper("purchase.update"),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await ge.turnAway({
        id: req.params.id,
        reason: req.body?.reason,
        actor: req.user,
      }),
    );
  }),
);

router.post(
  "/gate-entries/:id/vehicle-out",
  keeper(),
  asyncHandler(async (req, res) => {
    ok(res, await ge.recordVehicleOut({ id: req.params.id, actor: req.user }));
  }),
);

/* ========================================================================== *
 * Store Material Requisitions (production → store) and the shortage list
 * ========================================================================== */

const smrReader = requirePermission("inventory.read", "production.read");
const smrCreate = requirePermission("production.create", "inventory.create");

router.get("/requisitions", smrReader, asyncHandler(async (req, res) =>
  ok(res, await smr.listRequisitions({ status: req.query.status, workOrder: req.query.workOrder, search: req.query.search, limit: req.query.limit }))));
/* Work orders material can be requested for (BOM attached, not finished) — for the picker. */
router.get("/requisitions/work-orders", smrReader, asyncHandler(async (req, res) =>
  ok(res, await smr.requestableWorkOrders({ search: req.query.search, limit: req.query.limit }))));
router.get("/requisitions/work-orders/:id/lines", smrReader, asyncHandler(async (req, res) => ok(res, await smr.workOrderBomLines(req.params.id))));
router.get("/requisitions/:id", smrReader, asyncHandler(async (req, res) => ok(res, await smr.getRequisition(req.params.id))));
router.post("/requisitions", smrCreate, idempotent, asyncHandler(async (req, res) =>
  created(res, await smr.createRequisition({ ...req.body, workOrderId: req.body?.workOrder || undefined, actor: req.user }))));
router.post("/requisitions/:id/submit", smrCreate, asyncHandler(async (req, res) => {
  const out = await smr.submitRequisition({ id: req.params.id, actor: req.user });
  ok(res, out.doc, { approvalRequired: out.required });
}));
router.post("/requisitions/:id/decision", requirePermission("inventory.approve"), asyncHandler(async (req, res) => {
  const out = await smr.decideRequisition({ id: req.params.id, action: req.body?.action, comment: req.body?.comment, actor: req.user });
  ok(res, out.doc, { approvalStatus: out.request.status });
}));
router.post("/requisitions/:id/issue", requirePermission("inventory.post"), idempotent, asyncHandler(async (req, res) =>
  ok(res, await smr.issueAgainst({ id: req.params.id, lines: req.body?.lines, warehouse: req.body?.warehouse, overrideReason: req.body?.overrideReason, actor: req.user }))));
/* Short of stock: order what is missing, once (a repeat finds nothing left to order). */
router.post("/requisitions/:id/purchase-requisition", requirePermission("inventory.create", "inventory.update"), asyncHandler(async (req, res) =>
  created(res, await smr.raisePrForShortfall({ id: req.params.id, send: req.body?.send === true, assignTo: req.body?.assignTo, note: req.body?.note, actor: req.user }))));
router.post("/requisitions/:id/cancel", requirePermission("production.cancel", "inventory.cancel"), asyncHandler(async (req, res) =>
  ok(res, await smr.cancelRequisition({ id: req.params.id, reason: req.body?.reason, actor: req.user }))));

/* Every open work order's BOM against stock; PRs straight from the shortfalls. */
router.get("/shortages", requirePermission("inventory.read", "purchase.read", "production.read"), asyncHandler(async (req, res) =>
  ok(res, await smr.shortageList({ search: req.query.search, onlyShort: req.query.all !== "true", limit: req.query.limit }))));
router.post("/shortages/requisitions", requirePermission("inventory.create", "inventory.update"), asyncHandler(async (req, res) =>
  ok(res, await smr.raisePrsFromShortages({ workOrderIds: req.body?.workOrderIds, send: req.body?.send === true, assignTo: req.body?.assignTo, note: req.body?.note, actor: req.user }))));

export default router;
