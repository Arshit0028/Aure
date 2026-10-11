import mongoose from "mongoose";
import { TermsTemplate } from "../models/salesCrm.js";
import { badRequest, conflict } from "../utils/errors.js";

/**
 * Terms and conditions: the library, and the copy that goes out.
 *
 * ── The bug this exists to prevent ────────────────────────────────────────
 *
 * A quotation used to point at a template by reference. That reads fine until
 * somebody edits the template — at which point every quotation ever issued
 * silently starts saying something different, including ones a customer signed
 * eighteen months ago. Change the payment terms from 50% advance to 30% and the
 * archive now claims you offered 30% to everyone, retroactively.
 *
 * On a ₹8 crore transformer order, "what did the terms actually say" is a
 * question with a legal answer, and a reference cannot give it.
 *
 * So terms are frozen the same way product lines are: the clauses are copied
 * onto the quotation when it is issued, and the copy is what prints. The
 * template reference stays for traceability — "this came from TPL-STD v3" — but
 * it is a label on the copy, not the source of the text.
 *
 * ── Why editing a clause on one quotation is allowed ──────────────────────
 *
 * Because it happens, constantly. A customer negotiates 60 days instead of 30
 * and the salesperson needs to say so without an engineer publishing a template
 * revision. Editing the frozen copy changes that document alone; the master is
 * untouched, and `termsCustomised` records that the two no longer agree so a
 * reviewer can see at a glance which quotations went out on bespoke terms.
 */

/* -------------------------------------------------------------------------- *
 * Choosing a template
 * -------------------------------------------------------------------------- */

/**
 * The template that should apply, most specific first.
 *
 * A customer-specific approved template beats the general default, because a
 * customer who negotiated their own terms expects to see them without anyone
 * remembering to pick them. Only APPROVED templates are ever offered — a draft
 * is somebody's work in progress, and work in progress does not go to
 * customers.
 */
export async function resolveTemplate({ customer, documentType = "Quotation" } = {}) {
  const base = { isActive: true, status: "APPROVED", appliesTo: documentType };

  if (customer) {
    const specific = await TermsTemplate.findOne({ ...base, customer })
      .sort({ version: -1 })
      .lean();
    if (specific) return specific;
  }

  return TermsTemplate.findOne({ ...base, customer: { $in: [null, undefined] }, isDefault: true })
    .sort({ version: -1 })
    .lean();
}

/* -------------------------------------------------------------------------- *
 * Freezing
 * -------------------------------------------------------------------------- */

/**
 * Copies a template's terms onto a document.
 *
 * Returns the frozen block rather than writing it, so the caller decides when
 * it lands — freezing belongs at issue time, not at every save, or a draft
 * being edited would pin terms that are still being chosen.
 */
export function freezeTerms(template) {
  if (!template) return null;

  return {
    termsTemplate: template._id,
    termsTemplateCode: template.code,
    termsTemplateVersion: template.version ?? 1,
    termsFrozenAt: new Date(),
    termsCustomised: false,
    /* Copied, not referenced. Sort order is resolved here so the print layer
       never has to re-sort and never disagrees about clause numbering.

       `frozenTerms`, not `terms`: the Quotation already carries a live `terms`
       clause array that quotationService writes, and reusing the name replaced
       it on the schema. */
    frozenTerms: {
      paymentTerms: template.paymentTerms || "",
      deliveryTerms: template.deliveryTerms || "",
      warrantyTerms: template.warrantyTerms || "",
      clauses: [...(template.clauses || [])]
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
        .map((c, i) => ({
          seq: i + 1,
          heading: c.heading || "",
          body: c.body || "",
        })),
    },
  };
}

/**
 * Freezes terms onto a document if they are not already frozen.
 *
 * Idempotent on purpose. Issuing, re-sending and regenerating a PDF all pass
 * through here, and only the first of them should decide what the terms say.
 */
