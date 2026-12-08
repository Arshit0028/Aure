import mongoose from 'mongoose';
import { withTransaction } from '../config/db.js';
import { Bom, WorkOrder, Item } from "../models/index.js";
import { recordAudit } from "./audit.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";

/**
 * BOM revision control.
 *
 * The rule, stated once: **an approved BOM is never edited.** Changing one means
 * creating the next revision, modifying that, and putting it through management
 * approval. Only then does it become the active standard BOM, and the one it
 * replaced stays exactly as it was.
 *
 * ── Why the old version has to survive ────────────────────────────────────
 *
 * Work orders raised last month copied v3. If v3 can be edited, those work
 * orders' material requirements change retroactively — material already issued
 * against quantities that no longer exist anywhere, and a variance report that
 * cannot reconcile. The historical revision is not an archive; it is what those
 * work orders are still measured against.
 *
 * The schema already had `version`, `status`, `approval` and a unique
 * `(item, version)` index. What it lacked was anything stopping someone saving
 * over v3 rather than creating v4, and any record of *why* v4 exists. Both are
 * here.
 *
 * ── What a revision records ───────────────────────────────────────────────
 *
 * Revision number, change reason, which components moved and by how much, who
 * created it and when, approval state, who approved and when — and a pointer to
 * the revision it supersedes, so the history is a chain rather than a set of
 * rows that happen to share an item.
 *
 * The component diff is computed, not typed. Asked to describe their own change,
 * people write "updated quantities"; computed, it says copper bar went from
 * 240kg to 255kg and the HV bushing was removed. The second is what an approver
 * needs to see, and it is the difference between an approval and a rubber stamp.
 */

const round = (n, d = 4) => Number(Number(n || 0).toFixed(d));

/* -------------------------------------------------------------------------- *
 * The diff
 * -------------------------------------------------------------------------- */

/**
 * What changed between two component lists.
 *
 * Keyed on item, because a BOM line's _id changes when the array is rebuilt by a
 * form and diffing on it would report every line as removed-and-added — which is
 * technically true and completely useless to a reader.
 */
export function diffComponents(before = [], after = []) {
  const key = (c) => String(c.item?._id || c.item);
  const was = new Map(before.map((c) => [key(c), c]));
  const now = new Map(after.map((c) => [key(c), c]));

  const changes = [];

  for (const [id, c] of now) {
    const prev = was.get(id);
    if (!prev) {
      changes.push({
        type: "ADDED",
        item: id,
        sku: c.sku || c.item?.sku,
        name: c.description || c.item?.name,
        toQty: round(c.quantity),
        note: `Added at ${round(c.quantity)}`,
      });
      continue;
    }

    const qtyMoved = round(prev.quantity) !== round(c.quantity);
    const scrapMoved = round(prev.scrapPct || 0) !== round(c.scrapPct || 0);
    if (!qtyMoved && !scrapMoved) continue;

    const delta = round(c.quantity - prev.quantity);
    const pct = prev.quantity ? round((delta / prev.quantity) * 100, 1) : null;

    changes.push({
      type: "CHANGED",
      item: id,
      sku: c.sku || c.item?.sku,
      name: c.description || c.item?.name,
      fromQty: round(prev.quantity),
      toQty: round(c.quantity),
      delta,
      deltaPct: pct,
      fromScrapPct: prev.scrapPct || 0,
      toScrapPct: c.scrapPct || 0,
      note: qtyMoved
        ? `${round(prev.quantity)} → ${round(c.quantity)}${pct != null ? ` (${delta > 0 ? "+" : ""}${pct}%)` : ""}`
        : `Scrap allowance ${prev.scrapPct || 0}% → ${c.scrapPct || 0}%`,
    });
  }

  for (const [id, c] of was) {
    if (now.has(id)) continue;
    changes.push({
      type: "REMOVED",
      item: id,
      sku: c.sku || c.item?.sku,
      name: c.description || c.item?.name,
      fromQty: round(c.quantity),
      note: `Removed (was ${round(c.quantity)})`,
    });
  }

  return changes;
}

