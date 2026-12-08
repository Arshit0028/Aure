import mongoose from 'mongoose';
import { WoCostClose } from '../models/woCostSheet.js';
import costActuals from './woCostActuals.js';
import { withLock } from './locks.js';
import { recordAudit } from './audit.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';

/**
 * Closing a work order's cost: actual against estimate, every variance beyond tolerance
 * explained, and approved by someone other than the person who submitted it.
 *
 *   preview   the variances as they stand now, which need a reason, and why it cannot be closed yet
 *   submit    costing (costing.update): reasons for every flagged variance → SUBMITTED, figures frozen
 *   decide    costing approver (costing.approve), not the submitter → APPROVED / REJECTED (rejection needs a note)
 *   reopen    costing approver, with a reason → REOPENED; a new version can then be submitted
 *
 * Variances (actual − estimate; positive = cost more than planned):
 *   buckets   material, labour & machine, overhead & other heads
 *   material  per item, split into price ((actual rate − estimated rate) × actual qty) and
 *             usage ((actual qty − estimated qty) × estimated rate); the two add up to the item's variance
 *   wastage   per item, with the reasons recorded when it was booked (shown, not re-asked)
 *   absorption  cost not (or over-) put into finished goods once production is done
 *
 * Tolerance: a variance needs a reason when it is above both COST_VARIANCE_TOLERANCE_AMOUNT
 * (default 500) and COST_VARIANCE_TOLERANCE_PCT of its estimate (default 5%). Nothing is
 * netted: price and usage are shown separately even when they cancel out.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const name = (u) => u?.name || u?.email || null;

export const tolerance = () => ({
  pct: Number(process.env.COST_VARIANCE_TOLERANCE_PCT ?? 5),
  amount: Number(process.env.COST_VARIANCE_TOLERANCE_AMOUNT ?? 500),
});

function flagged(variance, estimated, tol) {
  const v = Math.abs(Number(variance) || 0);
  if (v <= tol.amount) return false;
  const base = Math.abs(Number(estimated) || 0);
  return base === 0 ? true : (v / base) * 100 > tol.pct;
}

/** The variance lines for a set of actuals (woCostActuals.actuals). Pure, so it can be tested and re-run at approval. */
export function varianceLines(a, tol = tolerance()) {
  const lines = [];
  const add = (l) => lines.push({ ...l, variance: r2(l.variance), estimated: l.estimated == null ? null : r2(l.estimated), actual: l.actual == null ? null : r2(l.actual),
    variancePct: l.estimated ? r2((l.variance / Math.abs(l.estimated)) * 100) : null });

  for (const [key, label] of [['material', 'Material'], ['labour', 'Labour & machine'], ['overhead', 'Overhead & other heads']]) {
    const b = a.buckets?.[key] || {};
    add({ key, kind: 'BUCKET', label, estimated: b.estimated, actual: b.actual, variance: b.variance, needsReason: flagged(b.variance, b.estimated, tol) });
  }
  for (const m of a.materialLines || []) {
    const tag = `${m.sku}${m.name ? ` — ${m.name}` : ''}`;
    if (m.estRate == null) {
      if (Number(m.actualValue) !== 0) add({ key: `mat:${m.item}:unpriced`, kind: 'UNPRICED', label: `${tag}: no estimated rate`, estimated: null, actual: m.actualValue, variance: m.actualValue, needsReason: flagged(m.actualValue, 0, tol) });
      continue;
    }
    const estQty = Number(m.estQty || 0);
    const estRate = Number(m.estRate || 0);
    const actQty = Number(m.actualQty || 0);
    const actRate = actQty ? Number(m.actualValue || 0) / actQty : estRate;
    const price = r2((actRate - estRate) * actQty);
    const usage = r2((actQty - estQty) * estRate);
    if (price !== 0) add({ key: `mat:${m.item}:price`, kind: 'PRICE', label: `${tag}: price`, estimated: r2(estRate * actQty), actual: m.actualValue, variance: price, needsReason: flagged(price, estRate * actQty, tol) });
    if (usage !== 0) add({ key: `mat:${m.item}:usage`, kind: 'USAGE', label: `${tag}: usage${m.notOnBom ? ' (not on the BOM)' : ''}`, estimated: r2(estQty * estRate), actual: r2(actQty * estRate), variance: usage, needsReason: flagged(usage, estQty * estRate, tol) });
  }
  for (const w of a.materialLines || []) {
    if (!(Number(w.wastedValue) > 0)) continue;
    const reasons = (a.wastage || []).filter((x) => x.item === w.item).map((x) => x.reason).filter(Boolean);
    add({ key: `mat:${w.item}:wastage`, kind: 'WASTAGE', label: `${w.sku}: wasted ${w.wastedQty}`, estimated: 0, actual: w.wastedValue, variance: w.wastedValue, needsReason: false, reason: reasons.join(' · ').slice(0, 500) });
  }
  const fg = a.reconciliation?.finishedGoods;
  if (fg && Math.abs(Number(fg.unabsorbed) || 0) >= 0.01) {
    add({ key: 'absorption', kind: 'ABSORPTION', label: fg.unabsorbed > 0 ? 'Cost not yet in finished goods' : 'Finished goods valued above cost', estimated: fg.cost, actual: fg.absorbed, variance: -fg.unabsorbed, needsReason: Math.abs(fg.unabsorbed) > tol.amount });
  }
  const t = a.buckets?.total || {};
  add({ key: 'total', kind: 'TOTAL', label: 'Total', estimated: t.estimated, actual: t.actual, variance: t.variance, needsReason: false });
  return lines;
}

