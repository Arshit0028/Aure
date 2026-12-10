import mongoose from 'mongoose';
import { StoreRequisition } from '../models/storeRequisition.js';
import { nextNumber } from './numberSeries.js';
import { submitDocument, decideDocument } from './documentFlow.js';
import { recordAudit } from './audit.js';
import { withLock } from './locks.js';
import { announceAsync } from './notificationCentre.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { buyQuantity } from './bomRequirement.js';

/**
 * Store Material Requisitions (SMR) and the work-order shortage list.
 *
 * ── SMR ───────────────────────────────────────────────────────────────────
 *   create   production asks for material against a work order's approved
 *            BOM. Each line must be a BOM line of that work order; asking for
 *            more than the BOM still needs (required − issued − already on an
 *            open SMR) needs a written reason. The free stock at the time is
 *            recorded on the line.
 *   submit   through the approval engine (module "inventory"); with no policy
 *            configured it is approved straight away, as for other documents.
 *   issue    the store issues against it. Goes through the normal work-order
 *            issue (FIFO, ledger, issued quantities), one SMR at a time, never
 *            more than is still open on a line — a second click issues nothing.
 *
 * ── Shortage list ─────────────────────────────────────────────────────────
 *   Every open work order's BOM against stock, from the same material check
 *   the work-order screen uses: required, issued, free, on request, short.
 *   "Raise PR" goes through raiseRequisition, which is locked per work order
 *   and nets what is already on request, so it can never order the same
 *   shortage twice.
 */

const M = (n) => mongoose.models[n];
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const S = (v) => String(v?._id || v || '');
const ACTIVE_STAGES_EXCLUDED = ['ORDER_RECEIVED', 'ENGINEERING', 'COMPLETED', 'CLOSED', 'CANCELLED', 'QC_PASSED', 'INVOICING', 'DISPATCHED'];
/* Material can be REQUESTED as soon as a BOM is attached (engineering included) and until the job is done.
   It is ISSUED only once engineering has released the work order — the existing issue rule. */
const REQUEST_CLOSED_STAGES = ['COMPLETED', 'CLOSED', 'CANCELLED', 'QC_PASSED', 'INVOICING', 'DISPATCHED'];
const ISSUE_BLOCKED_STAGES = ['ORDER_RECEIVED', 'ENGINEERING'];
const OPEN_SMR = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PARTIAL'];

async function ow() { return import('./orderWorkflow.js'); }

/** Pure: what may still be requested on a BOM line. Tested. */
export function requestable({ required = 0, netIssued = 0, openOnSmr = 0 }) {
  return Math.max(0, r3(Number(required) - Number(netIssued) - Number(openOnSmr)));
}

/** Pure: an SMR's status from its lines. Tested. */
export function smrStatusFromLines(lines = []) {
  const live = lines.filter((l) => Number(l.requestedQty) > 0);
  if (!live.length) return 'APPROVED';
  if (live.every((l) => Number(l.issuedQty || 0) >= Number(l.requestedQty) - 1e-9)) return 'COMPLETED';
  if (live.some((l) => Number(l.issuedQty || 0) > 0)) return 'PARTIAL';
  return 'APPROVED';
}

async function openRequested(woId, excludeId = null) {
  const open = await StoreRequisition.find({ workOrder: woId, status: { $in: OPEN_SMR }, ...(excludeId ? { _id: { $ne: excludeId } } : {}) }).select('lines').lean();
  const byComponent = new Map();
  for (const r of open) for (const l of r.lines || []) {
    byComponent.set(S(l.component), r3((byComponent.get(S(l.component)) || 0) + Math.max(0, Number(l.requestedQty) - Number(l.issuedQty || 0))));
  }
  return byComponent;
}

export async function listRequisitions({ status, workOrder, search, limit = 100 } = {}) {
  const f = {};
  if (status) f.status = { $in: String(status).split(',') };
  if (workOrder) f.workOrder = workOrder;
  if (search) {
    const rx = new RegExp(String(search).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ number: rx }, { workOrderNumber: rx }, { salesOrderNumber: rx }, { 'lines.sku': rx }];
  }
  return StoreRequisition.find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 100, 300))
    .populate('createdBy', 'name').populate('warehouse', 'code name').lean();
}

export async function getRequisition(id) {
  const doc = await StoreRequisition.findById(id).populate('createdBy', 'name').populate('warehouse', 'code name').lean();
  if (!doc) throw notFound('Store requisition not found.');
  /* Live stock beside each line, so the store sees what it can issue now. */
  if (['APPROVED', 'PARTIAL', 'PENDING_APPROVAL', 'DRAFT'].includes(doc.status) && M('StockBalance')) {
    const { availableQty } = await import('./stockService.js');
    for (const l of doc.lines) l.freeNow = (await availableQty(l.item, doc.warehouse?._id || doc.warehouse)).free;
  }
  return doc;
}