/* -------------------------------------------------------------------------- *
 * Creating a revision
 * -------------------------------------------------------------------------- */

/**
 * The only way to change an approved BOM.
 *
 * Copies the current active revision into a new DRAFT at the next version
 * number, linked back to the one it supersedes. The caller then edits the draft
 * — which is safe, because a draft drives nothing — and submits it.
 *
 * A change reason is required and deliberately not optional. It is the field an
 * approver reads first and the only part of the record that says *why*; a
 * revision chain of "v4, v5, v6" with no reasons is a chain nobody can audit.
 */
export async function createRevision({ bom: bomId, item: itemId, changeReason, actor, fromSuperseded = false }) {
  if (!changeReason || String(changeReason).trim().length < 8) {
    throw badRequest(
      "A revision needs a reason — what changed and why. It is the first thing the approver reads, and a chain of revisions with no reasons cannot be audited later.",
    );
  }

  const source = bomId
    ? await Bom.findById(bomId).lean()
    : await Bom.findOne({ item: itemId, status: "APPROVED", isDefault: true }).sort({ version: -1 }).lean();

  if (!source) throw notFound("No BOM to revise. Create a standard BOM for this product first.");

  /* The next revision starts from the current standard, never from one it replaced. A work
     order revising the (older) revision it is locked on passes fromSuperseded. */
  if (!fromSuperseded && ["OBSOLETE", "CANCELLED"].includes(source.status)) {
    const current = await Bom.findOne({ item: source.item, status: "APPROVED", isDefault: true }).select("code version").lean();
    throw Object.assign(conflict(
      `${source.code} v${source.version} is ${source.status.toLowerCase()} — it was replaced${current ? ` by v${current.version}` : ""}. ` +
      `Revise ${current ? `v${current.version}, the current standard,` : "the current standard"} instead.`,
    ), { code: "OBSOLETE_REVISION", details: current ? { bomId: current._id } : undefined });
  }
  const product = await Item.findById(source.item).select("sku productStatus isActive").lean();
  if (product && (product.isActive === false || ["DISCONTINUED", "OBSOLETE"].includes(product.productStatus))) {
    throw conflict(`${product.sku} is ${product.isActive === false ? "deactivated" : product.productStatus.toLowerCase()} — a new BOM revision cannot be started for it.`);
  }

  /* An open draft already exists: revising again would leave two competing
     drafts and no way to say which is the real next version. */
  /* PENDING_APPROVAL is the status a BOM sent for approval actually carries; "PENDING" alone
     never matched, so a second revision could be started beside one with the approver. */
  const openDraft = await Bom.findOne({
    item: source.item,
    status: { $in: ["DRAFT", "PENDING", "PENDING_APPROVAL"] },
  }).select("code version status").lean();

  if (openDraft) {
    throw conflict(
      `${openDraft.code} v${openDraft.version} is already ${openDraft.status.toLowerCase().replace(/_/g, " ")} for this product. ` +
      `Finish or cancel that revision before starting another — two open revisions means nobody can say which one is next.`,
    );
  }

  const latest = await Bom.findOne({ item: source.item }).sort({ version: -1 }).select("version").lean();
  const nextVersion = (latest?.version || 0) + 1;

  const { bomNumberFor } = await import("./bomNumbering.js");
  const revision = await Bom.create({
    item: source.item,
    code: source.code,
    number: source.number || await bomNumberFor({ item: source.item, plant: source.plant }),
    version: nextVersion,
    components: source.components,
    operations: source.operations,
    /* The other charges Design / costing set go with the recipe to its next version. */
    costHeads: source.costHeads || [],
    quantity: source.quantity,
    uom: source.uom,
    status: "DRAFT",
    isDefault: false,
    /* The chain. Without this, revisions are rows that happen to share an item. */
    supersedes: source._id,
    supersedesVersion: source.version,
    changeReason: String(changeReason).trim(),
    createdBy: actor?._id,
  });

  await recordAudit({
    action: "CREATE",
    module: "production",
    entityType: "Bom",
    entityId: revision._id,
    entityNumber: `${revision.code} v${revision.version}`,
    actor,
    message: `Revision ${nextVersion} created from v${source.version} — ${changeReason}`,
  });

  return revision;
}

