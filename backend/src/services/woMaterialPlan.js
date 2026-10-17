import mongoose from 'mongoose';
import { WoBomChange } from '../models/workOrderBom.js';
import { recordAudit } from './audit.js';
import { availableQty } from './stockService.js';
import { explodeBom, componentRows, problemText, q6, quantityProblem, exact, cmp, ZERO, fitsDecimals, text } from './bomRequirement.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/**
 * Material planning across a sales order's work orders.
 *
 *   linePlan            how much of an order line is on work orders, and how
 *                       much is left — the cap that lets a line be split
 *                       (3 now, 4 later) and never over-planned.
 *   reconcileWorkOrder  every component's required quantity recomputed from
 *                       the work order's own (locked) BOM revision and its
 *                       quantity, and compared with what the work order holds.
 *                       Any difference is a blocker, never a silent fix.
 *   recalculateFromBom  re-explodes the locked revision onto a work order that
 *                       has drifted, while nothing has been issued — logged.
 *   orderMaterialPlan   the dashboard: per line, per work order, per item,
 *                       required / issued / remaining / free / on request /
 *                       short, plus the demand the same items carry on other
 *                       open work orders.
 */

const S = (v) => String(v?._id ?? v ?? '');
const M = (n) => mongoose.model(n);
const LIVE = { status: { $ne: 'CANCELLED' }, productionStage: { $ne: 'CANCELLED' } };
const DONE_STAGES = ['COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED', 'CANCELLED'];
const EPS = 1e-9;

/* ------------------------------------------------------------------------ *
 * Order line plan
 * ------------------------------------------------------------------------ */

/** Work orders on one order line (not cancelled), oldest first, and what is left to plan. */
export async function linePlan(orderId, line, { session } = {}) {
  const workOrders = await M('WorkOrder').find({ salesOrder: orderId, salesOrderLine: line._id, ...LIVE })
    .select('number quantity producedQty bom bomVersion pendingBom designRevision designPackage designApprovalRequired warehouseSource productionStage materialStatus status createdAt')
    .sort({ createdAt: 1, _id: 1 }).session(session || null).lean();
  const ordered = Number(line.quantity || 0);
  const planned = q6(workOrders.reduce((s, w) => s + Number(w.quantity || 0), 0));
  return {
    workOrders,
    ordered,
    planned,
    remaining: q6(Math.max(0, ordered - planned)),
    overPlanned: q6(Math.max(0, planned - ordered)),
  };
}

export const planText = (plan) => (plan.workOrders.length
  ? `${plan.workOrders.map((w) => `${w.number} (${w.quantity})`).join(' + ')} = ${plan.planned} of ${plan.ordered}`
  : `nothing planned of ${plan.ordered}`);

/* ------------------------------------------------------------------------ *
 * The locked revision
 * ------------------------------------------------------------------------ */

/**
 * May this work order still be built to this BOM document? APPROVED, or
 * superseded (OBSOLETE) after approval while the work order carries that very
 * version — an existing work order keeps the revision it was raised on.
 */
export function bomUsable(bom, wo) {
  if (!bom) return { ok: false, reason: 'The BOM attached to this work order no longer exists.' };
  if (wo && wo.bomVersion != null && Number(wo.bomVersion) !== Number(bom.version)) {
    return { ok: false, reason: `The work order records BOM v${wo.bomVersion}, but the attached BOM document is v${bom.version}.` };
  }
  if (bom.status === 'APPROVED') return { ok: true, superseded: false };
  if (bom.status === 'OBSOLETE' && (bom.approval?.approvedAt || bom.supersededBy || bom.activatedAt)) {
    return { ok: true, superseded: true, note: `BOM ${bom.number || bom.code} v${bom.version} has been superseded; this work order stays on v${bom.version} (its revision is locked).` };
  }
  return { ok: false, reason: `BOM ${bom.number || bom.code || ''} v${bom.version} is ${String(bom.status || 'draft').toLowerCase().replace(/_/g, ' ')} — only an approved revision drives material.` };
}

/* ------------------------------------------------------------------------ *
 * Reconciliation
 * ------------------------------------------------------------------------ */

const near = (a, b) => Math.abs(Number(a) - Number(b)) <= EPS;

/**
 * Recomputes every component of a work order from its BOM and compares.
 * Read-only unless `persist` (then the result is stamped on the work order).
 */
