import mongoose from "mongoose";
import { statusEventSchema, attachmentRefSchema } from "./salesCrm.js";

/**
 * Adds the v2 sales workflow paths onto the Lead, Quotation and SalesOrder schemas that
 * already exist in this codebase, instead of replacing those files. Everything here is
 * additive, so existing documents keep working and no migration is required to read them.
 *
 * THIS MUST BE CALLED AT BOOT, after models/index.js has registered the base models and
 * before the first request is served. It is called from salesV2.install.js.
 *
 * Two failure modes this file exists to prevent, both of which cost real debugging time:
 *
 *   1. A path the services write that the schema does not declare. Mongoose strict mode
 *      drops it on save and returns undefined on read, silently, so a quotation persists
 *      without its revision chain and reads back with isLatestRevision undefined — which
 *      every guard in the module interprets as "superseded", refusing acceptance on every
 *      quotation in the database.
 *
 *   2. Paths added after the model was compiled. schema.add() mutates the schema object and
 *      schema.path() reports the new paths, but a model's document class is built at
 *      mongoose.model() time and has no accessors for anything added later. Same symptom as
 *      (1), invisible from every angle except comparing a hydrated document to its raw
 *      record. The recompile at the end of this file fixes it; the assertion proves it.
 */

const oid = (ref, opts = {}) => ({
  type: mongoose.Schema.Types.ObjectId,
  ref,
  ...opts,
});

/** Adds a path only if the schema does not already define it, so re-runs are harmless. */
function addPaths(schema, paths, label) {
  const added = [];
  for (const [path, definition] of Object.entries(paths)) {
    if (schema.path(path)) continue;
    schema.add({ [path]: definition });
    added.push(path);
  }
  if (added.length && process.env.NODE_ENV !== "test") {
    console.log(`[sales-v2] ${label}: added ${added.length} path(s)`);
  }
  return added;
}

/**
 * Widens an existing status enum rather than adding a path.
 *
 * DOC_STATUS in models/base.js stops at approval — DRAFT, PENDING_APPROVAL, APPROVED,
 * REJECTED, RELEASED, PARTIAL, COMPLETED, POSTED, CANCELLED, CLOSED. The sales lifecycle
 * continues past that into SENT, ACCEPTED, REVISION_REQUESTED and the rest, and Mongoose
 * rejects those with "not a valid enum value" — but only at save time, after
 * recordCustomerResponse has already mutated and locked the in-memory document. The write
 * fails while the object in hand looks accepted.
 *
 * addPaths cannot do this: the path exists, so it is skipped. The validator on the compiled
 * path has to be replaced.
 *
 * Per-model by design. docStatusField() builds a fresh definition for each schema, so
 * widening Quotation leaves DeliveryChallan, SalesInvoice and the rest on the narrow set.
 * The shared DOC_STATUS array is never touched — only this path's own copy of it.
 */

function widenStatusEnum(Model, extra, label) {
  return widenEnum(Model, "status", extra, label);
}

/** The same for any enum path (a lead's source and stage, for instance). */
function widenEnum(Model, pathName, extra, label) {
  const path = Model?.schema?.path(pathName);
  if (!path?.enumValues) return;

  const merged = [...new Set([...path.enumValues, ...extra])];
  if (merged.length === path.enumValues.length) return;

  /* The old enum validator has to go first. Leaving it in place means both run, and the
   * narrow one still refuses. */
  path.validators = path.validators.filter((v) => v.type !== "enum");

  /* enumValues is what Mongoose reports and what the validator below closes over. */
  path.enumValues.length = 0;
  path.enumValues.push(...merged);

  const allowed = new Set(merged);
  path.validators.push({
    validator: (value) => value == null || allowed.has(value),
    message: (props) =>
      `\`${props.value}\` is not a valid ${label} ${pathName}. One of: ${merged.join(", ")}.`,
    type: "enum",
    enumValues: merged,
  });

  console.log(
    `[sales-v2] ${label}.${pathName} enum widened to: ${merged.join(", ")}`,
  );
}