/** Work orders that material can be requested for: BOM attached, not finished. For the picker. */
export async function requestableWorkOrders({ search, limit = 100 } = {}) {
  const f = { bom: { $exists: true, $ne: null }, 'components.0': { $exists: true }, productionStage: { $nin: REQUEST_CLOSED_STAGES }, status: { $nin: ['CANCELLED', 'CLOSED', 'COMPLETED'] } };
  if (search) {
    const rx = new RegExp(String(search).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ number: rx }, { salesOrderNumber: rx }];
  }
  const rows = await M('WorkOrder').find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 100, 300))
    .select('number salesOrderNumber productionStage status bomVersion item quantity requiredBy').populate('item', 'sku name').lean();
  return rows.map((w) => ({ ...w, issueBlocked: ISSUE_BLOCKED_STAGES.includes(w.productionStage) }));
}

/**
 * The attached BOM of a work order, line by line, for requesting material:
 * required, issued, already requested on open store requisitions, what can
 * still be requested, and free stock. Read-only, and — unlike the store's
 * material check — available while the work order is still in engineering,
 * because requesting is not issuing.
 */
export async function workOrderBomLines(workOrderId) {
  const wo = await M('WorkOrder').findById(workOrderId)
    .populate({ path: 'components.item', select: 'sku name uom', populate: { path: 'uom', select: 'code' } }).lean();
  if (!wo) throw notFound('Work order not found.');
  if (!wo.bom || !wo.components?.length) throw conflict(`${wo.number} has no BOM attached yet.`);
  const already = await openRequested(wo._id);
  const { availableQty } = await import('./stockService.js');
  const rows = [];
  for (const c of wo.components) {
    const netIssued = r3(Number(c.issuedQty || 0) - Number(c.returnedQty || 0));
    const onSmr = already.get(S(c._id)) || 0;
    rows.push({
      componentId: c._id, item: { _id: c.item?._id, sku: c.item?.sku, name: c.item?.name }, uom: c.item?.uom?.code || '',
      requiredQty: r3(c.requiredQty), issuedQty: netIssued, onSmrQty: onSmr,
      outstandingQty: requestable({ required: c.requiredQty, netIssued, openOnSmr: onSmr }),
      freeQty: (await availableQty(c.item?._id, wo.warehouseSource || undefined)).free,
    });
  }
  return { workOrder: { _id: wo._id, number: wo.number, stage: wo.productionStage, issueBlocked: ISSUE_BLOCKED_STAGES.includes(wo.productionStage) }, rows };
}

