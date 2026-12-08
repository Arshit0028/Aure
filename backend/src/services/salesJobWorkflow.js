import { Job, MaterialRequirement } from '../models/salesJobWorkflow.js';
import { SalesOrder, MaterialRequest, Bom, DesignPackage, DesignRevision, WorkOrder, Inspection, InspectionPlan } from '../models/index.js';
import { nextNumber, numberFromSalesOrder } from './numberSeries.js';
import { availableQty, postMovementLine } from './stockService.js';
import { recordAudit } from './audit.js';
import { withLock } from './locks.js';
import { withTransaction } from '../config/db.js';
import { round2 } from '../utils/totals.js';
import { conflict, badRequest, notFound } from '../utils/errors.js';
import { explodeBom, componentRows, problemText, q6 } from './bomRequirement.js';
import { linePlan } from './woMaterialPlan.js';

const asId = (v) => v?._id || v;

function transition(job, status, actor, reason) {
  if (job.status === status) return;
  job.statusHistory.push({ from: job.status, to: status, at: new Date(), by: actor?._id, reason });
  job.status = status;
}

export async function createJobForSalesOrder({ order, actor, session = null }) {
  if (!order.confirmedAt) throw conflict('Sales order must be confirmed before creating a job.');
  const existing = await Job.findOne({ salesOrder: order._id }).session(session);
  if (existing) return { job: existing, created: false };

  const lines = (order.lines || []).map((line) => ({
    salesOrderLine: line._id,
    item: asId(line.item),
    description: line.description,
    quantity: line.quantity,
    uom: asId(line.uom),
    engineeringStatus: 'PENDING'
  }));
  if (!lines.length) throw badRequest('Cannot create a job without sales order lines.');

  const [job] = await Job.create([{
    number: await nextNumber('Job'), salesOrder: order._id, customer: order.customer, lead: order.lead,
    priority: order.priority || 'NORMAL', owner: order.owner || actor?._id, requiredBy: order.deliveryDate || order.promisedDate,
    warehouse: order.warehouse, lines, createdBy: actor?._id,
    statusHistory: [{ from: null, to: 'ENGINEERING_PENDING', at: new Date(), by: actor?._id, reason: 'Sales order confirmed' }]
  }], session ? { session } : {});

  order.job = job._id;
  order.jobCreatedAt = new Date();
  order.workflowStatus = 'ENGINEERING_PENDING';
  order.handoffStatus = 'NOT_REQUIRED';
  await order.save(session ? { session } : {});
  await recordAudit({ action: 'CREATE', module: 'sales', entityType: 'Job', entityId: job._id, entityNumber: job.number, actor, message: `Created from ${order.number}` }, session);
  return { job, created: true };
}

export async function getJob(id) {
  const job = await Job.findById(id)
    .populate('salesOrder', 'number status customerPoNumber')
    .populate('customer', 'code name')
    .populate('lines.item', 'sku name')
    .populate('lines.bom', 'code version status')
    .populate('lines.designPackage', 'code title status currentRevision')
    .populate('lines.designRevision', 'revisionNo status')
    .populate('workOrders', 'number status item quantity producedQty')
    .populate('materialRequirements.lines.item', 'sku name')
    .lean();
  if (!job) throw notFound('Job not found');
  return job;
}

