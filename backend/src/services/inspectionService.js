import { Inspection, InspectionPlan, WorkOrder } from "../models/index.js";
import { nextNumber } from "./numberSeries.js";
import { recordAudit } from "./audit.js";
import { announceAsync } from "./notificationCentre.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";

/**
 * Final inspection, from the work order's side.
 *
 * ── What was missing ──────────────────────────────────────────────────────
 *
 * Sending a work order to quality moved its stage and did nothing else. No
 * inspection was raised, so the Quality module had nothing to show, the
 * inspector had nothing to open, and "Record QC approval" refused — correctly —
 * because no inspection existed. The work order was sitting in a queue that
 * had no way to be seen from the desk it was waiting on.
 *
 * So handing over now raises the inspection. It arrives in Quality already
 * carrying the work order, the product, the quantity built, and the list of
 * parameters to test — which is what an inspector expects to find when a job
 * lands on their bench.
 *
 * ── Where the parameters come from ────────────────────────────────────────
 *
 * The product's FINAL inspection plan, if it has one. That is the right place:
 * a 63 kVA distribution transformer and a 10 MVA power transformer are tested
 * against different figures, and those figures belong to the product, set once
 * by quality engineering, not retyped per job.
 *
 * Without a plan, the routine tests every transformer gets — names and units
 * only. No limits are invented here. A limit is a commitment about what passes,
 * it varies by rating and by customer specification, and a default one would
 * be wrong for most products while looking authoritative on all of them.
 * Unlimited numeric rows are recorded as readings; the inspector's pass or
 * fail on them is taken as given until a plan supplies the figures.
 */

/*
 * Routine tests on a distribution transformer, per IS 1180 / IS 2026.
 * Names and units only — see above for why there are no limits.
 */
const ROUTINE_TESTS = [
  { characteristic: "Insulation resistance, HV to earth", unit: "MΩ", kind: "NUMERIC", isCritical: true },
  { characteristic: "Insulation resistance, LV to earth", unit: "MΩ", kind: "NUMERIC", isCritical: true },
  { characteristic: "Insulation resistance, HV to LV", unit: "MΩ", kind: "NUMERIC", isCritical: true },
  { characteristic: "Winding resistance, HV", unit: "Ω", kind: "NUMERIC" },
  { characteristic: "Winding resistance, LV", unit: "Ω", kind: "NUMERIC" },
  { characteristic: "Voltage ratio deviation", unit: "%", kind: "NUMERIC", isCritical: true },
  { characteristic: "Vector group", kind: "CHECK", isCritical: true },
  { characteristic: "No-load loss", unit: "W", kind: "NUMERIC" },
  { characteristic: "No-load current", unit: "%", kind: "NUMERIC" },
  { characteristic: "Load loss at rated current", unit: "W", kind: "NUMERIC" },
  { characteristic: "Impedance voltage", unit: "%", kind: "NUMERIC" },
  { characteristic: "Separate-source withstand", kind: "CHECK", isCritical: true },
  { characteristic: "Induced over-voltage withstand", kind: "CHECK", isCritical: true },
  { characteristic: "Oil breakdown voltage", unit: "kV", kind: "NUMERIC", isCritical: true },
  { characteristic: "Oil leakage", kind: "CHECK" },
  { characteristic: "Visual and dimensional", kind: "CHECK" },
];

const rowFromPlan = (c) => ({
  characteristic: c.name,
  kind: c.lowerLimit == null && c.upperLimit == null && c.nominal == null && !c.unit ? "CHECK" : "NUMERIC",
  method: c.method,
  unit: c.unit,
  nominal: c.nominal,
  lowerLimit: c.lowerLimit,
  upperLimit: c.upperLimit,
  isCritical: Boolean(c.isCritical),
  recorded: false,
  verdict: "PENDING",
});

/* -------------------------------------------------------------------------- *
 * Raising it
 * -------------------------------------------------------------------------- */

