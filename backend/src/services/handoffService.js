import mongoose from 'mongoose';
import { conflict } from '../utils/errors.js';
import { Handoff } from '../models/salesCrm.js';
import { nextNumber } from './numberSeries.js';
import { timeline } from './leadTimeline.js';
import { audit, pushStatus } from './salesAudit.js';
import { notify, usersWithPermission } from './salesNotifications.js';

/**
 * Handing work over to production and to store.
 *
 * The brief asks for two one-click actions from an accepted quotation or a confirmed order:
 * "punch to production" and "send material requirement to store". They are the same document
 * with a different target, because from the sales desk they are the same act — telling the
 * factory what has been sold — and splitting them into two collections would mean two places
 * to look for the answer to "has anyone started on this?".
 *
 * What travels with the handoff matters more than the mechanism: quantities, delivery dates,
 * the approved specifications and the drawings. Production working from a drawing someone
 * re-attached by hand is how the wrong revision reaches the shop floor.
 */

/**
 * Resolves each line against available stock.
 *
 * Anything the warehouse can serve becomes a store line; anything it cannot becomes a make
 * line; a partially covered line becomes both. That split is the whole reason to ask the
 * question here rather than let production discover it.
 */
async function resolveAvailability(lines, warehouse) {
  const stockService = await import('./stockService.js').catch(() => null);
  const resolved = [];

  for (const line of lines) {
    const required = Number(line.quantity) || 0;
    let available = 0;

    try {
      if (stockService?.availableQty) {
        const res = await stockService.availableQty(line.item, warehouse);
        available = Number(res?.available ?? res?.quantity ?? res ?? 0);
      }
    } catch (err) {
      console.error('[sales] availability lookup failed:', err.message);
    }

    const fromStock = Math.min(available, required);
    const shortfall = Math.max(required - available, 0);

    resolved.push({
      item: line.item,
      description: line.description,
      specification: line.remarks || line.specification,
      quantity: required,
      uom: line.uom,
      requiredBy: line.deliveryDate || line.requiredBy,
      availableQty: available,
      shortfallQty: shortfall,
      stockQty: fromStock,
      fulfilment: shortfall === 0 ? 'STOCK' : fromStock === 0 ? 'MAKE' : 'PARTIAL'
    });
  }
  return resolved;
}

/** Drawings and specifications carried across so the floor sees what the customer approved. */
const carryAttachments = (source) => (source.attachments || [])
  .filter((a) => ['ANNEXURE', 'DRAWING', 'SPECIFICATION', 'GTP'].includes(a.kind) || a.includeInPdf)
  .map((a) => {
    const { _id, ...rest } = (a.toObject ? a.toObject() : a);
    return rest;
  });

async function createHandoff({ order, target, lines, priority, notes, trigger, actor, session }) {
  const [handoff] = await Handoff.create([{
    number: await nextNumber('Handoff'),
    salesOrder: order._id,
    salesOrderNumber: order.number,
    quotation: order.quotation,
    lead: order.lead,
    customer: order.customer,
    target,
    trigger,
    lines,
    attachments: carryAttachments(order),
    warehouse: order.warehouse,
    priority: priority || order.priority || 'NORMAL',
    requiredBy: order.deliveryDate || order.expectedDeliveryDate,
    customerPoNumber: order.customerPoNumber,
    notes,
    status: 'PENDING',
    createdBy: actor?._id
  }], session ? { session } : {});

  const recipients = await usersWithPermission(
    target === 'PRODUCTION' ? 'sales.production.handoff' : 'sales.store.handoff'
  );

  await notify({
    recipients,
    type: `HANDOFF_${target}`,
    severity: handoff.priority === 'URGENT' ? 'CRITICAL' : 'WARNING',
    title: `${target === 'PRODUCTION' ? 'Production' : 'Material'} handoff ${handoff.number}`,
    body: `${order.number} · ${handoff.lines.length} line(s)` +
      `${handoff.requiredBy ? `, needed by ${new Date(handoff.requiredBy).toLocaleDateString('en-IN')}` : ''}` +
      `${handoff.attachments?.length ? ` · ${handoff.attachments.length} drawing(s) attached` : ''}`,
    entityType: 'Handoff', entityId: handoff._id, entityNumber: handoff.number,
    link: `/sales/handoffs/${handoff._id}`, lead: order.lead, createdBy: actor
  });

  await timeline.handoff({
    lead: order.lead, customer: order.customer,
    action: trigger === 'MANUAL' ? 'RAISED_MANUAL' : 'RAISED',
    title: `${target === 'PRODUCTION' ? 'Production' : 'Store'} handoff ${handoff.number} raised`,
    body: notes || `${handoff.lines.length} line(s) from ${order.number}`,
    entityType: 'Handoff', entityId: handoff._id, entityNumber: handoff.number,
    badge: 'PENDING', actor, isSystem: trigger !== 'MANUAL', session
  });
  await audit({ action: 'HANDOFF', entityType: 'Handoff', entityId: handoff._id, entityNumber: handoff.number, actor, message: `${target} from ${order.number}` });

  return handoff;
}

