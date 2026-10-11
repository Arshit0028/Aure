/**
 * Backfills Quotation.rootQuotation and repairs the revision chain.
 *
 * Every quotation belongs to a chain identified by the id of the chain's first document. A
 * quotation with no revisions is a chain of one and must point at itself. When the field is
 * absent instead, the chain query returns nothing — and an empty chain is indistinguishable
 * from "a newer revision exists" to any guard that looks for the newest member and compares
 * it to the document in hand.
 *
 * Three repairs, in order:
 *   1. Roots point at themselves.
 *   2. Children with no root walk up to their parent's root.
 *   3. Children that rooted THEMSELVES are re-parented. This is the damage left by the
 *      compiled-schema bug: rootQuotation did not exist on the document class, so the
 *      assignment in createRevision was dropped and the self-rooting pre-save hook filled it
 *      with the revision's own id — splitting one negotiation into two chains of one.
 *
 * Then isLatestRevision is recomputed across every chain, which is only meaningful once the
 * chains themselves are correct.
 *
 * Writes through the raw collection rather than the model, deliberately. If a path is still
 * missing from the compiled schema a model write would be silently dropped and this script
 * would report success having changed nothing — which is exactly the failure it repairs.
 *
 * Idempotent. Run with --dry-run first.
 */

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import mongoose from "mongoose";

const MONGO_URI =
  process.env.MONGO_URI ||
  process.env.MONGODB_URI ||
  "mongodb://127.0.0.1:27017/factory_erp";

const UNSET = { $in: [null, undefined] };
const SET = { $nin: [null, undefined] };

const isDryRun = process.argv.includes("--dry-run");

/* ------------------------------------------------------------------ *
 * Model loading
 * ------------------------------------------------------------------ */

const MODEL_DIRS = ["../models", "../../models"]
  .map((rel) => path.resolve(import.meta.dirname, rel))
  .filter((dir) => fs.existsSync(dir));

function modelFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...modelFiles(full));
    else if (/\.(js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Registers every model, then applies the sales upgrade.
 *
 * Both halves matter. Loading the files registers the base models; the upgrade adds the ~60
 * sales paths and recompiles the document classes. This script writes through the raw
 * collection and so does not strictly need the upgrade — but running it means the connection
 * and model registry match what the server has, and a mismatch here is what made an earlier
 * diagnostic report the wrong schema entirely.
 */
async function loadModels() {
  if (!MODEL_DIRS.length) {
    throw new Error(
      "No models directory found next to this script. Adjust MODEL_DIRS.",
    );
  }

  for (const file of MODEL_DIRS.flatMap(modelFiles)) {
    try {
      await import(pathToFileURL(file).href);
    } catch (error) {
      console.warn(`  could not load ${path.basename(file)}: ${error.message}`);
    }
  }

  try {
    const { default: applySalesUpgrade } = await import(
      pathToFileURL(
        path.resolve(import.meta.dirname, "../models/salesUpgrade.js"),
      ).href
    );
    applySalesUpgrade();
  } catch (error) {
    console.warn(`could not apply salesUpgrade: ${error.message}`);
  }
}

/* ------------------------------------------------------------------ *
 * Repairs
 * ------------------------------------------------------------------ */

async function repairRoots(col) {
  /*
   * A root has no root, no parent pointer, and revision zero. All three matter: revisionNo
   * alone would catch a first revision whose parent was deleted, and revisionOf alone would
   * miss documents created before that field existed.
   */
  const roots = await col
    .find({
      rootQuotation: UNSET,
      revisionOf: UNSET,
      $or: [
        { revisionNo: { $in: [null, 0] } },
        { revisionNo: { $exists: false } },
      ],
    })
    .project({ _id: 1, number: 1 })
    .toArray();

  console.log(`roots to repair: ${roots.length}`);

  for (const doc of roots) {
    console.log(`  ${doc.number} -> self`);
    if (isDryRun) continue;
    await col.updateOne(
      { _id: doc._id },
      { $set: { rootQuotation: doc._id, isLatestRevision: true } },
    );
  }

  return roots.length;
}

async function repairChildren(col) {
  /*
   * Sorted by revisionNo so a parent is rooted before its child is examined, which lets a
   * chain several revisions deep resolve in one pass.
   */
  const children = await col
    .find({ rootQuotation: UNSET, revisionOf: SET })
    .project({ _id: 1, number: 1, revisionOf: 1, revisionNo: 1 })
    .sort({ revisionNo: 1 })
    .toArray();

  console.log(`children to repair: ${children.length}`);
  let repaired = 0;

  for (const child of children) {
    const parent = await col.findOne(
      { _id: child.revisionOf },
      { projection: { _id: 1, rootQuotation: 1 } },
    );
    const root = parent?.rootQuotation || parent?._id;

    if (!root) {
      console.warn(
        `  ${child.number}: revisionOf points at a missing document — repair by hand`,
      );
      continue;
    }

    console.log(`  ${child.number} -> ${root}`);
    if (isDryRun) continue;
    await col.updateOne({ _id: child._id }, { $set: { rootQuotation: root } });
    repaired += 1;
  }

  return repaired;
}

/**
 * Re-parents revisions that rooted themselves instead of joining their parent's chain.
 *
 * A revision carries revisionOf pointing at its parent and rootQuotation pointing at the
 * chain. When rootQuotation was undeclared on the compiled document class, the assignment in
 * createRevision was discarded and the self-rooting pre-save hook filled it with the
 * revision's own id. The result is two chains of one: the parent never learns it was
 * superseded, and neither document shows the other in its history.
 *
 * A revision is mis-rooted when it has a parent and roots itself. Rev-0 rooting itself is
 * correct and is left alone — which is why revisionOf, not revisionNo, is the test.
 */
async function repairSelfRootedRevisions(col) {
  const candidates = await col
    .find({ revisionOf: SET })
    .project({
      _id: 1,
      number: 1,
      revisionOf: 1,
      rootQuotation: 1,
      revisionNo: 1,
    })
    .sort({ revisionNo: 1 })
    .toArray();

  const wrong = candidates.filter(
    (d) => String(d.rootQuotation) === String(d._id),
  );
  console.log(`self-rooted revisions to re-parent: ${wrong.length}`);

  let fixed = 0;

  for (const child of wrong) {
    const parent = await col.findOne(
      { _id: child.revisionOf },
      { projection: { _id: 1, rootQuotation: 1 } },
    );
    const root = parent?.rootQuotation || parent?._id;

    if (!root) {
      console.warn(`  ${child.number}: parent is missing — repair by hand`);
      continue;
    }

    if (String(root) === String(child._id)) {
      console.warn(
        `  ${child.number}: parent resolves back to this document — repair by hand`,
      );
      continue;
    }

    console.log(`  ${child.number}: root ${child._id} -> ${root}`);
    if (isDryRun) continue;
    await col.updateOne({ _id: child._id }, { $set: { rootQuotation: root } });
    fixed += 1;
  }

  return fixed;
}

/**
 * Recomputes isLatestRevision across every chain.
 *
 * The flag is a denormalisation and an interrupted revise can leave it wrong. Now that the
 * chains are correct, the truth is derivable: within a chain, the highest non-cancelled
 * revision is current and every other member is not.
 *
 * Runs last on purpose. Computing it before the chains are repaired would mark every
 * self-rooted revision current in its own chain of one — technically true and completely
 * useless.
 */
async function recomputeFlags(col) {
  const rootIds = await col.distinct("rootQuotation", {
    rootQuotation: SET,
    deletedAt: null,
  });
  let corrected = 0;

  for (const rootId of rootIds) {
    const chain = await col
      .find({ rootQuotation: rootId, deletedAt: null })
      .project({
        _id: 1,
        number: 1,
        revisionNo: 1,
        status: 1,
        isLatestRevision: 1,
      })
      .sort({ revisionNo: 1 })
      .toArray();

    const live = chain.filter((r) => r.status !== "CANCELLED");
    const current = live[live.length - 1] || chain[chain.length - 1];
    if (!current) continue;

    for (const member of chain) {
      const shouldBeCurrent = String(member._id) === String(current._id);
      if (Boolean(member.isLatestRevision) === shouldBeCurrent) continue;

      console.log(
        `  ${member.number} rev-${member.revisionNo ?? 0}: isLatestRevision -> ${shouldBeCurrent}`,
      );
      corrected += 1;
      if (isDryRun) continue;

      await col.updateOne(
        { _id: member._id },
        shouldBeCurrent
          ? {
              $set: { isLatestRevision: true },
              $unset: { supersededBy: "", supersededAt: "" },
            }
          : { $set: { isLatestRevision: false, supersededBy: current._id } },
      );
    }
  }

  return corrected;
}

/* ------------------------------------------------------------------ *
 * Report
 * ------------------------------------------------------------------ */

/** Prints every chain as it stands after the repairs, so the result is inspectable. */
async function summarise(col) {
  const rootIds = await col.distinct("rootQuotation", {
    rootQuotation: SET,
    deletedAt: null,
  });
  console.log(`\n${rootIds.length} chain(s):`);

  for (const rootId of rootIds) {
    const chain = await col
      .find({ rootQuotation: rootId, deletedAt: null })
      .project({
        number: 1,
        revisionNo: 1,
        status: 1,
        isLatestRevision: 1,
        customerDecision: 1,
      })
      .sort({ revisionNo: 1 })
      .toArray();

    const line = chain
      .map(
        (r) =>
          `${r.number}${r.isLatestRevision ? "*" : ""} (${r.status}${r.customerDecision && r.customerDecision !== "PENDING" ? `/${r.customerDecision}` : ""})`,
      )
      .join("  ->  ");

    console.log(`  ${line}`);
  }
  console.log("  * = current revision\n");
}

/* ------------------------------------------------------------------ *
 * Entry
 * ------------------------------------------------------------------ */

async function run() {
  await mongoose.connect(MONGO_URI);
  await loadModels();

  if (!mongoose.models.Quotation) {
    console.error('Nothing registered a model named "Quotation".');
    await mongoose.disconnect();
    process.exit(1);
  }

  console.log(
    `\nconnected to ${mongoose.connection.name}${isDryRun ? "  (dry run — nothing will be written)" : ""}`,
  );

  const col = mongoose.model("Quotation").collection;
  const total = await col.countDocuments({ deletedAt: null });
  console.log(`${total} live quotation(s)\n`);

  const rooted = await repairRoots(col);
  const linked = await repairChildren(col);
  const reparented = await repairSelfRootedRevisions(col);
  const flagged = await recomputeFlags(col);

  const remaining = await col.countDocuments({
    rootQuotation: UNSET,
    deletedAt: null,
  });

  console.log("---");
  console.log(
    `rooted ${rooted}, linked ${linked}, re-parented ${reparented}, flags corrected ${flagged}`,
  );
  console.log(
    remaining === 0
      ? "every live quotation has a root"
      : `WARNING: ${remaining} quotation(s) still unrooted — see the warnings above`,
  );

  if (!isDryRun) await summarise(col);

  await mongoose.disconnect();
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
