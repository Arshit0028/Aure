#!/usr/bin/env node
/**
 * Why does accepting a quotation fail?
 *
 * The browser shows "Something went wrong at our end" because the frontend
 * replaces any 5xx with its own copy. The server log has the real error, but
 * only if you happen to be looking at the right terminal at the right moment.
 *
 * This walks the same path `recordCustomerResponse` walks — in the same order,
 * with the same document — and stops at the first step that throws, printing
 * what actually went wrong and where.
 *
 * It writes nothing. Every mutation happens on an in-memory copy and the save
 * at the end is a validation-only pass, so running it against production data
 * is safe.
 *
 *   node src/seed/diagnoseAccept.js QT/2026/00001
 *   node src/seed/diagnoseAccept.js            # picks the most recent draft
 */

import mongoose from "mongoose";
import { env } from "../config/env.js";
import "../models/index.js";

const wanted = process.argv[2];

const step = (n, what) => console.log(`\n${n}. ${what}`);
const ok = (msg) => console.log(`   ok — ${msg}`);
const fail = (err, where) => {
  console.log(`\n   ✗ FAILED HERE — ${where}`);
  console.log(`   ${err.name}: ${err.message}`);
  if (err.errors) {
    for (const [field, e] of Object.entries(err.errors)) {
      console.log(`     · ${field}: ${e.message}`);
    }
  }
  if (err.path) console.log(`     path: ${err.path}, value: ${JSON.stringify(err.value)}`);
  console.log("\n   Stack:");
  console.log(
    String(err.stack || "")
      .split("\n")
      .slice(1, 8)
      .map((l) => `     ${l.trim()}`)
      .join("\n"),
  );
};