/**
 * The automatic split on confirmation. Idempotent — an order that already has handoffs
 * returns those rather than duplicating the work.
 */
export async function handoffSalesOrder({ order, actor, priority, session }) {
  const existing = await Handoff.find({ salesOrder: order._id, status: { $ne: 'CANCELLED' } });
  if (existing.length) return { handoffs: existing, created: false };

  const lines = await resolveAvailability(order.lines || [], order.warehouse);
  const makeLines = lines.filter((l) => l.fulfilment === 'MAKE' || l.fulfilment === 'PARTIAL');
  const stockLines = lines.filter((l) => l.fulfilment === 'STOCK' || l.fulfilment === 'PARTIAL');

  const created = [];

  if (makeLines.length) {
    created.push(await createHandoff({
      order, target: 'PRODUCTION', lines: makeLines, priority, actor, session,
      trigger: 'AUTO_ON_CONFIRM',
      notes: `${makeLines.length} line(s) need manufacturing.`
    }));
  }

  if (stockLines.length) {
    created.push(await createHandoff({
      order, target: 'STORE', lines: stockLines, priority, actor, session,
      trigger: 'AUTO_ON_CONFIRM',
      notes: `${stockLines.length} line(s) coverable from stock.`
    }));
  }

  await mongoose.model('SalesOrder').updateOne({ _id: order._id }, {
    $set: {
      productionHandoff: created.find((h) => h.target === 'PRODUCTION')?._id,
      storeHandoff: created.find((h) => h.target === 'STORE')?._id,
      handoffStatus: created.length ? 'PENDING' : 'NOT_REQUIRED',
      handoffAt: new Date(),
      handoffError: null
    }
  }, session ? { session } : {});

  return { handoffs: created, created: true, lines };
}

/**
 * One-click "punch to production" or "send material requirement to store".
 *
 * Used from the order screen when the automatic split was not what was wanted — everything
 * to production because the stock is earmarked elsewhere, say — and as the repair when the
 * automatic handoff failed.
 */
export async function raiseHandoff({ order, target, lineIds, priority, notes, actor, session }) {
  if (!['PRODUCTION', 'STORE'].includes(target)) throw conflict('Target must be PRODUCTION or STORE.');
  if (!order.confirmedAt) throw conflict(`${order.number} is not confirmed yet — nothing can be handed off.`);

  const source = lineIds?.length
    ? (order.lines || []).filter((l) => lineIds.map(String).includes(String(l._id)))
    : (order.lines || []);

  if (!source.length) throw conflict('No lines to hand over.');

  const lines = await resolveAvailability(source, order.warehouse);
  const handoff = await createHandoff({ order, target, lines, priority, notes, trigger: 'MANUAL', actor, session });

  await mongoose.model('SalesOrder').updateOne({ _id: order._id }, {
    $set: {
      [target === 'PRODUCTION' ? 'productionHandoff' : 'storeHandoff']: handoff._id,
      handoffStatus: 'PENDING',
      handoffAt: new Date(),
      handoffError: null
    }
  }, session ? { session } : {});

  return handoff;
}

