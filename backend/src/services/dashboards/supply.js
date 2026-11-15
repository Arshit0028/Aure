import { r2, pct, kpi, drill, notice, previous, delta, words, fold, find, agg, S, isId, oid } from './kit.js';
import {
  requisitions, rfqs, supplierQuotes, purchaseOrders, gateEntries, grns, incomingInspections, vendorBills, supplierPayments, suppliers, supplierStats,
  stock, stockLedger, storeRequisitions, stockByItem, workOrders, AGE_BUCKETS,
} from './drills.js';
import { countOf, sumOf, groupOf, sample, trendOf, approvalsFor, pendingApprovals } from './common.js';

/**
 * Supply: Purchase, Vendors, Inventory / Stores.
 * PO and receipt values are excluding GST; bills and payments are as booked (incl. GST).
 */

const PURCHASE = ['purchase.read'];
const purchaseApprovals = approvalsFor(['PurchaseOrder', 'MaterialRequest', 'VendorBill', 'SupplierPayment'], PURCHASE);
const step = (key, label, count, d, { value = null, hint = null } = {}) => ({ key, label, count, value, tone: count ? null : 'muted', hint, drill: d });
const oidOf = (v) => (isId(v) ? oid(v) : null);
/** Accepted value of a GRN: accepted (else received) quantity × rate, over its lines. */
const GRN_VALUE = { $reduce: { input: { $ifNull: ['$lines', []] }, initialValue: 0, in: { $add: ['$$value', { $multiply: [{ $ifNull: ['$$this.acceptedQty', { $ifNull: ['$$this.receivedQty', 0] }] }, { $ifNull: ['$$this.rate', 0] }] }] } } };
const named = async (model, ids) => new Map((ids.length ? await find(model, { _id: { $in: ids } }, { select: 'name code', limit: 100 }) : []).map((d) => [S(d._id), d.name || d.code]));

/** Receipts in the period that met the PO's expected date (POs with no expected date left out). */
async function receiptOnTime(ctx) {
  const match = { status: { $ne: 'CANCELLED' }, date: { $gte: ctx.period.from, $lt: ctx.period.to }, ...(ctx.filters.supplier ? { supplier: oidOf(ctx.filters.supplier) } : {}) };
  const [r] = await agg('Grn', [{ $match: match },
    { $lookup: { from: 'purchaseorders', localField: 'purchaseOrder', foreignField: '_id', as: 'po', pipeline: [{ $project: { expectedDate: 1 } }] } },
    { $project: { date: 1, exp: { $arrayElemAt: ['$po.expectedDate', 0] } } }, { $match: { exp: { $ne: null } } },
    { $group: { _id: null, n: { $sum: 1 }, ok: { $sum: { $cond: [{ $lte: [{ $dateTrunc: { date: '$date', unit: 'day', timezone: 'Asia/Kolkata' } }, { $dateTrunc: { date: '$exp', unit: 'day', timezone: 'Asia/Kolkata' } }] }, 1, 0] } } } }]);
  return { dated: r?.n || 0, onTime: r?.ok || 0, pct: pct(r?.ok || 0, r?.n || 0) };
}

/** Incoming rejection rate in the period: rejected ÷ received quantity at incoming inspection. */
async function rejectionRate(ctx) {
  const match = { inspectedAt: { $gte: ctx.period.from, $lt: ctx.period.to }, ...(ctx.filters.supplier ? { supplier: oidOf(ctx.filters.supplier) } : {}) };
  const [r] = await agg('IncomingInspection', [{ $match: match }, { $unwind: '$lines' }, { $group: { _id: null, rec: { $sum: { $ifNull: ['$lines.receivedQty', 0] } }, rej: { $sum: { $ifNull: ['$lines.rejectedQty', 0] } } } }]);
  return { received: r2(r?.rec), rejected: r2(r?.rej), pct: pct(r?.rej || 0, r?.rec || 0) };
}

/** Payables ageing from bill due dates. */
async function payableAgeing(ctx) {
  const items = await Promise.all(AGE_BUCKETS.map(async (b) => {
    const s = await sumOf(ctx, vendorBills, { view: 'outstanding', bucket: b.key }, '$outstanding');
    return { key: b.key, label: b.label, value: s.value, count: s.count, drill: drill('bills', { view: 'outstanding', bucket: b.key }) };
  }));
  return { key: 'ageing', title: 'Payables ageing', hint: 'Outstanding on posted vendor bills by days past the due date.', format: 'money', kind: 'bars', items };
}

/* ======================================================================= Purchase */

