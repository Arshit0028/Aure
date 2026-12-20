import { lineCoverage } from './lineCoverage.js';
import mongoose from 'mongoose';

/**
 * MRP — Material Requirements Planning.
 *
 * Answers one question for the planner: "to build everything we have promised,
 * what must we buy (or make), how much, and by when — after counting what we
 * already hold and what is already on its way?"
 *
 *   Demand (gross requirement)
 *     1. Open work orders: each component's required quantity less what the
 *        store has already issued to it (net of returns).
 *     2. Sales orders not yet covered by a work order: the product quantity
 *        still to deliver, less finished stock, less work orders already raised
 *        for it — exploded through the product's approved BOM into components.
 *        (The product itself appears under "To make".)
 *   Supply
 *     on hand in usable stores (scrap and quarantine stores excluded)
 *     + open purchase orders (ordered − received)
 *     + material in incoming inspection
 *     + open requisitions not yet ordered
 *   Net requirement = demand − supply. Suggested quantity respects the item's
 *   reorder quantity. Every number is pegged to the documents behind it.
 *
 * Earlier version: counted sales demand for finished products on top of the
 * work orders already making them, subtracted the store's reservations for those
 * same work orders, and ignored purchase orders already placed — so it either
 * shouted about shortages that were on order, or (as here) found nothing.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const CLOSED_WO_STAGES = ['COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];
const DEAD = ['CANCELLED', 'REJECTED', 'CLOSED', 'COMPLETED'];
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

/** Pure: nets one item. Tested. */
export function netItem({ demand = 0, onHand = 0, onOrder = 0, inQc = 0, requested = 0, reorderQty = 0, reorderLevel = 0 }) {
  const supply = r3(onHand + onOrder + inQc + requested);
  const net = r3(Math.max(0, demand - supply));
  const belowReorder = demand === 0 && reorderLevel > 0 && onHand + onOrder + inQc + requested < reorderLevel;
  const shortBy = net > 0 ? net : belowReorder ? r3(reorderLevel - (onHand + onOrder + inQc + requested)) : 0;
  const suggested = shortBy > 0 ? r3(Math.max(shortBy, reorderQty || 0)) : 0;
  return { supply, net, shortBy, belowReorder, suggested, coverPct: demand > 0 ? Math.min(100, Math.round((supply / demand) * 100)) : 100 };
}

