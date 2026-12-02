import mongoose from 'mongoose';
import { withLock } from './locks.js';
import { recordAudit } from './audit.js';
import { conflict, notFound } from '../utils/errors.js';

/**
 * Accept a whole sales order and open its work orders in one step (round 116).
 *
 * Before this, Plant flow › Lines to open asked for one decision per line: accept the order, then
 * per product "Work order", a dialog, a quantity, and again — 70 times for a 70-line panel order.
 * Now production accepts the order once and every line that still needs a work order gets one:
 *
 *   1. ACCEPT   the order is acknowledged — the production handoff and, when Design has handed it
 *               over, the handover itself — exactly what "Accept" and the inbox's "Acknowledge" do.
 *   2. BOMs     a panel line whose BOM is written on the order (its BOQ sheet or its quotation) and
 *               whose materials are all on the Store Master gets that BOM, approved with the order —
 *               what "Make the BOMs" on the panels board does (services/panelOrders.js).
 *   3. WORK ORDERS  one per line, for what is left to plan on it, through openWorkOrder — the same
 *               gates as one at a time: a confirmed order, engineering not frozen, never more than
 *               was ordered, only an approved BOM. A line with its BOM takes it; one without opens
 *               all the same and takes its BOM when it is made (engineering attaches it, or the
 *               panel BOM attaches itself when its materials are matched).
 *   4. FLOORS   each work order is on its shop floor from the moment it exists — the floor is its
 *               product's (services/shopfloors.js) — and the floor team sees it on its list once
 *               Design has handed the order over (O2C-309), as before.
 *
 * Nothing about who decides changes: the planner (production.create) does it, as before, and every
 * gate is the one already there. `plan()` says what will happen; `acceptAndOpen()` does it, a line
 * at a time, and reports every line it could not open and why. Run again, it opens only what is
 * still left.
 */

const M = (n) => mongoose.model(n);
const S = (v) => String(v?._id ?? v ?? '');
const r6 = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;

const BOM_STATES = {
  READY: 'The line\'s BOM',
  INHERIT: 'The BOM of its first work order',
  FROM_PANEL: 'Made now from the panel BOM on the order',
  TO_MATCH: 'Opens without a BOM — panel materials still to match',
  NONE: 'Opens without a BOM — engineering attaches it',
};

async function lifecycleOf(order) {
  const { OrderLifecycle } = await import('../models/orderLifecycle.js');
  const { getPolicy } = await import('./o2c/policy.js');
  const [lc, policy] = await Promise.all([
    OrderLifecycle.findOne({ salesOrder: order._id }).select('enforced freeze.at costing.status productionHandover').lean(),
    getPolicy(),
  ]);
  const handedOver = Boolean(lc?.productionHandover?.at);
  return {
    lc,
    /* Work orders open now; the floor sees them once Design hands the order over (O2C-309). */
    heldForDesign: Boolean(lc?.enforced && policy.managementApprovalBeforeRelease && !handedOver),
    /* openWorkOrder refuses every line of an order whose costing is approved and engineering frozen. */
    frozen: Boolean(lc?.enforced && (lc.freeze?.at || lc.costing?.status === 'APPROVED')),
    handedOver,
    handoverAcknowledged: Boolean(lc?.productionHandover?.acknowledgedAt),
  };
}

