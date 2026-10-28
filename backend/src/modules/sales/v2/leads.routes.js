import { Router } from 'express';
import mongoose from 'mongoose';
import { FollowUp } from '../../../models/salesCrm.js';
import { nextNumber } from '../../../services/numberSeries.js';
import { getTimeline, getTimelineCounts, getLead360, timeline } from '../../../services/leadTimeline.js';
import { audit, snapshot, pushStatus } from '../../../services/salesAudit.js';
import { notify } from '../../../services/salesNotifications.js';
import { ensureCustomerForLead } from '../../../services/customerLink.js';
import { normaliseAddress, fillCustomerAddressFromLead } from '../../../services/partyAddress.js';

/* The lead's billing and delivery address, cleaned and checked (PIN, state) before it is stored. */
function cleanAddresses(body) {
  if (Object.hasOwn(body, 'billingAddress')) body.billingAddress = normaliseAddress(body.billingAddress, 'Address');
  if (Object.hasOwn(body, 'shippingAddress')) body.shippingAddress = normaliseAddress(body.shippingAddress, 'Delivery address');
  return body;
}
import { toCsv } from '../../../services/salesExport.js';
import {
  can, load, asyncRoute, buildQuery, paginate, softDelete,
  ok, created, badRequest, conflict, forbidden
} from './guards.js';

const router = Router();
const Lead = () => mongoose.model('Lead');

/*
 * The employee filter (leads of one or more salespeople) is for administrators and management
 * only — admin.read, which Administrator, Plant head and Management hold. Anyone else sending it
 * is refused rather than quietly ignored, so a hand-made URL cannot be mistaken for a filtered
 * list. Their own reach (own / team records) is unchanged either way.
 */
export const mayFilterByEmployee = (user) => Boolean(user?.permissionSet?.has?.('admin.read') || user?.permissionSet?.has?.('admin.approve'));
function employeeFilter(req) {
  const raw = req.query.owner ?? req.query.employee;
  delete req.query.employee;
  if (raw === undefined || raw === null || raw === '') { delete req.query.owner; return; }
  if (!mayFilterByEmployee(req.user)) throw forbidden('Filtering leads by employee is for administrators and management.');
  const ids = String(raw).split(',').map((v) => v.trim()).filter(Boolean);
  if (!ids.length || ids.length > 50 || !ids.every((v) => /^[a-f0-9]{24}$/i.test(v))) throw badRequest('Choose the employee(s) from the list.');
  req.query.owner = ids.join(',');
}

/* ------------------------------------------------------------------ *
 * Leads — CRUD
 * ------------------------------------------------------------------ */

router.get('/', can('sales.lead.view'), asyncRoute(async (req, res) => {
  employeeFilter(req);
  const spec = buildQuery(req, {
    searchable: ['number', 'title', 'companyName', 'contactName', 'gstin', 'tags'],
    allowed: ['stage', 'owner', 'source', 'priority', 'customer', 'industry'],
    scopeField: 'owner',
    defaultSort: '-lastActivityAt'
  });

  // The list has two extra filters that are not plain equality.
  if (req.query.overdue === 'true') spec.query.nextFollowUpAt = { $lt: new Date() };
  if (req.query.minValue) spec.query.estimatedValue = { $gte: Number(req.query.minValue) };

  const result = await paginate(Lead(), spec, [
    { path: 'owner', select: 'name email' },
    { path: 'customer', select: 'name code' },
    { path: 'summary.latestQuotation', select: 'number status grandTotal revisionNo' }
  ]);
  ok(res, result.data, result.meta);
}));

/** The employees the filter offers: everyone who owns a lead, with how many they own. */
router.get('/owners', can('sales.lead.view'), asyncRoute(async (req, res) => {
  if (!mayFilterByEmployee(req.user)) throw forbidden('Filtering leads by employee is for administrators and management.');
  const owning = await Lead().aggregate([{ $match: { deletedAt: null, owner: { $ne: null } } }, { $group: { _id: '$owner', leads: { $sum: 1 } } }]);
  const counts = new Map(owning.map((o) => [String(o._id), o.leads]));
  const users = await mongoose.model('User').find({ _id: { $in: owning.map((o) => o._id) } }).select('name email isActive').sort({ name: 1 }).lean();
  ok(res, users.map((u) => ({ _id: u._id, name: u.name, email: u.email, active: u.isActive !== false, leads: counts.get(String(u._id)) || 0 })));
}));