/** Why a work order cannot be closed yet (empty when it can). */
function blockers(a, live) {
  const out = [];
  const w = a.workOrder || {};
  if(Math.abs(Number(a.reconciliation?.material?.difference||0))>=0.01)out.push('Posted Store material value differs from the work order cost. Reconcile before submitting.');
  if (!['COMPLETED', 'CLOSED'].includes(w.status) && !w.shortClosed) out.push(`Production is not finished (${String(w.status || '').toLowerCase().replace(/_/g, ' ') || 'open'}) — cost is closed once the work order is complete or short-closed.`);
  if (!(Number(w.producedQty) > 0)) out.push('Nothing has been booked as produced.');
  if (live?.status === 'SUBMITTED') out.push(`Version ${live.version} is waiting for approval.`);
  if (live?.status === 'APPROVED') out.push(`Version ${live.version} is approved. Reopen it (with a reason) to close again.`);
  return out;
}

const snapshotOf = (a) => ({
  at: new Date(),
  workOrder: a.workOrder,
  estimatedSource: a.estimatedSource,
  buckets: a.buckets,
  perUnit: a.perUnit,
  reconciliation: a.reconciliation,
  materialLines: (a.materialLines || []).map((m) => ({ sku: m.sku, name: m.name, uom: m.uom, estQty: m.estQty, estRate: m.estRate, estAmount: m.estAmount, actualQty: m.actualQty, actualValue: m.actualValue, issuedQty: m.issuedQty, returnedQty: m.returnedQty, wastedQty: m.wastedQty, consumedQty: m.consumedQty, wastedValue: m.wastedValue })),
  labourMinutes: (a.labourLines || []).reduce((t, l) => t + Number(l.minutes || 0), 0),
});

async function liveClose(woId) {
  return WoCostClose.findOne({ workOrder: woId, status: { $in: ['SUBMITTED', 'APPROVED'] } }).lean();
}

export async function preview(woId) {
  const a = await costActuals.actuals(woId);
  const woIdStr = S(a.workOrder._id);
  const [live, versions] = await Promise.all([liveClose(woIdStr), WoCostClose.find({ workOrder: woIdStr }).sort({ version: -1 }).lean()]);
  const tol = tolerance();
  const lines = varianceLines(a, tol);
  const block = blockers(a, live);
  /* What moved since the live close was submitted — a figure signed off should not drift silently. */
  const drift = live ? r2(Number(a.buckets?.total?.actual || 0) - Number(live.snapshot?.buckets?.total?.actual || 0)) : null;
  return {
    workOrder: a.workOrder,
    tolerance: tol,
    lines,
    needReasons: lines.filter((l) => l.needsReason).length,
    canSubmit: block.length === 0,
    blockers: block,
    live: live ? { ...live, driftSinceSubmit: drift } : null,
    versions: versions.map((v) => ({ _id: v._id, version: v.version, status: v.status, submittedByName: v.submittedByName, submittedAt: v.submittedAt, decidedByName: v.decidedByName, decidedAt: v.decidedAt, decisionNote: v.decisionNote, note: v.note, history: v.history, total: v.snapshot?.buckets?.total })),
  };
}

