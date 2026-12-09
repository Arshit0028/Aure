import mongoose from "mongoose";
import {
  CompanyProfile,
  CustomerResponse,
} from "../models/salesCrm.js";
import {
  computeSalesTotals,
  contentHash,
  copyCommercials,
} from "./salesTotals.js";
import { revisionNumber } from "./salesNumbering.js";
import { applyTermsToPayload } from "./quotationTerms.js";
import { nextNumber } from "./numberSeries.js";
import pm from "./productMaster.js";
import { preparePanelPayload } from "./quotationPanels.js";
import { conflict, badRequest } from "../utils/errors.js";
import { computeRevisionDiff } from "./revisionDiff.js";
import { buildQuotationPdf, orderedAnnexures } from "./annexureService.js";
import { sendDocumentEmail, renderTemplate, textToHtml } from "./salesEmail.js";
import { timeline } from "./leadTimeline.js";
import { audit, snapshot, pushStatus } from "./salesAudit.js";
import { notify } from "./salesNotifications.js";
import fileService from "./salesFiles.js";
import {
  chainIdOf,
  ensureRooted,
  loadChain,
  revisionState,
  supersedeSiblings,
} from "./quotationChain.js";

/**
 * The quotation lifecycle.
 *
 * There is deliberately no approval gate. Sales writes, revises and sends quotations under
 * RBAC alone — an internal sign-off step between a customer asking for a price and receiving
 * one is where deals go quiet, and the controls that matter here are who may act and what
 * cannot be changed afterwards.
 *
 * Immutability is the load-bearing rule instead. A revision freezes the moment it leaves the
 * building or the customer answers it: from then on the figures are something an outside
 * party holds and has relied on, and changing them silently would make the whole history
 * worthless. Every later change becomes a new revision, with a stored account of exactly what
 * moved.
 *
 * Revision currency is never read from the isLatestRevision flag here. It is derived from the
 * chain by quotationChain.js — see the guard in recordCustomerResponse for why.
 */

const Q = () => mongoose.model("Quotation");

/* States a quotation can still be edited in. */
const EDITABLE = new Set(["DRAFT", "REVISION_REQUESTED"]);

async function companyState() {
  const profile = await CompanyProfile.findOne({})
    .select("address gstin")
    .lean();
  const code =
    profile?.address?.stateCode || String(profile?.gstin || "").slice(0, 2);

  /*
   * Without this code the GST split cannot run: there is nothing to compare the place of
   * supply against, so every document ends up with taxableValue and the CGST/SGST/IGST
   * columns at zero while taxTotal is populated. That is silently wrong on a printed
   * invoice, so it is worth a line in the log rather than a shrug.
   */
  if (!code) {
    console.warn(
      "[sales] No company state code — save a company profile with address.stateCode or a\n" +
        "        GSTIN at /api/sales/config/company-profile. Until then GST cannot be split\n" +
        "        into CGST/SGST or IGST and tax columns will be wrong.",
    );
  }
  return code;
}

export function isEditable(quote) {
  return !quote.isLocked && !quote.deletedAt && EDITABLE.has(quote.status);
}

/** Throws with a sentence the salesperson can act on rather than a bare status code. */
export function assertEditable(quote) {
  if (quote.deletedAt) throw conflict(`${quote.number} has been archived.`);

  if (quote.isLocked) {
    const why =
      quote.lockReason === "ACCEPTED"
        ? "the customer accepted it"
        : quote.lockReason === "SENT"
          ? "it was emailed to the customer"
          : "it was issued";
    throw conflict(
      `${quote.number} is locked because ${why}. Create a revision to change anything on it.`,
    );
  }

  if (!EDITABLE.has(quote.status)) {
    throw conflict(
      `${quote.number} is ${quote.status.toLowerCase().replace(/_/g, " ")} and cannot be edited directly.`,
    );
  }
  return true;
}

/** The template, values and recorded deviations a revision or duplicate carries over with the clauses. */
const termsCarry = (source) => ({
  warrantyTerms: source.warrantyTerms,
  warrantyMonths: source.warrantyMonths,
  termsTemplate: source.termsTemplate,
  termsTemplateCode: source.termsTemplateCode,
  termsTemplateVersion: source.termsTemplateVersion,
  termsValues: source.termsValues,
  termsDeviations: (source.termsDeviations || []).map((d) => (d.toObject ? d.toObject() : d)),
});

/** Freezes a revision. Called on send and on customer acceptance, whichever comes first. */
export function lockQuotation(quote, reason, actor) {
  if (quote.isLocked) return quote;
  quote.isLocked = true;
  quote.lockedAt = new Date();
  quote.lockedBy = actor?._id;
  quote.lockReason = reason;
  quote.contentHash = contentHash(quote);
  return quote;
}

