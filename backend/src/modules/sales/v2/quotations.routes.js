import { Router } from "express";
import mongoose from "mongoose";
import { CustomerResponse } from "../../../models/salesCrm.js";
import qs from "../../../services/quotationService.js";
import {
  describeMerge,
  applyAnnexureOrder,
  buildQuotationPdf,
} from "../../../services/annexureService.js";
import { createFromQuotation } from "../../../services/proformaService.js";
import { pageList, resolveSelection } from "../../../services/quotationPages.js";
import { redactPanelsFor } from "../../../services/quotationPanels.js";
import { readCostWorkbook } from "../../../services/costSheet/importWorkbook.js";
import multer from "multer";
import { punchFromQuotation } from "../../../services/orderService.js";
import qo from "../../../services/quotationOrders.js";
import { idempotent } from "../../../middleware/idempotency.js";
import { hasSalesPermission } from "../../../config/salesPermissions.js";
import { emailHistory } from "../../../services/salesEmail.js";
import { audit } from "../../../services/salesAudit.js";
import { toCsv } from "../../../services/salesExport.js";
import fileService from "../../../services/salesFiles.js";
import {
  can,
  load,
  asyncRoute,
  buildQuery,
  paginate,
  softDelete,
  inTransaction,
  ok,
  created,
  badRequest,
  conflict,
} from "./guards.js";
import {
  ensureRooted,
  revisionState,
  assertCurrentRevision,
  chainIdOf,
} from "../../../services/quotationChain.js";

/**
 * Quotations.
 *
 * No approval endpoints: sales creates, revises and sends under RBAC alone. What replaces
 * that control is immutability — a revision freezes on send or on acceptance — and a
 * complete record of what changed between versions.
 *
 * Revision currency is decided by ../../../services/quotationChain.js and nowhere else. Routes that only the
 * current revision may take call assertCurrentRevision before touching the service, so the
 * refusal names the revision the user should be on instead of failing deeper down with a
 * message that cannot.
 */

const router = Router();
const Quotation = () => mongoose.model("Quotation");

const DETAIL_POPULATE = [
  {
    path: "customer",
    select:
      "name code gstin email phone billingAddress shippingAddress city state",
  },
  { path: "lead", select: "number title companyName stage" },
  { path: "owner", select: "name email phone" },
  { path: "lines.item", select: "sku name hsnSac" },
  { path: "lines.uom", select: "code name" },
  { path: "createdBy", select: "name" },
  { path: "lockedBy", select: "name" },
  {
    path: "salesOrder",
    select: "number status handoffStatus dispatchStatus invoiceStatus",
  },
];

/* ------------------------------------------------------------------ *
 * List and read
 * ------------------------------------------------------------------ */

router.get(
  "/",
  can("sales.quotation.view"),
  asyncRoute(async (req, res) => {
    const spec = buildQuery(req, {
      searchable: ["number", "customerPoNumber", "notes"],
      allowed: [
        "customer",
        "lead",
        "status",
        "customerDecision",
        "owner",
        "rootQuotation",
      ],
      scopeField: "owner",
      defaultSort: "-createdAt",
      dateField: "date",
    });

    /*
     * One row per negotiation by default, not one per revision.
     *
     * `$ne: false` rather than `true`: a document written before the flag existed has it
     * absent, and an equality match would hide it from the list entirely. Absent means "never
     * revised", which is exactly the row a user expects to see.
     */
    if (req.query.allRevisions !== "true" && !req.query.rootQuotation) {
      spec.query.isLatestRevision = { $ne: false };
    }
    if (req.query.expiringInDays) {
      spec.query.validUntil = {
        $lte: new Date(Date.now() + Number(req.query.expiringInDays) * 864e5),
        $gte: new Date(),
      };
      spec.query.customerDecision = "PENDING";
    }

    const result = await paginate(
      Quotation(),
      spec,
      [
        { path: "customer", select: "name code" },
        { path: "lead", select: "number companyName" },
        { path: "owner", select: "name" },
      ],
      "-lines -terms -statusHistory -revisionDiff",
    );

    ok(res, result.data, result.meta);
  }),
);