export async function createRequisition({ workOrderId, lines = [], purpose, requiredBy, priority, remarks, overrideReason, warehouse, department, chargeTo, actor }) {
  if (!Array.isArray(lines) || !lines.length) throw badRequest('Add at least one line with a quantity.');
  if (!workOrderId) return createManual({ lines, purpose, requiredBy, priority, remarks, warehouse, department, chargeTo, actor });
  return withLock(`smr:wo:${workOrderId}`, async () => {
    const WorkOrder = M('WorkOrder');
    const wo = await WorkOrder.findById(workOrderId).populate({ path: 'components.item', select: 'sku name uom movingAverageCost standardCost', populate: { path: 'uom', select: 'code' } }).lean();
    if (!wo) throw notFound('Work order not found.');
    if (!wo.bom || !wo.components?.length) throw conflict(`${wo.number} has no BOM attached yet — material is requested against the BOM.`);
    if (REQUEST_CLOSED_STAGES.includes(wo.productionStage) || ['CANCELLED', 'CLOSED', 'COMPLETED'].includes(wo.status)) {
      throw conflict(`${wo.number} is ${String(wo.productionStage || wo.status).toLowerCase().replace(/_/g, ' ')} — material cannot be requested for it now.`);
    }
    const already = await openRequested(wo._id);
    const { availableQty } = await import('./stockService.js');
    const out = [];
    const over = [];
    for (const input of lines) {
      const qty = r3(input.quantity);
      if (!(qty > 0)) continue;
      const comp = (input.component && wo.components.find((c) => S(c._id) === S(input.component)))
        || wo.components.find((c) => S(c.item) === S(input.item));
      if (!comp) throw badRequest('One of the lines is not on this work order\'s BOM.');
      const netIssued = r3(Number(comp.issuedQty || 0) - Number(comp.returnedQty || 0));
      const allowed = requestable({ required: comp.requiredQty, netIssued, openOnSmr: already.get(S(comp._id)) || 0 });
      if (qty > allowed + 1e-9) over.push(`${comp.item?.sku || 'item'}: asked ${qty}, BOM still needs ${allowed}`);
      /* No issuing store set yet: free stock across the plant's stores. */
      const free = (await availableQty(comp.item._id, wo.warehouseSource || undefined)).free;
      out.push({
        component: comp._id, item: comp.item._id, sku: comp.item.sku, description: comp.item.name,
        uom: comp.item.uom?.code || (typeof comp.uom === 'string' ? comp.uom : ''), requestedQty: qty, issuedQty: 0,
        outstandingAtRequest: allowed, freeAtRequest: free,
        rate: Number(comp.item.movingAverageCost || comp.item.standardCost || 0), remarks: input.remarks,
      });
    }
    if (!out.length) throw badRequest('Enter a quantity on at least one line.');
    if (over.length && !String(overrideReason || '').trim()) {
      throw conflict(`More than the BOM still needs — give a reason to request extra. ${over.join('; ')}`);
    }
    const so = wo.salesOrder && M('SalesOrder') ? await M('SalesOrder').findById(wo.salesOrder).select('number').lean() : null;
    const [doc] = await StoreRequisition.create([{
      number: await nextNumber('StoreRequisition'),
      mode: 'WORK_ORDER', workOrder: wo._id, workOrderNumber: wo.number, salesOrderNumber: wo.salesOrderNumber || so?.number,
      item: wo.item, warehouse: wo.warehouseSource, plant: wo.plant,
      purpose: purpose || `Material for ${wo.number}`, priority: priority || 'NORMAL', requiredBy: requiredBy || wo.requiredBy,
      lines: out, estimatedValue: r3(out.reduce((s, l) => s + l.requestedQty * (l.rate || 0), 0)),
      overrideReason: over.length ? String(overrideReason).trim() : undefined,
      remarks, status: 'DRAFT', createdBy: actor?._id,
    }]);
    await recordAudit({ action: 'CREATE', module: 'inventory', entityType: 'StoreRequisition', entityId: doc._id, entityNumber: doc.number, actor, message: `Requested ${out.length} line(s) for ${wo.number}${over.length ? ` — over BOM: ${doc.overrideReason}` : ''}` });
    return doc;
  }, { busyMessage: 'Another requisition for this work order is being saved — try again in a moment.' });
}

/**
 * Manual requisition: material that is not for a work order (maintenance,
 * consumables, a department's own use). Items must come from the Item Master;
 * the store and the department it is charged to are required.
 */
async function createManual({ lines, purpose, requiredBy, priority, remarks, warehouse, department, chargeTo, actor }) {
  const { assertItemMasterLines } = await import('./procurementWorkflow.js');
  const found = await assertItemMasterLines(lines);
  if (!warehouse) throw badRequest('Pick the store the material is drawn from.');
  if (!String(purpose || '').trim()) throw badRequest('Say what the material is for.');
  const dept = department && M('Department') ? await M('Department').findById(department).select('name').lean() : null;
  if (department && !dept) throw badRequest('Department not found.');
  if (!dept && !String(chargeTo || '').trim()) throw badRequest('Pick the department the material is for.');
  const wh = await M('Warehouse').findById(warehouse).select('plant').lean();
  if (!wh) throw badRequest('Store not found.');
  const items = new Map((await M('Item').find({ _id: { $in: found.map((i) => i._id) } }).select('sku name uom movingAverageCost standardCost').populate('uom', 'code').lean()).map((i) => [S(i._id), i]));
  const { availableQty } = await import('./stockService.js');
  const merged = new Map();
  for (const l of lines) {
    const qty = r3(l.quantity);
    if (!(qty > 0)) continue;
    const key = S(l.item);
    merged.set(key, { ...l, quantity: r3((merged.get(key)?.quantity || 0) + qty) });
  }
  const out = [];
  for (const [key, l] of merged) {
    const it = items.get(key);
    out.push({
      item: it._id, sku: it.sku, description: it.name, uom: it.uom?.code || '', requestedQty: l.quantity, issuedQty: 0,
      freeAtRequest: (await availableQty(it._id, warehouse)).free, rate: Number(it.movingAverageCost || it.standardCost || 0), remarks: l.remarks,
    });
  }
  if (!out.length) throw badRequest('Enter a quantity on at least one line.');
  const [doc] = await StoreRequisition.create([{
    number: await nextNumber('StoreRequisition'), mode: 'MANUAL', warehouse, plant: wh.plant,
    department: dept?._id, departmentName: dept?.name, chargeTo: String(chargeTo || '').trim() || undefined,
    purpose: String(purpose).trim(), priority: priority || 'NORMAL', requiredBy, lines: out,
    estimatedValue: r3(out.reduce((s, l) => s + l.requestedQty * (l.rate || 0), 0)), remarks, status: 'DRAFT', createdBy: actor?._id,
  }]);
  await recordAudit({ action: 'CREATE', module: 'inventory', entityType: 'StoreRequisition', entityId: doc._id, entityNumber: doc.number, actor, message: `Manual requisition — ${out.length} line(s) for ${dept?.name || chargeTo}` });
  return doc;
}

