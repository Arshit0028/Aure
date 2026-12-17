import { Router } from 'express';
import mongoose from 'mongoose';
import { ProformaInvoice, Handoff, FollowUp, Notification, EmailLog, CustomerResponse } from '../../../models/salesCrm.js';
import { scopeQuery } from '../../../config/salesPermissions.js';
import { can, asyncRoute, ok, badRequest, forbidden } from './guards.js';
import { mailHistoryPlantFilter } from '../../../services/nationalIdentity.js';
import { managementOnly } from '../../../services/inquiryCoordinationPolicy.js';

/**
 * Dashboard, cross-document search, approvals inbox and notifications.
 *
 * Every aggregation here is scoped by the caller's row-level access, so a salesperson's
 * "pipeline value" is their own pipeline while a manager's is the team's — the same endpoint,
 * different truth, which is what stops people building private spreadsheets.
 */

const router = Router();

const oid = (v) => new mongoose.Types.ObjectId(String(v));

function scopeMatch(user, field = 'owner') {
  const scope = scopeQuery(user, field);
  if (!scope[field]) return {};
  return scope[field].$in
    ? { [field]: { $in: scope[field].$in.map(oid) } }
    : { [field]: oid(scope[field]) };
}

/* -------------------------------- Dashboard ------------------------------- */

router.get('/dashboard', can('sales.report.view'), asyncRoute(async (req, res) => {
  const Lead = mongoose.model('Lead');
  const Quotation = mongoose.model('Quotation');
  const SalesOrder = mongoose.model('SalesOrder');

  const days = Number(req.query.days) || 30;
  const since = new Date(Date.now() - days * 864e5);
  const scope = scopeMatch(req.user);
  const base = { deletedAt: null, ...scope };
  const now = new Date();
  const mailPlant=await mailHistoryPlantFilter();

  const [
    funnel, quotationStats, orderStats, pipeline,
    overdueFollowUps, expiring, awaitingHandoff, unpaidProformas,
    awaitingResponse, lostReasons, monthly, emailEngagement
  ] = await Promise.all([
    Lead.aggregate([
      { $match: { ...base, createdAt: { $gte: since } } },
      { $group: { _id: '$stage', count: { $sum: 1 }, value: { $sum: '$estimatedValue' } } }
    ]),
    Quotation.aggregate([
      { $match: { ...base, isLatestRevision: true, createdAt: { $gte: since } } },
      { $group: { _id: '$status', count: { $sum: 1 }, value: { $sum: '$grandTotal' } } }
    ]),
    SalesOrder.aggregate([
      { $match: { ...base, date: { $gte: since } } },
      { $group: { _id: '$status', count: { $sum: 1 }, value: { $sum: '$grandTotal' } } }
    ]),
    Quotation.aggregate([
      { $match: { ...base, isLatestRevision: true, status: { $in: ['SENT', 'APPROVED'] }, customerDecision: 'PENDING' } },
      { $group: { _id: null, count: { $sum: 1 }, value: { $sum: '$grandTotal' } } }
    ]),
    FollowUp.countDocuments({ ...scopeMatch(req.user, 'owner'), deletedAt: null, status: 'PLANNED', scheduledAt: { $lt: now } }),
    Quotation.countDocuments({ ...base, isLatestRevision: true, status: { $in: ['SENT', 'APPROVED'] }, customerDecision: 'PENDING', validUntil: { $gte: now, $lte: new Date(Date.now() + 7 * 864e5) } }),
    SalesOrder.countDocuments({ ...base, status: 'CONFIRMED', handoffStatus: { $in: ['PENDING', 'FAILED'] } }),
    ProformaInvoice.countDocuments({ ...base, status: { $in: ['SENT', 'PARTIALLY_PAID'] } }),
    // Quotations sent and still unanswered — the queue that actually needs chasing now that
    // there is no approval inbox to work through.
    Quotation.countDocuments({ ...base, isLatestRevision: true, status: 'SENT', customerDecision: 'PENDING' }),
    Lead.aggregate([
      { $match: { ...base, stage: 'LOST', lostAt: { $gte: since } } },
      { $group: { _id: '$lostReason', count: { $sum: 1 }, value: { $sum: '$estimatedValue' } } },
      { $sort: { count: -1 } }
    ]),
    SalesOrder.aggregate([
      { $match: { ...base, status: { $nin: ['CANCELLED', 'DRAFT'] }, date: { $gte: new Date(Date.now() - 365 * 864e5) } } },
      { $group: { _id: { y: { $year: '$date' }, m: { $month: '$date' } }, count: { $sum: 1 }, value: { $sum: '$grandTotal' } } },
      { $sort: { '_id.y': 1, '_id.m': 1 } }
    ]),
    EmailLog.aggregate([
      { $match: { ...mailPlant, entityType: 'Quotation', createdAt: { $gte: since } } },
      { $group: { _id: null, sent: { $sum: 1 }, opened: { $sum: { $cond: [{ $gt: ['$openCount', 0] }, 1, 0] } }, clicked: { $sum: { $cond: [{ $gt: ['$clickCount', 0] }, 1, 0] } } } }
    ])
  ]);

  const byKey = (rows) => rows.reduce((acc, r) => ({ ...acc, [r._id || 'UNKNOWN']: { count: r.count, value: Math.round(r.value || 0) } }), {});

  const quotations = byKey(quotationStats);
  const sentCount = Object.entries(quotations)
    .filter(([k]) => ['SENT', 'ACCEPTED', 'REJECTED', 'PARTIALLY_ORDERED', 'CONVERTED', 'REVISION_REQUESTED'].includes(k))
    .reduce((s, [, v]) => s + v.count, 0);
  const wonCount = (quotations.ACCEPTED?.count || 0) + (quotations.PARTIALLY_ORDERED?.count || 0) + (quotations.CONVERTED?.count || 0);

  ok(res, {
    period: { days, since },
    funnel: byKey(funnel),
    quotations,
    orders: byKey(orderStats),
    pipeline: { count: pipeline[0]?.count || 0, value: Math.round(pipeline[0]?.value || 0) },
    winRate: sentCount ? Math.round((wonCount / sentCount) * 100) : null,
    actionQueue: {
      awaitingResponse,
      overdueFollowUps,
      quotationsExpiringThisWeek: expiring,
      ordersAwaitingHandoff: awaitingHandoff,
      unpaidProformas
    },
    lostReasons: lostReasons.map((r) => ({ reason: r._id || 'UNSPECIFIED', count: r.count, value: Math.round(r.value || 0) })),
    monthly: monthly.map((r) => ({ year: r._id.y, month: r._id.m, count: r.count, value: Math.round(r.value || 0) })),
    email: emailEngagement[0]
      ? {
        sent: emailEngagement[0].sent,
        opened: emailEngagement[0].opened,
        clicked: emailEngagement[0].clicked,
        openRate: emailEngagement[0].sent ? Math.round((emailEngagement[0].opened / emailEngagement[0].sent) * 100) : 0
      }
      : { sent: 0, opened: 0, clicked: 0, openRate: 0 }
  });
}));

