import mongoose from "mongoose";
import { DesignPackage, DesignRevision } from "../models/design.js";
import { WorkOrder, Bom, Item } from "../models/index.js";
import { recordAudit } from "./audit.js";
import { announceAsync } from "./notificationCentre.js";
import { inferFileMeta } from "./fileService.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";

/**
 * Design control, from the work order's point of view.
 *
 * ── The shape of the compromise ───────────────────────────────────────────
 *
 * The brief said "no separate Design Package creation is required" and, two
 * paragraphs later, "maintain complete revision history and approval records
 * for all designs". Those pull in opposite directions: revision history is
 * exactly what a package is for.
 *
 * So the package still exists and nobody has to know. Engineering uploads a
 * drawing to a work order; this creates or finds the package behind it, files
 * the upload as a revision, and links it. The word "package" never appears on
 * the work order screen. What does appear is the thing a package buys you and
 * a pile of per-WO attachments cannot: **where else this drawing is used**.
 *
 * That matters on a floor building the same 63 kVA transformer for four
 * customers. When a drawing is revised, the question is not "which work order
 * is this attached to" but "which work orders am I about to invalidate", and a
 * design attached loosely to each WO in turn cannot answer it. One package,
 * many work orders, one revision history — asked from whichever end you happen
 * to be standing at.
 *
 * ── Why approval lives on the work order, not only the package ────────────
 *
 * A revision is approved once, globally. But "is this work order cleared to
 * start" is a per-WO question: WO-1 may be running on rev B quite legitimately
 * while WO-2 waits for rev C. So the work order records which revision it was
 * cleared against, and a package revision moving on does not silently re-open
 * a work order that was already released.
 */

const nowish = () => new Date();

/** Which of the revision's three buckets a file belongs in. */
const bucketFor = (f) => {
  const name = String(f.name || f.filename || "").toLowerCase();
  const mime = String(f.mimeType || "").toLowerCase();
  if (/\.(dwg|dxf|step|stp|iges|igs|sldprt|sldasm|ipt|iam|catpart)$/.test(name)) return "cadFiles";
  if (mime.startsWith("image/")) return "photos";
  return "drawings";
};

/** Every file on a revision, whichever bucket it landed in. */
const allFiles = (rev) =>
  [...(rev?.drawings || []), ...(rev?.photos || []), ...(rev?.cadFiles || [])];

/**
 * How many files a revision really has.
 *
 * The buckets first; then FileAssets uploaded against the revision
 * (entityType DesignRevision) that never reached a bucket. Until the Design
 * Packages "attach to revision" call was fixed, every upload on that screen
 * landed as such an orphan — the drawing existed, was stamped with the
 * revision, and the work order still said "R01 has no files on it".
 */
async function revisionFileCount(rev) {
  const inBuckets = allFiles(rev).length;
  if (inBuckets || !rev?._id) return inBuckets;
  return mongoose.models.FileAsset
    ? mongoose.models.FileAsset.countDocuments({ entityType: "DesignRevision", entityId: rev._id })
    : 0;
}

/**
 * Whether the BOM on a work order is approved, and by which record.
 *
 * Two records can say so: the per-work-order stamp (the "Approve BOM" button,
 * `bomApprovedAt`) and the approval of the BOM document itself through the
 * approval engine (Bom.status APPROVED). A BOM uploaded for an order goes
 * through the engine and attaches itself once approved — but only the stamp
 * was read, so the work order said "attached but not approved" about a BOM
 * the approvers had signed. The BOM counts when it is APPROVED *and* the work
 * order carries that same version (a later edit of the BOM is a new version).
 */
export function bomApprovalOf(wo) {
  const bom = wo?.bom && typeof wo.bom === "object" && wo.bom.status ? wo.bom : null;
  const versionMatches = !bom || wo.bomVersion == null || Number(wo.bomVersion) === Number(bom.version);
  if (wo?.bomApprovedAt) return { approved: true, via: "WORK_ORDER", at: wo.bomApprovedAt };
  if (bom && bom.status === "APPROVED" && versionMatches) {
    return { approved: true, via: "BOM_APPROVAL", at: bom.approval?.approvedAt || bom.activatedAt || null, bomStatus: bom.status };
  }
  /* Superseded after it was approved: the work order stays on the revision it was raised on
     (its revision is locked); a newer standard does not un-approve it. */
  if (bom && bom.status === "OBSOLETE" && bom.version != null && Number(wo.bomVersion) === Number(bom.version) && (bom.approval?.approvedAt || bom.supersededBy || bom.activatedAt)) {
    return { approved: true, via: "BOM_APPROVAL", at: bom.approval?.approvedAt || bom.activatedAt || null, bomStatus: bom.status, superseded: true };
  }
  return {
    approved: false, via: null, at: null, bomStatus: bom?.status || null,
    reason: bom && bom.status === "APPROVED" && !versionMatches
      ? `The work order carries v${wo.bomVersion} of the BOM; v${bom.version} is the approved one.`
      : null,
  };
}

