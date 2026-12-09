import mongoose from 'mongoose';
import { withTransaction } from '../config/db.js';
import { withLock } from './locks.js';
import { recordAudit } from './audit.js';
import { announceAsync } from './notificationCentre.js';
import { validateDispatch, DEFAULT_CHECKLIST } from './dispatchFlow.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/**
 * Dispatch against a sales order — partial, repeated, and stock-true.
 *
 * Before this, dispatch was one shot per work order: it recorded a Shipment,
 * closed the work order, and never took the goods out of the finished-goods
 * store. FG stock only ever went up, so the store kept "having" transformers
 * that were on a customer's site, and nothing stopped a second shipment of the
 * same output.
 *
 * Per sales order line this works out
 *
 *   ordered            the line quantity
 *   produced           output booked on the line's work orders
 *   qcApproved         accepted on their FINAL inspections
 *   releasedToFg       what production put into the FG store after QC — the
 *                      smaller of the WO counter and the stock ledger
 *                      (finishedGoods.fgFromProduction)
 *   inFg               of that, what is still in FG (released − dispatched)
 *   dispatched         on POSTED / COMPLETED shipments
 *   planned            on shipments not yet posted (DRAFT / PENDING_APPROVAL / APPROVED)
 *   available          what a new shipment may take:
 *                        min(remaining − planned,
 *                            released − dispatched − planned,
 *                            free stock in the plant's FG store)
 *                      A line with no work order has nothing available: FG
 *                      stock that production did not make (opening stock,
 *                      adjustments, imports) is not dispatched against orders.
 *   remaining          ordered − dispatched
 *
 * Only the FG store is ever issued from — quarantine output cannot ship, which
 * is the "passed QC" rule — and the issue, the shipment's move to POSTED and
 * the order's delivered quantities commit in one transaction under a lock on
 * the order. The POSTED move is conditional on the shipment still being
 * APPROVED, so a double click or two clerks posting the same shipment post it
 * once.
 *
 * The gates that already guarded a work-order dispatch stay: sales must have
 * released the order (dispatchDecision YES) and manufactured output needs a PDI
 * on its final inspection. The tax invoice is raised afterwards by Finance from
 * the dispatched shipment (salesInvoicing.js), taking its LR and vehicle.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const OPEN_SO = ['CONFIRMED', 'APPROVED', 'RELEASED', 'IN_PRODUCTION', 'READY', 'PARTIALLY_DELIVERED', 'PARTIAL'];
const PLANNED = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'];
const SHIPPED = ['POSTED', 'COMPLETED'];
const sess = (session) => (session ? { session } : {});

/* -------------------------------------------------------------------------- *
 * Quantities
 * -------------------------------------------------------------------------- */

/** FG free stock per item (all batches) for the plant's FG store. */
async function fgFree(itemIds, fgId, session) {
  if (!fgId || !itemIds.length) return new Map();
  const rows = await M('StockBalance').find({ item: { $in: itemIds }, warehouse: fgId }).select('item quantity reserved').session(session || null).lean();
  const out = new Map();
  for (const r of rows) out.set(S(r.item), r3((out.get(S(r.item)) || 0) + (r.quantity || 0) - (r.reserved || 0)));
  return out;
}

/**
 * The dispatch position of every line of the given sales orders.
 * Pure reads; `session` lets the poster re-run it inside its transaction.
 */
export async function positions(orderIds, { session, excludeShipment } = {}) {
  const ids = orderIds.map((x) => new mongoose.Types.ObjectId(S(x)));
  const orders = await M('SalesOrder').find({ _id: { $in: ids } })
    .select('number customer status date promisedDate lines plant dispatchDecision dispatchDecisionReason dispatchStatus deliveryStatus')
    .populate('customer', 'code name').session(session || null).lean();

  const wos = await M('WorkOrder').find({ salesOrder: { $in: ids }, productionStage: { $ne: 'CANCELLED' }, status: { $ne: 'CANCELLED' } })
    .select('number salesOrder salesOrderLine item quantity producedQty releasedToFgQty qcApprovedAt productionStage plant')
    .session(session || null).lean();
  const finals = wos.length ? await M('Inspection').find({ stage: 'FINAL', referenceId: { $in: wos.map((w) => w._id) } })
    .select('referenceId acceptedQty reports').session(session || null).lean() : [];
  const shipFilter = { salesOrder: { $in: ids }, status: { $in: [...PLANNED, ...SHIPPED] } };
  if (excludeShipment) shipFilter._id = { $ne: new mongoose.Types.ObjectId(S(excludeShipment)) };
  const shipments = await M('Shipment').find(shipFilter).select('number status salesOrder lines').session(session || null).lean();

  const { invoicedBySoLine } = await import('./workOrderBilling.js');
  /* Released = the smaller of the counter and what the ledger shows production put into FG. */
  const { fgFromProduction } = await import('./finishedGoods.js');
  const backed = await fgFromProduction(wos.map((w) => w._id));
  for (const w of wos) w.releasedToFgQty = r3(Math.min(Number(w.releasedToFgQty || 0), backed.get(S(w._id)) || 0));
  const fgs = await import('./finishedGoods.js');

  const out = [];
  for (const so of orders) {
    const { fg } = await fgs.resolveStores({ plant: so.plant || wos.find((w) => S(w.salesOrder) === S(so._id))?.plant });
    const itemIds = (so.lines || []).map((l) => l.item).filter(Boolean);
    const free = await fgFree(itemIds, fg?._id, session);
    const itemRows = await M('Item').find({ _id: { $in: itemIds } }).select('sku name').session(session || null).lean();
    const itemOf = new Map(itemRows.map((i) => [S(i._id), i]));
    const invoiced = await invoicedBySoLine(so).catch(() => new Map());
    const soWos = wos.filter((w) => S(w.salesOrder) === S(so._id));
    const soShips = shipments.filter((sh) => S(sh.salesOrder) === S(so._id));

    /* Work orders without a recorded line attach to the one line with their item. */
    const lineOf = (w) => {
      if (w.salesOrderLine && (so.lines || []).some((l) => S(l._id) === S(w.salesOrderLine))) return S(w.salesOrderLine);
      return S((so.lines || []).find((l) => S(l.item) === S(w.item))?._id);
    };

    /* Each work order's dispatched / planned quantity, from shipment allocations. */
    const woShipped = new Map();
    const woPlanned = new Map();
    for (const sh of soShips) {
      for (const l of sh.lines || []) {
        for (const a of l.allocations || []) {
          const m = SHIPPED.includes(sh.status) ? woShipped : woPlanned;
          m.set(S(a.workOrder), r3((m.get(S(a.workOrder)) || 0) + (a.quantity || 0)));
        }
      }
    }

    const lines = (so.lines || []).map((l) => {
      const key = S(l._id);
      const lineWos = soWos.filter((w) => lineOf(w) === key).sort((a, b) => String(a.number).localeCompare(String(b.number)));
      const sum = (fn) => r3(lineWos.reduce((s, w) => s + (Number(fn(w)) || 0), 0));
      const produced = lineWos.length ? sum((w) => w.producedQty) : null;
      const qcApproved = lineWos.length ? r3(finals.filter((f) => lineWos.some((w) => S(w._id) === S(f.referenceId))).reduce((s, f) => s + (f.acceptedQty || 0), 0)) : null;
      const releasedToFg = lineWos.length ? sum((w) => w.releasedToFgQty) : null;
      const pdiWorkOrders = lineWos.filter(w => finals.some(f => S(f.referenceId) === S(w._id) && Number(f.acceptedQty || 0) > 0 && (f.reports || []).some(r => r.type === 'PDI' && r.file))).map(w => S(w._id));
      const hasPdi = lineWos.length > 0 && pdiWorkOrders.length === lineWos.length;
      let dispatched = 0;
      let planned = 0;
      for (const sh of soShips) {
        for (const sl of sh.lines || []) {
          if (S(sl.salesOrderLine) !== key) continue;
          if (SHIPPED.includes(sh.status)) dispatched = r3(dispatched + (sl.quantity || 0));
          else planned = r3(planned + (sl.quantity || 0));
        }
      }
      const ordered = r3(l.quantity);
      const remaining = r3(Math.max(0, ordered - dispatched));
      const fgFreeQty = r3(Math.max(0, free.get(S(l.item)) || 0));
      /* Per work order: what quality released and nobody has shipped or planned yet. */
      const woOpen = lineWos.map((w) => ({
        _id: w._id, number: w.number,
        open: r3(Math.max(0, (w.releasedToFgQty || 0) - (woShipped.get(S(w._id)) || 0) - (woPlanned.get(S(w._id)) || 0))),
      }));
      /* Only finished goods that production completed for this line can go.
         FG stock with no work order behind it (opening stock, adjustments,
         imports) is never dispatched against an order. */
      const fromWos = lineWos.length ? r3(woOpen.reduce((s, w) => s + w.open, 0)) : 0;
      const available = r3(Math.max(0, Math.min(remaining - planned, fromWos, fgFreeQty)));
      const invoicedQty = r3(invoiced.get(key) || 0);
      const inFg = lineWos.length ? r3(lineWos.reduce((a, w) => a + Math.max(0, (w.releasedToFgQty || 0) - (woShipped.get(S(w._id)) || 0)), 0)) : 0;
      return {
        _id: l._id, item: l.item, sku: l.productCode || itemOf.get(S(l.item))?.sku, name: l.productName || l.description || itemOf.get(S(l.item))?.name, uom: l.uom,
        ordered, produced, qcApproved, releasedToFg, dispatched, planned, remaining, available,
        fgFree: fgFreeQty, inFg, invoiced: invoicedQty, hasPdi, pdiWorkOrders,
        note: !lineWos.length
          ? (fgFreeQty > 0 ? `No work order on this line — the ${fgFreeQty} in the FG store were not made by production for this order and cannot be dispatched against it.` : 'No work order on this line yet.')
          : null,
        workOrders: lineWos.map((w) => ({ _id: w._id, number: w.number, stage: w.productionStage, quantity: w.quantity, produced: w.producedQty || 0, releasedToFg: w.releasedToFgQty || 0, dispatched: woShipped.get(S(w._id)) || 0 })),
        woOpen,
      };
    });

    const decision = so.dispatchDecision || 'PENDING';
    const orderBlockers = [
      !OPEN_SO.includes(so.status) && `${so.number} is ${String(so.status).toLowerCase().replace(/_/g, ' ')} — only a confirmed order dispatches.`,
      decision === 'PENDING' && `Sales has not released ${so.number} for dispatch yet.`,
      decision === 'HOLD' && `Sales has ${so.number} on hold — ${so.dispatchDecisionReason || 'no reason given'}.`,
      decision === 'NO' && `Sales has declined dispatch for ${so.number} — ${so.dispatchDecisionReason || 'no reason given'}.`,
      !fg && 'This plant has no finished-goods store, so nothing can be issued for dispatch.',
    ].filter(Boolean);

    out.push({
      _id: so._id, number: so.number, customer: so.customer, status: so.status, date: so.date, promisedDate: so.promisedDate,
      salesDecision: decision, fgStore: fg ? { _id: fg._id, code: fg.code } : null, plant: so.plant,
      lines,
      totals: {
        ordered: r3(lines.reduce((s, l) => s + l.ordered, 0)),
        dispatched: r3(lines.reduce((s, l) => s + l.dispatched, 0)),
        available: r3(lines.reduce((s, l) => s + l.available, 0)),
        remaining: r3(lines.reduce((s, l) => s + l.remaining, 0)),
        planned: r3(lines.reduce((s, l) => s + l.planned, 0)),
      },
      blockers: orderBlockers,
      ready: !orderBlockers.length && lines.some((l) => l.available > 0),
      shipments: soShips.map((sh) => ({ _id: sh._id, number: sh.number, status: sh.status })),
    });
  }
  return out;
}

/** Sales orders with something still to dispatch; `ready` = something can go now. */
export async function eligibleOrders({ q, readyOnly, limit = 100 } = {}) {
  const filter = { status: { $in: OPEN_SO } };
  if (q) filter.number = { $regex: String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const orders = await M('SalesOrder').find(filter).select('_id').sort({ date: -1 }).limit(Math.min(Number(limit) || 100, 300)).lean();
  const rows = await positions(orders.map((o) => o._id));
  return rows
    .filter((o) => o.totals.remaining > 0)
    .filter((o) => (readyOnly === true || readyOnly === 'true' ? o.ready : true))
    .sort((a, b) => Number(b.ready) - Number(a.ready) || String(a.number).localeCompare(String(b.number)));
}

export async function orderPosition(orderId) {
  if (!mongoose.isValidObjectId(S(orderId))) throw badRequest('That is not a sales order id.');
  const [row] = await positions([orderId]);
  if (!row) throw notFound('Sales order not found');
  return row;
}

/* -------------------------------------------------------------------------- *
 * Planning
 * -------------------------------------------------------------------------- */

/** Validates requested lines against a position and splits each across work orders, oldest first. */
export function allocate(position, requested, { preferWorkOrder } = {}) {
  const want = (requested || []).map((l) => ({ line: S(l.salesOrderLine || l.line || l._id), quantity: r3(l.quantity) })).filter((l) => l.quantity > 0);
  if (!want.length) throw badRequest('Enter a quantity on at least one line.');
  const seen = new Set();
  const out = want.map((w) => {
    if (seen.has(w.line)) throw badRequest('A line appears twice — enter its quantity once.');
    seen.add(w.line);
    const pl = position.lines.find((l) => S(l._id) === w.line);
    if (!pl) throw badRequest('One of the lines is not on this sales order.');
    const label = pl.sku || pl.name || 'line';
    if (w.quantity > pl.available) {
      throw conflict(
        `${label}: ${w.quantity} asked, ${pl.available} can go — ordered ${pl.ordered}, dispatched ${pl.dispatched}, planned ${pl.planned}` +
        `${pl.releasedToFg != null ? `, released to FG ${pl.releasedToFg}` : ''}, free in FG ${pl.fgFree}.`,
        { code: 'OVER_DISPATCH', line: w.line, available: pl.available },
      );
    }
    let left = w.quantity;
    const allocations = [];
    const order = preferWorkOrder ? [...pl.woOpen].sort((a, b) => Number(S(b._id) === S(preferWorkOrder)) - Number(S(a._id) === S(preferWorkOrder))) : pl.woOpen;
    for (const wo of order) {
      if (left <= 0) break;
      const take = r3(Math.min(left, wo.open));
      if (take > 0) { allocations.push({ workOrder: wo._id, workOrderNumber: wo.number, quantity: take }); left = r3(left - take); }
    }
    return { salesOrderLine: pl._id, item: pl.item, sku: pl.sku, name: pl.name, quantity: w.quantity, allocations, fgFree: pl.fgFree };
  });
  /* Two lines of one item draw on the same FG stock. */
  const byItem = new Map();
  for (const l of out) byItem.set(S(l.item), { q: r3((byItem.get(S(l.item))?.q || 0) + l.quantity), free: l.fgFree, label: l.sku || l.name });
  for (const [, v] of byItem) {
    if (v.q > v.free) throw conflict(`${v.label}: ${v.q} asked across lines, ${v.free} free in the FG store.`, { code: 'OVER_DISPATCH' });
  }
  return out.map(({ fgFree, ...l }) => l); // eslint-disable-line no-unused-vars
}

/**
 * Posts a dispatch plan (round 107): the shipment, released to dispatch at once — there is no
 * approval on dispatch — with its sales invoice generated as a draft for Accounts to complete and
 * post (services/shipmentInvoice.js). Then Dispatch records the packing and gives the clearance,
 * which issues the delivery challan: the shipment is ready for the gate. Quantities are held against
 * other plans until it is posted or cancelled; a plan can only take what is still to go on the order.
 *
 * `invoiceDraft: false` / `autoSubmit: false` are for the work-order screen's dispatch, which
 * follows its own invoice and submits itself.
 */
export async function planShipment({ salesOrder, body = {}, actor, invoiceDraft = true, autoSubmit = true }) {
  if (body.requestKey) {
    const again = await M('Shipment').findOne({ requestKey: String(body.requestKey) }).lean();
    if (again) return again;
  }
  const planned = await planLocked({ salesOrder, body, actor });
  if (autoSubmit && planned.status === 'DRAFT') {
    try { await submitShipment({ id: planned._id, actor }); } catch (err) { console.error(`[dispatch] ${planned.number} not released:`, err.message); }
  }
  let invoice = null;
  if (invoiceDraft) {
    try {
      const { ensureDraft } = await import('./shipmentInvoice.js');
      const inv = await ensureDraft({ shipmentId: planned._id, actor });
      invoice = { _id: inv._id, number: inv.number, status: inv.status };
    } catch (err) {
      /* The plan stands; Sales › Invoices › To complete offers "Prepare invoice" for it. */
      console.error(`[dispatch] invoice for ${planned.number} not generated:`, err.message);
    }
  }
  const fresh = await M('Shipment').findById(planned._id).lean();
  return { ...fresh, invoiceDraft: invoice };
}

async function planLocked({ salesOrder, body = {}, actor }) {
  return withLock(`dispatch:so:${S(salesOrder)}`, async () => {
    /* The same form sent twice at once: the second waits for the lock, then finds the first. */
    if (body.requestKey) {
      const again = await M('Shipment').findOne({ requestKey: String(body.requestKey) }).lean();
      if (again) return again;
    }
    const position = await orderPosition(salesOrder);
    if (position.blockers.length) throw conflict(position.blockers.join(' '), { code: 'NOT_READY', blockers: position.blockers });
    const lines = allocate(position, body.lines, { preferWorkOrder: body.preferWorkOrder });
    const { nextNumber, numberFromSalesOrder } = await import('./numberSeries.js');
    const plannedDate = body.plannedDate ? new Date(body.plannedDate) : null;
    if (plannedDate && Number.isNaN(plannedDate.getTime())) throw badRequest('The planned date is not a date.');
    const clean = (v, n = 120) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
    const doc = await M('Shipment').create({
      number: await numberFromSalesOrder('Shipment', position.number), customer: position.customer?._id || position.customer, date: new Date(),
      salesOrder: position._id, salesOrderNumber: position.number,
      ...(body.preferWorkOrder ? { workOrder: body.preferWorkOrder, workOrderNumber: lines[0]?.allocations?.find((a) => S(a.workOrder) === S(body.preferWorkOrder))?.workOrderNumber } : {}),
      plant: position.plant || undefined, warehouse: position.fgStore?._id,
      lines, plannedDate: plannedDate || undefined,
      transporter: clean(body.transporter), vehicleNumber: clean(body.vehicleNumber, 20).toUpperCase().replace(/\s+/g, ''),
      driverName: clean(body.driverName, 80), driverPhone: clean(body.driverPhone, 20), mode: ['TRANSPORTER', 'OWN_VEHICLE', 'CUSTOMER_PICKUP'].includes(body.mode) ? body.mode : 'TRANSPORTER',
      remarks: clean(body.remarks, 500),
      checklist: DEFAULT_CHECKLIST.map((label) => ({ label, done: false })),
      status: 'DRAFT', requestKey: body.requestKey ? String(body.requestKey).slice(0, 80) : undefined,
      createdBy: actor?._id,
    });
    await recordAudit({ action: 'CREATE', module: 'dispatch', entityType: 'Shipment', entityId: doc._id, entityNumber: doc.number, actor,
      message: `Dispatch planned against ${position.number}: ${lines.map((l) => `${l.sku || l.name} × ${l.quantity}`).join(', ')}` });
    return doc.toObject();
  }, { busyMessage: 'Another dispatch on this sales order is being saved — try again in a moment.' });
}

async function loadShipment(id, session) {
  if (!mongoose.isValidObjectId(S(id))) throw badRequest('That is not a shipment id.');
  const sh = await M('Shipment').findById(id).session(session || null);
  if (!sh) throw notFound('Shipment not found');
  return sh;
}

/**
 * Releases a planned shipment to dispatch. There is no approval on dispatch (round 107): a plan is
 * ready as soon as Dispatch posts it, whatever approval policies exist for the "dispatch" module.
 * A plan left waiting for an approver from before is released here too, and its open approval
 * request closed.
 */
export async function submitShipment({ id, actor }) {
  const sh = await loadShipment(id);
  if (!sh.salesOrder) throw conflict(`${sh.number} is a single work-order shipment.`);
  if (!['DRAFT', 'REJECTED', 'PENDING_APPROVAL'].includes(sh.status)) throw conflict(`${sh.number} is ${sh.status.toLowerCase().replace(/_/g, ' ')} — it is already released to dispatch.`);
  if (sh.status === 'PENDING_APPROVAL' && sh.approval?.requestId && M('ApprovalRequest')) {
    await M('ApprovalRequest').updateOne({ _id: sh.approval.requestId, status: 'PENDING' }, { $set: { status: 'CANCELLED', closedAt: new Date() } }).catch(() => {});
  }
  const upd = await M('Shipment').updateOne({ _id: sh._id, status: { $in: ['DRAFT', 'REJECTED', 'PENDING_APPROVAL'] } }, {
    $set: { status: 'APPROVED', 'approval.status': 'NOT_REQUIRED', updatedBy: actor?._id },
  });
  if (upd.modifiedCount !== 1) throw conflict(`${sh.number} changed a moment ago — reload it.`);
  await recordAudit({ action: 'SUBMIT', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor,
    message: 'Dispatch plan released — no approval on dispatch' });
  return M('Shipment').findById(sh._id).lean();
}

/* -------------------------------------------------------------------------- *
 * Posting — the goods leave
 * -------------------------------------------------------------------------- */

/**
 * Posts an approved shipment: transport details and checklist, re-check of
 * every quantity inside the transaction, FG stock issued, order and work
 * orders updated. Idempotent on the shipment.
 */
export async function postShipment({ id, body = {}, actor, viaInvoice = null }) {
  const first = await loadShipment(id);
  if (SHIPPED.includes(first.status)) throw conflict(`${first.number} was already dispatched.`, { code: 'ALREADY_POSTED' });
  /* Round 107: a plan with its sales invoice gets its delivery challan on dispatch clearance — after
     Accounts has posted the invoice (which carries the vehicle, LR and e-way bill) and the packing
     is recorded. Plans made before keep this path. */
  if (!viaInvoice && first.salesInvoice) {
    const inv = await M('SalesInvoice').findById(first.salesInvoice).select('number status origin').setOptions({ skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true }).lean();
    if (inv?.origin === 'DISPATCH_PLAN' && inv.status !== 'CANCELLED') {
      throw Object.assign(conflict(`${first.number} gets its delivery challan on dispatch clearance: Accounts posts its sales invoice (${inv.number}), you record the packing and give the clearance — then it is ready for the gate.`, { invoice: { _id: inv._id, number: inv.number } }), { code: 'INVOICE_DRIVEN' });
    }
  }
  if (first.status !== 'APPROVED') {
    throw conflict(`${first.number} is ${first.status.toLowerCase().replace(/_/g, ' ')} — it must be approved before it can be dispatched.`);
  }
  if (!first.salesOrder) throw conflict(`${first.number} is not against a sales order.`);
  /* No approval on dispatch (round 107): an approved status means "released", nothing more to check. */
  /* Order-to-cash: packed and cleared before the challan (O2C-505 / 601). Under those controls
     the challan is not the vehicle leaving — the gate checks it out with its invoice (O2C-604). */
  const logistics = await import('./o2c/logistics.js');
  const { controls } = await logistics.assertPostable(first);

  return withLock(`dispatch:so:${S(first.salesOrder)}`, async () => {
    const result = await withTransaction(async (session) => {
      const sh = await loadShipment(id, session);
      if (sh.status !== 'APPROVED') throw conflict(`${sh.number} is no longer approved to dispatch (${sh.status.toLowerCase()}).`, { code: 'ALREADY_POSTED' });

      /* Quantities as they stand now, without this shipment's own plan. */
      const [position] = await positions([sh.salesOrder], { session, excludeShipment: sh._id });
      if (!position) throw notFound('The sales order of this shipment no longer exists.');
      if (position.blockers.length) throw conflict(position.blockers.join(' '), { code: 'NOT_READY', blockers: position.blockers });

      const so = await M('SalesOrder').findById(sh.salesOrder).select('number lines').session(session).lean();
      /*
       * The e-way bill is judged on this consignment's value with GST.
       *
       * It compared the order's invoices raised so far — and a shipment is invoiced after it is
       * posted, so the first shipment of every order read ₹0 and was never asked for one. Under
       * the order-to-cash controls the e-way bill is checked at the gate instead, against the
       * invoice, because the invoice now comes between the challan and the vehicle leaving.
       */
      /* Posted on dispatch clearance with the sales invoice's details: the clearance is the
         dispatch check; the older checklist is not asked again. */
      const v = validateDispatch({ ...sh.toObject(), ...body, mode: body.mode || sh.mode }, { invoiceTotal: controls ? 0 : logistics.consignmentValue(so, sh.lines), ...(viaInvoice ? { checklist: [] } : {}) });

      const lines = allocate(position, sh.lines.map((l) => ({ salesOrderLine: l.salesOrderLine, quantity: l.quantity })), { preferWorkOrder: sh.workOrder });
      const problems = [];
      for (const l of lines) {
        const pl = position.lines.find((x) => S(x._id) === S(l.salesOrderLine));
        for (const a of l.allocations || []) if (!pl.pdiWorkOrders.includes(S(a.workOrder))) problems.push(`${pl.sku || pl.name}: ${a.workOrderNumber || a.workOrder} has no accepted final inspection with an attached PDI report.`);
      }
      if (problems.length) throw conflict(problems.join(' '), { code: 'NOT_READY', blockers: problems });

      const { issueFifo } = await import('./stockService.js');
      const movements = [];
      for (const l of lines) {
        const out = await issueFifo({
          item: l.item, warehouse: position.fgStore._id, quantity: l.quantity,
          movementType: 'SALES_DELIVERY', referenceType: 'Shipment', referenceId: sh._id, referenceNumber: sh.number,
          user: actor?._id, remarks: `Dispatch ${sh.number} against ${position.number}`, allowNegative: false,
        }, session);
        movements.push(...(out.entries || []).map((e) => e._id).filter(Boolean));
      }

      const now = new Date();
      await (await import('./productSerials.js')).claimShipmentSerials({sh,lines,session,now});
      const upd = await M('Shipment').updateOne({ _id: sh._id, status: 'APPROVED' }, { $set: {
        status: 'POSTED', postedAt: now, dispatchedAt: now, lines, serialRequiresGateOut: controls,
        mode: v.mode, transporter: v.transporter, vehicleNumber: v.vehicleNumber, driverName: v.driverName, driverPhone: v.driverPhone,
        lrNumber: v.lrNumber, lrDate: v.lrDate, ewayBillNumber: v.ewayBillNumber, ewayExemptReason: v.ewayExemptReason,
        freightCost: v.freightCost, packages: v.packages, remarks: v.remarks || sh.remarks,
        checklist: viaInvoice ? (sh.toObject().checklist || []) : v.checklistLabels.map((label) => ({ label, done: true, by: actor?._id, at: now })),
        dispatchedBy: actor?._id, dispatchedByName: actor?.name, stockMovements: movements, transitStatus: controls ? 'NOT_STARTED' : 'IN_TRANSIT',
      }, $push: { tracking: controls
        ? { status: 'CHALLAN_ISSUED', note: `Loaded on ${v.vehicleNumber}${v.lrNumber ? `, LR ${v.lrNumber}` : ''} — ${viaInvoice ? 'with its tax invoice; waiting for gate-out' : 'waiting for the tax invoice and gate-out'}`, at: now, by: actor?._id, byName: actor?.name }
        : { status: 'DISPATCHED', note: `Left on ${v.vehicleNumber}${v.lrNumber ? `, LR ${v.lrNumber}` : ''}`, at: now, by: actor?._id, byName: actor?.name } } }, { session });
      if (upd.modifiedCount !== 1) throw conflict(`${sh.number} was dispatched by someone else a moment ago.`, { code: 'ALREADY_POSTED' });

      /* The order: delivered quantity per line and its delivery status. */
      const inc = {};
      for (const l of lines) {
        const idx = (so.lines || []).findIndex((x) => S(x._id) === S(l.salesOrderLine));
        if (idx >= 0) inc[`lines.${idx}.deliveredQty`] = l.quantity;
      }
      const delivered = new Map(position.lines.map((pl) => [S(pl._id), pl.dispatched]));
      for (const l of lines) delivered.set(S(l.salesOrderLine), r3((delivered.get(S(l.salesOrderLine)) || 0) + l.quantity));
      const allDone = position.lines.every((pl) => (delivered.get(S(pl._id)) || 0) >= pl.ordered);
      const anyDone = [...delivered.values()].some((q) => q > 0);
      await M('SalesOrder').collection.updateOne({ _id: so._id }, {
        $inc: inc,
        $set: { deliveryStatus: allDone ? 'DELIVERED' : anyDone ? 'PARTIAL' : 'NOT_DELIVERED', dispatchStatus: allDone ? 'DISPATCHED' : 'PARTIALLY_DISPATCHED', ...(allDone ? { dispatchedAt: now } : {}) },
        $push: { shipments: { shipment: sh._id, number: sh.number, date: now, status: 'POSTED', quantity: r3(lines.reduce((s, l) => s + l.quantity, 0)) } },
      }, { session });

      /* Work orders: link the shipment; close the ones whose full quantity has now left. */
      const closed = [];
      const woIds = [...new Set(lines.flatMap((l) => l.allocations.map((a) => S(a.workOrder))))];
      for (const woId of woIds) {
        const wo = await M('WorkOrder').findById(woId).select('number quantity productionStage shipment').session(session).lean();
        const pl = position.lines.find((x) => x.workOrders.some((w) => S(w._id) === woId));
        const before = pl?.workOrders.find((w) => S(w._id) === woId)?.dispatched || 0;
        const now2 = r3(before + lines.flatMap((l) => l.allocations).filter((a) => S(a.workOrder) === woId).reduce((s, a) => s + a.quantity, 0));
        const $set = { dispatchedQty: now2, dispatchedAt: now };
        if (!wo.shipment) { $set.shipment = sh._id; $set.shipmentNumber = sh.number; }
        const built = ['INSPECTION', 'QC_PASSED', 'INVOICING'].includes(wo.productionStage);
        if (now2 >= Number(wo.quantity || 0) && built) { $set.productionStage = 'CLOSED'; $set.closedAt = now; closed.push(wo.number); }
        await M('WorkOrder').collection.updateOne({ _id: wo._id }, { $set }, { session });
      }

      await recordAudit({ action: 'POST', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor,
        message: `Dispatched against ${position.number} on ${v.vehicleNumber}${v.lrNumber ? `, LR ${v.lrNumber}` : ''}: ${lines.map((l) => `${l.sku || l.name} × ${l.quantity}`).join(', ')} — issued from ${position.fgStore.code}${closed.length ? `; closed ${closed.join(', ')}` : ''}` }, session);

      return { shipment: { _id: sh._id, number: sh.number }, salesOrder: position.number, lines: lines.map((l) => ({ sku: l.sku, quantity: l.quantity })), closedWorkOrders: closed, complete: allDone };
    });
    /* The delivery challan and outward gate pass numbers — taken once the posting has committed,
       so a refused posting never leaves a gap in the challan series (O2C-602). */
    try {
      const fresh = await M('Shipment').findById(result.shipment._id).select('challanNumber gatePass').lean();
      if (!fresh.challanNumber) {
        const docs = await logistics.documentNumbers(fresh);
        await M('Shipment').updateOne({ _id: result.shipment._id, challanNumber: { $exists: false } }, { $set: docs });
        Object.assign(result.shipment, { challanNumber: docs.challanNumber, gatePassNumber: docs.gatePass.number });
      }
    } catch (err) {
      console.error(`[dispatch] challan number for ${result.shipment.number} not assigned:`, err.message);
    }
    if (controls && !viaInvoice) {
      try {
        const { tell } = await import('./o2c/lifecycle.js');
        await tell('accounts.create', { order: { _id: first.salesOrder, number: result.salesOrder }, title: `${result.shipment.number}: raise the tax invoice`, body: `Challan ${result.shipment.challanNumber || ''} issued — the goods leave the gate once the tax invoice (and the e-way bill above the limit) is ready (O2C-603).` });
      } catch { /* the invoicing queue lists it */ }
    }
    announceAsync('Shipment.dispatched', { _id: result.shipment._id, number: result.shipment.number, salesOrderNumber: result.salesOrder }, { actor });
    return { ...result, awaitingGateOut: controls };
  }, { busyMessage: 'Another dispatch on this sales order is being posted — try again in a moment.' });
}

/* -------------------------------------------------------------------------- *
 * After it leaves: tracking, documents, delivery; and cancelling a plan
 * -------------------------------------------------------------------------- */

const TRACK = ['IN_TRANSIT', 'DELAYED', 'AT_DESTINATION'];

export async function addTracking({ id, body = {}, actor }) {
  const sh = await loadShipment(id);
  if (sh.status !== 'POSTED') throw conflict(`${sh.number} is ${sh.status.toLowerCase()} — tracking is for goods on the road.`);
  const status = TRACK.includes(body.status) ? body.status : null;
  if (!status) throw badRequest(`Status is one of ${TRACK.join(', ').toLowerCase().replace(/_/g, ' ')}.`);
  const note = String(body.note || '').trim().slice(0, 300);
  const location = String(body.location || '').trim().slice(0, 120);
  if (!note && !location) throw badRequest('Say where it is or what happened.');
  await M('Shipment').updateOne({ _id: sh._id }, { $set: { transitStatus: status }, $push: { tracking: { status, location, note, at: new Date(), by: actor?._id, byName: actor?.name } } });
  await recordAudit({ action: 'UPDATE', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor, message: `Tracking: ${status.toLowerCase().replace(/_/g, ' ')}${location ? ` at ${location}` : ''}${note ? ` — ${note}` : ''}` });
  return shipmentView(sh._id);
}

export async function addDocuments({ id, body = {}, actor }) {
  const sh = await loadShipment(id);
  if (['CANCELLED', 'REJECTED'].includes(sh.status)) throw conflict(`${sh.number} is ${sh.status.toLowerCase()}.`);
  const ids = [].concat(body.files || []).map(S).filter((x) => mongoose.isValidObjectId(x));
  if (!ids.length) throw badRequest('Name the uploaded files to attach.');
  const assets = await M('FileAsset').find({ _id: { $in: ids } }).select('originalName').lean();
  if (!assets.length) throw badRequest('None of those files exist.');
  const have = new Set((sh.documents || []).map((d) => S(d.file)));
  const kind = ['LR', 'EWAY_BILL', 'INVOICE', 'PACKING_LIST', 'PDI', 'POD', 'PHOTO', 'OTHER'].includes(body.kind) ? body.kind : 'OTHER';
  const add = assets.filter((a) => !have.has(S(a._id))).map((a) => ({ file: a._id, kind, name: a.originalName, at: new Date(), by: actor?._id }));
  if (add.length) await M('Shipment').updateOne({ _id: sh._id }, { $push: { documents: { $each: add } } });
  await recordAudit({ action: 'UPLOAD', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor, message: `${add.length} ${kind.toLowerCase().replace(/_/g, ' ')} document(s) attached` });
  return shipmentView(sh._id);
}

export async function confirmDelivery({ id, body = {}, actor }) {
  const sh = await loadShipment(id);
  if (sh.status === 'COMPLETED') throw conflict(`${sh.number} is already confirmed delivered.`);
  if (sh.status !== 'POSTED') throw conflict(`${sh.number} has not left yet — it is ${sh.status.toLowerCase().replace(/_/g, ' ')}.`);
  await (await import('./o2c/logistics.js')).assertDeliverable(sh);
  const name = String(body.receivedBy || body.name || '').trim().slice(0, 120);
  if (name.length < 2) throw badRequest('Enter who received the goods.');
  const typed = typeof body.deliveredAt === 'string' ? body.deliveredAt.trim() : body.deliveredAt;
  const dayOnly = typeof typed === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(typed);
  let at = typed ? new Date(typed) : new Date();
  if (Number.isNaN(at.getTime())) throw badRequest('The delivery date is not a date.');
  /*
   * The acknowledgement is a date, not a time — that is what the desk types. Compared as an
   * instant it was midnight, so every delivery signed for on the day it left was refused for
   * coming "before the dispatch": exactly the local run that leaves at eight and is received at
   * two. A date stands for the whole of its day; on the day it left, it is stamped with the
   * time it left, so the timeline still reads in order.
   */
  const left = sh.dispatchedAt || sh.postedAt || null;
  if (left) {
    const leftAt = new Date(left);
    /* The same for a time: the desk's box holds hours and minutes, so "11:26" stands for that whole
       minute — confirmed in the minute the goods left (11:26:39), it is not "before the dispatch". */
    const until = new Date(at.getTime() + (dayOnly ? 24 * 60 * 60 * 1000 : 60 * 1000) - 1);
    if (until < leftAt) throw badRequest('Delivery cannot be before the dispatch.');
    if (at < leftAt) at = leftAt;
  }
  if (at > new Date(Date.now() + 5 * 60 * 1000)) throw badRequest('Delivery cannot be in the future.');
  const remarks = String(body.remarks || '').trim().slice(0, 500);
  const upd = await M('Shipment').updateOne({ _id: sh._id, status: 'POSTED' }, {
    $set: { status: 'COMPLETED', deliveredAt: at, acknowledgement: { name, at, remarks }, transitStatus: 'DELIVERED' },
    $push: { tracking: { status: 'DELIVERED', note: `Received by ${name}${remarks ? ` — ${remarks}` : ''}`, at, by: actor?._id, byName: actor?.name } },
  });
  if (upd.modifiedCount !== 1) throw conflict(`${sh.number} was confirmed by someone else a moment ago.`);
  if (sh.salesOrder) {
    await M('SalesOrder').collection.updateOne({ _id: sh.salesOrder, 'shipments.shipment': sh._id }, { $set: { 'shipments.$.status': 'COMPLETED' } }).catch(() => {});
  }
  if (body.files) await addDocuments({ id: sh._id, body: { files: body.files, kind: 'POD' }, actor });
  await recordAudit({ action: 'UPDATE', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor, message: `Delivery confirmed — received by ${name}` });
  /* Round 122: the customer is told the goods arrived — from this person's own Gmail, unless they
     untick it or Setup › Mail turns it off. It never throws: the delivery above stands either way,
     and the shipment keeps what happened to the mail (deliveryMail) so it can be sent by hand. */
  const { autoDeliveryMail } = await import('./mail/documentMail.js');
  const deliveryMailResult = await autoDeliveryMail({ shipmentId: sh._id, actor, wanted: body.mailCustomer !== false && body.mailCustomer !== 'false' });
  return { ...(await shipmentView(sh._id)), deliveryMailResult };
}

export async function cancelShipment({ id, body = {}, actor }) {
  const sh = await loadShipment(id);
  if (SHIPPED.includes(sh.status)) throw conflict(`${sh.number} has left the plant. Goods coming back are a sales return, not a cancelled dispatch.`);
  if (sh.salesInvoice) {
    const inv = await M('SalesInvoice').findById(sh.salesInvoice).select('number status origin').setOptions({ skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true }).lean();
    if (inv?.origin === 'DISPATCH_PLAN' && inv.status === 'POSTED') {
      throw Object.assign(conflict(`${sh.number} has a posted tax invoice (${inv.number}). Accounts cancels it with a credit note before the plan can be cancelled.`), { code: 'INVOICE_POSTED' });
    }
  }
  if (sh.status === 'CANCELLED') throw conflict(`${sh.number} is already cancelled.`);
  const reason = String(body.reason || '').trim().slice(0, 300);
  if (reason.length < 3) throw badRequest('Give a reason for cancelling the dispatch plan.');
  if (sh.status === 'PENDING_APPROVAL' && sh.approval?.requestId) {
    await M('ApprovalRequest').updateOne({ _id: sh.approval.requestId, status: 'PENDING' }, { $set: { status: 'CANCELLED', closedAt: new Date() } }).catch(() => {});
  }
  const upd = await M('Shipment').updateOne({ _id: sh._id, status: { $in: PLANNED.concat('REJECTED') } }, { $set: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: reason } });
  if (upd.modifiedCount !== 1) throw conflict(`${sh.number} changed a moment ago — reload it.`);
  /* Its draft sales invoice goes with it (round 107). */
  try { const { cancelForShipment } = await import('./shipmentInvoice.js'); await cancelForShipment({ shipmentId: sh._id, reason, actor }); } catch (err) { console.error(`[dispatch] draft invoice of ${sh.number} not withdrawn:`, err.message); }
  await recordAudit({ action: 'CANCEL', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor, message: `Dispatch plan cancelled — ${reason}` });
  return shipmentView(sh._id);
}

/** Edits a plan's quantities / transport before it is approved. */
export async function updatePlan({ id, body = {}, actor }) {
  const sh = await loadShipment(id);
  if (!['DRAFT', 'REJECTED'].includes(sh.status)) throw conflict(`${sh.number} is ${sh.status.toLowerCase().replace(/_/g, ' ')} — only a plan that is not out for approval can change.`);
  return withLock(`dispatch:so:${S(sh.salesOrder)}`, async () => {
    const set = {};
    if (body.lines) {
      const [position] = await positions([sh.salesOrder], { excludeShipment: sh._id });
      set.lines = allocate(position, body.lines);
    }
    for (const k of ['transporter', 'driverName', 'driverPhone', 'remarks']) if (body[k] !== undefined) set[k] = String(body[k] ?? '').trim().slice(0, k === 'remarks' ? 500 : 120);
    if (body.vehicleNumber !== undefined) set.vehicleNumber = String(body.vehicleNumber || '').toUpperCase().replace(/\s+/g, '').slice(0, 20);
    if (body.plannedDate !== undefined) set.plannedDate = body.plannedDate ? new Date(body.plannedDate) : null;
    if (body.mode && ['TRANSPORTER', 'OWN_VEHICLE', 'CUSTOMER_PICKUP'].includes(body.mode)) set.mode = body.mode;
    if (sh.status === 'REJECTED') set.status = 'DRAFT';
    await M('Shipment').updateOne({ _id: sh._id }, { $set: { ...set, updatedBy: actor?._id } });
    await recordAudit({ action: 'UPDATE', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor, message: 'Dispatch plan updated' });
    return shipmentView(sh._id);
  });
}

/* -------------------------------------------------------------------------- *
 * Reads
 * -------------------------------------------------------------------------- */

export async function shipmentView(id) {
  if (!mongoose.isValidObjectId(S(id))) throw badRequest('That is not a shipment id.');
  const sh = await M('Shipment').findById(id)
    .populate('customer', 'code name')
    .populate('documents.file', 'originalName secureUrl mimeType bytes')
    .populate('attachments', 'originalName secureUrl mimeType bytes')
    .lean();
  if (!sh) throw notFound('Shipment not found');
  const audit = M('AuditEvent') ? await M('AuditEvent').find({ entityType: 'Shipment', entityId: sh._id }).sort({ createdAt: -1 }).limit(50).select('action message actorName createdAt').lean().catch(() => []) : [];
  /* Its sales invoice (round 107): a draft Sales completes and posts — that sends the goods. */
  const inv = sh.salesInvoice ? await M('SalesInvoice').findById(sh.salesInvoice).select('number status origin grandTotal postedAt dispatchDetails').setOptions({ skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true }).lean() : null;
  const invoice = inv ? { _id: inv._id, number: inv.number, status: inv.status, origin: inv.origin || null, draft: inv.status === 'DRAFT' && /^DRAFT-/.test(String(inv.number)), grandTotal: inv.status === 'DRAFT' ? null : inv.grandTotal, postedAt: inv.postedAt || null,
    /* The transport Accounts entered — the shipment takes it when the challan is issued. */
    transport: inv.origin === 'DISPATCH_PLAN' ? (({ updatedAt, updatedBy, updatedByName, customerPoNumber, customerPoDate, placeOfSupplyCode, remarks, ...t }) => t)(inv.dispatchDetails || {}) : null } : null; // eslint-disable-line no-unused-vars
  /* A plan with its invoice: shipment → invoice (Accounts) → packing → clearance (challan) → gate. */
  const invoiceDriven = Boolean(inv && inv.origin === 'DISPATCH_PLAN' && inv.status !== 'CANCELLED');
  return { ...sh, invoice, invoiceDriven, history: audit };
}

export async function listShipments({ status, salesOrder, q, limit = 100 } = {}) {
  const filter = {};
  if (status) filter.status = { $in: String(status).split(',') };
  if (salesOrder && mongoose.isValidObjectId(S(salesOrder))) filter.salesOrder = salesOrder;
  if (q) {
    const rx = { $regex: String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    filter.$or = [{ number: rx }, { salesOrderNumber: rx }, { vehicleNumber: rx }, { lrNumber: rx }, { workOrderNumber: rx }];
  }
  const rows = await M('Shipment').find(filter).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 100, 300))
    .select('number status salesOrder salesOrderNumber workOrderNumber customer lines.quantity lines.sku lines.name vehicleNumber lrNumber transporter plannedDate dispatchedAt deliveredAt transitStatus approval.status createdAt updatedAt salesInvoice salesInvoiceNumber packing.at clearance.at postedAt gateOut.at cancelledAt challanNumber stepReminder')
    .populate('customer', 'code name').lean();
  /* Each with the step it waits on, whose it is and for how long (services/shipmentProcess.js). */
  const { withNextSteps } = await import('./shipmentProcess.js');
  return withNextSteps(rows);
}

export default { positions, eligibleOrders, orderPosition, planShipment, submitShipment, postShipment, addTracking, addDocuments, confirmDelivery, cancelShipment, updatePlan, shipmentView, listShipments };
