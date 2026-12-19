import mongoose from 'mongoose';
import { loadContext, deriveOne } from './derive.js';
import { getPolicy } from './policy.js';
import { OrderLifecycle } from '../../models/orderLifecycle.js';
import { shopfloorOf } from '../shopfloors.js';

/**
 * The sales order's journey — the O2C control tower.
 *
 * O2C tracks; it does no work. Every figure here is read from the documents each department keeps
 * in its own module (sales order, design records, work orders, inspections, shipments, invoices,
 * receipts), joined on the one sales-order id, so nothing is copied and nothing can disagree.
 *
 * The plant's 49 detailed steps (stages.js) roll up into the eight stages management follows:
 *
 *   SO received  O2C-101 … 110      Sales
 *   Design       O2C-201 … 309      Design (review, drawings, BOM, final cost, approval, handover)
 *   Production   O2C-401 … 501      Production (plan, material, build)
 *   Quality      O2C-502 … 505      Quality (stage and final inspection, PDI)
 *   Dispatch     O2C-601, 602, 604, 605   Dispatch
 *   Invoice      O2C-603, 701, 702  Accounts
 *   Payment      O2C-703 … 706      Accounts
 *   Closed       O2C-707            Sales
 */

export const JOURNEY = [
  { key: 'SO_RECEIVED', label: 'SO received', department: 'Sales', codes: (c) => c >= 101 && c <= 110 },
  { key: 'DESIGN', label: 'Design', department: 'Design', codes: (c) => c >= 201 && c <= 309 },
  { key: 'PRODUCTION', label: 'Production', department: 'Production', codes: (c) => (c >= 401 && c <= 407) || c === 501 },
  { key: 'QUALITY', label: 'Quality', department: 'Quality', codes: (c) => c >= 502 && c <= 505 },
  { key: 'DISPATCH', label: 'Dispatch', department: 'Dispatch', codes: (c) => [601, 602, 604, 605].includes(c) },
  { key: 'INVOICE', label: 'Invoice', department: 'Accounts', codes: (c) => [603, 701, 702].includes(c) },
  { key: 'PAYMENT', label: 'Payment', department: 'Accounts', codes: (c) => c >= 703 && c <= 706 },
  { key: 'CLOSED', label: 'Closed', department: 'Sales', codes: (c) => c === 707 },
];
const num = (code) => Number(String(code).replace('O2C-', ''));
export const journeyOfCode = (code) => JOURNEY.find((j) => j.codes(num(code)))?.key || 'SO_RECEIVED';

const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const M = (n) => mongoose.models[n];
const OFF = ['NOT_TAKEN', 'NOT_APPLICABLE', 'SKIPPED'];
const ACTIVE = ['IN_PROGRESS', 'ATTENTION'];
const first = (dates) => dates.filter(Boolean).map((d) => new Date(d)).sort((a, b) => a - b)[0] || null;
const last = (dates) => dates.filter(Boolean).map((d) => new Date(d)).sort((a, b) => b - a)[0] || null;

/**
 * Pure: the eight journey stages from a derived order (derive.js deriveOne). Tested.
 * DONE when every step that applies is done; ATTENTION when one is stuck; IN_PROGRESS when work has
 * started; WAITING when not reached; SKIPPED when none of its steps applied or was recorded.
 */