router.get('/export', can('sales.lead.export'), asyncRoute(async (req, res) => {
  employeeFilter(req);
  const spec = buildQuery(req, {
    searchable: ['number', 'title', 'companyName', 'contactName'],
    allowed: ['stage', 'owner', 'source', 'priority', 'customer'],
    scopeField: 'owner', defaultSort: '-lastActivityAt'
  });
  const rows = await Lead().find(spec.query).sort(spec.sort).limit(5000)
    .populate('owner', 'name').populate('customer', 'name code').lean();

  const csv = toCsv(rows, [
    ['number', 'Number'], ['companyName', 'Company'], ['title', 'Enquiry'],
    ['customer.code', 'Customer'], ['stage', 'Stage'], ['source', 'Source'],
    ['estimatedValue', 'Estimated value'], ['probability', 'Probability %'],
    ['owner.name', 'Owner'], ['nextFollowUpAt', 'Next follow-up'],
    ['lastActivityAt', 'Last activity'], ['lostReason', 'Lost reason']
  ]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="leads-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(csv);
}));

router.post('/', can('sales.lead.create'), asyncRoute(async (req, res) => {
  cleanAddresses(req.body);
  const doc = new (Lead())({
    ...req.body,
    number: await nextNumber('Lead'),
    owner: req.body.owner || req.user._id,
    createdBy: req.user._id,
    lastActivityAt: new Date()
  });
  pushStatus(doc, doc.stage || 'NEW', { by: req.user, reason: 'Lead created' });
  await doc.save();

  /*
   * Give the lead a customer record straight away.
   *
   * Quotations are addressed to a Customer, so without one the salesperson hits a wall the
   * moment they try to quote. Failure here is logged but never fails the lead: an enquiry
   * that exists without a master record is recoverable, an enquiry that was refused because
   * the master could not be built is lost.
   */
  let customerNote;
  try {
    const link = await ensureCustomerForLead({ lead: doc, actor: req.user });
    if (link.customer) {
      customerNote = link.created
        ? `Customer ${link.customer.code} created for this lead`
        : `Linked to existing customer ${link.customer.code}`;
      await timeline.lead({
        lead: doc._id, customer: link.customer._id,
        action: link.created ? 'CUSTOMER_CREATED' : 'CUSTOMER_LINKED',
        title: customerNote,
        body: link.created ? 'Credit limit starts at zero until finance sets one.' : undefined,
        entityType: 'Customer', entityId: link.customer._id, entityNumber: link.customer.code,
        actor: req.user, isSystem: true
      });
    }
  } catch (err) {
    console.error('[sales-v2] could not create a customer for', doc.number, err.message);
  }

  await timeline.lead({
    lead: doc._id, customer: doc.customer, action: 'CREATED',
    title: `Lead ${doc.number} created`,
    body: `${doc.companyName || doc.title || ''}${doc.source ? ` · via ${doc.source.toLowerCase().replace(/_/g, ' ')}` : ''}`,
    entityType: 'Lead', entityId: doc._id, entityNumber: doc.number,
    badge: doc.stage, amount: doc.estimatedValue, actor: req.user
  });
  await audit({ action: 'CREATE', entityType: 'Lead', entityId: doc._id, entityNumber: doc.number, actor: req.user, after: snapshot(doc), req });

  created(res, doc);
}));

router.get('/:id', can('sales.lead.view'), load('Lead', {
  populate: [
    { path: 'owner', select: 'name email phone' },
    { path: 'customer', select: 'name code gstin email phone' },
    { path: 'createdBy', select: 'name' }
  ]
}), asyncRoute(async (req, res) => ok(res, req.doc)));

/** The 360 view: the lead plus every document that ever descended from it. */
router.get('/:id/360', can('sales.lead.view'), load('Lead'), asyncRoute(async (req, res) => {
  ok(res, await getLead360(req.params.id));
}));

router.get('/:id/timeline', can('sales.lead.view'), load('Lead'), asyncRoute(async (req, res) => {
  const categories = req.query.categories ? String(req.query.categories).split(',') : undefined;
  const [feed, counts] = await Promise.all([
    getTimeline(req.params.id, {
      categories,
      before: req.query.before,
      limit: Number(req.query.limit) || 50,
      search: req.query.search
    }),
    req.query.before ? Promise.resolve(null) : getTimelineCounts(req.params.id)
  ]);
  ok(res, feed.events, { nextCursor: feed.nextCursor, hasMore: feed.hasMore, counts });
}));

router.patch('/:id', can('sales.lead.edit'), load('Lead'), asyncRoute(async (req, res) => {
  cleanAddresses(req.body);
  const addressChanged = Object.hasOwn(req.body, 'billingAddress') || Object.hasOwn(req.body, 'shippingAddress');
  const before = snapshot(req.doc);
  const stageChanged = req.body.stage && req.body.stage !== req.doc.stage;

  for (const [key, value] of Object.entries(req.body)) {
    if (['number', 'createdBy', 'summary', 'statusHistory'].includes(key)) continue;
    if (key === 'stage') continue;
    req.doc[key] = value;
  }

  if (stageChanged) {
    if (req.doc.stage === 'WON' && !req.doc.summary?.acceptedQuotation) {
      throw conflict('A lead is marked won when the customer accepts a quotation — record the acceptance instead of setting the stage by hand.');
    }
    pushStatus(req.doc, req.body.stage, { by: req.user, reason: req.body.stageReason });
    req.doc.stage = req.body.stage;
  }

  req.doc.updatedBy = req.user._id;
  req.doc.lastActivityAt = new Date();
  await req.doc.save();

  if (stageChanged) {
    await timeline.lead({
      lead: req.doc._id, customer: req.doc.customer, action: 'STAGE_CHANGED',
      title: `Stage moved to ${req.body.stage}`, body: req.body.stageReason,
      entityType: 'Lead', entityId: req.doc._id, entityNumber: req.doc.number,
      badge: req.body.stage, actor: req.user
    });
  }
  await audit({ action: 'UPDATE', entityType: 'Lead', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, before, after: snapshot(req.doc), req });

  /* The customer master gets the address where it has none; one it already has is left as it is. */
  let customerAddress = null;
  if (addressChanged && req.doc.customer) {
    customerAddress = await fillCustomerAddressFromLead({ lead: req.doc, actor: req.user }).catch(() => null);
    if (customerAddress?.updated?.length) {
      await timeline.lead({
        lead: req.doc._id, customer: req.doc.customer, action: 'CUSTOMER_UPDATED',
        title: `Address saved to customer ${customerAddress.customer.code}`,
        body: customerAddress.updated.join(', '),
        entityType: 'Customer', entityId: customerAddress.customer._id, entityNumber: customerAddress.customer.code,
        actor: req.user, isSystem: true,
      }).catch(() => {});
    }
  }

  res.json({ success: true, data: req.doc, meta: customerAddress ? { customerAddress } : undefined });
}));

/** Reassigns ownership. Separate from PATCH so it can carry its own permission and notice. */
router.post('/:id/assign', can('sales.lead.edit'), load('Lead'), asyncRoute(async (req, res) => {
  const { owner, reason } = req.body;
  if (!owner) throw badRequest('Pick who should own this lead.');
  const previous = req.doc.owner;

  req.doc.owner = owner;
  req.doc.updatedBy = req.user._id;
  await req.doc.save();

  const user = await mongoose.model('User').findById(owner).select('name').lean();
  await timeline.lead({
    lead: req.doc._id, customer: req.doc.customer, action: 'REASSIGNED',
    title: `Lead reassigned to ${user?.name || 'another user'}`, body: reason,
    entityType: 'Lead', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user
  });
  await notify({
    recipients: [owner], type: 'LEAD_ASSIGNED', severity: 'INFO',
    title: `${req.doc.number} is now yours`,
    body: `${req.doc.companyName || req.doc.title}${reason ? ` — ${reason}` : ''}`,
    entityType: 'Lead', entityId: req.doc._id, entityNumber: req.doc.number,
    link: `/sales/leads/${req.doc._id}`, lead: req.doc._id, createdBy: req.user
  });
  await audit({ action: 'REASSIGN', entityType: 'Lead', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, message: reason, changes: [{ field: 'owner', from: String(previous), to: String(owner) }], req });

  ok(res, req.doc);
}));

/**
 * Links or creates the customer master for a lead.
 *
 * Normally unnecessary — a customer is created with the lead — so this is the repair for
 * leads that predate that, and the way to attach a lead to a customer that already exists.
 */
router.post('/:id/convert', can('sales.customer.create'), load('Lead'), asyncRoute(async (req, res) => {
  if (req.body?.customer) {
    const Customer = mongoose.model('Customer');
    const chosen = await Customer.findById(req.body.customer).lean();
    if (!chosen) throw badRequest('No customer with that id.');

    req.doc.customer = chosen._id;
    await req.doc.save();

    await timeline.lead({
      lead: req.doc._id, customer: chosen._id, action: 'CUSTOMER_LINKED',
      title: `Linked to customer ${chosen.name}`,
      entityType: 'Customer', entityId: chosen._id, entityNumber: chosen.code,
      actor: req.user
    });
    return ok(res, { lead: req.doc, customer: chosen, created: false });
  }

  const link = await ensureCustomerForLead({ lead: req.doc, actor: req.user });
  if (!link.customer) throw conflict(link.reason);

  await timeline.lead({
    lead: req.doc._id, customer: link.customer._id,
    action: link.created ? 'CUSTOMER_CREATED' : 'CUSTOMER_LINKED',
    title: link.created ? `Customer ${link.customer.code} created` : `Linked to ${link.customer.name}`,
    entityType: 'Customer', entityId: link.customer._id, entityNumber: link.customer.code,
    actor: req.user
  });
  await audit({ action: 'CONVERT', entityType: 'Lead', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, message: link.reason, req });

  res.status(link.created ? 201 : 200).json({ success: true, data: { lead: req.doc, customer: link.customer }, meta: { created: link.created } });
}));

router.post('/:id/lose', can('sales.lead.edit'), load('Lead'), asyncRoute(async (req, res) => {
  const { reason, note, competitorName } = req.body;
  if (!reason) throw badRequest('Record why the lead was lost — the reason drives the win/loss report.');

  req.doc.lostReason = reason;
  req.doc.lostReasonNote = note;
  req.doc.competitorName = competitorName;
  req.doc.lostAt = new Date();
  pushStatus(req.doc, 'LOST', { by: req.user, reason: note || reason });
  req.doc.stage = 'LOST';
  await req.doc.save();

  await timeline.lead({
    lead: req.doc._id, customer: req.doc.customer, action: 'LOST',
    title: `Lead marked lost — ${reason.toLowerCase().replace(/_/g, ' ')}`,
    body: note, entityType: 'Lead', entityId: req.doc._id, entityNumber: req.doc.number,
    badge: 'LOST', actor: req.user
  });
  await audit({ action: 'LOSE', entityType: 'Lead', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, message: `${reason}: ${note || ''}`, req });

  ok(res, req.doc);
}));

router.delete('/:id', can('sales.lead.delete'), load('Lead'), asyncRoute(async (req, res) => {
  const Quotation = mongoose.model('Quotation');
  const live = await Quotation.countDocuments({ lead: req.doc._id, deletedAt: null, status: { $nin: ['DRAFT', 'CANCELLED'] } });
  if (live) throw conflict(`${req.doc.number} has ${live} live quotation(s) against it and cannot be archived.`);

  await softDelete(req.doc, req.user, req.body?.reason);
  await audit({ action: 'DELETE', entityType: 'Lead', entityId: req.doc._id, entityNumber: req.doc.number, actor: req.user, message: req.body?.reason, req });
  ok(res, { archived: true, number: req.doc.number });
}));

/* ------------------------------------------------------------------ *
 * Follow-ups
 * ------------------------------------------------------------------ */

router.get('/:id/followups', can('sales.followup.view'), load('Lead'), asyncRoute(async (req, res) => {
  const rows = await FollowUp.find({ lead: req.params.id, deletedAt: null })
    .sort({ scheduledAt: -1 })
    .populate('owner', 'name email')
    .lean();
  ok(res, rows);
}));

router.post('/:id/followups', can('sales.followup.create'), load('Lead'), asyncRoute(async (req, res) => {
  /* Only the fields a follow-up takes, checked (services/followUps.js) — not the whole request. */
  const fu = (await import('../../../services/followUps.js')).default;
  const clean = fu.cleanFollowUp(req.body || {}, { mode: 'create' });
  const doc = await FollowUp.create({
    ...clean,
    number: await nextNumber('FollowUp'),
    lead: req.doc._id,
    customer: req.doc.customer,
    owner: clean.owner || req.user._id,
    reminderAt: clean.status === 'PLANNED' ? fu.reminderAtOf(clean.scheduledAt, clean.reminderMinutes) : undefined,
    createdBy: req.user._id
  });

  await mongoose.model('Lead').updateOne({ _id: req.doc._id }, { $inc: { followUpCount: 1 } });
  /* The lead's next follow-up is its earliest open one — logging a past call no longer sets it. */
  await fu.refreshLeadNext(req.doc._id);

  await timeline.followUp({
    lead: req.doc._id, customer: req.doc.customer, action: doc.status === 'DONE' ? 'LOGGED' : 'PLANNED',
    title: `${doc.type.toLowerCase().replace(/_/g, ' ')} — ${doc.subject}`,
    body: doc.notes,
    entityType: 'FollowUp', entityId: doc._id, entityNumber: doc.number,
    badge: doc.outcome !== 'PENDING' ? doc.outcome : doc.status,
    actor: req.user, occurredAt: doc.completedAt || doc.scheduledAt
  });
  await audit({ action: 'CREATE', entityType: 'FollowUp', entityId: doc._id, entityNumber: doc.number, actor: req.user, req });

  created(res, doc);
}));

export default router;