/* ------------------------------------------------------------------ *
 * Create
 * ------------------------------------------------------------------ */

export async function createQuotation({ payload, actor, session, inquiryLink = null }) {
  const Quotation = Q();
  const { inquirySource, inquiryRoot, inquiryCostingFingerprint, ...clean } = payload;
  payload = clean;

  /* Terms from an approved template, rendered with this quotation's values and copied on
     (services/quotationTerms.js): out-of-range values, a dropped mandatory clause or a reworded
     fixed clause are refused; every other difference is recorded as a deviation. */
  await applyTermsToPayload(payload);

  if (!payload.bankAccount) {
    const profile = await CompanyProfile.findOne({})
      .select("bankAccounts")
      .lean();
    payload.bankAccount =
      profile?.bankAccounts?.find((b) => b.isDefault) ||
      profile?.bankAccounts?.[0];
  }

  /*
   * Sales quotes from the Product Master, and this is where that is enforced.
   *
   * The rule lived on the v1 crudRouter only, which meant the path Sales
   * actually uses — the v2 quotation screens — never ran it. A line could carry
   * any Item id at all, including copper strip, and the document would price
   * it, tax it and print it.
   *
   * `hydrateLines` refuses anything that is not a saleable product and fills
   * the rest from the master in the same pass: code, specification, HSN, unit,
   * image and the product version they came from. Doing it here rather than at
   * each route means the revision, duplicate and convert paths inherit it
   * instead of each needing to remember.
   */
  if (payload.lines?.length) payload.lines = await pm.hydrateLines(payload.lines);
  /* Format (STANDARD / PANEL), the panel cover, and each HT / LT line's cost sheet priced with
     the costing workbook's formulas — the server's figure, never the screen's. */
  await preparePanelPayload(payload);

  const doc = new Quotation({
    ...payload,
    ...(inquiryLink ? { inquirySource: inquiryLink.id, inquiryRoot: inquiryLink.id, inquiryCostingFingerprint: inquiryLink.fingerprint } : {}),
    number: await nextNumber("Quotation"),
    revisionNo: 0,
    isLatestRevision: true,
    isLocked: false,
    status: "DRAFT",
    customerDecision: "PENDING",
    owner: payload.owner || actor._id,
    createdBy: actor._id,
    validUntil: payload.validUntil || new Date(Date.now() + 30 * 864e5),
  });

  computeSalesTotals(doc, { companyStateCode: await companyState() });
  doc.rootQuotation = doc._id;
  pushStatus(doc, "DRAFT", { by: actor, reason: "Created" });
  await doc.save({ session });

  /*
   * The assignment above is not enough on its own.
   *
   * If rootQuotation is not a declared path on the compiled Quotation schema, Mongoose drops
   * it on save without a word, and the document lands with no chain — which every downstream
   * guard reads as "superseded". ensureRooted writes it through the collection, which strict
   * mode cannot filter. Once the path is on the schema this is a no-op.
   */
  await ensureRooted(doc, session);

  if (doc.lead) await touchLead(doc.lead, session);

  await timeline.quotation({
    lead: doc.lead,
    customer: doc.customer,
    action: "CREATED",
    title: `Quotation ${doc.number} drafted`,
    body: `${(doc.lines || []).length} line item(s)`,
    entityType: "Quotation",
    entityId: doc._id,
    entityNumber: doc.number,
    badge: "DRAFT",
    amount: doc.grandTotal,
    actor,
    session,
  });
  await audit({
    action: "CREATE",
    entityType: "Quotation",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    after: snapshot(doc),
  });

  return doc;
}

/**
 * Duplicates a quotation into a fresh chain.
 *
 * Distinct from revising: a revision continues a negotiation, a duplicate starts a new one.
 * A lead that wants a second machine quoted gets a duplicate — its own number, its own
 * revision history, its own acceptance — because the brief requires that one lead can hold
 * several quotations and accept more than one of them.
 */