export async function attachEngineering({ job, lineId, bomId, bomAttachments, designPackageId, designRevisionId, designAttachments, actor }) {
  const line = job.lines.id(lineId);
  if (!line) throw notFound('Job line not found');
  if (bomId) {
    const bom = await Bom.findById(bomId).lean();
    if (!bom) throw notFound('BOM not found');
    if (String(bom.item) !== String(line.item)) throw conflict('The selected BOM does not belong to this job line item.');
    if (bom.status !== 'APPROVED') throw conflict('Only an approved BOM can be attached to a job.');
    line.bom = bom._id; line.bomVersion = bom.version;
  }
  if (designPackageId) {
    const pkg = await DesignPackage.findById(designPackageId).lean();
    if (!pkg) throw notFound('Design package not found');
    if (pkg.status !== 'APPROVED') throw conflict('Only an approved design package can be attached to a job.');
    line.designPackage = pkg._id;
  }
  if (designRevisionId) {
    const rev = await DesignRevision.findById(designRevisionId).lean();
    if (!rev) throw notFound('Design revision not found');
    if (rev.status !== 'APPROVED') throw conflict('Only an approved design revision can be attached to a job.');
    line.designRevision = rev._id;
    line.designPackage = line.designPackage || rev.package;
  } else if (line.designPackage) {
    const pkg = await DesignPackage.findById(line.designPackage).lean();
    const rev = pkg?.currentRevision ? await DesignRevision.findById(pkg.currentRevision).lean() : null;
    if (rev?.status === 'APPROVED') line.designRevision = rev._id;
  }
  if (bomAttachments) line.bomAttachments = bomAttachments;
  if (designAttachments) line.designAttachments = designAttachments;
  line.engineeringStatus = line.bom && line.designPackage && line.designRevision ? 'APPROVED' : 'IN_PROGRESS';
  job.status = job.lines.every((l) => l.bom && l.designPackage && l.designRevision) ? 'READY_TO_ISSUE' : 'ENGINEERING_IN_PROGRESS';
  if (job.status === 'READY_TO_ISSUE') { job.engineeringApprovedAt = new Date(); job.engineeringApprovedBy = actor._id; }
  job.statusHistory.push({ from: job.status, to: job.status, at: new Date(), by: actor._id, reason: 'Engineering package updated' });
  await job.save();
  await recordAudit({ action: 'UPDATE', module: 'sales', entityType: 'Job', entityId: job._id, entityNumber: job.number, actor, message: `Engineering updated for line ${lineId}` });
  return job;
}

export async function planMaterials({ job, actor }) {
  if (job.status !== 'READY_TO_ISSUE' && job.status !== 'MATERIAL_SHORTFALL' && job.status !== 'MATERIAL_PARTIAL') {
    throw conflict(`Job is ${job.status.toLowerCase().replace(/_/g, ' ')} — engineering must be complete before material planning.`);
  }
  if (job.materialRequirements?.length) {
    return MaterialRequirement.find({ _id: { $in: job.materialRequirements } }).lean();
  }
  const created = [];
  for (const line of job.lines) {
    const bom = await Bom.findById(line.bom).lean();
    if (!bom || bom.status !== 'APPROVED') throw conflict(`Approved BOM is missing for ${line.description || line.item}.`);
    /* Exact, in each item's stock unit (services/bomRequirement.js) — the figure stock is compared with. */
    const exploded = await explodeBom(bom, line.quantity);
    if (!exploded.ok) throw conflict(problemText(exploded, `BOM ${bom.code} v${bom.version} cannot be scaled for ${line.description || 'this line'}`), { problems: exploded.problems });
    const requirements = [];
    for (const l of exploded.lines) {
      const required = l.requiredQty;
      const av = await availableQty(l.item, job.warehouse);
      const available = Math.max(0, av.free || 0);
      const shortfall = q6(Math.max(0, required - available));
      requirements.push({ item: l.item, uom: l.stockUom?._id, requiredQty: required, availableQty: available, shortfallQty: shortfall, status: shortfall === 0 ? 'READY' : available > 0 ? 'PARTIAL' : 'SHORTFALL' });
    }
    const [mr] = await MaterialRequirement.create([{
      number: await nextNumber('MaterialRequirement'), job: job._id, salesOrder: job.salesOrder,
      bom: bom._id, bomVersion: bom.version, warehouse: job.warehouse, requiredBy: job.requiredBy,
      lines: requirements, status: requirements.some((r) => r.shortfallQty > 0) ? 'SHORTFALL' : 'READY', plannedAt: new Date(), plannedBy: actor._id
    }]);
    created.push(mr);
  }
  job.materialRequirements = created.map((x) => x._id);
  job.materialPlanAt = new Date();
  const hasShortfall = created.some((r) => r.lines.some((l) => l.shortfallQty > 0));
  transition(job, hasShortfall ? 'MATERIAL_SHORTFALL' : 'MATERIAL_READY', actor, 'Material plan completed');
  job.workflowStatus = job.status;
  await job.save();
  await SalesOrder.updateOne({ _id: job.salesOrder }, { $set: { workflowStatus: job.status } });
  return created;
}