/**
 * The final inspection for a work order — found if one is open, raised if not.
 *
 * Idempotent on purpose. A work order sent to quality twice, or sent back from
 * a failed inspection and re-sent, must not accumulate a pile of empty
 * inspections that each look like the one to fill in.
 */
export async function openFinalInspection({ workOrder, actor, session, reinspect = false }) {
  const wo = typeof workOrder === "object" && workOrder?._id
    ? workOrder
    : await WorkOrder.findById(workOrder).session(session || null);
  if (!wo) throw notFound("Work order not found");
  /*
   * Nothing built, nothing to inspect (round 68). A final inspection could be opened and
   * passed on a work order still in engineering, and the control tower then read "final
   * inspection passed" with nothing produced. The floor books output and sends the work
   * order to inspection first.
   */
  const BUILT = ["COMPLETED", "INSPECTION", "QC_PASSED", "INVOICING", "CLOSED"];
  if (!BUILT.includes(wo.productionStage) && !(Number(wo.producedQty) > 0)) {
    throw conflict(`${wo.number} is ${String(wo.productionStage || "").toLowerCase().replace(/_/g, " ")} — nothing has been built yet, so there is nothing to inspect. Production books the output and sends the work order to inspection first.`);
  }

  const open = await Inspection.findOne({
    referenceType: "WorkOrder",
    referenceId: wo._id,
    stage: "FINAL",
    status: { $ne: "POSTED" },
  }).session(session || null);
  if (open) return { inspection: open, created: false };

  /*
   * A signed passing inspection already answers for this work order.
   *
   * Only open inspections were reused, so once one was signed, sending the
   * work order over again — or pressing Raise a second time — started another.
   * WO/2026/00006 ended up with three: two passed and one blank, and nothing
   * on the screen said which was the real one.
   *
   * `reinspect` is the way to deliberately start another, for goods that come
   * back or a result that has to be re-taken. Without it, the existing one
   * stands.
   */
  if (!reinspect) {
    const signed = await Inspection.findOne({
      referenceType: "WorkOrder",
      referenceId: wo._id,
      stage: "FINAL",
      status: "POSTED",
      verdict: { $in: ["PASS", "PARTIAL"] },
    }).sort({ date: -1 }).session(session || null);
    if (signed) return { inspection: signed, created: false, alreadySigned: true };
  }

  const plan = await InspectionPlan.findOne({
    item: wo.item?._id || wo.item,
    stage: "FINAL",
    isActive: true,
  }).lean();

  const results = plan?.characteristics?.length
    ? plan.characteristics.map(rowFromPlan)
    : ROUTINE_TESTS.map((t) => ({ ...t, recorded: false, verdict: "PENDING" }));

  const [inspection] = await Inspection.create(
    [{
      number: await nextNumber("Inspection"),
      stage: "FINAL",
      plan: plan?._id,
      item: wo.item?._id || wo.item,
      referenceType: "WorkOrder",
      referenceId: wo._id,
      referenceNumber: wo.number,
      inspectedQty: wo.producedQty || wo.quantity,
      sampleSize: plan?.sampleSize || wo.producedQty || wo.quantity,
      results,
      verdict: "PENDING",
      status: "DRAFT",
      remarks: plan
        ? `Raised from ${wo.number}. Parameters from plan ${plan.code}.`
        : `Raised from ${wo.number}. Routine test parameters — no FINAL plan exists for this product yet, so no limits are set.`,
      createdBy: actor?._id,
    }],
    session ? { session } : {},
  );

  await recordAudit({
    action: "CREATE", module: "quality", entityType: "Inspection",
    entityId: inspection._id, entityNumber: inspection.number, actor,
    message: `Final inspection raised for ${wo.number} — ${results.length} parameters${plan ? ` from ${plan.code}` : ", routine set"}`,
  });

  return { inspection, created: true, usedPlan: Boolean(plan) };
}

/* -------------------------------------------------------------------------- *
 * Recording it
 * -------------------------------------------------------------------------- */

