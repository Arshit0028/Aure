import mongoose from 'mongoose';
import { actuals as woActuals, postedActuals } from './woCostActuals.js';
import { positionOf } from './procurement/poPosition.js';

/**
 * Order costing — what one sales order cost, estimated against actual, read from the documents
 * that carry the money along SO → WO → material issue → production → QC → dispatch → invoice →
 * payment. Read-only: nothing here writes, every figure comes from a posted record.
 *
 * Buckets (before GST — input GST is recoverable, so it is not a cost):
 *
 *   material   per work order, what the store issued at the cost the stock ledger posted it at
 *              (FIFO batch cost), net of returns — material issues and store requisitions. The
 *              WO costing page's own figure (services/woCostActuals.js).
 *              Wastage is shown as a memo: it is already inside issued material.
 *   labour     run time on POSTED production entries at the rate fixed when they were posted
 *              (machine, else work centre). Time with no rate anywhere is counted and flagged.
 *   overhead   the WO cost sheet's other heads, applied to the actual material / works cost; with
 *              no such heads, PROFIT_OVERHEAD_PCT of material + labour (the old flat rule). When
 *              the order's shipments carry freight, the sheet's transport head is replaced by it.
 *   services   service POs raised for the order or its work orders (job work, testing, …):
 *              completed work at the PO rate, or the bill once billed (completed value + GR/IR).
 *              Estimated = the service POs' order value.
 *   freight    outward freight recorded on the order's shipments (dispatched or delivered).
 *   expenses   POSTED expenses booked to the order or one of its work orders.
 *
 * Never counted twice:
 *   - material POs for the order are listed for traceability only — that material is counted
 *     when it is issued to the work order, at its batch cost;
 *   - a service is counted once, from its PO position (completed vs billed), never per bill and
 *     per completion;
 *   - every source is read by document id, once.
 *
 * Missing data is listed, not guessed: no work order, no approved design cost, cost sheet not
 * started, material not issued, issues at zero cost, unrated labour, service work completed but not
 * billed (counted at PO rate), not (fully) invoiced, money still to collect.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const flatOverheadPct = () => Math.max(0, Number(process.env.PROFIT_OVERHEAD_PCT) || 0);

const LIVE_SHIPMENT = ['POSTED', 'COMPLETED', 'DISPATCHED', 'DELIVERED'];
const DONE_WO = ['COMPLETED', 'CLOSED'];

function actualBuckets({ material, labour, overheadLines }, freightOn, overheadPct = flatOverheadPct()) {
  const lines = (overheadLines || []).filter((h) => Number(h.amount) > 0);
  const transport = r2(lines.filter((h) => h.key === 'transport').reduce((t, h) => t + Number(h.amount || 0), 0));
  let overhead;
  let overheadBasis;
  if (lines.length) {
    overhead = r2(lines.reduce((t, h) => t + Number(h.amount || 0), 0) - (freightOn ? transport : 0));
    overheadBasis = 'SHEET_HEADS';
  } else if (overheadPct > 0) {
    overhead = r2(((material + labour) * overheadPct) / 100);
    overheadBasis = 'FLAT_PCT';
  } else {
    overhead = 0;
    overheadBasis = 'NONE';
  }
  return {
    actual: { material, labour, overhead, total: r2(material + labour + overhead) },
    overheadBasis, overheadPct: overheadBasis === 'FLAT_PCT' ? overheadPct : null,
    transportHeadReplaced: freightOn && transport > 0 ? transport : 0,
  };
}

/**
 * Pure: one work order's actual buckets from the costing page's figures. Tested.
 *   a          woCostActuals.actuals() result
 *   freightOn  true when the order's shipments carry freight (the transport head then stands down)
 */
export function woBuckets(a, { freightOn = false, overheadPct = flatOverheadPct() } = {}) {
  const material = r2(a.buckets.material.actual);
  const labour = r2(a.buckets.labour.actual);
  const amounts = actualBuckets({ material, labour, overheadLines: a.overheadLines }, freightOn, overheadPct);
  const est = a.buckets;
  return {
    estimated: { material: r2(est.material.estimated), labour: r2(est.labour.estimated), overhead: r2(est.overhead.estimated), total: r2(est.total.estimated) },
    ...amounts,
    wastage: { qty: r3(a.reconciliation?.wastage?.qty), value: r2(a.reconciliation?.wastage?.value) },
    unratedLabourEntries: a.unratedLabourEntries || 0,
    unratedMinutes: (a.labourLines || []).filter((l) => !l.rate && l.minutes > 0).reduce((t, l) => t + Number(l.minutes || 0), 0),
    labourEntries: (a.labourLines || []).length,
    sheetStatus: a.sheetStatus, estimatedSource: a.estimatedSource,
    materialIssued: (a.materialLines || []).some((l) => Math.abs(l.actualQty) > 0),
    zeroCostIssues: (a.materialLines || []).filter((l) => l.actualQty > 0 && !(l.actualValue > 0)).map((l) => l.sku),
  };
}