export function applySalesUpgrade() {
  const Lead = mongoose.model("Lead");
  const Quotation = mongoose.model("Quotation");
  const SalesOrder = mongoose.model("SalesOrder");

  /* ---------------------------------- Lead ---------------------------------- */

  addPaths(
    Lead.schema,
    {
      source: {
        type: String,
        enum: [
          "WEBSITE",
          "REFERRAL",
          "COLD_CALL",
          "EXHIBITION",
          "EMAIL_CAMPAIGN",
          "WALK_IN",
          "EXISTING_CUSTOMER",
          "MARKETPLACE",
          "OTHER",
        ],
        default: "OTHER",
      },
      sourceDetail: String,
      industry: String,
      contacts: [
        {
          name: String,
          designation: String,
          phone: String,
          email: String,
          isPrimary: { type: Boolean, default: false },
          notes: String,
        },
      ],
      billingAddress: mongoose.Schema.Types.Mixed,
      shippingAddress: mongoose.Schema.Types.Mixed,
      gstin: String,
      estimatedValue: { type: Number, default: 0 },
      currency: { type: String, default: "INR" },
      probability: { type: Number, min: 0, max: 100, default: 10 },
      expectedClosingDate: Date,
      /** Populated the moment a lead is converted, so every downstream document can trace back. */
      customer: oid("Customer", { index: true }),
      convertedAt: Date,
      convertedBy: oid("User"),
      lostReason: {
        type: String,
        enum: [
          "PRICE",
          "DELIVERY_TIME",
          "SPECIFICATION",
          "PAYMENT_TERMS",
          "COMPETITOR",
          "PROJECT_DROPPED",
          "NO_RESPONSE",
          "OTHER",
        ],
      },
      lostReasonNote: String,
      lostAt: Date,
      competitorName: String,
      nextFollowUpAt: { type: Date, index: true },
      lastActivityAt: { type: Date, index: true },
      followUpCount: { type: Number, default: 0 },
      quotationCount: { type: Number, default: 0 },
      tags: [String],
      priority: {
        type: String,
        enum: ["LOW", "NORMAL", "HIGH", "URGENT"],
        default: "NORMAL",
      },
      /** Denormalised roll-up so the list view does not need a lookup per row. */
      summary: {
        latestQuotation: oid("Quotation"),
        latestQuotationNumber: String,
        latestQuotationValue: Number,
        acceptedQuotation: oid("Quotation"),
        proformaInvoice: oid("ProformaInvoice"),
        salesOrder: oid("SalesOrder"),
        salesInvoice: oid("SalesInvoice"),
        wonValue: Number,
      },
      statusHistory: [statusEventSchema],
      attachments: [attachmentRefSchema],
      updatedBy: oid("User"),
      deletedAt: { type: Date, default: null, index: true },
      deletedBy: oid("User"),
    },
    "Lead",
  );

  /*
   * Lead source and stage existed on the base Lead schema with a short list (WEB, EXISTING …;
   * NEW, QUALIFIED, QUOTED, WON, LOST), so addPaths skipped the v2 definitions above and the
   * lead form's own values — WEBSITE (its default), WALK_IN, MARKETPLACE, CONTACTED,
   * NEGOTIATION … — were refused: a new lead with the form's defaults could not be saved.
   */
  widenEnum(Lead, "source", ["WEBSITE", "REFERRAL", "COLD_CALL", "EXHIBITION", "EMAIL_CAMPAIGN", "WALK_IN", "EXISTING_CUSTOMER", "MARKETPLACE", "OTHER"], "Lead");
  widenEnum(Lead, "stage", ["NEW", "CONTACTED", "QUALIFIED", "NEGOTIATION", "QUOTED", "WON", "LOST"], "Lead");

  Lead.schema.index({ owner: 1, stage: 1, nextFollowUpAt: 1 });
  Lead.schema.index({ customer: 1, createdAt: -1 });

  /* -------------------------------- Quotation -------------------------------- */

  addPaths(
    Quotation.schema,
    {
      lead: oid("Lead", { index: true }),
      /** Revision 0 of the chain. Every revision points at the same root, including the root itself. */
      rootQuotation: oid("Quotation", { index: true }),
      inquirySource: oid("OrderInquiry", { index: true }),
      inquiryRoot: oid("OrderInquiry"),
      inquiryCostingFingerprint: String,
      revisionNo: { type: Number, default: 0, index: true },
      revisionOf: oid("Quotation"),
      revisionReason: String,
      revisionRequestedBy: {
        type: String,
        enum: ["CUSTOMER", "INTERNAL", "APPROVER"],
      },
      /** Exactly one quotation per chain carries the live revision; the rest are superseded. */
      isLatestRevision: { type: Boolean, default: true, index: true },
      supersededBy: oid("Quotation"),
      supersededAt: Date,
      /**
       * Set the instant a revision is sent or accepted. Once true the document is frozen —
       * every write path in the module refuses to mutate it and offers a revision instead.
       */
      isLocked: { type: Boolean, default: false, index: true },
      lockedAt: Date,
      lockedBy: oid("User"),
      /* ISSUED is here because quotationService.assertEditable names it as a lock reason. */
      lockReason: {
        type: String,
        enum: ["APPROVED", "SENT", "ACCEPTED", "CONVERTED", "ISSUED"],
      },
      /** Content hash of the frozen line items, so tampering is detectable in the audit log. */
      contentHash: String,

      validUntil: Date,
      placeOfSupply: String,
      customerGstin: String,
      billingAddress: mongoose.Schema.Types.Mixed,
      shippingAddress: mongoose.Schema.Types.Mixed,
      currency: { type: String, default: "INR" },
      exchangeRate: { type: Number, default: 1 },
      freightCharges: { type: Number, default: 0 },
      packingCharges: { type: Number, default: 0 },
      otherCharges: { type: Number, default: 0 },
      roundOff: { type: Number, default: 0 },
      amountInWords: String,
      cgstTotal: { type: Number, default: 0 },
      sgstTotal: { type: Number, default: 0 },
      igstTotal: { type: Number, default: 0 },
      taxableValue: { type: Number, default: 0 },
      discountTotal: { type: Number, default: 0 },

      paymentTerms: String,
      deliveryTerms: String,
      warrantyTerms: String,
      warrantyMonths: { type: Number, min: 0, max: 1200, validate: Number.isInteger },
      /* `key` and `source` tie a clause to its template clause (services/quotationTerms.js). */
      terms: [{ heading: String, body: String, sortOrder: Number, key: String, mandatory: Boolean, source: { type: String, enum: ['TEMPLATE', 'EDITED', 'ADDED'] } }],
      /** The values filled into the template's variables (advance %, delivery weeks …). */
      termsValues: mongoose.Schema.Types.Mixed,
      /** Where this quotation's terms differ from the approved template — what an approver reviews. */
      termsDeviations: [{
        _id: false,
        kind: { type: String, enum: ['VALUE', 'HEADLINE', 'CLAUSE_EDITED', 'CLAUSE_ADDED', 'CLAUSE_REMOVED'] },
        key: String, label: String, standard: String, offered: String,
      }],
      /*
       * SalesTermsTemplate, not TermsTemplate. salesCrm.js registers that model under a Sales
       * prefix to avoid colliding with a model this repo may already own; a ref naming the
       * unprefixed model points at nothing, and populate('termsTemplate') throws
       * MissingSchemaError at request time rather than at boot.
       */
      termsTemplate: oid("SalesTermsTemplate"),
      /* ----------------------- Frozen terms ------------------------------ *
       * A reference tells you which template applied; it does not tell you what
       * the template said on the day. Editing a template used to rewrite every
       * quotation ever issued under it, retroactively — including ones a
       * customer had signed. So the clauses are copied here at issue time and
       * the copy is what prints.
       *
       * This is `frozenTerms`, NOT `terms`. `terms` above is the live clause
       * array that quotationService writes when a template is picked, and
       * declaring a second `terms` on the same schema silently replaced it —
       * the later definition wins in Mongoose, so every save carrying the
       * clause array started failing a cast, and the only symptom was a 500 on
       * accept. Two fields, two jobs: `terms` is what is being edited,
       * `frozenTerms` is what went out.
       * ------------------------------------------------------------------- */
      termsTemplateCode: String,
      termsTemplateVersion: Number,
      termsFrozenAt: Date,
      termsCustomised: { type: Boolean, default: false },
      termsCustomisedAt: Date,
      frozenTerms: {
        paymentTerms: String,
        deliveryTerms: String,
        warrantyTerms: String,
        clauses: [{ seq: Number, heading: String, body: String }],
      },
      bankAccount: mongoose.Schema.Types.Mixed,
      notes: String,
      internalNotes: String,

      pdfFile: oid("FileAsset"),
      pdfGeneratedAt: Date,
      pdfContentHash: String,
      pdfPageCount: Number,
      attachments: [attachmentRefSchema],

      sentAt: Date,
      sentBy: oid("User"),
      lastEmail: oid("EmailLog"),
      emailCount: { type: Number, default: 0 },
      firstOpenedAt: Date,
      openCount: { type: Number, default: 0 },

      customerDecision: {
        type: String,
        enum: ["PENDING", "ACCEPTED", "REJECTED", "REVISION_REQUESTED"],
        default: "PENDING",
        index: true,
      },
      decisionAt: Date,
      latestResponse: oid("CustomerResponse"),
      customerPoNumber: String,
      customerPoDate: Date,

      proformaInvoice: oid("ProformaInvoice"),
      /* The first live order punched from it. A quotation can be ordered in parts: every order
         points back with `quotation`, and services/quotationOrders.js works out the balance. */
      salesOrder: oid("SalesOrder"),
      /* The balance was closed by Sales — the customer will not order the rest (short close). */
      orderBalanceClosed: {
        at: Date,
        by: oid("User"),
        byName: String,
        reason: String,
      },

      owner: oid("User", { index: true }),
      statusHistory: [statusEventSchema],
      updatedBy: oid("User"),
      cancelledAt: Date,
      cancelledBy: oid("User"),
      cancelReason: String,
      deletedAt: { type: Date, default: null, index: true },
      deletedBy: oid("User"),

      /**
       * What changed in this revision, computed once when it is created.
       *
       * Stored rather than derived because both documents are immutable by then: the answer can
       * never change, and recomputing it would mean loading the whole chain to render one panel.
       * Mixed because the shape is a report, not a record — nothing queries inside it.
       */
      revisionDiff: { type: mongoose.Schema.Types.Mixed },
      revisionSummary: String,
      duplicatedFrom: oid("Quotation"),

      /* Round 100 (services/quotationPanels.js): which layout prints — STANDARD (the NEMR
         quotation, transformers) or PANEL (HT / LT panels: offer summary and a bill of material
         per panel line) — and the panel cover's subject and offer snapshot. */
      format: { type: String, enum: ["STANDARD", "PANEL"] },
      offerCover: {
        subject: String,
        snapshot: [{ _id: false, label: String, value: String }],
      },
    },
    "Quotation",
  );

  widenStatusEnum(
    Quotation,
    ["SENT", "ACCEPTED", "REVISION_REQUESTED", "EXPIRED", "PARTIALLY_ORDERED", "CONVERTED"],
    "Quotation",
  );

  Quotation.schema.index({ rootQuotation: 1, revisionNo: -1 });
  Quotation.schema.index({ inquiryRoot: 1 }, { unique: true, partialFilterExpression: { inquiryRoot: { $type: "objectId" } } });
  /* One order per inquiry, enforced by the database too (services/orderInquiry.js converts once). */
  SalesOrder.schema.index({ inquiry: 1 }, { unique: true, partialFilterExpression: { inquiry: { $type: 'objectId' } } });
  Quotation.schema.index({ lead: 1, createdAt: -1 });
  Quotation.schema.index({ customer: 1, status: 1, createdAt: -1 });

  /**
   * Every quotation roots its own chain unless it is a revision of another.
   *
   * A hook rather than an assignment in each service, because there are three creation paths
   * — create, duplicate, revise — and a document that reaches the collection unrooted cannot
   * be sent, accepted or revised afterwards: the chain query returns nothing, and an empty
   * chain is indistinguishable from "a newer revision exists".
   *
   * Registered before the lock guard so a new document is rooted before anything inspects it.
   */
  if (!Quotation.schema.__v2RootSelf) {
    Quotation.schema.pre("save", function rootSelf(next) {
      if (this.isNew && !this.rootQuotation) this.rootQuotation = this._id;
      next();
    });
    Quotation.schema.__v2RootSelf = true;
  }

  /**
   * Hard stop against in-place edits of a frozen revision. Business code should never reach
   * this, but a stray script or a future route would otherwise silently rewrite history.
   */
  if (!Quotation.schema.__v2LockGuard) {
    Quotation.schema.pre("save", function guardLockedQuotation(next) {
      if (this.isNew || !this.isLocked) return next();
      const allowed = new Set([
        "status",
        "statusHistory",
        "isLatestRevision",
        "supersededBy",
        "supersededAt",
        "sentAt",
        "sentBy",
        "lastEmail",
        "emailCount",
        "firstOpenedAt",
        "openCount",
        "customerDecision",
        "decisionAt",
        "latestResponse",
        "customerPoNumber",
        "customerPoDate",
        "proformaInvoice",
        "salesOrder",
        "pdfFile",
        "pdfGeneratedAt",
        "pdfContentHash",
        "pdfPageCount",
        "approval",
        "updatedAt",
        "updatedBy",
        "attachments",
        "cancelledAt",
        "cancelledBy",
        "cancelReason",
        "deletedAt",
        "deletedBy",
        "internalNotes",
        /*
         * The lock itself, and the chain identity.
         *
         * recordCustomerResponse locks the document and saves in one pass, so isLocked,
         * lockedAt, lockedBy and lockReason are all modified on a document this guard already
         * considers locked — it would refuse the very save that records the acceptance.
         * rootQuotation is here for the same reason: healing a missing root on a locked
         * revision must not be blocked.
         */
        "isLocked",
        "lockedAt",
        "lockedBy",
        "lockReason",
        "contentHash",
        "rootQuotation",
      ]);
      const illegal = this.modifiedPaths().filter(
        (p) => !allowed.has(p.split(".")[0]),
      );
      if (illegal.length) {
        return next(
          new Error(
            `${this.number} is a locked revision — ${illegal.join(", ")} cannot be changed. Create a new revision instead.`,
          ),
        );
      }
      return next();
    });
    Quotation.schema.__v2LockGuard = true;
  }

  /* -------------------------------- SalesOrder ------------------------------- */

  addPaths(
    SalesOrder.schema,
    {
      lead: oid("Lead", { index: true }),
      rootQuotation: oid("Quotation", { index: true }),
      proformaInvoice: oid("ProformaInvoice", { index: true }),
      customerResponse: oid("CustomerResponse"),
      /** How this order entered the system — traced for the sales funnel report. */
      origin: {
        type: String,
        enum: [
          "FROM_QUOTATION",
          "FROM_PROFORMA",
          "MANUAL_PUNCH",
          "REPEAT_ORDER",
          "IMPORT",
          "FROM_INQUIRY",
        ],
        default: "FROM_QUOTATION",
        index: true,
      },
      /* Converted from an order inquiry (pre-sales design): one inquiry → one order. */
      inquiry: oid("OrderInquiry"),
      inquiryNumber: String,
      punchedAt: Date,
      punchedBy: oid("User"),
      /* Punched line by line from its quotation (part orders): its lines name the quotation
         lines they took, and the quotation's balance is worked out from them. */
      quotationLinesTracked: Boolean,
      /* The key the order dialog sent, so a repeated click returns this order, not a second one. */
      punchRequestKey: { type: String, index: true, sparse: true },
      customerPoDate: Date,
      customerPoFile: oid("FileAsset"),

      confirmedAt: Date,
      confirmedBy: oid("User"),

      productionHandoff: oid("Handoff"),
      storeHandoff: oid("Handoff"),
      handoffStatus: {
        type: String,
        enum: ["NOT_REQUIRED", "PENDING", "PARTIAL", "DONE", "FAILED"],
        default: "PENDING",
        index: true,
      },
      handoffAt: Date,
      handoffError: String,

      /** Invoice roll-up kept on the order so the Lead 360 view can read one document. */
      invoices: [
        {
          invoice: oid("SalesInvoice"),
          number: String,
          date: Date,
          amount: Number,
          status: String,
        },
      ],
      invoicedAmount: { type: Number, default: 0 },
      invoiceStatus: {
        type: String,
        enum: ["NOT_INVOICED", "PARTIALLY_INVOICED", "INVOICED"],
        default: "NOT_INVOICED",
        index: true,
      },

      terms: [{ heading: String, body: String, sortOrder: Number }],
      billingAddress: mongoose.Schema.Types.Mixed,
      shippingAddress: mongoose.Schema.Types.Mixed,
      attachments: [attachmentRefSchema],
      owner: oid("User", { index: true }),
      statusHistory: [statusEventSchema],
      updatedBy: oid("User"),
      cancelReason: String,
      cancelledAt: Date,
      cancelledBy: oid("User"),
      deletedAt: { type: Date, default: null, index: true },
      deletedBy: oid("User"),

      /*
       * The commercials the quotation / proforma settled. punchFromQuotation, punchFromProforma
       * and the order form all set these (copyCommercials), but the order did not declare them,
       * so Mongoose dropped them on every save: the order showed "Taxable value ₹0.00", lost
       * the freight and other charges from its total, printed no payment or delivery terms and
       * kept no delivery date or priority. Declared here they are kept as sent. Orders saved
       * before keep their stored figures — what was never stored cannot change them.
       */
      currency: { type: String, default: "INR" },
      exchangeRate: { type: Number, default: 1 },
      placeOfSupply: String,
      customerGstin: String,
      freightCharges: { type: Number, default: 0 },
      packingCharges: { type: Number, default: 0 },
      otherCharges: { type: Number, default: 0 },
      taxableValue: { type: Number, default: 0 },
      cgstTotal: { type: Number, default: 0 },
      sgstTotal: { type: Number, default: 0 },
      igstTotal: { type: Number, default: 0 },
      amountInWords: String,
      paymentTerms: String,
      deliveryTerms: String,
      warrantyTerms: String,
      warrantyMonths: { type: Number, min: 0, max: 1200, validate: Number.isInteger },
      serialTrackingVersion: Number,
      serialTrackedLines: [mongoose.Schema.Types.ObjectId],
      bankAccount: mongoose.Schema.Types.Mixed,
      notes: String,
      deliveryDate: Date,
      warehouse: oid("Warehouse"),
      /* Plain text, not an enum: a casing slip from any caller must not refuse the whole order. */
      priority: { type: String, default: "NORMAL" },

      /** Which revision the customer actually accepted, for the audit trail. */
      acceptedRevisionNo: Number,
      /**
       * Shipments raised against an order.
       *
       * The chain was complete up to the handoff and then stopped: production finished the work
       * and the sales desk had no way to see whether it had left the building. These paths close
       * that gap, so the lead timeline runs enquiry → quotation → order → handoff → shipment →
       * invoice without anyone opening the dispatch module to check.
       */
      shipments: [
        {
          shipment: oid("Shipment"),
          number: String,
          date: Date,
          status: String,
          quantity: Number,
        },
      ],
      dispatchStatus: {
        type: String,
        enum: ["NOT_DISPATCHED", "PARTIALLY_DISPATCHED", "DISPATCHED"],
        default: "NOT_DISPATCHED",
      },
      dispatchedAt: Date,

      /* ------------------------- Dispatch decision ----------------------- *
       * Sales decides whether goods leave, and when.
       *
       * Finished goods reaching the FG store does not mean they should go out:
       * the customer may be holding the site, the advance may be unpaid, or
       * three orders may be waiting to ship together. Production and the store
       * cannot know any of that — Sales can, because they are the ones talking
       * to the customer.
       *
       * PENDING is the default rather than YES, deliberately. A decision nobody
       * has made must not read as a decision to ship; goods leaving the plant
       * is the one step in this workflow that cannot be undone by editing a
       * record.
       * ------------------------------------------------------------------ */
      dispatchDecision: {
        type: String,
        enum: ["PENDING", "YES", "HOLD", "NO"],
        default: "PENDING",
        index: true,
      },
      dispatchDecisionAt: Date,
      dispatchDecisionBy: oid("User"),
      dispatchDecisionReason: String,
      /** Sales' own target, distinct from the delivery date promised on the order. */
      dispatchPlannedFor: Date,
      /*
       * The invoice Sales attaches when they release the dispatch. Kept here
       * rather than only on the challan because the decision and the paperwork
       * that justifies it belong together — an auditor asking "on what basis
       * did this leave" should not have to walk the challan chain to find out.
       */
      dispatchInvoice: oid("SalesInvoice"),
      dispatchInvoiceNumber: String,
      dispatchAttachments: [attachmentRefSchema],
    },
    "SalesOrder",
  );

  widenStatusEnum(
    SalesOrder,
    ["CONFIRMED", "IN_PRODUCTION", "READY", "PARTIALLY_DELIVERED", "DELIVERED"],
    "SalesOrder",
  );

  SalesOrder.schema.index({ lead: 1, createdAt: -1 });
  SalesOrder.schema.index({ handoffStatus: 1, status: 1 });

  /* ------------------------------ SalesInvoice ------------------------------- */

  if (mongoose.models.SalesInvoice) {
    addPaths(
      mongoose.model("SalesInvoice").schema,
      {
        lead: oid("Lead", { index: true }),
        rootQuotation: oid("Quotation"),
        proformaInvoice: oid("ProformaInvoice"),
      },
      "SalesInvoice",
    );
  }

  /* ----------------------------- ProformaInvoice ----------------------------- */

  /* Registered by salesCrm.js with its own enum, so this is a no-op unless that model was
   * pre-empted by one this repo already owned. Cheap insurance either way. */
  if (mongoose.models.ProformaInvoice) {
    widenStatusEnum(
      mongoose.model("ProformaInvoice"),
      ["SENT", "PARTIALLY_PAID", "PAID", "CONVERTED", "EXPIRED"],
      "ProformaInvoice",
    );
  }

  /* ------------------------------ Totals guard -------------------------------- */

  /**
   * Recomputes totals immediately before the document is written.
   *
   * The services already call computeSalesTotals, but they cannot be the last word: an
   * existing pre-save hook on the base schema recalculates totals too, runs after them, and
   * knows only about the fields it was written for. The observable result was a saved
   * quotation with a correct subTotal and grandTotal but taxableValue and the whole
   * CGST/SGST/IGST breakdown left at zero.
   *
   * Registering here means this runs after every hook that already existed, so the GST split
   * is always consistent with the lines regardless of what else touched the document. It is
   * idempotent — running it twice produces the same numbers — so the earlier service-level
   * call is harmless.
   *
   * Locked documents are skipped. Their figures are what a customer was sent, and no hook
   * should be able to move them, not even to a value it believes is more correct.
   */
  const attachTotalsHook = (Model, label) => {
    if (Model.schema.__v2Totals) return;

    Model.schema.pre("save", async function recomputeSalesTotals(next) {
      try {
        if (this.isLocked) return next();
        if (!Array.isArray(this.lines) || !this.lines.length) return next();

        const { computeSalesTotals } =
          await import("../services/salesTotals.js");
        computeSalesTotals(this, {
          companyStateCode: await companyStateCode(),
        });
        next();
      } catch (err) {
        console.error(
          `[sales-v2] totals hook failed on ${label}:`,
          err.message,
        );
        next();
      }
    });

    Model.schema.__v2Totals = true;
  };

  attachTotalsHook(Quotation, "Quotation");
  if (mongoose.models.ProformaInvoice)
    attachTotalsHook(mongoose.model("ProformaInvoice"), "ProformaInvoice");
  attachTotalsHook(SalesOrder, "SalesOrder");

  /* -------------------------------- Recompile -------------------------------- */

  /**
   * Rebuilds the document classes so the added paths actually exist on them.
   *
   * schema.add() mutates the schema object, and schema.path() will happily report the new
   * paths — but Mongoose builds a model's document class at mongoose.model() time. Paths
   * added afterwards have no accessors on that class: they are dropped on write and read
   * back as undefined, while sitting correctly in the collection. That is invisible from
   * every angle except comparing a hydrated document against its raw record, and it is what
   * made every quotation in this database refuse acceptance.
   *
   * Deleting the compiled model and re-registering the same schema object rebuilds the class
   * with the full path set. The schema itself is untouched.
   *
   * Caveat: anything holding a direct reference to the old class — `import { Quotation } from
   * './models/sales.js'` — keeps the stale one. The sales v2 code resolves models lazily
   * through mongoose.model(), so it is unaffected; older modules importing the named export
   * are not.
   */
  const recompile = (name) => {
    const schema = mongoose.models[name]?.schema;
    if (!schema) return;
    delete mongoose.models[name];
    if (mongoose.connection?.models) delete mongoose.connection.models[name];
    mongoose.model(name, schema);
  };

  for (const name of ["Lead", "Quotation", "SalesOrder", "SalesInvoice"]) {
    if (mongoose.models[name]) recompile(name);
  }

  /* -------------------------------- Assertion -------------------------------- */

  /**
   * Proves the upgrade actually landed, by round-tripping an assignment.
   *
   * schema.path() returning truthy is not proof — that is exactly what hid the compiled-class
   * problem for a full day. Only assigning to a path and reading it back shows whether the
   * document class knows about it.
   */
  const Fresh = mongoose.model("Quotation");
  const probe = new Fresh({
    number: "__upgrade_probe__",
    customer: new mongoose.Types.ObjectId(),
  });
  probe.rootQuotation = probe._id;
  probe.isLatestRevision = false;
  probe.customerDecision = "ACCEPTED";

  const dead = ["rootQuotation", "isLatestRevision", "customerDecision"].filter(
    (p) => probe[p] === undefined,
  );

  if (dead.length) {
    throw new Error(
      `[sales-v2] The Quotation upgrade did not take: ${dead.join(", ")} are declared on the ` +
        "schema but do not exist on the compiled document class, so assignments are silently " +
        "discarded. The recompile step failed — check that nothing holds a reference to the " +
        "old model.",
    );
  }

  console.log(
    `[sales-v2] schema upgrade applied — Quotation now has ${Object.keys(Fresh.schema.paths).length} paths`,
  );
  return true;
}

/**
 * The company's state code, cached for the process.
 *
 * Read on every save otherwise, and it changes about once in the life of a deployment.
 * Cached as null when absent so the warning fires once rather than per document.
 */
let cachedStateCode;
async function companyStateCode() {
  if (cachedStateCode !== undefined) return cachedStateCode;
  try {
    const profile = await mongoose.models.SalesCompanyProfile?.findOne({})
      .select("address gstin")
      .lean();
    cachedStateCode =
      profile?.address?.stateCode ||
      String(profile?.gstin || "").slice(0, 2) ||
      null;
  } catch {
    cachedStateCode = null;
  }

  if (!cachedStateCode) {
    console.warn(
      "[sales-v2] No company state code — save a company profile with address.stateCode or a\n" +
        "           GSTIN. Until then GST cannot be split into CGST/SGST or IGST, and every\n" +
        "           document will show a taxable value of zero against a nonzero tax total.",
    );
  }
  return cachedStateCode;
}

export default applySalesUpgrade;