/** CSV of the current filter, so a manager can take the pipeline into a meeting. */
router.get(
  "/export",
  can("sales.quotation.export"),
  asyncRoute(async (req, res) => {
    const spec = buildQuery(req, {
      searchable: ["number", "customerPoNumber"],
      allowed: ["customer", "lead", "status", "customerDecision", "owner"],
      scopeField: "owner",
      defaultSort: "-date",
      dateField: "date",
    });
    spec.limit = 5000;
    spec.skip = 0;

    const rows = await Quotation()
      .find(spec.query)
      .sort(spec.sort)
      .limit(spec.limit)
      .populate("customer", "name")
      .populate("lead", "number")
      .populate("owner", "name")
      .lean();

    const csv = toCsv(rows, [
      ["number", "Number"],
      ["revisionNo", "Rev"],
      ["date", "Date"],
      ["customer.name", "Customer"],
      ["lead.number", "Lead"],
      ["status", "Status"],
      ["customerDecision", "Customer decision"],
      ["grandTotal", "Total"],
      ["currency", "Currency"],
      ["validUntil", "Valid until"],
      ["sentAt", "Sent"],
      ["owner.name", "Owner"],
    ]);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="quotations-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    res.send(csv);
  }),
);

/**
 * Detail.
 *
 * isLatestRevision is recomputed from the chain before the document goes out, so the screen
 * never renders an action the response endpoint would refuse. The stored flag is left as the
 * hint it is; what the client receives is derived.
 *
 * An unrooted document is healed here as well as by the backfill script. A write inside a
 * GET is unusual and worth justifying: it fires at most once per document, it is idempotent,
 * and until it happens the document cannot be sent, accepted or revised at all.
 */
router.get(
  "/:id",
  can("sales.quotation.view"),
  load("Quotation", { populate: DETAIL_POPULATE }),
  asyncRoute(async (req, res) => {
    await ensureRooted(req.doc);

    const [state, emails, responses] = await Promise.all([
      revisionState(req.doc),
      emailHistory("Quotation", req.doc._id),
      CustomerResponse.find({ rootQuotation: chainIdOf(req.doc) })
        .sort({ createdAt: -1 })
        .populate("recordedBy", "name")
        .lean(),
    ]);

    const quotation = redactPanelsFor(req.user, req.doc.toObject({ virtuals: true }), hasSalesPermission);
    quotation.isLatestRevision = state.isCurrent;
    quotation.supersededBy = state.isCurrent ? null : state.currentId;

    /*
     * Persist a corrected flag rather than only reporting it. Leaving the stored value wrong
     * means every list query and every other consumer keeps reading the stale answer.
     */
    if (Boolean(req.doc.isLatestRevision) !== state.isCurrent) {
      await Quotation().updateOne(
        { _id: req.doc._id },
        state.isCurrent
          ? { $set: { isLatestRevision: true }, $unset: { supersededBy: "" } }
          : {
              $set: { isLatestRevision: false, supersededBy: state.currentId },
            },
      );
    }

    /* Part orders: per line quoted / ordered / balance, and where an order would deliver to. */
    const [ordering, delivery] = await Promise.all([
      qo.loadPosition(req.doc.toObject()),
      orderDeliveryDefault(req.doc),
    ]);

    ok(res, {
      quotation,
      revisions: state.chain,
      emails,
      responses,
      annexures: describeMerge(req.doc),
      editable: qs.isEditable(req.doc) && state.isCurrent,
      ordering,
      delivery,
    });
  }),
);

router.get(
  "/:id/revisions",
  can("sales.revision.view"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const state = await revisionState(req.doc);
    ok(res, state.chain);
  }),
);