const purchase = {
  id: 'purchase', title: 'Purchase', subtitle: 'Requisitions to payment: approvals, orders, receipts and bills', group: 'Supply chain', icon: 'ShoppingCart',
  perms: PURCHASE, filters: ['supplier', 'item', 'material'],
  drills: { requisitions, rfqs, supplierQuotes, purchaseOrders, gateEntries, grns, incomingInspections, bills: vendorBills, payments: supplierPayments, approvals: purchaseApprovals },
  async build(ctx) {
    const prev = previous(ctx);
    /* The sections are independent, so they are started together and read as they
       arrive: the screen waits for the slowest, not for the sum of all of them. */
    const p_kpis = ctx.safe('kpis', async () => {
      const [raised, raisedP, open, overdue, toOrder, received, otd, payable, exceptions] = await Promise.all([
        sumOf(ctx, purchaseOrders, { view: 'all' }, '$subTotal'), sumOf(prev, purchaseOrders, { view: 'all' }, '$subTotal'), sumOf(ctx, purchaseOrders, { view: 'open' }, '$subTotal'),
        countOf(ctx, purchaseOrders, { view: 'overdue' }), countOf(ctx, requisitions, { view: 'toOrder' }), sumOf(ctx, grns, { view: 'all' }, GRN_VALUE),
        receiptOnTime(ctx), sumOf(ctx, vendorBills, { view: 'outstanding' }, '$outstanding'), countOf(ctx, vendorBills, { view: 'exceptions' }),
      ]);
      return [
        kpi('raised', 'Purchase orders raised', raised.value, { format: 'money', sub: `${raised.count} POs`, delta: delta(ctx, raised.value, raisedP.value, 'flat'), drill: drill('purchaseOrders', { view: 'all' }), hint: 'Value (excl. GST) of POs dated in the period, drafts and cancelled left out.' }),
        kpi('open', 'Material awaited', open.value, { format: 'money', sub: `${open.count} open POs`, drill: drill('purchaseOrders', { view: 'open' }) }),
        kpi('overdue', 'Late purchase orders', overdue, { tone: overdue ? 'alert' : 'good', sub: 'past expected date', drill: drill('purchaseOrders', { view: 'overdue' }) }),
        kpi('toOrder', 'Requisitions to order', toOrder, { tone: toOrder ? 'warn' : null, sub: 'approved, not fully ordered', drill: drill('requisitions', { view: 'toOrder' }) }),
        kpi('received', 'Material received', received.value, { format: 'money', sub: `${received.count} GRNs`, drill: drill('grns', { view: 'all' }), hint: 'Accepted quantity × PO rate on GRNs dated in the period.' }),
        kpi('otd', 'Vendor on-time', otd.pct, { format: 'pct', sub: `${otd.onTime} of ${otd.dated} receipts on time`, tone: otd.pct == null ? null : otd.pct >= 90 ? 'good' : otd.pct >= 75 ? 'warn' : 'alert', drill: drill('grns', { view: 'all' }), hint: 'GRNs dated on or before their PO\'s expected date.' }),
        kpi('payable', 'Payables', payable.value, { format: 'money', sub: `${payable.count} bills open`, drill: drill('bills', { view: 'outstanding' }) }),
        kpi('exceptions', 'Bill match exceptions', exceptions, { tone: exceptions ? 'warn' : 'good', sub: 'PO / GRN / bill mismatch', drill: drill('bills', { view: 'exceptions' }) }),
      ];
    });
    const p_flow = ctx.safe('flow', async () => {
      const [pr, appr, rfqWait, quotes, compare, po, awaited, gate, qc, bill, pay] = await Promise.all([
        countOf(ctx, requisitions, { view: 'draft' }), countOf(ctx, requisitions, { view: 'pendingApproval' }), countOf(ctx, rfqs, { view: 'awaitingQuotes' }),
        countOf(ctx, supplierQuotes, { view: 'open' }), countOf(ctx, rfqs, { view: 'toCompare' }),
        countOf(ctx, purchaseOrders, { view: 'draft' }).then(async (n) => n + await countOf(ctx, purchaseOrders, { view: 'pendingApproval' })),
        countOf(ctx, purchaseOrders, { view: 'open' }), countOf(ctx, gateEntries, { view: 'open' }), countOf(ctx, grns, { view: 'qcPending' }),
        countOf(ctx, purchaseOrders, { view: 'toBill' }), sumOf(ctx, vendorBills, { view: 'outstanding' }, '$outstanding'),
      ]);
      return { title: 'Procure-to-pay', hint: 'Documents waiting at each step now. Click a step for its records.', steps: [
        step('pr', 'Requisition', pr, drill('requisitions', { view: 'draft' }), { hint: 'Drafts not yet submitted' }),
        step('approval', 'Approval', appr, drill('requisitions', { view: 'pendingApproval' })),
        step('rfq', 'RFQ', rfqWait, drill('rfqs', { view: 'awaitingQuotes' }), { hint: 'Waiting for vendor quotations' }),
        step('quote', 'Vendor quotes', quotes, drill('supplierQuotes', { view: 'open' })),
        step('compare', 'Comparison', compare, drill('rfqs', { view: 'toCompare' })),
        step('po', 'Purchase order', po, drill('purchaseOrders', { view: 'draft' }), { hint: 'Draft or waiting for approval' }),
        step('awaited', 'Material awaited', awaited, drill('purchaseOrders', { view: 'open' })),
        step('gate', 'At the gate', gate, drill('gateEntries', { view: 'open' }), { hint: 'Arrived, GRN not yet made' }),
        step('qc', 'Incoming QC', qc, drill('grns', { view: 'qcPending' })),
        step('bill', 'Invoice', bill, drill('purchaseOrders', { view: 'toBill' }), { hint: 'Received, not fully billed' }),
        step('pay', 'Payment', pay.count, drill('bills', { view: 'outstanding' }), { value: pay.value }),
      ] };
    });
    const [kpis, flow] = await Promise.all([p_kpis, p_flow]);
    const sup = ctx.filters.supplier ? { supplier: oidOf(ctx.filters.supplier) } : {};
    /* The sections are independent, so they are started together and read as they
       arrive: the screen waits for the slowest, not for the sum of all of them. */
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Ordered, received, billed and paid each month', format: 'money',
      series: [
        { key: 'ordered', label: 'POs raised', model: 'PurchaseOrder', match: { status: { $nin: ['CANCELLED', 'DRAFT'] }, ...sup }, date: 'date', value: '$subTotal', drill: drill('purchaseOrders', { view: 'all' }) },
        { key: 'received', label: 'Received', model: 'Grn', match: { status: { $ne: 'CANCELLED' }, ...sup }, date: 'date', value: GRN_VALUE, drill: drill('grns', { view: 'all' }) },
        { key: 'billed', label: 'Billed', model: 'VendorBill', match: { status: { $in: ['POSTED', 'PARTIAL', 'CLOSED'] }, ...sup }, date: 'date', value: '$grandTotal', drill: drill('bills', { view: 'all' }) },
        { key: 'paid', label: 'Paid', model: 'SupplierPayment', match: { status: 'POSTED', ...sup }, date: 'date', value: '$amount', drill: drill('payments', { view: 'all' }) },
      ],
    }));
    const p_planActual = ctx.safe('planActual', () => expectedVsReceived(ctx));
    const p_breakdowns = Promise.all([
      ctx.safe('vendor', async () => {
        const rows = await groupOf(ctx, purchaseOrders, { view: 'all' }, 'supplier', '$subTotal');
        const names = await named('Supplier', rows.map((r) => r.key).filter((k) => k !== 'NONE'));
        return { key: 'vendor', title: 'PO value by vendor', format: 'money', kind: 'bars', items: fold(rows.map((r) => ({ key: r.key, label: names.get(r.key) || 'Not set', value: r.value, count: r.count, drill: drill('purchaseOrders', { view: 'all', supplier: r.key }) })), 8) };
      }),
      ctx.safe('status', async () => {
        const rows = await groupOf(ctx, purchaseOrders, { view: 'all' }, 'receiptStatus', '$subTotal');
        return { key: 'status', title: 'POs raised by receipt status', format: 'money', kind: 'donut', items: rows.map((r) => ({ key: r.key, label: words(r.key === 'NONE' ? 'NOT_RECEIVED' : r.key), value: r.value, count: r.count, drill: drill('purchaseOrders', { view: 'all', receipt: r.key === 'NONE' ? 'NOT_RECEIVED' : r.key }) })) };
      }),
      ctx.safe('group', () => spendByGroup(ctx)),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('approvals', () => pendingApprovals(ctx, 'approvals', purchaseApprovals)),
      ctx.safe('late', () => sample(ctx, 'purchaseOrders', purchaseOrders, { view: 'overdue', title: 'Late purchase orders', columns: ['number', 'party', 'expected', 'late', 'value', 'receipt'], sort: { expectedDate: 1 }, empty: 'No PO is past its expected date.' })),
      ctx.safe('recent', () => sample(ctx, 'purchaseOrders', purchaseOrders, { view: 'all', title: 'Recent purchase orders', columns: ['number', 'party', 'date', 'value', 'status', 'receipt'], sort: { date: -1 } })),
      ctx.safe('urgent', () => sample(ctx, 'requisitions', requisitions, { view: 'overdue', title: 'Critical: requisitions past required-by, not ordered', kind: 'alerts', columns: ['number', 'wo', 'required', 'priority', 'procurement'], sort: { requiredBy: 1 }, empty: 'Every requisition due is on order.' })),
    ]).then((xs) => xs.filter(Boolean));
    const [trend, planActual, breakdowns, lists] = await Promise.all([p_trend, p_planActual, p_breakdowns, p_lists]);
    const attention = await ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3, _c4, _c5, _c6, _c7] = await Promise.all([
        countOf(ctx, purchaseOrders, { view: 'overdue' }),
        countOf(ctx, requisitions, { view: 'overdue' }),
        countOf(ctx, requisitions, { view: 'toOrder' }),
        countOf(ctx, grns, { view: 'qcPending' }),
        countOf(ctx, gateEntries, { view: 'open' }),
        countOf(ctx, vendorBills, { view: 'exceptions' }),
        countOf(ctx, vendorBills, { view: 'overdue' }),
        countOf(ctx, rfqs, { view: 'toCompare' }),
      ]);
      return [
      notice('approvals waiting on you', { tone: 'warn', count: lists.find((l) => l.key === 'approvals')?.mine || 0, drill: drill('approvals', { view: 'mine' }) }),
      notice('purchase orders past their expected date', { tone: 'alert', count: _c0, drill: drill('purchaseOrders', { view: 'overdue' }) }),
      notice('requisitions past required-by and not ordered', { tone: 'alert', count: _c1, drill: drill('requisitions', { view: 'overdue' }) }),
      notice('approved requisitions to order', { tone: 'warn', count: _c2, drill: drill('requisitions', { view: 'toOrder' }) }),
      notice('GRNs waiting for incoming inspection', { tone: 'warn', count: _c3, drill: drill('grns', { view: 'qcPending' }) }),
      notice('material at the gate without a GRN', { tone: 'warn', count: _c4, drill: drill('gateEntries', { view: 'open' }) }),
      notice('vendor bills with a match exception', { tone: 'warn', count: _c5, drill: drill('bills', { view: 'exceptions' }) }),
      notice('vendor bills overdue for payment', { tone: 'alert', count: _c6, drill: drill('bills', { view: 'overdue' }) }),
      notice('RFQs with quotations to compare', { tone: 'info', count: _c7, drill: drill('rfqs', { view: 'toCompare' }) }),
    ];
    });
    return { kpis, flow, trend, planActual, breakdowns, lists, attention };
  },
};