export async function duplicateQuotation({
  source,
  payload = {},
  actor,
  session,
}) {
  const Quotation = Q();
  if (source.inquirySource) throw conflict("This quotation belongs to an inquiry — revise it rather than duplicating the negotiation.");
  const { inquirySource, inquiryRoot, inquiryCostingFingerprint, ...clean } = payload;
  payload = clean;

  const doc = new Quotation({
    ...copyCommercials(source, termsCarry(source), { keepPanels: true }),
    ...(await applyTermsToPayload({ ...payload }, { current: source })),
    number: await nextNumber("Quotation"),
    revisionNo: 0,
    isLatestRevision: true,
    isLocked: false,
    status: "DRAFT",
    customerDecision: "PENDING",
    duplicatedFrom: source._id,
    validUntil: payload.validUntil || new Date(Date.now() + 30 * 864e5),
    owner: payload.owner || source.owner || actor._id,
    createdBy: actor._id,
    // A duplicate inherits the annexures but none of the correspondence.
    attachments: (source.attachments || []).map((a) => {
      const { _id, ...rest } = a.toObject ? a.toObject() : a;
      return rest;
    }),
    sentAt: null,
    sentBy: null,
    lastEmail: null,
    emailCount: 0,
    firstOpenedAt: null,
    openCount: 0,
    pdfFile: null,
    pdfGeneratedAt: null,
    salesOrder: null,
    proformaInvoice: null,
    latestResponse: null,
  });

  computeSalesTotals(doc, { companyStateCode: await companyState() });
  doc.rootQuotation = doc._id;
  pushStatus(doc, "DRAFT", {
    by: actor,
    reason: `Duplicated from ${source.number}`,
  });
  await doc.save({ session });

  // A new chain, not the source's. See the note in createQuotation.
  await ensureRooted(doc, session);

  await timeline.quotation({
    lead: doc.lead,
    customer: doc.customer,
    action: "DUPLICATED",
    title: `Quotation ${doc.number} created from ${source.number}`,
    body: "A separate quotation on the same lead — its own revisions and acceptance.",
    entityType: "Quotation",
    entityId: doc._id,
    entityNumber: doc.number,
    badge: "DRAFT",
    amount: doc.grandTotal,
    actor,
    session,
  });
  await audit({
    action: "DUPLICATE",
    entityType: "Quotation",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `From ${source.number}`,
  });

  return doc;
}

/* ------------------------------------------------------------------ *
 * Update
 * ------------------------------------------------------------------ */

export async function updateQuotation({ quote, payload, actor, session }) {
  assertEditable(quote);
  const before = snapshot(quote);

  /* Same rule on edit. A line added to a draft after creation goes through the
     master exactly as one added at creation does. */
  if (payload.lines?.length) payload.lines = await pm.hydrateLines(payload.lines);
  await preparePanelPayload(payload, { current: quote });
  await applyTermsToPayload(payload, { current: quote });

  if (quote.inquirySource) {
    const { validateLinkedQuotation } = await import("./orderInquiry.js");
    const linked = await validateLinkedQuotation({ quote: { customer: payload.customer ?? quote.customer, lines: payload.lines ?? quote.lines, inquirySource: quote.inquirySource }, session });
    quote.inquiryCostingFingerprint = linked.fingerprint;
  }
  const immutable = [
    "inquirySource", "inquiryRoot", "inquiryCostingFingerprint",
    "number",
    "revisionNo",
    "rootQuotation",
    "isLocked",
    "contentHash",
    "createdBy",
    "lockReason",
    "lockedAt",
    "customerDecision",
    "salesOrder",
    "isLatestRevision",
    "supersededBy",
    "supersededAt",
    "revisionOf",
  ];

  for (const [key, value] of Object.entries(payload)) {
    if (immutable.includes(key)) continue;
    quote[key] = value;
  }

  quote.updatedBy = actor._id;
  computeSalesTotals(quote, { companyStateCode: await companyState() });

  if (quote.status === "REVISION_REQUESTED") {
    pushStatus(quote, "DRAFT", {
      by: actor,
      reason: "Reworked after the customer asked for changes",
    });
  }
  await quote.save({ session });

  await audit({
    action: "UPDATE",
    entityType: "Quotation",
    entityId: quote._id,
    entityNumber: quote.number,
    actor,
    before,
    after: snapshot(quote),
  });
  return quote;
}

/* ------------------------------------------------------------------ *
 * Revisions
 * ------------------------------------------------------------------ */

/**
 * Creates the next revision in a chain and records what changed.
 *
 * The source revision is untouched beyond being marked superseded — its lines, totals, PDF
 * and email history stay exactly as the customer saw them. That is the whole point: "we sent
 * them Rev-2 on the 14th at this price" has to still be checkable a year later.
 */