export async function submitRequisition({ id, actor }) {
  const doc = await StoreRequisition.findById(id);
  if (!doc) throw notFound('Store requisition not found.');
  const out = await submitDocument({ doc, module: 'inventory', entityType: 'StoreRequisition', amountField: 'estimatedValue', user: actor });
  await recordAudit({ action: 'SUBMIT', module: 'inventory', entityType: 'StoreRequisition', entityId: doc._id, entityNumber: doc.number, actor, message: out.required ? 'Sent for approval' : 'Approved (no approval policy applies)' });
  announceAsync('StoreRequisition.toIssue', doc.toObject(), { actor });
  return out;
}

export async function decideRequisition({ id, action, comment, actor }) {
  const doc = await StoreRequisition.findById(id);
  if (!doc) throw notFound('Store requisition not found.');
  if (String(doc.createdBy) === String(actor?._id) && !actor?.permissionSet?.has?.('admin.approve')) {
    throw conflict('You raised this requisition — someone else has to approve it.');
  }
  return decideDocument({ doc, module: 'inventory', entityType: 'StoreRequisition', action, comment, user: actor });
}

export async function cancelRequisition({ id, reason, actor }) {
  return withLock(`smr:${id}`, async () => {
    const doc = await StoreRequisition.findById(id);
    if (!doc) throw notFound('Store requisition not found.');
    if (['CANCELLED', 'COMPLETED'].includes(doc.status)) throw conflict(`${doc.number} is already ${doc.status.toLowerCase()}.`);
    if (!String(reason || '').trim()) throw badRequest('Give a reason for cancelling.');
    doc.status = 'CANCELLED';
    doc.cancelReason = String(reason).trim();
    await doc.save();
    await recordAudit({ action: 'CANCEL', module: 'inventory', entityType: 'StoreRequisition', entityId: doc._id, entityNumber: doc.number, actor, message: doc.cancelReason });
    return doc;
  });
}

/**
 * Issues against an approved SMR. `lines` may name quantities per line
 * (default: everything still open). Never issues more than is open on a line;
 * stock availability is enforced by the work-order issue itself.
 */
export async function issueAgainst({ id, lines, warehouse, overrideReason, actor }) {
  return withLock(`smr:${id}`, async () => {
    const doc = await StoreRequisition.findById(id);
    if (!doc) throw notFound('Store requisition not found.');
    if (!['APPROVED', 'PARTIAL'].includes(doc.status)) throw conflict(`${doc.number} is ${doc.status.toLowerCase().replace(/_/g, ' ')} — only an approved requisition can be issued.`);
    const want = new Map((lines || []).map((l) => [S(l.line || l._id), r3(l.quantity)]));
    const toIssue = [];
    for (const l of doc.lines) {
      const open = r3(Number(l.requestedQty) - Number(l.issuedQty || 0));
      if (open <= 0) continue;
      const q = want.size ? Math.min(open, want.get(S(l._id)) || 0) : open;
      if (q > 0) toIssue.push({ line: l, quantity: r3(q) });
    }
    if (!toIssue.length) throw conflict(`Nothing is left to issue on ${doc.number}.`);

    if (doc.mode === 'MANUAL') return issueManual({ doc, toIssue, warehouse, actor });

    const wo = await M('WorkOrder').findById(doc.workOrder).select('number productionStage').lean();
    if (wo && ISSUE_BLOCKED_STAGES.includes(wo.productionStage)) {
      throw conflict(`${wo.number} is still with engineering — material is issued once engineering releases it. If stock is short, raise the PR for the shortfall now.`);
    }
    const { issueMaterial } = await ow();
    /*
     * The requisition's issued counts are written inside the issue's own transaction. They used to be saved
     * after it: a failure between the two left the stock issued and the requisition still showing it open,
     * so the next "Issue" sent the same material again.
     */
    let saved = null;
    const result = await issueMaterial({
      workOrderId: doc.workOrder,
      lines: toIssue.map(({ line, quantity }) => ({ component: line.component, item: line.item, quantity, remarks: `Against ${doc.number}` })),
      direction: 'ISSUE', overrideReason, warehouse: warehouse || doc.warehouse, actor,
      onPosted: async ({ issue, session }) => {
        const fresh = await StoreRequisition.findById(doc._id).session(session);
        for (const { line, quantity } of toIssue) {
          const l = fresh.lines.id(line._id);
          l.issuedQty = r3(Number(l.issuedQty || 0) + quantity);
        }
        fresh.issues.push(issue._id);
        if (issue.number) fresh.issueNumbers.push(issue.number);
        fresh.status = smrStatusFromLines(fresh.lines);
        await fresh.save({ session });
        await recordAudit({ action: 'POST', module: 'inventory', entityType: 'StoreRequisition', entityId: fresh._id, entityNumber: fresh.number, actor, message: `Issued ${toIssue.map((t) => `${t.line.sku} ${t.quantity}`).join(', ')} on ${issue.number}` }, session);
        saved = fresh;
      },
    });
    const issue = result?.materialIssue;
    announceAsync('StoreRequisition.issued', saved.toObject(), { actor });
    return { requisition: saved, materialIssue: issue ? { _id: issue._id, number: issue.number } : null };
  }, { busyMessage: 'This requisition is being issued right now — refresh in a moment.' });
}