/**
 * One scannable list out of the three buckets.
 *
 * `url` is read from the populated FileAsset rather than the entry, because the
 * entry records what was uploaded and the asset records where it ended up —
 * and after a move between the local driver and Cloudinary those differ.
 */
const flattenFiles = (rev) =>
  [
    ...(rev?.drawings || []).map((f) => ({ ...f, kind: "DRAWING" })),
    ...(rev?.cadFiles || []).map((f) => ({ ...f, kind: "CAD" })),
    ...(rev?.photos || []).map((f) => ({ ...f, kind: "PHOTO" })),
  ].map((f) => {
    const fileId = f.file?._id || f.file || f._id;
    const name = f.name || f.originalName || f.file?.originalName || "file";
    const meta = inferFileMeta({
      originalName: name,
      mimeType: f.mimeType || f.file?.mimeType,
      format: f.format || f.file?.format,
    });
    return {
      _id: f._id,
      kind: f.kind,
      /* An entry is either a populated FileAsset (how revisions store files) or
         an older { file, name } entry. */
      name,
      mimeType: meta.mimeType,
      isPdf: meta.mimeType === "application/pdf",
      size: f.size || f.bytes || f.file?.bytes,
      url: f.secureUrl || f.file?.secureUrl || null,
      downloadUrl: fileId ? `/api/files/${fileId}/download` : null,
      fileId,
      uploadedBy: f.uploadedBy?.name,
      uploadedAt: f.uploadedAt,
      /* Cloudinary serves images over a URL the browser can render inline; a CAD
         file or a raw PDF cannot be thumbnailed and gets an icon instead. */
      previewable: /^image\//i.test(meta.mimeType || ""),
    };
  });

/* -------------------------------------------------------------------------- *
 * Finding or making the package
 * -------------------------------------------------------------------------- */

/**
 * The package a work order's designs belong to.
 *
 * Keyed on the product, not the work order. Two work orders for the same item
 * share one package and therefore one revision history, which is the entire
 * point — keying it on the work order would give each its own island and
 * reproduce the loose-attachment problem with extra steps.
 *
 * A work order with no item on it (a one-off, a rework) gets its own package
 * keyed to itself, because there is nothing to share with.
 */
export async function packageFor(workOrder, { actor, session } = {}) {
  const wo = typeof workOrder === "string"
    ? await WorkOrder.findById(workOrder).populate("item", "sku name")
    : workOrder;
  if (!wo) throw notFound("Work order not found");

  /*
   * A work order of a customer order files its drawings in that order's own design, not the
   * product's. Keyed on the product, customer B's drawing became the next revision of the
   * design customer A's work orders were on — and approving it moved them onto it.
   */
  if (!wo.orderPackage && wo.salesOrder) {
    const op = await (await import("./orderPackages.js")).linkWorkOrderSafe(wo, { actor });
    if (op) { wo.orderPackage = op._id; wo.packageRef = op.ref; }
  }
  if (wo.orderPackage) return orderDesignFor(wo, { actor, session });

  if (wo.designPackage) {
    const existing = await DesignPackage.findById(wo.designPackage);
    if (existing) return existing;
    /* The link points at something deleted. Fall through and make a new one
       rather than failing — a dangling reference should not stop engineering
       attaching a drawing. */
  }

  const itemId = wo.item?._id || wo.item;

  /*
   * A package pinned to this work order specifically — a one-off, or one
   * someone linked by hand on the Design Packages screen before the work order
   * pointed back at it. Checked first, because an explicit link is a decision
   * somebody made and should beat a lookup by product.
   */
  const pinned = await DesignPackage.findOne({ workOrder: wo._id });
  if (pinned) {
    wo.designPackage = pinned._id;
    await wo.save({ session });
    return pinned;
  }

  if (itemId) {
    const shared = await DesignPackage.findOne({ item: itemId, status: { $ne: "SUPERSEDED" } }).sort({ createdAt: -1 });
    if (shared) {
      wo.designPackage = shared._id;
      await wo.save({ session });
      return shared;
    }
  }

  const sku = wo.item?.sku || wo.itemName || wo.number;
  const pkg = await DesignPackage.create(
    [{
      code: itemId ? `DSG/${sku}` : `DSG/${wo.number}`,
      title: itemId ? `${wo.item?.name || sku} — design` : `${wo.number} — one-off design`,
      item: itemId || undefined,
      workOrder: itemId ? undefined : wo._id,
      customer: wo.customer,
      owner: actor?._id,
      status: "DRAFT",
      notes: itemId
        ? "Created automatically when engineering attached a drawing to a work order."
        : "One-off — this work order has no catalogue item, so the design is not shared.",
    }],
    session ? { session } : {},
  ).then(([d]) => d);

  wo.designPackage = pkg._id;
  await wo.save({ session });
  /* Register number in the plant's sequence (DES/NEMR001/0001); revisions keep it. */
  try { pkg.number = await (await import("./bomNumbering.js")).designNumberFor({ _id: pkg._id, workOrder: wo._id, plant: wo.plant }); } catch { /* numbered later by the backfill */ }
  return pkg;
}