export async function createRevision({
  source,
  reason,
  requestedBy = "INTERNAL",
  changes,
  actor,
  session,
}) {
  const Quotation = Q();

  // Heal the source before reading its chain, or the revision inherits a missing root.
  await ensureRooted(source, session);
  const root = chainIdOf(source);

  if (source.salesOrder) {
    const { freeIfOrderCancelled } = await import("./orderService.js");
    await freeIfOrderCancelled({ quote: source, actor, session });
  }
  if (source.salesOrder) {
    throw conflict(
      source.status === "PARTIALLY_ORDERED"
        ? `${source.number} is partly ordered — amend its orders, or close the balance and quote the rest afresh, instead of revising it.`
        : `${source.number} has already been converted to an order — amend the order instead of revising the quotation.`,
    );
  }

  const chain = await loadChain(root, session);
  const highest = chain.reduce(
    (max, r) => Math.max(max, r.revisionNo ?? 0),
    source.revisionNo ?? 0,
  );
  const revisionNo = highest + 1;

  const revision = new Quotation({
    ...copyCommercials(source, {
      validUntil: new Date(Date.now() + 30 * 864e5),
      ...termsCarry(source),
      internalNotes: source.internalNotes,
    }, { keepPanels: true }),
    ...(changes ? await applyTermsToPayload(await preparePanelPayload({ ...changes }, { current: source }), { current: source }) : {}),
    number: revisionNumber(source.number, revisionNo),
    rootQuotation: root,
    inquirySource: source.inquirySource || undefined,
    inquiryRoot: undefined,
    inquiryCostingFingerprint: source.inquiryCostingFingerprint || undefined,
    revisionNo,
    revisionOf: source._id,
    revisionReason: reason,
    revisionRequestedBy: requestedBy,
    isLatestRevision: true,
    isLocked: false,
    status: "DRAFT",
    customerDecision: "PENDING",
    owner: source.owner,
    createdBy: actor._id,
    // A revision starts its own correspondence. Inheriting the send history would imply the
    // customer had already seen figures they have not.
    sentAt: null,
    sentBy: null,
    lastEmail: null,
    emailCount: 0,
    firstOpenedAt: null,
    openCount: 0,
    pdfFile: null,
    pdfGeneratedAt: null,
    latestResponse: null,
    attachments: (source.attachments || []).map((a) => {
      const { _id, ...rest } = a.toObject ? a.toObject() : a;
      return rest;
    }),
  });

  if (revision.inquirySource) {
    const { validateLinkedQuotation } = await import("./orderInquiry.js");
    const linked = await validateLinkedQuotation({ quote: revision, session });
    revision.inquiryCostingFingerprint = linked.fingerprint;
  }
  computeSalesTotals(revision, { companyStateCode: await companyState() });

  /* The account of what moved, computed now while both documents are settled. */
  const diff = computeRevisionDiff(
    source.toObject ? source.toObject() : source,
    revision.toObject(),
  );
  revision.revisionDiff = diff;
  revision.revisionSummary = diff.summary;

  pushStatus(revision, "DRAFT", {
    by: actor,
    reason: `Revision ${revisionNo}: ${reason || "no reason given"}`,
  });
  await revision.save({ session });

  /*
   * Both halves of the swap, always.
   *
   * A revise that writes the child but not the parent leaves two documents each claiming to
   * be current, and the chain guard then refuses both. Writing the child's root explicitly
   * covers the case where strict mode dropped it on save.
   */
  await Q().collection.updateOne(
    { _id: revision._id },
    {
      $set: {
        rootQuotation: root,
        revisionOf: source._id,
        revisionNo,
        isLatestRevision: true,
      },
    },
    session ? { session } : {},
  );
  await supersedeSiblings(revision, root, session);

  await timeline.revision({
    lead: revision.lead,
    customer: revision.customer,
    action: "CREATED",
    title: `Revision ${revisionNo} raised — ${revision.number}`,
    body: `${reason || "No reason recorded"} · ${diff.summary}`,
    entityType: "Quotation",
    entityId: revision._id,
    entityNumber: revision.number,
    badge: `R${revisionNo}`,
    amount: revision.grandTotal,
    actor,
    session,
    meta: {
      supersedes: source.number,
      requestedBy,
      changeCount: diff.changeCount,
      valueDelta: diff.valueDelta,
    },
  });
  await audit({
    action: "REVISE",
    entityType: "Quotation",
    entityId: revision._id,
    entityNumber: revision.number,
    actor,
    message: `Revision ${revisionNo} of ${source.number} — ${diff.summary}`,
    meta: { supersedes: String(source._id), reason, diff: diff.counts },
  });

  return revision;
}

/**
 * The whole chain, oldest first, with each revision's diff for the history panel.
 *
 * Delegates to quotationChain so the "root or self" match applies here too. The old version
 * matched on rootQuotation alone and returned nothing for any document whose root had not
 * been persisted — including the document doing the asking.
 */
export async function revisionChain(rootId) {
  return loadChain(rootId);
}

/* ------------------------------------------------------------------ *
 * PDF
 * ------------------------------------------------------------------ */