/** Issues a manual requisition from its store, FIFO, in one transaction. */
async function issueManual({ doc, toIssue, warehouse, actor }) {
  const { withTransaction } = await import('../config/db.js');
  const { issueFifo } = await import('./stockService.js');
  const store = warehouse || doc.warehouse;
  if (!store) throw badRequest('Pick the store to issue from.');
  await withTransaction(async (session) => {
    const fresh = await StoreRequisition.findById(doc._id).session(session);
    if (!fresh || !['APPROVED', 'PARTIAL'].includes(fresh.status)) throw conflict('Requisition is no longer available to issue; refresh.');
    for (const { line, quantity } of toIssue) {
      const current = fresh.lines.id(line._id);
      if (!current || r3(current.requestedQty - (current.issuedQty || 0)) < quantity) throw conflict('Outstanding requisition quantity changed; refresh and retry.');
      await issueFifo({
        item: line.item, warehouse: store, quantity, movementType: 'ISSUE',
        referenceType: 'StoreRequisition', referenceId: fresh._id, referenceNumber: fresh.number, user: actor,
        remarks: `${fresh.departmentName || fresh.chargeTo || 'Manual'} — ${fresh.purpose || ''}`.trim(),
      }, session);
      const l = fresh.lines.id(line._id);
      l.issuedQty = r3(Number(l.issuedQty || 0) + quantity);
    }
    fresh.status = smrStatusFromLines(fresh.lines);
    await fresh.save({ session });
    await recordAudit({ action: 'POST', module: 'inventory', entityType: 'StoreRequisition', entityId: fresh._id, entityNumber: fresh.number, actor, message: `Issued ${toIssue.map((t) => `${t.line.sku} ${t.quantity}`).join(', ')} to ${fresh.departmentName || fresh.chargeTo}` }, session);
    Object.assign(doc, { lines: fresh.lines, status: fresh.status });
  });
  const saved = await StoreRequisition.findById(doc._id).lean();
  announceAsync('StoreRequisition.issued', saved, { actor });
  return { requisition: saved, materialIssue: null };
}

/**
 * Raise PR for shortfall: what is still open on the requisition, less free
 * stock in its store, less what is already on a PR from it. Creates one
 * purchase requisition (linked to the work order when there is one, so the
 * shortage list counts it as on request) and records it on each line. Safe
 * to repeat: a second click finds nothing left to order.
 */
