import mongoose from 'mongoose';
import { OrderLifecycle } from '../../models/orderLifecycle.js';
import { STAGES, PHASES } from './stages.js';
import { getPolicy } from './policy.js';
import { needsCurrentWrite, impossibleIn } from '../performancePolicy.js';

/**
 * Where an order stands on the order-to-cash flow — derived, every time, from the documents.
 *
 * Each stage of services/o2c/stages.js gets:
 *   status    DONE · IN_PROGRESS · ATTENTION (stuck or refused — someone must act) · WAITING (not
 *             reached) · NOT_TAKEN (a loop or branch the order did not need) · NOT_APPLICABLE ·
 *             SKIPPED (the step was not recorded: confirmed before go-live, or switched off by policy)
 *   answer    YES / NO on decisions, once decided
 *   summary   one line a person can act on; evidence: the documents behind it, with links
 *
 * Nothing here writes, except `current` on the lifecycle (the board's "where is it now").
 * Loads are batched per collection, so the board derives many orders in a fixed number of queries.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const by = (rows, key) => { const m = new Map(); for (const r of rows) { const k = S(typeof key === 'function' ? key(r) : r[key]); if (!m.has(k)) m.set(k, []); m.get(k).push(r); } return m; };
const find = (name, q, select) => (M(name) && !impossibleIn(q) ? M(name).find(q).select(select || '').lean() : Promise.resolve([]));
const ymd = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const LIVE = { $nin: ['CANCELLED'] };
const MOVED = ['MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY', 'IN_PRODUCTION', 'COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];
const BUILT = ['COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];
const ACTIVE_STATUS = ['IN_PROGRESS', 'ATTENTION'];

const link = (label, href, kind) => ({ label, href, kind });
const L = {
  lead: (d) => link(d.number, `/sales/leads/${d._id}`, 'Lead'),
  quotation: (d) => link(d.number, `/sales/quotations/${d._id}`, 'Quotation'),
  order: (d) => link(d.number, `/sales/orders/${d._id}`, 'Sales order'),
  wo: (d) => link(d.number, `/workflow/work-orders/${d._id}`, 'Work order'),
  pr: (d) => link(d.number, `/workflow/requisitions/${d._id}`, 'Purchase requisition'),
  po: (d) => link(d.number, `/purchase/orders/${d._id}`, 'Purchase order'),
  grn: (d) => link(d.number, `/purchase/grns/${d._id}`, 'GRN'),
  inspection: (d) => link(d.number, `/quality/inspections/${d._id}`, 'Inspection'),
  shipment: (d) => link(d.number, `/dispatch/desk/shipments/${d._id}`, 'Shipment'),
  invoice: (d) => link(d.number, `/accounts/sales-invoices?search=${encodeURIComponent(d.number)}`, 'Invoice'),
  receipt: (d) => link(d.number, `/sales/receipts/${d._id}`, 'Receipt'),
  costSheet: (d) => link(d.number, `/costing/work-orders/${d._id}`, 'Cost sheet'),
  rework: (d) => link(d.number, `/quality/rework?search=${encodeURIComponent(d.number)}`, 'Rework'),
};

/**
 * Everything the derivation reads for a set of orders — one query per collection.
 *
 * The twenty queries below were written one under the other, each awaited before the next, which
 * reads naturally and costs nothing when the database is on the same machine. On a hosted one it
 * is twenty round trips in single file: at the 233 ms round trip a cluster on another continent
 * gives, four and a half seconds of waiting, inside whatever request asked — the management
 * dashboard, the order tracker, the sales and projects screens.
 *
 * Most of them never needed to wait. Only four things are genuinely sequential:
 *
 *   1. what the orders are            sales orders, lifecycles, commitments, work orders,
 *                                     shipments and invoices — all keyed by the order ids
 *   2. what hangs off those           leads and quotations (from the orders), design revisions,
 *                                     BOMs, cost sheets, requisitions, inspections and rework
 *                                     (from the work orders), receipts, follow-ups and the
 *                                     invoice→shipment map (from the invoices)
 *   3. purchase orders                which need the requisitions from 2
 *   4. goods receipts                 which need the purchase orders from 3
 *
 * So it is four waves, not twenty. Same queries, same filters, same results — they simply stop
 * queueing behind one another.
 */
export async function loadContext(soIds) {
  const ids = soIds.map((x) => new mongoose.Types.ObjectId(S(x)));
  const { COMMITMENT_TYPES } = await import('../documents/businessDocuments.js');

  /* ---- wave 1: everything that needs only the order ids ---- */
  const [sos, lifecycles, commitments, wos, shipments, invoices] = await Promise.all([
    find('SalesOrder', { _id: { $in: ids } },
      'number customer lead quotation rootQuotation customerPoNumber customerPoDate date confirmedAt status lines dispatchDecision dispatchDecisionAt dispatchStatus deliveryStatus invoiceStatus invoicedAmount grandTotal taxableValue workflowStatus cancelledAt deletedAt closedAt'),
    OrderLifecycle.find({ salesOrder: { $in: ids } }).lean(),
    find('BusinessDocument', { entityType: 'SalesOrder', entityId: { $in: ids }, status: 'ACTIVE', docType: { $in: COMMITMENT_TYPES } }, 'entityId docType reference documentDate createdAt version'),
    find('WorkOrder', { salesOrder: { $in: ids }, status: LIVE },
      'number salesOrder salesOrderLine item quantity producedQty status productionStage engineeringStatus bom bomVersion pendingBom designRevision designRevisionNo pendingDesignRevision designApprovalRequired components.issuedQty components.requiredQty components.shortageQty materialStatus materialCheckedAt materialRequests plannedAt plannedStart plannedEnd planSequence engineeringFrozen movedToProductionAt actualStart sentToInspectionAt qcApprovedAt releasedToFgQty dispatchedQty operations.seq operations.name operations.inspectionRequired operations.status'),
    find('Shipment', { salesOrder: { $in: ids }, status: LIVE },
      'number salesOrder status lines.quantity postedAt ewayBillNumber ewayExemptReason transitStatus acknowledgement deliveredAt documents.kind packing clearance challanNumber gatePass gateOut'),
    find('SalesInvoice', { salesOrder: { $in: ids }, status: { $nin: ['CANCELLED', 'VOID'] } }, 'number salesOrder status grandTotal amountPaid outstanding dueDate date journalEntry'),
  ]);

  /* ---- wave 2: what hangs off the orders, the work orders and the invoices ---- */
  const woIds = wos.map((w) => w._id);
  const invIds = invoices.map((i) => i._id);
  const roots = sos.map((s) => s.rootQuotation || s.quotation).filter(Boolean);
  const [leads, quotes, revs, boms, sheets, prs, inspections, reworks, receipts, followUps, so2shipInv] = await Promise.all([
    find('Lead', { _id: { $in: sos.map((s) => s.lead).filter(Boolean) } }, 'number companyName stage createdAt'),
    roots.length ? find('Quotation', { $or: [{ rootQuotation: { $in: roots } }, { _id: { $in: roots } }] }, 'number rootQuotation revisionNo status customerDecision decisionAt createdAt sentAt') : [],
    find('DesignRevision', { _id: { $in: wos.map((w) => w.designRevision).filter(Boolean) } }, 'status revisionNo frozenAt approval.approvedAt'),
    find('Bom', { _id: { $in: wos.map((w) => w.bom).filter(Boolean) } }, 'status code number version supersededBy approval activatedAt'),
    find('WoCostSheet', { workOrder: { $in: woIds } }, 'workOrder status finalisedAt'),
    find('MaterialRequest', { $or: [{ workOrder: { $in: woIds } }, { salesOrder: { $in: ids } }], status: LIVE }, 'number workOrder salesOrder status procurementStatus createdAt'),
    find('Inspection', { referenceType: 'WorkOrder', referenceId: { $in: woIds } }, 'number referenceId stage verdict status acceptedQty rejectedQty reworkQty operationSeq createdAt updatedAt'),
    find('ReworkOrder', { workOrder: { $in: woIds } }, 'number workOrder stage status operationSeq createdAt'),
    invIds.length || ids.length ? find('CustomerReceipt', { status: 'POSTED', $or: [{ 'allocations.invoice': { $in: invIds } }, { salesOrder: { $in: ids } }] }, 'number amount date status allocations salesOrder') : [],
    find('PaymentFollowUp', { invoice: { $in: invIds } }, 'invoice salesOrder kind at nextFollowUpOn promisedDate promisedAmount outcome'),
    invIds.length ? (M('SalesInvoice')?.collection.find({ _id: { $in: invIds } }).project({ 'soBilling.shipment': 1 }).toArray().catch(() => []) || []) : [],
  ]);

  /* ---- waves 3 and 4: purchase orders need the requisitions, receipts need the orders ---- */
  const prIds = prs.map((p) => p._id);
  const pos = (prIds.length || woIds.length) ? await find('PurchaseOrder', { status: LIVE, $or: [{ materialRequests: { $in: prIds } }, { materialRequest: { $in: prIds } }, { workOrder: { $in: woIds } }, { salesOrder: { $in: ids } }] }, 'number status workOrder salesOrder materialRequest materialRequests') : [];
  const grns = (pos.length || woIds.length) ? await find('Grn', { status: LIVE, $or: [{ purchaseOrder: { $in: pos.map((p) => p._id) } }, { workOrder: { $in: woIds } }, { salesOrder: { $in: ids } }] }, 'number status qcStatus purchaseOrder workOrder salesOrder postedAt') : [];
  return {
    sos, lifecycles: new Map(lifecycles.map((l) => [S(l.salesOrder), l])),
    leads: new Map(leads.map((l) => [S(l._id), l])), quotes,
    commitments: by(commitments, 'entityId'), wos: by(wos, 'salesOrder'),
    revs: new Map(revs.map((r) => [S(r._id), r])), boms: new Map(boms.map((b) => [S(b._id), b])),
    sheets: by(sheets, 'workOrder'), prs, pos, grns,
    inspections: by(inspections, 'referenceId'), reworks: by(reworks, 'workOrder'),
    shipments: by(shipments, 'salesOrder'), invoices: by(invoices, 'salesOrder'),
    invoiceShipment: new Map(so2shipInv.map((i) => [S(i._id), S(i.soBilling?.shipment)])),
    receipts, followUps: by(followUps, 'invoice'),
  };
}

