import { Router } from 'express';
import mongoose from 'mongoose';
import { DesignPackage, DesignRevision, WorkOrder, FileAsset } from '../../models/index.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, ok, created, parseQuery, paginate } from '../../utils/http.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { nextNumber } from '../../services/numberSeries.js';
import { submitForApproval, actOnRequest } from '../../services/approvalEngine.js';
import { recordAudit } from '../../services/audit.js';

const router = Router();
router.use(authenticate);

/* ------------------------------- Design packages ------------------------------- */

router.get('/packages', requirePermission('design.read'), asyncHandler(async (req, res) => {
  const q = parseQuery(req, { searchable: ['code', 'title', 'customerName', 'customerCode', 'salesOrderNumber'], allowed: ['item', 'workOrder', 'status'] });
  const result = await paginate(DesignPackage, q, [
    { path: 'item', select: 'sku name' },
    { path: 'workOrder', select: 'number status' },
    { path: 'currentRevision', select: 'revisionNo status effectiveDate' }
  ]);
  ok(res, result.data, result.meta);
}));

router.get('/packages/:id', requirePermission('design.read'), asyncHandler(async (req, res) => {
  const pkg = await DesignPackage.findById(req.params.id)
    .populate('item', 'sku name')
    .populate('workOrder', 'number status')
    .populate({
      path: 'currentRevision',
      populate: [
        { path: 'drawings photos cadFiles', select: 'originalName secureUrl mimeType format bytes createdAt uploadedBy' },
      ],
    })
    .lean();
  if (!pkg) throw notFound('Design package not found');
  /*
   * The revision's buckets are arrays of FileAsset ids (models/design.js), so
   * they are populated directly. An earlier version populated `drawings.file`
   * — a path that does not exist on a ref array — and every attachment came
   * back as a bare id with nothing to click.
   */
  const revisions = await DesignRevision.find({ package: pkg._id })
    .sort({ sequence: -1 })
    .populate('drawings photos cadFiles', 'originalName secureUrl mimeType format bytes createdAt uploadedBy')
    .populate('comments.by', 'name')
    .lean();
  ok(res, { ...pkg, revisions });
}));

router.post('/packages', requirePermission('design.create'), asyncHandler(async (req, res) => {
  const payload = { ...req.body, code: req.body.code || await nextNumber('DesignPackage'), owner: req.user._id, createdBy: req.user._id };
  const pkg = await DesignPackage.create(payload);

  // A work order can point at exactly one controlled package.
  if (pkg.workOrder) {
    await WorkOrder.updateOne({ _id: pkg.workOrder }, { $set: { designPackage: pkg._id } });
  }

  await recordAudit({ action: 'CREATE', module: 'design', entityType: 'DesignPackage', entityId: pkg._id, entityNumber: pkg.code, actor: req.user });
  created(res, pkg);
}));