/** Pure: the bucket table (estimated / actual / variance) from work orders and direct costs. Tested. */
export function bucketTable({ workOrders = [], services = { estimated: 0, actual: 0 }, freight = 0, expenses = 0 }) {
  const sum = (k, side) => r2(workOrders.reduce((t, w) => t + Number(w[side]?.[k] || 0), 0));
  const row = (estimated, actual) => ({ estimated: estimated == null ? null : r2(estimated), actual: r2(actual), variance: estimated == null ? null : r2(actual - estimated) });
  const out = {
    material: row(sum('material', 'estimated'), sum('material', 'actual')),
    labour: row(sum('labour', 'estimated'), sum('labour', 'actual')),
    overhead: row(sum('overhead', 'estimated'), sum('overhead', 'actual')),
    services: row(services.estimated, services.actual),
    freight: row(null, freight),
    expenses: row(null, expenses),
  };
  const est = r2(out.material.estimated + out.labour.estimated + out.overhead.estimated + out.services.estimated);
  const act = r2(Object.values(out).reduce((t, b) => t + b.actual, 0));
  out.total = { estimated: est, actual: act, variance: r2(act - est) };
  return out;
}

/** Work orders of the order: their costing-page figures, by bucket. */
async function workOrdersFor(soId, fields) {
  return M('WorkOrder').find({ salesOrder: soId, status: { $ne: 'CANCELLED' } }).select(fields).sort({ createdAt: 1 }).lean();
}

export async function orderWorkOrders(soId, { freightOn = false, orders } = {}) {
  const wos = orders || await workOrdersFor(soId, '_id number status quantity producedQty');
  const out = [];
  for (const w of wos) {
    const a = await woActuals(w._id, { brief: true });
    out.push({ _id: w._id, number: w.number, status: w.status, quantity: w.quantity, producedQty: w.producedQty || 0, ...woBuckets(a, { freightOn }) });
  }
  return out;
}

/** Service POs for the order (or its work orders): ordered, completed, billed — one position read per PO. */
export async function orderServices(soId, woIds = []) {
  const pos = await M('PurchaseOrder').find({ poType: 'SERVICE', status: { $nin: ['CANCELLED', 'REJECTED'] }, $or: [{ salesOrder: soId }, ...(woIds.length ? [{ workOrder: { $in: woIds } }] : [])] })
    .select('_id number status date supplier workOrder subTotal grandTotal').populate('supplier', 'name').sort({ date: 1 }).lean();
  const rows = [];
  for (const p of pos) {
    const { position } = await positionOf(p._id);
    const t = position.totals;
    /* Ordered value net of what was short-closed; actual = billed + completed-not-billed (GR/IR) at PO rate. */
    const ordered = r2(Number(t.ordered || 0) - Number(t.shortClosed || 0));
    const actual = r2(Number(t.billedValue || 0) + Math.max(0, Number(t.grni || 0)));
    rows.push({
      _id: p._id, number: p.number, status: p.status, date: p.date, supplier: p.supplier?.name || null, workOrder: p.workOrder || null,
      ordered, completed: r2(t.accepted), billed: r2(t.billedValue), unbilled: r2(Math.max(0, t.grni || 0)), pending: r2(t.pending), actual,
      draft: ['DRAFT', 'PENDING_APPROVAL'].includes(p.status),
    });
  }
  const live = rows.filter((r) => !r.draft);
  return {
    rows,
    estimated: r2(live.reduce((t, r) => t + r.ordered, 0)),
    actual: r2(rows.reduce((t, r) => t + r.actual, 0)),
    unbilled: r2(rows.reduce((t, r) => t + r.unbilled, 0)),
    open: live.filter((r) => r.pending > 0.004).length,
  };
}