/**
 * Generates the customer-facing PDF with its annexures merged in.
 *
 * A locked revision returns its stored file unchanged on every later call. Re-rendering could
 * produce a document that differs from the one the customer holds — different fonts, a since-
 * edited company profile — and then the file on record no longer proves what was sent.
 */
export async function generatePdf({ quote, actor, force = false, watermark, include = null, currentLayout = false }) {
  /* `include`: the pages chosen in the download dialog (services/quotationPages.js). A part of the
     document is built fresh every time and never archived: the archived copy is the whole one,
     the one the customer was sent. */
  const partial = Boolean(include);
  /* A frozen revision prints the same every time: its archived copy is served when it can be read. */
  if (!currentLayout && !partial && quote.pdfFile && quote.isLocked && !force) {
    try {
      return { fileId: quote.pdfFile, buffer: await fileService.readBuffer(quote.pdfFile), regenerated: false };
    } catch (e) {
      console.warn(`[sales] ${quote.number}: archived PDF could not be read (${e.message}) — rebuilding it`);
    }
  }

  const populated = await Q()
    .findById(quote._id)
    .populate(
      "customer",
      "name code gstin email phone contactPerson billingAddress shippingAddress city state stateCode pincode country",
    )
    .populate("lines.item", "sku name hsnSac")
    .populate("lines.uom", "code name")
    .populate("owner", "name email phone designation")
    .lean();

  const { buffer, merged, skipped, pageCount } = await buildQuotationPdf({
    quotation: populated,
    watermark: watermark ?? (quote.status === "DRAFT" ? "DRAFT" : undefined),
    include,
  });

  /*
   * Viewing, downloading and e-mailing never depend on file storage. A draft is rebuilt on
   * every view and not kept. An issued revision is archived once, best-effort: if storage
   * (Cloudinary) refuses, the PDF is still shown and sent, and archiving is retried next time.
   * Before, a refused upload turned every "View PDF" of a draft into "The server had a problem".
   */
  const filename = `${String(quote.number).replace(/[/\\]/g, "-")}.pdf`;
  let stored = null;
  if (!currentLayout && quote.status !== "DRAFT" && !partial) {
    try {
      stored = await fileService.store({
        buffer,
        filename,
        mimeType: "application/pdf",
        category: "quotations",
        entityType: "Quotation",
        entityId: quote._id,
        uploadedBy: actor?._id,
      });
      await Q().updateOne(
        { _id: quote._id },
        {
          $set: {
            pdfFile: stored._id,
            pdfGeneratedAt: new Date(),
            pdfPageCount: pageCount,
            pdfContentHash: contentHash(populated),
          },
        },
      );
    } catch (e) {
      console.warn(`[sales] ${quote.number}: PDF not archived — ${e.message}`);
    }
  }

  if (skipped.length) {
    console.warn(
      `[sales] ${quote.number}: ${skipped.length} annexure(s) could not be merged.`,
    );
  }

  return {
    fileId: stored?._id || null,
    buffer,
    filename: stored?.filename || filename,
    regenerated: true,
    merged,
    skipped,
    pageCount,
  };
}

/* ------------------------------------------------------------------ *
 * Send
 * ------------------------------------------------------------------ */