export async function submit({ woId, reasons = {}, note, actor }) {
  if (!mongoose.isValidObjectId(S(woId))) throw notFound('Work order not found.');
  return withLock(`costclose:${S(woId)}`, async () => {
    const a = await costActuals.actuals(woId);
    const live = await liveClose(S(a.workOrder._id));
    const block = blockers(a, live);
    if (block.length) throw conflict(block.join(' '), { blockers: block });
    const lines = varianceLines(a);
    const missing = [];
    for (const l of lines) {
      const given = String(reasons?.[l.key] ?? '').trim();
      if (given) l.reason = given.slice(0, 500);
      if (l.needsReason && String(l.reason || '').trim().length < 5) missing.push(l.label);
    }
    if (missing.length) throw badRequest(`Explain each variance beyond tolerance (at least 5 characters): ${missing.slice(0, 6).join('; ')}${missing.length > 6 ? '…' : ''}.`, { missing });
    const last = await WoCostClose.findOne({ workOrder: a.workOrder._id }).sort({ version: -1 }).select('version').lean();
    const wo = await M('WorkOrder').findById(a.workOrder._id).select('number plant').lean();
    const now = new Date();
    let doc;
    try {
      doc = await WoCostClose.create({
        workOrder: wo._id, woNumber: wo.number, plant: wo.plant || undefined, version: (last?.version || 0) + 1, status: 'SUBMITTED',
        tolerance: tolerance(), snapshot: snapshotOf(a), variances: lines, note: String(note || '').trim().slice(0, 1000) || undefined,
        submittedBy: actor?._id, submittedByName: name(actor), submittedAt: now,
        history: [{ action: 'SUBMITTED', by: actor?._id, byName: name(actor), at: now, note: String(note || '').trim().slice(0, 300) || undefined }],
      });
    } catch (e) {
      if (e?.code === 11000) throw conflict(`${wo.number}'s cost close was submitted by someone else a moment ago — refresh.`);
      throw e;
    }
    await recordAudit({ action: 'SUBMIT', module: 'costing', entityType: 'WoCostClose', entityId: wo._id, entityNumber: wo.number, actor,
      message: `Cost close v${doc.version} submitted: actual ${r2(a.buckets.total.actual)} vs estimate ${r2(a.buckets.total.estimated)} (${lines.filter((l) => l.needsReason).length} variance(s) explained)` });
    return preview(wo._id);
  }, { busyMessage: 'This work order\'s cost is being closed right now — refresh in a moment.' });
}

export async function decide({ woId, decision, note, actor }) {
  const d = String(decision || '').toUpperCase();
  if (!['APPROVE', 'REJECT'].includes(d)) throw badRequest('Decision must be APPROVE or REJECT.');
  const why = String(note || '').trim();
  if (d === 'REJECT' && why.length < 5) throw badRequest('Say why the cost close is rejected (at least 5 characters).');
  return withLock(`costclose:${S(woId)}`, async () => {
    const close = await WoCostClose.findOne({ workOrder: S(woId), status: 'SUBMITTED' });
    if (!close) throw conflict('There is no cost close waiting for a decision on this work order.');
    if (S(close.submittedBy) === S(actor?._id)) throw forbidden('The cost close has to be approved by someone other than the person who submitted it.');
    if (d === 'APPROVE') {
      /* The figures must still be the ones submitted: a late issue or return since then means the reasons may no longer fit. */
      const a = await costActuals.actuals(close.workOrder);
      if(Math.abs(Number(a.reconciliation?.material?.difference||0))>=0.01)throw conflict('Store material value is not reconciled. Resolve the difference before approval.');
      const drift = r2(Number(a.buckets?.total?.actual || 0) - Number(close.snapshot?.buckets?.total?.actual || 0));
      if (Math.abs(drift) >= 0.01) throw conflict(`Actual cost has moved by ${drift} since this close was submitted. Reject it so it can be resubmitted with the current figures.`, { drift });
    }
    const now = new Date();
    close.status = d === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    close.decidedBy = actor?._id;
    close.decidedByName = name(actor);
    close.decidedAt = now;
    close.decisionNote = why || undefined;
    close.history.push({ action: close.status, by: actor?._id, byName: name(actor), at: now, note: why || undefined });
    await close.save();
    await recordAudit({ action: d === 'APPROVE' ? 'APPROVE' : 'REJECT', module: 'costing', entityType: 'WoCostClose', entityId: close.workOrder, entityNumber: close.woNumber, actor,
      message: `Cost close v${close.version} ${close.status.toLowerCase()}${why ? `: ${why}` : ''}` });
    return preview(close.workOrder);
  }, { busyMessage: 'This work order\'s cost is being closed right now — refresh in a moment.' });
}

export async function reopen({ woId, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 10) throw badRequest('Say why the approved cost is reopened (at least 10 characters) — it is kept with the close.');
  return withLock(`costclose:${S(woId)}`, async () => {
    const close = await WoCostClose.findOne({ workOrder: S(woId), status: 'APPROVED' });
    if (!close) throw conflict('This work order has no approved cost close to reopen.');
    const now = new Date();
    close.status = 'REOPENED';
    close.history.push({ action: 'REOPENED', by: actor?._id, byName: name(actor), at: now, note: why });
    await close.save();
    await recordAudit({ action: 'REOPEN', module: 'costing', entityType: 'WoCostClose', entityId: close.workOrder, entityNumber: close.woNumber, actor, message: `Cost close v${close.version} reopened: ${why}` });
    return preview(close.workOrder);
  });
}

export default { preview, submit, decide, reopen, varianceLines, tolerance };
