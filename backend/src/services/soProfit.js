import mongoose from 'mongoose';
import { woProfit } from './bomEngineering.js';
import { invoicedBySoLine } from './workOrderBilling.js';
import { orderPayments } from './customerReceipts.js';
import { lineValueOf } from './salesTotals.js';
import { OrderLifecycle } from '../models/orderLifecycle.js';
import { orderCostParts, missingData, portfolioCosts } from './orderCosting.js';

export { lineValueOf };

/**
 * Profit by sales order — admin and finance only (permission profit.read).
 *
 * The customer is invoiced on the sales order, so that is where revenue lives.
 * A sales order can need several work orders; their cost is added up under it.
 *
 *   order value   Σ order lines, qty × rate less discount, before GST
 *   invoiced      Σ the order's invoices (not cancelled / void), before GST
 *   revenue       invoiced once every order line is fully invoiced; until then
 *                 the order value (part of an order invoiced against the cost of
 *                 all of it would read as a loss)
 *   planned cost  Σ the work orders' planned cost (cost sheet, else BOM at rates)
 *   design cost   the cost Design finalised for the order and management approved (the order's
 *                 latest approved costing round, O2C-301 … 304) — the baseline the order is
 *                 judged against; a round still awaiting approval is shown as such, not as baseline
 *   expected      revenue − design cost, and its margin %
 *   actual cost   Σ the work orders' actual cost (material issued, labour posted, overheads — the WO
 *                 costing page's figures) + the order's direct costs: service POs for the order or
 *                 its work orders, outward freight on its shipments, posted expenses booked to it
 *                 (services/orderCosting.js — estimated vs actual by bucket, and what is missing)
 *   variance      actual cost − design cost (positive = over the design cost), once cost is booked
 *   profit        revenue − actual cost, once any cost is booked
 *   money         received, invoice balance and still to collect (receipts)
 *
 * Work orders made for stock (no sales order) carry cost but no revenue; they
 * are listed apart so their cost is never mixed into an order's profit.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pct = (num, den) => (den > 0 ? r2((num / den) * 100) : null);

/** Before-GST value of one invoice, whichever route raised it. */
export function taxableOf(inv) {
  const direct = inv.taxableValue ?? inv.soBilling?.taxableValue ?? inv.woBilling?.taxableValue ?? inv.subTotal;
  if (direct != null) return r2(direct);
  const lines = (inv.lines || []).reduce((t, l) => t + Number(l.quantity || 0) * Number(l.rate || 0) * (1 - Number(l.discountPct || 0) / 100), 0);
  return r2(lines || Number(inv.grandTotal || 0) - Number(inv.taxTotal || 0));
}

/** Before-GST value of the order lines. */
export function orderValueOf(so) {
  return r2((so.lines || []).reduce((t, l) => t + lineValueOf(l), 0));
}

/** The order's design-finalised cost from its lifecycle record: the latest approved costing round. */
export function designBaselineOf(lc) {
  const rounds = lc?.costing?.rounds || [];
  const approved = [...rounds].reverse().find((r) => r.status === 'APPROVED');
  if (approved) return { totalCost: r2(approved.totalCost), basis: 'APPROVED', round: approved.round, at: approved.decidedAt || null, byName: approved.decidedByName || null };
  const waiting = [...rounds].reverse().find((r) => r.status === 'SUBMITTED');
  if (waiting) return { totalCost: r2(waiting.totalCost), basis: 'AWAITING_APPROVAL', round: waiting.round, at: waiting.submittedAt || null, byName: waiting.submittedByName || null };
  return null;
}

const DONE_WO = ['COMPLETED', 'CLOSED'];

/**
 * Pure: one order's figures from its value, invoices, work orders and design baseline. Tested.
 *   direct     the order's costs outside its work orders (actual): { services, freight, expenses }
 *   committed  their estimate: the service POs' order value
 */
export function soFigures({ orderValue, invoiced, fullyInvoiced, workOrders = [], design = null, direct = {}, committed = 0 }) {
  const onInvoice = invoiced > 0 && fullyInvoiced;
  const revenue = r2(onInvoice ? invoiced : orderValue);
  const directCost = r2(Number(direct.services || 0) + Number(direct.freight || 0) + Number(direct.expenses || 0));
  const planned = r2(workOrders.reduce((t, w) => t + Number(w.plannedCost || 0), 0) + Number(committed || 0));
  const actual = r2(workOrders.reduce((t, w) => t + Number(w.actualCost || 0), 0) + directCost);
  const started = workOrders.filter((w) => Number(w.actualCost || 0) > 0).length + (directCost > 0 ? 1 : 0);
  return {
    orderValue: r2(orderValue), invoiced: r2(invoiced), fullyInvoiced: Boolean(fullyInvoiced && invoiced > 0),
    revenue, revenueBasis: onInvoice ? 'INVOICED' : 'ORDER',
    plannedCost: planned, plannedProfit: r2(revenue - planned), plannedMarginPct: pct(revenue - planned, revenue),
    actualCost: actual, directCost, costStarted: started > 0, costedWorkOrders: workOrders.filter((w) => Number(w.actualCost || 0) > 0).length,
    profit: started > 0 ? r2(revenue - actual) : null, marginPct: started > 0 ? pct(revenue - actual, revenue) : null,
    /* Against the design-finalised cost (only an approved round is a baseline). */
    designCost: design ? r2(design.totalCost) : null, designBasis: design?.basis || null, designRound: design?.round ?? null,
    expectedProfit: design?.basis === 'APPROVED' ? r2(revenue - design.totalCost) : null,
    expectedMarginPct: design?.basis === 'APPROVED' ? pct(revenue - design.totalCost, revenue) : null,
    costComplete: workOrders.length > 0 && workOrders.every((w) => DONE_WO.includes(w.status)),
    costVariance: design?.basis === 'APPROVED' && started > 0 ? r2(actual - design.totalCost) : null,
    costVariancePct: design?.basis === 'APPROVED' && started > 0 ? pct(actual - design.totalCost, design.totalCost) : null,
  };
}