/** Shipments of the order: outward freight on those that left. */
export async function orderFreight(soId, woIds = []) {
  const ships = await M('Shipment').find({ $or: [{ salesOrder: soId }, ...(woIds.length ? [{ workOrder: { $in: woIds } }] : [])], status: { $in: LIVE_SHIPMENT } })
    .select('_id number date status freightCost transporter lrNumber').sort({ date: 1 }).lean();
  return {
    rows: ships.map((s) => ({ _id: s._id, number: s.number, date: s.date, status: s.status, freight: r2(s.freightCost), transporter: s.transporter || null, lrNumber: s.lrNumber || null })),
    total: r2(ships.reduce((t, s) => t + Number(s.freightCost || 0), 0)),
    withoutFreight: ships.filter((s) => !(Number(s.freightCost) > 0)).length,
  };
}

/** True when the order's dispatched shipments carry freight (the cost sheet's transport head then stands down). */
export async function freightOnOrder(soId, woIds = []) {
  const or = [...(soId ? [{ salesOrder: oid(soId) }] : []), ...(woIds.length ? [{ workOrder: { $in: woIds.map(oid) } }] : [])];
  if (!or.length) return false;
  return Boolean(await M('Shipment').exists({ $or: or, status: { $in: LIVE_SHIPMENT }, freightCost: { $gt: 0 } }));
}

/** Posted expenses booked to the order or one of its work orders (before GST). */
export async function orderExpenses(soId, woIds = []) {
  const rows = await M('Expense').find({ status: 'POSTED', $or: [{ salesOrder: soId }, ...(woIds.length ? [{ workOrder: { $in: woIds } }] : [])] })
    .select('_id number date category description amount taxAmount account workOrder').populate('account', 'code name').sort({ date: 1 }).lean();
  return {
    rows: rows.map((e) => ({ _id: e._id, number: e.number, date: e.date, category: e.category || null, description: e.description || null, amount: r2(e.amount), account: e.account ? `${e.account.code} ${e.account.name}` : null, workOrder: e.workOrder || null })),
    total: r2(rows.reduce((t, e) => t + Number(e.amount || 0), 0)),
  };
}

/** Pure: what is missing for the cost or profit to be complete. Tested. */
export function missingData({ so, workOrders = [], design = null, services = { rows: [] }, freight = { rows: [], withoutFreight: 0 }, fullyInvoiced, invoiced, money = null }) {
  const out = [];
  const add = (code, severity, message) => out.push({ code, severity, message });
  const live = !['DRAFT', 'CANCELLED', 'REJECTED'].includes(so?.status);
  if (live && !workOrders.length) add('NO_WORK_ORDER', 'warn', 'No work order is raised for this order — production cost cannot be tracked yet.');
  if (!design) add('NO_DESIGN_COST', 'warn', 'Design has not finalised a cost for this order — there is no approved baseline to compare with.');
  else if (design.basis !== 'APPROVED') add('DESIGN_COST_NOT_APPROVED', 'warn', `The design cost (round ${design.round}) is awaiting management approval — not used as the baseline yet.`);
  for (const w of workOrders) {
    if (w.sheetStatus === 'NOT_STARTED') add('NO_COST_SHEET', 'info', `${w.number}: cost sheet not started — its estimate uses automatic material rates and no other heads.`);
    const working = ['IN_PROGRESS', ...DONE_WO].includes(w.status) || (w.producedQty || 0) > 0;
    if (working && !w.materialIssued) add('MATERIAL_NOT_ISSUED', 'warn', `${w.number}: no material issued to it yet — material cost is zero.`);
    if (w.zeroCostIssues?.length) add('ZERO_COST_ISSUE', 'warn', `${w.number}: ${w.zeroCostIssues.join(', ')} issued at zero cost — the batch had no purchase rate.`);
    if (w.unratedLabourEntries > 0) add('UNRATED_LABOUR', 'warn', `${w.number}: ${w.unratedLabourEntries} production entr${w.unratedLabourEntries === 1 ? 'y' : 'ies'} (${Math.round(w.unratedMinutes)} min) with no machine or work-centre hourly rate — that time is not costed.`);
    if (DONE_WO.includes(w.status) && !w.labourEntries) add('NO_LABOUR_BOOKED', 'warn', `${w.number}: completed with no posted production entries — labour is zero.`);
  }
  const unbilled = services.rows.filter((r) => r.unbilled > 0.004);
  if (unbilled.length) add('SERVICE_NOT_BILLED', 'info', `Service work completed but not billed yet on ${unbilled.map((r) => r.number).join(', ')} — counted at the PO rate until the bill is posted.`);
  const openSvc = services.rows.filter((r) => !r.draft && r.pending > 0.004);
  if (openSvc.length) add('SERVICE_OPEN', 'info', `Service still to be completed on ${openSvc.map((r) => r.number).join(', ')} — in the estimate, not yet in actual cost.`);
  if (freight.withoutFreight > 0) add('NO_FREIGHT_RECORDED', 'info', `${freight.withoutFreight} dispatched shipment(s) carry no freight cost — if we paid the freight, record it on the shipment.`);
  if (live && !(invoiced > 0)) add('NOT_INVOICED', 'info', 'Not invoiced yet — revenue is the order value.');
  else if (live && !fullyInvoiced) add('PARTLY_INVOICED', 'info', 'Partly invoiced — revenue is the order value until every line is invoiced.');
  if (money && Number(money.invoiceBalance) > 0.5) add('UNPAID', 'info', `₹${r2(money.invoiceBalance).toLocaleString('en-IN')} of the invoices is still to be received.`);
  return out;
}

