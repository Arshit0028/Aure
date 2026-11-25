import { WorkOrder, Inspection, SalesOrder } from "../models/index.js";
import { recordAudit } from "./audit.js";
import { announceAsync } from "./notificationCentre.js";
import fgs from "./finishedGoods.js";
import { ensureReleased, explainFgBlock } from "./fgAutoRelease.js"; /* fg-auto-release */
import { openFinalInspection } from "./inspectionService.js";
import { conflict, notFound, badRequest } from "../utils/errors.js";

/**
 * Where a work order goes after the floor has finished with it.
 *
 * `COMPLETED` used to be terminal, which meant the work order vanished from
 * every screen at exactly the point four more departments still had something
 * to do with it. Quality has to inspect it, accounts has to invoice it, sales
 * has to release it and the store has to ship it — and none of that was
 * tracked anywhere the next desk could see.
 *
 * ── Each step is a gate, not a status ─────────────────────────────────────
 *
 * Every function here refuses to run when its precondition is unmet, and says
 * which one. The alternative — a stage dropdown anyone can set — is how a work
 * order gets invoiced before it has been inspected, and the first anyone knows
 * is a customer complaint about a transformer that was never tested.
 *
 * ── What this deliberately does not own ───────────────────────────────────
 *
 * The goods. Where the transformer physically is — quarantine, finished goods,
 * on a lorry — is stock, tracked in the ledger by finishedGoods.js. This tracks
 * the paperwork. Conflating the two is how an ERP ends up claiming stock it has
 * already shipped: the work order says CLOSED and the ledger still holds it.
 */

/**
 * The floor picks the work order up.
 *
 * Production already began implicitly the moment material was fully issued,
 * which is right as a default — a work order sitting in MATERIAL_READY with
 * everything issued is not waiting on anything. But implicit means there is
 * no button, no timestamp anyone chose, and no way to start a job the store
 * has only part-issued because the rest is on order and the first operation
 * does not need it.
 *
 * So it is also an action. Idempotent: starting something already started
 * returns it unchanged rather than resetting the clock.
 */
export async function startProduction({ workOrder, notes, actor, session }) {
  const wo = await WorkOrder.findById(workOrder);
  if (!wo) throw notFound("Work order not found");

  if (wo.productionStage === "IN_PRODUCTION") return { workOrder: wo, alreadyStarted: true };

  if (!["MATERIAL_READY", "MATERIAL_CHECK", "MATERIAL_SHORTAGE", "READY_FOR_PRODUCTION"].includes(wo.productionStage)) {
    throw conflict(
      `${wo.number} is ${wo.productionStage.toLowerCase().replace(/_/g, " ")}. ` +
      "Only a work order waiting on material can be started.",
    );
  }

  /*
   * Nothing issued at all is refused. Part-issued is allowed, because a long
   * job legitimately starts on the material it has — but a work order with an
   * empty floor has nothing to build with, and starting it only makes the
   * board lie about where the work is.
   */
  const anyIssued = (wo.components || []).some(
    (c) => Number(c.issuedQty || 0) - Number(c.returnedQty || 0) > 0,
  );
  if (!anyIssued) {
    throw conflict(
      `No material has been issued against ${wo.number} yet. The store issues first — ` +
      "starting a work order with an empty floor only makes the board say work is happening when it is not.",
    );
  }

  wo.productionStage = "IN_PRODUCTION";
  wo.actualStart = wo.actualStart || new Date();
  await wo.save({ session });

  await recordAudit({
    action: "RELEASE", module: "production", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: `Production started${notes ? ` — ${notes}` : ""}`,
  });

  announceAsync("WorkOrder.productionStarted", wo, { actor });
  return { workOrder: wo, alreadyStarted: false };
}

/**
 * The floor says it has finished building.
 *
 * There was no such action. A work order reached COMPLETED only implicitly,
 * which meant the supervisor had no way to say "this is done" and the screen
 * had nothing to show between IN_PRODUCTION and inspection.
 *
 * Deliberately separate from the last production entry. A work order can book
 * its final operation and still be waiting for a cover, a nameplate, or a
 * second shift to finish the wiring — and the person who knows that is the
 * supervisor, not the entry.
 */