/* ------------------------------------------------------------------ *
 * Create, update, duplicate, revise
 * ------------------------------------------------------------------ */

router.post(
  "/",
  can("sales.quotation.create"),
  idempotent,
  asyncRoute(async (req, res) => {
    const doc = await inTransaction(async (session) => {
      const quote = await qs.createQuotation({
        payload: req.body,
        actor: req.user,
        session,
      });
      // A new quotation is the root of its own chain. Without this it has no chain at all.
      await ensureRooted(quote, session);
      return quote;
    });
    created(res, doc);
  }),
);

router.patch(
  "/:id",
  can("sales.quotation.edit"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    await assertCurrentRevision(req.doc, "edit");
    const doc = await inTransaction((session) =>
      qs.updateQuotation({
        quote: req.doc,
        payload: req.body,
        actor: req.user,
        session,
      }),
    );
    ok(res, doc);
  }),
);

/**
 * Reads the costing department's panel workbook into cost sheets for a quotation line — the same
 * importer as the costing desk, with the workbook's errors listed. Any arrangement of the sheet is
 * read: headings are recognised by what they say, wherever they are (round 104).
 * Nothing is saved: the salesperson picks a sheet and it is priced when the quotation is saved.
 */
const workbookUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } }).single("file");
router.post(
  "/panel-sheet/import",
  can("sales.quotation.create", "sales.quotation.edit"),
  (req, res, next) => workbookUpload(req, res, (err) => (err ? next(badRequest(err.code === "LIMIT_FILE_SIZE" ? "The workbook is larger than 15 MB." : err.message)) : next())),
  asyncRoute(async (req, res) => {
    if (!req.file) throw badRequest("Attach the costing workbook (.xlsx).");
    const out = readCostWorkbook(req.file.buffer, req.file.originalname);
    ok(res, {
      fileName: out.fileName,
      /* Which sheets were not read, and why (round 104). */
      skipped: out.skipped,
      panels: out.panels.map((p) => ({ sheetName: p.sheetName, title: p.title, sheet: p.sheet, pricing: p.pricing, workbook: p.workbook, recalculated: p.recalculated, differences: p.differences, notes: p.notes, layout: p.layout })),
    });
  }),
);

/** A separate quotation on the same lead — its own number, revisions and acceptance. */
router.post(
  "/:id/duplicate",
  can("sales.quotation.duplicate"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const doc = await inTransaction(async (session) => {
      const copy = await qs.duplicateQuotation({
        source: req.doc,
        payload: req.body || {},
        actor: req.user,
        session,
      });
      // A duplicate starts a NEW chain — it must root itself, not inherit the source's root.
      copy.rootQuotation = null;
      await ensureRooted(copy, session);
      return copy;
    });
    created(res, doc);
  }),
);

/** The only supported way to change a quotation that has been sent or accepted. */
router.post(
  "/:id/revise",
  can("sales.quotation.revise"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const { reason, requestedBy, changes } = req.body;
    if (!reason)
      throw badRequest(
        "Give a reason for the revision — it appears on the timeline and in the revision history.",
      );

    await ensureRooted(req.doc);
    await assertCurrentRevision(req.doc, "revise");

    const revision = await inTransaction(async (session) => {
      const child = await qs.createRevision({
        source: req.doc,
        reason,
        requestedBy,
        changes,
        actor: req.user,
        session,
      });

      /*
       * The child inherits the parent's chain, and the parent stops being current. Both halves
       * are asserted here because a revise that writes one and not the other is what produced
       * the original defect — a parent still claiming to be current beside a child that also
       * claims it.
       */
      if (!child.rootQuotation) {
        child.rootQuotation = chainIdOf(req.doc);
        await Quotation()
          .updateOne(
            { _id: child._id },
            {
              $set: {
                rootQuotation: child.rootQuotation,
                isLatestRevision: true,
              },
            },
          )
          .session(session || null);
      }

      await Quotation()
        .updateOne(
          { _id: req.doc._id },
          { $set: { isLatestRevision: false, supersededBy: child._id } },
        )
        .session(session || null);

      return child;
    });

    created(res, revision);
  }),
);