/*
 * One lock and one transaction per requirement. The lines used to post one by one with the requirement saved
 * at the end and no lock: a failure part-way left stock issued that the requirement did not show, and a
 * double click issued twice — both read the same outstanding quantity before either saved.
 */
export async function issueMaterial({ job, requirementId, lines, actor }) {
  if (!job.warehouse) throw badRequest('Job has no issue warehouse.');
  const out = await withLock(`job-issue:${requirementId}`, () => withTransaction((session) => issueMaterialOnce({ job, requirementId, lines, actor, session })),
    { busyMessage: 'Material is being issued against this requirement right now — refresh in a moment.' });
  await refreshMaterialAvailability(job._id);
  return out;
}

async function issueMaterialOnce({ job, requirementId, lines, actor, session }) {
  const req = await MaterialRequirement.findOne({ _id: requirementId, job: job._id }).session(session);
  if (!req) throw notFound('Material requirement not found for this job.');
  const posted = [];
  for (const input of lines || []) {
    const line = req.lines.id(input.lineId);
    if (!line) throw notFound(`Material requirement line ${input.lineId} not found.`);
    const qty = round2(Number(input.quantity || 0));
    const outstanding = round2(line.requiredQty - line.issueQty);
    if (!(qty > 0) || qty > outstanding) throw conflict(`Issue quantity for ${line.item} must be greater than zero and no more than ${outstanding}.`);
    const av = await availableQty(line.item, job.warehouse);
    if (qty > av.free) throw conflict(`Insufficient stock for material. Available ${av.free}, requested ${qty}.`);
    const entry = await postMovementLine({ item: line.item, warehouse: job.warehouse, direction: 'OUT', quantity: qty, movementType: 'ISSUE', referenceType: 'Job', referenceId: job._id, referenceNumber: job.number, user: actor, remarks: `Store issue for ${job.number}` }, session);
    posted.push(entry);
    line.issueQty = round2(line.issueQty + qty);
    line.availableQty = Math.max(0, av.free - qty);
    line.shortfallQty = round2(Math.max(0, line.requiredQty - line.issueQty));
    line.status = line.shortfallQty === 0 ? 'ISSUED' : 'PARTIAL';
  }
  req.status = req.lines.every((l) => l.issueQty >= l.requiredQty) ? 'CLOSED' : req.lines.some((l) => l.issueQty > 0) ? 'PARTIAL' : req.status;
  await req.save({ session });
  await recordAudit({ action: 'POST', module: 'inventory', entityType: 'MaterialRequirement', entityId: req._id, entityNumber: req.number, actor, message: `Issued ${posted.length} line(s) for ${job.number}` }, session);
  return { requirement: req, ledgerEntries: posted.length };
}

export async function createShortfallPR({ job, requirementId, actor }) {
  const req = await MaterialRequirement.findOne({ _id: requirementId, job: job._id }).lean();
  if (!req) throw notFound('Material requirement not found for this job.');
  const short = req.lines.filter((l) => l.shortfallQty > 0);
  if (!short.length) throw conflict('There is no material shortfall to purchase.');
  if (short.every((l) => l.materialRequest)) throw conflict('Purchase requisition already exists for this shortfall.');
  const [mr] = await MaterialRequest.create([{
    number: await nextNumber('MaterialRequest'), date: new Date(), requiredBy: job.requiredBy, source: 'JOB',
    job: job._id, salesOrder: job.salesOrder, materialRequirement: req._id,
    lines: short.map((l) => ({ item: l.item, quantity: l.shortfallQty, availableQty: l.availableQty, shortageQty: l.shortfallQty, requiredBy: job.requiredBy })),
    status: 'DRAFT', createdBy: actor._id
  }]);
  await MaterialRequirement.updateOne({ _id: req._id }, { $set: { 'lines.$[l].materialRequest': mr._id } }, { arrayFilters: [{ 'l.shortfallQty': { $gt: 0 } }] });
  await Job.updateOne({ _id: job._id }, { $addToSet: { materialRequests: mr._id } });
  return mr;
}

