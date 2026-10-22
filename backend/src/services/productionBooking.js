import mongoose from 'mongoose';
import fgs from './finishedGoods.js';
import { nextNumber } from './numberSeries.js';
import { recordAudit } from './audit.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/**
 * Production booking — what the floor has built against a work order, and the
 * rule for when a work order may be called complete.
 *
 * ── The problem this closes ───────────────────────────────────────────────
 *
 * A 10-unit work order could be marked complete with 1 unit booked — or none
 * reached quality with nothing to inspect — because "Mark complete" recorded
 * a shortfall instead of refusing it, and the work order page had no way to
 * book output at all. Production entries lived on a separate list screen.
 *
 * ── The rule now ──────────────────────────────────────────────────────────
 *
 *   Complete  = good quantity booked ≥ ordered quantity.
 *   Short-close = anything less, allowed only with a written reason and the
 *                 production.approve permission, and audited as a short-close.
 *
 * Scrap does not count toward the order: a scrapped transformer is one the
 * customer still has to be sent. Rework is tracked but is not yet good output.
 *
 * ── What this deliberately does not own ───────────────────────────────────
 *
 * Posting. Creating an entry here produces a DRAFT with the numbers validated;
 * the existing POST /production/entries/:id/post still does the stock movement
 * into quarantine, the costing, and the producedQty roll-up. One posting path,
 * not two that could disagree about what "produced" means.
 */

const M = (name) => {
  const m = mongoose.models[name];
  if (!m) throw badRequest(`Model ${name} is not registered.`);
  return m;
};
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

/* Countable units must be booked in whole numbers — half a transformer is a typo. */
const WHOLE_UNITS = new Set(['NOS', 'NO', 'NOS.', 'PCS', 'PC', 'EA', 'EACH', 'UNIT', 'UNITS', 'SET', 'SETS']);
const uomCode = (item) => String(item?.uom?.code || item?.uom || item?.unit || '').toUpperCase().trim();

export const SHIFTS = ['GENERAL', 'A', 'B', 'C'];