/** What accepting the whole order would do — nothing is written. */
export async function plan(soId) {
  const po = await import('./panelOrders.js');
  const ow = await import('./orderWorkflow.js');
  const board = await po.orderPanels(soId);
  const order = await M('SalesOrder').findById(board.order._id).lean();
  if (!order) throw notFound('Sales order not found');
  const readiness = ow.floorReadiness(order);
  const life = await lifecycleOf(order);
  const [pendingHandoffs, ackedHandoffs] = M('Handoff')
    ? await Promise.all(['PENDING', 'ACKNOWLEDGED'].map((status) => M('Handoff').countDocuments({ salesOrder: order._id, target: 'PRODUCTION', status })))
    : [0, 0];

  const lines = board.rows.map((r) => {
    const remaining = r6(Math.max(0, (Number(r.quantity) || 0) - (Number(r.planned) || 0)));
    let bom;
    if (r.bom) bom = { state: 'READY', label: r.bom.label };
    else if (r.workOrders.some((w) => w.bom)) bom = { state: 'INHERIT', label: r.workOrders.find((w) => w.bom).number };
    else if (r.panel && !r.materials.unmatched) bom = { state: 'FROM_PANEL', label: r.panel.source === 'QUOTATION' ? `quotation ${r.panel.quotationNumber}` : r.panel.boq?.sheet ? `BOQ sheet ${r.panel.boq.sheet}` : 'the order line' };
    else if (r.panel) bom = { state: 'TO_MATCH', label: `${r.materials.unmatched} material(s) to match`, unmatched: r.materials.unmatched };
    else bom = { state: 'NONE', label: '' };
    return {
      lineId: r.lineId, lineNo: r.lineNo, description: r.description, item: r.item,
      quantity: r.quantity, planned: r.planned, remaining,
      floor: r.floor || { key: 'OTHER', label: 'Other' },
      workOrders: r.workOrders.map((w) => ({ _id: w._id, number: w.number, quantity: w.quantity })),
      bom: { ...bom, text: BOM_STATES[bom.state] },
    };
  });
  const toOpen = lines.filter((l) => l.remaining > 0);
  const floors = new Map();
  for (const l of toOpen) {
    const f = floors.get(l.floor.key) || { key: l.floor.key, label: l.floor.label, lines: 0, quantity: 0, withBom: 0, bomFromPanel: 0, withoutBom: 0 };
    f.lines += 1; f.quantity = r6(f.quantity + l.remaining);
    if (['READY', 'INHERIT'].includes(l.bom.state)) f.withBom += 1;
    else if (l.bom.state === 'FROM_PANEL') f.bomFromPanel += 1;
    else f.withoutBom += 1;
    floors.set(l.floor.key, f);
  }
  const blockers = [];
  if (!readiness.ready) blockers.push(readiness.reason);
  if (life.frozen) blockers.push(`${order.number}'s costing is approved and its engineering frozen — reopen engineering to add work orders, so they are costed and approved with the rest.`);
  return {
    order: { _id: order._id, number: order.number, customer: board.order.customer, customerPoNumber: order.customerPoNumber || null, deliveryDate: order.deliveryDate || order.promisedDate || null, priority: order.priority || 'NORMAL' },
    /* Accepted only when production actually acknowledged it — not merely because nothing is pending. */
    accepted: (ackedHandoffs > 0 && pendingHandoffs === 0) || (life.handedOver && life.handoverAcknowledged),
    handedOver: life.handedOver,
    handoverAcknowledged: life.handoverAcknowledged,
    heldForDesign: life.heldForDesign,
    blockers,
    lines,
    floors: [...floors.values()].sort((a, b) => b.lines - a.lines),
    summary: {
      lines: lines.length, toOpen: toOpen.length, quantity: r6(toOpen.reduce((t, l) => t + l.remaining, 0)),
      alreadyPlanned: lines.length - toOpen.length,
      withBom: toOpen.filter((l) => ['READY', 'INHERIT'].includes(l.bom.state)).length,
      bomFromPanel: toOpen.filter((l) => l.bom.state === 'FROM_PANEL').length,
      withoutBom: toOpen.filter((l) => ['TO_MATCH', 'NONE'].includes(l.bom.state)).length,
      offFloor: toOpen.filter((l) => l.floor.key === 'OTHER').length,
    },
  };
}

/**
 * Accepts the order and opens a work order for every line with something left to plan (or the
 * lines in `lineIds`). `mayMakeBoms`: the caller may make BOMs (production.create, design.*).
 */