/**
 * Refuses an edit that would change an approved BOM in place.
 *
 * Called from the BOM update path. The whole revision scheme rests on this one
 * check: without it, everything above is a convention rather than a rule, and
 * conventions lose to whoever is in a hurry.
 */
export function assertEditable(bom) {
  if (!bom) throw notFound("BOM not found");

  if (bom.status === "APPROVED") {
    throw conflict(
      `${bom.code} v${bom.version} is approved and cannot be edited. Work orders raised against it are still measured by it, ` +
      `so changing it now would silently restate material that has already been issued. Create a revision instead.`,
    );
  }
  if (bom.status === "PENDING" || bom.status === "PENDING_APPROVAL") {
    throw conflict(
      `${bom.code} v${bom.version} is with management for approval. Withdraw it before editing, or the approver is reading one thing and approving another.`,
    );
  }
  if (bom.status === "OBSOLETE") {
    throw conflict(`${bom.code} v${bom.version} is superseded. Revise the current active version instead.`);
  }
  return bom;
}

/* -------------------------------------------------------------------------- *
 * Approval and activation
 * -------------------------------------------------------------------------- */

/** What an approver is being asked to agree to. */
export async function revisionSummary(bomId) {
  const bom = await Bom.findById(bomId)
    .populate("components.item", "sku name")
    .populate("createdBy", "name email")
    .populate("supersedes")
    .lean();
  if (!bom) throw notFound("BOM not found");

  const previous = bom.supersedes
    ? await Bom.findById(bom.supersedes._id || bom.supersedes)
        .populate("components.item", "sku name")
        .lean()
    : null;

  const changes = previous ? diffComponents(previous.components, bom.components) : [];

  /* How much of the plant this lands on. An approver weighing a copper increase
     needs to know it affects nine open work orders, not just the drawing. */
  const affected = await WorkOrder.countDocuments({
    item: bom.item,
    productionStage: { $nin: ["COMPLETED", "CANCELLED"] },
  });

  /* Every revision of the product, for the revisions screen (it reads `item` and `revisions`). */
  const [product, chain] = await Promise.all([
    Item.findById(bom.item).select("sku name").lean(),
    Bom.find({ item: bom.item })
      .sort({ version: -1 })
      .select("code number version status isDefault changeReason supersedes supersededBy supersedesVersion supersededAt createdBy createdAt activatedBy activatedAt effectiveFrom approval components")
      .populate("createdBy", "name")
      .populate("activatedBy", "name")
      .populate("approval.approvedBy", "name")
      .lean(),
  ]);
  const revisions = chain.map(({ components, ...r }) => ({ ...r, componentCount: (components || []).length }));
  const pick = (type) => changes.filter((c) => c.type === type);

  return {
    bom,
    item: product,
    revisions,
    previous: previous ? { _id: previous._id, code: previous.code, version: previous.version } : null,
    changeReason: bom.changeReason,
    changes,
    /* The same changes grouped the way the "What changed" dialog lists them. */
    diff: {
      added: pick("ADDED").map((c) => ({ sku: c.sku, name: c.name, quantity: c.toQty })),
      removed: pick("REMOVED").map((c) => ({ sku: c.sku, name: c.name, quantity: c.fromQty })),
      changed: pick("CHANGED").map((c) => ({ sku: c.sku, name: c.name, from: c.fromQty, to: c.toQty })),
    },
    changeCount: changes.length,
    openWorkOrders: affected,
    note: previous
      ? `${changes.length} component change(s) against v${previous.version}.`
      : "First revision — there is nothing to compare it against.",
  };
}

