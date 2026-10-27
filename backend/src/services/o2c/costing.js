import mongoose from 'mongoose';
import { ensureLifecycle, pushHistory, tell, withOrderLock } from './lifecycle.js';
import { getPolicy } from './policy.js';
import { recordAudit } from '../audit.js';
import { lineValueOf } from '../salesTotals.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';

/**
 * Costing and margin to management — O2C-301 … O2C-306.
 *
 *   preview   the order's cost, line by line, from its work orders (the costing desk's finalised
 *             cost sheet, or the BOM at item rates where the policy allows), its value before GST,
 *             margin and margin %, and what still stands in the way of submitting it
 *   submit    costing (costing.update) puts the figures to management — a numbered round, frozen
 *   decide    management (approvals.approve), never the person who submitted: APPROVE, or REJECT
 *             with the next step — COST_OPTIMISATION (back to drawings, BOM and costing) or
 *             CUSTOMER_REVISION (Sales renegotiates and amends the order, then design reviews again)
 *
 * A round is approved only on the figures that were submitted: if the BOM, drawing or cost of any
 * work order moved since, the approval is refused and the round is rejected for resubmission.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const nameOf = (u) => u?.name || u?.email || null;
const pct = (num, den) => (den > 0 ? r2((num / den) * 100) : null);
const lineValue = (l) => lineValueOf(l);

function workOrdersOfLine(line, wos, lines) {
  const own = wos.filter((w) => S(w.salesOrderLine) === S(line._id));
  /* Work orders opened before they carried the line id: matched by item when that is unambiguous. */
  const sameItemLines = lines.filter((l) => S(l.item?._id || l.item) === S(line.item?._id || line.item));
  const legacy = sameItemLines.length === 1 ? wos.filter((w) => !w.salesOrderLine && S(w.item) === S(line.item?._id || line.item)) : [];
  return [...own, ...legacy];
}

