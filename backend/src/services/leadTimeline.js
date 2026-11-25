import mongoose from 'mongoose';
import { LeadEvent } from '../models/salesCrm.js';

/**
 * The Lead 360 feed.
 *
 * Every meaningful act in the sales workflow writes one immutable LeadEvent. The feed is
 * materialised rather than assembled from a dozen $lookups at read time, because the 360
 * view is the most-opened screen in the module and its sources live in eight collections.
 *
 * recordEvent() never throws into the caller's transaction — a timeline write must not be
 * the reason a quotation fails to save. Failures are logged and surfaced on the audit trail.
 */
export async function recordEvent({
  lead, customer, category, action, title, body, entityType, entityId, entityNumber,
  badge, amount, currency, actor, occurredAt, meta, isSystem = false, session
}) {
  if (!lead) return null;
  try {
    const payload = {
      lead, customer, category, action, title, body,
      entityType, entityId, entityNumber, badge, amount,
      currency: currency || 'INR',
      actor: actor?._id || actor,
      actorName: actor?.name || actor?.fullName,
      actorRole: actor?.role?.name || actor?.roleName,
      occurredAt: occurredAt || new Date(),
      meta, isSystem
    };
    const [doc] = await LeadEvent.create([payload], session ? { session } : {});
    await touchLead(lead, payload.occurredAt, session);
    return doc;
  } catch (err) {
    console.error('[sales-v2] timeline write failed:', err.message, { lead, action });
    return null;
  }
}

/** Keeps `lastActivityAt` fresh so the lead list can sort by genuine recency. */
async function touchLead(leadId, at, session) {
  const Lead = mongoose.model('Lead');
  await Lead.updateOne({ _id: leadId }, { $set: { lastActivityAt: at } }, session ? { session } : {});
}

/** Convenience wrappers so call sites stay readable. */
export const timeline = {
  lead: (args) => recordEvent({ category: 'LEAD', ...args }),
  followUp: (args) => recordEvent({ category: 'FOLLOW_UP', ...args }),
  quotation: (args) => recordEvent({ category: 'QUOTATION', ...args }),
  revision: (args) => recordEvent({ category: 'REVISION', ...args }),
  approval: (args) => recordEvent({ category: 'APPROVAL', ...args }),
  email: (args) => recordEvent({ category: 'EMAIL', ...args }),
  response: (args) => recordEvent({ category: 'RESPONSE', ...args }),
  proforma: (args) => recordEvent({ category: 'PROFORMA', ...args }),
  order: (args) => recordEvent({ category: 'ORDER', ...args }),
  handoff: (args) => recordEvent({ category: 'HANDOFF', ...args }),
  invoice: (args) => recordEvent({ category: 'INVOICE', ...args }),
  payment: (args) => recordEvent({ category: 'PAYMENT', ...args }),
  attachment: (args) => recordEvent({ category: 'ATTACHMENT', ...args }),
  system: (args) => recordEvent({ category: 'SYSTEM', isSystem: true, ...args })
};

/**
 * Reads the feed with the linked documents hydrated. `categories` narrows the filter rail;
 * `before` drives cursor pagination so the timeline can scroll indefinitely without skip().
 */
export async function getTimeline(leadId, { categories, before, limit = 50, search } = {}) {
  const query = { lead: leadId };
  if (categories?.length) query.category = { $in: categories };
  if (before) query.occurredAt = { $lt: new Date(before) };
  if (search) query.$or = [
    { title: new RegExp(search, 'i') },
    { body: new RegExp(search, 'i') },
    { entityNumber: new RegExp(search, 'i') }
  ];

  const events = await LeadEvent.find(query)
    .sort({ occurredAt: -1, _id: -1 })
    .limit(Math.min(limit, 200))
    .populate('actor', 'name email avatarUrl')
    .lean();

  return {
    events,
    nextCursor: events.length ? events[events.length - 1].occurredAt : null,
    hasMore: events.length === Math.min(limit, 200)
  };
}

/** Counts per category, used for the filter rail badges on the 360 screen. */
export async function getTimelineCounts(leadId) {
  const rows = await LeadEvent.aggregate([
    { $match: { lead: new mongoose.Types.ObjectId(leadId) } },
    { $group: { _id: '$category', count: { $sum: 1 }, lastAt: { $max: '$occurredAt' } } }
  ]);
  return rows.reduce((acc, r) => ({ ...acc, [r._id]: { count: r.count, lastAt: r.lastAt } }), {});
}

/**
 * The full relationship graph for one lead: every follow-up, the whole quotation chain with
 * its revisions, emails, customer responses, proformas, orders, handoffs and invoices.
 * This is what makes "keep all document relationships linked to the original lead" true at
 * read time and not just at write time.
 */