/* Stages from which the existing start action (workOrderHandoff.startProduction) accepts a start. */
export const STARTABLE = ['MATERIAL_READY', 'MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'READY_FOR_PRODUCTION'];

/**
 * Production can only be booked against a started work order.
 *
 * Booking before the start left the plant-flow board saying "production
 * started: pending" on a job already built (WO/2026/00007), with no actual
 * start date for lead-time or OEE figures. Every path that books output —
 * this panel, the Production entries screen, and the post route — goes
 * through this check.
 */
export function assertInProduction(wo) {
  if (wo?.productionStage === 'IN_PRODUCTION') return;
  const stage = String(wo?.productionStage || 'not started').toLowerCase().replace(/_/g, ' ');
  const hint = STARTABLE.includes(wo?.productionStage)
    ? 'Press "Start production" on the work order first.'
    : 'Output is booked only while a work order is in production.';
  throw conflict(`${wo?.number || 'This work order'} is ${stage}. ${hint}`);
}

/**
 * ProductionEntry.shift is a reference to the Shift master, not a label.
 * Sending "GENERAL" made Mongoose fail the cast and the error handler reported
 * it as "Some fields need attention". Shifts are read from the master; when a
 * plant has none, the entry is saved without a shift reference and the shift
 * label is kept in operatorComments so it is not lost.
 */
async function shiftOptions() {
  const Shift = mongoose.models.Shift;
  if (!Shift) return [];
  const rows = await Shift.find({ isActive: { $ne: false } }).select('code name startTime endTime').sort({ code: 1 }).lean();
  return rows.map((r) => ({ _id: String(r._id), label: [r.code, r.name].filter(Boolean).join(' — ') || String(r._id) }));
}

async function resolveShift(value) {
  if (!value) return { ref: undefined, label: null };
  const Shift = mongoose.models.Shift;
  if (Shift && mongoose.isValidObjectId(value)) {
    const doc = await Shift.findById(value).select('code name').lean();
    if (doc) return { ref: doc._id, label: doc.code || doc.name };
  }
  if (Shift) {
    const code = String(value).trim();
    const doc = await Shift.findOne({ $or: [{ code: code.toUpperCase() }, { name: new RegExp(`^${code.replace(/[.*+?^${}()|[\]\\]/g, '')}$`, 'i') }] })
      .select('code name').lean();
    if (doc) return { ref: doc._id, label: doc.code || doc.name };
  }
  return { ref: undefined, label: String(value).trim().toUpperCase() };
}

async function loadWo(id) {
  if (!mongoose.isValidObjectId(id)) throw notFound('Work order not found');
  const wo = await M('WorkOrder').findById(id)
    .select('number quantity producedQty scrapQty reworkQty status productionStage operations item plant warehouseTarget actualStart shortClosedAt shortCloseReason salesOrder')
    .populate('item', 'sku name uom')
    .lean();
  if (!wo) throw notFound('Work order not found');

  /* Item.uom is a code on some installs and a reference on others. */
  const u = wo.item?.uom;
  if (u && typeof u !== 'object' && /^[a-f0-9]{24}$/i.test(String(u)) || (u && u._bsontype)) {
    const Uom = mongoose.models.Uom || mongoose.models.UOM || mongoose.models.UnitOfMeasure;
    const doc = Uom ? await Uom.findById(u).select('code').lean() : null;
    if (wo.item) wo.item.uom = doc?.code || '';
  }
  return wo;
}

function finalOperation(wo) {
  const ops = wo.operations || [];
  if (!ops.length) return null;
  return ops.reduce((a, b) => (Number(b.seq) > Number(a.seq) ? b : a));
}

/** Everything the booking panel shows. */
export async function bookingSummary(workOrderId) {
  const wo = await loadWo(workOrderId);
  const entries = await M('ProductionEntry').find({ workOrder: wo._id })
    .select('number date shift operationSeq isFinalOperation okQty scrapQty reworkQty status operatorComments postedAt createdAt batchNo')
    .populate('shift', 'code name')
    .sort({ createdAt: -1 })
    .lean();

  const ordered = Number(wo.quantity) || 0;
  const produced = Number(wo.producedQty) || 0;
  const drafts = entries.filter((e) => e.status !== 'POSTED' && e.status !== 'CANCELLED');
  const draftGood = drafts.reduce((s, e) => s + (Number(e.okQty) || 0), 0);
  const remaining = r3(Math.max(0, ordered - produced));

  const unit = uomCode(wo.item);
  const lastOp = finalOperation(wo);

  return {
    workOrder: {
      _id: wo._id, number: wo.number, status: wo.status, stage: wo.productionStage,
      item: wo.item ? { sku: wo.item.sku, name: wo.item.name } : null,
      uom: unit || 'NOS',
      wholeUnits: !unit || WHOLE_UNITS.has(unit),
      shortClosedAt: wo.shortClosedAt, shortCloseReason: wo.shortCloseReason,
    },
    ordered,
    produced,
    scrap: Number(wo.scrapQty) || 0,
    rework: Number(wo.reworkQty) || 0,
    remaining,
    pendingInDrafts: r3(draftGood),
    percent: ordered ? Math.min(100, Math.round((produced / ordered) * 100)) : 0,
    operations: (wo.operations || []).map((o) => ({
      seq: o.seq, name: o.name || o.operation || `Operation ${o.seq}`,
      completedQty: o.completedQty || 0, status: o.status,
    })),
    finalOperationSeq: lastOp?.seq ?? null,
    entries: entries.map((e) => ({
      ...e,
      shift: e.shift && typeof e.shift === 'object' ? (e.shift.code || e.shift.name) : e.shift || null,
      remarks: e.operatorComments || null,
    })),
    shifts: await shiftOptions(),
    /* Output is booked only once the floor has started the job — the start is
       what puts it on the plant-flow board and stamps actual start. */
    canBook: wo.productionStage === 'IN_PRODUCTION' && remaining > 0,
    canStart: STARTABLE.includes(wo.productionStage),
    actualStart: wo.actualStart || null,
    canComplete: produced >= ordered && ordered > 0,
    shortfall: r3(Math.max(0, ordered - produced)),
  };
}

/**
 * Creates a DRAFT production entry after checking the numbers against what is
 * left to build. The caller posts it through the existing post route.
 */
export async function createEntry(workOrderId, body = {}, actor) {
  const wo = await loadWo(workOrderId);

  assertInProduction(wo);

  const okQty = r3(body.okQty);
  const scrapQty = r3(body.scrapQty);
  const reworkQty = r3(body.reworkQty);
  if ([okQty, scrapQty, reworkQty].some((n) => n < 0 || Number.isNaN(n))) throw badRequest('Quantities cannot be negative.');
  if (!(okQty + scrapQty + reworkQty > 0)) throw badRequest('Enter a good, scrap or rework quantity.');

  const unit = uomCode(wo.item);
  if ((!unit || WHOLE_UNITS.has(unit)) && [okQty, scrapQty, reworkQty].some((n) => !Number.isInteger(n))) {
    throw badRequest(`${wo.item?.name || 'This item'} is counted in ${unit || 'whole units'} — book whole numbers.`);
  }

  const lastOp = finalOperation(wo);
  const opSeq = body.operationSeq != null && body.operationSeq !== '' ? Number(body.operationSeq) : lastOp?.seq;
  if (opSeq != null && (wo.operations || []).length && !wo.operations.some((o) => Number(o.seq) === opSeq)) {
    throw badRequest(`Operation ${opSeq} is not on this work order's routing.`);
  }
  const isFinal = !lastOp || opSeq === lastOp.seq;

  /* Count unposted drafts as already claimed, so two operators booking at once
     cannot each book the last unit. The work order's output is the final
     operation's; an earlier operation is capped on its own count. */
  const drafts = (await M('ProductionEntry').find({ workOrder: wo._id, status: { $nin: ['POSTED', 'CANCELLED'] } })
    .select('okQty operationSeq isFinalOperation').lean())
    .filter((e) => (isFinal ? (e.isFinalOperation || !lastOp || e.operationSeq == null || e.operationSeq === lastOp.seq) : e.operationSeq === opSeq));
  const done = isFinal ? (Number(wo.producedQty) || 0) : Number(wo.operations.find((o) => Number(o.seq) === opSeq)?.completedQty || 0);
  const claimed = r3(done + drafts.reduce((s, e) => s + (Number(e.okQty) || 0), 0));
  const left = r3(Math.max(0, (Number(wo.quantity) || 0) - claimed));
  if (okQty > left) {
    throw conflict(
      `${wo.number} is for ${wo.quantity}; ${done} booked${isFinal ? '' : ` on operation ${opSeq}`}` +
      `${drafts.length ? ` and ${r3(claimed - done)} in unposted entries` : ''}. ` +
      `At most ${left} more good unit${left === 1 ? '' : 's'} can be booked${isFinal ? '' : ' on this operation'}.`,
    );
  }
  /* Stage inspection: an earlier operation marked for inspection must have passed it (O2C-502). */
  if (opSeq != null) await (await import('./o2c/quality.js')).assertStageCleared(wo, { beforeSeq: opSeq });

  const shift = await resolveShift(body.shift);
  const date = body.date ? new Date(body.date) : new Date();
  if (Number.isNaN(date.getTime()) || date > new Date(Date.now() + 60_000)) throw badRequest('The production date cannot be in the future.');

  /*
   * Name the output warehouse on the entry itself.
   *
   * The post route chooses the destination as
   *   pe.targetWarehouse || outputWarehouseFor(wo, { plant: pe.plant }) || wo.warehouseTarget
   * and an entry with no plant made the quarantine lookup miss, so output fell
   * through to the work order's default warehouse — never reaching quarantine,
   * leaving nothing for final inspection to release into FG. Resolving it here
   * against the work order's own plant, and stamping both, removes the guess.
   */
  let targetWarehouse;
  try {
    const dest = await fgs.outputWarehouseFor(wo, { plant: wo.plant });
    targetWarehouse = dest?.warehouse || undefined;
  } catch {
    targetWarehouse = undefined; // the post route falls back exactly as before
  }

  const pe = await M('ProductionEntry').create({
    number: await nextNumber('ProductionEntry', { date }),
    workOrder: wo._id,
    date,
    shift: shift.ref,
    operationSeq: opSeq ?? undefined,
    isFinalOperation: lastOp ? opSeq === lastOp.seq : true,
    okQty,
    scrapQty,
    reworkQty,
    runMinutes: Number(body.runMinutes) > 0 ? Number(body.runMinutes) : undefined,
    batchNo: body.batchNo ? String(body.batchNo).trim().slice(0, 60) : undefined,
    targetWarehouse,
    plant: wo.plant || undefined,
    /* The schema field is operatorComments; "remarks" would be dropped silently. */
    operatorComments: [
      !shift.ref && shift.label ? `Shift ${shift.label}` : null,
      body.remarks ? String(body.remarks).trim().slice(0, 500) : null,
    ].filter(Boolean).join(' · ') || undefined,
    status: 'DRAFT',
    createdBy: actor?._id,
  });

  await recordAudit({
    action: 'CREATE', module: 'production', entityType: 'ProductionEntry', entityId: pe._id, entityNumber: pe.number, actor,
    message: `Booked against ${wo.number}: good ${okQty}, scrap ${scrapQty}, rework ${reworkQty}${shift.label ? ` (shift ${shift.label})` : ''}`,
  });

  return { _id: pe._id, number: pe.number, status: pe.status };
}

/** A draft that failed to post can be withdrawn. Posted entries are never deleted. */
export async function deleteDraft(entryId, actor) {
  if (!mongoose.isValidObjectId(entryId)) throw notFound('Entry not found');
  const pe = await M('ProductionEntry').findById(entryId).select('number status workOrder').lean();
  if (!pe) throw notFound('Entry not found');
  if (pe.status === 'POSTED') throw conflict(`${pe.number} is posted. Posted output is reversed with a correcting entry, not deleted.`);
  await M('ProductionEntry').deleteOne({ _id: pe._id });
  await recordAudit({ action: 'DELETE', module: 'production', entityType: 'ProductionEntry', entityId: pe._id, entityNumber: pe.number, actor, message: 'Unposted draft withdrawn' });
  return { deleted: pe.number };
}

/**
 * The completion rule, applied in front of the existing "complete" route.
 *
 * Returns null when completion may proceed; otherwise the refusal message.
 * A short-close is permitted only when the caller has already cleared the
 * production.approve check and supplied a reason — the route enforces the
 * permission, this records the decision on the work order.
 */
export async function completionCheck(workOrderId, { shortClose, reason } = {}, actor) {
  const wo = await loadWo(workOrderId);
  /* Every operation marked for inspection inspected and passed before the work order is complete (O2C-502). */
  const staged = await (await import('./o2c/quality.js')).stageBlockers(wo);
  if (staged.length) return { allowed: false, message: `${wo.number} cannot be completed yet: ${staged.join(' ')}` };
  const ordered = Number(wo.quantity) || 0;
  const produced = Number(wo.producedQty) || 0;

  if (produced >= ordered && ordered > 0) return { allowed: true };

  if (!(produced > 0)) {
    return {
      allowed: false,
      message: `Nothing has been booked against ${wo.number}. Record production for the ${ordered} ordered before completing.`,
    };
  }

  if (!shortClose) {
    return {
      allowed: false,
      message: `${wo.number} is for ${ordered}; ${produced} booked. Record the remaining ${r3(ordered - produced)}, ` +
        'or short-close it with a reason (production manager).',
      shortfall: r3(ordered - produced),
    };
  }

  const why = String(reason || '').trim();
  if (why.length < 10) {
    return { allowed: false, message: 'A short-close needs a reason of at least 10 characters — it is read by sales and accounts.' };
  }

  await M('WorkOrder').updateOne(
    { _id: wo._id },
    { $set: { shortClosedAt: new Date(), shortClosedBy: actor?._id, shortCloseReason: why, shortCloseQty: r3(ordered - produced) } },
    { strict: false },
  );
  await recordAudit({
    action: 'UPDATE', module: 'production', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor,
    message: `Short-closed at ${produced} of ${ordered}: ${why}`,
  });
  return { allowed: true, shortClosed: true };
}

export default { bookingSummary, createEntry, deleteDraft, completionCheck, assertInProduction, SHIFTS, STARTABLE };