export async function preview(soId, { manualCosts = {} } = {}) {
  if (!mongoose.isValidObjectId(S(soId))) throw notFound('Sales order not found.');
  const so = await M('SalesOrder').findById(soId).populate('lines.item', 'sku name').lean();
  if (!so || so.deletedAt) throw notFound('Sales order not found.');
  const lc = await ensureLifecycle(so);
  const policy = await getPolicy();
  const { woProfit } = await import('../bomEngineering.js');
  const wos = await M('WorkOrder').find({ salesOrder: so._id, status: { $ne: 'CANCELLED' } })
    .select('number item quantity salesOrderLine bom bomVersion pendingBom designRevision designRevisionNo pendingDesignRevision designApprovalRequired components.item status').lean();
  const revIds = wos.map((w) => w.designRevision).filter(Boolean);
  const revs = new Map((revIds.length ? await M('DesignRevision').find({ _id: { $in: revIds } }).select('status revisionNo').lean() : []).map((r) => [S(r._id), r]));
  const bomIds = wos.map((w) => w.bom).filter(Boolean);
  const boms = new Map((bomIds.length ? await M('Bom').find({ _id: { $in: bomIds } }).select('status code version supersededBy approval activatedAt').lean() : []).map((b) => [S(b._id), b]));
  const { bomUsable } = await import('../woMaterialPlan.js');

  const blockers = [];
  if (so.status === 'CANCELLED') blockers.push(`${so.number} is cancelled.`);
  if (!so.confirmedAt) blockers.push(`${so.number} is not confirmed yet.`);
  if (policy.technicalReviewBeforeCosting && lc.enforced && lc.technicalReview?.status !== 'CLEARED') blockers.push('Design has not marked the technical inputs complete (O2C-202).');
  const openTech = (lc.clarifications || []).filter((c) => c.type === 'TECHNICAL' && ['OPEN', 'SENT', 'ANSWERED'].includes(c.status));
  if (openTech.length) blockers.push(`Technical clarification${openTech.length > 1 ? 's' : ''} ${openTech.map((c) => c.number).join(', ')} still open.`);

  const lines = [];
  for (const line of so.lines || []) {
    const value = lineValue(line);
    const mine = workOrdersOfLine(line, wos, so.lines || []);
    const manual = manualCosts?.[S(line._id)];
    const row = { salesOrderLine: line._id, item: line.item?._id || line.item, itemName: line.item ? `${line.item.sku || ''}${line.item.name ? ` — ${line.item.name}` : ''}` : line.description, quantity: line.quantity, value, workOrders: [], cost: 0, problems: [] };
    if (!mine.length) {
      if (manual && Number.isFinite(Number(manual.cost)) && Number(manual.cost) >= 0 && String(manual.note || '').trim().length >= 5) {
        row.manualCost = r2(manual.cost); row.manualNote = String(manual.note).trim().slice(0, 300); row.cost = row.manualCost;
      } else row.problems.push('No work order — open one so it is engineered and costed, or state a bought-out cost with its basis.');
    } else {
      const covered = mine.reduce((t, w) => t + Number(w.quantity || 0), 0);
      if (covered + 1e-9 < Number(line.quantity || 0)) row.problems.push(`Work orders cover ${covered} of ${line.quantity}.`);
      for (const w of mine) {
        const p = await woProfit(w._id);
        const bom = w.bom ? boms.get(S(w.bom)) : null;
        const rev = w.designRevision ? revs.get(S(w.designRevision)) : null;
        const wp = [];
        if (!w.bom || !(w.components || []).length) wp.push(w.pendingBom ? 'BOM waiting for approval' : 'no BOM attached');
        else { const u = bomUsable(bom, w); if (!u.ok) wp.push(u.reason); }
        if (w.designApprovalRequired !== false) {
          if (!w.designRevision) wp.push(w.pendingDesignRevision ? 'drawing waiting for approval' : 'no approved drawing');
          else if (rev?.status !== 'APPROVED') wp.push(`drawing ${rev?.revisionNo || ''} is ${String(rev?.status || 'not approved').toLowerCase()}`);
        }
        if (policy.finalCostSheetRequired && p.plannedSource !== 'WO_COST_SHEET') wp.push('cost sheet not finalised by costing');
        row.problems.push(...wp.map((x) => `${w.number}: ${x}`));
        row.workOrders.push({ workOrder: w._id, number: w.number, quantity: w.quantity, cost: r2(p.planned?.total), basis: p.plannedSource, bom: w.bom, bomVersion: w.bomVersion, designRevision: w.designRevision, designRevisionNo: w.designRevisionNo });
        row.cost = r2(row.cost + Number(p.planned?.total || 0));
      }
    }
    row.margin = r2(value - row.cost);
    row.marginPct = pct(value - row.cost, value);
    if (row.problems.length) blockers.push(...row.problems.map((x) => `${row.itemName}: ${x}`));
    lines.push(row);
  }
  if (!lines.length) blockers.push(`${so.number} has no lines.`);
  const orderValue = r2(lines.reduce((t, l) => t + l.value, 0));
  const totalCost = r2(lines.reduce((t, l) => t + l.cost, 0));
  const totals = { orderValue, totalCost, margin: r2(orderValue - totalCost), marginPct: pct(orderValue - totalCost, orderValue), minMarginPct: policy.minMarginPct };
  totals.belowMinimum = totals.marginPct != null && totals.marginPct < policy.minMarginPct;
  const last = (lc.costing?.rounds || []).at(-1) || null;
  return {
    order: { _id: so._id, number: so.number, customer: so.customer, confirmedAt: so.confirmedAt },
    status: lc.costing?.status || 'NOT_SUBMITTED', lastRound: last, rounds: lc.costing?.rounds || [],
    lines, totals, blockers, canSubmit: !blockers.length && !['SUBMITTED', 'APPROVED'].includes(lc.costing?.status), policy: { finalCostSheetRequired: policy.finalCostSheetRequired, technicalReviewBeforeCosting: policy.technicalReviewBeforeCosting, minMarginPct: policy.minMarginPct },
  };
}

