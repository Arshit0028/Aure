import mongoose from 'mongoose';
import { withTransaction } from '../../config/db.js';
import { recordAudit } from '../audit.js';
import { splitTotals } from '../purchaseTax.js';
import { positionOf, reconcilePurchaseOrder } from './poPosition.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';

/**
 * Purchase order amendments — after approval, including after part or all of the goods are in.
 *
 * Who: only the management users explicitly authorised in Setup › Approval configuration
 * (approvalConfig.amendmentAuthority, re-checked on every call). Purchase, Finance and everyone
 * else read the history; they cannot amend unless they are on that list.
 *
 * What may change, per line: the quantity, the rate, the discount, the GST rate; and the
 * expected date. Never the supplier, the items or anything already posted:
 *
 *   quantity   not below what is already received, in process (at the gate, in QC, waiting to
 *              post), closed (short-closed / cancelled) or billed. A reduction gives the
 *              requisition quantity back to the requisitions it was ordered for.
 *   price      (rate, discount, GST) applies to quantity still to come. A line with nothing yet
 *              received, in process, closed or billed is re-priced in place. A line with some of
 *              that keeps it at the price it was received at, and the rest moves to a new line
 *              at the new price — so stock already valued, bills already posted and payments
 *              made never change. A difference on the supplier's invoice for goods already
 *              received is settled on the bill (accounts accepts it with a reason), not here.
 *
 * How it is kept: the PO keeps its number and _id (its GRNs, bills and payments stay linked) and
 * its revision goes up by one. Each amendment is written once as a PurchaseOrderAmendment with
 * the order before and after, line by line, and the money difference; the first amendment's
 * "before" is the original. Nothing in the stock ledger or the books is written by an amendment.
 *
 * Safety: the caller sends the revision it saw (a newer amendment is refused, not overwritten);
 * a request key makes a retried submit return the same amendment; the PO update, the amendment
 * record and the requisition release are one transaction; a pending cancel-remaining request on
 * the PO must be decided first.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const same = (a, b, eps = 1e-9) => Math.abs(Number(a || 0) - Number(b || 0)) <= eps;
const txt = (v, n = 1000) => String(v ?? '').trim().slice(0, n);
const AMENDABLE = ['APPROVED', 'PARTIAL', 'COMPLETED'];

/* ------------------------------------------------------------------------ *
 * Pure planning (tested in test/procurement/poAmendment.test.js)
 * ------------------------------------------------------------------------ */

const netRate = (l) => Number(l.rate || 0) * (1 - Number(l.discountPct || 0) / 100);

/** The order's figures as a snapshot (what the amendment record keeps for "before" and "after"). */
export function snapshotOf(po, lines = po.lines, totals = po) {
  return {
    revision: Number(po.revision || 0),
    lines: (lines || []).map((l) => ({
      line: l._id || undefined, item: l.item?._id || l.item, sku: l.item?.sku || l.sku, name: l.item?.name || l.description || l.name,
      quantity: r3(l.quantity), rate: Number(l.rate || 0), discountPct: Number(l.discountPct || 0), taxRate: Number(l.taxRate || 0),
      taxableValue: r2(l.taxableValue ?? Number(l.quantity || 0) * netRate(l)), taxAmount: r2(l.taxAmount), cgstAmount: r2(l.cgstAmount), sgstAmount: r2(l.sgstAmount), igstAmount: r2(l.igstAmount),
      lineTotal: r2(l.lineTotal), receivedQty: r3(l.receivedQty), cancelledQty: r3(l.cancelledQty),
    })),
    subTotal: r2(totals.subTotal), discountTotal: r2(totals.discountTotal), taxTotal: r2(totals.taxTotal),
    cgstTotal: r2(totals.cgstTotal), sgstTotal: r2(totals.sgstTotal), igstTotal: r2(totals.igstTotal),
    freight: r2(po.freight), otherCharges: r2(po.otherCharges), roundOff: r2(totals.roundOff), grandTotal: r2(totals.grandTotal),
    expectedDate: po.expectedDate || null,
  };
}