export async function completeProduction({ workOrder, producedQty, notes, actor, session }) {
  const wo = await WorkOrder.findById(workOrder);
  if (!wo) throw notFound("Work order not found");

  if (wo.productionStage !== "IN_PRODUCTION") {
    throw conflict(
      `${wo.number} is ${wo.productionStage.toLowerCase().replace(/_/g, " ")}, not on the floor. ` +
      "Only a work order in production can be completed.",
    );
  }

  const built = producedQty != null ? Number(producedQty) : Number(wo.producedQty || 0);
  if (!(built > 0)) {
    throw conflict(
      `Nothing has been booked against ${wo.number}. Record the production entries first — ` +
      "completing a work order that built nothing leaves quality with no quantity to inspect.",
    );
  }

  /*
   * Short of the order is allowed and recorded, not refused. A run that yields
   * nine of ten is a real outcome, and forcing the supervisor to either lie or
   * leave the work order open helps nobody — but the shortfall should be on
   * the record rather than discovered at dispatch.
   */
  const short = Math.max(0, Number(wo.quantity || 0) - built);

  wo.producedQty = built;
  wo.productionStage = "COMPLETED";
  wo.actualEnd = new Date();
  wo.completionNotes = notes;
  await wo.save({ session });

  await recordAudit({
    action: "UPDATE", module: "production", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message:
      `Production complete — ${built} of ${wo.quantity} built` +
      (short > 0 ? `, ${short} short` : "") +
      (notes ? `. ${notes}` : ""),
  });

  announceAsync("WorkOrder.productionComplete", wo, { actor, producedQty: built, short });
  return { workOrder: wo, producedQty: built, short };
}

/**
 * Production says it is built; it goes to quality.
 *
 * Deliberately not automatic on the last production entry. A work order can
 * book its final operation and still be waiting for a cover, a nameplate or a
 * second shift to finish the wiring, and the person who knows that is the
 * supervisor, not the entry.
 */
export async function sendToInspection({ workOrder, notes, actor, session }) {
  const wo = await WorkOrder.findById(workOrder);
  if (!wo) throw notFound("Work order not found");

  if (!["IN_PRODUCTION", "COMPLETED"].includes(wo.productionStage)) {
    throw conflict(
      `${wo.number} is ${wo.productionStage.toLowerCase().replace(/_/g, " ")}. ` +
      "Only a work order the floor has been building can go to inspection.",
    );
  }
  if (!(wo.producedQty > 0)) {
    throw conflict(
      `Nothing has been booked against ${wo.number} yet. Record the production entries first — ` +
      "quality needs to know what quantity it is inspecting.",
    );
  }
  /* Every operation marked for inspection inspected and passed first (O2C-502) — this path skips the completion check. */
  await (await import("./o2c/quality.js")).assertStageCleared(wo);

  wo.productionStage = "INSPECTION";
  wo.status = "COMPLETED";
  wo.sentToInspectionAt = new Date();
  await wo.save({ session });

  /*
   * Raise the inspection now, not later.
   *
   * Sending to quality used to move the stage and stop — no inspection was
   * created, so the Quality module had nothing to show, the inspector had
   * nothing to open, and QC approval refused because nothing had been
   * recorded. The work order was waiting in a queue that could not be seen
   * from the desk it was waiting on.
   */
  const { inspection, usedPlan } = await openFinalInspection({ workOrder: wo, actor, session });

  await recordAudit({
    action: "RELEASE", module: "production", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: `Sent to inspection — ${wo.producedQty} produced${notes ? `. ${notes}` : ""}`,
  });

  announceAsync("WorkOrder.sentToInspection", wo, { actor, inspection: inspection.number });
  return { workOrder: wo, inspection: { _id: inspection._id, number: inspection.number, usedPlan } };
}

/**
 * Quality accepted it.
 *
 * Reads the inspection rather than trusting a click: the accepted quantity has
 * to come from a recorded FINAL inspection, because that is the document an
 * auditor asks for and a button press is not one.
 */
