import mongoose from 'mongoose';
import { OrderLifecycle } from '../../models/orderLifecycle.js';
import { getPolicy } from './policy.js';
import { nextNumber } from '../numberSeries.js';
import { recordAudit } from '../audit.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';

/**
 * Stage inspection and testing, QC accepted?, rework / rectification — O2C-502 … 504.
 *
 *   An operation on the work order's routing marked `inspectionRequired` is inspected once the
 *   floor has done it: a stage (IN_PROCESS) inspection is raised for that operation when its last
 *   quantity is booked (or by quality from the queue). The next operation is not booked, and the
 *   work order is not completed, until that inspection is recorded and passed.
 *
 *   A stage or final inspection recorded FAIL — or PARTIAL with quantity for rework or rejected —
 *   raises a rework order. Production records the rectification; that raises the re-inspection;
 *   a pass closes the rework, a fail opens the next round.
 *
 * The gates apply to work orders of orders in the order-to-cash workflow (OrderLifecycle.enforced)
 * while the policy's stageInspectionRequired is on; rework is raised for every work order.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const nameOf = (u) => u?.name || u?.email || null;
const txt = (v, max = 2000) => String(v ?? '').trim().slice(0, max);

const STAGE_CHECKS = (op) => [
  { characteristic: `${op.name || `Operation ${op.seq}`}: visual and workmanship`, kind: 'CHECK', isCritical: true },
  { characteristic: 'Dimensions and fit as per drawing', kind: 'CHECK' },
  { characteristic: 'Stage test as per the quality plan (QAP)', kind: 'CHECK', isCritical: true },
];

export async function stageGateApplies(wo) {
  if (!wo?.salesOrder) return false;
  const policy = await getPolicy();
  if (!policy.stageInspectionRequired) return false;
  const lc = await OrderLifecycle.findOne({ salesOrder: S(wo.salesOrder) }).select('enforced').lean();
  return Boolean(lc?.enforced);
}

/** The latest posted inspection per (stage, operation) of a work order. */
async function latestPosted(woId) {
  const rows = await M('Inspection').find({ referenceType: 'WorkOrder', referenceId: woId, status: 'POSTED' })
    .select('_id number stage operationSeq verdict date updatedAt').sort({ date: 1, updatedAt: 1 }).lean();
  const out = new Map();
  for (const r of rows) out.set(`${r.stage}:${r.operationSeq ?? ''}`, r);
  return out;
}

/**
 * Operations marked for inspection (before `beforeSeq`, or all) that have no passed stage
 * inspection yet — as plain reasons.
 */
export async function stageBlockers(wo, { beforeSeq = null } = {}) {
  if (!(await stageGateApplies(wo))) return [];
  const ops = (wo.operations || []).filter((o) => o.inspectionRequired && (beforeSeq == null || Number(o.seq) < Number(beforeSeq)));
  if (!ops.length) return [];
  const latest = await latestPosted(wo._id);
  const out = [];
  for (const op of ops) {
    const last = latest.get(`IN_PROCESS:${op.seq}`);
    if (last && last.verdict !== 'PASS' && await M('ReworkOrder').exists({ inspection: last._id, status: 'CANCELLED', disposition: 'USE_AS_IS' })) continue;
    if (!last) out.push(`Operation ${op.seq} (${op.name || 'unnamed'}) needs its stage inspection recorded and passed (O2C-502).`);
    else if (last.verdict !== 'PASS') out.push(`Operation ${op.seq} (${op.name || 'unnamed'}): stage inspection ${last.number} is ${String(last.verdict).toLowerCase()} — rework and re-inspection first (O2C-504).`);
  }
  return out;
}

export async function assertStageCleared(wo, opts) {
  const b = await stageBlockers(wo, opts);
  if (b.length) throw Object.assign(conflict(`${wo.number}: ${b.join(' ')}`, { blockers: b }), { code: 'STAGE_INSPECTION_PENDING' });
}