/** What a line already has against it: received, in process, closed, billed. Its quantity cannot go below this. */
export function committedOf(line, pos) {
  const accepted = Number(pos?.accepted || 0);
  const inProcess = Number(pos?.inProcess || 0);
  const shortClosed = Number(pos?.shortClosed || 0);
  const billed = Number(pos?.billed || 0);
  const floor = r3(Math.max(accepted + inProcess + shortClosed, Number(line.receivedQty || 0) + Number(line.cancelledQty || 0), billed));
  return { accepted: r3(accepted), inProcess: r3(inProcess), shortClosed: r3(Math.max(shortClosed, Number(line.cancelledQty || 0))), billed: r3(billed), floor };
}

/** Splits a line's requisition allocations: the first `keep` units stay, the rest move (released units stay put). */
export function splitAllocations(allocations = [], keep) {
  let left = r3(keep);
  const stay = [];
  const move = [];
  for (const a of allocations) {
    const active = r3(Number(a.quantity || 0) - Number(a.releasedQty || 0));
    const here = r3(Math.max(0, Math.min(active, left)));
    left = r3(left - here);
    const there = r3(active - here);
    stay.push({ ...a, quantity: r3(Number(a.releasedQty || 0) + here) });
    if (there > 0) move.push({ materialRequest: a.materialRequest, materialRequestNumber: a.materialRequestNumber, materialRequestLine: a.materialRequestLine, quantity: there, releasedQty: 0 });
  }
  return { stay, move };
}

/** Requisition quantity a line holds beyond its own quantity — given back to the requisitions. */
export const excessAllocated = (line) => r3(Math.max(0, (line.allocations || []).reduce((t, a) => t + Number(a.quantity || 0) - Number(a.releasedQty || 0), 0) - Number(line.quantity || 0)));

function num(v, { label, min, max, places }) {
  if (v === undefined || v === null || v === '') return { value: undefined };
  const n = Number(v);
  if (!Number.isFinite(n)) return { problem: `${label}: give a number.` };
  if (min !== undefined && n < min) return { problem: `${label}: at least ${min}.` };
  if (max !== undefined && n > max) return { problem: `${label}: at most ${max}.` };
  return { value: places === 3 ? r3(n) : Math.round(n * 10 ** (places ?? 4)) / 10 ** (places ?? 4) };
}

/**
 * Plans an amendment without touching anything.
 *   po        the PO (lines with _id, item, quantity, rate, discountPct, taxRate, receivedQty, cancelledQty, allocations…)
 *   position  computePosition(...) for it (per line: accepted, inProcess, shortClosed, billed)
 *   changes   [{ line, quantity?, rate?, discountPct?, taxRate? }]
 * Returns { problems, lines, totals, lineChanges, impact, expectedDate, before, after }.
 */