export async function recordQcApproval({ workOrder, actor, session }) {
  const wo = await WorkOrder.findById(workOrder);
  if (!wo) throw notFound("Work order not found");

  /*
   * An already-approved work order whose goods never reached the store.
   *
   * Before the finished-goods receipt was made reliable, a work order could be approved (stage
   * QC_PASSED) with nothing in FG — the release failed silently. Pressing "Approve and release"
   * again then hit this guard and was told "is qc passed, not with quality", with no way left to
   * get the goods into the store. So a second press on a work order that is already past quality
   * is not a re-approval — it is a retry of the finished-goods receipt. It runs the receipt (which
   * is capped at what is accepted and not yet received, so it can never double-post) and reports
   * the outcome, instead of refusing.
   */
  if (wo.productionStage === "QC_PASSED" || wo.productionStage === "INVOICING") {
    let fgRetry;
    try {
      fgRetry = await ensureReleased(wo._id, { actor, reason: `Finished-goods receipt retried for already-approved ${wo.number}` });
    } catch (err) {
      fgRetry = { released: 0, error: err.message, reason: `The finished-goods receipt failed: ${err.message}.` };
    }
    const receivedNow = Number(fgRetry?.released) || 0;
    if (receivedNow > 0) {
      await recordAudit({
        action: "POST", module: "inventory", entityType: "WorkOrder",
        entityId: wo._id, entityNumber: wo.number, actor,
        message: `Finished-goods receipt completed on a second approval — ${receivedNow} received`,
      }).catch(() => {});
    }
    return {
      workOrder: wo, alreadyApproved: true,
      fgRelease: {
        received: receivedNow,
        short: Number(fgRetry?.short) || 0,
        ok: receivedNow > 0 ? true : (!(fgRetry?.short > 0) && !fgRetry?.error),
        reason: fgRetry?.reason
          || (receivedNow > 0
            ? `${wo.number} was already approved; ${receivedNow} now received into finished goods.`
            : `${wo.number} is already approved and everything accepted is already in the finished-goods store.`),
        retryable: Boolean(fgRetry?.short > 0 || fgRetry?.error),
      },
    };
  }

  if (wo.productionStage !== "INSPECTION") {
    throw conflict(
      `${wo.number} is ${wo.productionStage.toLowerCase().replace(/_/g, " ")}, not with quality. ` +
      "Send it to inspection first.",
    );
  }

  /*
   * `verdict`, and POSTED.
   *
   * This filtered on `result` — a field Inspection does not have. A query on a
   * missing field matches nothing, so approval refused every work order,
   * including ones with a signed passing inspection. PARTIAL counts: some of
   * the lot accepted is still a quantity that can move on.
   */
  const inspections = await Inspection.find({
    stage: "FINAL",
    referenceId: wo._id,
    status: "POSTED",
    verdict: { $in: ["PASS", "PARTIAL"] },
  }).select("number acceptedQty rejectedQty date").sort({ date: -1 }).lean();

  if (!inspections.length) {
    const open = await Inspection.findOne({ referenceId: wo._id, stage: "FINAL", status: { $ne: "POSTED" } })
      .select("number").lean();
    throw conflict(
      open
        ? `${open.number} is open for ${wo.number} but not recorded yet. Enter the test results on it in Quality, ` +
          "then approve — the inspection is the document, the approval is only the acknowledgement of it."
        : `No passed final inspection exists for ${wo.number}. Record the inspection before approving — ` +
          "the inspection is the document, the approval is only the acknowledgement of it.",
    );
  }

  const accepted = inspections.reduce((s, i) => s + (i.acceptedQty || 0), 0);
  if (!(accepted > 0)) {
    throw conflict(`The final inspection for ${wo.number} accepted nothing. There is no quantity to pass on.`);
  }

  wo.productionStage = "QC_PASSED";
  wo.qcApprovedAt = new Date();
  wo.qcApprovedBy = actor?._id;
  await wo.save({ session });

  /* fg-auto-release */
  /*
   * What quality accepted goes into the FG store now. A failure here must not undo the QC
   * approval — quality passing is a fact, whatever the stores are doing — but it must NOT be
   * swallowed either. It used to be logged to the console and forgotten, which is how "approved
   * and released" could show on screen with nothing in FG and no explanation. The outcome is
   * captured and returned so the screen can say received / short / blocked, and the reason is
   * recorded against the work order so it is not lost.
   */
  let fgRelease;
  try {
    fgRelease = await ensureReleased(wo._id, { actor, reason: `Released on QC approval of ${wo.number}` });
  } catch (err) {
    fgRelease = { released: 0, error: err.message, reason: `The finished-goods receipt failed: ${err.message}. The approval stands; retry the receipt once it is resolved.` };
    console.warn(`[fg-auto-release] ${wo.number}: ${err.message}`);
  }

  await recordAudit({
    action: "APPROVE", module: "quality", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: `QC passed — ${accepted} accepted across ${inspections.length} inspection(s)`,
  });

  /* When FG did not fully receive, leave a trail: the auditor and the next person both need to
     know the goods are still short of the store and why. */
  if (fgRelease && (fgRelease.short > 0 || fgRelease.error || (fgRelease.skipped && fgRelease.skipped !== 'nothing-releasable'))) {
    await recordAudit({
      action: "POST", module: "inventory", entityType: "WorkOrder",
      entityId: wo._id, entityNumber: wo.number, actor,
      message: `Finished-goods receipt incomplete after QC approval — ${fgRelease.reason || fgRelease.skipped || 'unknown reason'}`,
    }).catch(() => {});
  }

  announceAsync("WorkOrder.qcPassed", wo, { actor, acceptedQty: accepted });
  return {
    workOrder: wo, acceptedQty: accepted, inspections: inspections.map((i) => i.number),
    /* The finished-goods outcome, for the screen: how many reached FG, and if not all, why. */
    fgRelease: {
      received: Number(fgRelease?.released) || 0,
      short: Number(fgRelease?.short) || 0,
      ok: !(fgRelease?.short > 0) && !fgRelease?.error && (!fgRelease?.skipped || fgRelease.skipped === 'nothing-releasable'),
      reason: fgRelease?.reason || null,
      retryable: Boolean(fgRelease?.short > 0 || fgRelease?.error),
    },
  };
}