function bomOk(bom, wo) {
  if (!bom) return false;
  if (wo.bomVersion != null && Number(wo.bomVersion) !== Number(bom.version)) return false;
  return bom.status === 'APPROVED' || (bom.status === 'OBSOLETE' && Boolean(bom.approval?.approvedAt || bom.supersededBy || bom.activatedAt));
}

/**
 * The work order's drawing is approved — or was, and a later revision of the product's drawing
 * superseded it after this work order's engineering was frozen or it went into production (it keeps
 * the drawing it was built to; services/engineeringApproval.js afterDesignApproved).
 */
const PAST_ENGINEERING = ['MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY', 'IN_PRODUCTION', ...BUILT];
function drawingStands(w, rev) {
  if (!rev) return false;
  if (rev.status === 'APPROVED') return true;
  return rev.status === 'SUPERSEDED' && Boolean(rev.frozenAt || rev.approval?.approvedAt) && Boolean(w.engineeringFrozen?.at || PAST_ENGINEERING.includes(w.productionStage));
}

/** The stages of one order. Pure over the loaded context. */
export function deriveOne(ctx, so, policy) {
  const lc = ctx.lifecycles.get(S(so._id)) || null;
  const enforced = lc ? lc.enforced : !so.confirmedAt;
  const st = new Map(STAGES.map((s) => [s.code, { code: s.code, key: s.key, name: s.name, department: s.department, kind: s.kind, phase: s.phase, status: 'WAITING', answer: null, summary: '', evidence: [], at: null, by: null }]));
  const set = (code, patch) => Object.assign(st.get(code), patch);
  const cancelled = so.status === 'CANCELLED' || Boolean(so.cancelledAt);
  const confirmed = Boolean(so.confirmedAt);

  /* ------------------------------- 1. Sales ------------------------------- */
  const lead = so.lead ? ctx.leads.get(S(so.lead)) : null;
  if (lead) set('O2C-101', { status: 'DONE', at: lead.createdAt, summary: `Enquiry ${lead.number}${lead.companyName ? ` — ${lead.companyName}` : ''}`, evidence: [L.lead(lead)] });
  else set('O2C-101', { status: 'NOT_APPLICABLE', summary: 'Order taken without an enquiry record' });

  const root = S(so.rootQuotation || so.quotation);
  const quotes = root ? ctx.quotes.filter((q) => S(q.rootQuotation) === root || S(q._id) === root).sort((a, b) => (a.revisionNo || 0) - (b.revisionNo || 0)) : [];
  const accepted = quotes.find((q) => q.customerDecision === 'ACCEPTED' || ['ACCEPTED', 'PARTIALLY_ORDERED', 'CONVERTED'].includes(q.status));
  if (quotes.length) {
    const latest = quotes.at(-1);
    set('O2C-102', { status: 'DONE', at: quotes[0].createdAt, summary: `${quotes.length} version(s); latest ${latest.number}`, evidence: quotes.map(L.quotation) });
    set('O2C-103', accepted ? { status: 'DONE', answer: 'YES', at: accepted.decisionAt, summary: `${accepted.number} accepted by the customer`, evidence: [L.quotation(accepted)] }
      : { status: confirmed ? 'DONE' : 'IN_PROGRESS', answer: confirmed ? 'YES' : null, summary: confirmed ? 'Order punched from the quotation' : 'Waiting for the customer\'s decision' });
    const revised = quotes.filter((q) => (q.revisionNo || 0) > 0).length;
    set('O2C-104', revised ? { status: 'DONE', summary: `Quotation revised ${revised} time(s) before acceptance`, evidence: quotes.filter((q) => (q.revisionNo || 0) > 0).map(L.quotation) } : { status: 'NOT_TAKEN', summary: 'Accepted without revision' });
  } else {
    for (const c of ['O2C-102', 'O2C-103', 'O2C-104']) set(c, { status: 'NOT_APPLICABLE', summary: 'Order punched without a quotation' });
  }

  const docs = ctx.commitments.get(S(so._id)) || [];
  if (docs.length) set('O2C-105', { status: 'DONE', at: docs[0].createdAt, summary: docs.map((d) => `${d.docType.replace(/_/g, ' ')} ${d.reference || ''}`.trim()).join(', '), evidence: [L.order(so)] });
  else if (confirmed && so.customerPoNumber) set('O2C-105', { status: 'DONE', summary: `PO ${so.customerPoNumber} (number on the order; document not filed)` });
  else if (confirmed) set('O2C-105', { status: 'SKIPPED', summary: 'Confirmed without a PO document on file' });
  else set('O2C-105', { status: cancelled ? 'NOT_APPLICABLE' : 'IN_PROGRESS', summary: 'Waiting for the customer\'s PO / LOI to be filed on the order' });

  const cr = lc?.commercialReview || {};
  const clar = (t) => (lc?.clarifications || []).filter((c) => c.type === t);
  const openOf = (list) => list.filter((c) => ['OPEN', 'SENT', 'ANSWERED'].includes(c.status));
  if (cr.round) {
    set('O2C-106', { status: 'DONE', at: cr.at, by: cr.byName, summary: `Reviewed (round ${cr.round}) by ${cr.byName || '—'}` });
    set('O2C-107', cr.outcome === 'CLEAR' ? { status: 'DONE', answer: 'YES', at: cr.at, summary: 'PO clear and complete' }
      : { status: 'ATTENTION', answer: 'NO', at: cr.at, summary: `Not clear: ${(cr.checklist || []).filter((c) => c.result === 'NOT_OK').map((c) => c.label).join('; ')}` });
  } else if (confirmed) {
    set('O2C-106', { status: 'SKIPPED', summary: enforced ? 'Not required by policy when the order was confirmed' : 'Confirmed before the workflow went live' });
    set('O2C-107', { status: 'SKIPPED', summary: 'Not recorded' });
  } else if (!cancelled) {
    set('O2C-106', { status: docs.length ? 'IN_PROGRESS' : 'WAITING', summary: docs.length ? 'Sales to review the PO: commercial terms, scope and delivery' : 'After the PO is filed' });
  }
  const cc = clar('COMMERCIAL');
  if (cc.length) set('O2C-108', { status: openOf(cc).length ? 'IN_PROGRESS' : 'DONE', summary: cc.map((c) => `${c.number} ${c.status.toLowerCase()}`).join(', ') });
  else set('O2C-108', { status: cr.outcome === 'NOT_CLEAR' ? 'ATTENTION' : 'NOT_TAKEN', summary: cr.outcome === 'NOT_CLEAR' ? 'Raise a clarification with the customer (or record a revised PO)' : 'No clarification needed' });

  if (cancelled) set('O2C-109', { status: 'ATTENTION', summary: `Order cancelled${so.cancelledAt ? ` on ${ymd(so.cancelledAt)}` : ''}` });
  else if (confirmed) set('O2C-109', { status: 'DONE', at: so.confirmedAt, summary: `${so.number} confirmed`, evidence: [L.order(so)] });
  else set('O2C-109', { status: cr.outcome === 'CLEAR' && !openOf(cc).length ? 'IN_PROGRESS' : 'WAITING', summary: cr.outcome === 'CLEAR' ? 'PO cleared — confirm the order' : 'After the PO is reviewed and clear', evidence: [L.order(so)] });

  const dh = lc?.designHandover || {};
  const withDocs = (dh.documents || []).length ? ` with ${dh.documents.map((d) => `${{ CUSTOMER_PO: 'PO', PO_AMENDMENT: 'PO amendment', LOI: 'LOI', GTP: 'GTP', DRAWING: 'drawing', SPECIFICATION: 'specification', DATASHEET: 'datasheet' }[d.docType] || d.docType}${d.approvalStatus ? ` (${{ REVIEWING: 'reviewing', APPROVED: 'approved', NOT_APPROVED: 'not approved' }[d.approvalStatus]})` : ''}`).join(', ')}` : '';
  if (dh.at) set('O2C-110', { status: 'DONE', at: dh.at, by: dh.byName, summary: `Handed over${withDocs}${dh.acknowledgedAt ? `; Design acknowledged ${ymd(dh.acknowledgedAt)}` : '; awaiting Design'}` });
  else if (confirmed) set('O2C-110', enforced ? { status: 'ATTENTION', summary: 'Hand the order over to Design' } : { status: 'SKIPPED', summary: 'Confirmed before the workflow went live' });

  /* ----------------------------- 2. Engineering ---------------------------- */
  const wos = (ctx.wos.get(S(so._id)) || []).sort((a, b) => String(a.number).localeCompare(String(b.number)));
  const tr = lc?.technicalReview || {};
  if (confirmed && !cancelled) {
    if (tr.round && tr.status !== 'NOT_STARTED') {
      set('O2C-201', { status: 'DONE', at: tr.at, by: tr.byName, summary: `Reviewed (round ${tr.round}) by ${tr.byName || '—'}` });
      set('O2C-202', tr.status === 'CLEARED' ? { status: 'DONE', answer: 'YES', at: tr.at, summary: 'Technical inputs complete' }
        : { status: 'ATTENTION', answer: 'NO', at: tr.at, summary: `Incomplete: ${(tr.checklist || []).filter((c) => c.result === 'NOT_OK').map((c) => c.label).join('; ')}` });
    } else if (tr.round) set('O2C-201', { status: 'IN_PROGRESS', summary: 'Review again after the order was amended' });
    else if (enforced) set('O2C-201', { status: dh.at ? 'IN_PROGRESS' : 'WAITING', summary: dh.at ? 'Design to review the PO and specifications' : 'After the handover to Design' });
    else { set('O2C-201', { status: 'SKIPPED', summary: 'Confirmed before the workflow went live' }); set('O2C-202', { status: 'SKIPPED', summary: 'Not recorded' }); }
  }
  const tc = clar('TECHNICAL');
  if (tc.length) {
    set('O2C-203', { status: tc.some((c) => c.status === 'OPEN') ? 'IN_PROGRESS' : 'DONE', summary: tc.map((c) => `${c.number} ${c.subject}`).join('; ') });
    set('O2C-204', { status: openOf(tc).length ? 'IN_PROGRESS' : 'DONE', summary: tc.map((c) => `${c.number} ${c.status.toLowerCase()}`).join(', ') });
  } else {
    set('O2C-203', { status: tr.status === 'CLARIFICATION' ? 'ATTENTION' : 'NOT_TAKEN', summary: tr.status === 'CLARIFICATION' ? 'Raise the technical clarification through Sales' : 'No clarification needed' });
    set('O2C-204', { status: 'NOT_TAKEN', summary: 'No clarification needed' });
  }
  if (confirmed && !cancelled) {
    if (!wos.length) {
      set('O2C-205', { status: 'WAITING', summary: 'No work order opened on the order yet' });
      set('O2C-206', { status: 'WAITING', summary: 'No work order opened on the order yet' });
    } else {
      const drawn = wos.filter((w) => w.designApprovalRequired === false || drawingStands(w, w.designRevision && ctx.revs.get(S(w.designRevision))));
      const bomed = wos.filter((w) => w.bom && bomOk(ctx.boms.get(S(w.bom)), w));
      const tag = (list) => `${list.length} of ${wos.length} work order(s)`;
      set('O2C-205', { status: drawn.length === wos.length ? 'DONE' : 'IN_PROGRESS', summary: `Approved drawing on ${tag(drawn)}`, evidence: wos.map(L.wo) });
      set('O2C-206', { status: bomed.length === wos.length ? 'DONE' : 'IN_PROGRESS', summary: `Approved BOM on ${tag(bomed)}`, evidence: wos.map(L.wo) });
    }
  }

  /* -------------------------- 3. Costing & release -------------------------- */
  const rounds = lc?.costing?.rounds || [];
  const last = rounds.at(-1);
  const costingStatus = lc?.costing?.status || 'NOT_SUBMITTED';
  if (confirmed && !cancelled) {
    if (wos.length) {
      const final = wos.filter((w) => (ctx.sheets.get(S(w._id)) || []).some((c) => c.status === 'FINAL'));
      set('O2C-301', { status: final.length === wos.length ? 'DONE' : (policy.finalCostSheetRequired ? 'IN_PROGRESS' : 'DONE'),
        summary: `Cost sheet finalised on ${final.length} of ${wos.length} work order(s)${!policy.finalCostSheetRequired && final.length < wos.length ? ' (BOM at item rates accepted by policy)' : ''}`,
        evidence: wos.map((w) => L.costSheet(w)) });
    }
    if (last) set('O2C-302', { status: 'DONE', at: last.submittedAt, summary: `Margin ${last.marginPct ?? '—'}% · value ${r2(last.orderValue)} · cost ${r2(last.totalCost)}${last.belowMinimum ? ` · below the ${last.minMarginPct}% minimum` : ''}` });
    if (last) set('O2C-303', { status: 'DONE', at: last.submittedAt, by: last.submittedByName, summary: `Round ${last.round} submitted by ${last.submittedByName || '—'}` });
    else if (enforced) set('O2C-303', { status: st.get('O2C-205').status === 'DONE' && st.get('O2C-206').status === 'DONE' ? 'IN_PROGRESS' : 'WAITING', summary: 'Costing submits cost and margin to management' });
    if (costingStatus === 'APPROVED') set('O2C-304', { status: 'DONE', answer: 'YES', at: last?.decidedAt, by: last?.decidedByName, summary: `Approved by ${last?.decidedByName || '—'}` });
    else if (costingStatus === 'SUBMITTED') set('O2C-304', { status: 'IN_PROGRESS', summary: `Round ${last?.round} waiting for management` });
    else if (costingStatus === 'REJECTED') set('O2C-304', { status: 'ATTENTION', answer: 'NO', at: last?.decidedAt, by: last?.decidedByName, summary: `Not approved: ${last?.decisionNote || ''}` });
    else if (!enforced) set('O2C-304', { status: 'SKIPPED', summary: 'Confirmed before the workflow went live' });
    const rejected = rounds.filter((r) => r.status === 'REJECTED');
    if (rejected.length) {
      const lr = rejected.at(-1);
      const open = costingStatus === 'REJECTED';
      set('O2C-305', { status: open ? 'IN_PROGRESS' : 'DONE', summary: `${rejected.length} round(s) sent back; last: ${lr.decisionNote || ''}` });
      set('O2C-306', { status: open ? 'ATTENTION' : 'DONE', answer: lr.nextStep === 'CUSTOMER_REVISION' ? 'YES' : 'NO', summary: lr.nextStep === 'CUSTOMER_REVISION' ? 'Customer revision required' : 'No customer revision — optimise drawings, BOM and cost' });
    } else {
      set('O2C-305', { status: 'NOT_TAKEN', summary: 'Not needed' });
      set('O2C-306', { status: 'NOT_TAKEN', summary: 'Not needed' });
    }
    const amds = lc?.amendments || [];
    const needAmd = costingStatus === 'REJECTED' && last?.nextStep === 'CUSTOMER_REVISION' && !amds.some((a) => new Date(a.at) > new Date(last.decidedAt));
    if (needAmd) set('O2C-307', { status: 'ATTENTION', summary: 'Sales to renegotiate and record the amendment' });
    else if (amds.length) set('O2C-307', { status: 'DONE', at: amds.at(-1).at, by: amds.at(-1).byName, summary: amds.map((a) => `${a.number} (${a.changes?.length || 0} change(s))`).join(', ') });
    else set('O2C-307', { status: 'NOT_TAKEN', summary: 'No amendment' });
    const fz = lc?.freeze || {};
    if (fz.at) set('O2C-308', { status: 'DONE', at: fz.at, by: fz.byName, summary: `Frozen on ${fz.workOrders?.length || 0} work order(s)${fz.reopened?.length ? ` (reopened ${fz.reopened.length} time(s) before)` : ''}` });
    else if (costingStatus === 'APPROVED') set('O2C-308', { status: 'IN_PROGRESS', summary: 'Design to freeze the approved drawings and BOM' });
    else if (!enforced) set('O2C-308', { status: 'SKIPPED', summary: 'Confirmed before the workflow went live' });
    const ph = lc?.productionHandover || {};
    if (ph.at) set('O2C-309', { status: 'DONE', at: ph.at, by: ph.byName, summary: `Handed over${ph.acknowledgedAt ? `; Production acknowledged ${ymd(ph.acknowledgedAt)}` : ''}` });
    else if (fz.at) set('O2C-309', { status: 'IN_PROGRESS', summary: 'Design to hand the order over to Production' });
    else if (!enforced) set('O2C-309', { status: 'SKIPPED', summary: 'Confirmed before the workflow went live' });
  }

  /* ---------------------------- 4. Planning & materials ---------------------------- */
  if (confirmed && !cancelled && wos.length) {
    const planned = wos.filter((w) => w.plannedAt || (!enforced && w.plannedStart));
    const handed = Boolean(lc?.productionHandover?.at) || !enforced || !policy.managementApprovalBeforeRelease;
    set('O2C-401', planned.length === wos.length ? { status: 'DONE', at: lc?.planning?.at, by: lc?.planning?.byName, summary: wos.map((w) => `${w.number} ${ymd(w.plannedStart) || '—'} → ${ymd(w.plannedEnd) || '—'}`).join('; ') }
      : { status: handed ? 'IN_PROGRESS' : 'WAITING', summary: `${planned.length} of ${wos.length} work order(s) planned` });
    const checked = wos.filter((w) => w.materialStatus && w.materialStatus !== 'NOT_CHECKED');
    set('O2C-402', { status: checked.length === wos.length ? 'DONE' : checked.length ? 'IN_PROGRESS' : 'WAITING', summary: `Material checked on ${checked.length} of ${wos.length} work order(s)`, evidence: wos.map((w) => link(w.number, `/workflow/work-orders/${w._id}/material`, 'Material check')) });
    const short = wos.filter((w) => ['SHORTAGE', 'PARTIAL'].includes(w.materialStatus));
    /* A decision is settled once the check has answered it. Left IN_PROGRESS on a NO, this
       question stayed the order's place for as long as anything was short — so the requisition,
       the purchase order and the goods receipt that answer the shortage never showed as the step
       the order was on. The branch below carries the work; the answer itself is made. */
    if (checked.length) set('O2C-403', short.length ? { status: 'DONE', answer: 'NO', summary: `Short on ${short.map((w) => w.number).join(', ')} — buying below` } : { status: 'DONE', answer: 'YES', summary: 'Material available' });
    const woIdSet = new Set(wos.map((w) => S(w._id)));
    const prs = ctx.prs.filter((p) => woIdSet.has(S(p.workOrder)) || S(p.salesOrder) === S(so._id));
    const prIdSet = new Set(prs.map((p) => S(p._id)));
    const pos = ctx.pos.filter((p) => woIdSet.has(S(p.workOrder)) || S(p.salesOrder) === S(so._id) || prIdSet.has(S(p.materialRequest)) || (p.materialRequests || []).some((x) => prIdSet.has(S(x))));
    const poIdSet = new Set(pos.map((p) => S(p._id)));
    const grns = ctx.grns.filter((g) => poIdSet.has(S(g.purchaseOrder)) || woIdSet.has(S(g.workOrder)) || S(g.salesOrder) === S(so._id));
    if (prs.length) set('O2C-404', { status: 'DONE', summary: prs.map((p) => `${p.number} ${String(p.status).toLowerCase()}`).join(', '), evidence: prs.map(L.pr) });
    else set('O2C-404', short.length ? { status: 'ATTENTION', summary: `Shortage on ${short.map((w) => w.number).join(', ')} — no requisition raised yet` } : { status: checked.length ? 'NOT_TAKEN' : 'WAITING', summary: checked.length ? 'Not needed — material available' : '' });
    if (prs.length || pos.length) {
      const received = grns.filter((g) => ['POSTED', 'COMPLETED'].includes(g.status));
      const allIn = pos.length > 0 && pos.every((p) => ['COMPLETED', 'CLOSED'].includes(p.status) || received.some((g) => S(g.purchaseOrder) === S(p._id)));
      set('O2C-405', { status: !pos.length ? 'IN_PROGRESS' : allIn && !short.length ? 'DONE' : 'IN_PROGRESS', summary: !pos.length ? 'Waiting for the purchase order' : `${pos.length} PO(s), ${received.length} GRN(s) posted`, evidence: [...pos.map(L.po), ...grns.map(L.grn)] });
    } else set('O2C-405', { status: checked.length && !short.length ? 'NOT_TAKEN' : 'WAITING', summary: checked.length && !short.length ? 'Not needed' : '' });
    if (grns.length) {
      const pending = grns.filter((g) => g.qcStatus === 'PENDING');
      const posted = grns.filter((g) => ['POSTED', 'COMPLETED'].includes(g.status));
      set('O2C-406', { status: pending.length ? 'IN_PROGRESS' : posted.length === grns.length ? 'DONE' : 'IN_PROGRESS', summary: `${pending.length} GRN(s) at incoming QC, ${posted.length} of ${grns.length} posted to store`, evidence: grns.map(L.grn) });
    } else set('O2C-406', { status: prs.length ? 'WAITING' : (checked.length && !short.length ? 'NOT_TAKEN' : 'WAITING'), summary: prs.length ? 'After material is received' : 'Not needed' });
    /* Issued in full, measured to the two decimals a stock movement is recorded in: a six-decimal
       requirement can never be matched exactly by a quantity the store types. */
    const issued = wos.filter((w) => w.materialStatus === 'ISSUED' || ((w.components || []).length && (w.components || []).every((c) => r2(Number(c.requiredQty || 0) - Number(c.issuedQty || 0) + Number(c.returnedQty || 0)) <= 0)));
    const some = wos.filter((w) => (w.components || []).some((c) => Number(c.issuedQty || 0) > 0));
    set('O2C-407', { status: issued.length === wos.length ? 'DONE' : some.length ? 'IN_PROGRESS' : 'WAITING', summary: `Material issued in full on ${issued.length} of ${wos.length} work order(s)` });

    /* -------------------------- 5. Production & quality -------------------------- */
    const built = wos.filter((w) => BUILT.includes(w.productionStage));
    const onFloor = wos.filter((w) => w.productionStage === 'IN_PRODUCTION');
    /* Built on what was issued: the material steps are behind the order, whatever the check said then. */
    if (built.length === wos.length) {
      const m403 = st.get('O2C-403');
      if (m403.status === 'IN_PROGRESS') set('O2C-403', { status: 'DONE', summary: `${m403.summary} at the material check; built on the material issued` });
      if (st.get('O2C-404').status === 'ATTENTION') set('O2C-404', { status: 'NOT_TAKEN', summary: 'Not raised — the work order(s) were built on the material issued' });
      if (st.get('O2C-404').status === 'NOT_TAKEN') for (const k of ['O2C-405', 'O2C-406']) if (st.get(k).status === 'WAITING') set(k, { status: 'NOT_TAKEN', summary: 'Not needed — built on the material issued' });
      const m407 = st.get('O2C-407');
      if (m407.status === 'IN_PROGRESS') set('O2C-407', { status: 'DONE', summary: `${m407.summary}; built on the material issued` });
    }
    set('O2C-501', { status: built.length === wos.length ? 'DONE' : onFloor.length || built.length ? 'IN_PROGRESS' : 'WAITING', summary: wos.map((w) => `${w.number} ${Number(w.producedQty || 0)}/${w.quantity}`).join('; '), evidence: wos.map(L.wo) });
    const insp = wos.flatMap((w) => ctx.inspections.get(S(w._id)) || []);
    const stageInsp = insp.filter((i) => i.stage === 'IN_PROCESS');
    const needStage = wos.some((w) => (w.operations || []).some((o) => o.inspectionRequired));
    const reworks = wos.flatMap((w) => ctx.reworks.get(S(w._id)) || []);
    if (!needStage && !stageInsp.length) set('O2C-502', { status: 'NOT_APPLICABLE', summary: 'No operation on the routing calls for a stage inspection' });
    else {
      const posted = stageInsp.filter((i) => i.status === 'POSTED');
      set('O2C-502', { status: stageInsp.length && posted.length === stageInsp.length && !stageInsp.some((i) => i.verdict === 'PENDING') ? 'DONE' : stageInsp.length ? 'IN_PROGRESS' : (onFloor.length ? 'IN_PROGRESS' : 'WAITING'), summary: `${posted.length} stage inspection(s) recorded`, evidence: stageInsp.map(L.inspection) });
    }
    const finals = insp.filter((i) => i.stage === 'FINAL' && i.status === 'POSTED');
    const lastBy = (list) => { const m = new Map(); for (const i of list.sort((a, b) => new Date(a.updatedAt || a.createdAt) - new Date(b.updatedAt || b.createdAt))) m.set(`${S(i.referenceId)}:${i.stage}:${i.operationSeq ?? ''}`, i); return [...m.values()]; };
    const latest = lastBy(insp.filter((i) => i.status === 'POSTED'));
    const failing = latest.filter((i) => i.verdict === 'FAIL');
    if (latest.length) set('O2C-503', failing.length ? { status: 'ATTENTION', answer: 'NO', summary: `Rejected: ${failing.map((i) => i.number).join(', ')}` } : { status: 'DONE', answer: 'YES', summary: 'Accepted' });
    const openRw = reworks.filter((r) => !['CLOSED', 'CANCELLED'].includes(r.status));
    set('O2C-504', reworks.length ? { status: openRw.length ? 'IN_PROGRESS' : 'DONE', summary: reworks.map((r) => `${r.number} ${String(r.status).toLowerCase()}`).join(', '), evidence: reworks.map(L.rework) } : { status: failing.length ? 'ATTENTION' : 'NOT_TAKEN', summary: failing.length ? 'Rework / rectification due' : 'No rework' });
    const finalPass = wos.filter((w) => finals.some((i) => S(i.referenceId) === S(w._id) && ['PASS', 'PARTIAL'].includes(i.verdict)) || ['QC_PASSED', 'INVOICING', 'CLOSED'].includes(w.productionStage));
    const ships = ctx.shipments.get(S(so._id)) || [];
    /* Shipments that left before packing was recorded count as packed (not recorded); new ones carry the record. */
    const packed = ships.filter((s) => s.packing?.at || (!s.packing?.at && ['POSTED', 'COMPLETED'].includes(s.status)));
    set('O2C-505', { status: finalPass.length === wos.length && (!ships.length || packed.length === ships.length) && ships.length ? 'DONE' : finalPass.length || packed.length ? 'IN_PROGRESS' : 'WAITING',
      /* Every work order through final inspection: what is left of the step is the shipment's packing. */
      inspected: wos.length > 0 && finalPass.length === wos.length,
      summary: `Final inspection passed on ${finalPass.length} of ${wos.length} work order(s)${ships.length ? `; ${packed.length} of ${ships.length} shipment(s) packed` : ''}`, evidence: finals.map(L.inspection) });
  }

  /* --------------------------------- 6. Dispatch --------------------------------- */
  const ships = (ctx.shipments.get(S(so._id)) || []).sort((a, b) => String(a.number).localeCompare(String(b.number)));
  const invs = ctx.invoices.get(S(so._id)) || [];
  if (confirmed && !cancelled) {
    const dec = so.dispatchDecision || 'PENDING';
    const cleared = ships.filter((s) => s.clearance?.at || ['POSTED', 'COMPLETED'].includes(s.status));
    if (['HOLD', 'NO'].includes(dec)) set('O2C-601', { status: 'ATTENTION', summary: `Sales decision: ${dec.toLowerCase()}` });
    else if (dec === 'YES') set('O2C-601', { status: ships.length && cleared.length === ships.length ? 'DONE' : 'IN_PROGRESS', at: so.dispatchDecisionAt, summary: `Sales released dispatch${ships.length ? `; ${cleared.length} of ${ships.length} shipment(s) cleared` : ''}`, evidence: ships.map(L.shipment) });
    else set('O2C-601', { status: st.get('O2C-505')?.status === 'DONE' || st.get('O2C-505')?.status === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'WAITING', summary: 'Waiting for Sales to release dispatch' });
    const posted = ships.filter((s) => ['POSTED', 'COMPLETED'].includes(s.status));
    const fully = so.dispatchStatus === 'DISPATCHED' || so.deliveryStatus === 'DELIVERED';
    set('O2C-602', { status: posted.length && fully ? 'DONE' : posted.length ? 'IN_PROGRESS' : 'WAITING', summary: posted.length ? posted.map((s) => `${s.challanNumber || s.number}${s.gatePass?.number ? ` / ${s.gatePass.number}` : ''}`).join(', ') : 'No challan yet', evidence: posted.map(L.shipment) });
    const invoicedShip = new Set(invs.map((i) => ctx.invoiceShipment.get(S(i._id))).filter(Boolean));
    const needEway = posted.filter((s) => !s.ewayBillNumber && !s.ewayExemptReason);
    set('O2C-603', { status: posted.length && posted.every((s) => invoicedShip.has(S(s._id))) && fully ? 'DONE' : invs.length ? 'IN_PROGRESS' : 'WAITING',
      summary: `${invs.length} invoice(s)${needEway.length ? `; ${needEway.length} shipment(s) without an e-way bill number or exemption` : ''}`, evidence: invs.map(L.invoice) });
    const out = posted.filter((s) => s.gateOut?.at || ['IN_TRANSIT', 'DELAYED', 'AT_DESTINATION', 'DELIVERED'].includes(s.transitStatus) || s.status === 'COMPLETED');
    set('O2C-604', { status: out.length && out.length === posted.length && fully ? 'DONE' : out.length ? 'IN_PROGRESS' : 'WAITING', summary: `${out.length} of ${posted.length} shipment(s) left the plant`, evidence: out.map(L.shipment) });
    const pod = ships.filter((s) => s.status === 'COMPLETED' && (s.acknowledgement?.name || s.acknowledgement?.at));
    set('O2C-605', { status: pod.length && pod.length === posted.length && fully ? 'DONE' : pod.length ? 'IN_PROGRESS' : 'WAITING', summary: `${pod.length} of ${posted.length} delivery acknowledged${pod.some((s) => (s.documents || []).some((d) => d.kind === 'POD')) ? ' (POD on file)' : ''}`, evidence: pod.map(L.shipment) });

    /* ---------------------------------- 7. Finance ---------------------------------- */
    const postedInv = invs.filter((i) => i.status === 'POSTED');
    const fullyInvoiced = so.invoiceStatus === 'INVOICED';
    set('O2C-701', { status: postedInv.length && fullyInvoiced ? 'DONE' : postedInv.length ? 'IN_PROGRESS' : 'WAITING', summary: `${postedInv.length} invoice(s) posted to sales and GST`, evidence: postedInv.map(L.invoice) });
    set('O2C-702', { status: st.get('O2C-602').status === 'DONE' && st.get('O2C-701').status === 'DONE' ? 'DONE' : posted.length || postedInv.length ? 'IN_PROGRESS' : 'WAITING', summary: `Stock out on ${posted.length} challan(s); receivable on ${postedInv.length} invoice(s)` });
    const due = postedInv.filter((i) => Number(i.outstanding ?? 0) > 0.005);
    const today = new Date();
    const overdue = due.filter((i) => i.dueDate && new Date(i.dueDate) < today);
    const fus = postedInv.flatMap((i) => ctx.followUps.get(S(i._id)) || []);
    const outstanding = r2(due.reduce((t, i) => t + Number(i.outstanding || 0), 0));
    if (!postedInv.length) set('O2C-703', { status: 'WAITING', summary: 'After invoicing' });
    else if (due.length) set('O2C-703', { status: fus.length || !overdue.length ? 'IN_PROGRESS' : 'ATTENTION', summary: `${outstanding} outstanding on ${due.length} invoice(s); ${fus.length} follow-up(s)` });
    else set('O2C-703', { status: fullyInvoiced ? 'DONE' : 'WAITING', summary: fullyInvoiced ? 'Nothing outstanding' : 'Invoices raised so far are paid; the rest is still to be invoiced' });
    if (postedInv.length) set('O2C-704', due.length ? { status: 'IN_PROGRESS', answer: 'NO', summary: `${outstanding} still to collect` }
      : fullyInvoiced ? { status: 'DONE', answer: 'YES', summary: 'Paid in full' } : { status: 'WAITING', summary: 'Invoices raised so far are paid; the rest is still to be invoiced' });
    const reminders = fus.filter((f) => f.kind === 'REMINDER');
    set('O2C-705', overdue.length ? { status: 'ATTENTION', summary: `${overdue.length} invoice(s) overdue (oldest due ${ymd(overdue.map((i) => i.dueDate).sort()[0])}); ${reminders.length} reminder(s) sent` } : { status: reminders.length ? 'DONE' : 'NOT_TAKEN', summary: reminders.length ? `${reminders.length} reminder(s) sent` : 'Nothing overdue' });
    const invIdSet = new Set(postedInv.map((i) => S(i._id)));
    const rcpts = ctx.receipts.filter((r) => S(r.salesOrder) === S(so._id) || (r.allocations || []).some((a) => invIdSet.has(S(a.invoice)) && !a.reversedAt));
    const applied = r2(rcpts.flatMap((r) => r.allocations || []).filter((a) => invIdSet.has(S(a.invoice)) && !a.reversedAt).reduce((t, a) => t + Number(a.amount || 0), 0));
    set('O2C-706', { status: postedInv.length && !due.length && fullyInvoiced ? 'DONE' : rcpts.length ? 'IN_PROGRESS' : 'WAITING', summary: `${rcpts.length} receipt(s); ${applied} applied to invoices`, evidence: rcpts.map(L.receipt) });
    const cl = lc?.closure || {};
    if (['CLOSED', 'SHORT_CLOSED'].includes(cl.status) || so.status === 'CLOSED') set('O2C-707', { status: 'DONE', at: cl.at || so.closedAt, by: cl.byName, summary: cl.status === 'SHORT_CLOSED' ? `Short-closed: ${cl.reason || ''}` : 'Closed' });
    else set('O2C-707', { status: fully && fullyInvoiced && !due.length && postedInv.length ? 'IN_PROGRESS' : 'WAITING', summary: fully && fullyInvoiced && !due.length && postedInv.length ? 'Delivered, invoiced and paid — ready to close' : 'After delivery, invoicing and payment' });
  }

  const stages = STAGES.map((s) => st.get(s.code));
  /*
   * Where it is now. An order in the workflow goes step by step, so it is the first open step
   * (a loop back — review again after an amendment — shows as that). An order confirmed before
   * go-live has early steps that were never recorded: it is the first open step after the
   * furthest one done, so a missing record does not pin it to the start.
   */
  let from = 0;
  if (!enforced) {
    for (let i = stages.length - 1; i >= 0; i -= 1) if (stages[i].status === 'DONE') { from = i + 1; break; }
  } else if (wos.length && wos.every((w) => BUILT.includes(w.productionStage))) {
    /* Once every work order is built nothing before production can loop back (amendments and
       reopening are refused after the move to production), so an earlier open step — a purchase
       order still open for replenishment — does not hold the order's place. */
    from = stages.findIndex((s) => s.phase === 'PRODUCTION');
  }
  const after = stages.slice(from);
  const closed = st.get('O2C-707').status === 'DONE';
  /*
   * The first step that is still open — waiting counts. Preferring an active step anywhere let a
   * step that runs off the back of an earlier one claim the order's place: "update inventory and
   * receivables" went in progress the moment a challan posted, and payment follow-up the moment an
   * invoice posted, while the step the order was actually stuck at — the tax invoice, the delivery
   * acknowledgement — sat quietly waiting further up the list and never showed on the board.
   */
  const stillOpen = (s) => ACTIVE_STATUS.includes(s.status) || s.status === 'WAITING';
  const current = cancelled ? st.get('O2C-109') : closed ? st.get('O2C-707')
    : (after.find(stillOpen) || stages.find(stillOpen) || stages.at(-1));
  const phases = PHASES.map((p) => {
    const mine = stages.filter((s) => s.phase === p.key);
    const counted = mine.filter((s) => !['NOT_TAKEN', 'NOT_APPLICABLE', 'SKIPPED'].includes(s.status));
    const done = counted.filter((s) => s.status === 'DONE').length;
    return { ...p, done, total: counted.length, attention: mine.some((s) => s.status === 'ATTENTION'), status: counted.length && done === counted.length ? 'DONE' : mine.some((s) => ACTIVE_STATUS.includes(s.status)) ? 'IN_PROGRESS' : 'WAITING' };
  });
  if (!cancelled && !closed) addGoLinks(ctx, so, stages, wos);
  return {
    order: { _id: so._id, number: so.number, customer: so.customer, date: so.date, status: so.status, confirmedAt: so.confirmedAt, grandTotal: so.grandTotal, customerPoNumber: so.customerPoNumber },
    enforced, enrolment: lc?.enrolment || (enforced ? 'NEW_ORDER' : 'CONFIRMED_BEFORE_GO_LIVE'),
    current: { code: current.code, name: current.name, department: current.department, status: current.status, summary: current.summary, go: current.go || null },
    attention: stages.filter((s) => s.status === 'ATTENTION').map((s) => ({ code: s.code, name: s.name, summary: s.summary })),
    phases, stages,
  };
}