export async function raisePrForShortfall({ id, send = false, assignTo, note, actor }) {
  const out = await withLock(`smr:${id}`, async () => {
    const doc = await StoreRequisition.findById(id);
    if (!doc) throw notFound('Store requisition not found.');
    if (['CANCELLED', 'COMPLETED', 'REJECTED'].includes(doc.status)) throw conflict(`${doc.number} is ${doc.status.toLowerCase()}.`);
    const { availableQty } = await import('./stockService.js');
    const short = [];
    for (const l of doc.lines) {
      const open = Math.max(0, r3(Number(l.requestedQty) - Number(l.issuedQty || 0)));
      if (!open) continue;
      /* Same basis as the 'free now' shown on screen: the requisition's store, or all stores if none is set yet. */
      const free = (await availableQty(l.item, doc.warehouse || undefined)).free;
      const need = shortfall({ open, free, onPr: l.onPrQty || 0 });
      if (need > 0) short.push({ line: l, need });
    }
    /*
     * Never more than the work order is short overall. This requisition only
     * knew its own PRs, so material already requisitioned for the same work
     * order from the material check (or another requisition) was bought again.
     * The work order's check nets every PR raised against it; each line here
     * takes at most what that check still shows short for the item.
     */
    if (doc.workOrder && short.length) {
      let check = null;
      try { check = await (await ow()).materialCheck({ workOrderId: doc.workOrder, persist: false, withBatches: false }); } catch { check = null; }
      if (check) {
        const woShort = new Map();
        for (const r of check.rows || []) woShort.set(S(r.item?._id), r3((woShort.get(S(r.item?._id)) || 0) + Number(r.shortageQty || 0)));
        for (const x of short) {
          const left = woShort.get(S(x.line.item)) ?? 0;
          const capped = r3(Math.min(x.need, Math.max(0, left)));
          woShort.set(S(x.line.item), r3(left - capped));
          x.cappedFrom = capped < x.need ? x.need : null;
          x.need = capped;
        }
        for (let i = short.length - 1; i >= 0; i -= 1) if (!(short[i].need > 0)) short.splice(i, 1);
      }
    }
    if (!short.length) throw conflict(`Nothing to order on ${doc.number}: free stock covers what is open, or it is already on ${doc.purchaseRequisitionNumbers?.join(', ') || 'a PR'}${doc.workOrder ? ' or on another requisition for the same work order' : ''}.`);
    const items = new Map((await M('Item').find({ _id: { $in: short.map((x) => x.line.item) } }).select('uom movingAverageCost standardCost').populate('uom', 'decimals').lean()).map((i) => [S(i._id), i]));
    const wo = doc.workOrder ? await M('WorkOrder').findById(doc.workOrder).select('number salesOrder job bom bomVersion customer productionStage').lean() : null;
    const MR = M('MaterialRequest');
    /* Purchase orders keep two decimals: a 14.336 kg shortfall is bought as 14.34, never 14.33 (see buyQuantity). */
    for (const x of short) x.buy = buyQuantity(x.need, items.get(S(x.line.item))?.uom);
    const lines = short.map(({ line, need, buy }) => {
      const it = items.get(S(line.item));
      return { item: line.item, description: line.description, uom: it?.uom?._id ?? it?.uom, quantity: buy, availableQty: 0, shortageQty: need, status: 'OPEN', remarks: buy > need ? `For ${doc.number} — short ${need}, bought ${buy} (purchase orders are kept to 2 decimals)` : `For ${doc.number}` };
    });
    const mr = await MR.create({
      number: await nextNumber('MaterialRequest'), date: new Date(), requiredBy: doc.requiredBy, source: 'STORE',
      ...(wo ? { workOrder: wo._id, workOrderNumber: wo.number, salesOrder: wo.salesOrder, job: wo.job, bom: wo.bom, bomVersion: wo.bomVersion, customer: wo.customer } : {}),
      warehouse: doc.warehouse, department: doc.department, priority: doc.priority || 'NORMAL', lines,
      status: 'DRAFT', procurementStatus: 'NOT_STARTED',
      remarks: `Shortfall on store requisition ${doc.number}${wo ? ` for ${wo.number}${ISSUE_BLOCKED_STAGES.includes(wo.productionStage) ? ' (work order still in engineering)' : ''}` : ` — ${doc.departmentName || doc.chargeTo}`}`,
      createdBy: actor?._id,
    });
    for (const { line, buy } of short) line.onPrQty = r3(Number(line.onPrQty || 0) + buy);
    doc.purchaseRequisitions.push(mr._id);
    doc.purchaseRequisitionNumbers.push(mr.number);
    await doc.save();
    if (wo) await M('WorkOrder').updateOne({ _id: wo._id }, { $addToSet: { materialRequests: mr._id } });
    await recordAudit({ action: 'CREATE', module: 'purchase', entityType: 'MaterialRequest', entityId: mr._id, entityNumber: mr.number, actor, message: `Raised from ${doc.number} for the shortfall (${short.map((x) => `${x.line.sku} ${x.need}`).join(', ')})` });
    return { requisition: doc, purchaseRequisition: { _id: mr._id, number: mr.number, lines: lines.length, status: mr.status } };
  }, { busyMessage: 'A PR is already being raised for this requisition — refresh in a moment.' });
  /* Raised and sent in the same act (see orderWorkflow.sendRaisedRequisition): a shortfall the store
     has just decided to buy has no reason to wait as a draft nobody was told about. */
  if (!send) return { ...out, sent: false };
  try {
    const sent = await (await ow()).sendRaisedRequisition({ _id: out.purchaseRequisition._id, number: out.purchaseRequisition.number, lines: [] }, { assignTo, note, actor });
    return { ...out, purchaseRequisition: { ...out.purchaseRequisition, status: sent.status }, sent: sent.status === 'PENDING_APPROVAL' };
  } catch (err) {
    return { ...out, sent: false, sendError: err.message };
  }
}

/** Pure: what to order = open − free stock − already on a PR, never negative. Tested. */
export function shortfall({ open = 0, free = 0, onPr = 0 }) {
  return Math.max(0, r3(Number(open) - Math.max(0, Number(free)) - Number(onPr)));
}

/* ------------------------------------------------------------------------ *
 * Shortage list
 * ------------------------------------------------------------------------ */