export async function plan({ plant, includeRequested = true } = {}) {
  const pf = mongoose.isValidObjectId(plant) ? { plant: new mongoose.Types.ObjectId(plant) } : {};
  const demand = new Map(); // item → { qty, pegs[] }
  const addDemand = (item, qty, peg) => {
    if (!(qty > 0)) return;
    const k = S(item);
    const e = demand.get(k) || { qty: 0, pegs: [] };
    e.qty = r3(e.qty + qty);
    e.pegs.push({ ...peg, qty: r3(qty) });
    demand.set(k, e);
  };

  /* 1. Open work orders — component by component. */
  const [wos, sos] = await Promise.all([
    M('WorkOrder').find({ ...pf, status: { $nin: [...DEAD, 'DRAFT'] }, productionStage: { $nin: CLOSED_WO_STAGES } })
      .select('number salesOrder salesOrderLine bomVersion plannedStart components.item components.requiredQty components.issuedQty components.returnedQty').lean(),
    M('SalesOrder').find({ ...pf, status: { $in: ['APPROVED', 'CONFIRMED', 'PARTIAL', 'RELEASED'] } })
      .select('number lines._id lines.item lines.quantity lines.deliveredQty lines.deliveryDate lines.bom deliveryDate').lean(),
  ]);
  const byLine = new Map();
  for (const so of sos) for (const [i, line] of (so.lines || []).entries()) {
    if (line._id) byLine.set(S(line), { order: so.number, line: i + 1 });
  }
  for (const wo of wos) {
    for (const c of wo.components || []) {
      const open = r3(Number(c.requiredQty || 0) - (Number(c.issuedQty || 0) - Number(c.returnedQty || 0)));
      addDemand(c.item, open, { type: 'WO', number: wo.number, id: wo._id, ...byLine.get(S(wo.salesOrderLine)), version: wo.bomVersion, date: day(wo.plannedStart) });
    }
  }

  /* 2. Sales orders not yet covered by a work order → products to make → components via BOM. */
  const jobs = sos.length ? await M('WorkOrder').find({
    ...pf, salesOrder: { $in: sos.map(s => s._id) }, status: { $nin: ['CANCELLED', 'REJECTED'] },
  }).select('number salesOrder salesOrderLine item quantity dispatchedQty').lean() : [];
  const coverage = lineCoverage(sos, jobs);
  const toMake = new Map(); // product → { qty, pegs }
  /*
   * The BOM an order line is built to (round 99): the one Design settled on the inquiry, else its
   * order package's primary BOM. Only a line with neither falls back to the product's default —
   * which used to be used for every line, so a customer's own BOM was planned as somebody else's.
   */
  const pkgPrimary = new Map();
  if (M('OrderPackage') && sos.length) {
    for (const p of await M('OrderPackage').find({ salesOrder: { $in: sos.map((s) => s._id) } }).select('salesOrderLine boms').lean()) {
      const prim = (p.boms || []).find((b) => b.role === 'PRIMARY');
      if (prim) pkgPrimary.set(S(p.salesOrderLine), S(prim.bom));
    }
  }
  for (const so of sos) {
    for (const [index, l] of (so.lines || []).entries()) {
      const uncovered = coverage.uncovered(l);
      if (uncovered > 0) {
        const e = toMake.get(S(l.item)) || { qty: 0, pegs: [] };
        e.qty = r3(e.qty + uncovered);
        e.pegs.push({ type: 'SO', line: index + 1, number: so.number, id: so._id, date: day(so.deliveryDate || l.deliveryDate), qty: uncovered, bom: l.bom ? S(l.bom) : pkgPrimary.get(S(l._id)) || null });
        toMake.set(S(l.item), e);
      }
    }
  }

  /* Supply. */
  const usableWh = M('Warehouse') ? (await M('Warehouse').find({ ...pf, type: { $nin: ['SCRAP', 'QUARANTINE'] } }).select('_id').lean()).map((w) => w._id) : null;
  const balances = await M('StockBalance').aggregate([
    { $match: { ...(usableWh ? { warehouse: { $in: usableWh } } : {}) } },
    { $group: { _id: '$item', qty: { $sum: '$quantity' }, reserved: { $sum: { $ifNull: ['$reserved', 0] } } } },
  ]);
  const onHand = new Map(balances.map((b) => [S(b._id), { qty: r3(b.qty), reserved: r3(b.reserved) }]));

  /* Finished stock covers sales demand first; the rest is to make. */
  const makeRows = [];
  for (const [product, e] of toMake) {
    const fg = onHand.get(product)?.qty || 0;
    const fromStock = Math.min(fg, e.qty);
    if (onHand.get(product)) onHand.get(product).qty = r3(fg - fromStock); // that stock is spoken for
    const make = r3(e.qty - fromStock);
    makeRows.push({ product, demand: e.qty, fromStock: r3(fromStock), make, pegs: e.pegs });
  }
  const products = makeRows.filter((r) => r.make > 0).map((r) => r.product);
  const boms = products.length ? await M('Bom').find({ item: { $in: products }, status: 'APPROVED' }).sort({ isDefault: -1, version: -1 }).select('item quantity components.item components.quantity components.scrapPct number code version isDefault').lean() : [];
  const bomOf = new Map();
  for (const b of boms) if (!bomOf.has(S(b.item))) bomOf.set(S(b.item), b);
  // The approved product query already includes every eligible pinned
  // revision. Reuse it so both lookups see the same versions.
  const own = new Map(boms.map(b => [S(b), b]));
  for (const r of makeRows) {
    if (!(r.make > 0)) continue;
    /* Finished stock covers the earliest pegs first; what is left of each peg is made to its line's BOM. */
    let stock = r.fromStock;
    const parts = [];
    for (const g of r.pegs) {
      const use = Math.min(stock, g.qty); stock = r3(stock - use);
      const left = r3(g.qty - use);
      if (left > 0) parts.push({ g, qty: left });
    }
    const used = [];
    for (const { g, qty } of parts) {
      const lineBom = g.bom ? own.get(g.bom) : null;
      const b = lineBom && S(lineBom.item) === r.product ? lineBom : bomOf.get(r.product);
      if (!b) continue;
      if (!used.some((x) => S(x._id) === S(b._id))) used.push(b);
      for (const c of b.components || []) {
        const per = (Number(c.quantity || 0) * (1 + Number(c.scrapPct || 0) / 100)) / (Number(b.quantity) || 1);
        addDemand(c.item, r3(per * qty), { type: 'PLANNED', line: g.line, number: g.number, date: g.date, note: `${qty} to make on ${b.number || b.code} v${b.version}, no work order yet` });
      }
    }
    const b0 = used[0] || bomOf.get(r.product);
    r.bom = b0 ? { number: b0.number || b0.code, version: b0.version, ...(used.length > 1 ? { more: used.slice(1).map((b) => `${b.number || b.code} v${b.version}`) } : {}) } : null;
  }

  // Reorder-only items need the same open supply and inspection data as job demand.
  const reorder = await M('Item').find({ reorderLevel: { $gt: 0 }, isActive: { $ne: false } }).select('_id').lean();
  const eligible = new Set([...demand.keys(), ...reorder.map(i => S(i._id))]);
  const allIds = [...eligible];
  const supplyIds = allIds.map(i => new mongoose.Types.ObjectId(i));

  const [pos, inspections, mrs] = await Promise.all([
    M('PurchaseOrder').find({ ...pf, status: { $in: ['APPROVED', 'PARTIAL', 'RELEASED'] }, 'lines.item': { $in: supplyIds } }).select('number lines.item lines.quantity lines.receivedQty lines._id expectedDate deliveryDate supplier').populate('supplier', 'name').lean(),
    /*
     * Material waiting for incoming QC is a GRN whose QC is still pending (an
     * IncomingInspection row only exists once QC has decided, and has no
     * status/item fields — the old query always returned nothing).
     */
    M('Grn') ? M('Grn').find({ ...pf, qcStatus: 'PENDING', status: { $nin: ['POSTED', 'CANCELLED'] }, 'lines.item': { $in: supplyIds } }).select('number purchaseOrder lines.item lines.receivedQty lines.purchaseOrderLine').lean() : [],
    includeRequested && M('MaterialRequest') ? M('MaterialRequest').find({ ...pf, 'lines.item': { $in: supplyIds }, status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PARTIAL'] } }).select('number lines.item lines.quantity lines.orderedQty').lean() : [],
  ]);
  /* Short-closed quantity is not coming: net SHORT_CLOSE − REOPEN per PO line. */
  const closures = pos.length && M('PoLineClosure') ? await M('PoLineClosure').find({ purchaseOrder: { $in: pos.map((p) => p._id) } }).select('purchaseOrder purchaseOrderLine type qty').lean() : [];
  const closedOf = new Map();
  const adjustments = new Map();
  for (const c of closures) {
    const key = `${S(c.purchaseOrder)}|${S(c.purchaseOrderLine)}`;
    const entry = closedOf.get(key) || { closed: 0, reopened: 0 };
    if (c.type === 'REOPEN') entry.reopened += Number(c.qty || 0);
    else entry.closed += Number(c.qty || 0);
    closedOf.set(key, entry);
  }
  const onOrder = new Map(); const inQc = new Map(); const requested = new Map();
  const push = (map, item, qty, peg) => { if (!(qty > 0)) return; const e = map.get(S(item)) || { qty: 0, pegs: [] }; e.qty = r3(e.qty + qty); e.pegs.push({ ...peg, qty: r3(qty) }); map.set(S(item), e); };
  /* Quantity in QC against a PO line is still "open" on that PO (receivedQty moves on GRN post),
     so it is moved from on-order to in-QC — never counted in both. */
  const inQcByPoLine = new Map();
  for (const g of inspections) for (const l of g.lines || []) {
    if (!eligible.has(S(l.item))) continue;
    if (g.purchaseOrder && l.purchaseOrderLine) { const k = `${S(g.purchaseOrder)}|${S(l.purchaseOrderLine)}`; inQcByPoLine.set(k, (inQcByPoLine.get(k) || 0) + Number(l.receivedQty || 0)); }
    push(inQc, l.item, Number(l.receivedQty || 0), { type: 'QC', number: g.number, id: g._id });
  }
  for (const po of pos) for (const [index, l] of (po.lines || []).entries()) {
    const item = S(l.item);
    if (!eligible.has(item)) continue;
    const key = `${S(po)}|${S(l)}`;
    const history = closedOf.get(key);
    const closed = history ? Math.max(0, history.closed - history.reopened) : 0;
    const open = Number(l.quantity || 0) - Number(l.receivedQty || 0) - closed - (inQcByPoLine.get(key) || 0);
    const peg = { type: 'PO', number: po.number, id: po._id, line: index + 1 };
    // Keep fully closed lines visible when explaining a shortage.
    if (history) {
      if (!adjustments.has(item)) adjustments.set(item, []);
      adjustments.get(item).push({ ...peg, ...history, netClosed: r3(closed) });
    }
    push(onOrder, item, open, { ...peg, date: day(po.expectedDate || po.deliveryDate), supplier: po.supplier?.name });
  }
  for (const mr of mrs) for (const l of mr.lines || []) push(requested, l.item, Number(l.quantity || 0) - Number(l.orderedQty || 0), { type: 'MR', number: mr.number, id: mr._id });

  const meta = new Map((await M('Item').find({ _id: { $in: allIds } }).select('sku name type uom leadTimeDays reorderQty reorderLevel movingAverageCost standardCost lastPurchaseRate preferredSupplier')
    .populate('uom', 'code').populate('preferredSupplier', 'name').lean()).map((i) => [S(i._id), i]));

  const today = new Date();
  const rows = allIds.map((id) => {
    const it = meta.get(id);
    if (!it) return null;
    const d = demand.get(id) || { qty: 0, pegs: [] };
    const oh = onHand.get(id)?.qty || 0;
    const n = netItem({ demand: d.qty, onHand: oh, onOrder: onOrder.get(id)?.qty || 0, inQc: inQc.get(id)?.qty || 0, requested: requested.get(id)?.qty || 0, reorderQty: it.reorderQty, reorderLevel: it.reorderLevel });
    if (!d.qty && !n.belowReorder) return null;
    const firstNeed = d.pegs.map((p) => p.date).filter(Boolean).sort()[0] || null;
    const orderBy = firstNeed && it.leadTimeDays ? day(new Date(Date.parse(firstNeed) - it.leadTimeDays * 864e5)) : null;
    const rate = Number(it.movingAverageCost) || Number(it.standardCost) || Number(it.lastPurchaseRate) || 0;
    return {
      item: { _id: it._id, sku: it.sku, name: it.name, type: it.type, uom: it.uom?.code || '' },
      action: n.suggested > 0 ? (['FG', 'WIP', 'SFG'].includes(it.type) ? 'MAKE' : 'BUY') : 'COVERED',
      demand: d.qty, unreserved: r3(Math.max(0, oh - (onHand.get(id)?.reserved || 0))), onHand: oh, reserved: onHand.get(id)?.reserved || 0,
      onOrder: onOrder.get(id)?.qty || 0, inQc: inQc.get(id)?.qty || 0, requested: requested.get(id)?.qty || 0,
      ...n, reorderLevel: it.reorderLevel || 0, reorderQty: it.reorderQty || 0, leadTimeDays: it.leadTimeDays || 0, needBy: firstNeed, orderBy, late: Boolean(orderBy && new Date(orderBy) < today && n.suggested > 0),
      value: r2(n.suggested * rate), preferredSupplier: it.preferredSupplier?.name || null,
      pegs: { demand: d.pegs, adjustments: adjustments.get(id) || [], onOrder: onOrder.get(id)?.pegs || [], inQc: inQc.get(id)?.pegs || [], requested: requested.get(id)?.pegs || [] },
    };
  }).filter(Boolean).sort((a, b) => Number(b.late) - Number(a.late) || b.suggested - a.suggested || String(a.item.sku).localeCompare(String(b.item.sku)));

  const productMeta = new Map((await M('Item').find({ _id: { $in: makeRows.map((r) => r.product) } }).select('sku name').lean()).map((i) => [S(i._id), i]));
  return {
    coverageReview: coverage.review,
    generatedAt: new Date().toISOString(),
    summary: {
      openWorkOrders: wos.length, openSalesOrders: sos.length,
      toBuy: rows.filter((r) => r.action === 'BUY').length, late: rows.filter((r) => r.late).length,
      covered: rows.filter((r) => r.action === 'COVERED').length, buyValue: r2(rows.filter((r) => r.action === 'BUY').reduce((s, r) => s + r.value, 0)),
      toMake: makeRows.filter((r) => r.make > 0).length, withoutBom: makeRows.filter((r) => r.make > 0 && !r.bom).length,
    },
    rows,
    make: makeRows.filter((r) => r.demand > 0).map((r) => ({ ...r, product: { _id: r.product, sku: productMeta.get(r.product)?.sku, name: productMeta.get(r.product)?.name } })),
  };
}

export default { plan, netItem };