/** Plan vs actual: POs expected in each month and how many were fully received by then. */
async function expectedVsReceived(ctx) {
  const months = ctx.period.months.slice(-6);
  const rows = await agg('PurchaseOrder', [
    { $match: { status: { $nin: ['CANCELLED', 'DRAFT', 'PENDING_APPROVAL', 'REJECTED'] }, expectedDate: { $gte: months[0].start, $lt: months[months.length - 1].end }, ...(ctx.filters.supplier ? { supplier: oidOf(ctx.filters.supplier) } : {}) } },
    { $lookup: { from: 'grns', localField: '_id', foreignField: 'purchaseOrder', as: 'g', pipeline: [{ $match: { status: { $ne: 'CANCELLED' } } }, { $project: { date: 1 } }] } },
    { $project: { expectedDate: 1, receiptStatus: 1, last: { $max: '$g.date' } } },
    { $group: { _id: { $dateToString: { date: '$expectedDate', format: '%Y-%m', timezone: 'Asia/Kolkata' } }, plan: { $sum: 1 },
      actual: { $sum: { $cond: [{ $and: [{ $eq: ['$receiptStatus', 'RECEIVED'] }, { $ne: ['$last', null] }, { $lte: [{ $dateTrunc: { date: '$last', unit: 'day', timezone: 'Asia/Kolkata' } }, { $dateTrunc: { date: '$expectedDate', unit: 'day', timezone: 'Asia/Kolkata' } }] }] }, 1, 0] } } } },
  ]);
  const by = new Map(rows.map((r) => [r._id, r]));
  return { title: 'POs expected vs received on time', hint: 'Plan: approved POs expected in the month. Actual: of those, fully received by the expected date (last GRN).', format: 'count', planLabel: 'Expected', actualLabel: 'Received on time',
    rows: months.map((m) => ({ key: m.key, label: m.label, plan: by.get(m.key)?.plan || 0, actual: by.get(m.key)?.actual || 0, drill: drill('purchaseOrders', { view: 'expected', month: m.key }) })) };
}