/* ------------------------------------------------------------------ *
 * Annexures
 * ------------------------------------------------------------------ */

/** What the merge will produce, before anything is generated. */
router.get(
  "/:id/annexures",
  can("sales.annexure.view"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    ok(res, describeMerge(req.doc));
  }),
);

/**
 * Reorders annexures. The order is the order they appear in the merged PDF, so this is a
 * commercial decision — the general arrangement before the detail sheets — not a preference.
 */
router.post(
  "/:id/annexures/order",
  can("sales.annexure.edit"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const { order } = req.body;
    if (!Array.isArray(order))
      throw badRequest("Send the attachment ids in the order you want them.");
    if (req.doc.isLocked)
      throw conflict(
        `${req.doc.number} is locked — its annexures are part of what the customer received.`,
      );
    await assertCurrentRevision(req.doc, "reorder the annexures on");

    applyAnnexureOrder(req.doc, order);
    await req.doc.save();

    await audit({
      action: "REORDER_ANNEXURES",
      entityType: "Quotation",
      entityId: req.doc._id,
      entityNumber: req.doc.number,
      actor: req.user,
      req,
    });
    ok(res, describeMerge(req.doc));
  }),
);

/** Preview: renders the merged document without storing it or marking anything sent. */
router.get(
  "/:id/preview",
  can("sales.quotation.view"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const populated = await Quotation()
      .findById(req.doc._id)
      .populate(
        "customer",
        "name code gstin email phone billingAddress shippingAddress city state",
      )
      .populate("lines.item", "sku name hsnSac")
      .populate("lines.uom", "code name")
      .populate("owner", "name email phone designation")
      .lean();

    const { protectPdf } = await import("../../../services/pdf/protect.js");
    const built = await buildQuotationPdf({
      quotation: populated,
      watermark: req.doc.isLocked ? undefined : "PREVIEW",
      include: await chosenPages(req),
    });
    const buffer = await protectPdf(built.buffer, { kind: "QUOTATION", number: req.doc.number, plant: req.doc.plant, actor: req.user });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${String(req.doc.number).replace(/[/\\]/g, "-")}-preview.pdf"`,
    );
    res.send(buffer);
  }),
);

/* ------------------------------------------------------------------ *
 * PDF and email
 * ------------------------------------------------------------------ */

router.post(
  "/:id/pdf",
  can("sales.quotation.view"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const result = await qs.generatePdf({
      quote: req.doc,
      actor: req.user,
      force: req.body?.force,
    });
    ok(res, {
      fileId: result.fileId,
      filename: result.filename,
      regenerated: result.regenerated,
      merged: result.merged,
      skipped: result.skipped,
      pageCount: result.pageCount,
    });
  }),
);

/**
 * The pages the PDF can carry, for the download dialog: { format, pages: [{ key, title,
 * required }] }. The commercial offer is required — the server adds it whatever is asked.
 */
router.get(
  "/:id/pdf/pages",
  can("sales.quotation.view"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    ok(res, await pageList(req.doc));
  }),
);

/** The chosen pages (?pages=cover,commercials,bom:…), or null for the whole document. */
async function chosenPages(req) {
  if (req.query.pages == null || req.query.pages === "") return null;
  const { pages } = await pageList(req.doc);
  return resolveSelection(pages, req.query.pages);
}