export async function sendQuotation({
  quote,
  to,
  cc,
  bcc,
  subject,
  body,
  includeSeparateFiles = true,
  actor,
  session,
}) {
  if (quote.status === "CANCELLED")
    throw conflict(`${quote.number} is cancelled.`);

  /*
   * Derived from the chain, not read from the flag. Emailing a superseded revision sends the
   * customer figures nobody stands behind — but refusing to email a document that was never
   * revised, because its chain could not be read, is worse. See recordCustomerResponse.
   */
  await ensureRooted(quote, session);
  const state = await revisionState(quote, session);
  if (!state.isCurrent) {
    throw conflict(
      `${quote.number} has been superseded by ${state.currentNumber || "a newer revision"} — send that instead.`,
    );
  }

  if (quote.inquirySource) {
    const { validateLinkedQuotation } = await import("./orderInquiry.js");
    const linked = await validateLinkedQuotation({ quote, session });
    if (linked.fingerprint !== quote.inquiryCostingFingerprint) throw conflict("The inquiry costing changed. Revise this quotation before sending.");
  }
  // Sending is what freezes the document: from here the customer holds these figures.
  lockQuotation(quote, quote.isLocked ? quote.lockReason : "SENT", actor);

  const pdf = await generatePdf({
    quote,
    actor,
    force: !quote.pdfFile,
    watermark: null,
  });
  /* The copy the customer receives leaves locked and registered (pdf/protect.js). */
  const { protectPdf } = await import("./pdf/protect.js");
  const buffer = await protectPdf(pdf.buffer || (await fileService.readBuffer(pdf.fileId)), {
    kind: "QUOTATION", number: quote.number, plant: quote.plant, actor, channel: "EMAIL",
  });

  const attachments = [
    {
      filename: `${String(quote.number).replace(/[/\\]/g, "-")}.pdf`,
      content: buffer,
      contentType: "application/pdf",
      fileId: pdf.fileId,
      source: "GENERATED_PDF",
    },
  ];

  /* Anything that could not be merged rides along as a separate attachment. */
  if (includeSeparateFiles) {
    const separate = orderedAnnexures(quote).filter(
      (a) => a.includeInPdf === false,
    );
    for (const a of separate) {
      try {
        attachments.push({
          filename: a.name,
          content: await fileService.readBuffer(a.file),
          contentType: a.mimeType,
          fileId: a.file,
          source: "ANNEXURE",
        });
      } catch (err) {
        console.error(
          `[sales] skipping unreadable attachment ${a.name}:`,
          err.message,
        );
      }
    }
  }

  const customer = await mongoose
    .model("Customer")
    .findById(quote.customer)
    .lean();
  const vars = {
    customerName: customer?.name,
    quotationNumber: quote.number,
    amount: new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: quote.currency || "INR",
    }).format(quote.grandTotal),
    validUntil: quote.validUntil
      ? new Date(quote.validUntil).toLocaleDateString("en-IN")
      : "",
    salesPerson: actor?.name,
    revision: quote.revisionNo ? `Revision ${quote.revisionNo}` : "",
  };

  /*
   * No accept/decline buttons in the mail. Acceptance is recorded here by an authenticated
   * Sales user or administrator — the customer replies, calls or sends a PO, and someone
   * enters it — so a link that let an unauthenticated recipient commit the company would be
   * a different control model from the one this module implements.
   */
  /* What the person typed is text: escaped, line breaks kept (round 122). */
  const html = body
    ? textToHtml(renderTemplate(body, vars))
    : `
    <p>Dear ${vars.customerName || "Sir/Madam"},</p>
    <p>Please find attached our quotation <strong>${quote.number}</strong>${quote.revisionNo ? ` (revision ${quote.revisionNo})` : ""} for ${vars.amount}, valid until ${vars.validUntil}.</p>
    <p>Do reply to this email with your confirmation or any questions.</p>`;

  const log = await sendDocumentEmail({
    entityType: "Quotation",
    entity: quote,
    to: to || [customer?.email].filter(Boolean),
    cc,
    bcc,
    subject:
      subject ||
      `Quotation ${quote.number}${quote.revisionNo ? ` — Revision ${quote.revisionNo}` : ""}`,
    bodyHtml: html,
    attachments,
    decisionLinks: false,
    templateCode: "QUOTATION_SEND",
    actor,
    session,
  });

  quote.sentAt = quote.sentAt || new Date();
  quote.sentBy = actor._id;
  quote.lastEmail = log._id;
  quote.emailCount = (quote.emailCount || 0) + 1;
  if (quote.status === "DRAFT")
    pushStatus(quote, "SENT", {
      by: actor,
      reason: `Emailed to ${log.to.join(", ")}`,
    });
  await quote.save({ session });

  if (quote.lead) await touchLead(quote.lead, session);
  return { quote, emailLog: log, merged: pdf.merged, skipped: pdf.skipped };
}

/* ------------------------------------------------------------------ *
 * Customer decision
 * ------------------------------------------------------------------ */

/**
 * Records accept / reject / revision-requested against this exact revision.
 *
 * The decision is stored against the revision the customer actually saw, never rolled up to
 * the chain, because "they accepted the quotation" is meaningless when three versions exist
 * at different prices.
 *
 * Acceptance is an internal act: an authenticated Sales user or administrator records that
 * the customer confirmed by phone, email or PO, and `actor` is always that person.
 *
 * A lead may hold several accepted quotations — different machines, different scopes — so
 * acceptance marks the lead as won without closing it to further business.
 */