export async function submit({ soId, note, manualCosts, actor }) {
  return withOrderLock(soId, async () => {
    const lc = await ensureLifecycle(soId);
    if ((await M('SalesOrder').findById(soId).select('status').lean())?.status === 'CLOSED') throw conflict('This order is closed — its workflow is complete.');
    if (lc.costing?.status === 'SUBMITTED') throw conflict('This order\'s costing is already with management for a decision.');
    if (lc.costing?.status === 'APPROVED') throw conflict('This order\'s costing is approved. Reopen engineering to cost it again.');
    const p = await preview(soId, { manualCosts });
    if (p.blockers.length) throw conflict(`The costing cannot go to management yet: ${p.blockers.slice(0, 6).join(' · ')}${p.blockers.length > 6 ? ' …' : ''}`, { blockers: p.blockers });
    const now = new Date();
    const n = (lc.costing.rounds?.length || 0) + 1;
    lc.costing.rounds.push({
      round: n, status: 'SUBMITTED', note: String(note || '').trim().slice(0, 1000) || undefined,
      orderValue: p.totals.orderValue, totalCost: p.totals.totalCost, margin: p.totals.margin, marginPct: p.totals.marginPct, minMarginPct: p.totals.minMarginPct, belowMinimum: p.totals.belowMinimum,
      lines: p.lines.map(({ problems, ...l }) => l),
      submittedBy: actor?._id, submittedByName: nameOf(actor), submittedAt: now,
    });
    lc.costing.status = 'SUBMITTED';
    pushHistory(lc, 'ORDER_MARGIN', `Order margin ${p.totals.marginPct ?? '—'}% (cost ${p.totals.totalCost} on value ${p.totals.orderValue})`, actor);
    pushHistory(lc, 'SUBMIT_TO_MANAGEMENT', `Costing round ${n} submitted to management`, actor, note);
    await lc.save();
    await recordAudit({ action: 'SUBMIT', module: 'costing', entityType: 'SalesOrder', entityId: p.order._id, entityNumber: p.order.number, actor,
      message: `Costing round ${n} to management: value ${p.totals.orderValue}, cost ${p.totals.totalCost}, margin ${p.totals.marginPct ?? '—'}%${p.totals.belowMinimum ? ` (below the ${p.totals.minMarginPct}% minimum)` : ''}` });
    await tell('approvals.approve', { order: p.order, title: `${p.order.number}: costing and margin for approval`, body: `Margin ${p.totals.marginPct ?? '—'}% on ${p.totals.orderValue}${p.totals.belowMinimum ? ` — below the ${p.totals.minMarginPct}% minimum` : ''}. Approve or send back (O2C-304).`, severity: p.totals.belowMinimum ? 'WARNING' : 'INFO', link: `/design/orders/${p.order._id}` });
    return preview(soId);
  });
}