/**
 * The design a work order of a customer order files drawings in: its order package's own.
 *
 *   1. the work order is already on its order's design → that one
 *   2. another work order of the same order has one → the same one (split work orders share it)
 *   3. otherwise a new design for the order, numbered DSG/2026/00031-1 after the package and
 *      started from the drawing the work order was on (`derivedFrom`), if any.
 *
 * A library design the work order was on stays exactly as it was: forking leaves it, its
 * revisions and every other order's work orders on it untouched.
 */
async function orderDesignFor(wo, { actor, session } = {}) {
  const op = (await import("./orderPackages.js")).default;
  const ownerId = String(wo.orderPackage);

  const current = wo.designPackage ? await DesignPackage.findById(wo.designPackage) : null;
  if (current && String(current.orderPackage || "") === ownerId) return current;

  const shared = await DesignPackage.findOne({ orderPackage: wo.orderPackage, status: { $ne: "SUPERSEDED" } }).sort({ createdAt: 1 });
  if (shared) {
    wo.designPackage = shared._id;
    await wo.save({ session });
    return shared;
  }

  const pkgDoc = await mongoose.model("OrderPackage").findById(wo.orderPackage).select("ref customer customerName customerCode salesOrderNumber itemName itemSku item").lean();
  const ref = pkgDoc?.ref || wo.packageRef;
  let code = op.designCodeFor(ref);
  for (let n = 2; await DesignPackage.exists({ code }); n += 1) code = `${op.designCodeFor(ref)}.${n}`;
  const fromRev = current?.currentRevision ? await DesignRevision.findById(current.currentRevision).select("revisionNo status").lean() : null;
  const derivedFrom = current ? { package: current._id, revision: fromRev?._id, revisionNo: fromRev?.revisionNo } : undefined;
  const itemId = wo.item?._id || wo.item;

  const pkg = await DesignPackage.create(
    [{
      code,
      title: `${pkgDoc?.itemName || wo.item?.name || pkgDoc?.itemSku || "Design"} — ${pkgDoc?.customerName || "order"} (${pkgDoc?.salesOrderNumber || wo.salesOrderNumber || ref})`,
      item: itemId || undefined,
      customer: pkgDoc?.customer || wo.customer,
      customerName: pkgDoc?.customerName, customerCode: pkgDoc?.customerCode,
      salesOrderNumber: pkgDoc?.salesOrderNumber || wo.salesOrderNumber,
      orderPackage: wo.orderPackage, packageRef: ref,
      derivedFrom,
      owner: actor?._id,
      status: "DRAFT",
      notes: current
        ? `Drawing for order package ${ref}, started from ${current.number || current.code}${fromRev ? ` ${fromRev.revisionNo}` : ""}.`
        : `Drawing for order package ${ref}.`,
    }],
    session ? { session } : {},
  ).then(([d]) => d);

  try { pkg.number = await (await import("./bomNumbering.js")).designNumberFor({ _id: pkg._id, workOrder: wo._id, plant: wo.plant }); } catch { /* numbered later by the backfill */ }
  wo.designPackage = pkg._id;
  await wo.save({ session });
  await op.noteDesign(wo.orderPackage, pkg._id, { source: "ORDER", derivedFrom, actor });
  await recordAudit({
    action: "CREATE", module: "design", entityType: "DesignPackage", entityId: pkg._id, entityNumber: pkg.code, actor,
    message: `Design for ${ref}${current ? ` started from ${current.number || current.code}${fromRev ? ` ${fromRev.revisionNo}` : ""}` : ""}`,
  }).catch(() => {});
  return pkg;
}