export function journeyOf(derived) {
  const currentKey = derived.order?.status === 'CANCELLED' ? 'SO_RECEIVED' : journeyOfCode(derived.current.code);
  const stages = JOURNEY.map((j) => {
    const mine = derived.stages.filter((s) => j.codes(num(s.code)));
    const counted = mine.filter((s) => !OFF.includes(s.status));
    const done = counted.filter((s) => s.status === 'DONE');
    let status;
    if (!counted.length) status = mine.some((s) => s.status === 'SKIPPED') ? 'SKIPPED' : 'WAITING';
    else if (done.length === counted.length) status = 'DONE';
    else if (counted.some((s) => s.status === 'ATTENTION')) status = 'ATTENTION';
    else if (counted.some((s) => ACTIVE.includes(s.status)) || done.length) status = 'IN_PROGRESS';
    else status = 'WAITING';
    /* The stage the order is at reads as in progress even when its first step has not started. */
    if (j.key === currentKey && status === 'WAITING') status = 'IN_PROGRESS';
    return {
      key: j.key, label: j.label, department: j.department, status,
      done: done.length, total: counted.length,
      startedAt: first(mine.map((s) => s.at)), completedAt: status === 'DONE' ? last(done.map((s) => s.at)) : null,
      attention: mine.filter((s) => s.status === 'ATTENTION').map((s) => ({ code: s.code, name: s.name, summary: s.summary })),
    };
  });
  return { stages, current: currentKey };
}

/** The journey of many orders (the board), from one batched load. */
export async function journeys(soIds) {
  if (!soIds.length) return new Map();
  const ctx = await loadContext(soIds);
  const policy = await getPolicy();
  const out = new Map();
  for (const so of ctx.sos) if (!so.deletedAt) out.set(S(so._id), journeyOf(deriveOne(ctx, so, policy)));
  return out;
}

const fileOf = (f) => (f ? { name: f.originalName || f.filename || 'file', url: f.secureUrl || f.url || null, mimeType: f.mimeType || '' } : null);

/**
 * Everything about one sales order, consolidated from the modules, read-only.
 * `see` says what this person may see: profit figures need profit.read or approvals.approve; the
 * design cost needs costing / design rights as well.
 */