/* The work orders the store checks material for: a BOM attached, not yet done. */
const shortageScope = () => ({ productionStage: { $nin: ACTIVE_STAGES_EXCLUDED }, status: { $nin: ['CANCELLED', 'CLOSED', 'COMPLETED'] }, bom: { $exists: true, $ne: null }, 'components.0': { $exists: true } });

export async function shortageList({ search, onlyShort = true, limit = 60 } = {}) {
  const f = shortageScope();
  if (search) {
    const rx = new RegExp(String(search).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ number: rx }, { salesOrderNumber: rx }];
  }
  const wos = await M('WorkOrder').find(f).sort({ requiredBy: 1, createdAt: 1 }).limit(Math.min(Number(limit) || 60, 200)).select('_id number salesOrderNumber requiredBy priority productionStage item warehouseSource bom').populate('item', 'sku name').populate('warehouseSource', 'code name').populate('bom', 'code version name').lean();
  const { materialCheck } = await ow();
  const elsewhere = await freeInOtherStores();
  const out = [];
  const skipped = [];
  for (const wo of wos) {
    let check;
    try { check = await materialCheck({ workOrderId: wo._id, persist: false, withBatches: false }); } catch (err) { skipped.push({ workOrder: wo.number, reason: err.message }); continue; }
    const rows = (check.rows || []).map((r) => ({
      componentId: r.componentId, item: { _id: r.item?._id, sku: r.item?.sku, name: r.item?.name }, uom: r.uom,
      requiredQty: r.requiredQty, issuedQty: r.netIssuedQty ?? r.issuedQty, outstandingQty: r.outstandingQty, onHandQty: r.onHandQty, freeQty: r.freeQty, onRequestQty: r.onRequestQty, shortageQty: r.shortageQty, leadTimeDays: r.leadTimeDays, preferredSupplier: r.preferredSupplier?.name,
    }));
    /* Every BOM line comes back; `onlyShort` keeps just the work orders that have a shortage. */
    if (onlyShort && !rows.some((r) => r.shortageQty > 0)) continue;
    /* Short in the work order's store but free in another: a transfer, not a purchase. */
    const src = String(wo.warehouseSource?._id || '');
    for (const r of rows) {
      if (!(r.shortageQty > 0) || !src) continue;
      const other = (elsewhere.get(String(r.item?._id)) || []).filter((x) => x.warehouseId !== src);
      if (other.length) r.freeElsewhere = other.map(({ warehouseId, ...x }) => x); // eslint-disable-line no-unused-vars
    }
    if (rows.length) out.push({
      workOrder: { _id: wo._id, number: wo.number, salesOrderNumber: wo.salesOrderNumber, requiredBy: wo.requiredBy, priority: wo.priority, stage: wo.productionStage, item: wo.item, store: wo.warehouseSource ? { code: wo.warehouseSource.code, name: wo.warehouseSource.name } : null, bom: wo.bom ? { code: wo.bom.code, version: wo.bom.version, name: wo.bom.name } : null },
      rows, lines: rows.length, shortLines: rows.filter((r) => r.shortageQty > 0).length,
      shortQty: Math.round(rows.reduce((t, r) => t + Number(r.shortageQty || 0), 0) * 1000) / 1000,
      coveredLines: rows.filter((r) => !(r.shortageQty > 0)).length,
    });
  }
  return { workOrders: out, totals: { workOrders: out.length, shortLines: out.reduce((s, w) => s + w.shortLines, 0) }, skipped };
}

/**
 * What is short right now on open work orders — each work order's own material check
 * (persist: false), the figures its page and the WO shortages page show. The dashboards read
 * the figures saved by the store's last "Re-check stock", so a work order nobody had checked
 * yet counted as nothing short. Cached for a few seconds per plant scope: every dashboard tile
 * asks for the same answer.
 * → { workOrderIds, items: Map(itemId → { critical, workOrders: Set(number), shortQty }), checked, skipped }
 */