router.get(
  "/:id/pdf",
  can("sales.quotation.view"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const include = await chosenPages(req);
    const currentLayout=req.query.layout==="current";
    const result=await qs.generatePdf({quote:req.doc,actor:req.user,include,currentLayout});
    const {protectPdf,markReformattedCopy}=await import("../../../services/pdf/protect.js");
    const raw=result.buffer||(await fileService.readBuffer(result.fileId));
    const copy=Boolean(currentLayout&&req.doc.isLocked);
    const buffer=await protectPdf(copy?await markReformattedCopy(raw):raw,
      {kind:"QUOTATION",number:req.doc.number,plant:req.doc.plant,actor:req.user,reformatted:copy});
    res.setHeader("Cache-Control","private, no-store");
    res.setHeader("X-Quotation-PDF-Source",currentLayout?"current-renderer":result.regenerated?"generated":"archive");
    res.setHeader("X-PDF-Layout-Revision",currentLayout||result.regenerated?"nemr-classic-20":"archived");

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `${req.query.download === "true" ? "attachment" : "inline"}; filename="${String(req.doc.number).replace(/[/\\]/g, "-")}${copy?"-reformatted":""}.pdf"`,
    );
    res.send(buffer);
  }),
);

/** Emailing a superseded revision would send the customer figures nobody stands behind. */
router.post(
  "/:id/send",
  can("sales.quotation.send"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    await ensureRooted(req.doc);
    await assertCurrentRevision(req.doc, "email");

    const { to, cc, bcc, subject, body, includeSeparateFiles } = req.body;
    const result = await qs.sendQuotation({
      quote: req.doc,
      to,
      cc,
      bcc,
      subject,
      body,
      includeSeparateFiles,
      actor: req.user,
    });
    ok(res, result.quote, {
      emailLog: result.emailLog._id,
      sentTo: result.emailLog.to,
      merged: result.merged,
      skipped: result.skipped,
    });
  }),
);

router.get(
  "/:id/emails",
  can("sales.email.view"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    ok(res, await emailHistory("Quotation", req.doc._id));
  }),
);

/* ------------------------------------------------------------------ *
 * Customer decision
 * ------------------------------------------------------------------ */

/**
 * Records what the customer decided.
 *
 * Acceptance is an internal act: an authenticated Sales user or administrator records that
 * the customer confirmed by phone, email or PO. The customer does not accept through the
 * emailed link, which is why the actor is always req.user and never a token holder.
 *
 * The revision guard runs here, before the service, and the document is rooted first — an
 * unrooted document used to reach the service, produce an empty chain, and be refused as
 * "superseded" when it had never been revised at all.
 */
router.post(
  "/:id/response",
  can("sales.quotation.accept", "sales.quotation.reject"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const {
      action,
      comments,
      channel = "INTERNAL",
      autoProforma = false,
    } = req.body;
    if (!["ACCEPTED", "REJECTED", "REVISION_REQUESTED"].includes(action)) {
      throw badRequest(
        "The response must be ACCEPTED, REJECTED or REVISION_REQUESTED.",
      );
    }

    await ensureRooted(req.doc);
    await assertCurrentRevision(req.doc, "record a response against");

    if (req.doc.status === "CANCELLED")
      throw conflict(`${req.doc.number} is cancelled.`);
    if (req.doc.customerDecision === "ACCEPTED" && action === "ACCEPTED") {
      throw conflict(`${req.doc.number} has already been accepted.`);
    }

    const out = await inTransaction(async (session) => {
      const result = await qs.recordCustomerResponse({
        quote: req.doc,
        action,
        channel,
        actor: req.user,
        session,
        comments,
        rejectionReason: req.body.rejectionReason,
        competitorName: req.body.competitorName,
        competitorPrice: req.body.competitorPrice,
        poNumber: req.body.poNumber,
        poDate: req.body.poDate,
        requestedChanges: req.body.requestedChanges,
        respondentName: req.body.respondentName,
        respondentEmail: req.body.respondentEmail,
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      });

      let proforma = null;
      if (action === "ACCEPTED" && autoProforma) {
        const pi = await createFromQuotation({
          quote: result.quote,
          response: result.response,
          actor: req.user,
          session,
          advancePercent: req.body.advancePercent,
        });
        proforma = pi.proforma;
      }
      return { ...result, proforma };
    });

    ok(res, out.quote, {
      response: out.response._id,
      proformaInvoice: out.proforma?._id,
      proformaNumber: out.proforma?.number,
      canPunchOrder: action === "ACCEPTED",
    });
  }),
);