/*
 * The way to do each open step: the screen where its department makes the document that completes it
 * (`go`: label, address, the permissions that may act). Completion stays automatic — the step turns
 * done when that document exists. Steps recorded on the order itself (reviews, handovers, costing,
 * approval, plan, close) are done from the tracker's own actions, so they get no link here.
 */
const OPEN_STEP = new Set(['IN_PROGRESS', 'ATTENTION', 'WAITING']);
function addGoLinks(ctx, so, stages, wos) {
  const soId = S(so._id);
  const woIds = new Set(wos.map((w) => S(w._id)));
  const prs = ctx.prs.filter((p) => woIds.has(S(p.workOrder)) || S(p.salesOrder) === soId);
  const prIds = new Set(prs.map((p) => S(p._id)));
  const pos = ctx.pos.filter((p) => woIds.has(S(p.workOrder)) || S(p.salesOrder) === soId || prIds.has(S(p.materialRequest)) || (p.materialRequests || []).some((x) => prIds.has(S(x))));
  const poIds = new Set(pos.map((p) => S(p._id)));
  const grns = ctx.grns.filter((g) => poIds.has(S(g.purchaseOrder)) || woIds.has(S(g.workOrder)) || S(g.salesOrder) === soId);
  const ships = ctx.shipments.get(soId) || [];
  const invs = ctx.invoices.get(soId) || [];
  const firstWo = (test) => wos.find(test) || wos[0];
  const woEng = (w) => (w ? `/workflow/work-orders/${w._id}` : '/production/work-orders');
  const DESIGN = ['design.create', 'design.update'];
  const go = {
    'O2C-102': { label: 'Prepare the quotation', href: '/sales/quotations', perm: ['sales.create', 'sales.update'] },
    'O2C-103': { label: 'Record the customer\'s decision on the quotation', href: '/sales/quotations', perm: ['sales.update'] },
    'O2C-105': { label: 'Attach the customer PO on the sales order', href: `/sales/orders/${soId}`, perm: ['sales.create', 'sales.update'] },
    'O2C-109': { label: 'Confirm the sales order', href: `/sales/orders/${soId}`, perm: ['sales.update', 'sales.approve'] },
    'O2C-205': (() => { const w = firstWo((x) => !drawingStands(x, ctx.revs.get(S(x.designRevision)))); return { label: w ? `Upload / approve the drawing on ${w.number}` : 'Open the work order for this order', href: woEng(w), perm: w ? DESIGN : ['production.create'] }; })(),
    'O2C-206': (() => { const w = firstWo((x) => !bomOk(ctx.boms.get(S(x.bom)), x)); return { label: w ? `Attach the approved BOM to ${w.number}` : 'Open the work order for this order', href: woEng(w), perm: w ? [...DESIGN, 'production.update'] : ['production.create'] }; })(),
    'O2C-301': (() => { const w = firstWo((x) => !(ctx.sheets.get(S(x._id)) || []).some((c) => c.finalisedAt)); return w ? { label: `Finalise ${w.number}'s cost sheet (BOM and other costs)`, href: `/costing/work-orders/${w._id}`, perm: ['costing.update', 'design.update'] } : null; })(),
    'O2C-402': (() => { const w = firstWo((x) => !x.materialCheckedAt); return w ? { label: `Check material for ${w.number}`, href: `/workflow/work-orders/${w._id}/material`, perm: ['inventory.update', 'production.update'] } : null; })(),
    'O2C-403': (() => { const w = firstWo((x) => (x.components || []).some((c) => Number(c.shortageQty) > 0)); return w ? { label: `See what is short on ${w.number}`, href: `/workflow/work-orders/${w._id}/material`, perm: ['inventory.update', 'inventory.create'] } : null; })(),
    'O2C-404': (() => { const w = firstWo((x) => (x.components || []).some((c) => Number(c.shortageQty) > 0)); return w ? { label: `Raise the purchase requisition for ${w.number}`, href: `/workflow/work-orders/${w._id}/material`, perm: ['inventory.create', 'inventory.update'] } : null; })(),
    'O2C-405': (() => {
      const pr = prs.find((x) => !['ORDERED', 'CLOSED'].includes(x.procurementStatus));
      if (pr) return { label: `Raise the purchase order on ${pr.number}`, href: `/purchase/requests/${pr._id}`, perm: ['purchase.create', 'purchase.update', 'purchase.approve'] };
      const po = pos.find((x) => !['CLOSED', 'RECEIVED', 'COMPLETED'].includes(x.status));
      return po ? { label: `Follow up ${po.number} with the supplier`, href: `/purchase/orders/${po._id}`, perm: ['purchase.update'] } : { label: 'Open purchase requisitions', href: '/purchase/requests', perm: ['purchase.create', 'purchase.update'] };
    })(),
    'O2C-406': (() => { const g = grns.find((x) => x.status !== 'POSTED'); return g ? { label: `Inspect and post ${g.number}`, href: `/purchase/grns/${g._id}`, perm: ['quality.update', 'inventory.update', 'purchase.update'] } : { label: 'Receive the material (goods receipt)', href: '/purchase/grns', perm: ['purchase.update', 'inventory.update'] }; })(),
    'O2C-407': { label: 'Issue material to production', href: '/inventory/issues', perm: ['inventory.update', 'inventory.post'] },
    'O2C-501': (() => { const w = firstWo((x) => !BUILT.includes(x.productionStage)); return w ? { label: `Book production on ${w.number}`, href: `/production/work-orders/${w._id}`, perm: ['production.update', 'production.post'] } : null; })(),
    'O2C-502': { label: 'Record the stage inspection', href: '/quality/rework', perm: ['quality.update'] },
    'O2C-503': { label: 'Record the stage inspection', href: '/quality/rework', perm: ['quality.update'] },
    'O2C-504': { label: 'Rectify and send for re-inspection', href: '/quality/rework', perm: ['production.update', 'quality.update'] },
    'O2C-505': (() => {
      const sh = ships.find((x) => !x.packing?.at);
      if (sh) return { label: `Pack ${sh.number}`, href: `/dispatch/desk/shipments/${sh._id}`, perm: ['dispatch.update', 'quality.update'] };
      /* Inspected, nothing to pack yet: the order waits on Sales' release, then on Dispatch's shipment. */
      if (stages.find((x) => x.code === 'O2C-505')?.inspected && !ships.length) {
        return (so.dispatchDecision || 'PENDING') !== 'YES'
          ? { label: 'Release the order for dispatch', href: `/sales/orders/${soId}`, perm: ['sales.update'] }
          : { label: 'Create the shipment', href: '/dispatch/desk', perm: ['dispatch.create', 'dispatch.update'] };
      }
      return { label: 'Record the final inspection', href: '/quality/inspections', perm: ['quality.update'] };
    })(),
    'O2C-601': (() => {
      /* Sales releases the order first; until then the step is Sales', not Dispatch's. */
      if ((so.dispatchDecision || 'PENDING') !== 'YES') return { label: 'Release the order for dispatch', href: `/sales/orders/${soId}`, perm: ['sales.update'] };
      const sh = ships.find((x) => x.clearance?.status !== 'CLEARED');
      return sh ? { label: `Clear ${sh.number} for dispatch`, href: `/dispatch/desk/shipments/${sh._id}`, perm: ['dispatch.update'] } : { label: 'Create the shipment', href: '/dispatch/desk', perm: ['dispatch.create', 'dispatch.update'] };
    })(),
    'O2C-602': (() => { const sh = ships.find((x) => !x.challanNumber); return sh ? { label: `Issue the delivery challan for ${sh.number}`, href: `/dispatch/desk/shipments/${sh._id}`, perm: ['dispatch.update'] } : { label: 'Open the dispatch desk', href: '/dispatch/desk', perm: ['dispatch.update'] }; })(),
    'O2C-603': { label: 'Raise the tax invoice and e-way bill', href: '/accounts/sales-invoices', perm: ['accounts.create', 'accounts.update'] },
    'O2C-604': { label: 'Check the vehicle out at the gate', href: '/gate/outward', perm: ['gate.update', 'dispatch.update'] },
    'O2C-605': (() => { const sh = ships.find((x) => !x.deliveredAt && !x.acknowledgement); return sh ? { label: `Record delivery (POD) for ${sh.number}`, href: `/dispatch/desk/shipments/${sh._id}`, perm: ['dispatch.update'] } : null; })(),
    'O2C-701': invs[0] ? { label: `Check ${invs[0].number} is posted`, href: L.invoice(invs[0]).href, perm: ['accounts.update', 'accounts.post'] } : { label: 'Raise the tax invoice', href: '/accounts/sales-invoices', perm: ['accounts.create', 'accounts.update'] },
    'O2C-702': invs[0] ? { label: `Check ${invs[0].number} is posted`, href: L.invoice(invs[0]).href, perm: ['accounts.update', 'accounts.post'] } : { label: 'Raise the tax invoice', href: '/accounts/sales-invoices', perm: ['accounts.create', 'accounts.update'] },
    'O2C-703': { label: 'Follow up the payment', href: '/accounts/receivables', perm: ['accounts.update', 'sales.update'] },
    'O2C-704': { label: 'Follow up the payment', href: '/accounts/receivables', perm: ['accounts.update', 'sales.update'] },
    'O2C-705': { label: 'Send a payment reminder', href: '/accounts/receivables', perm: ['accounts.update'] },
    'O2C-706': { label: 'Record the receipt', href: '/sales/receipts', perm: ['accounts.create', 'accounts.update'] },
  };
  for (const s of stages) {
    const g = go[s.code];
    if (g && OPEN_STEP.has(s.status)) s.go = g;
  }
}

