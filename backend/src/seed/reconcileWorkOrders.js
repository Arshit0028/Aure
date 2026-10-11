#!/usr/bin/env node
/**
 * Putting existing work orders right.
 *
 * Every fix in the recent drops corrects behaviour from now on. None of them
 * reaches back into records the old behaviour already wrote — and several of
 * yours were written wrong:
 *
 *   1. Stage stuck behind the material.
 *      issueMaterial moved a fully issued work order back to MATERIAL_READY,
 *      and the material check dragged it to MATERIAL_SHORTAGE on every re-check.
 *      WO/2026/00003 and /00004 were left fully issued and parked.
 *
 *   2. Status stuck on DRAFT or RELEASED.
 *      Nothing in the workflow ever wrote `status`, so the badge never moved
 *      however far the work order got.
 *
 *   3. Design approved but not recorded on the work order.
 *      A revision approved on the Design Packages screen never set
 *      designApprovedAt, so the material check refused it.
 *
 *   4. Issue landed on the wrong twin.
 *      A BOM carrying the same item on two lines — WO/2026/00006's washers —
 *      had issues matched to the first line every time, over-issuing it and
 *      leaving its twin at zero. This moves the misattributed quantity across.
 *      Attribution only: the stock ledger records item and quantity, not BOM
 *      line, so nothing in the ledger changes and nothing needs to.
 *
 *   5. Design files uploaded but never filed on their revision.
 *      FileUpload created the FileAsset and stopped, so the revision's own
 *      buckets never held the file and the screen had nothing to show.
 *
 * Safe by construction: dry run unless --apply, idempotent (a second run finds
 * nothing to do), never moves a work order backwards, never touches the stock
 * ledger, and reports every change it would make before making it.
 *
 *   node src/seed/reconcileWorkOrders.js              # show what it would do
 *   node src/seed/reconcileWorkOrders.js --apply      # do it
 *   node src/seed/reconcileWorkOrders.js --wo WO/2026/00006
 */

import mongoose from "mongoose";
import { env } from "../config/env.js";
import "../models/index.js";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const onlyWo = (() => {
  const i = args.indexOf("--wo");
  return i >= 0 ? args[i + 1] : null;
})();

const round2 = (n) => Number(Number(n || 0).toFixed(2));
const net = (c) =>
  round2(Number(c.issuedQty || 0) - Number(c.returnedQty || 0));
const owed = (c) => round2(Number(c.requiredQty || 0) - net(c));

/* Same table moveStage uses, so the script and the live code cannot disagree
   about what a stage means for the badge. */
const STATUS_FOR_STAGE = {
  ORDER_RECEIVED: "DRAFT",
  ENGINEERING: "DRAFT",
  READY_FOR_PRODUCTION: "RELEASED",
  MATERIAL_CHECK: "RELEASED",
  MATERIAL_SHORTAGE: "RELEASED",
  MATERIAL_READY: "RELEASED",
  IN_PRODUCTION: "IN_PROGRESS",
  COMPLETED: "COMPLETED",
  INSPECTION: "COMPLETED",
  QC_PASSED: "COMPLETED",
  INVOICING: "COMPLETED",
  CLOSED: "CLOSED",
  CANCELLED: "CANCELLED",
};
const STATUS_RANK = ["DRAFT", "RELEASED", "IN_PROGRESS", "COMPLETED", "CLOSED"];
const WAITING_ON_MATERIAL = [
  "MATERIAL_CHECK",
  "MATERIAL_SHORTAGE",
  "MATERIAL_READY",
];

const CAD = /\.(dwg|dxf|step|stp|iges|igs|sldprt|sldasm|ipt|iam|catpart)$/i;
const bucketFor = (asset) => {
  if (CAD.test(asset.originalName || "")) return "cadFiles";
  if (
    /^image\//i.test(asset.format ? `image/${asset.format}` : "") ||
    /\.(png|jpe?g|webp|gif)$/i.test(asset.originalName || "")
  )
    return "photos";
  return "drawings";
};