export async function decide({ soId, decision, note, nextStep, actor }) {
  const d = String(decision || '').toUpperCase();
  if (!['APPROVE', 'REJECT'].includes(d)) throw badRequest('Decision must be APPROVE or REJECT.');
  const why = String(note || '').trim().slice(0, 1000);
  const step = String(nextStep || '').toUpperCase();
  if (d === 'REJECT') {
    if (why.length < 5) throw badRequest('Say why the costing is not approved (at least 5 characters).');
    if (!['COST_OPTIMISATION', 'CUSTOMER_REVISION'].includes(step)) throw badRequest('Say what happens next: COST_OPTIMISATION (back to drawings, BOM and costing) or CUSTOMER_REVISION (Sales renegotiates with the customer).');
  }
  return withOrderLock(soId, async () => {
    const lc = await ensureLifecycle(soId);
    const round = (lc.costing?.rounds || []).at(-1);
    if (!round || round.status !== 'SUBMITTED') throw conflict('There is no costing waiting for a management decision on this order.');
    if (S(round.submittedBy) === S(actor?._id)) throw forbidden('The costing has to be approved by someone other than the person who submitted it.');
    const so = await M('SalesOrder').findById(soId).select('number owner').lean();
    if (d === 'APPROVE') {
      /* Approve only what was submitted: the engineering and cost must still be the same. */
      const now = await preview(soId);
      const was = new Map(round.lines.flatMap((l) => l.workOrders.map((w) => [S(w.workOrder), w])));
      const drift = [];
      for (const l of now.lines) for (const w of l.workOrders) {
        const b = was.get(S(w.workOrder));
        if (!b) drift.push(`${w.number} was added`);
        else if (S(b.bom) !== S(w.bom) || Number(b.bomVersion || 0) !== Number(w.bomVersion || 0) || S(b.designRevision) !== S(w.designRevision)) drift.push(`${w.number}: engineering changed`);
      }
      if (Math.abs(Number(now.totals.totalCost) - Number(round.totalCost)) >= 0.01) drift.push(`cost moved from ${round.totalCost} to ${now.totals.totalCost}`);
      if (Math.abs(Number(now.totals.orderValue) - Number(round.orderValue)) >= 0.01) drift.push(`order value moved from ${round.orderValue} to ${now.totals.orderValue}`);
      if (drift.length) throw conflict(`The figures changed since round ${round.round} was submitted (${drift.join('; ')}). Send it back so it is resubmitted with the current figures.`, { drift });
    }
    const at = new Date();
    Object.assign(round, { status: d === 'APPROVE' ? 'APPROVED' : 'REJECTED', decision: d, decidedBy: actor?._id, decidedByName: nameOf(actor), decidedAt: at, decisionNote: why || undefined, nextStep: d === 'REJECT' ? step : undefined });
    lc.costing.status = d === 'APPROVE' ? 'APPROVED' : 'REJECTED';
    if (d === 'APPROVE') pushHistory(lc, 'MANAGEMENT_APPROVAL', `Management approved costing round ${round.round} (margin ${round.marginPct ?? '—'}%)`, actor, why);
    else {
      pushHistory(lc, 'MANAGEMENT_APPROVAL', `Management did not approve costing round ${round.round}`, actor, why);
      pushHistory(lc, 'COST_OPTIMISATION', 'Cost optimisation / commercial review', actor);
      pushHistory(lc, 'CUSTOMER_REVISION', step === 'CUSTOMER_REVISION' ? 'Customer revision required — Sales to renegotiate and amend' : 'No customer revision — back to drawings, BOM and costing', actor);
    }
    await lc.save();
    await recordAudit({ action: d === 'APPROVE' ? 'APPROVE' : 'REJECT', module: 'costing', entityType: 'SalesOrder', entityId: so?._id, entityNumber: so?.number, actor,
      message: `Costing round ${round.round} ${d === 'APPROVE' ? 'approved' : `not approved → ${step === 'CUSTOMER_REVISION' ? 'customer revision' : 'cost optimisation'}`}${why ? `: ${why}` : ''}` });
    if (d === 'APPROVE') await tell('design.update', { order: so, title: `${so?.number}: costing approved — freeze drawings and BOM`, body: 'Management approved the costing and margin. Freeze the drawings and BOM (O2C-308) and hand the order to Production.' });
    else if (step === 'CUSTOMER_REVISION') await tell('sales.update', { order: so, title: `${so?.number}: customer revision needed`, body: `Management: ${why}. Renegotiate with the customer and record the amendment (O2C-307).`, severity: 'WARNING', extra: [so?.owner] });
    else await tell('costing.update', { order: so, title: `${so?.number}: cost optimisation needed`, body: `Management: ${why}. Optimise the drawings / BOM / cost and resubmit (O2C-305).`, severity: 'WARNING' });
    return preview(soId);
  });
}

export default { preview, submit, decide };