/* ------------------------------------------------------------------ *
 * Conversion
 * ------------------------------------------------------------------ */

router.post(
  "/:id/proforma",
  can("sales.proforma.create"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const result = await inTransaction((session) =>
      createFromQuotation({
        quote: req.doc,
        actor: req.user,
        advancePercent: req.body?.advancePercent,
        session,
      }),
    );
    res.status(result.created ? 201 : 200).json({
      success: true,
      data: result.proforma,
      meta: { created: result.created },
    });
  }),
);

/**
 * Places an order from the quotation — the whole of it, or part (some lines, or part of a
 * line's quantity; services/quotationOrders.js keeps the balance). A quotation the customer has
 * not accepted yet is accepted here, in the same step: placing the order is what locks it.
 *
 * Body: { lines?: [{ quotationLine, quantity }], charges?, shippingAddress?, customerPoNumber?,
 *         customerPoDate?, deliveryDate?, requestKey?, confirm?, acceptance?: { channel, comments } }
 */
router.post(
  "/:id/punch-order",
  can("sales.order.punch"),
  idempotent,
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const body = req.body || {};
    if (req.doc.customerDecision !== "ACCEPTED" && !body.acceptance) {
      throw conflict(
        `${req.doc.number} has not been accepted yet — record the acceptance first.`,
      );
    }
    if (req.doc.customerDecision !== "ACCEPTED") {
      if (!hasSalesPermission(req.user, "sales.quotation.accept")) {
        throw conflict("You can place orders but not record a customer's acceptance — ask Sales to accept the quotation first.");
      }
      await ensureRooted(req.doc);
      await assertCurrentRevision(req.doc, "place an order from");
    }
    /* An order cancelled before quotations were released on cancel still holds it: free it now. */
    const { freeIfOrderCancelled } = await import("../../../services/orderService.js");
    await freeIfOrderCancelled({ quote: req.doc, actor: req.user });

    const result = await inTransaction(async (session) => {
      /* Read inside the transaction: a retried transaction must not see a half-applied acceptance. */
      let quote = await Quotation().findById(req.doc._id).session(session || null);
      if (quote.customerDecision !== "ACCEPTED") {
        const a = body.acceptance || {};
        const accepted = await qs.recordCustomerResponse({
          quote,
          action: "ACCEPTED",
          channel: ["PHONE", "EMAIL_REPLY", "INTERNAL", "PORTAL", "WHATSAPP"].includes(a.channel) ? a.channel : "INTERNAL",
          comments: a.comments || "Accepted when the order was placed",
          poNumber: body.customerPoNumber,
          poDate: body.customerPoDate,
          actor: req.user,
          session,
          ip: req.ip,
          userAgent: req.headers["user-agent"],
        });
        quote = accepted.quote;
      }
      return punchFromQuotation({ quote, payload: body, actor: req.user, session });
    });

    if (result.order?.inquiry && result.order?.quotation) await (await import('../../../services/orderInquiry.js')).ensureInquiryHandover({ order: result.order, actor: req.user });
    /* Confirming here is optional but usual: a customer who has accepted is waiting, and a
     * second click to release the same work to production adds nothing. It goes through the
     * same check as the order's own Confirm (services/orderPolicy.js) — it used to confirm
     * straight away, past the customer-PO gate and any approval the order needed. Held back,
     * the order stays a draft (pending documents / approval) and the reason is returned. */
    let confirmed = false;
    let heldBack = [];
    if (req.body?.confirm !== false && result.created) {
      const { confirmationCheck, carryCommitmentFromLead } = await import("../../../services/orderPolicy.js");
      await carryCommitmentFromLead(result.order, req.user);
      const check = await confirmationCheck(result.order);
      if (check.canConfirm) {
        const { confirmOrder } = await import("../../../services/orderService.js");
        await confirmOrder({ order: result.order, actor: req.user, reason: `Punched from ${req.doc.number}` });
        confirmed = true;
      } else {
        heldBack = check.blockers;
      }
    }
    if (result.order?._id) {
      const { reconcileLater } = await import("../../../services/salesOrderLifecycle.js");
      reconcileLater(result.order._id, { actor: req.user, trigger: `punched from ${req.doc.number}` });
    }

    res.status(result.created ? 201 : 200).json({
      success: true,
      data: result.order,
      meta: { created: result.created, confirmed, heldBack, ordering: result.position || null },
    });
  }),
);