/**
 * Records the readings and decides the verdict.
 *
 * Refuses an inspection with unrecorded rows, naming them. An inspection with
 * three tests skipped is not a pass with three blanks — it is an inspection
 * that has not finished, and signing it off as though it had is the failure
 * the whole record exists to prevent.
 *
 * Per row:
 *   NUMERIC with limits   verdict from the reading against the limits
 *   NUMERIC, no limits    the reading is recorded; the inspector's verdict stands
 *   CHECK                 the inspector's pass or fail, as given
 *
 * Overall: any critical FAIL fails it outright, whatever the quantities say.
 * Otherwise the quantities decide — all accepted is PASS, some rejected is
 * PARTIAL, none accepted is FAIL.
 */
export async function recordResults({ inspection: id, results, acceptedQty, rejectedQty, reworkQty, remarks, actor }) {
  const insp = await Inspection.findById(id);
  if (!insp) throw notFound("Inspection not found");
  if (insp.status === "POSTED") {
    throw conflict(`${insp.number} is already recorded. Raise a re-inspection rather than editing a signed result.`);
  }

  /* Merge by characteristic name, so a screen that sends only the rows it
     touched cannot wipe the rest. */
  const incoming = new Map((results || []).map((r) => [r.characteristic, r]));
  for (const row of insp.results) {
    const r = incoming.get(row.characteristic);
    if (!r) continue;
    if (r.observed !== undefined && r.observed !== null && r.observed !== "") {
      row.observed = Number(r.observed);
      row.recorded = true;
    }
    if (r.verdict === "PASS" || r.verdict === "FAIL") {
      row.verdict = r.verdict;
      row.recorded = true;
    }
    if (r.remarks !== undefined) row.remarks = r.remarks;
  }

  for (const row of insp.results) {
    if (row.kind !== "NUMERIC" || row.observed == null) continue;
    const hasLimits = row.lowerLimit != null || row.upperLimit != null;
    if (!hasLimits) {
      /* A reading with nothing to judge it against. Recorded; passes unless the
         inspector said otherwise — the plan is where the figures belong. */
      if (row.verdict === "PENDING") row.verdict = "PASS";
      continue;
    }
    const low = row.lowerLimit ?? -Infinity;
    const high = row.upperLimit ?? Infinity;
    row.verdict = row.observed >= low && row.observed <= high ? "PASS" : "FAIL";
  }

  const missing = insp.results.filter((r) => !r.recorded || r.verdict === "PENDING");
  if (missing.length) {
    throw badRequest(
      `${missing.length} parameter${missing.length === 1 ? " has" : "s have"} no result yet: ` +
      missing.slice(0, 6).map((r) => r.characteristic).join(", ") +
      (missing.length > 6 ? `, and ${missing.length - 6} more` : "") +
      ". An inspection with tests skipped has not finished — record every parameter, or mark a check FAIL if it could not be performed.",
    );
  }

  const inspected = Number(insp.inspectedQty || 0);
  const acc = acceptedQty != null ? Number(acceptedQty) : null;
  const rej = Number(rejectedQty || 0);
  const rew = Number(reworkQty || 0);

  const criticalFail = insp.results.some((r) => r.isCritical && r.verdict === "FAIL");
  const anyFail = insp.results.some((r) => r.verdict === "FAIL");

  /* With no quantities given: pass the lot if every parameter passed, fail it
     if any did. With quantities: they decide, unless a critical test failed. */
  insp.acceptedQty = acc != null ? acc : (anyFail ? 0 : inspected);
  insp.rejectedQty = acc != null ? rej : (anyFail ? inspected : 0);
  insp.reworkQty = rew;

  /* The ceiling is what was inspected — or, on an older inspection opened without it, what was built. */
  if (acc != null && inspected <= 0 && insp.referenceType === "WorkOrder") {
    const built = Number((await WorkOrder.findById(insp.referenceId).select("producedQty").lean())?.producedQty || 0);
    if (round(acc + rej + rew) > built) throw badRequest(`Accepted, rejected and rework add up to ${round(acc + rej + rew)}, but only ${built} were built.`);
  }
  if (acc != null && inspected > 0 && round(acc + rej + rew) > inspected) {
    throw badRequest(
      `Accepted, rejected and rework add up to ${round(acc + rej + rew)}, but ${inspected} were inspected.`,
    );
  }

  insp.verdict = criticalFail
    ? "FAIL"
    : insp.acceptedQty > 0 && insp.rejectedQty + insp.reworkQty > 0
      ? "PARTIAL"
      : insp.acceptedQty > 0 ? "PASS" : "FAIL";

  insp.inspector = actor?._id;
  insp.date = new Date();
  insp.status = "POSTED";
  if (remarks) insp.remarks = remarks;
  await insp.save();

  await recordAudit({
    action: "POST", module: "quality", entityType: "Inspection",
    entityId: insp._id, entityNumber: insp.number, actor,
    message:
      `${insp.verdict}: ${insp.acceptedQty} accepted, ${insp.rejectedQty} rejected` +
      (insp.reworkQty ? `, ${insp.reworkQty} for rework` : "") +
      (criticalFail ? " — a critical test failed" : ""),
  });

  if (insp.referenceType === "WorkOrder") {
    const wo = await WorkOrder.findById(insp.referenceId).select("number itemName customerName quantity producedQty").lean();
    if (wo) announceAsync(insp.verdict === "FAIL" ? "Inspection.failed" : "Inspection.passed", { ...insp.toObject(), workOrder: wo }, { actor });
    /* QC accepted? No → rework raised; a passed re-inspection closes its rework (O2C-503 / 504). */
    try {
      await (await import("./o2c/quality.js")).afterInspectionRecorded(insp._id, actor);
    } catch (err) {
      console.error(`[quality] rework follow-up after ${insp.number} failed:`, err.message);
    }
  }

  return insp;
}