// Individual employee metrics are confidential even if a salesperson has the generic report permission.
const managementReport = (req, res, next) => managementOnly(req.user) ? next() : next(forbidden('Salesperson performance is restricted to Management and Admin.'));
router.get('/reports/salesperson-performance', managementReport, can('sales.report.view'), asyncRoute(async (req, res) => {
  const days = Number(req.query.days ?? 30);
  if (![7, 30, 90, 365].includes(days)) throw badRequest('Choose 7, 30, 90 or 365 days.');
  const until = new Date();
  const since = new Date(until.getTime() - days * 864e5);
  const base = { deletedAt: null, ...scopeMatch(req.user) };
  const group = (extra = {}) => ({ $group: { _id: '$owner', count: { $sum: 1 }, ...extra } });
  const period = { $gte: since, $lte: until };
  const [inquiries, quotes, orders, followups, leads, sent] = await Promise.all([
    mongoose.model('OrderInquiry').aggregate([{ $match: { ...base, createdAt: period } }, group({ converted: { $sum: { $cond: [{ $eq: ['$status', 'CONVERTED'] }, 1, 0] } }, lost: { $sum: { $cond: [{ $eq: ['$status', 'LOST'] }, 1, 0] } } })]),
    mongoose.model('Quotation').aggregate([{ $match: { ...base, isLatestRevision: { $ne: false }, createdAt: period, status: { $ne: 'CANCELLED' } } }, group({ value: { $sum: '$grandTotal' }, ordered: { $sum: { $cond: [{ $in: ['$status', ['PARTIALLY_ORDERED', 'CONVERTED']] }, 1, 0] } } })]),
    mongoose.model('SalesOrder').aggregate([{ $match: { ...base, confirmedAt: period, status: { $ne: 'CANCELLED' } } }, group({ value: { $sum: '$grandTotal' } })]),
    FollowUp.aggregate([{ $match: { ...base, scheduledAt: period, status: { $ne: 'CANCELLED' } } }, group({ done: { $sum: { $cond: [{ $eq: ['$status', 'DONE'] }, 1, 0] } }, due:{$sum:{$cond:[{$and:[{$ne:['$status','DONE']},{$lte:['$scheduledAt',until]}]},1,0]}} })]),
    mongoose.model('Lead').aggregate([{ $match:{...base,createdAt:period}},group()]),
    mongoose.model('Quotation').aggregate([{ $match:{...base,sentAt:period,status:{$ne:'CANCELLED'}}},{$lookup:{from:mongoose.model('Lead').collection.name,localField:'lead',foreignField:'_id',as:'originLead'}},{$addFields:{originDate:{$arrayElemAt:['$originLead.createdAt',0]}}},group({turnaroundHours:{$avg:{$cond:[{$and:[{$ne:[{$ifNull:['$originDate',null]},null]},{$gte:['$sentAt','$originDate']}]},{$divide:[{$subtract:['$sentAt','$originDate']},3600000]},null]}}})]),
  ]);
  const result = new Map();
  const row = id => {
    const key = String(id || 'unassigned');
    if (!result.has(key)) result.set(key, { owner: id || null, inquiries: 0, convertedInquiries: 0, lostInquiries: 0, quotations: 0, quotedValue: 0, orderedQuotations: 0, confirmedOrders: 0, confirmedValue: 0, followups: 0, followupsDone: 0, followupsDue:0, leads:0, sentQuotations:0, turnaroundHours:null });
    return result.get(key);
  };
  inquiries.forEach(v => Object.assign(row(v._id), { inquiries: v.count, convertedInquiries: v.converted, lostInquiries: v.lost }));
  quotes.forEach(v => Object.assign(row(v._id), { quotations: v.count, quotedValue: v.value, orderedQuotations: v.ordered }));
  orders.forEach(v => Object.assign(row(v._id), { confirmedOrders: v.count, confirmedValue: v.value }));
  followups.forEach(v => Object.assign(row(v._id), { followups: v.count, followupsDone: v.done,followupsDue:v.due }));
  leads.forEach(v=>Object.assign(row(v._id),{leads:v.count}));
  sent.forEach(v=>Object.assign(row(v._id),{sentQuotations:v.count,turnaroundHours:v.turnaroundHours}));
  const ids = [...result.values()].map(v => v.owner).filter(Boolean);
  const users = await mongoose.model('User').find({ _id: { $in: ids } }).select('name').lean();
  const names = new Map(users.map(u => [String(u._id), u.name]));
  const rows = [...result.values()].map(v => ({ ...v, name: v.owner ? names.get(String(v.owner)) || 'Unknown user' : 'Unassigned', inquiryConversion: v.inquiries ? v.convertedInquiries / v.inquiries * 100 : null, quotationOrderRate: v.quotations ? v.orderedQuotations / v.quotations * 100 : null })).sort((a,b) => b.confirmedValue - a.confirmedValue || a.name.localeCompare(b.name));
  ok(res, { period: { days, since, until }, rows });
}));

