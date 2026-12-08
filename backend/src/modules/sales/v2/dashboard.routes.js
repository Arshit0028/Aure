import { Router } from 'express';
import mongoose from 'mongoose';
import { ProformaInvoice, Handoff, FollowUp, Notification, EmailLog, CustomerResponse } from '../../../models/salesCrm.js';
import { scopeQuery } from '../../../config/salesPermissions.js';
import {can,asyncRoute,ok,badRequest,forbidden} from './guards.js';
import {canReadPerformance,reportDays,assemblePerformance} from '../../../services/salesPerformancePolicy.js';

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
      { $match: { entityType: 'Quotation', createdAt: { $gte: since } } },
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

/* On demand only. The existing tenant aggregate middleware is intentionally
 * not bypassed, and ownership scope still applies to every query. No cross-
 * collection lookup or per-employee DB request. */
router.get('/reports/employee-performance',can('sales.report.view'),asyncRoute(async(req,res)=>{
 if(!canReadPerformance(req.user))throw forbidden('Sales manager or administrator access required.');
 const days=reportDays(req.query.days);if(!days)throw badRequest('Choose 7, 30, 90 or 365 days.');
 const now=new Date(),since=new Date(now.getTime()-days*864e5),window={$gte:since,$lte:now};
 const base={deletedAt:null,...scopeMatch(req.user)};
 const M=n=>mongoose.model(n);
 const groupCount={$group:{_id:'$owner',count:{$sum:1}}};
 const [leads,quotes,orders,followups]=await Promise.all([
  M('Lead').aggregate([{$match:{...base,createdAt:window}},groupCount]).option({maxTimeMS:8000}),
  M('Quotation').aggregate([
   {$match:{...base,sentAt:window,status:{$ne:'CANCELLED'}}},
   {$sort:{sentAt:-1,_id:-1}},
   {$group:{_id:{$ifNull:['$rootQuotation','$_id']},owner:{$first:'$owner'},status:{$first:'$status'},decision:{$first:'$customerDecision'},firstSent:{$min:'$sentAt'},firstCreated:{$min:'$createdAt'}}},
   {$set:{duration:{$cond:[{$and:[{$eq:[{$type:'$firstCreated'},'date']},{$gte:['$firstSent','$firstCreated']}]},{$subtract:['$firstSent','$firstCreated']},null]}}},
   {$group:{_id:'$owner',count:{$sum:1},accepted:{$sum:{$cond:[{$or:[{$eq:['$decision','ACCEPTED']},{$in:['$status',['ACCEPTED','CONVERTED','PARTIALLY_ORDERED']]}]},1,0]}},converted:{$sum:{$cond:[{$in:['$status',['CONVERTED','PARTIALLY_ORDERED']]},1,0]}},turnaroundMs:{$sum:{$ifNull:['$duration',0]}},turnaroundCount:{$sum:{$cond:[{$ne:['$duration',null]},1,0]}}}}
  ]).option({maxTimeMS:8000}),
  M('SalesOrder').aggregate([{$match:{...base,confirmedAt:window,status:{$nin:['CANCELLED','DRAFT','REJECTED']}}},{$group:{_id:{owner:'$owner',currency:{$ifNull:['$currency','INR']}},count:{$sum:1},value:{$sum:'$grandTotal'}}}]).option({maxTimeMS:8000}),
  FollowUp.aggregate([{$match:{...base,status:{$in:['PLANNED','OVERDUE']},scheduledAt:{$lte:now}}},groupCount]).option({maxTimeMS:8000})
 ]);
 const ids=[...new Set([...leads,...quotes,...followups].map(x=>x._id).concat(orders.map(x=>x._id.owner)).filter(Boolean).map(String))];
 const users=ids.length?await M('User').find({_id:{$in:ids}}).select('name').lean():[];
 res.setHeader('Cache-Control','private, no-store');
 ok(res,{period:{days,since,until:now},rows:assemblePerformance({leads,quotes,orders,followups,users})});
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
router.get('/reports/revisions', can('sales.report.view'), asyncRoute(async (req, res) => {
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