const round = (n) => Number(Number(n || 0).toFixed(3));

/* -------------------------------------------------------------------------- *
 * The queue
 * -------------------------------------------------------------------------- */

/**
 * What quality has on its bench.
 *
 * Two sources, because a work order can be waiting without an inspection
 * having been raised — every one sent to quality before this code existed.
 * Those are listed too, so nothing sent over is invisible from this side.
 */
export async function inspectionQueue({ limit = 100 } = {}) {
  const open = await Inspection.find({ stage: "FINAL", status: { $ne: "POSTED" } })
    .select("number referenceNumber referenceId referenceType inspectedQty results createdAt item")
    .populate("item", "sku name")
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean();

  const covered = new Set(open.filter((i) => i.referenceType === "WorkOrder").map((i) => String(i.referenceId)));

  const waiting = await WorkOrder.find({ productionStage: "INSPECTION" })
    .select("number itemName item quantity producedQty customerName salesOrderNumber sentToInspectionAt")
    .populate("item", "sku name")
    .sort({ sentToInspectionAt: 1 })
    .lean();

  return {
    inspections: open.map((i) => ({
      _id: i._id,
      number: i.number,
      workOrderNumber: i.referenceNumber,
      workOrder: i.referenceType === "WorkOrder" ? i.referenceId : null,
      item: i.item,
      quantity: i.inspectedQty,
      parameters: (i.results || []).length,
      recorded: (i.results || []).filter((r) => r.recorded).length,
      raisedAt: i.createdAt,
    })),
    /* Sent to quality with no inspection behind them. */
    unraised: waiting
      .filter((w) => !covered.has(String(w._id)))
      .map((w) => ({
        _id: w._id,
        number: w.number,
        item: w.item,
        itemName: w.itemName,
        quantity: w.producedQty || w.quantity,
        customerName: w.customerName,
        salesOrderNumber: w.salesOrderNumber,
        sentAt: w.sentToInspectionAt,
      })),
  };
}

export default { openFinalInspection, recordResults, inspectionQueue, ROUTINE_TESTS };