/** PO value raised in the period by the items' material group. */
async function spendByGroup(ctx) {
  const match = await purchaseOrders.match(ctx, { view: 'all' });
  const rows = await agg('PurchaseOrder', [{ $match: match }, { $unwind: '$lines' },
    { $lookup: { from: 'items', localField: 'lines.item', foreignField: '_id', as: 'i', pipeline: [{ $project: { materialGroup: 1 } }] } },
    { $group: { _id: { $arrayElemAt: ['$i.materialGroup', 0] }, v: { $sum: { $multiply: [{ $ifNull: ['$lines.quantity', 0] }, { $ifNull: ['$lines.rate', 0] }] } }, n: { $sum: 1 } } }, { $sort: { v: -1 } }]);
  const names = await named('MaterialGroup', rows.map((r) => r._id).filter(Boolean));
  return { key: 'group', title: 'Spend by material group', hint: 'Quantity × rate on PO lines raised in the period.', format: 'money', kind: 'donut',
    items: fold(rows.map((r) => ({ key: S(r._id) || 'NONE', label: names.get(S(r._id)) || 'No material group', value: r2(r.v), count: r.n, drill: r._id ? drill('purchaseOrders', { view: 'all', material: S(r._id) }) : null })), 7) };
}

/* ======================================================================= Vendors */