/** The stage inspection for one operation — the open one, or a new one. */
export async function openStageInspection({ workOrderId, operationSeq, actor, reworkOrder = null }) {
  if (!mongoose.isValidObjectId(S(workOrderId))) throw notFound('Work order not found.');
  const wo = await M('WorkOrder').findById(workOrderId).select('number item quantity producedQty operations salesOrder').lean();
  if (!wo) throw notFound('Work order not found.');
  const seq = Number(operationSeq);
  const op = (wo.operations || []).find((o) => Number(o.seq) === seq);
  if (!op) throw badRequest(`Operation ${operationSeq} is not on ${wo.number}'s routing.`);
  /* Nothing booked on the operation, nothing to inspect (round 68) — a re-inspection after rework is the exception. */
  if (!reworkOrder && !(Number(op.completedQty) > 0)) throw conflict(`Nothing has been booked on operation ${seq} (${op.name || 'unnamed'}) of ${wo.number} yet — the floor records its output first, then quality inspects it.`);
  const open = await M('Inspection').findOne({ referenceType: 'WorkOrder', referenceId: wo._id, stage: 'IN_PROCESS', operationSeq: seq, status: { $ne: 'POSTED' } }).select('number').lean();
  if (open) return { inspection: open, created: false };
  if (!reworkOrder) {
    const passed = await M('Inspection').findOne({ referenceType: 'WorkOrder', referenceId: wo._id, stage: 'IN_PROCESS', operationSeq: seq, status: 'POSTED' }).sort({ date: -1 }).select('number verdict').lean();
    if (passed?.verdict === 'PASS') return { inspection: passed, created: false, alreadyPassed: true };
    if (passed) throw conflict(`${passed.number} on operation ${seq} failed — the re-inspection is raised when its rework is recorded as done.`);
  }
  const plan = await M('InspectionPlan')?.findOne({ item: wo.item, stage: 'IN_PROCESS', isActive: true }).lean();
  const results = plan?.characteristics?.length
    ? plan.characteristics.map((c) => ({ characteristic: c.name, kind: c.lowerLimit == null && c.upperLimit == null && c.nominal == null && !c.unit ? 'CHECK' : 'NUMERIC', method: c.method, unit: c.unit, nominal: c.nominal, lowerLimit: c.lowerLimit, upperLimit: c.upperLimit, isCritical: Boolean(c.isCritical), recorded: false, verdict: 'PENDING' }))
    : STAGE_CHECKS(op).map((r) => ({ ...r, recorded: false, verdict: 'PENDING' }));
  const qty = Number(op.completedQty || 0) || Number(wo.quantity || 0);
  const [insp] = await M('Inspection').create([{
    number: await nextNumber('Inspection'), stage: 'IN_PROCESS', plan: plan?._id, item: wo.item,
    referenceType: 'WorkOrder', referenceId: wo._id, referenceNumber: wo.number,
    operationSeq: seq, operationName: op.name, reworkOrder: reworkOrder || undefined,
    inspectedQty: qty, sampleSize: plan?.sampleSize || qty, results, verdict: 'PENDING', status: 'DRAFT',
    remarks: `${reworkOrder ? 'Re-inspection after rework' : 'Stage inspection'} of operation ${seq} (${op.name || 'unnamed'}) on ${wo.number}.${plan ? ` Parameters from plan ${plan.code}.` : ' Standard stage checks — no IN_PROCESS plan for this product yet.'}`,
    createdBy: actor?._id,
  }]);
  await recordAudit({ action: 'CREATE', module: 'quality', entityType: 'Inspection', entityId: insp._id, entityNumber: insp.number, actor, message: `Stage inspection raised for ${wo.number} operation ${seq}${reworkOrder ? ' (re-inspection after rework)' : ''}` });
  try {
    const { tell } = await import('./lifecycle.js');
    const so = wo.salesOrder ? await M('SalesOrder').findById(wo.salesOrder).select('number').lean() : null;
    await tell('quality.update', { order: so, title: `${insp.number}: stage inspection due on ${wo.number}`, body: `Operation ${seq} (${op.name || 'unnamed'}) is done — inspect it before the next operation (O2C-502).` });
  } catch { /* the quality queue lists it */ }
  return { inspection: insp, created: true };
}