export async function acceptAndOpen({ soId, lineIds = null, priority, requiredBy, note, mayMakeBoms = false, actor }) {
  if (!mongoose.isValidObjectId(String(soId || ''))) throw notFound('Sales order not found');
  return withLock(`order:accept-open:${soId}`, async () => {
    const before = await plan(soId);
    if (before.blockers.length) throw conflict(before.blockers.join(' '));
    const want = Array.isArray(lineIds) && lineIds.length ? new Set(lineIds.map(String)) : null;
    const targets = before.lines.filter((l) => l.remaining > 0 && (!want || want.has(S(l.lineId))));
    const ow = await import('./orderWorkflow.js');
    const po = await import('./panelOrders.js');
    const soNumber = before.order.number;

    /* 1. Accept — the same acknowledgements as "Accept" and the inbox's "Acknowledge". */
    const accepted = await ow.acceptOrder({ orderId: soId, note: note || 'Accepted with every line opened as a work order', actor });
    let handoverAcknowledged = false;
    if (before.handedOver && !before.handoverAcknowledged) {
      try {
        const life = await import('./o2c/lifecycle.js');
        await life.acknowledgeProductionHandover({ soId, note: 'Acknowledged on accepting the order', actor });
        handoverAcknowledged = true;
      } catch { /* already acknowledged, or not enforced: nothing to add */ }
    }

    /* 2. BOMs from the panel BOMs on the order, where every material is matched. */
    let boms = null;
    const fromPanel = targets.filter((l) => l.bom.state === 'FROM_PANEL').map((l) => S(l.lineId));
    if (fromPanel.length && mayMakeBoms) {
      try { boms = (await po.makePanelBoms({ soId, lineIds: fromPanel, actor })).summary; }
      catch (err) { boms = { error: err.message }; }
    }

    /* 3. A work order per line, through the same gate as one at a time. */
    const results = [];
    for (const l of targets) {
      try {
        const wo = await ow.openWorkOrder({ orderId: soId, lineId: l.lineId, payload: { priority: priority || undefined, requiredBy: requiredBy || undefined }, actor });
        results.push({ lineId: l.lineId, lineNo: l.lineNo, item: l.item, floor: l.floor, state: 'OPENED',
          workOrder: { _id: wo._id, number: wo.number, quantity: wo.quantity, bom: Boolean(wo.bom), pendingBom: Boolean(wo.pendingBom) } });
      } catch (err) {
        results.push({ lineId: l.lineId, lineNo: l.lineNo, item: l.item, floor: l.floor, state: /fully planned/i.test(err.message) ? 'PLANNED' : 'FAILED', message: err.message });
      }
    }

    /* 4. Where they went — by floor. */
    const opened = results.filter((r) => r.state === 'OPENED');
    const byFloor = new Map();
    for (const r of opened) {
      const f = byFloor.get(r.floor.key) || { key: r.floor.key, label: r.floor.label, workOrders: 0, quantity: 0, withBom: 0 };
      f.workOrders += 1; f.quantity = r6(f.quantity + (Number(r.workOrder.quantity) || 0)); if (r.workOrder.bom) f.withBom += 1;
      byFloor.set(r.floor.key, f);
    }
    const floors = [...byFloor.values()].sort((a, b) => b.workOrders - a.workOrders);
    await recordAudit({
      action: 'CREATE', module: 'production', entityType: 'SalesOrder', entityId: before.order._id, entityNumber: soNumber, actor,
      message: `Accepted and ${opened.length} work order(s) opened in one go — ${floors.map((f) => `${f.label} ${f.workOrders} (${f.quantity})`).join(', ') || 'none'}`
        + `${boms && !boms.error ? `; BOMs: ${boms.made} made, ${boms.reused} reused from the panel BOM` : ''}`
        + `${results.some((r) => r.state === 'FAILED') ? `; ${results.filter((r) => r.state === 'FAILED').length} line(s) not opened` : ''}`,
    }).catch(() => {});

    return {
      order: before.order,
      accepted: { handoffs: accepted.acknowledgedHandoffs, handover: handoverAcknowledged },
      boms,
      results,
      floors,
      heldForDesign: before.heldForDesign,
      summary: {
        opened: opened.length,
        quantity: r6(opened.reduce((t, r) => t + (Number(r.workOrder.quantity) || 0), 0)),
        withBom: opened.filter((r) => r.workOrder.bom).length,
        withoutBom: opened.filter((r) => !r.workOrder.bom).length,
        planned: results.filter((r) => r.state === 'PLANNED').length,
        failed: results.filter((r) => r.state === 'FAILED').length,
        offFloor: opened.filter((r) => r.floor.key === 'OTHER').length,
      },
    };
  }, { ttlMs: 15 * 60_000, waitMs: 1_000, busyMessage: 'Work orders are already being opened for this order — refresh in a moment.' });
}

export default { plan, acceptAndOpen };