export async function controlTower(soId, { see = {}, designOnly = false, context } = {}) {
  const ctx = context ?? await loadContext([soId]);
  const so = ctx.sos[0];
  if (!so || so.deletedAt) return null;
  const policy = await getPolicy();
  const derived = deriveOne(ctx, so, policy);
  const { stages: journey, current: currentKey } = journeyOf(derived);
  const lc = ctx.lifecycles.get(S(so._id)) || (await OrderLifecycle.findOne({ salesOrder: so._id }).lean()) || {};

  const full = await M('SalesOrder').findById(so._id).select('number date status customer customerPoNumber customerPoDate deliveryDate grandTotal taxableValue owner createdBy confirmedAt confirmedBy lines.item lines.description lines.quantity lines.rate lines.uom closedAt').populate('customer', 'name code').populate('lines.item', 'sku name').lean();
  const wos = (ctx.wos.get(S(so._id)) || []).sort((a, b) => String(a.number).localeCompare(String(b.number)));
  const woIds = wos.map((w) => w._id);

  /* ---- design records ---- */
  const woFull = woIds.length ? await M('WorkOrder').find({ _id: { $in: woIds } })
    .select('number item quantity producedQty status productionStage orderPackage packageRef designPackage designRevision designRevisionNo bom bomVersion plannedStart plannedEnd actualStart actualEnd materialStatus sentToInspectionAt qcApprovedAt releasedToFgQty dispatchedQty requiredBy movedToProductionAt')
    .populate('item', 'sku name category subCategory specSheet').lean() : [];
  const pkgIds = woFull.map((w) => w.designPackage).filter(Boolean);
  const pkgs = new Map((pkgIds.length ? await M('DesignPackage').find({ _id: { $in: pkgIds } }).select('code number title status orderPackage').lean() : []).map((p) => [S(p._id), p]));
  const revIds = woFull.map((w) => w.designRevision).filter(Boolean);
  const revs = new Map((revIds.length ? await M('DesignRevision').find({ _id: { $in: revIds } }).select('revisionNo status package drawings cadFiles approval.approvedAt frozenAt').populate('drawings cadFiles', 'originalName secureUrl mimeType').lean() : []).map((r) => [S(r._id), r]));
  /* A revision may belong to a package the work order does not point at (product-level design). */
  const extraPkg = [...revs.values()].map((r) => r.package).filter((p) => p && !pkgs.has(S(p)));
  if (extraPkg.length) for (const p of await M('DesignPackage').find({ _id: { $in: extraPkg } }).select('code title status').lean()) pkgs.set(S(p._id), p);
  const bomIds = woFull.map((w) => w.bom).filter(Boolean);
  const boms = new Map((bomIds.length ? await M('Bom').find({ _id: { $in: bomIds } }).select('code number version status approval.approvedAt').lean() : []).map((b) => [S(b._id), b]));

  const rounds = lc.costing?.rounds || [];
  const approved = [...rounds].reverse().find((r) => r.status === 'APPROVED');
  const pending = [...rounds].reverse().find((r) => r.status === 'SUBMITTED');
  const roundView = (r) => (r ? { round: r.round, status: r.status, orderValue: r2(r.orderValue), totalCost: r2(r.totalCost), margin: r2(r.margin), marginPct: r.marginPct, submittedAt: r.submittedAt, submittedByName: r.submittedByName, decidedAt: r.decidedAt || null, decidedByName: r.decidedByName || null } : null);

  const design = {
    handover: lc.designHandover?.at ? { at: lc.designHandover.at, byName: lc.designHandover.byName, acknowledgedAt: lc.designHandover.acknowledgedAt || null, acknowledgedByName: lc.designHandover.acknowledgedByName || null } : null,
    technicalReview: lc.technicalReview?.round ? { status: lc.technicalReview.status, round: lc.technicalReview.round, at: lc.technicalReview.at, byName: lc.technicalReview.byName } : null,
    workOrders: woFull.map((w) => {
      const rev = revs.get(S(w.designRevision));
      const pkg = pkgs.get(S(w.designPackage)) || (rev ? pkgs.get(S(rev.package)) : null);
      const bom = boms.get(S(w.bom));
      return {
        workOrder: { _id: w._id, number: w.number }, item: w.item ? { sku: w.item.sku, name: w.item.name } : null,
        /* The order package (BOM & Design package + WO package) this work order belongs to. */
        package: w.orderPackage ? { _id: w.orderPackage, ref: w.packageRef } : null,
        designNo: pkg?.number || pkg?.code || null, designTitle: pkg?.title || null,
        designForOrder: Boolean(pkg?.orderPackage) && S(pkg.orderPackage) === S(w.orderPackage),
        revision: rev ? { revisionNo: rev.revisionNo || w.designRevisionNo, status: rev.status, approvedAt: rev.approval?.approvedAt || null } : (w.designRevisionNo ? { revisionNo: w.designRevisionNo, status: null } : null),
        drawings: [...(rev?.drawings || []), ...(rev?.cadFiles || [])].map(fileOf).filter(Boolean),
        bom: bom ? { _id: bom._id, number: bom.number || bom.code, code: bom.code, version: w.bomVersion ?? bom.version, status: bom.status } : null,
      };
    }),
    finalizedCost: see.designCost ? (approved ? { ...roundView(approved), basis: 'APPROVED' } : pending ? { ...roundView(pending), basis: 'AWAITING_APPROVAL' } : null) : undefined,
    costingStatus: lc.costing?.status || 'NOT_SUBMITTED',
    freeze: lc.freeze?.at ? { at: lc.freeze.at, byName: lc.freeze.byName } : null,
    productionHandover: lc.productionHandover?.at ? { at: lc.productionHandover.at, byName: lc.productionHandover.byName, acknowledgedAt: lc.productionHandover.acknowledgedAt || null, acknowledgedByName: lc.productionHandover.acknowledgedByName || null } : null,
  };

  const orderView = users => ({
      _id: so._id, number: so.number, date: full?.date, status: so.status, customer: full?.customer || null,
      customerPoNumber: full?.customerPoNumber || null, customerPoDate: full?.customerPoDate || null, deliveryDate: full?.deliveryDate || null,
      grandTotal: r2(full?.grandTotal), taxableValue: r2(full?.taxableValue), confirmedAt: so.confirmedAt || null, closedAt: full?.closedAt || null,
      owner: users.get(S(full?.owner)) || users.get(S(full?.createdBy)) || null,
      lines: (full?.lines || []).map((l) => ({ item: l.item ? `${l.item.sku} — ${l.item.name}${l.description && l.description !== l.item.name ? ` · ${l.description}` : ''}` : l.description, quantity: l.quantity, rate: l.rate })),
    });

  // The Design desk returns only these three sections. In particular it never
  // needs the per-work-order profit calculation, even for management viewers.
  if (designOnly) {
    const ids = [full?.owner, full?.createdBy].filter(Boolean);
    const owners = ids.length ? await M('User').find({ _id: { $in: ids } }).select('name').lean() : [];
    const users = new Map(owners.map(u => [S(u._id), u.name]));
    return { order: orderView(users), design, sees: { profit: Boolean(see.profit), designCost: Boolean(see.designCost) } };
  }

  /* ---- production ---- */
  const production = {
    planning: lc.planning?.status === 'PLANNED' ? { at: lc.planning.at, byName: lc.planning.byName } : null,
    workOrders: woFull.map((w) => ({
      _id: w._id, number: w.number, item: w.item ? { sku: w.item.sku, name: w.item.name } : null, shopfloor: shopfloorOf(w.item).label,
      quantity: w.quantity, producedQty: w.producedQty || 0, status: w.status, productionStage: w.productionStage, materialStatus: w.materialStatus,
      plannedStart: w.plannedStart || null, plannedEnd: w.plannedEnd || null, actualStart: w.actualStart || null, actualEnd: w.actualEnd || null,
      sentToQualityAt: w.sentToInspectionAt || null, qcApprovedAt: w.qcApprovedAt || null, requiredBy: w.requiredBy || null,
    })),
  };

  /* ---- quality: inspections on the order's work orders, and the PDI reports ---- */
  const inspections = woIds.length ? await M('Inspection').find({ referenceType: 'WorkOrder', referenceId: { $in: woIds } })
    .select('number stage verdict status referenceId date createdAt updatedAt inspector acceptedQty rejectedQty reports').populate('reports.file', 'originalName secureUrl mimeType').populate('inspector', 'name').sort({ createdAt: 1 }).lean() : [];
  const woNo = new Map(woFull.map((w) => [S(w._id), w.number]));
  const reworks = woIds.length ? await M('ReworkOrder')?.find({ workOrder: { $in: woIds } }).select('number status stage').lean() || [] : [];
  const quality = {
    inspections: inspections.map((i) => ({ _id: i._id, number: i.number, stage: i.stage, verdict: i.verdict, status: i.status, workOrder: woNo.get(S(i.referenceId)) || null, at: i.date || i.updatedAt || i.createdAt, inspector: i.inspector?.name || null, acceptedQty: i.acceptedQty, rejectedQty: i.rejectedQty })),
    pdiReports: inspections.flatMap((i) => (i.reports || []).filter((r) => ['PDI', 'ROUTINE_TEST', 'ROUTINE_TEST_CERT', 'TYPE_TEST'].includes(r.type)).map((r) => ({
      type: r.type, inspection: i.number, inspectionId: i._id, workOrder: woNo.get(S(i.referenceId)) || null, number: r.number || null, issuedAt: r.issuedAt || r.uploadedAt || null,
      file: fileOf(r.file) || (r.name ? { name: r.name, url: null } : null),
    }))),
    openRework: reworks.filter((r) => !['CLOSED', 'CANCELLED'].includes(r.status)).map((r) => ({ number: r.number, status: r.status, stage: r.stage })),
  };

  /* ---- dispatch ---- */
  const ships = await M('Shipment').find({ salesOrder: so._id, status: { $ne: 'CANCELLED' } })
    .select('number status date plannedDate mode transporter vehicleNumber driverName lrNumber lrDate ewayBillNumber ewayExemptReason packing challanNumber gatePass gateOut dispatchedAt deliveredAt acknowledgement transitStatus documents salesInvoiceNumber lines.quantity lines.name packages')
    .populate('documents.file', 'originalName secureUrl mimeType').sort({ createdAt: 1 }).lean();
  const dispatch = {
    shipments: ships.map((s) => ({
      _id: s._id, number: s.number, status: s.status, date: s.date, plannedDate: s.plannedDate || null, mode: s.mode || null,
      quantity: (s.lines || []).reduce((t, l) => t + Number(l.quantity || 0), 0),
      transporter: s.transporter || null, vehicleNumber: s.gateOut?.vehicleNumber || s.vehicleNumber || null, driverName: s.driverName || null,
      lrNumber: s.lrNumber || null, lrDate: s.lrDate || null, ewayBillNumber: s.ewayBillNumber || null, ewayExemptReason: s.ewayExemptReason || null,
      packingListNo: s.packing?.packingListNo || null, packedAt: s.packing?.at || null, packages: (s.packages || []).length,
      challanNumber: s.challanNumber || null, gatePass: s.gatePass?.number || null, gateOutAt: s.gateOut?.at || null,
      dispatchedAt: s.dispatchedAt || null, deliveredAt: s.deliveredAt || s.acknowledgement?.at || null, transitStatus: s.transitStatus,
      invoiceNumber: s.salesInvoiceNumber || null,
      documents: (s.documents || []).map((d) => ({ kind: d.kind, name: d.name || d.file?.originalName || d.kind, url: d.file?.secureUrl || null, at: d.at })),
    })),
  };

  /* ---- invoice and payment ---- */
  const invoices = (ctx.invoices.get(S(so._id)) || []).sort((a, b) => new Date(a.date) - new Date(b.date));
  const invIds = new Set(invoices.map((i) => S(i._id)));
  const receipts = ctx.receipts.filter((r) => S(r.salesOrder) === S(so._id) || (r.allocations || []).some((a) => invIds.has(S(a.invoice)) && !a.reversedAt));
  const sum = (rows, k) => r2(rows.reduce((t, r) => t + Number(k(r) || 0), 0));
  const outstanding = sum(invoices.filter((i) => i.status === 'POSTED'), (i) => i.outstanding);
  const overdue = invoices.filter((i) => i.status === 'POSTED' && Number(i.outstanding || 0) > 0.005 && i.dueDate && new Date(i.dueDate) < new Date());
  const finance = {
    invoices: invoices.map((i) => ({ _id: i._id, number: i.number, date: i.date, status: i.status, total: r2(i.grandTotal), paid: r2(i.amountPaid), outstanding: r2(i.outstanding), dueDate: i.dueDate || null, overdue: overdue.includes(i) })),
    receipts: receipts.map((r) => ({ _id: r._id, number: r.number, date: r.date, amount: r2(r.amount) })),
    totals: { orderValue: r2(full?.grandTotal), invoiced: sum(invoices, (i) => i.grandTotal), received: sum(receipts, (r) => r.amount), outstanding, overdue: sum(overdue, (i) => i.outstanding) },
    invoiceStatus: !invoices.length ? 'NOT_INVOICED' : so.invoiceStatus === 'INVOICED' ? 'INVOICED' : 'PARTLY_INVOICED',
    paymentStatus: !invoices.length ? 'NOT_DUE' : outstanding <= 0.005 && so.invoiceStatus === 'INVOICED' ? 'PAID' : overdue.length ? 'OVERDUE' : outstanding > 0.005 ? 'DUE' : 'PART_PAID',
  };

  /* ---- profitability: revenue against the design-finalised cost, then the actual cost ---- */
  let profitability = null;
  if (see.profit) {
    const { soProfit } = await import('../soProfit.js');
    const p = await soProfit(so._id).catch(() => null);
    if (p) profitability = { revenue: p.revenue, revenueBasis: p.revenueBasis, designCost: p.designCost, designBasis: p.designBasis, expectedProfit: p.expectedProfit, expectedMarginPct: p.expectedMarginPct, actualCost: p.actualCost, costStarted: p.costStarted, costComplete: p.costComplete, costVariance: p.costVariance, costVariancePct: p.costVariancePct, actualProfit: p.profit, marginPct: p.marginPct };
  }

  /* ---- who is on it: the department of each stage and the person recorded on its documents ---- */
  const userIds = [full?.owner, full?.createdBy, ...ships.map((s) => s.dispatchedBy)].filter(Boolean);
  const users = new Map((userIds.length ? await M('User').find({ _id: { $in: userIds } }).select('name').lean() : []).map((u) => [S(u._id), u.name]));
  const lastInsp = inspections.at(-1);
  const person = {
    SO_RECEIVED: users.get(S(full?.owner)) || users.get(S(full?.createdBy)) || null,
    DESIGN: lc.designHandover?.acknowledgedByName || lc.technicalReview?.byName || rounds.at(-1)?.submittedByName || null,
    PRODUCTION: lc.productionHandover?.acknowledgedByName || lc.planning?.byName || null,
    QUALITY: lastInsp?.inspector?.name || null,
    DISPATCH: ships.at(-1)?.dispatchedByName || ships.at(-1)?.gateOut?.byName || ships.at(-1)?.packing?.byName || null,
    INVOICE: null, PAYMENT: null,
    CLOSED: lc.closure?.byName || null,
  };
  for (const j of journey) j.person = person[j.key] || null;
  const cur = journey.find((j) => j.key === currentKey);

  /* ---- documents in one list, each from the module that keeps it ---- */
  const life = (await import('./lifecycle.js')).default;
  const soDocs = await life.orderDocuments(so._id).catch(() => []);
  const documents = [
    ...soDocs.map((d) => ({
      group: 'Sales order', kind: d.docType, name: d.title || d.docType, reference: d.reference || null, approval: d.approval?.status || null,
      businessDocument: { _id: d._id, url: `/api/business-documents/SalesOrder/${S(so._id)}/${S(d._id)}/file`, file: { name: d.file?.name || 'document', mimeType: d.file?.mimeType || '', previewable: /^(application\/pdf|image\/)/.test(d.file?.mimeType || '') } },
    })),
    ...design.workOrders.flatMap((w) => w.drawings.map((f) => ({ group: 'Design', kind: 'DRAWING', name: f.name, reference: [w.designNo, w.revision?.revisionNo].filter(Boolean).join(' · ') || w.workOrder.number, url: f.url }))),
    ...quality.pdiReports.filter((r) => r.file).map((r) => ({ group: 'Quality', kind: r.type, name: r.file.name, reference: r.number || r.inspection, url: r.file.url })),
    ...dispatch.shipments.flatMap((s) => s.documents.map((d) => ({ group: 'Dispatch', kind: d.kind, name: d.name, reference: s.number, url: d.url }))),
  ];

  return {
    order: orderView(users),
    enforced: derived.enforced,
    routing: {
      parallelPlanning: Boolean(policy.parallelDesignActive && so.confirmedAt && !['CANCELLED','CLOSED'].includes(so.status)),
      until: policy.parallelDesignUntil || null,
      directForward: Boolean(lc.directForward?.at),
    },
    current: { journey: currentKey, label: cur?.label, department: cur?.department, person: cur?.person || null, status: cur?.status, code: derived.current.code, step: derived.current.name, stepDepartment: derived.current.department, summary: derived.current.summary },
    journey,
    attention: derived.attention,
    design, production, quality, dispatch, finance, profitability,
    sees: { profit: Boolean(see.profit), designCost: Boolean(see.designCost) },
    documents,
    steps: derived.stages.map((s) => ({ code: s.code, name: s.name, department: s.department, journey: journeyOfCode(s.code), status: s.status, answer: s.answer, summary: s.summary, at: s.at, by: s.by, evidence: s.evidence })),
    history: [...(lc.history || [])].reverse().slice(0, 200).map((h) => ({ code: h.code, journey: h.code ? journeyOfCode(h.code) : null, event: h.event, note: h.note, at: h.at, byName: h.byName })),
  };
}

export default { JOURNEY, journeyOf, journeyOfCode, journeys, controlTower };