const LIVE_SO = { $nin: ['DRAFT', 'CANCELLED', 'REJECTED'] };

/* `withParts`: also return the documents behind the cost (services/orderCosting.js drill-down). */
export async function soProfit(soId, { withParts = false, overview = false } = {}) {
  const query = M('SalesOrder').findById(soId);
  const so = await (overview ? query.select('lines') : query.populate('customer', 'name code')).lean();
  if (!so) throw Object.assign(new Error('Sales order not found.'), { status: 404, statusCode: 404, expose: true, code: 'NOT_FOUND' });
  /* Through the collection: soBilling / woBilling live there, outside the schema. */
  const invoices = await M('SalesInvoice').collection.find({ salesOrder: so._id, status: { $nin: ['CANCELLED', 'VOID'] } })
    .project({ number: 1, date: 1, status: 1, lines: 1, subTotal: 1, taxableValue: 1, taxTotal: 1, grandTotal: 1, amountPaid: 1, outstanding: 1, 'soBilling.taxableValue': 1, 'soBilling.shipmentNumber': 1, 'woBilling.taxableValue': 1, 'woBilling.workOrderNumber': 1 })
    .sort({ date: 1 }).toArray();
  const billed = await invoicedBySoLine(so);
  const fullyInvoiced = (so.lines || []).length > 0 && (so.lines || []).every((l) => (billed.get(S(l._id)) || 0) >= Number(l.quantity || 0) - 0.0005);
  const lc = await OrderLifecycle.findOne({ salesOrder: so._id }).select('costing.rounds').lean();
  const design = designBaselineOf(lc);
  const invoicedTaxable = invoices.reduce((t, i) => t + taxableOf(i), 0);
  if (overview) {
    const { workOrders, direct } = await portfolioCosts(so._id);
    const figures = soFigures({ orderValue: orderValueOf(so), invoiced: invoicedTaxable, fullyInvoiced, workOrders, design, direct });
    const { revenue, actualCost, costStarted, costComplete, profit, marginPct, expectedMarginPct, costVariancePct } = figures;
    return { revenue, actualCost, costStarted, costComplete, actualProfit: profit, marginPct, expectedMarginPct, costVariancePct };
  }
  /* Every work order's actual buckets and the order's direct costs, read once. */
  const parts = await orderCostParts(so._id);
  const workOrders = [];
  for (const w of parts.workOrders) {
    const p = await woProfit(w._id, { actual: w.actual, salesOrder: so });
    workOrders.push({
      _id: p.workOrder._id, number: p.workOrder.number, status: p.workOrder.status, quantity: p.workOrder.quantity, producedQty: p.workOrder.producedQty,
      item: p.workOrder.item, lineValue: r2(p.revenue), plannedSource: p.plannedSource,
      plannedCost: p.planned.total, actualCost: p.actual.total, costStarted: p.actual.started,
      planned: p.planned, actual: p.actual, materialIssuedPct: p.materialIssuedPct,
    });
  }
  let money = null;
  try {
    const m = await orderPayments(so._id);
    money = { received: m.received, invoiceBalance: m.invoiceBalance, toCollect: m.toCollectOnOrder, advanceUnapplied: m.advanceUnapplied, awaitingFinance: m.awaitingFinance, ...(withParts ? { receipts: m.receipts } : {}) };
  } catch { money = null; }
  const direct = { services: parts.services.actual, freight: parts.freight.total, expenses: parts.expenses.total };
  const costing = {
    buckets: parts.buckets,
    wastage: { value: r2(parts.workOrders.reduce((t, w) => t + Number(w.wastage?.value || 0), 0)), note: 'Already inside material — shown, not added.' },
    services: { estimated: parts.services.estimated, actual: parts.services.actual, unbilled: parts.services.unbilled, orders: parts.services.rows.length, open: parts.services.open },
    freight: { total: parts.freight.total, shipments: parts.freight.rows.length },
    expenses: { total: parts.expenses.total, count: parts.expenses.rows.length },
    overheadBasis: [...new Set(parts.workOrders.map((w) => w.overheadBasis))],
    missing: missingData({ so, workOrders: parts.workOrders, design, services: parts.services, freight: parts.freight, fullyInvoiced, invoiced: invoicedTaxable, money }),
    ...(withParts ? { parts } : {}),
  };
  return {
    salesOrder: { _id: so._id, number: so.number, date: so.date, status: so.status, billingStatus: so.billingStatus, customer: so.customer, grandTotal: r2(so.grandTotal) },
    invoices: invoices.map((i) => ({ _id: i._id, number: i.number, date: i.date, status: i.status, taxable: taxableOf(i), total: r2(i.grandTotal), paid: r2(i.amountPaid || 0), balance: r2(i.outstanding ?? i.grandTotal), shipmentNumber: i.soBilling?.shipmentNumber || null, workOrderNumber: i.woBilling?.workOrderNumber || null })),
    workOrders,
    money,
    design,
    costing,
    ...soFigures({ orderValue: orderValueOf(so), invoiced: invoicedTaxable, fullyInvoiced, workOrders, design, direct, committed: parts.services.estimated }),
  };
}