/**
 * Adopts an existing design onto a work order.
 *
 * The missing half of the flow. Engineering could upload a new drawing from the
 * work order, but a design that already existed — created on the Design
 * Packages screen, or belonging to another work order for the same product —
 * could only be linked from the other end. So people went to Design Packages,
 * which is the screen this whole feature was meant to make unnecessary.
 */
export async function linkPackage({ workOrder, packageId, actor, session }) {
  const wo = await WorkOrder.findById(workOrder);
  if (!wo) throw notFound("Work order not found");
  await (await import("./o2c/gates.js")).assertEngineeringOpen(wo);
  if (["COMPLETED", "CLOSED", "CANCELLED"].includes(wo.productionStage)) {
    throw conflict(`${wo.number} is ${wo.productionStage.toLowerCase()} — its design is history now.`);
  }

  const pkg = await DesignPackage.findById(packageId).populate("currentRevision", "revisionNo status");
  if (!pkg) throw notFound("That design does not exist.");
  const itemId = wo.item?._id || wo.item;
  const opkg = await import("./orderPackages.js");
  const problem = opkg.designProblem(pkg, { itemId, workOrderId: wo._id, customerId: wo.customer, packageId: wo.orderPackage });
  if (problem) throw conflict(problem);

  /* Stamp the product if the package has none, so the next work order for the
     same item finds it by itself instead of starting a rival package. */
  if (!pkg.item && itemId) {
    pkg.item = itemId;
    await pkg.save({ session });
  }

  wo.designPackage = pkg._id;
  if (pkg.currentRevision) {
    wo.designRevision = pkg.currentRevision._id;
    wo.designRevisionNo = pkg.currentRevision.revisionNo;
  }
  wo.designAttachedAt = new Date();
  wo.designAttachedBy = actor?._id;
  /*
   * Adopting a design is not approving it for this work order. The revision may
   * be approved globally and still need a look against what this work order is
   * actually building, so the per-WO approval is cleared and has to be given
   * again.
   */
  wo.designApprovedAt = undefined;
  wo.designApprovedBy = undefined;
  wo.designApprovedRevisionNo = undefined;
  if (wo.engineeringStatus === "PENDING") wo.engineeringStatus = "IN_PROGRESS";
  await wo.save({ session });

  await recordAudit({
    action: "UPDATE", module: "design", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: `Design ${pkg.code}${pkg.currentRevision ? ` ${pkg.currentRevision.revisionNo}` : ""} linked`,
  });
  const orderPkg = wo.orderPackage || (wo.salesOrder ? (await opkg.linkWorkOrderSafe(wo, { actor }))?._id : null);
  if (orderPkg) await opkg.noteDesign(orderPkg, pkg._id, { source: String(pkg.orderPackage || "") === String(orderPkg) ? "ORDER" : "LIBRARY", actor }).catch(() => {});

  return { workOrder: wo, package: pkg };
}

/* -------------------------------------------------------------------------- *
 * Attaching
 * -------------------------------------------------------------------------- */

/**
 * Files a set of uploads against the work order's design.
 *
 * Every upload lands on a revision, never loose on the work order. A drawing
 * with no revision behind it cannot be superseded, cannot be compared, and
 * cannot answer "what changed" six months later — which is the whole of what
 * design control is for.
 *
 * Uploading to an already-approved revision opens a new one rather than
 * editing it. Same rule as the BOM, same reason: an approved revision is what
 * somebody signed off, and work orders are running against it.
 */