export async function recordCustomerResponse({
  quote,
  action,
  comments,
  channel = "INTERNAL",
  respondentName,
  respondentEmail,
  rejectionReason,
  competitorName,
  competitorPrice,
  poNumber,
  poDate,
  requestedChanges,
  ip,
  userAgent,
  actor,
  emailLog,
  session,
}) {
  /*
   * These were plain `new Error`s, which is why an accept that hit a business
   * rule came back as a bare 500 and the browser showed "Something went wrong
   * at our end" — the error handler passes `err.message` through, but the
   * frontend replaces any 5xx with its own copy, so the sentence explaining
   * what was actually wrong never reached the person who needed it.
   *
   * A rule the user broke is a 409, not a server fault. Same words, right
   * status, and the message survives.
   */
  if (quote.customerDecision === "ACCEPTED") {
    throw conflict(
      `${quote.number} has already been accepted. Raise a new quotation for anything further.`,
    );
  }
  if (quote.status === "CANCELLED") throw conflict(`${quote.number} is cancelled.`);

  /*
   * Derived, not read from the flag.
   *
   * `!quote.isLatestRevision` was the original guard, and it refused a quotation that had
   * never been revised: rootQuotation was missing from the compiled schema, so the value
   * never reached the hydrated document and undefined read as "superseded". Every acceptance
   * in the database failed the same way.
   *
   * Comparing revision numbers within the chain cannot fail like that — an empty chain means
   * this is the only revision, which is exactly what it should mean.
   */
  await ensureRooted(quote, session);
  const state = await revisionState(quote, session);
  if (!state.isCurrent) {
    throw conflict(
      `${quote.number} has been superseded by ${state.currentNumber || "a newer revision"} — ` +
        "record the response against that one.",
    );
  }

  const [response] = await CustomerResponse.create(
    [
      {
        quotation: quote._id,
        rootQuotation: chainIdOf(quote),
        lead: quote.lead,
        customer: quote.customer,
        revisionNo: quote.revisionNo,
        action,
        channel,
        comments,
        requestedChanges,
        rejectionReason,
        competitorName,
        competitorPrice,
        poNumber,
        poDate,
        respondentName,
        respondentEmail,
        ipAddress: ip,
        userAgent,
        recordedBy: actor?._id,
        emailLog,
      },
    ],
    session ? { session } : {},
  );

  quote.customerDecision = action;
  quote.decisionAt = new Date();
  quote.latestResponse = response._id;
  if (poNumber) {
    quote.customerPoNumber = poNumber;
    quote.customerPoDate = poDate;
  }

  /* Acceptance freezes the revision even if it was never emailed from here — someone
   * accepted these exact figures, and a document an outside party has agreed to is not
   * something anyone should be able to edit afterwards. */
  if (action === "ACCEPTED")
    lockQuotation(quote, quote.isLocked ? quote.lockReason : "ACCEPTED", actor);

  const statusFor = {
    ACCEPTED: "ACCEPTED",
    REJECTED: "REJECTED",
    REVISION_REQUESTED: "REVISION_REQUESTED",
  };
  pushStatus(quote, statusFor[action], {
    by: actor,
    reason: `${actor?.name || "Recorded internally"}${channel ? ` (${channel.toLowerCase().replace(/_/g, " ")})` : ""}: ${comments || action}`,
  });
  await quote.save({ session });

  const verb = {
    ACCEPTED: "accepted",
    REJECTED: "declined",
    REVISION_REQUESTED: "asked for changes to",
  }[action];

  await timeline.response({
    lead: quote.lead,
    customer: quote.customer,
    action,
    title: `Customer ${verb} ${quote.number}`,
    body: comments || (rejectionReason ? `Reason: ${rejectionReason}` : ""),
    entityType: "Quotation",
    entityId: quote._id,
    entityNumber: quote.number,
    badge: action,
    amount: quote.grandTotal,
    actor,
    isSystem: false,
    session,
    meta: {
      channel,
      respondentName,
      poNumber,
      revisionNo: quote.revisionNo,
      recordedBy: actor?.name,
    },
  });

  await notify({
    recipients: [quote.owner, quote.createdBy].filter(Boolean),
    type: `QUOTATION_${action}`,
    severity:
      action === "ACCEPTED"
        ? "SUCCESS"
        : action === "REJECTED"
          ? "CRITICAL"
          : "WARNING",
    title: `${quote.number} — customer ${verb} it`,
    body:
      action === "ACCEPTED"
        ? "Ready to punch an order."
        : comments || rejectionReason || "",
    entityType: "Quotation",
    entityId: quote._id,
    entityNumber: quote.number,
    link: `/sales/quotations/${quote._id}`,
    lead: quote.lead,
  });

  if (quote.lead)
    await syncLeadOutcome(quote.lead, {
      action,
      rejectionReason,
      comments,
      competitorName,
      session,
    });

  await audit({
    action: `CUSTOMER_${action}`,
    entityType: "Quotation",
    entityId: quote._id,
    entityNumber: quote.number,
    actor,
    message: comments,
    meta: { channel, ip, respondentEmail, revisionNo: quote.revisionNo },
  });

  return { quote, response };
}

/* ------------------------------------------------------------------ *
 * Cancel
 * ------------------------------------------------------------------ */