/* ------------------------------ Global search ----------------------------- */

/** One box, every document type. Used by the command palette. */
router.get('/search', can('sales.lead.view'), asyncRoute(async (req, res) => {
  const term = String(req.query.q || '').trim();
  if (term.length < 2) throw badRequest('Type at least two characters.');
  const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const limit = Math.min(Number(req.query.limit) || 5, 20);
  const scope = scopeQuery(req.user);

  const Lead = mongoose.model('Lead');
  const Quotation = mongoose.model('Quotation');
  const SalesOrder = mongoose.model('SalesOrder');

  const [leads, quotations, proformas, orders] = await Promise.all([
    Lead.find({ deletedAt: null, ...scope, $or: [{ number: rx }, { title: rx }, { companyName: rx }, { contactName: rx }] })
      .select('number title companyName stage estimatedValue').limit(limit).lean(),
    Quotation.find({ deletedAt: null, ...scope, $or: [{ number: rx }, { customerPoNumber: rx }] })
      .select('number revisionNo status grandTotal customer lead').populate('customer', 'name').limit(limit).lean(),
    ProformaInvoice.find({ deletedAt: null, ...scope, number: rx })
      .select('number status grandTotal customer').populate('customer', 'name').limit(limit).lean(),
    SalesOrder.find({ deletedAt: null, ...scope, $or: [{ number: rx }, { customerPoNumber: rx }] })
      .select('number status grandTotal customer lead').populate('customer', 'name').limit(limit).lean()
  ]);

  ok(res, {
    leads: leads.map((l) => ({ ...l, type: 'Lead', link: `/sales/leads/${l._id}` })),
    quotations: quotations.map((q) => ({ ...q, type: 'Quotation', link: `/sales/quotations/${q._id}` })),
    proformas: proformas.map((p) => ({ ...p, type: 'ProformaInvoice', link: `/sales/proforma/${p._id}` })),
    orders: orders.map((o) => ({ ...o, type: 'SalesOrder', link: `/sales/orders/${o._id}` })),
    total: leads.length + quotations.length + proformas.length + orders.length
  });
}));