async function syncMaterialStatus(job, actor) {
  const reqs = await MaterialRequirement.find({ job: job._id }).lean();
  if (!reqs.length) return;
  const allReady = reqs.every((r) => r.lines.every((l) => l.issueQty >= l.requiredQty));
  const anyIssued = reqs.some((r) => r.lines.some((l) => l.issueQty > 0));
  const hasShortfall = reqs.some((r) => r.lines.some((l) => l.requiredQty > l.issueQty));
  const next = allReady ? 'MATERIAL_READY' : anyIssued ? 'MATERIAL_PARTIAL' : hasShortfall ? 'MATERIAL_SHORTFALL' : 'MATERIAL_PLANNING';
  transition(job, next, actor, 'Material availability changed');
  await job.save();
  await SalesOrder.updateOne({ _id: job.salesOrder }, { $set: { workflowStatus: job.status } });
}

export async function refreshMaterialAvailability(jobId) {
  const job = await Job.findById(jobId);
  if (!job) throw notFound('Job not found');
  const reqs = await MaterialRequirement.find({ job: job._id });
  for (const req of reqs) {
    for (const line of req.lines) {
      const av = await availableQty(line.item, job.warehouse);
      line.availableQty = av.free;
      line.shortfallQty = round2(Math.max(0, line.requiredQty - line.issueQty - line.availableQty));
      if (line.issueQty >= line.requiredQty) line.status = 'ISSUED';
      else if (line.shortfallQty === 0) line.status = 'READY';
      else if (line.issueQty > 0) line.status = 'PARTIAL';
      else line.status = 'SHORTFALL';
    }
    req.status = req.lines.every((l) => l.issueQty >= l.requiredQty) ? 'CLOSED' : req.lines.every((l) => l.shortfallQty === 0) ? 'READY' : req.lines.some((l) => l.issueQty > 0) ? 'PARTIAL' : 'SHORTFALL';
    await req.save();
  }
  const allIssued = reqs.length && reqs.every((r) => r.lines.every((l) => l.issueQty >= l.requiredQty));
  const allAvailable = reqs.length && reqs.every((r) => r.lines.every((l) => l.shortfallQty === 0));
  const next = allIssued ? 'MATERIAL_READY' : allAvailable ? 'MATERIAL_AVAILABLE' : reqs.some((r) => r.lines.some((l) => l.issueQty > 0)) ? 'MATERIAL_PARTIAL' : 'MATERIAL_SHORTFALL';
  if (job.status !== next) {
    transition(job, next, null, 'Stock availability refreshed');
    await job.save();
    await SalesOrder.updateOne({ _id: job.salesOrder }, { $set: { workflowStatus: job.status } });
  }
  return getJob(jobId);
}

export async function syncJobFromStock(jobId, actor) {
  const job = await Job.findById(jobId);
  if (!job) throw notFound('Job not found');
  await syncMaterialStatus(job, actor);
  return getJob(jobId);
}