router.post('/packages/:id/attach-to-work-order', requirePermission('design.update', 'production.create'), asyncHandler(async (req, res) => {
  const pkg = await DesignPackage.findById(req.params.id);
  if (!pkg) throw notFound('Design package not found');
  const wo = await WorkOrder.findById(req.body.workOrder);
  if (!wo) throw badRequest('Work order not found');
  if (['RELEASED', 'COMPLETED', 'CLOSED'].includes(wo.status)) throw conflict('The work order is already released — attach the design before release');
  /*
   * The same rules as attaching from the work order (round 99): frozen engineering stays frozen
   * (O2C-308), a design drawn for another product is refused, and so is another customer's order
   * drawing. This route skipped all three.
   */
  await (await import('../../services/o2c/gates.js')).assertEngineeringOpen(wo);
  const opkg = await import('../../services/orderPackages.js');
  const problem = opkg.designProblem(pkg, { itemId: wo.item, workOrderId: wo._id, customerId: wo.customer, packageId: wo.orderPackage });
  if (problem) throw conflict(problem);

  /*
   * Linking stamps the product onto the package, not just the work order.
   *
   * A package created by hand on the Design Packages screen has no item — the
   * form does not ask for one — so `packageFor()`, which finds a work order's
   * design by product, could never match it. The design existed, the work order
   * existed, and neither could see the other: exactly the "design remains
   * unattached" symptom.
   *
   * Stamping the item also makes the design shareable. The next work order for
   * the same product finds it automatically instead of starting a second
   * package for the same drawing, which is how one product ends up with three
   * competing revision histories.
   */
  if (!pkg.item && (wo.item || wo.itemName)) pkg.item = wo.item;

  /*
   * `workOrder` is only set for a genuinely one-off design. Once a package is
   * keyed to a product it is shared, and pinning it to whichever work order
   * happened to link it last would make the other work orders look like
   * strangers to their own drawing.
   */
  if (!pkg.item) pkg.workOrder = wo._id;

  await pkg.save();
  wo.designPackage = pkg._id;
  /* The work order takes the current revision straight away, so the release
     gate has something to compare against instead of reading "no design". */
  if (pkg.currentRevision) {
    const current = await DesignRevision.findById(pkg.currentRevision).select('revisionNo status').lean();
    if (current) {
      wo.designRevision = current._id;
      wo.designRevisionNo = current.revisionNo;
      wo.designAttachedAt = new Date();
      wo.designAttachedBy = req.user._id;
    }
  }
  await wo.save();

  await recordAudit({ action: 'UPDATE', module: 'design', entityType: 'DesignPackage', entityId: pkg._id, entityNumber: pkg.code, actor: req.user, message: `Linked to work order ${wo.number}` });
  const orderPkg = wo.orderPackage || (wo.salesOrder ? (await opkg.linkWorkOrderSafe(wo, { actor: req.user }))?._id : null);
  if (orderPkg) await opkg.noteDesign(orderPkg, pkg._id, { source: String(pkg.orderPackage || '') === String(orderPkg) ? 'ORDER' : 'LIBRARY', actor: req.user }).catch(() => {});
  ok(res, { package: pkg, workOrder: wo });
}));

/* -------------------------------- Revisions ------------------------------------ */

/**
 * Creating a revision is the only way to change design content.
 * The previous revision is marked superseded once this one is approved.
 */
router.post('/packages/:id/revisions', requirePermission('design.create'), asyncHandler(async (req, res) => {
  const pkg = await DesignPackage.findById(req.params.id);
  if (!pkg) throw notFound('Design package not found');

  const latest = await DesignRevision.findOne({ package: pkg._id }).sort({ sequence: -1 }).lean();
  const sequence = (latest?.sequence || 0) + 1;
  const revisionNo = req.body.revisionNo || `R${String(sequence).padStart(2, '0')}`;

  const revision = await DesignRevision.create({
    package: pkg._id,
    revisionNo,
    sequence,
    changeReason: req.body.changeReason,
    engineeringNotes: req.body.engineeringNotes,
    effectiveDate: req.body.effectiveDate,
    supersedes: latest?._id,
    drawings: req.body.drawings || [],
    photos: req.body.photos || [],
    cadFiles: req.body.cadFiles || [],
    createdBy: req.user._id
  });

  pkg.currentRevision = revision._id;
  pkg.status = 'DRAFT';
  await pkg.save();

  await recordAudit({ action: 'CREATE', module: 'design', entityType: 'DesignRevision', entityId: revision._id, entityNumber: `${pkg.code}/${revisionNo}`, actor: req.user, message: req.body.changeReason });
  created(res, revision);
}));

router.patch('/revisions/:id', requirePermission('design.update'), asyncHandler(async (req, res) => {
  const rev = await DesignRevision.findById(req.params.id);
  if (!rev) throw notFound('Revision not found');
  if (rev.frozenAt) throw conflict('This revision is approved and frozen. Create a new revision instead.');
  if (rev.status === 'PENDING_APPROVAL') throw conflict('This revision is out for approval. Withdraw it before editing.');
  Object.assign(rev, req.body, { updatedBy: req.user._id });
  await rev.save();
  ok(res, rev);
}));

/**
 * Files the uploads onto the revision.
 *
 * `FileUpload` posts to /files, which creates the FileAsset and stamps it with
 * entityType DesignRevision — and stops there. Nothing put the file on
 * `revision.drawings`, so the panel's own `existing` list was always empty and
 * the screen carried a note telling the user to "attach them to the revision
 * record", which was not a step the interface offered. The files were uploaded
 * and effectively lost.
 *
 * Routing by mime type rather than asking: a PDF filed as a photo by a tired
 * storekeeper still lands where a reviewer looks for it.
 */