export async function attachDesign({ workOrder, files = [], changeReason, actor, session, autoApprove = true }) {
  if (!files.length) throw badRequest("Nothing was uploaded.");

  const wo = await WorkOrder.findById(workOrder).populate("item", "sku name");
  if (!wo) throw notFound("Work order not found");
  await (await import("./o2c/gates.js")).assertEngineeringOpen(wo, { changeOrder: true, session });
  if (["COMPLETED", "CLOSED", "CANCELLED"].includes(wo.productionStage) || ["COMPLETED", "CLOSED", "CANCELLED"].includes(wo.status)) {
    throw conflict(`${wo.number} is ${String(wo.productionStage || wo.status).toLowerCase()} — its design is history now.`);
  }

  const pkg = await packageFor(wo, { actor, session });

  let revision = pkg.currentRevision ? await DesignRevision.findById(pkg.currentRevision) : null;
  let supersededPrev = null;
  const effectiveReason = changeReason?.trim() || (revision?.status === "APPROVED" ? `Updated drawing uploaded on ${wo.number}` : "");

  if (!revision || revision.status === "APPROVED") {
    const previous = revision;
    supersededPrev = previous;
    const sequence = (previous?.sequence ?? 0) + 1;
    revision = await DesignRevision.create(
      [{
        package: pkg._id,
        revisionNo: `R${sequence}`,
        sequence,
        changeReason: effectiveReason || undefined,
        supersedes: previous?._id,
        status: "DRAFT",
        createdBy: actor?._id,
        attachments: [],
      }],
      session ? { session } : {},
    ).then(([r]) => r);

    if (previous) {
      previous.supersededBy = revision._id;
      await previous.save({ session });
    }

    pkg.currentRevision = revision._id;
    pkg.status = "DRAFT";
    await pkg.save({ session });
  } else if (effectiveReason && !revision.changeReason) {
    revision.changeReason = effectiveReason;
  }

  /*
   * The revision keeps three buckets — drawings, photos, cadFiles — rather than
   * one list. Routing by mime type rather than asking the uploader means a
   * PDF filed as a photo by a tired storekeeper still lands where a reviewer
   * looks for it.
   */
  for (const f of files) {
    const entry = {
      file: f.file || f._id,
      name: f.name || f.filename,
      mimeType: f.mimeType,
      size: f.size,
      uploadedBy: actor?._id,
      uploadedAt: nowish(),
    };
    const bucket = bucketFor(f);
    /* The revision stores FileAsset references (models/design.js), like the
       design screens do. Pushing the entry object here failed validation, so
       every drawing uploaded from a work order was refused. */
    revision[bucket] = [...(revision[bucket] || []), entry.file];
  }

  const now = nowish();
  const hasPerm = (perm) => Boolean(actor?.permissionSet?.has?.(perm) || actor?.permissions?.includes?.(perm));
  const canAutoApprove = Boolean(autoApprove && (hasPerm("design.approve") || hasPerm("production.approve")));
  if (canAutoApprove) {
    revision.status = "APPROVED";
    revision.frozenAt = revision.frozenAt || now;
    revision.approval = { ...(revision.approval || {}), status: "APPROVED", approvedBy: actor?._id, approvedAt: now };
    pkg.status = "APPROVED";
    pkg.currentRevision = revision._id;
    if (supersededPrev && supersededPrev.status !== "SUPERSEDED") {
      supersededPrev.status = "SUPERSEDED";
      supersededPrev.supersededBy = revision._id;
      await supersededPrev.save({ session });
    }
    await pkg.save({ session });
  }
  await revision.save({ session });

  wo.designPackage = pkg._id;
  wo.designRevision = revision._id;
  wo.designRevisionNo = revision.revisionNo;
  wo.designAttachedAt = now;
  wo.designAttachedBy = actor?._id;
  wo.pendingDesignRevision = undefined;
  wo.designUpdateAvailable = undefined;
  if (canAutoApprove) {
    wo.designApprovedAt = now;
    wo.designApprovedBy = actor?._id;
    wo.designApprovedRevisionNo = revision.revisionNo;
  }

  const bomAttached = Boolean(wo.bom && (wo.components || []).length);
  const bomApproved = bomAttached && (Boolean(wo.bomApprovedAt) || Boolean(await Bom.exists({ _id: wo.bom, status: "APPROVED" })));
  if (canAutoApprove && bomApproved) {
    wo.engineeringStatus = "READY";
    if (["ORDER_RECEIVED", "ENGINEERING"].includes(wo.productionStage)) {
      const fromStage = wo.productionStage;
      wo.productionStage = "READY_FOR_PRODUCTION";
      wo.stageHistory = [
        ...(wo.stageHistory || []),
        {
          from: fromStage,
          to: "READY_FOR_PRODUCTION",
          at: now,
          by: actor?._id,
          note: `Drawing ${revision.revisionNo} uploaded & approved — engineering complete`,
        },
      ];
    }
  } else if (wo.engineeringStatus === "PENDING") {
    wo.engineeringStatus = "IN_PROGRESS";
  }
  await wo.save({ session });

  /* Always keep OrderPackage synced whenever design files are uploaded on a WO. */
  let orderPackage = null;
  try {
    const opkg = await import("./orderPackages.js");
    const linkedPkg = wo.orderPackage
      ? await mongoose.models.OrderPackage?.findById(wo.orderPackage).select("_id ref").lean()
      : (wo.salesOrder ? await opkg.linkWorkOrderSafe(wo, { actor }) : null);
    const orderPkgId = linkedPkg?._id || wo.orderPackage || null;
    if (orderPkgId) {
      await opkg.noteDesign(orderPkgId, pkg._id, {
        source: String(pkg.orderPackage || "") === String(orderPkgId) ? "ORDER" : "WORK_ORDER",
        actor,
        silent: true,
      });
      await mongoose.models.OrderPackage?.updateOne(
        { _id: orderPkgId },
        {
          $push: {
            events: {
              by: actor?._id,
              byName: actor?.name || actor?.email || "",
              kind: "DESIGN",
              text: `${files.length} design file(s) uploaded on ${wo.number} (${pkg.number || pkg.code} ${revision.revisionNo}${canAutoApprove ? ", approved" : ""})${effectiveReason ? ` — ${effectiveReason}` : ""}`,
            },
          },
        },
      );
      orderPackage = { _id: orderPkgId, ref: linkedPkg?.ref || wo.packageRef || null, synced: true };
    }
  } catch { /* non-blocking package sync */ }

  await recordAudit({
    action: "UPLOAD", module: "design", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: `${files.length} design file(s) attached to ${revision.revisionNo}${canAutoApprove ? " (approved)" : ""}${effectiveReason ? ` — ${effectiveReason}` : ""}`,
  });

  return { workOrder: wo, package: pkg, revision, approved: canAutoApprove, orderPackage };
}