/**
 * Makes an approved revision the active standard BOM.
 *
 * Three things happen together and all three matter: this revision becomes
 * APPROVED and default, the one it supersedes becomes OBSOLETE and stops being
 * default, and work orders already raised keep their own copied components
 * untouched.
 *
 * That last one is not code here — it is why `WorkOrder.components` was a
 * snapshot in the first place. Worth stating because a future reader looking for
 * "where do work orders get updated on activation" should find the answer
 * "they do not, deliberately" rather than concluding it was forgotten.
 */
export async function activateRevision({ bom: bomId, actor, effectiveFrom }) {
  return withTransaction(async (session) => {
  const bom = await Bom.findById(bomId).session(session);
  if (!bom) throw notFound("BOM not found");

  if (bom.status !== "APPROVED") {
    throw conflict(
      `${bom.code} v${bom.version} is ${bom.status.toLowerCase()}. Only a management-approved revision can become the active standard BOM.`,
    );
  }
  if (bom.isDefault) return { alreadyActive: true, bom };

  // Competing revisions share the same product write lock.
  const locked = await mongoose.model("Item").collection.updateOne({ _id: bom.item }, { $inc: { bomActivationVersion: 1 } }, { session });
  if (!locked.matchedCount) throw conflict("BOM product no longer exists");
  const defaults = await Bom.find({ item: bom.item, isDefault: true, _id: { $ne: bom._id } }).session(session);
  if (defaults.length > 1) throw conflict("Multiple active BOMs already exist; reconcile them before activation");
  const previous = defaults[0];

  if (previous) {
    previous.isDefault = false;
    previous.status = "OBSOLETE";
    previous.supersededBy = bom._id;
    previous.supersededAt = new Date();
    await previous.save({ session });
  }

  bom.isDefault = true;
  bom.effectiveFrom = effectiveFrom ? new Date(effectiveFrom) : new Date();
  bom.activatedBy = actor?._id;
  bom.activatedAt = new Date();
  await bom.save({ session });

  await recordAudit({
    action: "RELEASE",
    module: "production",
    entityType: "Bom",
    entityId: bom._id,
    entityNumber: `${bom.code} v${bom.version}`,
    actor,
    message: previous
      ? `v${bom.version} is now the active standard BOM; v${previous.version} superseded`
      : `v${bom.version} is now the active standard BOM`,
  }, session);

  return { bom, superseded: previous ? { code: previous.code, version: previous.version } : null };
  });
}

/** The full chain for a product, newest first. */
export async function revisionHistory(itemId) {
  const rows = await Bom.find({ item: itemId })
    .sort({ version: -1 })
    .populate("createdBy", "name")
    /* The approver is kept in approval.approvedBy — there is no top-level approvedBy, and
       populating one threw, so this history never loaded. */
    .populate("approval.approvedBy", "name")
    .select("code version status isDefault changeReason supersedesVersion createdBy createdAt approval activatedAt effectiveFrom components")
    .lean();

  const product = await Item.findById(itemId).select("sku name").lean();

  return {
    product,
    revisions: rows.map((r) => ({
      _id: r._id,
      code: r.code,
      version: r.version,
      status: r.status,
      isActive: r.isDefault,
      changeReason: r.changeReason || "",
      supersedesVersion: r.supersedesVersion ?? null,
      componentCount: (r.components || []).length,
      createdBy: r.createdBy?.name || "",
      createdAt: r.createdAt,
      approvedBy: r.approval?.approvedBy?.name || "",
      approvedAt: r.approval?.approvedAt,
      effectiveFrom: r.effectiveFrom,
    })),
  };
}

export default {
  diffComponents,
  createRevision,
  assertEditable,
  revisionSummary,
  activateRevision,
  revisionHistory,
};