export async function releaseProduction({ job, actor }) {
  const fresh = await Job.findById(job._id);
  if (!fresh) throw notFound('Job not found');
  if (!['MATERIAL_READY', 'PRODUCTION_READY'].includes(fresh.status)) throw conflict('Production can only be released when all required material is available and issued.');
  if (fresh.workOrders?.length) return getJob(fresh._id);
  const created = [];
  const already = [];
  /* The sales order's number, so each work order can share it (WO/2026/00031 for SO/2026/00031). */
  const jobSoNumber = (await SalesOrder.findById(fresh.salesOrder).select('number').lean())?.number;
  for (const line of fresh.lines) {
    const bom = await Bom.findById(line.bom).lean();
    if (!bom || bom.status !== 'APPROVED') throw conflict('Every job line needs an approved BOM.');
    /* Only what is not on a work order yet. Production may already have opened work orders on
       this order line (some of it, or all of it, split); releasing the job used to raise the
       full line quantity again on top of them. */
    const plan = line.salesOrderLine ? await linePlan(fresh.salesOrder, { _id: line.salesOrderLine, quantity: line.quantity }) : { remaining: line.quantity, workOrders: [] };
    already.push(...plan.workOrders.map((w) => w._id));
    const quantity = plan.remaining;
    if (!(quantity > 0)) continue;
    const exploded = await explodeBom(bom, quantity);
    if (!exploded.ok) throw conflict(problemText(exploded, `BOM ${bom.code} v${bom.version} cannot be scaled for ${line.description || 'a job line'}`), { problems: exploded.problems });
    const wo = await (await import('./productSerials.js')).saveWorkOrderWithSerials({
      number: await numberFromSalesOrder('WorkOrder', jobSoNumber), item: line.item, bom: bom._id, bomVersion: bom.version,
      salesOrder: fresh.salesOrder, salesOrderLine: line.salesOrderLine, job: fresh._id, quantity,
      priority: fresh.priority, warehouseSource: fresh.warehouse, components: componentRows(exploded),
      operations: bom.operations.map((op) => ({ seq: op.seq, name: op.name, workCenter: op.workCenter, machine: op.machine, plannedMinutes: round2((op.setupMinutes || 0) + (op.runMinutesPerUnit || 0) * quantity), inspectionRequired: op.inspectionRequired })),
      designPackage: line.designPackage, designRevision: line.designRevision, designApprovalRequired: true,
      createdBy: actor._id, status: 'DRAFT'
    },actor);
    created.push(wo);
    await (await import('./orderPackages.js')).linkWorkOrderSafe(wo, { actor });
  }
  fresh.workOrders = [...new Set([...already, ...created.map((w) => w._id)].map(String))]; fresh.productionReleasedAt = new Date(); fresh.productionReleasedBy = actor._id;
  transition(fresh, 'PRODUCTION_READY', actor, 'Production release created work orders');
  await fresh.save();
  await SalesOrder.updateOne({ _id: fresh.salesOrder }, { $set: { workflowStatus: fresh.status } });
  return getJob(fresh._id);
}

export async function createQcForCompletedWorkOrder(workOrder, actor) {
  if (!workOrder?.job || workOrder.status !== 'COMPLETED') return null;
  const existing = await Inspection.findOne({ job: workOrder.job, referenceType: 'WorkOrder', referenceId: workOrder._id, stage: 'FINAL' });
  if (existing) return existing;
  const plan = await InspectionPlan.findOne({ item: workOrder.item, stage: 'FINAL', isActive: true }).lean();
  const inspection = await Inspection.create({
    number: await nextNumber('Inspection'), stage: 'FINAL', plan: plan?._id, item: workOrder.item,
    referenceType: 'WorkOrder', referenceId: workOrder._id, referenceNumber: workOrder.number,
    job: workOrder.job, inspectedQty: workOrder.producedQty, sampleSize: plan?.sampleSize || 1,
    results: plan?.characteristics?.map(c => ({ characteristic:c.name, unit:c.unit, nominal:c.nominal, lowerLimit:c.lowerLimit, upperLimit:c.upperLimit, verdict:'PASS' })) || [],
    status: 'DRAFT', createdBy: actor?._id
  });
  await Job.updateOne({ _id: workOrder.job }, { $addToSet: { inspections: inspection._id } });
  return inspection;
}

export async function syncJobFromWorkOrders(jobId, actor) {
  const job = await Job.findById(jobId);
  if (!job) throw notFound('Job not found');
  const wos = await WorkOrder.find({ job: job._id }).select('status producedQty quantity').lean();
  if (!wos.length) return getJob(jobId);
  if (wos.every((w) => w.status === 'COMPLETED')) transition(job, 'QC_PENDING', actor, 'All work orders completed');
  else if (wos.some((w) => ['RELEASED', 'PARTIAL', 'IN_PROGRESS'].includes(w.status))) transition(job, 'IN_PRODUCTION', actor, 'Production started');
  await job.save();
  return getJob(jobId);
}