export async function reconcileWorkOrder(workOrderId, { actor, persist = false } = {}) {
  const wo = await M('WorkOrder').findById(workOrderId).lean();
  if (!wo) throw notFound('Work order not found');
  const blockers = [];
  const notes = [];
  let lines = [];
  let basis = 'BOM';
  /* Unit conversions the BOM needs and the item master does not have — answerable on screen. */
  let conversions = [];

  const product = await M('Item').findById(wo.item).select('sku name uom').populate('uom', 'code decimals').lean();
  const qtyProblem = quantityProblem(wo.quantity, product?.uom);
  if (qtyProblem) blockers.push(`Work order quantity ${wo.quantity} ${qtyProblem}.`);

  /* The order line cap: the work orders on a line never add up to more than the line. */
  let plan = null;
  if (wo.salesOrder && wo.salesOrderLine) {
    const so = await M('SalesOrder').findById(wo.salesOrder).select('number lines._id lines.quantity lines.description').lean();
    const line = so?.lines?.find((l) => S(l._id) === S(wo.salesOrderLine));
    if (line) {
      plan = await linePlan(so._id, line);
      if (plan.overPlanned > 0) blockers.push(`${so.number}: the work orders on this line add up to more than ordered — ${planText(plan)}.`);
    }
  }

  const bom = wo.bom ? await M('Bom').findById(wo.bom).lean() : null;
  if (!wo.bom) blockers.push('No BOM is attached.');
  const usable = wo.bom ? bomUsable(bom, wo) : { ok: false };
  if (wo.bom && !usable.ok) blockers.push(usable.reason);
  if (usable.note) notes.push(usable.note);
  if (bom && S(bom.item) !== S(wo.item)) blockers.push('The attached BOM is for a different product than this work order.');

  const items = new Map((await M('Item').find({ _id: { $in: (wo.components || []).map((c) => c.item) } }).select('sku name uom').populate('uom', 'code decimals').lean()).map((i) => [S(i._id), i]));
  const label = (id) => { const i = items.get(S(id)); return i ? `${i.sku} ${i.name}` : 'An item'; };

  if (wo.bomCustomised) {
    /* An approved per-order change (maker–checker, logged) replaced the explosion: that change is the basis. */
    basis = 'ORDER_CHANGE';
    const change = await WoBomChange.findOne({ workOrder: wo._id, status: 'APPLIED' }).sort({ decidedAt: -1, updatedAt: -1 }).lean();
    if (!change) {
      blockers.push('The work order is marked as changed for this order, but no applied change is on record.');
    } else {
      notes.push(`Requirement set by an approved change for this order (${change.decidedByName || 'approver'}, ${new Date(change.decidedAt || change.updatedAt).toISOString().slice(0, 10)}): ${change.reason}`);
      const want = new Map();
      for (const a of change.after || []) want.set(S(a.item), q6((want.get(S(a.item)) || 0) + Number(a.requiredQty || 0)));
      const have = new Map();
      for (const c of wo.components || []) have.set(S(c.item), q6((have.get(S(c.item)) || 0) + Number(c.requiredQty || 0)));
      for (const id of new Set([...want.keys(), ...have.keys()])) {
        const expected = want.get(id) ?? 0;
        const stored = have.get(id) ?? 0;
        const ok = near(expected, stored);
        lines.push({ item: id, sku: items.get(id)?.sku, name: items.get(id)?.name, expectedQty: expected, storedQty: stored, diffQty: q6(stored - expected), status: ok ? 'OK' : 'MISMATCH' });
        if (!ok) blockers.push(`${label(id)}: the work order asks for ${stored}, the approved change for this order says ${expected}.`);
      }
    }
  } else if (bom && usable.ok) {
    const exploded = await explodeBom(bom, wo.quantity);
    for (const p of exploded.problems) blockers.push(p.message);
    conversions = exploded.problems.filter((p) => p.code === 'UOM_NO_CONVERSION')
      .map((p) => ({ item: p.itemId, sku: p.sku, name: p.name, from: p.from, to: p.to, bomLine: p.bomLine }));
    for (const n of exploded.notes || []) notes.push(n.message);
    const comps = wo.components || [];
    const byLine = new Map();
    const unmatched = new Set(comps.map((c) => S(c._id)));
    comps.forEach((c, i) => { const k = Number.isInteger(c.bomLine) ? c.bomLine : i; if (!byLine.has(k)) byLine.set(k, c); });
    let legacy = 0;
    for (const l of exploded.lines) {
      const c = byLine.get(l.bomLine);
      const uom = l.stockUom?.code || '';
      const row = {
        componentId: c?._id || null, bomLine: l.bomLine, item: l.item, sku: l.sku, name: l.name,
        bomQty: l.bomQty, bomOutputQty: l.bomOutputQty, bomUom: l.bomUom?.code || uom, stockUom: uom,
        scrapPct: l.scrapPct, woQty: wo.quantity, perUnitQty: l.perUnitQty, netQty: l.netQty, scrapQty: l.scrapQty,
        grossQty: l.grossQty, uomFactor: l.uomFactor, roundingQty: l.roundingQty,
        expectedQty: l.requiredQty ?? null, storedQty: c ? Number(c.requiredQty || 0) : null,
      };
      /* Its own problem (no unit conversion) is already a blocker; the work-order line it maps
         to is accounted for, not reported again as "not on the BOM". */
      if (!l.ok) { if (c) unmatched.delete(S(c._id)); lines.push({ ...row, status: 'NO_CONVERSION' }); continue; }
      if (!c) { lines.push({ ...row, status: 'MISSING' }); blockers.push(`${l.sku} ${l.name}: on BOM v${bom.version} (line ${l.bomLine + 1}) but not on the work order.`); continue; }
      unmatched.delete(S(c._id));
      if (S(c.item) !== l.item) { lines.push({ ...row, status: 'MISMATCH' }); blockers.push(`BOM line ${l.bomLine + 1} is ${l.sku}, but the work order has ${label(c.item)} in its place.`); continue; }
      if (near(c.requiredQty, l.requiredQty)) { lines.push({ ...row, diffQty: 0, status: 'OK' }); continue; }
      /* The old rule only ever differed by its 2-decimal rounding. It ignored units, so where the
         BOM line converts (factor ≠ 1) its 1:1 figure is a unit error, not a rounding — a mismatch. */
      if (c.basis !== 'EXACT_V1' && Number(l.uomFactor) === 1 && near(c.requiredQty, l.legacyRequiredQty)) {
        legacy += 1;
        lines.push({ ...row, diffQty: q6(c.requiredQty - l.requiredQty), status: 'LEGACY_ROUNDING' });
        continue;
      }
      lines.push({ ...row, diffQty: q6(Number(c.requiredQty || 0) - l.requiredQty), status: 'MISMATCH' });
      blockers.push(`${l.sku} ${l.name}: the work order asks for ${c.requiredQty} ${uom}, BOM v${bom.version} × ${wo.quantity} gives ${l.requiredQty} ${uom}.`);
    }
    for (const id of unmatched) {
      const c = comps.find((x) => S(x._id) === id);
      lines.push({ componentId: c._id, item: S(c.item), sku: items.get(S(c.item))?.sku, name: items.get(S(c.item))?.name, expectedQty: 0, storedQty: Number(c.requiredQty || 0), status: 'EXTRA' });
      blockers.push(`${label(c.item)}: on the work order but not on BOM v${bom.version}.`);
    }
    if (legacy) notes.push(`${legacy} line(s) were scaled before exact scaling (rounded to 2 decimals then) and match that rule — left as raised. "Recalculate from BOM" re-scales them exactly while nothing is issued.`);
  }

  const result = {
    ok: blockers.length === 0,
    checkedAt: new Date(),
    basis,
    workOrder: { _id: wo._id, number: wo.number, quantity: wo.quantity, uom: product?.uom?.code || null },
    salesOrder: wo.salesOrder || null,
    bom: bom ? { _id: bom._id, number: bom.number || null, code: bom.code, version: bom.version, status: bom.status, superseded: Boolean(usable.superseded), outputQty: bom.quantity || 1 } : null,
    line: plan ? { ordered: plan.ordered, planned: plan.planned, remaining: plan.remaining, workOrders: plan.workOrders.map((w) => ({ _id: w._id, number: w.number, quantity: w.quantity })) } : null,
    lines,
    blockers,
    notes,
    conversions,
  };

  if (persist) {
    await M('WorkOrder').updateOne({ _id: wo._id }, { $set: { requirementCheck: { ok: result.ok, at: result.checkedAt, by: actor?._id, basis, bomVersion: bom?.version, lines: lines.length, blockers, notes } } });
  }
  return result;
}