/** After output is posted: raise the stage inspection of every marked operation now done and not yet inspected. */
export async function raiseDueStageInspections(workOrderId, actor) {
  const wo = await M('WorkOrder').findById(workOrderId).select('number operations').lean();
  if (!wo) return [];
  const raised = [];
  for (const op of (wo.operations || []).filter((o) => o.inspectionRequired && o.status === 'DONE')) {
    const any = await M('Inspection').exists({ referenceType: 'WorkOrder', referenceId: wo._id, stage: 'IN_PROCESS', operationSeq: Number(op.seq) });
    if (any) continue;
    const out = await openStageInspection({ workOrderId: wo._id, operationSeq: op.seq, actor }).catch(() => null);
    if (out?.created) raised.push(out.inspection.number);
  }
  return raised;
}

/** Stage inspections due or open, for the quality desk. */
export async function stageQueue({ limit = 100 } = {}) {
  const open = await M('Inspection').find({ stage: 'IN_PROCESS', referenceType: 'WorkOrder', status: { $ne: 'POSTED' } })
    .select('number referenceId referenceNumber operationSeq operationName reworkOrder createdAt inspectedQty').sort({ createdAt: 1 }).limit(limit).lean();
  const wos = await M('WorkOrder').find({ status: { $nin: ['CANCELLED', 'CLOSED'] }, 'operations.inspectionRequired': true, productionStage: { $in: ['IN_PRODUCTION', 'COMPLETED', 'INSPECTION'] } })
    .select('number operations salesOrderNumber').limit(300).lean();
  const due = [];
  for (const wo of wos) {
    for (const op of (wo.operations || []).filter((o) => o.inspectionRequired && (o.status === 'DONE' || Number(o.completedQty || 0) > 0))) {
      const any = await M('Inspection').exists({ referenceType: 'WorkOrder', referenceId: wo._id, stage: 'IN_PROCESS', operationSeq: Number(op.seq) });
      if (!any) due.push({ workOrder: wo._id, number: wo.number, salesOrderNumber: wo.salesOrderNumber, operationSeq: op.seq, operationName: op.name, completedQty: op.completedQty, status: op.status });
    }
  }
  return { open, due };
}

/* -------------------------------------------------------------------------- *
 * Rework
 * -------------------------------------------------------------------------- */

/**
 * Called after an inspection on a work order is recorded: a failed one raises rework, a passed
 * re-inspection closes the rework it answers. Safe to call more than once.
 */