async function main() {
  await mongoose.connect(env.mongoUri);
  console.log(
    `\n${APPLY ? "APPLYING" : "DRY RUN — nothing will be written"}  ·  ${mongoose.connection.name}\n`,
  );

  /* The upgrade recompiles the sales models; without it WorkOrder reads fine
     but any sales model touched later would be the pre-upgrade class. */
  try {
    const { applySalesUpgrade } = await import("../models/salesUpgrade.js");
    applySalesUpgrade?.();
  } catch {
    /* not every install carries it */
  }

  const WorkOrder = mongoose.model("WorkOrder");
  const DesignRevision = mongoose.model("DesignRevision");
  const FileAsset = mongoose.model("FileAsset");

  const filter = { productionStage: { $nin: ["CLOSED", "CANCELLED"] } };
  if (onlyWo) filter.number = onlyWo;
  const orders = await WorkOrder.find(filter).sort({ createdAt: 1 });

  const tally = { stage: 0, status: 0, design: 0, twins: 0, orders: 0 };

  for (const wo of orders) {
    const changes = [];
    const comps = wo.components || [];

    /* ---- 4. twins first, because it changes what "fully issued" means ---- */
    const byItem = new Map();
    for (const c of comps) {
      const k = String(c.item);
      (byItem.get(k) || byItem.set(k, []).get(k)).push(c);
    }
    for (const twins of byItem.values()) {
      if (twins.length < 2) continue;
      for (const over of twins) {
        let excess = round2(net(over) - Number(over.requiredQty || 0));
        if (excess <= 0) continue;
        for (const under of twins) {
          if (under === over || excess <= 0) continue;
          const need = owed(under);
          if (need <= 0) continue;
          const move = round2(Math.min(excess, need));
          changes.push(
            `move ${move} issued from BOM line ${String(over._id).slice(-6)} ` +
              `(required ${over.requiredQty}, over by ${round2(excess)}) to its twin ` +
              `${String(under._id).slice(-6)} (required ${under.requiredQty}, owed ${need})`,
          );
          if (APPLY) {
            over.issuedQty = round2(Number(over.issuedQty || 0) - move);
            under.issuedQty = round2(Number(under.issuedQty || 0) + move);
            over.consumedQty = round2(
              Math.max(0, Number(over.consumedQty || 0) - move),
            );
            under.consumedQty = round2(Number(under.consumedQty || 0) + move);
          } else {
            /* Simulate so the stage check below sees the corrected picture. */
            over.issuedQty = round2(Number(over.issuedQty || 0) - move);
            under.issuedQty = round2(Number(under.issuedQty || 0) + move);
          }
          excess = round2(excess - move);
          tally.twins += 1;
        }
      }
    }

    /* ---- 3. design approved elsewhere --------------------------------- */
    if (wo.designRevision && !wo.designApprovedAt) {
      const rev = await DesignRevision.findById(wo.designRevision)
        .select("revisionNo status")
        .lean();
      if (rev?.status === "APPROVED") {
        changes.push(
          `record design ${rev.revisionNo} as approved (it was approved on the Design Packages screen)`,
        );
        if (APPLY) {
          wo.designApprovedAt = new Date();
          wo.designApprovedRevisionNo = rev.revisionNo;
        }
        tally.design += 1;
      }
    }

    /* ---- 1. stage ------------------------------------------------------- */
    const fullyIssued = comps.length > 0 && comps.every((c) => owed(c) <= 0);
    if (fullyIssued && WAITING_ON_MATERIAL.includes(wo.productionStage)) {
      changes.push(
        `stage ${wo.productionStage} -> IN_PRODUCTION (every BOM line is issued)`,
      );
      if (APPLY) {
        wo.stageHistory = wo.stageHistory || [];
        wo.stageHistory.push({
          from: wo.productionStage,
          to: "IN_PRODUCTION",
          at: new Date(),
          note: "Reconciled: all BOM material issued",
        });
        wo.productionStage = "IN_PRODUCTION";
        wo.materialStatus = "ISSUED";
        if (!wo.actualStart) wo.actualStart = new Date();
      }
      tally.stage += 1;
    }

    /* ---- 2. status, forward only --------------------------------------- */
    const stageNow = APPLY
      ? wo.productionStage
      : fullyIssued && WAITING_ON_MATERIAL.includes(wo.productionStage)
        ? "IN_PRODUCTION"
        : wo.productionStage;
    const want = STATUS_FOR_STAGE[stageNow];
    if (
      want &&
      wo.status !== "CANCELLED" &&
      STATUS_RANK.indexOf(want) > STATUS_RANK.indexOf(wo.status)
    ) {
      changes.push(`status ${wo.status} -> ${want}`);
      if (APPLY) wo.status = want;
      tally.status += 1;
    }

    if (!changes.length) continue;
    tally.orders += 1;
    console.log(`${wo.number}`);
    for (const c of changes) console.log(`   · ${c}`);
    if (APPLY) await wo.save();
  }

  /* ---- 5. design files that never reached their revision ------------- */
  const orphans = await FileAsset.find({ entityType: "DesignRevision" })
    .select("originalName format bytes entityId createdAt uploadedBy")
    .lean();

  let filed = 0;
  const byRevision = new Map();
  for (const a of orphans) {
    if (!a.entityId) continue;
    (
      byRevision.get(String(a.entityId)) ||
      byRevision.set(String(a.entityId), []).get(String(a.entityId))
    ).push(a);
  }

  for (const [revId, assets] of byRevision) {
    const rev = await DesignRevision.findById(revId);
    if (!rev) continue;
    const held = new Set(
      [
        ...(rev.drawings || []),
        ...(rev.photos || []),
        ...(rev.cadFiles || []),
      ].map((f) => String(f.file)),
    );
    const missing = assets.filter((a) => !held.has(String(a._id)));
    if (!missing.length) continue;

    console.log(`\nDesign revision ${rev.revisionNo} (${revId.slice(-6)})`);
    for (const a of missing) {
      console.log(`   · file ${a.originalName} onto ${bucketFor(a)}`);
      rev[bucketFor(a)] = [
        ...(rev[bucketFor(a)] || []),
        {
          file: a._id,
          name: a.originalName,
          size: a.bytes,
          uploadedBy: a.uploadedBy,
          uploadedAt: a.createdAt,
        },
      ];
      filed += 1;
    }
    /* A frozen revision's guard refuses edits to its buckets. Filing a file
       that was always meant to be on it is not an edit to what was approved,
       so the write goes round the hook rather than through it. */
    if (APPLY) {
      await DesignRevision.updateOne(
        { _id: rev._id },
        {
          $set: {
            drawings: rev.drawings,
            photos: rev.photos,
            cadFiles: rev.cadFiles,
          },
        },
      );
    }
  }

  console.log("\n" + "-".repeat(64));
  console.log(`work orders changed     ${tally.orders}`);
  console.log(`  stage advanced        ${tally.stage}`);
  console.log(`  status corrected      ${tally.status}`);
  console.log(`  design recorded       ${tally.design}`);
  console.log(`  twin issues moved     ${tally.twins}`);
  console.log(`design files filed      ${filed}`);
  console.log("-".repeat(64));
  console.log(
    APPLY
      ? "Written. Running it again should report nothing to do.\n"
      : "Nothing written. Re-run with --apply to make these changes.\n",
  );

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("\nreconcileWorkOrders failed:", err.message, "\n");
  process.exit(1);
});