/**
 * Over to accounts.
 *
 * Gated on QC, and on the goods actually being in the finished goods store.
 * Invoicing something still sitting in quarantine is invoicing something that
 * may yet be rejected, and a credit note is a worse outcome than a wait.
 */
export async function sendToAccounts({ workOrder, actor, session }) {
  const wo = await WorkOrder.findById(workOrder);
  if (!wo) throw notFound("Work order not found");

  if (wo.productionStage !== "QC_PASSED") {
    throw conflict(
      `${wo.number} has not passed quality yet — it is ${wo.productionStage.toLowerCase().replace(/_/g, " ")}. ` +
      "Accounts should not be invoicing something that might still be rejected.",
    );
  }

  /* fg-auto-release */
  /* Release anything inspection accepted that is still in quarantine, then
     check. The gate is the same — accounts never invoices goods that are not
     in the FG store — but the release that satisfies it now happens here
     instead of on a screen nobody was pointed to. */
  await ensureReleased(wo._id, { actor, reason: `Released on sending ${wo.number} to accounts` });
  const fgState = await fgs.quarantineStatus(wo._id);
  if (fgState.configured && !(fgState.releasedQty > 0)) {
    throw conflict(explainFgBlock(wo.number, fgState));
  }

  wo.productionStage = "INVOICING";
  wo.sentToAccountsAt = new Date();
  await wo.save({ session });

  await recordAudit({
    action: "RELEASE", module: "accounts", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: "Sent to accounts for invoicing",
  });

  announceAsync("WorkOrder.sentToAccounts", wo, { actor });
  return wo;
}

/** Links the invoice accounts raised back to the work order it was raised for. */
export async function attachInvoice({ workOrder, invoice, invoiceNumber, actor, session }) {
  const wo = await WorkOrder.findById(workOrder);
  if (!wo) throw notFound("Work order not found");
  if (!invoice && !invoiceNumber) throw badRequest("Name the invoice, by id or number.");

  wo.invoice = invoice || wo.invoice;
  wo.invoiceNumber = invoiceNumber || wo.invoiceNumber;
  wo.invoicedAt = new Date();
  await wo.save({ session });

  await recordAudit({
    action: "UPDATE", module: "accounts", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: `Invoice ${wo.invoiceNumber || invoice} attached`,
  });

  announceAsync("WorkOrder.invoiced", wo, { actor });
  return wo;
}

/**
 * Everything standing between this work order and a lorry.
 *
 * Three departments have to have finished (quality, store, sales), and this asks each rather than
 * checking one and hoping. Sales release lives on the sales order — Sales
 * negotiates orders, not work orders — so it is read from there rather than
 * duplicated here, because two copies of one decision is how they come to
 * disagree.
 */