/**
 * Re-explodes the work order's own BOM revision onto it. Only while nothing
 * has been issued and no approved per-order change is in force; the before and
 * after of every changed line goes to the audit log.
 */
export async function recalculateFromBom({ workOrderId, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw badRequest('Say why the requirement is being recalculated (at least 5 characters).');
  const WO = M('WorkOrder');
  const wo = await WO.findById(workOrderId);
  if (!wo) throw notFound('Work order not found');
  if (['COMPLETED', 'CLOSED', 'CANCELLED'].includes(wo.status)) throw conflict(`${wo.number} is ${wo.status.toLowerCase()}.`);
  if ((wo.components || []).some((c) => Number(c.issuedQty || 0) > 0)) throw conflict(`Material has already been issued against ${wo.number}; its requirement can only change through an approved change for this order.`);
  if (wo.bomCustomised) throw conflict(`${wo.number} carries an approved change for this order — recalculating from the BOM would discard it.`);
  const bom = wo.bom ? await M('Bom').findById(wo.bom).lean() : null;
  const usable = bomUsable(bom, wo);
  if (!usable.ok) throw conflict(usable.reason);
  const exploded = await explodeBom(bom, wo.quantity);
  if (!exploded.ok) {
    const conv = exploded.problems.filter((p) => p.code === 'UOM_NO_CONVERSION');
    throw conflict(
      conv.length === exploded.problems.length
        ? `Set the unit conversion${conv.length === 1 ? '' : 's'} first: ${conv.map((p) => `${p.sku} (${p.from?.code} → ${p.to?.code})`).join(', ')}.`
        : problemText(exploded),
      { problems: exploded.problems },
    );
  }
  const rows = componentRows(exploded);
  const before = (wo.components || []).map((c) => ({ item: S(c.item), requiredQty: c.requiredQty }));
  const changed = rows.map((r, i) => ({ item: S(r.item), from: before[i]?.item === S(r.item) ? before[i].requiredQty : null, to: r.requiredQty }))
    .filter((d) => d.from == null || !near(d.from, d.to));
  wo.components = rows;
  wo.updatedBy = actor?._id;
  await wo.save();
  const skus = new Map((await M('Item').find({ _id: { $in: rows.map((r) => r.item) } }).select('sku').lean()).map((i) => [S(i._id), i.sku]));
  await recordAudit({
    action: 'UPDATE', module: 'production', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor,
    message: `Requirement recalculated from BOM v${bom.version} × ${wo.quantity} (${why}): ${changed.length ? changed.map((d) => `${skus.get(d.item) || d.item} ${d.from ?? '—'}→${d.to}`).join('; ') : 'no line changed'}`,
  });
  return { changed: changed.length, reconciliation: await reconcileWorkOrder(wo._id, { actor, persist: true }) };
}

/* ------------------------------------------------------------------------ *
 * An item's own unit conversion
 * ------------------------------------------------------------------------ */

/**
 * "1 NOS of this item = 0.35 KG." For a BOM written in a unit no unit table
 * relates to the item's stock unit (pieces against kilos, metres against
 * pieces): a person says it once, it is kept on the item and logged, and every
 * BOM for that item scales with it. Work orders already raised keep their
 * figures; reconciliation shows any that now differ (recalculate while nothing
 * is issued).
 */
export async function setItemUomConversion({ itemId, uom, factor, note, actor }) {
  if (!mongoose.isValidObjectId(String(itemId))) throw notFound('Item not found');
  const item = await M('Item').findById(itemId).select('sku name uom uomConversions').populate('uom', 'code').lean();
  if (!item) throw notFound('Item not found');
  if (!mongoose.isValidObjectId(String(uom))) throw badRequest('Choose the unit the BOM uses.');
  const unit = await M('Uom').findById(uom).select('code').lean();
  if (!unit) throw badRequest('That unit does not exist.');
  if (S(unit._id) === S(item.uom?._id || item.uom)) throw badRequest(`${item.sku} is stocked in ${unit.code} already — no conversion is needed.`);
  let f;
  try { f = exact(factor); } catch { throw badRequest('The factor must be a number.'); }
  if (cmp(f, ZERO) <= 0) throw badRequest('The factor must be greater than zero.');
  if (!fitsDecimals(f, 6)) throw badRequest('Give the factor to at most 6 decimal places.');
  const value = Number(text(f, 6));
  const before = (item.uomConversions || []).find((c) => S(c.uom) === S(unit._id));
  const entry = { uom: unit._id, factor: value, note: String(note || '').slice(0, 300) || undefined, setBy: actor?._id, setByName: actor?.name || actor?.email, setAt: new Date() };
  const rest = (item.uomConversions || []).filter((c) => S(c.uom) !== S(unit._id));
  await M('Item').updateOne({ _id: item._id }, { $set: { uomConversions: [...rest, entry] } });
  const stock = item.uom?.code || 'stock unit';
  await recordAudit({
    action: 'UPDATE', module: 'inventory', entityType: 'Item', entityId: item._id, entityNumber: item.sku, actor,
    message: `Unit conversion: 1 ${unit.code} = ${value} ${stock}${before ? ` (was ${before.factor})` : ''}${entry.note ? ` — ${entry.note}` : ''}`,
  });
  return { item: { _id: item._id, sku: item.sku, name: item.name }, uom: unit.code, stockUom: stock, factor: value, previous: before?.factor ?? null };
}

/* ------------------------------------------------------------------------ *
 * The order's material plan
 * ------------------------------------------------------------------------ */

/** Outstanding quantity of these items on open work orders other than `excludeIds`. */
async function otherDemand(itemIds, excludeIds) {
  if (!itemIds.length) return new Map();
  const rows = await M('WorkOrder').aggregate([
    { $match: { _id: { $nin: excludeIds }, status: { $nin: ['CANCELLED', 'COMPLETED', 'CLOSED'] }, productionStage: { $nin: DONE_STAGES }, 'components.item': { $in: itemIds } } },
    { $unwind: '$components' },
    { $match: { 'components.item': { $in: itemIds } } },
    { $project: { number: 1, item: '$components.item', out: { $max: [0, { $subtract: [{ $ifNull: ['$components.requiredQty', 0] }, { $subtract: [{ $ifNull: ['$components.issuedQty', 0] }, { $ifNull: ['$components.returnedQty', 0] }] }] }] } } },
    { $match: { out: { $gt: 0 } } },
    { $group: { _id: '$item', qty: { $sum: '$out' }, workOrders: { $addToSet: '$number' } } },
  ]);
  return new Map(rows.map((r) => [S(r._id), { qty: q6(r.qty), workOrders: r.workOrders.slice(0, 6), count: r.workOrders.length }]));
}

export async function orderMaterialPlan(orderId) {
  if (!mongoose.isValidObjectId(String(orderId))) throw notFound('Sales order not found');
  const order = await M('SalesOrder').findById(orderId)
    .select('number date customer customerPoNumber deliveryDate status confirmedAt workflowStatus lines')
    .populate('customer', 'code name').populate('lines.item', 'sku name uom').populate('lines.uom', 'code decimals').lean();
  if (!order) throw notFound('Sales order not found');
  const ow = await import('./orderWorkflow.js');

  const allWos = await M('WorkOrder').find({ salesOrder: order._id }).select('_id number salesOrderLine status productionStage bom').lean();
  const live = allWos.filter((w) => w.status !== 'CANCELLED' && w.productionStage !== 'CANCELLED');
  const checks = new Map();
  for (const w of live) {
    /* No BOM yet: nothing to check or reconcile — it is waiting on engineering, not blocked. */
    if (!w.bom) { checks.set(S(w._id), { check: null, recon: null }); continue; }
    const [check, recon] = await Promise.all([
      ow.materialCheck({ workOrderId: w._id, persist: false, withBatches: false }).catch((e) => ({ error: e.message })),
      reconcileWorkOrder(w._id).catch((e) => ({ ok: false, blockers: [e.message], lines: [], notes: [] })),
    ]);
    checks.set(S(w._id), { check, recon });
  }
  const full = await M('WorkOrder').find({ _id: { $in: live.map((w) => w._id) } })
    .select('number quantity producedQty salesOrderLine item bom bomVersion pendingBom productionStage materialStatus status engineeringStatus warehouseSource requiredBy priority materialRequests requirementCheck createdAt')
    .populate('bom', 'number code version status').populate('pendingBom', 'number code version status').populate('warehouseSource', 'code name')
    .sort({ createdAt: 1, _id: 1 }).lean();

  const warnings = [];
  const lines = [];
  for (const line of order.lines || []) {
    const wos = full.filter((w) => S(w.salesOrderLine) === S(line._id));
    const ordered = Number(line.quantity || 0);
    const planned = q6(wos.reduce((s, w) => s + Number(w.quantity || 0), 0));
    const remaining = q6(Math.max(0, ordered - planned));
    const label = `${line.item?.sku || ''} ${line.item?.name || line.description || ''}`.trim();
    if (planned > ordered + EPS) warnings.push({ level: 'error', code: 'OVER_PLANNED', message: `${label}: work orders add up to ${planned}, the order is for ${ordered}.` });
    else if (remaining > 0) warnings.push({ level: 'info', code: 'UNPLANNED', message: `${label}: ${remaining} of ${ordered} is not on a work order yet.` });
    lines.push({
      lineId: line._id, item: line.item ? { _id: line.item._id, sku: line.item.sku, name: line.item.name } : null,
      description: line.description, uom: line.uom?.code || null, ordered, planned, remaining,
      workOrders: wos.map((w) => {
        const { check, recon } = checks.get(S(w._id)) || {};
        const rows = check?.rows || [];
        if (!w.bom) warnings.push({ level: 'info', code: 'AWAITING_BOM', workOrder: w.number, message: `${w.number}: no BOM attached yet${w.pendingBom ? ` — v${w.pendingBom.version} is ${String(w.pendingBom.status || '').toLowerCase().replace(/_/g, ' ')}` : ''}. Its material is planned once an approved BOM is on it.` });
        for (const b of recon?.blockers || []) warnings.push({ level: 'error', code: 'RECONCILIATION', workOrder: w.number, message: `${w.number}: ${b}` });
        if (recon?.bom?.superseded) warnings.push({ level: 'info', code: 'LOCKED_REVISION', workOrder: w.number, message: `${w.number} is locked to BOM v${recon.bom.version}; a newer revision is the standard now.` });
        const short = rows.filter((r) => r.shortageQty > 0);
        if (short.length && !(w.materialRequests || []).length) warnings.push({ level: 'warn', code: 'SHORT_NO_PR', workOrder: w.number, message: `${w.number}: ${short.length} line(s) short and no purchase requisition raised.` });
        return {
          _id: w._id, number: w.number, quantity: w.quantity, producedQty: w.producedQty || 0, stage: w.productionStage, status: w.status,
          materialStatus: check?.workOrder?.materialStatus || w.materialStatus, priority: w.priority, requiredBy: w.requiredBy,
          warehouse: w.warehouseSource ? { code: w.warehouseSource.code, name: w.warehouseSource.name } : null,
          bom: w.bom ? { _id: w.bom._id, number: w.bom.number || w.bom.code, version: w.bom.version, status: w.bom.status, superseded: Boolean(recon?.bom?.superseded) } : null,
          pendingBom: w.pendingBom ? { number: w.pendingBom.number || w.pendingBom.code, version: w.pendingBom.version, status: w.pendingBom.status } : null,
          reconciliation: recon ? { ok: recon.ok, blockers: recon.blockers, notes: recon.notes, basis: recon.basis } : null,
          checkError: check?.error || null,
          summary: check?.summary || null,
          rows: rows.map((r) => ({
            componentId: r.componentId, item: r.item, uom: r.uom, requiredQty: r.requiredQty, netIssuedQty: r.netIssuedQty, outstandingQty: r.outstandingQty,
            excessQty: r.excessQty, freeQty: r.freeQty, onRequestQty: r.onRequestQty, shortageQty: r.shortageQty, status: r.status, isCritical: r.isCritical,
            calc: r.calc || null,
          })),
        };
      }),
    });
  }

  /* One row per item across the order's work orders, with stock pooled once (not once per work order). */
  const byItem = new Map();
  for (const l of lines) for (const w of l.workOrders) {
    const wh = full.find((x) => S(x._id) === S(w._id))?.warehouseSource?._id;
    for (const r of w.rows) {
      const k = S(r.item?._id);
      const e = byItem.get(k) || { item: r.item, uom: r.uom, requiredQty: 0, issuedQty: 0, remainingQty: 0, onRequestQty: 0, shortageByWo: 0, warehouses: new Set(), byWorkOrder: [] };
      e.requiredQty = q6(e.requiredQty + r.requiredQty);
      e.issuedQty = q6(e.issuedQty + r.netIssuedQty);
      e.remainingQty = q6(e.remainingQty + r.outstandingQty);
      e.shortageByWo = q6(e.shortageByWo + r.shortageQty);
      if (wh) e.warehouses.add(S(wh));
      const prev = e.byWorkOrder.find((b) => b.number === w.number);
      if (prev) { prev.requiredQty = q6(prev.requiredQty + r.requiredQty); prev.issuedQty = q6(prev.issuedQty + r.netIssuedQty); prev.remainingQty = q6(prev.remainingQty + r.outstandingQty); prev.shortageQty = q6(prev.shortageQty + r.shortageQty); }
      else { e.byWorkOrder.push({ _id: w._id, number: w.number, quantity: w.quantity, requiredQty: r.requiredQty, issuedQty: r.netIssuedQty, remainingQty: r.outstandingQty, shortageQty: r.shortageQty, onRequestQty: r.onRequestQty }); }
      byItem.set(k, e);
    }
  }
  /* On request is per work order (each one's own requisitions); taken once per work order, not per BOM line. */
  for (const e of byItem.values()) e.onRequestQty = q6(e.byWorkOrder.reduce((s, b) => s + Number(b.onRequestQty || 0), 0));
  const other = await otherDemand([...byItem.keys()].map((k) => new mongoose.Types.ObjectId(k)), live.map((w) => w._id));
  const items = [];
  for (const [k, e] of byItem) {
    let free = 0;
    const whs = [...e.warehouses];
    if (whs.length) for (const wh of whs) free = q6(free + (await availableQty(k, wh)).free);
    else free = (await availableQty(k)).free;
    const shortage = q6(Math.max(0, e.remainingQty - Math.max(0, free) - e.onRequestQty));
    const competing = shortage > e.shortageByWo + EPS;
    const elsewhere = other.get(k) || null;
    if (competing) warnings.push({ level: 'warn', code: 'COMPETING_DEMAND', message: `${e.item?.sku}: each work order alone is covered, together they are ${shortage} ${e.uom || ''} short — the same free stock is counted by each.` });
    items.push({
      item: e.item, uom: e.uom, requiredQty: e.requiredQty, issuedQty: e.issuedQty, remainingQty: e.remainingQty,
      freeQty: q6(Math.max(0, free)), onRequestQty: e.onRequestQty, shortageQty: shortage, shortageByWorkOrders: e.shortageByWo,
      competing, otherOpenDemand: elsewhere, byWorkOrder: e.byWorkOrder,
      status: e.remainingQty <= EPS ? 'ISSUED' : shortage > 0 ? 'SHORTAGE' : e.onRequestQty > 0 && e.remainingQty > free ? 'ON_ORDER' : 'AVAILABLE',
    });
  }
  items.sort((a, b) => (b.shortageQty > 0) - (a.shortageQty > 0) || String(a.item?.sku).localeCompare(String(b.item?.sku)));

  const wosFlat = lines.flatMap((l) => l.workOrders);
  return {
    order: { _id: order._id, number: order.number, date: order.date, customer: order.customer, customerPoNumber: order.customerPoNumber, deliveryDate: order.deliveryDate, status: order.status },
    summary: {
      lines: lines.length,
      linesFullyPlanned: lines.filter((l) => l.remaining <= EPS && l.planned > 0).length,
      workOrders: wosFlat.length,
      reconciled: wosFlat.filter((w) => w.reconciliation?.ok).length,
      blocked: wosFlat.filter((w) => w.reconciliation && !w.reconciliation.ok).length,
      items: items.length,
      itemsShort: items.filter((i) => i.shortageQty > 0).length,
      itemsIssued: items.filter((i) => i.status === 'ISSUED').length,
    },
    lines,
    items,
    warnings,
    cancelledWorkOrders: allWos.filter((w) => !live.includes(w)).map((w) => ({ _id: w._id, number: w.number })),
  };
}

export default { linePlan, planText, bomUsable, reconcileWorkOrder, recalculateFromBom, orderMaterialPlan, setItemUomConversion };