/* -------------------------------------------------------------------------- *
 * Where a design is used
 * -------------------------------------------------------------------------- */

/**
 * Every work order running on this design, and which revision each is on.
 *
 * The question engineering actually asks before revising a drawing. A list of
 * work orders is not enough on its own — WO-1 on rev B and WO-2 on rev C are in
 * different positions, and only one of them is affected by what happens to rev
 * C. So each row carries its revision and whether it is the current one.
 */
export async function designUsage(packageId) {
  const pkg = await DesignPackage.findById(packageId)
    .populate("item", "sku name")
    .populate("currentRevision", "revisionNo status sequence")
    .lean();
  if (!pkg) throw notFound("Design not found");

  /*
   * The files come back with their URLs, not just a count.
   *
   * This used to return `fileCount` and strip the buckets, which was right when
   * nothing could actually store a file — the adapter between the modules and
   * Cloudinary was broken, so there was never a URL to return. Now there is,
   * and a design panel that says "3 files" without showing them is asking an
   * engineer to take the system's word for what the drawing is.
   */
  const revisions = await DesignRevision.find({ package: pkg._id })
    .select("revisionNo sequence status changeReason approval drawings photos cadFiles createdAt")
    .populate("approval.approvedBy", "name")
    /* Revisions store FileAsset references directly (models/design.js). */
    .populate("drawings photos cadFiles", "originalName secureUrl mimeType format bytes provider uploadedBy createdAt")
    .sort({ sequence: -1 })
    .lean();

  /* A work order keeps its customer as a reference — there is no customerName on it, so the
     usage list showed no customer at all. */
  const workOrders = await WorkOrder.find({ designPackage: pkg._id })
    .select("number productionStage designRevisionNo designApprovedAt customer quantity requiredBy designUpdateAvailable")
    .populate("customer", "name code")
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();

  const currentNo = pkg.currentRevision?.revisionNo;

  return {
    package: { _id: pkg._id, code: pkg.code, title: pkg.title, status: pkg.status, item: pkg.item },
    currentRevision: pkg.currentRevision,
    revisions: revisions.map((r) => ({
      ...r,
      fileCount: (r.drawings?.length || 0) + (r.photos?.length || 0) + (r.cadFiles?.length || 0),
      /* Flattened, with the bucket kept as `kind`. The three buckets are a
         storage detail; what a reader wants is one list they can scan, with
         enough on each row to tell a general arrangement from a photo of the
         nameplate. */
      files: flattenFiles(r),
      drawings: undefined, photos: undefined, cadFiles: undefined,
      /* Which work orders sit on this specific revision — the number that
         decides whether superseding it is a small change or a large one. */
      usedBy: workOrders.filter((w) => w.designRevisionNo === r.revisionNo).map((w) => w.number),
    })),
    usedIn: workOrders.map((w) => ({
      _id: w._id,
      number: w.number,
      stage: w.productionStage,
      revisionNo: w.designRevisionNo,
      onCurrentRevision: w.designRevisionNo === currentNo,
      approved: Boolean(w.designApprovedAt),
      customerName: w.customer?.name || null,
      /* A newer drawing was approved while this order was in production; it stays until moved. */
      newerRevisionWaiting: w.designUpdateAvailable?.revisionNo || null,
      quantity: w.quantity,
      requiredBy: w.requiredBy,
    })),
    /* Live work orders on an older revision. Superseding a drawing while these
       are running is the thing that quietly builds the wrong product. */
    stale: workOrders.filter(
      (w) => w.designRevisionNo && w.designRevisionNo !== currentNo &&
        !["COMPLETED", "CANCELLED"].includes(w.productionStage),
    ).map((w) => ({ number: w.number, revisionNo: w.designRevisionNo, stage: w.productionStage })),
  };
}