/** Posted figures for the portfolio. No estimates or payment history are displayed there. */
export async function portfolioCosts(soId) {
  const orders = await workOrdersFor(soId, '_id status operations.workCenter operations.seq');
  const ids = orders.map(w => w._id);
  const [posted, freight, services, expenses] = await Promise.all([
    postedActuals(orders), orderFreight(soId, ids), orderServices(soId, ids), orderExpenses(soId, ids),
  ]);
  return {
    workOrders: orders.map((wo, index) => ({
      status: wo.status, actualCost: actualBuckets(posted[index], freight.total > 0).actual.total,
    })),
    direct: { services: services.actual, freight: freight.total, expenses: expenses.total },
  };
}

/** The order-level costs outside the work orders, plus the work orders' figures. */
export async function orderCostParts(soId) {
  const wos = await workOrdersFor(soId, '_id number status quantity producedQty');
  const woIds = wos.map((w) => w._id);
  const freight = await orderFreight(soId, woIds);
  const [workOrders, services, expenses] = await Promise.all([
    orderWorkOrders(soId, { freightOn: freight.total > 0, orders: wos }),
    orderServices(soId, woIds),
    orderExpenses(soId, woIds),
  ]);
  return { workOrders, services, freight, expenses, buckets: bucketTable({ workOrders, services, freight: freight.total, expenses: expenses.total }) };
}

/**
 * Everything behind one order's cost, for the drill-down: the bucket table, missing data and the
 * documents — work orders (issues, requisitions, production entries, inspections), purchase
 * orders (service: counted; material: traceability only), shipments, invoices, receipts, expenses.
 */