export async function getLead360(leadId) {
  const Lead = mongoose.model('Lead');
  const Quotation = mongoose.model('Quotation');
  const SalesOrder = mongoose.model('SalesOrder');
  const { FollowUp, ProformaInvoice, Handoff, EmailLog, CustomerResponse } = await import('../models/salesCrm.js');

  const lead = await Lead.findById(leadId)
    .populate('owner', 'name email phone')
    .populate('customer', 'name code gstin email phone contactPerson billingAddress shippingAddress city state stateCode pincode country creditLimit creditHold')
    .populate('createdBy', 'name')
    .lean();

  if (!lead) return null;

  const [quotations, proformas, orders, handoffs, followUps, emails, responses] = await Promise.all([
    Quotation.find({ lead: leadId, deletedAt: null })
      .sort({ createdAt: 1, revisionNo: 1 })
      .select('number revisionNo rootQuotation status customerDecision grandTotal currency isLocked lockReason isLatestRevision sentAt decisionAt openCount createdAt validUntil revisionSummary salesOrder customerPoNumber')
      .lean(),
    ProformaInvoice.find({ lead: leadId, deletedAt: null }).sort({ createdAt: -1 }).lean(),
    SalesOrder.find({ lead: leadId, deletedAt: null }).sort({ createdAt: -1 })
      .populate('quotation', 'number revisionNo')
      .lean(),
    Handoff.find({ lead: leadId }).sort({ createdAt: -1 }).lean(),
    FollowUp.find({ lead: leadId, deletedAt: null }).sort({ scheduledAt: -1 }).populate('owner', 'name').lean(),
    EmailLog.find({ lead: leadId }).sort({ createdAt: -1 }).select('-bodyHtml').lean(),
    CustomerResponse.find({ lead: leadId }).sort({ createdAt: -1 }).lean()
  ]);

  /*
   * Dispatches and invoices are found through THIS lead's sales orders.
   *
   * A Shipment has no `lead` field, and the connection runs with strictQuery (config/db.js):
   * `Shipment.find({ lead })` had its only filter dropped and returned every dispatch in the
   * company, so each lead showed every customer's lorries. An invoice raised from an order may
   * not carry the lead either, so it is matched by its order as well. The lead's orders are all
   * for the lead's customer, so nothing of another customer's can appear.
   */
  const orderIds = orders.map((o) => o._id);
  const SalesInvoice = mongoose.models.SalesInvoice;
  const invoices = SalesInvoice
    ? await SalesInvoice.find({ $or: [{ lead: leadId }, ...(orderIds.length ? [{ salesOrder: { $in: orderIds } }] : [])] })
      .sort({ date: -1 }).lean()
    : [];

  /* A shipment names its order, or only the delivery challans it carries — both are followed. */
  const Shipment = mongoose.models.Shipment;
  const DeliveryChallan = mongoose.models.DeliveryChallan;
  const challanIds = DeliveryChallan && orderIds.length
    ? (await DeliveryChallan.find({ salesOrder: { $in: orderIds } }).select('_id').lean()).map((d) => d._id)
    : [];
  const shipments = Shipment && orderIds.length
    ? await Shipment.find({ $or: [{ salesOrder: { $in: orderIds } }, ...(challanIds.length ? [{ deliveryChallans: { $in: challanIds } }] : [])] })
      .sort({ date: -1 }).populate('salesOrder', 'number').lean()
    : [];

  /*
   * Quotations are grouped into chains — one chain per negotiation, however many revisions
   * it went through. A lead may hold several, and several of those may be accepted: the
   * brief requires one enquiry to produce more than one order, so acceptance is tracked per
   * chain rather than rolled up to the lead.
   */
  const chains = new Map();
  for (const q of quotations) {
    const root = String(q.rootQuotation || q._id);
    const chain = chains.get(root) || { root, revisions: [], latest: q, accepted: null };
    chain.revisions.push(q);
    if ((q.revisionNo ?? 0) >= (chain.latest.revisionNo ?? 0)) chain.latest = q;
    if (q.customerDecision === 'ACCEPTED') chain.accepted = q;
    chains.set(root, chain);
  }

  const quotationChains = [...chains.values()].map((c) => {
    const order = orders.find((o) => String(o.rootQuotation || '') === c.root);
    return {
      root: c.root,
      latest: c.latest,
      accepted: c.accepted,
      revisionCount: c.revisions.length,
      revisions: c.revisions,
      order: order || null,
      /* What this chain is waiting on, so the screen can offer one action rather than five. */
      nextAction: c.accepted && !order ? 'PUNCH_ORDER'
        : c.latest.customerDecision === 'REVISION_REQUESTED' ? 'REVISE'
          : c.latest.status === 'DRAFT' ? 'SEND'
            : c.latest.status === 'SENT' ? 'AWAIT_RESPONSE'
              : null
    };
  }).sort((a, b) => new Date(b.latest.createdAt) - new Date(a.latest.createdAt));

  const acceptedChains = quotationChains.filter((c) => c.accepted);

  const totals = {
    quotedValue: quotationChains.reduce((sum, c) => sum + Number(c.latest.grandTotal || 0), 0),
    acceptedValue: acceptedChains.reduce((sum, c) => sum + Number(c.accepted.grandTotal || 0), 0),
    orderedValue: orders.filter((o) => o.status !== 'CANCELLED').reduce((sum, o) => sum + Number(o.grandTotal || 0), 0),
    invoicedValue: invoices.filter((i) => i.status !== 'CANCELLED').reduce((sum, i) => sum + Number(i.grandTotal || 0), 0)
  };

  return {
    lead,
    customer: lead.customer || null,
    quotationChains,
    acceptedChains,
    awaitingOrder: acceptedChains.filter((c) => !c.order),
    proformas,
    orders,
    handoffs,
    shipments,
    invoices,
    followUps,
    emails,
    responses,
    totals,
    counts: {
      quotations: quotationChains.length,
      revisions: quotations.length,
      accepted: acceptedChains.length,
      orders: orders.length,
      handoffs: handoffs.length,
      shipments: shipments.length,
      invoices: invoices.length,
      followUps: followUps.length,
      emails: emails.length
    }
  };
}

export default { recordEvent, timeline, getTimeline, getTimelineCounts, getLead360 };