/* ------------------------------ Notifications ----------------------------- */

// authz:exempt — filtered to `recipient: req.user._id`; the row scope is the permission
router.get('/notifications', asyncRoute(async (req, res) => {
  const query = { recipient: req.user._id };
  if (req.query.unread === 'true') query.isRead = false;
  const rows = await Notification.find(query).sort({ createdAt: -1 }).limit(Math.min(Number(req.query.limit) || 30, 100)).lean();
  const unread = await Notification.countDocuments({ recipient: req.user._id, isRead: false });
  ok(res, rows, { unread });
}));

// authz:exempt — marks the caller's own notifications read; no other rows are reachable
router.post('/notifications/read', asyncRoute(async (req, res) => {
  const filter = { recipient: req.user._id, isRead: false };
  if (req.body?.ids?.length) filter._id = { $in: req.body.ids };
  const result = await Notification.updateMany(filter, { $set: { isRead: true, readAt: new Date() } });
  ok(res, { marked: result.modifiedCount });
}));

/* -------------------------------- Reports --------------------------------- */

/** Win/loss with the reasons attached — the report that actually changes behaviour. */
router.get('/reports/win-loss', can('sales.report.view'), asyncRoute(async (req, res) => {
  const since = new Date(req.query.from || Date.now() - 90 * 864e5);
  const scope = scopeMatch(req.user);

  const rows = await CustomerResponse.aggregate([
    { $match: { createdAt: { $gte: since } } },
    { $lookup: { from: 'quotations', localField: 'quotation', foreignField: '_id', as: 'q' } },
    { $unwind: '$q' },
    { $match: Object.keys(scope).length ? { 'q.owner': Object.values(scope)[0] } : {} },
    {
      $group: {
        _id: { action: '$action', reason: '$rejectionReason' },
        count: { $sum: 1 },
        value: { $sum: '$q.grandTotal' },
        avgRevisions: { $avg: '$revisionNo' }
      }
    },
    { $sort: { count: -1 } }
  ]);

  ok(res, rows.map((r) => ({
    action: r._id.action,
    reason: r._id.reason || null,
    count: r.count,
    value: Math.round(r.value || 0),
    averageRevisions: Math.round((r.avgRevisions || 0) * 10) / 10
  })));
}));

/** How many revisions it takes to close, by salesperson — the negotiation-efficiency view. */
router.get('/reports/revisions', managementReport, can('sales.report.view'), asyncRoute(async (req, res) => {
  const Quotation = mongoose.model('Quotation');
  const rows = await Quotation.aggregate([
    { $match: { deletedAt: null, isLatestRevision: true, customerDecision: { $ne: 'PENDING' }, ...scopeMatch(req.user) } },
    {
      $group: {
        _id: '$owner',
        chains: { $sum: 1 },
        avgRevisions: { $avg: '$revisionNo' },
        maxRevisions: { $max: '$revisionNo' },
        accepted: { $sum: { $cond: [{ $eq: ['$customerDecision', 'ACCEPTED'] }, 1, 0] } },
        value: { $sum: { $cond: [{ $eq: ['$customerDecision', 'ACCEPTED'] }, '$grandTotal', 0] } }
      }
    },
    { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
    { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
    { $sort: { value: -1 } }
  ]);

  ok(res, rows.map((r) => ({
    owner: r.user?.name || 'Unassigned',
    chains: r.chains,
    averageRevisions: Math.round((r.avgRevisions || 0) * 10) / 10,
    maxRevisions: r.maxRevisions,
    accepted: r.accepted,
    winRate: r.chains ? Math.round((r.accepted / r.chains) * 100) : 0,
    wonValue: Math.round(r.value || 0)
  })));
}));

export default router;