export async function orderCosting(soId) {
  if (!mongoose.isValidObjectId(S(soId))) throw Object.assign(new Error('Sales order not found.'), { status: 404, statusCode: 404, expose: true });
  const { soProfit } = await import('./soProfit.js');
  const p = await soProfit(soId, { withParts: true });
  const parts = p.costing.parts;
  const woIds = parts.workOrders.map((w) => w._id);

  const [issues, reqs, entries, inspections, matPos] = await Promise.all([
    M('MaterialIssue').find({ workOrder: { $in: woIds } }).select('_id number date status workOrder').sort({ date: 1 }).lean(),
    M('StoreRequisition') ? M('StoreRequisition').find({ workOrder: { $in: woIds } }).select('_id number date status workOrder').sort({ date: 1 }).lean() : [],
    M('ProductionEntry').find({ workOrder: { $in: woIds }, status: 'POSTED' }).select('workOrder runMinutes runCost okQty scrapQty').lean(),
    M('Inspection').find({ referenceType: 'WorkOrder', referenceId: { $in: woIds } }).select('_id number stage verdict status referenceId acceptedQty rejectedQty date').sort({ date: 1 }).lean(),
    M('PurchaseOrder').find({ poType: { $ne: 'SERVICE' }, status: { $nin: ['CANCELLED', 'REJECTED'] }, $or: [{ salesOrder: oid(soId) }, ...(woIds.length ? [{ workOrder: { $in: woIds } }] : [])] })
      .select('_id number status date subTotal receiptStatus billingStatus supplier workOrder').populate('supplier', 'name').sort({ date: 1 }).lean(),
  ]);
  const refIds = [...issues.map((i) => i._id), ...reqs.map((r) => r._id)];
  const ledger = refIds.length ? await M('StockLedgerEntry').aggregate([
    { $match: { referenceId: { $in: refIds } } },
    { $group: { _id: '$referenceId', value: { $sum: { $cond: [{ $eq: ['$direction', 'OUT'] }, { $ifNull: ['$value', 0] }, { $multiply: [-1, { $ifNull: ['$value', 0] }] }] } }, lines: { $sum: 1 } } },
  ]) : [];
  const valueOf = new Map(ledger.map((l) => [S(l._id), r2(l.value)]));
  const byWo = (list, key = 'workOrder') => (id) => list.filter((x) => S(x[key]) === S(id));

  const workOrders = parts.workOrders.map((w) => {
    const pe = byWo(entries)(w._id);
    return {
      ...w,
      materialIssues: byWo(issues)(w._id).map((i) => ({ _id: i._id, number: i.number, date: i.date, status: i.status, value: valueOf.get(S(i._id)) ?? 0 })),
      storeRequisitions: byWo(reqs)(w._id).map((r) => ({ _id: r._id, number: r.number, date: r.date, status: r.status, value: valueOf.get(S(r._id)) ?? 0 })),
      production: { entries: pe.length, minutes: pe.reduce((t, e) => t + Number(e.runMinutes || 0), 0), okQty: r3(pe.reduce((t, e) => t + Number(e.okQty || 0), 0)), scrapQty: r3(pe.reduce((t, e) => t + Number(e.scrapQty || 0), 0)) },
      inspections: byWo(inspections, 'referenceId')(w._id).map((i) => ({ _id: i._id, number: i.number, stage: i.stage, verdict: i.verdict || null, status: i.status, accepted: i.acceptedQty || 0, rejected: i.rejectedQty || 0 })),
    };
  });

  return {
    salesOrder: p.salesOrder,
    revenue: { orderValue: p.orderValue, invoiced: p.invoiced, revenue: p.revenue, basis: p.revenueBasis, fullyInvoiced: p.fullyInvoiced },
    design: p.design,
    buckets: p.costing.buckets,
    wastage: p.costing.wastage,
    profit: {
      estimated: p.plannedProfit, estimatedMarginPct: p.plannedMarginPct,
      expected: p.expectedProfit, expectedMarginPct: p.expectedMarginPct,
      actual: p.profit, actualMarginPct: p.marginPct, costComplete: p.costComplete,
    },
    missing: p.costing.missing,
    links: {
      workOrders,
      purchaseOrders: [
        ...parts.services.rows.map((r) => ({ ...r, poType: 'SERVICE', counted: r.draft ? 'NOT_YET' : 'SERVICES' })),
        ...matPos.map((m) => ({ _id: m._id, number: m.number, poType: 'MATERIAL', status: m.status, date: m.date, supplier: m.supplier?.name || null, ordered: r2(m.subTotal), receiptStatus: m.receiptStatus, billingStatus: m.billingStatus, workOrder: m.workOrder || null, counted: 'VIA_MATERIAL_ISSUES' })),
      ],
      shipments: parts.freight.rows,
      expenses: parts.expenses.rows,
      invoices: p.invoices,
      receipts: p.money?.receipts || [],
    },
    money: p.money ? { received: p.money.received, invoiceBalance: p.money.invoiceBalance, toCollect: p.money.toCollect } : null,
  };
}

/** Open sales orders and work orders to book an order expense to (Finance › Expenses). */
export async function costTargets(kind, { q } = {}) {
  const text = String(q || '').trim().slice(0, 40);
  const rx = text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  if (kind === 'work-orders') {
    const rows = await M('WorkOrder').find({ status: { $nin: ['CANCELLED'] }, ...(rx ? { number: rx } : {}) }).select('number status salesOrderNumber').sort({ _id: -1 }).limit(200).lean();
    return rows.map((w) => ({ _id: w._id, number: w.number, label: `${w.number}${w.salesOrderNumber ? ` · ${w.salesOrderNumber}` : ''} · ${String(w.status).toLowerCase().replace(/_/g, ' ')}` }));
  }
  const rows = await M('SalesOrder').find({ status: { $nin: ['DRAFT', 'CANCELLED', 'REJECTED'] }, ...(rx ? { number: rx } : {}) }).select('number status customer').populate('customer', 'name').sort({ _id: -1 }).limit(200).lean();
  return rows.map((o) => ({ _id: o._id, number: o.number, label: `${o.number}${o.customer?.name ? ` · ${o.customer.name}` : ''}` }));
}

export default { woBuckets, bucketTable, missingData, orderWorkOrders, orderServices, orderFreight, freightOnOrder, orderExpenses, orderCostParts, orderCosting, costTargets };