/** One order: stages, phases, current step, and the lifecycle record (for its actions). */
export async function deriveOrder(soId, context) {
  const ctx = context ?? await loadContext([soId]);
  const so = ctx.sos[0];
  if (!so || so.deletedAt) return null;
  const policy = await getPolicy();
  const out = deriveOne(ctx, so, policy);
  if (needsCurrentWrite(ctx.lifecycles.get(S(so._id)), out.current)) await refreshCurrent(so._id, out.current);
  return out;
}

/** Many orders, for the board. */
export async function deriveMany(soIds) {
  if (!soIds.length) return [];
  const ctx = await loadContext(soIds);
  const policy = await getPolicy();
  const rows = ctx.sos.filter((s) => !s.deletedAt).map((so) => deriveOne(ctx, so, policy));
  // Current stage was already loaded. Do not send conditional writes for unchanged orders.
  // Bound changed-stage writes to avoid a burst exhausting the Mongo connection pool.
  const changed = rows.filter(r => needsCurrentWrite(ctx.lifecycles.get(S(r.order._id)), r.current));
  for (let i=0;i<changed.length;i+=10) await Promise.all(changed.slice(i,i+10).map(r=>refreshCurrent(r.order._id,r.current)));
  return rows;
}

async function refreshCurrent(soId, current) {
  const now = new Date();
  await OrderLifecycle.updateOne({ salesOrder: soId, 'current.code': { $ne: current.code } }, { $set: { current: { code: current.code, name: current.name, department: current.department, since: now, refreshedAt: now } } }).catch(() => {});
}

export default { loadContext, deriveOne, deriveOrder, deriveMany };