export async function cancelQuotation({ quote, reason, actor, session }) {
  if (quote.salesOrder) {
    const { freeIfOrderCancelled } = await import("./orderService.js");
    await freeIfOrderCancelled({ quote, actor, session });
  }
  if (quote.salesOrder)
    throw conflict(
      `${quote.number} has an order against it — cancel the order first.`,
    );
  /* Money received against it must be reversed (or refunded) first, or it would sit on a dead quotation. */
  const root = quote.rootQuotation || quote._id;
  const held = await mongoose.model("CustomerReceipt").find({ rootQuotation: root, status: { $in: ["DRAFT", "POSTED"] } }).select("number amount status").session(session || null).lean();
  if (held.length) {
    const total = held.reduce((t, r) => t + Number(r.amount || 0), 0);
    throw conflict(
      `₹${total.toLocaleString("en-IN")} is recorded against ${quote.number} (${held.map((r) => r.number).join(", ")}). Finance must reverse or cancel those receipts before the quotation can be cancelled.`,
    );
  }
  quote.cancelledAt = new Date();
  quote.cancelledBy = actor._id;
  quote.cancelReason = reason;
  pushStatus(quote, "CANCELLED", { by: actor, reason });
  await quote.save({ session });

  /*
   * Cancelling the current revision hands currency back to the newest live one, so the chain
   * is not left with every member superseded and nothing current. A cancelled revision
   * supersedes nothing — see quotationChain.
   */
  const state = await revisionState(quote, session);
  const live = state.chain.filter(
    (r) => r.status !== "CANCELLED" && String(r._id) !== String(quote._id),
  );
  const heir = live[live.length - 1];
  if (heir) {
    await Q().updateOne(
      { _id: heir._id },
      {
        $set: { isLatestRevision: true },
        $unset: { supersededBy: "", supersededAt: "" },
      },
      session ? { session } : {},
    );
  }

  await timeline.quotation({
    lead: quote.lead,
    customer: quote.customer,
    action: "CANCELLED",
    title: `${quote.number} cancelled`,
    body: reason,
    entityType: "Quotation",
    entityId: quote._id,
    entityNumber: quote.number,
    badge: "CANCELLED",
    actor,
    session,
  });
  await audit({
    action: "CANCEL",
    entityType: "Quotation",
    entityId: quote._id,
    entityNumber: quote.number,
    actor,
    message: reason,
  });
  return quote;
}

/* ------------------------------------------------------------------ *
 * Lead roll-up
 * ------------------------------------------------------------------ */

async function touchLead(leadId, session) {
  await mongoose
    .model("Lead")
    .updateOne(
      { _id: leadId },
      { $set: { lastActivityAt: new Date() } },
      session ? { session } : {},
    );
}

/**
 * Moves the lead's stage in response to a customer decision.
 *
 * A lead is won once anything on it is accepted, and stays won however many further
 * quotations are in play — the brief requires several accepted quotations on one lead, so
 * acceptance must not close the lead to more business. It is only lost when every quotation
 * on it has been declined, because one rejection out of three is a lost quotation, not a
 * lost customer.
 */
async function syncLeadOutcome(
  leadId,
  { action, rejectionReason, comments, competitorName, session },
) {
  const Lead = mongoose.model("Lead");
  const Quotation = Q();

  if (action === "ACCEPTED") {
    await Lead.updateOne(
      { _id: leadId },
      {
        $set: { stage: "WON", lastActivityAt: new Date() },
      },
      session ? { session } : {},
    );
    return;
  }

  if (action !== "REJECTED") {
    await touchLead(leadId, session);
    return;
  }

  const live = await Quotation.countDocuments({
    lead: leadId,
    deletedAt: null,
    /*
     * `$ne: false`, not `true`. A document whose flag was never persisted has it absent, and
     * an equality match counted zero live quotations — marking the lead LOST on the first
     * rejection even when other quotations were still open.
     */
    isLatestRevision: { $ne: false },
    status: { $nin: ["CANCELLED", "REJECTED"] },
  });

  if (live === 0) {
    await Lead.updateOne(
      { _id: leadId },
      {
        $set: {
          stage: "LOST",
          lostReason: rejectionReason || "OTHER",
          lostReasonNote: comments,
          competitorName,
          lostAt: new Date(),
          lastActivityAt: new Date(),
        },
      },
      session ? { session } : {},
    );
  } else {
    await touchLead(leadId, session);
  }
}

export default {
  createQuotation,
  duplicateQuotation,
  updateQuotation,
  createRevision,
  revisionChain,
  isEditable,
  assertEditable,
  lockQuotation,
  generatePdf,
  sendQuotation,
  recordCustomerResponse,
  cancelQuotation,
};