export async function afterInspectionRecorded(inspectionId, actor) {
  const insp = await M('Inspection').findById(inspectionId).lean();
  if (!insp || insp.referenceType !== 'WorkOrder' || insp.status !== 'POSTED' || !['IN_PROCESS', 'FINAL'].includes(insp.stage)) return null;
  const R = M('ReworkOrder');
  if (insp.reworkOrder) {
    const rw = await R.findById(insp.reworkOrder);
    if (rw && rw.status === 'AWAITING_REINSPECTION') {
      const now = new Date();
      if (insp.verdict === 'PASS') {
        Object.assign(rw, { status: 'CLOSED', closedAt: now, closeNote: `Re-inspection ${insp.number} passed` });
        rw.history.push({ event: 'CLOSED', by: actor?._id, byName: nameOf(actor), at: now, note: `Re-inspection ${insp.number} passed` });
        await rw.save();
        await recordAudit({ action: 'UPDATE', module: 'quality', entityType: 'ReworkOrder', entityId: rw._id, entityNumber: rw.number, actor, message: `Closed — re-inspection ${insp.number} passed` });
        return { closed: rw.number };
      }
      rw.history.push({ event: 'REINSPECTION_FAILED', by: actor?._id, byName: nameOf(actor), at: now, note: insp.number });
      rw.status = 'CLOSED'; rw.closedAt = now; rw.closeNote = `Re-inspection ${insp.number} ${String(insp.verdict).toLowerCase()} — next round raised`;
      await rw.save();
    }
  }
  const needs = insp.verdict === 'FAIL' || (insp.verdict === 'PARTIAL' && (Number(insp.reworkQty || 0) > 0 || Number(insp.rejectedQty || 0) > 0));
  if (!needs) return null;
  const existing = await R.findOne({ inspection: insp._id }).select('number').lean();
  if (existing) return { raised: existing.number, existing: true };
  const wo = await M('WorkOrder').findById(insp.referenceId).select('number salesOrder item operations').lean();
  const prev = insp.reworkOrder ? await R.findById(insp.reworkOrder).select('round').lean() : null;
  const qty = Number(insp.reworkQty || 0) || Number(insp.rejectedQty || 0) || Number(insp.inspectedQty || 0);
  const now = new Date();
  const rw = await R.create({
    number: await nextNumber('ReworkOrder'), workOrder: wo._id, woNumber: wo.number, salesOrder: wo.salesOrder, item: wo.item,
    stage: insp.stage, operationSeq: insp.operationSeq, operationName: insp.operationName, inspection: insp._id, inspectionNumber: insp.number,
    round: (prev?.round || 0) + 1, previous: insp.reworkOrder || undefined, quantity: qty,
    defects: (insp.results || []).filter((r) => r.verdict === 'FAIL').map((r) => ({ characteristic: r.characteristic, observed: r.observed, remarks: r.remarks })),
    status: 'OPEN', history: [{ event: 'RAISED', by: actor?._id, byName: nameOf(actor), at: now, note: `${insp.number} ${String(insp.verdict).toLowerCase()}` }],
    createdBy: actor?._id,
  });
  await recordAudit({ action: 'CREATE', module: 'quality', entityType: 'ReworkOrder', entityId: rw._id, entityNumber: rw.number, actor,
    message: `Rework raised on ${wo.number}${insp.operationSeq != null ? ` operation ${insp.operationSeq}` : ''} — ${insp.number} ${String(insp.verdict).toLowerCase()}, ${qty} to rectify` });
  try {
    const { tell } = await import('./lifecycle.js');
    const so = wo.salesOrder ? await M('SalesOrder').findById(wo.salesOrder).select('number').lean() : null;
    await tell('production.update', { order: so, title: `${rw.number}: rework on ${wo.number}`, body: `${insp.number} ${String(insp.verdict).toLowerCase()}: ${rw.defects.map((d) => d.characteristic).join('; ') || 'see the inspection'}. Rectify and record it (O2C-504).`, severity: 'WARNING', link: '/quality/rework' });
  } catch { /* listed on the rework queue */ }
  return { raised: rw.number };
}

export async function reworkList({ status, search, limit = 100 } = {}) {
  const q = {};
  if (status && status !== 'ALL') q.status = status === 'OPEN' ? { $in: ['OPEN', 'IN_PROGRESS', 'AWAITING_REINSPECTION'] } : status;
  if (search) { const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); q.$or = [{ number: rx }, { woNumber: rx }, { inspectionNumber: rx }]; }
  return M('ReworkOrder').find(q).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 100, 300)).populate('item', 'sku name').lean();
}

async function loadRework(id) {
  if (!mongoose.isValidObjectId(S(id))) throw notFound('Rework order not found.');
  const rw = await M('ReworkOrder').findById(id);
  if (!rw) throw notFound('Rework order not found.');
  return rw;
}