export function planAmendment({ po, position, changes = [], expectedDate, reason, actorId }) {
  const problems = [];
  if (!AMENDABLE.includes(po.status)) problems.push(`${po.number} is ${String(po.status || '').toLowerCase().replace(/_/g, ' ')} — only an approved purchase order (open, part-received or received) can be amended.`);
  if (txt(reason).length < 10) problems.push('Give the reason for the amendment (at least 10 characters) — it stays on the order, in the history Finance sees and in the audit log.');
  if (!Array.isArray(changes)) return { problems: [...problems, 'Send the changes as a list of lines.'] };
  const posOf = new Map((position?.lines || []).map((l) => [S(l._id), l]));
  const byLine = new Map();
  for (const c of changes) {
    const k = S(c?.line);
    if (!(po.lines || []).some((l) => S(l._id) === k)) { problems.push('A changed line is not on this purchase order — reload it.'); continue; }
    if (byLine.has(k)) { problems.push('A line appears twice in the changes.'); continue; }
    byLine.set(k, c);
  }

  const out = [];
  const lineChanges = [];
  for (const l of po.lines || []) {
    const c = byLine.get(S(l._id));
    const label = l.item?.sku ? `${l.item.sku}${l.item.name ? ` ${l.item.name}` : ''}` : (l.description || 'A line');
    if (!c) { out.push({ ...l, allocations: (l.allocations || []).map((a) => ({ ...a })) }); continue; }
    const q = num(c.quantity, { label: `${label} quantity`, min: 0, max: 1e9, places: 3 });
    const r = num(c.rate, { label: `${label} rate`, min: 0.0001, max: 1e12, places: 4 });
    const d = num(c.discountPct, { label: `${label} discount`, min: 0, max: 100, places: 4 });
    const t = num(c.taxRate, { label: `${label} GST rate`, min: 0, max: 40, places: 4 });
    for (const x of [q, r, d, t]) if (x.problem) problems.push(x.problem);
    const oldQ = r3(l.quantity);
    const nq = q.value ?? oldQ;
    const nr = r.value ?? Number(l.rate || 0);
    const nd = d.value ?? Number(l.discountPct || 0);
    const nt = t.value ?? Number(l.taxRate || 0);
    const priceChanged = !same(nr, l.rate) || !same(nd, l.discountPct || 0) || !same(nt, l.taxRate || 0);
    const qtyChanged = !same(nq, oldQ, 1e-6);
    if (!priceChanged && !qtyChanged) { out.push({ ...l, allocations: (l.allocations || []).map((a) => ({ ...a })) }); continue; }
    const cm = committedOf(l, posOf.get(S(l._id)));
    const why = [cm.accepted && `${cm.accepted} received`, cm.inProcess && `${cm.inProcess} at the gate / in QC / to post`, cm.shortClosed && `${cm.shortClosed} closed`, cm.billed && `${cm.billed} billed`].filter(Boolean).join(', ');
    if (nq < cm.floor - 1e-6) { problems.push(`${label}: the quantity cannot go below ${cm.floor} (${why}).`); continue; }
    const taxBits = !same(nt, l.taxRate || 0) ? { taxSource: 'OVERRIDE', taxOverrideReason: txt(reason, 300), taxOverrideBy: actorId } : {};

    if (!priceChanged || cm.floor <= 0) {
      /* Quantity only, or nothing yet against the line: changed in place. */
      out.push({ ...l, quantity: nq, rate: nr, discountPct: nd, taxRate: nt, ...taxBits, allocations: (l.allocations || []).map((a) => ({ ...a })), _changed: true });
      lineChanges.push({ line: l._id, item: l.item?._id || l.item, sku: l.item?.sku, name: l.item?.name || l.description, kind: 'CHANGED', from: l, toQty: nq, toRate: nr, toDisc: nd, toTax: nt });
      continue;
    }
    /* Price change on a line with goods against it: what is received / in process / closed stays at the old price. */
    const rest = r3(nq - cm.floor);
    if (!(rest > 0)) {
      problems.push(`${label}: all ${oldQ} are received, in process, closed or billed (${why}), so a new price would apply to nothing. A difference on the supplier's invoice is settled on the bill — accounts accepts it there with a reason.`);
      continue;
    }
    const { stay, move } = splitAllocations(l.allocations || [], cm.floor);
    const kept = { ...l, quantity: cm.floor, allocations: stay, _changed: true };
    const added = {
      _new: true, item: l.item?._id || l.item, description: l.description, uom: l.uom, warehouse: l.warehouse, requiredBy: l.requiredBy,
      hsnSac: l.hsnSac, tax: l.tax, itemTaxRate: l.itemTaxRate, taxSource: l.taxSource, taxOverrideReason: l.taxOverrideReason, taxOverrideBy: l.taxOverrideBy,
      quantity: rest, rate: nr, discountPct: nd, taxRate: nt, ...taxBits, receivedQty: 0, billedQty: 0, cancelledQty: 0,
      materialRequestLine: l.materialRequestLine, allocations: move, remarks: `Split from the line at ${l.rate}${l.discountPct ? ` less ${l.discountPct}%` : ''} — new price from amendment`, _changed: true,
      _itemRef: l.item,
    };
    out.push(kept, added);
    lineChanges.push({ line: l._id, item: l.item?._id || l.item, sku: l.item?.sku, name: l.item?.name || l.description, kind: 'SPLIT', from: l, toQty: cm.floor, toRate: Number(l.rate || 0), toDisc: Number(l.discountPct || 0), toTax: Number(l.taxRate || 0),
      note: `${cm.floor} stay at the old price (${why}); ${rest} move to a new line at the new price.` });
    lineChanges.push({ line: null, item: l.item?._id || l.item, sku: l.item?.sku, name: l.item?.name || l.description, kind: 'ADDED_BY_SPLIT', from: null, toQty: rest, toRate: nr, toDisc: nd, toTax: nt, _added: added });
  }

  let newDate;
  if (expectedDate !== undefined && expectedDate !== null && expectedDate !== '') {
    const dt = new Date(expectedDate);
    if (Number.isNaN(dt.getTime())) problems.push('The expected date is not a date.');
    else if (!po.expectedDate || new Date(po.expectedDate).toISOString().slice(0, 10) !== dt.toISOString().slice(0, 10)) newDate = dt;
  }
  if (!lineChanges.length && !newDate && !problems.length) problems.push('Nothing is different from the order as it stands.');
  if (!out.some((l) => Number(l.quantity || 0) > 0)) problems.push('At least one line must keep a quantity — to stop the whole order, cancel what is still to come instead.');
  if (problems.length) return { problems };

  /* Money: the same arithmetic as the PO was priced with (Item Master tax, split by the PO's supply type). */
  const priced = splitTotals(out.map((l) => ({ ...l, quantity: Number(l.quantity || 0), rate: Number(l.rate || 0), discountPct: Number(l.discountPct || 0), taxRate: Number(l.taxRate || 0) })), po.supplyType, { freight: po.freight, otherCharges: po.otherCharges });
  const legacy = !po.supplyType; // a PO from before the GST split: no CGST/SGST/IGST recorded
  const lines = priced.lines.map((l) => (legacy ? { ...l, cgstAmount: 0, sgstAmount: 0, igstAmount: 0 } : l));
  const totals = { subTotal: priced.subTotal, discountTotal: priced.discountTotal, taxTotal: priced.taxTotal, roundOff: priced.roundOff, grandTotal: priced.grandTotal,
    cgstTotal: legacy ? 0 : priced.cgstTotal, sgstTotal: legacy ? 0 : priced.sgstTotal, igstTotal: legacy ? 0 : priced.igstTotal };

  const before = snapshotOf(po);
  const after = snapshotOf({ ...po, revision: Number(po.revision || 0) + 1, expectedDate: newDate || po.expectedDate }, lines, totals);
  const pricedOf = (l) => lines[out.indexOf(l)];
  const changesOut = lineChanges.map((c) => {
    const fromL = c.from;
    const toL = c.kind === 'ADDED_BY_SPLIT' ? pricedOf(c._added) : pricedOf(out.find((x) => S(x._id) === S(c.line)));
    const pairOf = (f, t) => ({ from: f, to: t });
    return {
      line: c.line || undefined, item: c.item, sku: c.sku, name: c.name, kind: c.kind,
      quantity: pairOf(fromL ? r3(fromL.quantity) : null, r3(toL.quantity)),
      rate: pairOf(fromL ? Number(fromL.rate || 0) : null, Number(toL.rate || 0)),
      discountPct: pairOf(fromL ? Number(fromL.discountPct || 0) : null, Number(toL.discountPct || 0)),
      taxRate: pairOf(fromL ? Number(fromL.taxRate || 0) : null, Number(toL.taxRate || 0)),
      taxAmount: pairOf(fromL ? r2(fromL.taxAmount) : null, r2(toL.taxAmount)),
      lineTotal: pairOf(fromL ? r2(fromL.lineTotal) : null, r2(toL.lineTotal)),
      difference: r2(Number(toL.lineTotal || 0) - Number(fromL?.lineTotal || 0)),
      note: c.note,
    };
  });
  const openValue = (ls) => r2(ls.reduce((t, l) => {
    const p = posOf.get(S(l._id));
    const left = Math.max(0, Number(l.quantity || 0) - Number(p?.accepted || 0) - Math.max(Number(p?.shortClosed || 0), Number(l.cancelledQty || 0)));
    return t + left * netRate(l) * (1 + Number(l.taxRate || 0) / 100);
  }, 0));
  const impact = {
    subTotal: r2(totals.subTotal - before.subTotal), taxTotal: r2(totals.taxTotal - before.taxTotal),
    cgstTotal: r2(totals.cgstTotal - before.cgstTotal), sgstTotal: r2(totals.sgstTotal - before.sgstTotal), igstTotal: r2(totals.igstTotal - before.igstTotal),
    grandTotal: r2(totals.grandTotal - before.grandTotal),
    percent: before.grandTotal ? r2(((totals.grandTotal - before.grandTotal) / before.grandTotal) * 100) : null,
    openValueBefore: openValue(po.lines || []), openValueAfter: openValue(lines),
  };
  return { problems: [], lines, totals, lineChanges: changesOut, impact, expectedDate: newDate, before, after };
}