export async function liveShortages({ limit = 200 } = {}) {
  const { currentPlantScope } = await import('../tenancy/plantScope.js');
  const { remember } = await import('./shortCache.js');
  const scope = await currentPlantScope().catch(() => null);
  const key = `shortages:live:${scope ? scope.ids.map(String).sort().join(',') : 'all'}:${limit}`;
  /*
   * Thirty seconds fresh, then answered from the last check while a new one runs behind it (up to
   * ten minutes old). Measured on a loaded plant: this check is 1.7 s of the 1.9 s the production
   * dashboard took to open, because it reads the bill of materials and the free stock of every
   * open work order. The figures are the same figures — each one still comes from the work order's
   * own material check — but a desk opening the dashboard no longer waits for all of them.
   */
  return remember(key, 30_000, async () => {
    const wos = await M('WorkOrder').find(shortageScope()).sort({ requiredBy: 1, createdAt: 1 }).limit(Math.min(Number(limit) || 200, 500))
      .select('_id number components._id components.isCritical').lean();
    const { materialCheck } = await ow();
    const items = new Map();
    const workOrderIds = [];
    let checked = 0;
    const skipped = [];
    /* Read-only checks, eight at a time: each is a handful of round trips, and one after another
       they made the first dashboard load wait on every open work order in turn. */
    const results = new Array(wos.length);
    for (let i = 0; i < wos.length; i += 8) {
      await Promise.all(wos.slice(i, i + 8).map((wo, j) => materialCheck({ workOrderId: wo._id, persist: false, withBatches: false, notify: false })
        .then((check) => { results[i + j] = { check }; }, (err) => { results[i + j] = { err }; })));
    }
    for (const [n, wo] of wos.entries()) {
      const { check, err } = results[n];
      if (err) { skipped.push({ workOrder: wo.number, reason: err.message }); continue; }
      checked += 1;
      const critical = new Map((wo.components || []).map((c) => [String(c._id), Boolean(c.isCritical)]));
      const short = (check.rows || []).filter((r) => r.shortageQty > 0);
      if (!short.length) continue;
      workOrderIds.push(wo._id);
      for (const r of short) {
        const k = String(r.item?._id);
        const cur = items.get(k) || { critical: false, workOrders: new Set(), shortQty: 0 };
        cur.critical = cur.critical || critical.get(String(r.componentId)) || false;
        cur.workOrders.add(wo.number);
        cur.shortQty = r3(cur.shortQty + Number(r.shortageQty));
        items.set(k, cur);
      }
    }
    return { workOrderIds, items, checked, skipped };
  }, { staleMs: 10 * 60_000 });
}

/** item → [{ warehouseId, code, name, free }] for every store holding free stock (all batches). */
async function freeInOtherStores() {
  const rows = await M('StockBalance').aggregate([
    { $group: { _id: { item: '$item', warehouse: '$warehouse' }, q: { $sum: '$quantity' }, r: { $sum: { $ifNull: ['$reserved', 0] } } } },
    { $project: { free: { $subtract: ['$q', '$r'] } } },
    { $match: { free: { $gt: 0.0005 } } },
  ]);
  const whs = await M('Warehouse').find({ _id: { $in: [...new Set(rows.map((r) => String(r._id.warehouse)))] }, type: { $nin: ['SCRAP', 'QUARANTINE', 'WIP'] } }).select('code name').lean();
  const whOf = new Map(whs.map((w) => [String(w._id), w]));
  const map = new Map();
  for (const r of rows) {
    const w = whOf.get(String(r._id.warehouse));
    if (!w) continue; // scrap, quarantine or WIP — not usable stock
    const k = String(r._id.item);
    map.set(k, [...(map.get(k) || []), { warehouseId: String(r._id.warehouse), code: w?.code || '?', name: w?.name || '', free: Math.round(r.free * 1000) / 1000 }]);
  }
  return map;
}

/** Raises a PR for each work order's shortages. Safe to repeat: already-covered shortages raise nothing. */
/**
 * `send` raises each one and sends it to the purchase desk in the same act. Without it they are
 * drafts — which is what this always made, and what left them sitting: the list said "raised",
 * nothing was sent and nobody was told. Each result says which of the two happened.
 */
export async function raisePrsFromShortages({ workOrderIds = [], send = false, assignTo, note, actor }) {
  if (!Array.isArray(workOrderIds) || !workOrderIds.length) throw badRequest('Pick at least one work order.');
  const { raiseRequisition } = await ow();
  const results = [];
  for (const id of [...new Set(workOrderIds.map(String))].slice(0, 50)) {
    try {
      const doc = await raiseRequisition({ workOrderId: id, send, assignTo, note, actor });
      results.push({ workOrder: id, ok: true, sent: doc.status === 'PENDING_APPROVAL', requisition: { _id: doc._id, number: doc.number, lines: doc.lines.length, status: doc.status } });
    } catch (err) {
      /* Raised, but the send was refused: it exists as a draft, and the result says so. */
      const kept = err?.details?.requisition;
      if (kept) results.push({ workOrder: id, ok: true, sent: false, requisition: kept, reason: err.message });
      else results.push({ workOrder: id, ok: false, reason: err.message });
    }
  }
  return { results, raised: results.filter((r) => r.ok).length, sent: results.filter((r) => r.sent).length };
}

export default { workOrderBomLines, requestableWorkOrders, raisePrForShortfall, shortfall, listRequisitions, getRequisition, createRequisition, submitRequisition, decideRequisition, cancelRequisition, issueAgainst, shortageList, raisePrsFromShortages, requestable, smrStatusFromLines };