router.post('/revisions/:id/files', requirePermission('design.create', 'design.update'), asyncHandler(async (req, res) => {
  const rev = await DesignRevision.findById(req.params.id);
  if (!rev) throw notFound('Revision not found');
  if (rev.frozenAt) throw conflict(`${rev.revisionNo} is approved and frozen. Create a new revision to change its files.`);

  const ids = [].concat(req.body.files || []).filter(Boolean);
  if (!ids.length) throw badRequest('Name the files to attach.');

  const assets = await FileAsset.find({ _id: { $in: ids } })
    .select('originalName secureUrl mimeType bytes')
    .lean();
  if (!assets.length) throw badRequest('None of those files exist.');

  const bucketFor = (a) => {
    const name = String(a.originalName || '').toLowerCase();
    if (/\.(dwg|dxf|step|stp|iges|igs|sldprt|sldasm|ipt|iam|catpart)$/.test(name)) return 'cadFiles';
    if (String(a.mimeType || '').startsWith('image/')) return 'photos';
    return 'drawings';
  };

  /* Uploading the same file twice is a double-click, not an intention. */
  const already = new Set(
    [...(rev.drawings || []), ...(rev.photos || []), ...(rev.cadFiles || [])].map((f) => String(f?.file ?? f?._id ?? f))
  );

  let added = 0;
  for (const a of assets) {
    if (already.has(String(a._id))) continue;
    const bucket = bucketFor(a);
    /* The buckets are FileAsset references (attachmentRef). Pushing a
       { file, name, … } object here failed the cast on every save, so no file
       uploaded on this screen ever reached the revision — which is why a work
       order said "R01 has no files on it" after the drawing was uploaded. */
    rev[bucket] = [...(rev[bucket] || []), a._id];
    added += 1;
  }

  await rev.save();

  if (added > 0) {
    try {
      const pkg = await DesignPackage.findById(rev.package).select('orderPackage code number').lean();
      if (pkg?.orderPackage) {
        const opkg = await import('../../services/orderPackages.js');
        await opkg.noteDesign(pkg.orderPackage, pkg._id, { source: 'ORDER', actor: req.user, silent: true });
        await mongoose.models.OrderPackage?.updateOne(
          { _id: pkg.orderPackage },
          { $push: { events: { by: req.user?._id, byName: req.user?.name || req.user?.email || '', kind: 'DESIGN', text: `${added} drawing file(s) uploaded to ${pkg.number || pkg.code} ${rev.revisionNo}` } } },
        );
      }
    } catch { /* non-blocking package sync */ }
  }

  await recordAudit({
    action: 'UPLOAD', module: 'design', entityType: 'DesignRevision',
    entityId: rev._id, entityNumber: rev.revisionNo, actor: req.user,
    message: `${added} file(s) attached to ${rev.revisionNo}`
  });

  ok(res, { revision: rev.revisionNo, added, skipped: assets.length - added });
}));

router.post('/revisions/:id/comment', requirePermission('design.read'), asyncHandler(async (req, res) => {
  const rev = await DesignRevision.findById(req.params.id);
  if (!rev) throw notFound('Revision not found');
  rev.comments.push({ by: req.user._id, byName: req.user.name, at: new Date(), type: req.body.type || 'NOTE', text: req.body.text });
  await rev.save();
  ok(res, rev);
}));