/* ------------------------------------------------------------------------ *
 * Applying
 * ------------------------------------------------------------------------ */

async function authorise(actor) {
  const { amendmentAuthority } = await import('../approvalConfig.js');
  const a = await amendmentAuthority(actor);
  if (!a.authorised) throw forbidden(a.reason);
  return a;
}

function positionSummary(po, position, facts) {
  const fin = position.totals?.finance || {};
  return {
    receiptStatus: po.receiptStatus, billingStatus: po.billingStatus,
    accepted: r3(position.lines.reduce((t, l) => t + l.accepted, 0)), inProcess: r3(position.lines.reduce((t, l) => t + l.inProcess, 0)),
    billed: r3(position.lines.reduce((t, l) => t + l.billed, 0)), billedTotal: r2(fin.billedTotal), paid: r2(fin.paid), payable: r2(fin.payable),
    grns: (facts.grns || []).filter((g) => g.status !== 'CANCELLED').map((g) => ({ grn: g._id, number: g.number, status: g.status })),
    bills: (facts.bills || []).filter((b) => b.status !== 'CANCELLED').map((b) => ({ bill: b._id, number: b.number, status: b.status })),
  };
}

const view = (plan) => ({ before: plan.before, after: plan.after, lineChanges: plan.lineChanges, impact: plan.impact, expectedDate: plan.expectedDate || null });