export async function markHandoffFailed({ order, error, actor }) {
  await mongoose.model('SalesOrder').updateOne({ _id: order._id }, {
    $set: { handoffStatus: 'FAILED', handoffError: String(error?.message || error).slice(0, 500) }
  });

  const planners = await usersWithPermission('sales.production.handoff');
  await notify({
    recipients: planners,
    type: 'HANDOFF_FAILED', severity: 'CRITICAL',
    title: `Handoff failed for ${order.number}`,
    body: `${error?.message || error}. The order is confirmed — raise the handoff by hand.`,
    entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number,
    link: `/sales/orders/${order._id}`, lead: order.lead, createdBy: actor
  });

  await timeline.handoff({
    lead: order.lead, customer: order.customer, action: 'FAILED',
    title: `Automatic handoff failed for ${order.number}`,
    body: String(error?.message || error),
    entityType: 'SalesOrder', entityId: order._id, entityNumber: order.number,
    badge: 'FAILED', actor, isSystem: true
  });
}

export async function acknowledgeHandoff({ handoff, actor, notes, session }) {
  if (handoff.status !== 'PENDING') throw conflict(`${handoff.number} is already ${handoff.status.toLowerCase()}.`);
  handoff.acknowledgedAt = new Date();
  handoff.acknowledgedBy = actor._id;
  if (notes) handoff.notes = `${handoff.notes || ''}\n${notes}`.trim();
  pushStatus(handoff, 'ACKNOWLEDGED', { by: actor, reason: notes });
  await handoff.save({ session });

  await timeline.handoff({
    lead: handoff.lead, customer: handoff.customer, action: 'ACKNOWLEDGED',
    title: `${handoff.target === 'PRODUCTION' ? 'Production' : 'Store'} acknowledged ${handoff.number}`,
    body: notes, entityType: 'Handoff', entityId: handoff._id, entityNumber: handoff.number,
    badge: 'ACKNOWLEDGED', actor, session
  });
  await syncOrderHandoffStatus(handoff.salesOrder, session);
  await audit({ action: 'ACKNOWLEDGE', entityType: 'Handoff', entityId: handoff._id, entityNumber: handoff.number, actor, message: notes });
  return handoff;
}

export async function progressHandoff({ handoff, status, actor, notes, lineUpdates, session }) {
  if (!['IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(status)) throw conflict(`${status} is not a handoff status.`);

  if (lineUpdates?.length) {
    for (const update of lineUpdates) {
      const line = handoff.lines.id(update._id);
      if (!line) continue;
      if (update.workOrder) line.workOrder = update.workOrder;
      if (update.reservation) line.reservation = update.reservation;
      if (update.materialRequest) line.materialRequest = update.materialRequest;
      if (update.fulfilment) line.fulfilment = update.fulfilment;
    }
    handoff.workOrders = [...new Set(handoff.lines.map((l) => l.workOrder).filter(Boolean).map(String))];
    handoff.reservations = [...new Set(handoff.lines.map((l) => l.reservation).filter(Boolean).map(String))];
  }

  if (status === 'COMPLETED') handoff.completedAt = new Date();
  pushStatus(handoff, status, { by: actor, reason: notes });
  await handoff.save({ session });

  await timeline.handoff({
    lead: handoff.lead, customer: handoff.customer, action: status,
    title: `${handoff.number} — ${status.toLowerCase().replace(/_/g, ' ')}`,
    body: notes, entityType: 'Handoff', entityId: handoff._id, entityNumber: handoff.number,
    badge: status, actor, session
  });
  await syncOrderHandoffStatus(handoff.salesOrder, session);
  await audit({ action: status, entityType: 'Handoff', entityId: handoff._id, entityNumber: handoff.number, actor, message: notes });
  return handoff;
}

/** Rolls every handoff on an order into the one status the sales desk reads. */
async function syncOrderHandoffStatus(salesOrderId, session) {
  const all = await Handoff.find({ salesOrder: salesOrderId, status: { $ne: 'CANCELLED' } }).select('status').lean();
  if (!all.length) return;

  const done = all.every((h) => h.status === 'COMPLETED');
  const started = all.some((h) => h.status !== 'PENDING');

  await mongoose.model('SalesOrder').updateOne(
    { _id: salesOrderId },
    { $set: { handoffStatus: done ? 'DONE' : started ? 'PARTIAL' : 'PENDING' } },
    session ? { session } : {}
  );
}

export default {
  handoffSalesOrder, raiseHandoff, markHandoffFailed,
  acknowledgeHandoff, progressHandoff
};