export async function dispatchReadiness(workOrderId) {
  const wo = await WorkOrder.findById(workOrderId)
    .select("number productionStage qcApprovedAt invoice invoiceNumber salesOrder releasedToFgQty producedQty quantity components.issuedQty components.returnedQty components.requiredQty")
    .populate("salesOrder", "number dispatchDecision dispatchDecisionReason dispatchInvoiceNumber")
    .lean();
  if (!wo) throw notFound("Work order not found");

  const so = wo.salesOrder;
  const salesDecision = so?.dispatchDecision || "PENDING";

  /*
   * The PDI. On a transformer it is the document the customer's inspector
   * signs, and shipping without it means the goods arrive and cannot be
   * handed over — which is worse than a day's delay at this end.
   */
  /* `Inspection` is the module import. This line used to re-fetch it through
     `mongoose.model()` — in a file that never imported mongoose, so every call
     threw ReferenceError and dispatch-readiness returned 500. */
  const finals = await Inspection.find({ referenceId: wo._id, stage: "FINAL" })
    .select("number reports")
    .lean();
  const hasPdi = finals.some((i) => (i.reports || []).some((r) => r.type === "PDI"));

  const blockers = [
    !wo.qcApprovedAt && "Quality has not passed it.",
    wo.qcApprovedAt && !hasPdi &&
      "Quality passed it but no PDI report is attached. Dispatch carries that document — " +
      "upload it against the final inspection first.",
    !(wo.releasedToFgQty > 0) && "Nothing has been released into the finished goods store.",
    /* The tax invoice now follows dispatch: Finance raises it from the shipment,
       with Dispatch's LR and vehicle. It is no longer a gate before dispatch. */
    /* The sales gate, read from the order rather than mirrored here. */
    !so && "This work order is not against a sales order, so there is no sales release to check.",
    so && salesDecision === "PENDING" && `Sales has not decided whether ${so.number} dispatches.`,
    so && salesDecision === "HOLD" && `Sales has ${so.number} on hold — ${so.dispatchDecisionReason || "no reason given"}.`,
    so && salesDecision === "NO" && `Sales has declined dispatch for ${so.number} — ${so.dispatchDecisionReason || "no reason given"}.`,
  ].filter(Boolean);

  /* dispatch-phase */
  /* Dispatch conditions only mean something once the job is built. Before
     that, one neutral line instead of four "errors"; canDispatch stays false. */
  const builtStages = ["INSPECTION", "QC_PASSED", "INVOICING", "CLOSED"];
  const isBuilt = builtStages.includes(wo.productionStage)
    || (Number(wo.producedQty || 0) >= Number(wo.quantity || 1) && wo.productionStage !== "IN_PRODUCTION");
  if (!isBuilt) {
    const stage = String(wo.productionStage || "not started").toLowerCase().replace(/_/g, " ");
    blockers.splice(0, blockers.length, `Dispatch checks begin once ${wo.number} is built — it is ${stage}.`);
  }

  return {
    phase: isBuilt ? "BUILT" : "NOT_BUILT",
    workOrder: { _id: wo._id, number: wo.number, stage: wo.productionStage },
    quality: {
      passedAt: wo.qcApprovedAt,
      inspections: finals.map((i) => i.number),
      hasPdi,
      /* What travels with the goods, so dispatch can assemble the pack. */
      customerReports: finals.flatMap((i) =>
        (i.reports || []).filter((r) => r.shareWithCustomer).map((r) => ({ type: r.type, name: r.name, number: r.number })),
      ),
    },
    stock: { releasedToFg: wo.releasedToFgQty || 0 },
    /* What the store has issued — "Start production" waits for it (startProduction refuses an
       empty floor; the screen disables the button instead of offering a click that fails). */
    material: (() => {
      const lines = wo.components || [];
      const net = (c) => Number(c.issuedQty || 0) - Number(c.returnedQty || 0);
      const issued = lines.filter((c) => net(c) > 0).length;
      const complete = lines.filter((c) => Number(c.requiredQty || 0) > 0 && net(c) >= Number(c.requiredQty || 0)).length;
      return { lines: lines.length, issuedLines: issued, completeLines: complete, anyIssued: issued > 0, allIssued: lines.length > 0 && complete === lines.length };
    })(),
    accounts: { invoiceNumber: wo.invoiceNumber, invoice: wo.invoice },
    sales: so
      ? { order: so.number, decision: salesDecision, reason: so.dispatchDecisionReason }
      : null,
    canDispatch: blockers.length === 0,
    blockers,
  };
}

/** Closes the work order once it has been invoiced and shipped. */
export async function closeWorkOrder({ workOrder, actor, session }) {
  const readiness = await dispatchReadiness(workOrder);
  if (!readiness.canDispatch) {
    throw conflict(
      `${readiness.workOrder.number} cannot be closed yet:\n  · ${readiness.blockers.join("\n  · ")}`,
    );
  }

  const wo = await WorkOrder.findById(workOrder);
  wo.productionStage = "CLOSED";
  wo.closedAt = new Date();
  await wo.save({ session });

  await recordAudit({
    action: "UPDATE", module: "production", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: `Closed — dispatched and released by sales${wo.invoiceNumber ? `, invoiced as ${wo.invoiceNumber}` : ""}`,
  });

  return wo;
}

export default {
  startProduction,
  completeProduction,
  sendToInspection,
  recordQcApproval,
  sendToAccounts,
  attachInvoice,
  dispatchReadiness,
  closeWorkOrder,
};