/** What the amendment would do (nothing is saved). Same checks as the real thing, authority included. */
export async function previewAmendment({ id, changes, expectedDate, reason, actor }) {
  await authorise(actor);
  const { po, position } = await positionOf(id);
  const pending = await M('PoCancelRequest')?.findOne({ purchaseOrder: po._id, status: 'PENDING' }).select('number').lean();
  const plan = planAmendment({ po, position, changes, expectedDate, reason: reason || 'preview only — reason checked on save', actorId: actor?._id });
  if (plan.problems.length) throw badRequest(plan.problems.join(' '), { code: 'AMENDMENT_INVALID', problems: plan.problems });
  return { purchaseOrder: { _id: po._id, number: po.number, revision: po.revision || 0, status: po.status }, ...view(plan), warnings: pending ? [`${pending.number} (cancel remaining quantity) is waiting for a decision — it has to be decided before the amendment is saved.`] : [] };
}

export async function amendPurchaseOrder({ id, baseRevision, changes, expectedDate, reason, requestKey, actor }) {
  const authority = await authorise(actor);
  if (!mongoose.isValidObjectId(S(id))) throw notFound('Purchase order not found.');
  const key = requestKey ? txt(requestKey, 80) : null;
  if (key) {
    const done = await M('PurchaseOrderAmendment').findOne({ purchaseOrder: id, requestKey: key }).lean();
    if (done) return { amendment: done, duplicate: true };
  }
  if (baseRevision === undefined || baseRevision === null || !Number.isInteger(Number(baseRevision))) throw badRequest('Send the revision you are amending (baseRevision) — it guards against two people amending at once.');
  const { po, position, facts } = await positionOf(id);
  if (Number(po.revision || 0) !== Number(baseRevision)) throw conflict(`${po.number} has been amended since you opened it (now revision ${po.revision || 0}) — reload and amend the current order.`, { code: 'STALE_REVISION' });
  const pending = await M('PoCancelRequest')?.findOne({ purchaseOrder: po._id, status: 'PENDING' }).select('number').lean();
  if (pending) throw conflict(`${pending.number} (cancel remaining quantity on ${po.number}) is waiting for a decision — decide it first, then amend.`);
  const plan = planAmendment({ po, position, changes, expectedDate, reason, actorId: actor?._id });
  if (plan.problems.length) throw badRequest(plan.problems.join(' '), { code: 'AMENDMENT_INVALID', problems: plan.problems });

  const { releaseLineToRequisitions } = await import('../purchaseOrders.js');
  const revision = Number(po.revision || 0) + 1;
  const label = `${po.number}-A${revision}`;
  const why = txt(reason, 1000);

  const amendment = await withTransaction(async (session) => {
    const doc = await M('PurchaseOrder').findById(po._id).session(session);
    if (!doc) throw notFound('Purchase order not found.');
    if (Number(doc.revision || 0) !== Number(baseRevision)) throw conflict(`${po.number} has just been amended by someone else — reload.`, { code: 'STALE_REVISION' });
    if (!AMENDABLE.includes(doc.status)) throw conflict(`${po.number} is ${doc.status.toLowerCase()} — it can no longer be amended.`);

    /* Lines: existing ones updated in place (same _id, so GRNs and bills still point at them), split lines appended. */
    const FIELDS = ['quantity', 'rate', 'discountPct', 'taxRate', 'taxableValue', 'taxAmount', 'cgstAmount', 'sgstAmount', 'igstAmount', 'lineTotal', 'taxSource', 'taxOverrideReason', 'taxOverrideBy'];
    const added = [];
    for (const l of plan.lines) {
      if (l._new) {
        const { _new, _changed, _itemRef, ...fresh } = l; // eslint-disable-line no-unused-vars
        doc.lines.push(fresh);
        added.push(doc.lines[doc.lines.length - 1]);
        continue;
      }
      const sub = doc.lines.id(l._id);
      if (!sub) throw conflict('A line of this order changed while it was being amended — reload.');
      if (!l._changed) continue;
      for (const f of FIELDS) if (l[f] !== undefined) sub.set(f, l[f]);
      sub.set('allocations', (l.allocations || []).map((a) => ({ materialRequest: a.materialRequest, materialRequestNumber: a.materialRequestNumber, materialRequestLine: a.materialRequestLine, quantity: a.quantity, releasedQty: a.releasedQty || 0 })));
    }
    /* Requisition quantity a line no longer orders goes back to its requisitions (latest allocation first). */
    const released = [];
    for (const sub of doc.lines) {
      const extra = excessAllocated(sub);
      if (extra > 0) released.push(...await releaseLineToRequisitions(doc, sub, extra, session));
    }
    Object.assign(doc, plan.totals);
    if (plan.expectedDate) doc.expectedDate = plan.expectedDate;
    doc.revision = revision;
    doc.amendedAt = new Date();
    doc.amendedBy = actor?._id;
    doc.updatedBy = actor?._id;
    await doc.save({ session });

    /* New line ids, so the history points at the line the new price is on. */
    let addedIx = 0;
    const lineChanges = plan.lineChanges.map((c) => (c.kind === 'ADDED_BY_SPLIT' ? { ...c, newLine: added[addedIx++]?._id } : c));
    const [rec] = await M('PurchaseOrderAmendment').create([{
      purchaseOrder: doc._id, poNumber: doc.number, supplier: doc.supplier, plant: doc.plant || undefined, revision, label, reason: why, requestKey: key || undefined,
      before: plan.before, after: { ...plan.after, lines: (() => { let k = 0; return plan.after.lines.map((l) => ({ ...l, line: l.line || added[k++]?._id })); })() },
      lineChanges, impact: plan.impact,
      expectedDate: plan.expectedDate ? { from: po.expectedDate || null, to: plan.expectedDate } : undefined,
      released: released.map((x) => ({ materialRequest: x.materialRequest, materialRequestNumber: x.materialRequestNumber, quantity: x.quantity })),
      position: positionSummary(po, position, facts),
      amendedBy: actor._id, amendedByName: actor.name, approvedBy: actor._id, approvedByName: actor.name,
      authority: authority.separatelyAuthorised ? 'Separately authorised (Setup › Approval configuration)' : 'Management — authorised in Setup › Approval configuration',
      createdBy: actor._id,
    }], { session });

    const d = plan.impact.grandTotal;
    await recordAudit({
      action: 'AMEND', module: 'purchase', entityType: 'PurchaseOrder', entityId: doc._id, entityNumber: label, actor,
      before: { revision: revision - 1, grandTotal: plan.before.grandTotal, taxTotal: plan.before.taxTotal },
      after: { revision, grandTotal: plan.after.grandTotal, taxTotal: plan.after.taxTotal },
      changes: lineChanges.map((c) => ({ field: `${c.sku || c.name} (${c.kind.toLowerCase().replace(/_/g, ' ')})`, from: `${c.quantity.from ?? '—'} @ ${c.rate.from ?? '—'} GST ${c.taxRate.from ?? '—'}%`, to: `${c.quantity.to} @ ${c.rate.to} GST ${c.taxRate.to}%` })),
      message: `Amendment A${revision}: total ${plan.before.grandTotal} → ${plan.after.grandTotal} (${d >= 0 ? '+' : ''}${d}). ${lineChanges.length} line change(s)${released.length ? `; ${released.map((x) => `${x.quantity} back to ${x.materialRequestNumber}`).join(', ')}` : ''}. Reason: ${why}`,
    }, session);
    return rec.toObject();
  });

  /* Receipt and order status follow the new quantities (e.g. reduced to what was received → completed). */
  await reconcilePurchaseOrder(po._id).catch((err) => console.error(`[po-amendment] reconcile ${po.number}: ${err.message}`));
  const { announceAsync } = await import('../notificationCentre.js');
  const fresh = await M('PurchaseOrder').findById(po._id).select('number supplier createdBy grandTotal revision').populate('supplier', 'name').lean();
  const { AppSetting } = await import('../../models/index.js');
  const authorised = ((await AppSetting.findOne({ key: 'po.amendment.authorisers' }).select('users').lean())?.users || []).map(String);
  announceAsync('PurchaseOrder.amended', { ...fresh, amendment }, { actor, comment: why, authorised });
  return { amendment, duplicate: false };
}