const vendors = {
  id: 'vendors', title: 'Vendors', subtitle: 'Vendor scorecard: delivery, quality, spend and dues', group: 'Supply chain', icon: 'Truck',
  perms: ['purchase.read', 'accounts.read'], filters: ['supplier'],
  drills: { suppliers, purchaseOrders, incomingInspections, bills: vendorBills, payments: supplierPayments, grns },
  async build(ctx) {
    const kpis = await ctx.safe('kpis', async () => {
      const [active, ordered, otd, rej, late, rejecting, payable, overdue] = await Promise.all([
        countOf(ctx, suppliers, { view: 'all' }), countOf(ctx, suppliers, { view: 'active' }), receiptOnTime(ctx), rejectionRate(ctx),
        countOf(ctx, purchaseOrders, { view: 'overdue' }), countOf(ctx, suppliers, { view: 'rejects' }), sumOf(ctx, vendorBills, { view: 'outstanding' }, '$outstanding'), sumOf(ctx, vendorBills, { view: 'overdue' }, '$outstanding'),
      ]);
      return [
        kpi('active', 'Active vendors', active, { sub: `${ordered} ordered from in the period`, drill: drill('suppliers', { view: 'all' }) }),
        kpi('otd', 'On-time delivery', otd.pct, { format: 'pct', sub: `${otd.onTime} of ${otd.dated} receipts`, tone: otd.pct == null ? null : otd.pct >= 90 ? 'good' : otd.pct >= 75 ? 'warn' : 'alert', drill: drill('grns', { view: 'all' }) }),
        kpi('reject', 'Incoming rejection', rej.pct, { format: 'pct', sub: `${rej.rejected} of ${rej.received} received`, tone: rej.pct == null ? null : rej.pct <= 2 ? 'good' : rej.pct <= 5 ? 'warn' : 'alert', drill: drill('incomingInspections', { view: 'failed' }) }),
        kpi('late', 'Late purchase orders', late, { tone: late ? 'alert' : 'good', drill: drill('purchaseOrders', { view: 'overdue' }) }),
        kpi('rejecting', 'Vendors with rejections', rejecting, { tone: rejecting ? 'warn' : null, drill: drill('suppliers', { view: 'rejects' }) }),
        kpi('payable', 'Payable to vendors', payable.value, { format: 'money', sub: `${payable.count} bills`, drill: drill('bills', { view: 'outstanding' }) }),
        kpi('overdue', 'Overdue to vendors', overdue.value, { format: 'money', sub: `${overdue.count} bills past due`, tone: overdue.value ? 'alert' : 'good', drill: drill('bills', { view: 'overdue' }) }),
      ];
    });
    const sup = ctx.filters.supplier ? { supplier: oidOf(ctx.filters.supplier) } : {};
    /* The sections are independent, so they are started together and read as they
       arrive: the screen waits for the slowest, not for the sum of all of them. */
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Ordered and paid each month', format: 'money',
      series: [
        { key: 'ordered', label: 'POs raised', model: 'PurchaseOrder', match: { status: { $nin: ['CANCELLED', 'DRAFT'] }, ...sup }, date: 'date', value: '$subTotal', drill: drill('purchaseOrders', { view: 'all' }) },
        { key: 'paid', label: 'Paid', model: 'SupplierPayment', match: { status: 'POSTED', ...sup }, date: 'date', value: '$amount', drill: drill('payments', { view: 'all' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('spend', async () => {
        const rows = await groupOf(ctx, purchaseOrders, { view: 'all' }, 'supplier', '$subTotal');
        const names = await named('Supplier', rows.map((r) => r.key).filter((k) => k !== 'NONE'));
        return { key: 'spend', title: 'Spend by vendor', format: 'money', kind: 'bars', items: fold(rows.map((r) => ({ key: r.key, label: names.get(r.key) || 'Not set', value: r.value, count: r.count, drill: drill('purchaseOrders', { view: 'all', supplier: r.key }) })), 8) };
      }),
      ctx.safe('otdByVendor', async () => {
        const ids = (await groupOf(ctx, grns, { view: 'all' }, 'supplier')).map((r) => r.key).filter((k) => k !== 'NONE').map(oid);
        const stats = await supplierStats(ids, ctx);
        const names = await named('Supplier', ids);
        const items = [...stats.entries()].filter(([, s]) => s.otd != null).map(([k, s]) => ({ key: k, label: names.get(k) || 'Vendor', value: s.otd, count: s.receipts, drill: drill('grns', { view: 'all', supplier: k }) })).sort((a, b) => a.value - b.value).slice(0, 8);
        return { key: 'otdByVendor', title: 'On-time receipts by vendor', hint: 'Share of GRNs in the period on or before the PO\'s expected date.', format: 'pct', kind: 'bars', items };
      }),
      ctx.safe('ageing', () => payableAgeing(ctx)),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('scorecard', () => sample(ctx, 'suppliers', suppliers, { view: 'active', title: 'Vendor scorecard', columns: ['name', 'pos', 'spend', 'otd', 'reject', 'late', 'payable'], limit: 8, empty: 'No vendor was ordered from in the period.' })),
      ctx.safe('late', () => sample(ctx, 'purchaseOrders', purchaseOrders, { view: 'overdue', title: 'Late purchase orders', columns: ['number', 'party', 'expected', 'late', 'value'], sort: { expectedDate: 1 }, empty: 'No PO is late.' })),
      ctx.safe('recent', () => sample(ctx, 'payments', supplierPayments, { view: 'all', title: 'Recent vendor payments', columns: ['number', 'party', 'date', 'mode', 'amount'], sort: { date: -1 } })),
      ctx.safe('returns', () => sample(ctx, 'incomingInspections', incomingInspections, { view: 'toReturn', title: 'Critical: rejected material to return', kind: 'alerts', columns: ['number', 'grn', 'party', 'rejected', 'at'], empty: 'No rejected material waiting to go back.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3] = await Promise.all([
        countOf(ctx, purchaseOrders, { view: 'overdue' }),
        countOf(ctx, incomingInspections, { view: 'toReturn' }),
        countOf(ctx, vendorBills, { view: 'overdue' }),
        countOf(ctx, vendorBills, { view: 'dueSoon' }),
      ]);
      return [
      notice('purchase orders past their expected date', { tone: 'alert', count: _c0, drill: drill('purchaseOrders', { view: 'overdue' }) }),
      notice('rejected lots to return to the vendor', { tone: 'warn', count: _c1, drill: drill('incomingInspections', { view: 'toReturn' }) }),
      notice('vendor bills overdue for payment', { tone: 'alert', count: _c2, drill: drill('bills', { view: 'overdue' }) }),
      notice('vendor bills due within 7 days', { tone: 'info', count: _c3, drill: drill('bills', { view: 'dueSoon' }) }),
    ];
    });
    const [trend, breakdowns, lists, attention] = await Promise.all([p_trend, p_breakdowns, p_lists, p_attention]);
    return { kpis, trend, breakdowns, lists, attention };
  },
};

/* ======================================================================= Inventory / Stores */

const inventory = {
  id: 'inventory', title: 'Inventory & stores', subtitle: 'Stock value, availability, shortages and movements', group: 'Supply chain', icon: 'Boxes',
  perms: ['inventory.read'], filters: ['warehouse', 'material'],
  drills: { stock, stockLedger, storeRequisitions, gateEntries, grns, workOrders, requisitions },
  async build(ctx) {
    /* The sections are independent, so they are started together and read as they
       arrive: the screen waits for the slowest, not for the sum of all of them. */
    const p_kpis = ctx.safe('kpis', async () => {
      const st = await stockByItem({ warehouse: ctx.filters.warehouse });
      const inStock = [...st.values()].filter((s) => s.qty > 0);
      const [low, out, idle, short, toIssue, qc, issued] = await Promise.all([
        countOf(ctx, stock, { view: 'low' }), countOf(ctx, stock, { view: 'out' }), countOf(ctx, stock, { view: 'nonMoving' }), countOf(ctx, stock, { view: 'shortage' }),
        countOf(ctx, storeRequisitions, { view: 'toIssue' }), countOf(ctx, grns, { view: 'qcPending' }), sumOf(ctx, stockLedger, { view: 'out' }, { $abs: { $ifNull: ['$value', 0] } }),
      ]);
      const value = r2(inStock.reduce((t, s) => t + s.value, 0));
      return [
        kpi('value', 'Stock value', value, { format: 'money', sub: `${inStock.length} items in stock`, drill: drill('stock', { view: 'all' }), hint: 'Usable stores only (scrap and quarantine left out), at the stores\' valuation.' }),
        kpi('low', 'Low stock', low, { tone: low ? 'warn' : 'good', sub: 'at or below reorder level', drill: drill('stock', { view: 'low' }) }),
        kpi('out', 'Out of stock', out, { tone: out ? 'alert' : 'good', drill: drill('stock', { view: 'out' }) }),
        kpi('short', 'Short for work orders', short, { tone: short ? 'alert' : 'good', sub: 'items short on open work orders', drill: drill('stock', { view: 'shortage' }) }),
        kpi('idle', 'Non-moving 90 days', idle, { tone: idle ? 'warn' : null, sub: 'stock with no movement', drill: drill('stock', { view: 'nonMoving' }) }),
        kpi('toIssue', 'Requisitions to issue', toIssue, { tone: toIssue ? 'warn' : null, drill: drill('storeRequisitions', { view: 'toIssue' }) }),
        kpi('qc', 'Receipts in QC', qc, { tone: qc ? 'warn' : null, sub: 'GRNs waiting for inspection', drill: drill('grns', { view: 'qcPending' }) }),
        kpi('issued', 'Issued in the period', issued.value, { format: 'money', sub: `${issued.count} movements out`, drill: drill('stockLedger', { view: 'out' }) }),
      ];
    });
    const p_flow = ctx.safe('flow', async () => {
      const [gate, qc, toIssue, short, shortWo] = await Promise.all([
        countOf(ctx, gateEntries, { view: 'open' }), countOf(ctx, grns, { view: 'qcPending' }), countOf(ctx, storeRequisitions, { view: 'toIssue' }),
        countOf(ctx, requisitions, { view: 'toOrder' }), countOf(ctx, workOrders, { view: 'shortage' }),
      ]);
      return { title: 'Material flow through the stores', hint: 'Waiting now at each step.', steps: [
        step('gate', 'At the gate', gate, drill('gateEntries', { view: 'open' })),
        step('qc', 'Incoming QC', qc, drill('grns', { view: 'qcPending' })),
        step('issue', 'To issue', toIssue, drill('storeRequisitions', { view: 'toIssue' })),
        step('short', 'Work orders short', shortWo, drill('workOrders', { view: 'shortage' })),
        step('pr', 'Requisitions to order', short, drill('requisitions', { view: 'toOrder' })),
      ] };
    });
    const [kpis, flow] = await Promise.all([p_kpis, p_flow]);
    const wh = ctx.filters.warehouse ? { warehouse: oidOf(ctx.filters.warehouse) } : {};
    /* The sections are independent, so they are started together and read as they
       arrive: the screen waits for the slowest, not for the sum of all of them. */
    const p_trend = ctx.safe('trend', () => trendOf(ctx, {
      title: 'Stock in and out each month (value)', format: 'money',
      series: [
        { key: 'in', label: 'Received', model: 'StockLedgerEntry', match: { direction: 'IN', movementType: { $ne: 'OPENING' }, ...wh }, date: 'postedAt', value: { $abs: { $ifNull: ['$value', 0] } }, drill: drill('stockLedger', { view: 'in' }) },
        { key: 'out', label: 'Issued', model: 'StockLedgerEntry', match: { direction: 'OUT', ...wh }, date: 'postedAt', value: { $abs: { $ifNull: ['$value', 0] } }, drill: drill('stockLedger', { view: 'out' }) },
      ],
    }));
    const p_breakdowns = Promise.all([
      ctx.safe('group', async () => {
        const st = await stockByItem({ warehouse: ctx.filters.warehouse });
        const ids = [...st.entries()].filter(([, s]) => s.qty > 0).map(([k]) => k);
        const items = ids.length ? await find('Item', { _id: { $in: ids } }, { select: 'materialGroup', limit: 20000 }) : [];
        const by = new Map();
        for (const i of items) { const k = S(i.materialGroup) || 'NONE'; by.set(k, r2((by.get(k) || 0) + (st.get(S(i._id))?.value || 0))); }
        const names = await named('MaterialGroup', [...by.keys()].filter((k) => k !== 'NONE'));
        return { key: 'group', title: 'Stock value by material group', format: 'money', kind: 'donut', items: fold([...by.entries()].filter(([, v]) => v > 0).map(([k, v]) => ({ key: k, label: names.get(k) || 'No material group', value: v, drill: k !== 'NONE' ? drill('stock', { view: 'all', material: k }) : null })).sort((a, b) => b.value - a.value), 7) };
      }),
      ctx.safe('store', async () => {
        const unusable = (await find('Warehouse', { type: { $in: ['SCRAP', 'QUARANTINE'] } }, { select: '_id', limit: 100 })).map((w) => w._id);
        const rows = await agg('StockBalance', [{ $match: { quantity: { $gt: 0 }, ...(ctx.filters.warehouse ? { warehouse: oidOf(ctx.filters.warehouse) } : {}) } }, { $group: { _id: '$warehouse', v: { $sum: { $ifNull: ['$valuation', { $multiply: ['$quantity', { $ifNull: ['$avgCost', 0] }] }] } }, n: { $sum: 1 } } }, { $sort: { v: -1 } }]);
        const names = await named('Warehouse', rows.map((r) => r._id));
        return { key: 'store', title: 'Stock value by store', hint: unusable.length ? 'Scrap and quarantine stores shown for completeness.' : null, format: 'money', kind: 'bars', items: rows.map((r) => ({ key: S(r._id), label: names.get(S(r._id)) || 'Store', value: r2(r.v), count: r.n, drill: drill('stockLedger', { view: 'all', warehouse: S(r._id) }) })) };
      }),
      ctx.safe('movement', async () => {
        const rows = await groupOf(ctx, stockLedger, { view: 'all' }, 'movementType', { $abs: { $ifNull: ['$value', 0] } });
        return { key: 'movement', title: 'Movements in the period by type', format: 'money', kind: 'bars', items: rows.map((r) => ({ key: r.key, label: words(r.key), value: r.value, count: r.count, drill: drill('stockLedger', { view: 'all', type: r.key }) })) };
      }),
    ]).then((xs) => xs.filter(Boolean));
    const p_lists = Promise.all([
      ctx.safe('low', () => sample(ctx, 'stock', stock, { view: 'low', title: 'Low stock', columns: ['sku', 'name', 'qty', 'uom', 'reorder'], empty: 'Nothing at or below its reorder level.' })),
      ctx.safe('short', () => sample(ctx, 'stock', stock, { view: 'shortage', title: 'Delayed: items short on work orders', columns: ['sku', 'name', 'qty', 'uom', 'group'], empty: 'No work order is short of material.' })),
      ctx.safe('recent', () => sample(ctx, 'stockLedger', stockLedger, { view: 'all', title: 'Recent stock movements', columns: ['at', 'item', 'type', 'qty', 'value', 'ref'], sort: { postedAt: -1 } })),
      ctx.safe('out', () => sample(ctx, 'stock', stock, { view: 'out', title: 'Critical: out of stock', kind: 'alerts', columns: ['sku', 'name', 'reorder', 'last'], empty: 'Nothing stocked is out.' })),
    ]).then((xs) => xs.filter(Boolean));
    const p_attention = ctx.safe('attention', async () => {
      const [_c0, _c1, _c2, _c3, _c4, _c5] = await Promise.all([
        countOf(ctx, stock, { view: 'out' }),
        countOf(ctx, stock, { view: 'shortage' }),
        countOf(ctx, stock, { view: 'low' }),
        countOf(ctx, storeRequisitions, { view: 'toIssue' }),
        countOf(ctx, gateEntries, { view: 'open' }),
        countOf(ctx, stock, { view: 'nonMoving' }),
      ]);
      return [
      notice('items out of stock', { tone: 'alert', count: _c0, drill: drill('stock', { view: 'out' }) }),
      notice('items short on open work orders', { tone: 'alert', count: _c1, drill: drill('stock', { view: 'shortage' }) }),
      notice('items at or below reorder level', { tone: 'warn', count: _c2, drill: drill('stock', { view: 'low' }) }),
      notice('store requisitions waiting to be issued', { tone: 'warn', count: _c3, drill: drill('storeRequisitions', { view: 'toIssue' }) }),
      notice('material at the gate without a GRN', { tone: 'warn', count: _c4, drill: drill('gateEntries', { view: 'open' }) }),
      notice('items with stock and no movement for 90 days', { tone: 'info', count: _c5, drill: drill('stock', { view: 'nonMoving' }) }),
    ];
    });
    const [trend, breakdowns, lists, attention] = await Promise.all([p_trend, p_breakdowns, p_lists, p_attention]);
    return { kpis, flow, trend, breakdowns, lists, attention };
  },
};

export default [purchase, vendors, inventory];