/** Sales closes the balance of a partly ordered quotation — the customer will not order the rest. */
router.post(
  "/:id/close-balance",
  can("sales.order.punch"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const position = await inTransaction((session) =>
      qo.closeBalance({ quote: req.doc, reason: req.body?.reason, actor: req.user, session }),
    );
    await audit({ action: "UPDATE", entityType: "Quotation", entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, message: `Order balance closed: ${req.body?.reason}` });
    ok(res, position);
  }),
);

/** Opens a closed balance again. */
router.post(
  "/:id/reopen-balance",
  can("sales.order.punch"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    const position = await inTransaction((session) =>
      qo.reopenBalance({ quote: req.doc, actor: req.user, session }),
    );
    await audit({ action: "UPDATE", entityType: "Quotation", entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, message: "Order balance opened again" });
    ok(res, position);
  }),
);

/* ------------------------------------------------------------------ *
 * Cancel and archive
 * ------------------------------------------------------------------ */

router.post(
  "/:id/cancel",
  can("sales.quotation.cancel"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    if (!req.body?.reason) throw badRequest("A cancellation needs a reason.");
    const doc = await inTransaction((session) =>
      qs.cancelQuotation({
        quote: req.doc,
        reason: req.body.reason,
        actor: req.user,
        session,
      }),
    );
    ok(res, doc);
  }),
);

router.delete(
  "/:id",
  can("sales.quotation.delete"),
  load("Quotation"),
  asyncRoute(async (req, res) => {
    if (req.doc.isLocked)
      throw conflict(
        `${req.doc.number} left the building and cannot be archived. Cancel it instead.`,
      );
    if (req.doc.status !== "DRAFT")
      throw conflict("Only a draft quotation can be archived.");

    await softDelete(req.doc, req.user, req.query?.reason);
    await audit({
      action: "DELETE",
      entityType: "Quotation",
      entityId: req.doc._id,
      entityNumber: req.doc.number,
      actor: req.user,
      message: req.query?.reason,
      req,
    });
    ok(res, { archived: true, number: req.doc.number });
  }),
);

/** Where an order placed now would deliver to: the PI's address (Sales may have changed it), else the lead's, else the customer's. */
async function orderDeliveryDefault(quote) {
  const [proforma, lead, customer] = await Promise.all([
    quote.proformaInvoice ? mongoose.model("ProformaInvoice").findById(quote.proformaInvoice._id || quote.proformaInvoice).select("number shippingAddress").lean() : null,
    quote.lead ? mongoose.model("Lead").findById(quote.lead._id || quote.lead).select("number billingAddress shippingAddress").lean() : null,
    mongoose.model("Customer").findById(quote.customer?._id || quote.customer).select("billingAddress shippingAddress city state stateCode pincode country").lean(),
  ]);
  const d = qo.resolveDelivery({ proforma, quote, lead, customer });
  return d ? { ...d, from: d.source === "PROFORMA" ? proforma?.number : d.source === "LEAD" ? lead?.number : null } : null;
}

export default router;