/* -------------------------------------------------------------------------- *
 * Approving, and releasing
 * -------------------------------------------------------------------------- */

/** Approves the design revision this work order is running against. */
export async function approveDesign({ workOrder, comments, actor, session }) {
  const wo = await WorkOrder.findById(workOrder);
  if (!wo) throw notFound("Work order not found");
  await (await import("./o2c/gates.js")).assertEngineeringOpen(wo);
  if (!wo.designRevision) {
    throw conflict(`${wo.number} has no design attached yet — there is nothing to approve.`);
  }

  const revision = await DesignRevision.findById(wo.designRevision);
  if (!revision) throw notFound("The design revision this work order points at no longer exists.");
  if (!(await revisionFileCount(revision))) {
    throw conflict(`${revision.revisionNo} has no files on it. Attach the drawing before approving it.`);
  }

  if (revision.status !== "APPROVED") {
    revision.status = "APPROVED";
    revision.approval = {
      ...(revision.approval || {}),
      status: "APPROVED",
      approvedBy: actor?._id,
      approvedAt: nowish(),
    };
    /* frozenAt is what the model's own pre-save guard reads. Setting the status
       without it leaves an "approved" revision that can still be edited. */
    revision.frozenAt = nowish();
    if (comments) {
      revision.comments = [...(revision.comments || []), {
        by: actor?._id, byName: actor?.name, type: "APPROVAL", text: comments, at: nowish(),
      }];
    }
    await revision.save({ session });

    await DesignPackage.updateOne(
      { _id: revision.package },
      { $set: { status: "APPROVED" } },
      session ? { session } : {},
    );
  }

  /*
   * Per work order as well as per revision. A revision is approved once
   * globally, but "is this work order cleared" is its own question — WO-1 may
   * legitimately run on rev B while WO-2 waits for rev C.
   */
  wo.designApprovedAt = nowish();
  wo.designApprovedBy = actor?._id;
  wo.designApprovedRevisionNo = revision.revisionNo;
  await wo.save({ session });

  await recordAudit({
    action: "APPROVE", module: "design", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: `Design ${revision.revisionNo} approved for ${wo.number}${comments ? ` — ${comments}` : ""}`,
  });

  announceAsync("WorkOrder.designApproved", wo, { actor, revision: revision.revisionNo });
  return { workOrder: wo, revision };
}

/** Approves the BOM attached to this work order, for this work order. */
export async function approveBom({ workOrder, comments, actor, session }) {
  const wo = await WorkOrder.findById(workOrder);
  if (!wo) throw notFound("Work order not found");
  await (await import("./o2c/gates.js")).assertEngineeringOpen(wo);
  if (!(wo.components || []).length) {
    throw conflict(`${wo.number} has no BOM attached — there is nothing to approve.`);
  }

  wo.bomApprovedAt = nowish();
  wo.bomApprovedBy = actor?._id;
  wo.bomApprovalComments = comments;
  await wo.save({ session });

  await recordAudit({
    action: "APPROVE", module: "production", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: `BOM approved for ${wo.number} — ${(wo.components || []).length} components${comments ? `, ${comments}` : ""}`,
  });

  return wo;
}

/**
 * What is standing between this work order and the floor.
 *
 * Returned as sentences rather than a boolean, for the same reason everywhere
 * else in this system: a greyed-out button teaches nobody anything, and
 * "the design is attached but nobody has approved it" sends someone to the
 * right desk.
 */