/** Runs fn over list with at most n in flight; the result array keeps the list's order. */
async function mapLimit(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (next < list.length) { const k = next++; out[k] = await fn(list[k], k); }
  }));
  return out;
}

export async function soProfitReport({ status, limit = 200 } = {}) {
  /* No pre-filter on the order's stored billingStatus: invoicing does not keep it current (the integrity
     check reports the drift), so filtering on it hid every fully invoiced order from "Fully invoiced". */
  const f = { status: LIVE_SO };
  const sos = await M('SalesOrder').find(f).sort({ date: -1, createdAt: -1 }).limit(Math.min(Number(limit) || 200, 500)).select('_id').lean();
  /* Each order is ~50–150 reads; one after another that was 6 s for 38 orders on a local database
     and several times that over a network. Six at a time, results kept in list order. */
  const rows = await mapLimit(sos, 6, (s) => soProfit(s._id));
  /* "Done" is decided on the invoices themselves. */
  const shown = status === 'DONE' ? rows.filter((r) => r.fullyInvoiced) : status === 'OPEN' ? rows.filter((r) => !r.fullyInvoiced) : rows;

  /* Work orders with no sales order: cost only. */
  const stockWos = await M('WorkOrder').find({ $or: [{ salesOrder: null }, { salesOrder: { $exists: false } }], status: { $ne: 'CANCELLED' } }).select('_id').sort({ createdAt: -1 }).limit(200).lean();
  const forStock = await mapLimit(stockWos, 6, async (w) => {
    const p = await woProfit(w._id);
    return { _id: p.workOrder._id, number: p.workOrder.number, status: p.workOrder.status, quantity: p.workOrder.quantity, item: p.workOrder.item, plannedCost: p.planned.total, actualCost: p.actual.total };
  });

  const sum = (k) => r2(shown.reduce((t, r) => t + (Number(k(r)) || 0), 0));
  const costed = shown.filter((r) => r.costStarted);
  const costedRevenue = r2(costed.reduce((t, r) => t + r.revenue, 0));
  const costedActual = r2(costed.reduce((t, r) => t + r.actualCost, 0));
  return {
    rows: shown,
    forStock,
    totals: {
      orders: shown.length, orderValue: sum((r) => r.orderValue), invoiced: sum((r) => r.invoiced), revenue: sum((r) => r.revenue),
      plannedCost: sum((r) => r.plannedCost), plannedProfit: sum((r) => r.plannedProfit),
      /* Design baseline: orders with an approved design cost only. */
      designCost: sum((r) => (r.designBasis === 'APPROVED' ? r.designCost : 0)),
      designOrders: shown.filter((r) => r.designBasis === 'APPROVED').length,
      costVariance: sum((r) => r.costVariance),
      actualCost: sum((r) => r.actualCost),
      /* Actual profit covers only orders with cost booked; the rest would read as 100% profit. */
      profit: costed.length ? r2(costedRevenue - costedActual) : null, marginPct: pct(costedRevenue - costedActual, costedRevenue),
      costedOrders: costed.length, notStartedOrders: shown.length - costed.length,
      received: sum((r) => r.money?.received), toCollect: sum((r) => r.money?.toCollect),
      stockCost: r2(forStock.reduce((t, w) => t + w.actualCost, 0)),
      /* The order-level costs inside actual cost, and how many orders have cost data missing. */
      servicesCost: sum((r) => r.costing?.services?.actual), freightCost: sum((r) => r.costing?.freight?.total), expensesCost: sum((r) => r.costing?.expenses?.total),
      ordersMissingCost: shown.filter((r) => (r.costing?.missing || []).some((m) => m.severity === 'warn')).length,
    },
  };
}

export default { taxableOf, orderValueOf, soFigures, designBaselineOf, soProfit, soProfitReport };