async function main() {
  /* A version banner, because the last run of this script produced output from a
     previous copy and there was no way to tell from the output alone. */
  console.log("\ndiagnoseAccept v2 — includes the pre('save') lock-guard check (step 5b)");

  await mongoose.connect(env.mongoUri);
  console.log(`Connected to ${mongoose.connection.name}`);

  /* The upgrade recompiles the sales models. Without it this script inspects
     the pre-upgrade classes, which is exactly the stale-model trap that makes
     added fields read as undefined. */
  try {
    const { applySalesUpgrade } = await import("../models/salesUpgrade.js");
    applySalesUpgrade();
    console.log("Sales upgrade applied.");
  } catch (err) {
    console.log(`Could not apply the sales upgrade: ${err.message}`);
  }

  const Quotation = mongoose.model("Quotation");
  const CustomerResponse = mongoose.models.CustomerResponse;

  const quote = wanted
    ? await Quotation.findOne({ number: wanted })
    : await Quotation.findOne({ customerDecision: { $ne: "ACCEPTED" } }).sort({ createdAt: -1 });

  if (!quote) {
    console.log(`\nNo quotation found${wanted ? ` with number ${wanted}` : ""}.\n`);
    return mongoose.disconnect();
  }

  console.log(`\nQuotation ${quote.number}`);
  console.log(`  status            ${quote.status}`);
  console.log(`  customerDecision  ${quote.customerDecision}`);
  console.log(`  revisionNo        ${quote.revisionNo}`);
  console.log(`  isLatestRevision  ${quote.isLatestRevision}`);
  console.log(`  rootQuotation     ${quote.rootQuotation || "(missing)"}`);
  console.log(`  isLocked          ${quote.isLocked}`);
  console.log(`  lines             ${(quote.lines || []).length}`);

  /* --- what the schema actually allows, after the upgrade ----------------- */
  step(1, "Schema paths the accept path writes to");
  const paths = [
    "status", "customerDecision", "decisionAt", "latestResponse",
    "isLocked", "lockedAt", "lockedBy", "lockReason", "contentHash",
    "statusHistory", "terms", "frozenTerms",
  ];
  for (const p of paths) {
    const sp = Quotation.schema.path(p);
    const kind = sp?.instance || (sp ? sp.constructor.name : "NOT DECLARED");
    const enums = sp?.enumValues?.length ? ` [${sp.enumValues.join(", ")}]` : "";
    console.log(`   ${p.padEnd(18)} ${kind}${enums}`);
  }

  const statusPath = Quotation.schema.path("status");
  if (statusPath?.enumValues?.length && !statusPath.enumValues.includes("ACCEPTED")) {
    console.log("\n   ✗ `ACCEPTED` is not in the status enum — that is the bug.");
    console.log("     widenStatusEnum in salesUpgrade.js did not run, or ran against a stale model.");
  }

  const termsPath = Quotation.schema.path("terms");
  if (termsPath && termsPath.instance !== "Array" && !termsPath.$isMongooseDocumentArray) {
    console.log("\n   ✗ `terms` is not an array. contentHash() calls doc.terms.map() and will throw.");
  }

  /* --- replay, in order --------------------------------------------------- */
  const actor = { _id: quote.createdBy || quote.owner, name: "diagnostic" };

  step(2, "Is this the current revision?");
  try {
    const chain = await Quotation.find({
      $or: [{ rootQuotation: quote.rootQuotation || quote._id }, { _id: quote._id }],
    }).select("number revisionNo").lean();
    const highest = Math.max(...chain.map((c) => c.revisionNo ?? 0), 0);
    ok(`${chain.length} in the chain, highest revision ${highest}, this one ${quote.revisionNo ?? 0}`);
    if ((quote.revisionNo ?? 0) < highest) {
      console.log("   ! superseded — the service would refuse this, with a message");
    }
  } catch (err) { return fail(err, "reading the revision chain"), mongoose.disconnect(); }

  step(3, "Would the CustomerResponse row validate?");
  try {
    const probe = new CustomerResponse({
      quotation: quote._id,
      rootQuotation: quote.rootQuotation || quote._id,
      lead: quote.lead,
      customer: quote.customer,
      revisionNo: quote.revisionNo,
      action: "ACCEPTED",
      channel: "INTERNAL",
      recordedBy: actor._id,
    });
    await probe.validate();
    ok("valid (this is the part that is already succeeding for you)");
  } catch (err) { return fail(err, "validating the CustomerResponse"), mongoose.disconnect(); }

  step(4, "contentHash() — runs inside lockQuotation, before the save");
  try {
    const { contentHash } = await import("../services/salesTotals.js");
    const hash = contentHash(quote);
    ok(`hash ${String(hash).slice(0, 16)}…`);
  } catch (err) {
    fail(err, "contentHash() — this runs before quote.save(), which is why the response row survives and the quotation does not");
    return mongoose.disconnect();
  }

  step(5, "The mutations, then validate (nothing is written)");
  try {
    quote.customerDecision = "ACCEPTED";
    quote.decisionAt = new Date();
    quote.isLocked = true;
    quote.lockedAt = new Date();
    quote.lockedBy = actor._id;
    quote.lockReason = "ACCEPTED";
    quote.statusHistory = quote.statusHistory || [];
    quote.statusHistory.push({
      from: quote.status, to: "ACCEPTED", at: new Date(),
      by: actor._id, byName: actor.name, reason: "diagnostic",
    });
    quote.status = "ACCEPTED";

    await quote.validate();
    ok("the document validates");
  } catch (err) {
    fail(err, "quote.validate() — this is what quote.save() would have thrown");
    return mongoose.disconnect();
  }

  /*
   * The step validate() cannot reach.
   *
   * `doc.validate()` runs pre('validate') hooks. It does NOT run pre('save')
   * hooks — and salesUpgrade.js registers `guardLockedQuotation` as pre('save'),
   * which refuses any modified path outside an allow-list once isLocked is true.
   *
   * recordCustomerResponse sets isLocked itself, immediately before saving, so
   * the guard inspects the very save that records the acceptance. If anything
   * outside that list is dirty, the save throws, the CustomerResponse row that
   * was written a moment earlier stays, and the quotation does not change —
   * exactly the symptom.
   */
  step("5b", "pre('save') lock guard — the part validate() does not run");
  try {
    const ALLOWED = new Set([
      "status", "statusHistory", "isLatestRevision", "supersededBy", "supersededAt",
      "sentAt", "sentBy", "lastEmail", "emailCount", "firstOpenedAt", "openCount",
      "customerDecision", "decisionAt", "latestResponse", "customerPoNumber",
      "customerPoDate", "proformaInvoice", "salesOrder", "pdfFile", "pdfGeneratedAt",
      "pdfContentHash", "pdfPageCount", "approval", "updatedAt", "updatedBy",
      "attachments", "cancelledAt", "cancelledBy", "cancelReason", "deletedAt",
      "deletedBy", "internalNotes", "isLocked", "lockedAt", "lockedBy", "lockReason",
      "contentHash", "rootQuotation",
    ]);

    const dirty = quote.modifiedPaths();
    console.log(`   modified paths: ${dirty.join(", ") || "(none)"}`);

    const illegal = dirty.filter((p) => !ALLOWED.has(p.split(".")[0]));
    if (illegal.length) {
      console.log(`\n   ✗ THE BUG — the lock guard would refuse this save.`);
      console.log(`   Illegal paths: ${illegal.join(", ")}`);
      console.log(`\n   guardLockedQuotation in models/salesUpgrade.js allows only the paths a`);
      console.log(`   customer response is supposed to touch. These are outside that list, so`);
      console.log(`   the hook throws and quote.save() never completes — while the`);
      console.log(`   CustomerResponse row written moments earlier survives.`);
      console.log(`\n   Fix: add ${illegal.map((p) => `"${p.split(".")[0]}"`).join(", ")} to the allow-list,`);
      console.log(`   or stop whatever is dirtying them before the save.`);
    } else {
      ok("every modified path is on the allow-list — the guard would let this through");
      console.log("\n   Then the throw is elsewhere. Run the accept again and read the");
      console.log("   requestId from the browser, then find that line in the server log.");
    }
  } catch (err) {
    fail(err, "running the lock-guard check");
  }

  step(6, "timeline.response()");
  try {
    const { timeline } = await import("../services/leadTimeline.js");
    if (typeof timeline?.response !== "function") {
      console.log("   ! timeline.response is not a function — quotationService calls it right after the save,");
      console.log("     so a missing export throws exactly where your symptom points.");
    } else {
      ok("timeline.response present (not invoked here — it writes)");
    }
  } catch (err) { fail(err, "importing the timeline service"); }

  console.log("\nDone. Nothing was written.\n");
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("\nDiagnostic itself failed:", err);
  process.exit(1);
});