export async function releaseReadiness(workOrderId) {
  const wo = await WorkOrder.findById(workOrderId)
    .select("number productionStage engineeringStatus components bom bomVersion pendingBom designPackage designRevision designRevisionNo designApprovedAt designApprovedRevisionNo bomApprovedAt designApprovalRequired")
    .populate("designRevision", "revisionNo status drawings photos cadFiles")
    .populate("bom", "number code version status approval.status approval.approvedAt activatedAt")
    .lean();
  if (!wo) throw notFound("Work order not found");
  const bomApproval = bomApprovalOf(wo);
  const fileCount = await revisionFileCount(wo.designRevision);

  const designNeeded = wo.designApprovalRequired !== false;
  const revision = wo.designRevision;

  /* Same rule as the material check: a revision approved on the Design
     Packages screen counts. Requiring the per-work-order stamp meant a work
     order showing an APPROVED drawing was still refused. */
  const designApproved = Boolean(wo.designApprovedAt) || revision?.status === "APPROVED";

  const blockers = [
    !(wo.components || []).length && "No BOM is attached to this work order.",
    (wo.components || []).length && !bomApproval.approved &&
      (bomApproval.reason || (bomApproval.bomStatus && bomApproval.bomStatus !== "APPROVED"
        ? `The BOM is attached but is ${String(bomApproval.bomStatus).toLowerCase().replace(/_/g, " ")} — it has to be approved.`
        : "The BOM is attached but has not been approved.")),
    designNeeded && !revision && "No design has been attached.",
    designNeeded && revision && !fileCount && `${revision.revisionNo} has no files on it.`,
    designNeeded && revision && !designApproved &&
      `${revision.revisionNo} is ${String(revision.status || "draft").toLowerCase().replace(/_/g, " ")} — it has to be approved before release.`,
    /* Approved against an older revision. The work order is not wrong, but
       somebody should say out loud that it is running on a superseded drawing. */
    designNeeded && wo.designApprovedAt && wo.designApprovedRevisionNo &&
      wo.designApprovedRevisionNo !== wo.designRevisionNo &&
      `Approved against ${wo.designApprovedRevisionNo}, but the work order now points at ${wo.designRevisionNo}. Re-approve before releasing.`,
    ["IN_PRODUCTION", "COMPLETED", "CANCELLED"].includes(wo.productionStage) &&
      `Already ${wo.productionStage.toLowerCase().replace(/_/g, " ")}.`,
  ].filter(Boolean);

  return {
    workOrder: { _id: wo._id, number: wo.number, stage: wo.productionStage },
    bom: {
      attached: (wo.components || []).length,
      approved: bomApproval.approved,
      approvedVia: bomApproval.via,
      approvedAt: bomApproval.at,
      bomNumber: wo.bom?.number || wo.bom?.code || null,
      version: wo.bom?.version ?? wo.bomVersion ?? null,
      bomStatus: bomApproval.bomStatus,
      revisionPending: Boolean(wo.pendingBom),
    },
    design: {
      required: designNeeded,
      revisionNo: wo.designRevisionNo,
      files: fileCount,
      approvedAt: wo.designApprovedAt,
      revisionStatus: revision?.status,
      approved: designApproved,
      approvedRevisionNo: wo.designApprovedRevisionNo,
    },
    canRelease: blockers.length === 0,
    blockers,
  };
}

/**
 * Releases the work order to the floor.
 *
 * One action with one gate, rather than a stage that drifts forward because
 * somebody edited a dropdown. Everything it checks is re-checked here rather
 * than trusted from the screen — a button can be disabled, a POST cannot.
 */
export async function releaseToProduction({ workOrder, notes, actor, session }) {
  /* Order-to-cash: Design releases only what management approved and froze (O2C-304..309); the plan follows. */
  await (await import("./o2c/gates.js")).assertReleasable(workOrder, { plan: false });
  const readiness = await releaseReadiness(workOrder);
  if (!readiness.canRelease) {
    throw conflict(
      `${readiness.workOrder.number} is not ready for the floor:\n  · ${readiness.blockers.join("\n  · ")}`,
    );
  }

  const wo = await WorkOrder.findById(workOrder);
  wo.engineeringStatus = "READY";
  wo.productionStage = "READY_FOR_PRODUCTION";
  wo.releasedToProductionAt = nowish();
  wo.releasedToProductionBy = actor?._id;
  wo.releaseNotes = notes;
  await wo.save({ session });

  await recordAudit({
    action: "RELEASE", module: "production", entityType: "WorkOrder",
    entityId: wo._id, entityNumber: wo.number, actor,
    message: `Released to production — BOM and design ${wo.designApprovedRevisionNo || ""} approved${notes ? `. ${notes}` : ""}`,
  });

  announceAsync("WorkOrder.releasedToProduction", wo, { actor });
  return wo;
}

export default {
  packageFor,
  linkPackage,
  attachDesign,
  designUsage,
  approveDesign,
  approveBom,
  releaseReadiness,
  releaseToProduction,
};