/** Design has its own approval chain, independent of the work order's. */
router.post('/revisions/:id/submit', requirePermission('design.create', 'design.update'), asyncHandler(async (req, res) => {
  const rev = await DesignRevision.findById(req.params.id);
  if (!rev) throw notFound('Revision not found');
  if (rev.status === 'APPROVED') throw conflict('This revision is already approved');
  const pkg = await DesignPackage.findById(rev.package);

  const { required, state } = await submitForApproval({
    module: 'design', entityType: 'DesignRevision', entityId: rev._id,
    entityNumber: `${pkg?.code}/${rev.revisionNo}`, amount: 0, requester: req.user,
    attachments: [...(rev.drawings || []), ...(rev.cadFiles || [])]
  });

  rev.approval = { ...(rev.approval || {}), ...state };
  rev.status = required ? 'PENDING_APPROVAL' : 'APPROVED';
  if (!required) {
    rev.frozenAt = new Date();
    rev.approval.approvedBy = req.user._id;
    rev.approval.approvedAt = new Date();
  }
  await rev.save();

  if (pkg) {
    pkg.status = required ? 'IN_REVIEW' : 'APPROVED';
    await pkg.save();
  }
  /* No approval policy: approved on submit — the package and its live work orders move to it now
     (before, nothing followed, and work orders stayed on the old revision). */
  if (!required) await (await import('../../services/engineeringApproval.js')).afterApproval({ entityType: 'DesignRevision', entityId: rev._id, actor: req.user });

  ok(res, rev, { approvalRequired: required });
}));

router.post('/revisions/:id/decision', requirePermission('design.approve', 'approvals.approve'), asyncHandler(async (req, res) => {
  const rev = await DesignRevision.findById(req.params.id);
  if (!rev) throw notFound('Revision not found');
  if (!rev.approval?.requestId) throw badRequest('This revision has no open approval request');

  const { action, comment } = req.body;
  const { request, state } = await actOnRequest({ requestId: rev.approval.requestId, action, user: req.user, comment });

  rev.approval = { ...(rev.approval || {}), ...state };
  rev.comments.push({
    by: req.user._id, byName: req.user.name, at: new Date(),
    type: action === 'APPROVE' ? 'APPROVAL' : action === 'REJECT' ? 'REJECTION' : 'CHANGE_REQUEST',
    text: comment
  });

  const pkg = await DesignPackage.findById(rev.package);

  /*
   * The revision is saved before the package, not after.
   *
   * It was the other way round, and when the revision's freeze guard refused
   * the save the package had already been written as APPROVED — leaving a
   * package marked approved whose current revision still read
   * PENDING_APPROVAL, which is precisely what the screen showed. The record
   * that governs is the one that has to succeed first; the package is a
   * summary of it and must not be able to outrun it.
   */
  if (request.status === 'APPROVED') {
    rev.status = 'APPROVED';
    rev.frozenAt = new Date();   // design freeze
    if (rev.supersedes) {
      await DesignRevision.updateOne({ _id: rev.supersedes }, { $set: { status: 'SUPERSEDED', supersededBy: rev._id } });
    }
  } else if (request.status === 'REJECTED') {
    rev.status = 'REJECTED';
  } else if (request.status === 'CHANGES_REQUESTED') {
    rev.status = 'CHANGES_REQUESTED';
  }

  await rev.save();

  /* Only once the revision itself is safely written. */
  if (pkg) {
    if (request.status === 'APPROVED') { pkg.status = 'APPROVED'; pkg.currentRevision = rev._id; }
    else if (request.status === 'REJECTED') pkg.status = 'REJECTED';
    else if (request.status === 'CHANGES_REQUESTED') pkg.status = 'DRAFT';
    await pkg.save();
  }

  /*
   * And every work order running on this design learns the revision moved.
   * Without this a work order keeps its old designRevisionNo and the release
   * gate compares it against a revision nobody approved, which reads as "the
   * design is not approved" on a screen where it plainly is.
   */
  if (request.status === 'APPROVED') {
    /* One rule for every approval path (engineeringApproval.afterDesignApproved): live work orders on
       this design move to the newest approved revision and are stamped approved against it. */
    await (await import('../../services/engineeringApproval.js')).afterApproval({ entityType: 'DesignRevision', entityId: rev._id, actor: req.user });
  }
  ok(res, rev, { approvalStatus: request.status });
}));

router.get('/revisions/:id', requirePermission('design.read'), asyncHandler(async (req, res) => {
  const rev = await DesignRevision.findById(req.params.id)
    .populate('drawings photos cadFiles')
    .populate('comments.by', 'name')
    .populate('package', 'code title status')
    .lean();
  if (!rev) throw notFound('Revision not found');
  ok(res, rev);
}));

export default router;