/* ------------------------------------------------------------------------ *
 * History — what Finance reads
 * ------------------------------------------------------------------------ */

/** The PO's documents with money in them, live: GRNs, vendor bills, payments, journal entries. */
async function linkedDocuments(po) {
  const grns = await M('Grn').find({ purchaseOrder: po._id }).select('number date status postedAt lines.purchaseOrderLine lines.acceptedQty lines.receivedQty lines.rate').sort({ date: 1 }).lean();
  const bills = M('VendorBill') ? await M('VendorBill').find({ purchaseOrder: po._id }).select('number supplierBillNo date status grandTotal amountPaid outstanding journalEntry match.status match.adjustment').sort({ date: 1 }).lean() : [];
  const payments = bills.length && M('SupplierPayment') ? await M('SupplierPayment').find({ 'allocations.bill': { $in: bills.map((b) => b._id) } }).select('number date status amount allocations referenceNo mode journalEntry').sort({ date: 1 }).lean() : [];
  const jeIds = [...bills.map((b) => b.journalEntry), ...payments.map((p) => p.journalEntry)].filter(Boolean);
  const journals = jeIds.length && M('JournalEntry') ? await M('JournalEntry').find({ _id: { $in: jeIds } }).select('number date type status totalDebit referenceType referenceNumber').lean() : [];
  const jeOf = new Map(journals.map((j) => [S(j._id), j]));
  const billIds = new Set(bills.map((b) => S(b._id)));
  return {
    grns: grns.map((g) => ({ _id: g._id, number: g.number, date: g.date, status: g.status, postedAt: g.postedAt || null,
      value: r2((g.lines || []).reduce((t, l) => t + Number(l.acceptedQty ?? l.receivedQty ?? 0) * Number(l.rate || 0), 0)),
      lines: (g.lines || []).map((l) => ({ purchaseOrderLine: l.purchaseOrderLine, qty: r3(l.acceptedQty ?? l.receivedQty), rate: Number(l.rate || 0) })) })),
    bills: bills.map((b) => ({ _id: b._id, number: b.number, supplierBillNo: b.supplierBillNo, date: b.date, status: b.status, total: r2(b.grandTotal), paid: r2(b.amountPaid), outstanding: r2(b.outstanding),
      match: b.match?.status || null, acceptedDifference: r2(b.match?.adjustment), journal: b.journalEntry ? { _id: b.journalEntry, number: jeOf.get(S(b.journalEntry))?.number || null } : null })),
    payments: payments.map((p) => ({ _id: p._id, number: p.number, date: p.date, status: p.status, mode: p.mode, referenceNo: p.referenceNo, amount: r2(p.amount),
      againstThisOrder: r2((p.allocations || []).filter((a) => billIds.has(S(a.bill))).reduce((t, a) => t + Number(a.amount || 0), 0)),
      journal: p.journalEntry ? { _id: p.journalEntry, number: jeOf.get(S(p.journalEntry))?.number || null } : null })),
    journals: journals.map((j) => ({ _id: j._id, number: j.number, date: j.date, type: j.type, status: j.status, amount: r2(j.totalDebit), for: `${j.referenceType || ''} ${j.referenceNumber || ''}`.trim() })),
  };
}