export async function ensureFrozen(doc, { documentType = "Quotation", force = false } = {}) {
  if (doc.termsFrozenAt && !force) return doc;

  const template = doc.termsTemplate
    ? await TermsTemplate.findById(doc.termsTemplate).lean()
    : await resolveTemplate({ customer: doc.customer, documentType });

  if (!template) {
    throw badRequest(
      "No approved terms template applies to this document. Create one under Setup → Terms & Conditions, " +
      "or mark an existing one as the default, before issuing.",
    );
  }

  Object.assign(doc, freezeTerms(template));
  return doc;
}

/**
 * Edits the frozen terms on one document.
 *
 * The master is never touched. `termsCustomised` is set so a reviewer can find
 * every quotation that went out on bespoke terms without diffing each one
 * against its template.
 */
export function customiseTerms(doc, patch = {}) {
  if (!doc.termsFrozenAt) {
    throw conflict("Terms have not been frozen on this document yet — issue it first, then adjust.");
  }

  const terms = doc.frozenTerms || {};
  if (patch.paymentTerms != null) terms.paymentTerms = patch.paymentTerms;
  if (patch.deliveryTerms != null) terms.deliveryTerms = patch.deliveryTerms;
  if (patch.warrantyTerms != null) terms.warrantyTerms = patch.warrantyTerms;

  if (Array.isArray(patch.clauses)) {
    terms.clauses = patch.clauses.map((c, i) => ({
      seq: i + 1,
      heading: c.heading || "",
      body: c.body || "",
    }));
  }

  doc.frozenTerms = terms;
  doc.termsCustomised = true;
  doc.termsCustomisedAt = new Date();
  return doc;
}

/* -------------------------------------------------------------------------- *
 * Template lifecycle
 * -------------------------------------------------------------------------- */

/**
 * A new revision of a template.
 *
 * An approved template is never edited in place, for the same reason an
 * approved BOM is not: documents issued under it claim it said something, and
 * editing rewrites that claim. A revision is a new row carrying its own version
 * and its own approval.
 */
export async function reviseTemplate({ id, changes = {}, changeReason, actor }) {
  const current = await TermsTemplate.findById(id).lean();
  if (!current) throw badRequest("That terms template does not exist.");

  if (current.status !== "APPROVED") {
    throw conflict(
      `${current.code} is still ${current.status.toLowerCase()} — edit it directly rather than revising it. ` +
      "Revisions exist to preserve what approved templates said.",
    );
  }
  if (!changeReason?.trim()) {
    throw badRequest("A revision needs a reason. Six months from now it is the only thing explaining why the terms changed.");
  }

  const next = await TermsTemplate.create({
    ...current,
    _id: undefined,
    code: current.code,
    version: (current.version ?? 1) + 1,
    supersedes: current._id,
    changeReason: changeReason.trim(),
    status: "DRAFT",
    approvedBy: undefined,
    approvedAt: undefined,
    isDefault: false,
    createdBy: actor?._id,
    ...changes,
  });

  return next;
}

/**
 * Management approval, and activation.
 *
 * Approving a template makes it the one new quotations freeze from. The
 * previous version stays active in every document already issued under it —
 * that is the whole point — but stops being offered for new ones.
 */
export async function approveTemplate({ id, makeDefault = true, actor }) {
  const tpl = await TermsTemplate.findById(id);
  if (!tpl) throw badRequest("That terms template does not exist.");
  if (tpl.status === "APPROVED") throw conflict(`${tpl.code} v${tpl.version} is already approved.`);

  tpl.status = "APPROVED";
  tpl.approvedBy = actor?._id;
  tpl.approvedAt = new Date();

  if (makeDefault) {
    /* One default per audience. A customer-specific template defaults within
       that customer; a general one defaults across everything without a
       customer of its own. */
    const scope = tpl.customer ? { customer: tpl.customer } : { customer: { $in: [null, undefined] } };
    await TermsTemplate.updateMany(
      { ...scope, _id: { $ne: tpl._id } },
      { $set: { isDefault: false } },
    );
    tpl.isDefault = true;
  }

  await tpl.save();
  return tpl;
}

export default {
  resolveTemplate,
  freezeTerms,
  ensureFrozen,
  customiseTerms,
  reviseTemplate,
  approveTemplate,
};