export async function startRework({ id, actor }) {
  const rw = await loadRework(id);
  if (rw.status !== 'OPEN') throw conflict(`${rw.number} is ${rw.status.toLowerCase().replace(/_/g, ' ')}.`);
  Object.assign(rw, { status: 'IN_PROGRESS', startedBy: actor?._id, startedAt: new Date() });
  rw.history.push({ event: 'STARTED', by: actor?._id, byName: nameOf(actor), at: new Date() });
  await rw.save();
  return rw;
}

/** Production: rectification done — the re-inspection is raised for quality. */
export async function completeRework({ id, actionTaken, rootCause, actor }) {
  const action = txt(actionTaken, 2000);
  if (action.length < 10) throw badRequest('Say what was done to rectify it (at least 10 characters) — quality reads it before re-inspecting.');
  const rw = await loadRework(id);
  if (!['OPEN', 'IN_PROGRESS'].includes(rw.status)) throw conflict(`${rw.number} is ${rw.status.toLowerCase().replace(/_/g, ' ')}.`);
  const now = new Date();
  let re;
  if (rw.stage === 'IN_PROCESS') {
    re = (await openStageInspection({ workOrderId: rw.workOrder, operationSeq: rw.operationSeq, actor, reworkOrder: rw._id })).inspection;
  } else {
    const { openFinalInspection } = await import('../inspectionService.js');
    re = (await openFinalInspection({ workOrder: String(rw.workOrder), actor, reinspect: true })).inspection;
    await M('Inspection').updateOne({ _id: re._id }, { $set: { reworkOrder: rw._id } });
  }
  Object.assign(rw, { status: 'AWAITING_REINSPECTION', actionTaken: action, rootCause: txt(rootCause, 1000) || undefined, doneBy: actor?._id, doneByName: nameOf(actor), doneAt: now, reinspection: re._id, reinspectionNumber: re.number });
  if (!rw.startedAt) { rw.startedAt = now; rw.startedBy = actor?._id; }
  rw.history.push({ event: 'DONE', by: actor?._id, byName: nameOf(actor), at: now, note: action.slice(0, 300) });
  await rw.save();
  await recordAudit({ action: 'UPDATE', module: 'production', entityType: 'ReworkOrder', entityId: rw._id, entityNumber: rw.number, actor, message: `Rectification recorded; re-inspection ${re.number} raised: ${action.slice(0, 200)}` });
  return rw;
}

/** Quality: the rework is not going ahead (scrapped, or accepted as is under an NCR) — with the reason. */
export async function cancelRework({ id, reason, disposition, actor }) {
  const why = txt(reason, 1000);
  if (why.length < 10) throw badRequest('Say why the rework is cancelled (at least 10 characters) — e.g. scrapped, or accepted as is under an NCR.');
  const disp = String(disposition || '').toUpperCase();
  if (!['SCRAP', 'USE_AS_IS'].includes(disp)) throw badRequest('Say what happens to it instead: SCRAP, or USE_AS_IS (accepted as is — a quality concession).');
  const rw = await loadRework(id);
  if (['CLOSED', 'CANCELLED'].includes(rw.status)) throw conflict(`${rw.number} is ${rw.status.toLowerCase()}.`);
  Object.assign(rw, { status: 'CANCELLED', cancelledBy: actor?._id, cancelReason: why, disposition: disp, closedAt: new Date() });
  rw.history.push({ event: disp === 'USE_AS_IS' ? 'ACCEPTED_AS_IS' : 'SCRAPPED', by: actor?._id, byName: nameOf(actor), at: new Date(), note: why });
  await rw.save();
  await recordAudit({ action: 'CANCEL', module: 'quality', entityType: 'ReworkOrder', entityId: rw._id, entityNumber: rw.number, actor, message: `${disp === 'USE_AS_IS' ? 'Accepted as is' : 'Scrapped'}: ${why}` });
  return rw;
}

export default { stageGateApplies, stageBlockers, assertStageCleared, openStageInspection, raiseDueStageInspections, stageQueue, afterInspectionRecorded, reworkList, startRework, completeRework, cancelRework };