export async function amendmentHistory(id) {
  const { po, position } = await positionOf(id);
  const amendments = await M('PurchaseOrderAmendment').find({ purchaseOrder: po._id }).sort({ revision: 1 }).lean();
  const current = snapshotOf(po);
  return {
    purchaseOrder: { _id: po._id, number: po.number, supplier: po.supplier, status: po.status, revision: po.revision || 0, receiptStatus: po.receiptStatus, billingStatus: po.billingStatus, amendedAt: po.amendedAt || null },
    original: amendments.length ? amendments[0].before : current,
    current,
    amendments,
    totalChange: amendments.length ? r2(current.grandTotal - amendments[0].before.grandTotal) : 0,
    finance: position.totals?.finance || null,
    links: await linkedDocuments(po),
  };
}

/** Every amendment, newest first — Finance › PO amendments. */
export async function listAmendments({ supplier, from, to, q, limit = 100 } = {}) {
  const filter = {};
  if (supplier && mongoose.isValidObjectId(S(supplier))) filter.supplier = supplier;
  if (from || to) {
    filter.at = {};
    if (from && !Number.isNaN(Date.parse(from))) filter.at.$gte = new Date(from);
    if (to && !Number.isNaN(Date.parse(to))) filter.at.$lte = new Date(`${String(to).slice(0, 10)}T23:59:59.999Z`);
  }
  if (q) filter.$or = [{ poNumber: new RegExp(String(q).slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }, { label: new RegExp(String(q).slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }];
  const rows = await M('PurchaseOrderAmendment').find(filter).select('purchaseOrder poNumber label revision supplier reason impact before.grandTotal after.grandTotal lineChanges.kind position.receiptStatus position.billingStatus position.billed amendedByName approvedByName at')
    .populate('supplier', 'name code').sort({ at: -1 }).limit(Math.min(Number(limit) || 100, 500)).lean();
  return rows.map((r) => ({
    _id: r._id, purchaseOrder: r.purchaseOrder, poNumber: r.poNumber, label: r.label, revision: r.revision, supplier: r.supplier, reason: r.reason,
    before: r.before?.grandTotal, after: r.after?.grandTotal, difference: r.impact?.grandTotal, percent: r.impact?.percent, taxDifference: r.impact?.taxTotal,
    lines: (r.lineChanges || []).filter((c) => c.kind !== 'ADDED_BY_SPLIT').length, receiptStatus: r.position?.receiptStatus, billingStatus: r.position?.billingStatus,
    amendedBy: r.amendedByName, approvedBy: r.approvedByName, at: r.at,
  }));
}

export default { planAmendment, snapshotOf, committedOf, splitAllocations, excessAllocated, previewAmendment, amendPurchaseOrder, amendmentHistory, listAmendments };
