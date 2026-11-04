import { M, S, r2, isId, oid, dayStart, DAY, dayNo, col, find } from './kit.js';
import { badRequest } from '../../utils/errors.js';

/**
 * The drill-downs: one per kind of record, each a paged, searchable, sortable list of the
 * documents behind a figure. A dashboard opens one with a `view` (which slice: open, delayed,
 * booked in the period …) and optional parameters (status, month, customer …).
 *
 *   entity({ title, model, select, populate, search, sort, columns, base, views, by, row, perms })
 *
 *   base    always applied (e.g. not deleted)
 *   views   name → { title, hint, match(ctx, params) }; `all` is the default
 *   by      parameter → (value, ctx) => match; only these parameters are read
 *   perms   any one of these opens the list (on top of the dashboard's own permission)
 *
 * Every match runs through the model, so plant, division and ownership scoping apply.
 */

export const IDS = new Set(['customer', 'supplier', 'item', 'machine', 'workCenter', 'department', 'warehouse', 'employee', 'account', 'salesOrder', 'workOrder', 'material']);
const MONTH = /^\d{4}-\d{2}$/;

/** A month key ('2026-04') as an IST range. */
export function monthRange(key) {
  const [y, m] = key.split('-').map(Number);
  const IST = 5.5 * 3600e3;
  return { start: new Date(Date.UTC(y, m - 1, 1) - IST), end: new Date(Date.UTC(y, m, 1) - IST) };
}
export const inMonth = (field, key) => { const { start, end } = monthRange(key); return { [field]: { $gte: start, $lt: end } }; };
export const inPeriod = (ctx, field) => ({ [field]: { $gte: ctx.period.from, $lt: ctx.period.to } });
const ago = (ctx, days) => new Date(ctx.period.today.getTime() - days * DAY);
const ahead = (ctx, days) => new Date(ctx.period.tomorrow.getTime() + days * DAY);
const csv = (v, allowed) => String(v || '').split(',').map((s) => s.trim()).filter((s) => s && (!allowed || allowed.includes(s))).slice(0, 20);

export function entity(spec) {
  const views = spec.views || {};
  const by = spec.by || {};
  return {
    ...spec,
    params: ['view', 'month', ...Object.keys(by)],
    titleFor: (p) => views[p.view]?.title || spec.title,
    hintFor: (p) => views[p.view]?.hint || spec.hint || null,
    match: async (ctx, p) => {
      for (const k of Object.keys(p)) if (IDS.has(k) && !isId(p[k]) && !(p[k] === 'NONE' && spec.allowNone?.includes(k))) throw badRequest(`${k} is not valid.`);
      if (p.month && !MONTH.test(p.month)) throw badRequest('month is not valid.');
      /* A month picked on a trend replaces the period: the view's own date field decides what falls in it. */
      if (p.month) { const { start, end } = monthRange(p.month); ctx = { ...ctx, period: { ...ctx.period, from: start, to: end } }; }
      const parts = [spec.base || {}];
      /* Row-level reach a drill applies for every view (e.g. approvals: only those you are named on). */
      if (spec.scope) parts.push((await spec.scope(ctx)) || {});
      const view = views[p.view] || views.all;
      if (view?.match) parts.push(await view.match(ctx, p));
      /* The dashboard's own filters carry into its drill-downs unless the drill sets its own. */
      for (const [k, v] of Object.entries(ctx.filters || {})) if (IDS.has(k) && by[k] && p[k] == null && isId(v)) parts.push(await by[k](v, ctx));
      for (const [k, fn] of Object.entries(by)) if (p[k] != null) parts.push(await fn(p[k], ctx));
      const live = parts.filter((x) => x && Object.keys(x).length);
      return live.length ? { $and: live } : {};
    },
  };
}

/* ------------------------------------------------------------------ shared pieces */

const nameOf = (v) => (v && typeof v === 'object' ? v.name || v.code || null : null);
const ref = (v) => (v && typeof v === 'object' && v._id ? v._id : v);
const soValue = { $cond: [{ $gt: ['$taxableValue', 0] }, '$taxableValue', { $ifNull: ['$subTotal', 0] }] };
export const SO_VALUE = soValue;
export const valueOf = (d) => r2(Number(d.taxableValue) > 0 ? d.taxableValue : (d.subTotal ?? d.grandTotal ?? 0));
/** An order's committed date: delivery date, else promised date, else its earliest line date. */
export const SO_DUE = { $ifNull: ['$deliveryDate', { $ifNull: ['$promisedDate', { $min: '$lines.deliveryDate' }] }] };
export const soDue = (so) => {
  if (so.deliveryDate || so.promisedDate) return so.deliveryDate || so.promisedDate;
  const d = (so.lines || []).map((l) => l.deliveryDate).filter(Boolean).map((x) => new Date(x).getTime());
  return d.length ? new Date(Math.min(...d)) : null;
};
export const lateDays = (due, ctx) => (due ? Math.max(0, dayNo(ctx.period.now) - dayNo(due)) : null);

export const OPEN_SO = ['CONFIRMED', 'APPROVED', 'RELEASED', 'IN_PRODUCTION', 'READY', 'PARTIALLY_DELIVERED', 'DELIVERED', 'PARTIAL'];
export const PRE_SO = ['DRAFT', 'PENDING_APPROVAL'];
/** Confirmed and still open: an approved order not yet confirmed is not in the order book. */
export const OPEN_SO_MATCH = { status: { $in: OPEN_SO }, $or: [{ confirmedAt: { $ne: null } }, { status: { $in: ['CONFIRMED', 'RELEASED', 'IN_PRODUCTION', 'READY', 'PARTIALLY_DELIVERED', 'DELIVERED'] } }] };
export const OPEN_LEAD = ['NEW', 'CONTACTED', 'QUALIFIED', 'QUOTED', 'NEGOTIATION'];
export const OPEN_QT = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT', 'REVISION_REQUESTED', 'RELEASED'];
export const OPEN_PO = ['APPROVED', 'RELEASED', 'PARTIAL'];
export const BUILT = ['COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];
export const OPEN_WO = { status: { $nin: ['CANCELLED', 'CLOSED'] }, productionStage: { $nin: ['CANCELLED', 'CLOSED'] } };
/* Shortages as each work order's material check computes them now (services/storeRequisition.js),
   not the figures saved by the store's last check — shared and briefly cached. */
const liveShort = async () => (await import('../storeRequisition.js')).liveShortages();
export const OPEN_NCR = { status: { $nin: ['CLOSED', 'CANCELLED', 'COMPLETED'] } };
export const OPEN_RW = ['OPEN', 'IN_PROGRESS', 'AWAITING_REINSPECTION'];
export const BILL_LIVE = ['POSTED', 'PARTIAL', 'CLOSED'];
export const SERVICE_REASONS = ['WARRANTY', 'FREE_REPLACEMENT', 'REPAIR'];

/** Ageing bucket of an amount past its due date. */
export const AGE_BUCKETS = [
  { key: 'NOT_DUE', label: 'Not due', min: -Infinity, max: 0 },
  { key: 'D1_30', label: '1–30 days', min: 1, max: 30 },
  { key: 'D31_60', label: '31–60 days', min: 31, max: 60 },
  { key: 'D61_90', label: '61–90 days', min: 61, max: 90 },
  { key: 'D90_PLUS', label: 'Over 90 days', min: 91, max: Infinity },
];
export function ageMatch(ctx, bucket, field = 'dueDate') {
  const b = AGE_BUCKETS.find((x) => x.key === bucket);
  if (!b) throw badRequest('bucket is not valid.');
  const t = ctx.period.today.getTime();
  /* Days overdue = today − due date (whole IST days). Not due: due today or later (or no due date). */
  if (b.key === 'NOT_DUE') return { $or: [{ [field]: { $gte: ctx.period.today } }, { [field]: null }] };
  const q = { $lte: new Date(t - (b.min - 1) * DAY - 1) };
  if (Number.isFinite(b.max)) q.$gte = new Date(t - b.max * DAY);
  return { [field]: q };
}

/* ------------------------------------------------------------------ sales */

export const leads = entity({
  title: 'Leads', model: 'Lead', perms: ['sales.read'],
  select: 'number title companyName contactName stage source expectedValue estimatedValue probability owner nextFollowUpAt nextFollowUp lastActivityAt createdAt convertedAt lostAt lostReason customer',
  populate: [{ path: 'owner', select: 'name' }, { path: 'customer', select: 'name' }],
  search: ['number', 'title', 'companyName', 'contactName'],
  sort: { createdAt: -1 },
  base: { deletedAt: null },
  columns: [col('number', 'Lead', 'text', { sort: 'number' }), col('party', 'Company'), col('stage', 'Stage', 'status', { sort: 'stage' }), col('source', 'Source', 'status'),
    col('value', 'Expected value', 'money', { sort: 'estimatedValue' }), col('owner', 'Owner'), col('next', 'Next follow-up', 'date', { sort: 'nextFollowUpAt' }), col('created', 'Created', 'date', { sort: 'createdAt' })],
  views: {
    all: { title: 'Leads created in the period', match: (ctx) => inPeriod(ctx, 'createdAt') },
    open: { title: 'Open leads', match: () => ({ stage: { $in: OPEN_LEAD } }) },
    won: { title: 'Leads won in the period', match: (ctx) => ({ stage: 'WON', $or: [inPeriod(ctx, 'convertedAt'), { convertedAt: null, ...inPeriod(ctx, 'updatedAt') }] }) },
    lost: { title: 'Leads lost in the period', match: (ctx) => ({ stage: 'LOST', $or: [inPeriod(ctx, 'lostAt'), { lostAt: null, ...inPeriod(ctx, 'updatedAt') }] }) },
    followupDue: { title: 'Open leads with a follow-up due', hint: 'Next follow-up date today or earlier.', match: (ctx) => ({ stage: { $in: OPEN_LEAD }, $or: [{ nextFollowUpAt: { $lt: ctx.period.tomorrow } }, { nextFollowUpAt: null, nextFollowUp: { $lt: ctx.period.tomorrow } }] }) },
    stale: { title: 'Open leads with no activity for 14 days', match: (ctx) => ({ stage: { $in: OPEN_LEAD }, $or: [{ lastActivityAt: { $lt: ago(ctx, 14) } }, { lastActivityAt: null, updatedAt: { $lt: ago(ctx, 14) } }] }) },
    noFollowUp: { title: 'Open leads with no follow-up planned', match: () => ({ stage: { $in: OPEN_LEAD }, nextFollowUpAt: null, nextFollowUp: null }) },
  },
  by: {
    stage: (v) => ({ stage: v }),
    source: (v) => ({ source: v === 'NONE' ? null : v }),
    customer: (v) => ({ customer: oid(v) }),
    status: (v) => ({ stage: v }),
  },
  row: (d) => ({ number: d.number, party: d.companyName || nameOf(d.customer) || d.title, stage: d.stage, source: d.source, value: r2(d.estimatedValue ?? d.expectedValue ?? 0), owner: nameOf(d.owner), next: d.nextFollowUpAt || d.nextFollowUp || null, created: d.createdAt, _link: `/sales/leads/${d._id}` }),
});

export const followUps = entity({
  title: 'Follow-ups', model: 'FollowUp', perms: ['sales.read'],
  select: 'number subject type status scheduledAt completedAt outcome lead customer owner contactName',
  populate: [{ path: 'owner', select: 'name' }, { path: 'customer', select: 'name' }, { path: 'lead', select: 'number companyName' }],
  search: ['number', 'subject', 'contactName'], sort: { scheduledAt: 1 }, base: { deletedAt: null },
  columns: [col('number', 'No.'), col('subject', 'Subject'), col('party', 'Lead / customer'), col('type', 'Type', 'status'), col('scheduled', 'Scheduled', 'date', { sort: 'scheduledAt' }), col('status', 'Status', 'status', { sort: 'status' }), col('owner', 'Owner')],
  views: {
    all: { title: 'Follow-ups scheduled in the period', match: (ctx) => inPeriod(ctx, 'scheduledAt') },
    due: { title: 'Follow-ups due today or overdue', match: (ctx) => ({ status: { $in: ['PLANNED', 'OVERDUE'] }, scheduledAt: { $lt: ctx.period.tomorrow } }) },
    done: { title: 'Follow-ups done in the period', match: (ctx) => ({ status: 'DONE', ...inPeriod(ctx, 'completedAt') }) },
  },
  by: { status: (v) => ({ status: v }), customer: (v) => ({ customer: oid(v) }) },
  row: (d) => ({ number: d.number, subject: d.subject, party: d.lead?.companyName || nameOf(d.customer) || d.contactName, type: d.type, scheduled: d.scheduledAt, status: d.status, owner: nameOf(d.owner), _link: '/sales/followups' }),
});

const QT_LATEST = { deletedAt: null, isLatestRevision: { $ne: false } };
export const quotations = entity({
  title: 'Quotations', model: 'Quotation', perms: ['sales.read'],
  select: 'number revisionNo customer lead date validUntil taxableValue subTotal grandTotal status customerDecision sentAt owner',
  populate: [{ path: 'customer', select: 'name' }, { path: 'lead', select: 'companyName' }, { path: 'owner', select: 'name' }],
  search: ['number', 'customerPoNumber'], sort: { date: -1 }, base: QT_LATEST,
  columns: [col('number', 'Quotation', 'text', { sort: 'number' }), col('rev', 'Rev'), col('party', 'Customer'), col('date', 'Date', 'date', { sort: 'date' }), col('value', 'Value (excl. GST)', 'money', { sort: 'taxableValue' }),
    col('status', 'Status', 'status', { sort: 'status' }), col('decision', 'Customer decision', 'status'), col('valid', 'Valid until', 'date', { sort: 'validUntil' })],
  views: {
    all: { title: 'Quotations dated in the period', match: (ctx) => inPeriod(ctx, 'date') },
    open: { title: 'Open quotations', hint: 'Latest revision, no customer decision yet.', match: () => ({ status: { $in: OPEN_QT }, customerDecision: { $in: ['PENDING', null] } }) },
    awaiting: { title: 'Quotations sent, awaiting the customer', match: () => ({ sentAt: { $ne: null }, status: { $in: OPEN_QT }, customerDecision: { $in: ['PENDING', null] } }) },
    notSent: { title: 'Quotations not yet sent', match: () => ({ sentAt: null, status: { $in: OPEN_QT } }) },
    won: { title: 'Quotations accepted in the period', match: (ctx) => ({ $or: [{ customerDecision: 'ACCEPTED' }, { status: { $in: ['ACCEPTED', 'PARTIALLY_ORDERED', 'CONVERTED'] } }], $and: [{ $or: [inPeriod(ctx, 'decisionAt'), { decisionAt: null, ...inPeriod(ctx, 'date') }] }] }) },
    lost: { title: 'Quotations rejected or expired in the period', match: (ctx) => ({ $or: [{ customerDecision: 'REJECTED' }, { status: { $in: ['REJECTED', 'EXPIRED'] } }], ...inPeriod(ctx, 'date') }) },
    expiring: { title: 'Open quotations expiring within 7 days', match: (ctx) => ({ status: { $in: OPEN_QT }, customerDecision: { $in: ['PENDING', null] }, validUntil: { $gte: ctx.period.today, $lt: ahead(ctx, 7) } }) },
    expired: { title: 'Open quotations past their validity', match: (ctx) => ({ status: { $in: OPEN_QT }, customerDecision: { $in: ['PENDING', null] }, validUntil: { $lt: ctx.period.today } }) },
    pendingApproval: { title: 'Quotations waiting for approval', match: () => ({ status: 'PENDING_APPROVAL' }) },
  },
  by: { status: (v) => ({ status: v }), decision: (v) => ({ customerDecision: v }), customer: (v) => ({ customer: oid(v) }), item: (v) => ({ 'lines.item': oid(v) }) },
  row: (d) => ({ number: d.number, rev: d.revisionNo ?? 0, party: nameOf(d.customer) || d.lead?.companyName, date: d.date, value: valueOf(d), status: d.status, decision: d.customerDecision || 'PENDING', valid: d.validUntil, _link: `/sales/quotations/${d._id}` }),
});

export const orders = entity({
  title: 'Sales orders', model: 'SalesOrder', perms: ['sales.read', 'production.read', 'dispatch.read', 'accounts.read', 'design.read'],
  select: 'number customer customerPoNumber date confirmedAt deliveryDate promisedDate lines.deliveryDate taxableValue subTotal grandTotal status dispatchStatus invoiceStatus invoicedAmount priority closedAt',
  populate: [{ path: 'customer', select: 'name' }],
  search: ['number', 'customerPoNumber'], sort: { date: -1 }, base: { deletedAt: null },
  columns: [col('number', 'Order', 'text', { sort: 'number' }), col('party', 'Customer'), col('po', 'Customer PO'), col('date', 'Order date', 'date', { sort: 'date' }), col('due', 'Committed', 'date', { sort: 'promisedDate' }),
    col('late', 'Days late', 'days'), col('value', 'Value (excl. GST)', 'money', { sort: 'taxableValue' }), col('status', 'Status', 'status', { sort: 'status' }), col('dispatch', 'Dispatch', 'status'), col('invoice', 'Invoice', 'status')],
  views: {
    all: { title: 'Orders dated in the period', match: (ctx) => ({ status: { $ne: 'CANCELLED' }, ...inPeriod(ctx, 'date') }) },
    booked: { title: 'Orders booked (confirmed) in the period', match: (ctx) => ({ status: { $ne: 'CANCELLED' }, ...inPeriod(ctx, 'confirmedAt') }) },
    open: { title: 'Open confirmed orders', match: () => OPEN_SO_MATCH },
    draft: { title: 'Orders not yet confirmed', match: () => ({ status: { $in: PRE_SO } }) },
    delayed: { title: 'Open orders past their committed date', hint: 'Committed date = delivery date, else promised date, else the earliest line date. Not yet fully dispatched.', match: (ctx) => ({ ...OPEN_SO_MATCH, dispatchStatus: { $ne: 'DISPATCHED' }, $expr: { $and: [{ $ne: [{ $ifNull: [SO_DUE, null] }, null] }, { $lt: [SO_DUE, ctx.period.today] }] } }) },
    dueSoon: { title: 'Open orders due within 14 days', match: (ctx) => ({ ...OPEN_SO_MATCH, dispatchStatus: { $ne: 'DISPATCHED' }, $expr: { $and: [{ $gte: [SO_DUE, ctx.period.today] }, { $lt: [SO_DUE, ahead(ctx, 14)] }] } }) },
    noDate: { title: 'Open orders with no committed date', match: () => ({ ...OPEN_SO_MATCH, $expr: { $eq: [{ $ifNull: [SO_DUE, null] }, null] } }) },
    toDispatch: { title: 'Orders ready or partly dispatched', match: () => ({ $and: [OPEN_SO_MATCH, { $or: [{ status: 'READY' }, { dispatchStatus: 'PARTIALLY_DISPATCHED' }] }] }) },
    toInvoice: { title: 'Dispatched orders not fully invoiced', match: () => ({ ...OPEN_SO_MATCH, dispatchStatus: { $in: ['DISPATCHED', 'PARTIALLY_DISPATCHED'] }, invoiceStatus: { $ne: 'INVOICED' } }) },
    closed: { title: 'Orders closed in the period', match: (ctx) => ({ status: 'CLOSED', ...inPeriod(ctx, 'closedAt') }) },
    urgent: { title: 'Open urgent and high-priority orders', match: () => ({ ...OPEN_SO_MATCH, priority: { $in: ['URGENT', 'HIGH'] } }) },
    due: { title: 'Orders due in the period', hint: 'Committed date in the period; confirmed orders, open or closed.', match: (ctx) => ({ status: { $nin: ['CANCELLED', 'DRAFT', 'PENDING_APPROVAL', 'REJECTED'] }, $expr: { $and: [{ $gte: [SO_DUE, ctx.period.from] }, { $lt: [SO_DUE, ctx.period.to] }] } }) },
  },
  by: {
    /* Where the order is: the least advanced of its work orders (management dashboard rule). */
    bucket: async (v, ctx) => {
      const want = csv(v, ['ENGINEERING', 'MATERIAL', 'PRODUCTION', 'QC', 'READY', 'DISPATCHED']);
      if (!want.length) throw badRequest('bucket is not valid.');
      const { orderBook } = await import('./common.js');
      return { _id: { $in: (await orderBook(ctx)).filter((o) => want.includes(o.bucket)).map((o) => o.so._id) } };
    },
    /* Delivery status as the project tracker shows it (management dashboard rule: bucket + committed date). */
    state: async (v, ctx) => {
      const want = csv(v, ['ON_TRACK', 'READY', 'AT_RISK', 'DELAYED', 'NO_DATE', 'DISPATCHED']);
      if (!want.length) throw badRequest('state is not valid.');
      const [{ orderBook }, { deliveryState }] = await Promise.all([import('./common.js'), import('../dashboardOverview.js')]);
      return { _id: { $in: (await orderBook(ctx)).filter((o) => want.includes(deliveryState({ due: o.due, today: ctx.period.now, bucket: o.bucket }))).map((o) => o.so._id) } };
    },
    /* Where the order is on order-to-cash: a step code (O2C-301) or a phase (O2C-3), comma separated. */
    o2c: async (v, ctx) => {
      const want = csv(v).filter((x) => /^O2C-\d(\d\d)?$/.test(x));
      if (!want.length) throw badRequest('o2c is not valid.');
      const { derived, atStep } = await import('./common.js');
      return { _id: { $in: (await derived(ctx)).filter((d) => atStep(d.current?.code, want)).map((d) => d.order._id) } };
    },
    status: (v) => ({ status: v }), customer: (v) => ({ customer: oid(v) }), item: (v) => ({ 'lines.item': oid(v) }), dispatch: (v) => ({ dispatchStatus: v }), invoice: (v) => ({ invoiceStatus: v }) },
  row: (d, x, ctx) => {
    const due = soDue(d);
    const open = OPEN_SO.includes(d.status) && d.dispatchStatus !== 'DISPATCHED';
    return { number: d.number, party: nameOf(d.customer), po: d.customerPoNumber || null, date: d.date, due, late: open && due && dayNo(due) < dayNo(ctx.period.now) ? lateDays(due, ctx) : null,
      value: valueOf(d), status: d.status, dispatch: d.dispatchStatus || 'NOT_DISPATCHED', invoice: d.invoiceStatus || 'NOT_INVOICED',
      _link: ctx.has('sales.read') ? `/sales/orders/${d._id}` : `/o2c/orders/${d._id}` };
  },
});

export const invoices = entity({
  title: 'Tax invoices', model: 'SalesInvoice', perms: ['sales.read', 'accounts.read'],
  select: 'number customer salesOrder date dueDate taxableValue subTotal grandTotal outstanding status cgstTotal sgstTotal igstTotal',
  populate: [{ path: 'customer', select: 'name' }, { path: 'salesOrder', select: 'number' }],
  search: ['number'], sort: { date: -1 }, base: {},
  columns: [col('number', 'Invoice', 'text', { sort: 'number' }), col('party', 'Customer'), col('so', 'Sales order'), col('date', 'Date', 'date', { sort: 'date' }), col('due', 'Due', 'date', { sort: 'dueDate' }),
    col('taxable', 'Taxable value', 'money', { sort: 'taxableValue' }), col('gst', 'GST', 'money'), col('total', 'Invoice total', 'money', { sort: 'grandTotal' }), col('outstanding', 'Outstanding', 'money', { sort: 'outstanding' }), col('overdue', 'Days overdue', 'days')],
  views: {
    all: { title: 'Invoices posted in the period', match: (ctx) => ({ status: 'POSTED', ...inPeriod(ctx, 'date') }) },
    outstanding: { title: 'Invoices with money outstanding', match: () => ({ status: 'POSTED', outstanding: { $gt: 0.005 } }) },
    overdue: { title: 'Invoices past their due date', match: (ctx) => ({ status: 'POSTED', outstanding: { $gt: 0.005 }, dueDate: { $lt: ctx.period.today } }) },
    dueSoon: { title: 'Invoices falling due within 7 days', match: (ctx) => ({ status: 'POSTED', outstanding: { $gt: 0.005 }, dueDate: { $gte: ctx.period.today, $lt: ahead(ctx, 7) } }) },
    cancelled: { title: 'Invoices cancelled in the period', match: (ctx) => ({ status: 'CANCELLED', ...inPeriod(ctx, 'updatedAt') }) },
  },
  by: { bucket: (v, ctx) => ({ status: 'POSTED', outstanding: { $gt: 0.005 }, ...ageMatch(ctx, v) }), customer: (v) => ({ customer: oid(v) }), item: (v) => ({ 'lines.item': oid(v) }), status: (v) => ({ status: v }) },
  row: (d, x, ctx) => ({ number: d.number, party: nameOf(d.customer), so: d.salesOrder?.number || null, date: d.date, due: d.dueDate, taxable: valueOf(d), gst: r2((d.cgstTotal || 0) + (d.sgstTotal || 0) + (d.igstTotal || 0)),
    total: r2(d.grandTotal), outstanding: r2(d.outstanding), overdue: d.outstanding > 0.005 && d.dueDate && dayNo(d.dueDate) < dayNo(ctx.period.now) ? lateDays(d.dueDate, ctx) : null, _link: '/accounts/sales-invoices' }),
});

export const receipts = entity({
  title: 'Customer receipts', model: 'CustomerReceipt', perms: ['sales.read', 'accounts.read'],
  select: 'number customer date mode referenceNo amount purpose salesOrderNumber status',
  populate: [{ path: 'customer', select: 'name' }],
  search: ['number', 'referenceNo', 'salesOrderNumber'], sort: { date: -1 }, base: { status: 'POSTED' },
  columns: [col('number', 'Receipt', 'text', { sort: 'number' }), col('party', 'Customer'), col('date', 'Date', 'date', { sort: 'date' }), col('mode', 'Mode', 'status'), col('purpose', 'Against', 'status'), col('so', 'Sales order'), col('ref', 'Reference'), col('amount', 'Amount', 'money', { sort: 'amount' })],
  views: {
    all: { title: 'Money received in the period', match: (ctx) => inPeriod(ctx, 'date') },
    today: { title: 'Money received today', match: (ctx) => ({ date: { $gte: ctx.period.today, $lt: ctx.period.tomorrow } }) },
    advance: { title: 'Advances received in the period', match: (ctx) => ({ purpose: 'ADVANCE', ...inPeriod(ctx, 'date') }) },
  },
  by: { customer: (v) => ({ customer: oid(v) }), mode: (v) => ({ mode: v }) },
  row: (d) => ({ number: d.number, party: nameOf(d.customer), date: d.date, mode: d.mode, purpose: d.purpose || 'AGAINST_INVOICE', so: d.salesOrderNumber || null, ref: d.referenceNo || null, amount: r2(d.amount), _link: `/sales/receipts/${d._id}` }),
});

export const paymentFollowUps = entity({
  title: 'Payment follow-ups', model: 'PaymentFollowUp', perms: ['sales.read', 'accounts.read'],
  select: 'invoiceNumber salesOrder salesOrderNumber customerName kind outcome at byName promisedDate promisedAmount nextFollowUpOn outstanding daysOverdue bucket',
  search: ['invoiceNumber', 'salesOrderNumber', 'customerName'], sort: { at: -1 },
  columns: [col('invoice', 'Invoice'), col('party', 'Customer'), col('at', 'When', 'date', { sort: 'at' }), col('kind', 'How', 'status'), col('outcome', 'Outcome', 'status'), col('promised', 'Promised on', 'date', { sort: 'promisedDate' }), col('amount', 'Promised', 'money'), col('outstanding', 'Outstanding then', 'money'), col('by', 'By')],
  views: {
    all: { title: 'Payment follow-ups in the period', match: (ctx) => inPeriod(ctx, 'at') },
    promised: { title: 'Payment promises falling due', hint: 'Promised date today or earlier.', match: (ctx) => ({ outcome: { $in: ['PROMISED', 'PART_PAYMENT_PROMISED'] }, promisedDate: { $lt: ctx.period.tomorrow } }) },
    disputes: { title: 'Payment disputes raised', match: () => ({ outcome: 'DISPUTE' }) },
  },
  by: { outcome: (v) => ({ outcome: v }), customer: (v) => ({ customer: oid(v) }) },
  row: (d) => ({ invoice: d.invoiceNumber, party: d.customerName, at: d.at, kind: d.kind, outcome: d.outcome, promised: d.promisedDate, amount: d.promisedAmount != null ? r2(d.promisedAmount) : null, outstanding: r2(d.outstanding), by: d.byName, _link: d.salesOrder ? `/o2c/orders/${d.salesOrder}` : '/accounts/receivables' }),
});

export const customers = entity({
  title: 'Customers', model: 'Customer', perms: ['sales.read', 'accounts.read'],
  select: 'code name city state gstin paymentTermDays creditLimit creditHold salesOwner createdAt isActive',
  populate: [{ path: 'salesOwner', select: 'name' }],
  search: ['code', 'name', 'city', 'gstin'], sort: { name: 1 }, base: { isActive: { $ne: false } },
  columns: [col('code', 'Code', 'text', { sort: 'code' }), col('name', 'Customer', 'text', { sort: 'name' }), col('place', 'City / state'), col('terms', 'Terms (days)', 'count'), col('limit', 'Credit limit', 'money', { sort: 'creditLimit' }),
    col('orders', 'Open orders', 'count'), col('book', 'Order book', 'money'), col('outstanding', 'Outstanding', 'money'), col('overdue', 'Overdue', 'money'), col('hold', 'Credit hold', 'status')],
  views: {
    all: { title: 'Active customers' },
    hold: { title: 'Customers on credit hold', match: () => ({ creditHold: true }) },
    added: { title: 'Customers added in the period', match: (ctx) => inPeriod(ctx, 'createdAt') },
    invoiced: { title: 'Customers invoiced in the period', match: async (ctx) => ({ _id: { $in: await M('SalesInvoice').distinct('customer', { status: 'POSTED', date: { $gte: ctx.period.from, $lt: ctx.period.to } }).maxTimeMS(8000) } }) },
    owing: { title: 'Customers with money outstanding', match: async () => ({ _id: { $in: (await M('SalesInvoice').distinct('customer', { status: 'POSTED', outstanding: { $gt: 0.005 } }).maxTimeMS(8000)) } }) },
    overdue: { title: 'Customers with overdue invoices', match: async (ctx) => ({ _id: { $in: (await M('SalesInvoice').distinct('customer', { status: 'POSTED', outstanding: { $gt: 0.005 }, dueDate: { $lt: ctx.period.today } }).maxTimeMS(8000)) } }) },
  },
  by: { customer: (v) => ({ _id: oid(v) }) },
  /* Open orders, order book, outstanding and overdue for the customers on this page. */
  prepare: async (docs, ctx) => {
    const ids = docs.map((d) => d._id);
    if (!ids.length) return {};
    const { agg } = await import('./kit.js');
    const [so, inv] = await Promise.all([
      agg('SalesOrder', [{ $match: { deletedAt: null, customer: { $in: ids }, ...OPEN_SO_MATCH } }, { $group: { _id: '$customer', n: { $sum: 1 }, v: { $sum: soValue }, billed: { $sum: { $ifNull: ['$invoicedAmount', 0] } } } }]),
      agg('SalesInvoice', [{ $match: { customer: { $in: ids }, status: 'POSTED', outstanding: { $gt: 0.005 } } }, { $group: { _id: '$customer', o: { $sum: '$outstanding' }, d: { $sum: { $cond: [{ $lt: ['$dueDate', ctx.period.today] }, '$outstanding', 0] } } } }]),
    ]);
    return { so: new Map(so.map((r) => [S(r._id), r])), inv: new Map(inv.map((r) => [S(r._id), r])) };
  },
  row: (d, x) => {
    const so = x?.so?.get(S(d._id)); const inv = x?.inv?.get(S(d._id));
    return { code: d.code, name: d.name, place: [d.city, d.state].filter(Boolean).join(', ') || null, terms: d.paymentTermDays ?? null, limit: d.creditLimit ? r2(d.creditLimit) : null,
      orders: so?.n || 0, book: r2(so?.v || 0), outstanding: r2(inv?.o || 0), overdue: r2(inv?.d || 0), hold: d.creditHold ? 'ON_HOLD' : null, _link: '/sales/customers' };
  },
});

/* ------------------------------------------------------------------ purchase */

export const requisitions = entity({
  title: 'Purchase requisitions', model: 'MaterialRequest', perms: ['purchase.read', 'inventory.read', 'production.read'],
  select: 'number date requiredBy source workOrderNumber priority status procurementStatus estimatedValue review.state department',
  populate: [{ path: 'department', select: 'name' }],
  search: ['number', 'workOrderNumber'], sort: { date: -1 },
  columns: [col('number', 'Requisition', 'text', { sort: 'number' }), col('source', 'Raised from', 'status'), col('wo', 'Work order'), col('date', 'Date', 'date', { sort: 'date' }), col('required', 'Required by', 'date', { sort: 'requiredBy' }),
    col('priority', 'Priority', 'status'), col('status', 'Status', 'status', { sort: 'status' }), col('procurement', 'Purchase progress', 'status'), col('value', 'Estimated value', 'money', { sort: 'estimatedValue' })],
  views: {
    all: { title: 'Requisitions raised in the period', match: (ctx) => ({ status: { $ne: 'CANCELLED' }, ...inPeriod(ctx, 'date') }) },
    draft: { title: 'Requisitions still in draft', match: () => ({ status: 'DRAFT' }) },
    pendingApproval: { title: 'Requisitions waiting for approval', match: () => ({ status: 'PENDING_APPROVAL' }) },
    toOrder: { title: 'Approved requisitions not yet fully ordered', match: () => ({ status: { $in: ['APPROVED', 'RELEASED', 'PARTIAL'] }, procurementStatus: { $in: ['NOT_STARTED', 'RFQ_SENT', 'QUOTED', 'PARTIALLY_ORDERED', null] } }) },
    overdue: { title: 'Requisitions past their required-by date and not ordered', match: (ctx) => ({ status: { $nin: ['CANCELLED', 'CLOSED', 'COMPLETED', 'REJECTED'] }, procurementStatus: { $nin: ['ORDERED', 'CLOSED'] }, requiredBy: { $lt: ctx.period.today } }) },
    urgent: { title: 'Open urgent requisitions', match: () => ({ status: { $nin: ['CANCELLED', 'CLOSED', 'COMPLETED', 'REJECTED'] }, procurementStatus: { $nin: ['ORDERED', 'CLOSED'] }, priority: { $in: ['URGENT', 'HIGH'] } }) },
  },
  by: { status: (v) => ({ status: v }), procurement: (v) => ({ procurementStatus: v }), item: (v) => ({ 'lines.item': oid(v) }), department: (v) => ({ department: oid(v) }) },
  row: (d) => ({ number: d.number, source: d.source, wo: d.workOrderNumber || null, date: d.date, required: d.requiredBy, priority: d.priority || 'NORMAL', status: d.status, procurement: d.procurementStatus || 'NOT_STARTED', value: r2(d.estimatedValue), _link: `/workflow/requisitions/${d._id}` }),
});

export const rfqs = entity({
  title: 'Requests for quotation', model: 'Rfq', perms: ['purchase.read'],
  select: 'number date dueDate suppliers status selectedQuotation', search: ['number'], sort: { date: -1 },
  columns: [col('number', 'RFQ', 'text', { sort: 'number' }), col('date', 'Date', 'date', { sort: 'date' }), col('due', 'Quotes due', 'date', { sort: 'dueDate' }), col('suppliers', 'Vendors asked', 'count'), col('status', 'Status', 'status'), col('selected', 'Vendor chosen', 'status')],
  views: {
    all: { title: 'RFQs raised in the period', match: (ctx) => inPeriod(ctx, 'date') },
    open: { title: 'Open RFQs', match: () => ({ status: { $nin: ['CLOSED', 'CANCELLED', 'COMPLETED'] } }) },
    awaitingQuotes: { title: 'Open RFQs waiting for vendor quotations', match: async () => ({ status: { $nin: ['CLOSED', 'CANCELLED', 'COMPLETED'] }, selectedQuotation: null, _id: { $nin: await M('SupplierQuotation').distinct('rfq', { status: { $ne: 'CANCELLED' } }) } }) },
    toCompare: { title: 'Open RFQs with quotations to compare', hint: 'Vendor quotations received, no vendor chosen yet.', match: async () => ({ status: { $nin: ['CLOSED', 'CANCELLED', 'COMPLETED'] }, selectedQuotation: null, _id: { $in: await M('SupplierQuotation').distinct('rfq', { status: { $ne: 'CANCELLED' } }) } }) },
  },
  by: { supplier: (v) => ({ suppliers: oid(v) }) },
  row: (d) => ({ number: d.number, date: d.date, due: d.dueDate, suppliers: (d.suppliers || []).length, status: d.status, selected: d.selectedQuotation ? 'YES' : 'NO', _link: `/purchase/rfqs/${d._id}/comparison` }),
});

export const purchaseOrders = entity({
  title: 'Purchase orders', model: 'PurchaseOrder', perms: ['purchase.read', 'accounts.read', 'inventory.read'],
  select: 'number supplier date expectedDate subTotal grandTotal status receiptStatus billingStatus manual',
  populate: [{ path: 'supplier', select: 'name' }],
  search: ['number'], sort: { date: -1 },
  columns: [col('number', 'PO', 'text', { sort: 'number' }), col('party', 'Vendor'), col('date', 'Date', 'date', { sort: 'date' }), col('expected', 'Expected', 'date', { sort: 'expectedDate' }), col('late', 'Days late', 'days'),
    col('value', 'Value (excl. GST)', 'money', { sort: 'subTotal' }), col('status', 'Status', 'status', { sort: 'status' }), col('receipt', 'Received', 'status'), col('billing', 'Billed', 'status')],
  views: {
    all: { title: 'Purchase orders raised in the period', match: (ctx) => ({ status: { $nin: ['CANCELLED', 'DRAFT'] }, ...inPeriod(ctx, 'date') }) },
    open: { title: 'Open purchase orders (material awaited)', match: () => ({ status: { $in: OPEN_PO }, receiptStatus: { $ne: 'RECEIVED' } }) },
    draft: { title: 'Purchase orders in draft', match: () => ({ status: 'DRAFT' }) },
    pendingApproval: { title: 'Purchase orders waiting for approval', match: () => ({ status: 'PENDING_APPROVAL' }) },
    overdue: { title: 'Purchase orders past their expected date', hint: 'Approved, not fully received, expected date before today.', match: (ctx) => ({ status: { $in: OPEN_PO }, receiptStatus: { $ne: 'RECEIVED' }, expectedDate: { $lt: ctx.period.today } }) },
    dueSoon: { title: 'Purchase orders expected within 7 days', match: (ctx) => ({ status: { $in: OPEN_PO }, receiptStatus: { $ne: 'RECEIVED' }, expectedDate: { $gte: ctx.period.today, $lt: ahead(ctx, 7) } }) },
    expected: { title: 'Purchase orders expected in the period', match: (ctx) => ({ status: { $nin: ['CANCELLED', 'DRAFT', 'PENDING_APPROVAL', 'REJECTED'] }, ...inPeriod(ctx, 'expectedDate') }) },
    toBill: { title: 'Received but not fully billed', match: () => ({ status: { $nin: ['CANCELLED', 'DRAFT'] }, receiptStatus: { $in: ['PARTIAL', 'RECEIVED'] }, billingStatus: { $ne: 'BILLED' } }) },
  },
  by: { status: (v) => ({ status: v }), receipt: (v) => ({ receiptStatus: v }), supplier: (v) => ({ supplier: oid(v) }), item: (v) => ({ 'lines.item': oid(v) }), material: async (v) => ({ 'lines.item': { $in: await M('Item').distinct('_id', { materialGroup: oid(v) }) } }) },
  row: (d, x, ctx) => ({ number: d.number, party: nameOf(d.supplier), date: d.date, expected: d.expectedDate, late: OPEN_PO.includes(d.status) && d.receiptStatus !== 'RECEIVED' && d.expectedDate && dayNo(d.expectedDate) < dayNo(ctx.period.now) ? lateDays(d.expectedDate, ctx) : null,
    value: r2(d.subTotal), status: d.status, receipt: d.receiptStatus || 'NOT_RECEIVED', billing: d.billingStatus || 'NOT_BILLED', _link: `/purchase/orders/${d._id}` }),
});

export const grns = entity({
  title: 'Goods receipts (GRN)', model: 'Grn', perms: ['purchase.read', 'inventory.read', 'quality.read'],
  select: 'number supplier purchaseOrder date qcStatus status gateEntryNumber lines.receivedQty lines.acceptedQty lines.rejectedQty lines.rate',
  populate: [{ path: 'supplier', select: 'name' }, { path: 'purchaseOrder', select: 'number' }],
  search: ['number', 'gateEntryNumber', 'supplierDcNumber'], sort: { date: -1 },
  columns: [col('number', 'GRN', 'text', { sort: 'number' }), col('party', 'Vendor'), col('po', 'PO'), col('date', 'Date', 'date', { sort: 'date' }), col('received', 'Received qty', 'qty'), col('rejected', 'Rejected qty', 'qty'), col('value', 'Accepted value', 'money'), col('qc', 'QC', 'status'), col('status', 'Status', 'status')],
  views: {
    all: { title: 'Material received in the period', match: (ctx) => ({ status: { $ne: 'CANCELLED' }, ...inPeriod(ctx, 'date') }) },
    qcPending: { title: 'GRNs waiting for incoming inspection', match: () => ({ status: { $ne: 'CANCELLED' }, qcStatus: 'PENDING' }) },
    qcIssues: { title: 'GRNs with rejections at incoming inspection', match: (ctx) => ({ qcStatus: { $in: ['FAILED', 'PARTIAL'] }, ...inPeriod(ctx, 'date') }) },
  },
  by: { qc: (v) => ({ qcStatus: v }), supplier: (v) => ({ supplier: oid(v) }), item: (v) => ({ 'lines.item': oid(v) }) },
  row: (d) => {
    const lines = d.lines || [];
    return { number: d.number, party: nameOf(d.supplier), po: d.purchaseOrder?.number || null, date: d.date, received: r2(lines.reduce((t, l) => t + Number(l.receivedQty || 0), 0)), rejected: r2(lines.reduce((t, l) => t + Number(l.rejectedQty || 0), 0)),
      value: r2(lines.reduce((t, l) => t + Number(l.acceptedQty ?? l.receivedQty ?? 0) * Number(l.rate || 0), 0)), qc: d.qcStatus || 'NOT_REQUIRED', status: d.status, _link: `/purchase/grns/${d._id}` };
  },
});

export const incomingInspections = entity({
  title: 'Incoming inspections', model: 'IncomingInspection', perms: ['quality.read', 'purchase.read', 'inventory.read'],
  select: 'number grn grnNumber poNumber supplier result inspectedAt inspectedByName returnStatus lines.receivedQty lines.acceptedQty lines.rejectedQty',
  populate: [{ path: 'supplier', select: 'name' }],
  search: ['number', 'grnNumber', 'poNumber'], sort: { inspectedAt: -1 },
  columns: [col('number', 'Inspection', 'text', { sort: 'number' }), col('grn', 'GRN'), col('party', 'Vendor'), col('at', 'Inspected', 'date', { sort: 'inspectedAt' }), col('received', 'Received', 'qty'), col('accepted', 'Accepted', 'qty'), col('rejected', 'Rejected', 'qty'), col('result', 'Result', 'status'), col('ret', 'Return to vendor', 'status')],
  views: {
    all: { title: 'Incoming inspections in the period', match: (ctx) => inPeriod(ctx, 'inspectedAt') },
    failed: { title: 'Incoming inspections with rejections', match: (ctx) => ({ result: { $in: ['FAILED', 'PARTIAL'] }, ...inPeriod(ctx, 'inspectedAt') }) },
    toReturn: { title: 'Rejected material still to return to the vendor', match: () => ({ returnStatus: 'TO_RETURN' }) },
  },
  by: { result: (v) => ({ result: v }), supplier: (v) => ({ supplier: oid(v) }) },
  row: (d) => {
    const s = (k) => r2((d.lines || []).reduce((t, l) => t + Number(l[k] || 0), 0));
    return { number: d.number, grn: d.grnNumber, party: nameOf(d.supplier), at: d.inspectedAt, received: s('receivedQty'), accepted: s('acceptedQty'), rejected: s('rejectedQty'), result: d.result, ret: d.returnStatus || 'NONE', _link: d.grn ? `/purchase/grns/${d.grn}` : '/purchase/grns' };
  },
});

export const vendorBills = entity({
  title: 'Vendor bills', model: 'VendorBill', perms: ['purchase.read', 'accounts.read'],
  select: 'number supplierBillNo supplier purchaseOrder date dueDate grandTotal outstanding status match.status',
  populate: [{ path: 'supplier', select: 'name' }, { path: 'purchaseOrder', select: 'number' }],
  search: ['number', 'supplierBillNo'], sort: { date: -1 },
  columns: [col('number', 'Bill', 'text', { sort: 'number' }), col('vendorNo', 'Vendor bill no.'), col('party', 'Vendor'), col('po', 'PO'), col('date', 'Date', 'date', { sort: 'date' }), col('due', 'Due', 'date', { sort: 'dueDate' }),
    col('total', 'Bill total', 'money', { sort: 'grandTotal' }), col('outstanding', 'Outstanding', 'money', { sort: 'outstanding' }), col('overdue', 'Days overdue', 'days'), col('match', '3-way match', 'status'), col('status', 'Status', 'status')],
  views: {
    all: { title: 'Vendor bills booked in the period', match: (ctx) => ({ status: { $in: BILL_LIVE }, ...inPeriod(ctx, 'date') }) },
    outstanding: { title: 'Vendor bills with money outstanding', match: () => ({ status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.005 } }) },
    overdue: { title: 'Vendor bills past their due date', match: (ctx) => ({ status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.005 }, dueDate: { $lt: ctx.period.today } }) },
    dueSoon: { title: 'Vendor bills falling due within 7 days', match: (ctx) => ({ status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.005 }, dueDate: { $gte: ctx.period.today, $lt: ahead(ctx, 7) } }) },
    exceptions: { title: 'Vendor bills with a 3-way match exception', match: () => ({ status: { $nin: ['CANCELLED', 'CLOSED'] }, 'match.status': 'EXCEPTION' }) },
    draft: { title: 'Vendor bills not yet posted', match: () => ({ status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] } }) },
  },
  by: { bucket: (v, ctx) => ({ status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.005 }, ...ageMatch(ctx, v) }), supplier: (v) => ({ supplier: oid(v) }), status: (v) => ({ status: v }) },
  row: (d, x, ctx) => ({ number: d.number, vendorNo: d.supplierBillNo || null, party: nameOf(d.supplier), po: d.purchaseOrder?.number || null, date: d.date, due: d.dueDate, total: r2(d.grandTotal), outstanding: r2(d.outstanding),
    overdue: d.outstanding > 0.005 && d.dueDate && dayNo(d.dueDate) < dayNo(ctx.period.now) ? lateDays(d.dueDate, ctx) : null, match: d.match?.status || 'NOT_CHECKED', status: d.status, _link: `/purchase/bills/${d._id}` }),
});

export const supplierPayments = entity({
  title: 'Payments to vendors', model: 'SupplierPayment', perms: ['purchase.read', 'accounts.read'],
  select: 'number supplier date mode referenceNo amount status', populate: [{ path: 'supplier', select: 'name' }],
  search: ['number', 'referenceNo'], sort: { date: -1 },
  columns: [col('number', 'Payment', 'text', { sort: 'number' }), col('party', 'Vendor'), col('date', 'Date', 'date', { sort: 'date' }), col('mode', 'Mode', 'status'), col('ref', 'Reference'), col('amount', 'Amount', 'money', { sort: 'amount' }), col('status', 'Status', 'status')],
  views: {
    all: { title: 'Vendor payments in the period', match: (ctx) => ({ status: 'POSTED', ...inPeriod(ctx, 'date') }) },
    pending: { title: 'Vendor payments not yet posted', match: () => ({ status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] } }) },
  },
  by: { supplier: (v) => ({ supplier: oid(v) }) },
  row: (d) => ({ number: d.number, party: nameOf(d.supplier), date: d.date, mode: d.mode, ref: d.referenceNo || null, amount: r2(d.amount), status: d.status, _link: `/accounts/supplier-payments/${d._id}` }),
});

export const suppliers = entity({
  title: 'Vendors', model: 'Supplier', perms: ['purchase.read', 'accounts.read'],
  select: 'code name city state gstin paymentTermDays rating isActive createdAt', search: ['code', 'name', 'city', 'gstin'], sort: { name: 1 }, base: { isActive: { $ne: false } },
  columns: [col('code', 'Code', 'text', { sort: 'code' }), col('name', 'Vendor', 'text', { sort: 'name' }), col('place', 'City / state'), col('pos', 'POs in period', 'count'), col('spend', 'PO value in period', 'money'),
    col('otd', 'On-time receipts', 'pct'), col('reject', 'Rejection rate', 'pct'), col('open', 'Open POs', 'count'), col('late', 'Late POs', 'count'), col('payable', 'Payable', 'money')],
  views: {
    all: { title: 'Active vendors' },
    active: { title: 'Vendors ordered from in the period', match: async (ctx) => ({ _id: { $in: await M('PurchaseOrder').distinct('supplier', { status: { $nin: ['CANCELLED', 'DRAFT'] }, ...inPeriod(ctx, 'date') }).maxTimeMS(8000) } }) },
    late: { title: 'Vendors with late purchase orders', match: async (ctx) => ({ _id: { $in: await M('PurchaseOrder').distinct('supplier', { status: { $in: OPEN_PO }, receiptStatus: { $ne: 'RECEIVED' }, expectedDate: { $lt: ctx.period.today } }).maxTimeMS(8000) } }) },
    rejects: { title: 'Vendors with incoming rejections in the period', match: async (ctx) => ({ _id: { $in: await M('IncomingInspection').distinct('supplier', { result: { $in: ['FAILED', 'PARTIAL'] }, ...inPeriod(ctx, 'inspectedAt') }).maxTimeMS(8000) } }) },
  },
  by: { supplier: (v) => ({ _id: oid(v) }) },
  prepare: async (docs, ctx) => supplierStats(docs.map((d) => d._id), ctx),
  row: (d, x) => {
    const s = x?.get(S(d._id)) || {};
    return { code: d.code, name: d.name, place: [d.city, d.state].filter(Boolean).join(', ') || null, pos: s.pos || 0, spend: r2(s.spend || 0), otd: s.otd ?? null, reject: s.reject ?? null, open: s.open || 0, late: s.late || 0, payable: r2(s.payable || 0), _link: `/purchase/suppliers/${d._id}` };
  },
});

/**
 * Vendor scorecard figures for a set of vendors, from their documents in the period:
 * POs and value; on-time = GRNs dated on or before the PO's expected date (POs with no expected
 * date left out); rejection = rejected ÷ received at incoming inspection; open and late POs now;
 * payable = outstanding on posted bills.
 */
export async function supplierStats(ids, ctx) {
  const out = new Map();
  if (!ids.length) return out;
  const { agg } = await import('./kit.js');
  const [pos, open, grns, iqc, bills] = await Promise.all([
    agg('PurchaseOrder', [{ $match: { supplier: { $in: ids }, status: { $nin: ['CANCELLED', 'DRAFT'] }, date: { $gte: ctx.period.from, $lt: ctx.period.to } } }, { $group: { _id: '$supplier', n: { $sum: 1 }, v: { $sum: '$subTotal' } } }]),
    agg('PurchaseOrder', [{ $match: { supplier: { $in: ids }, status: { $in: OPEN_PO }, receiptStatus: { $ne: 'RECEIVED' } } }, { $group: { _id: '$supplier', n: { $sum: 1 }, late: { $sum: { $cond: [{ $lt: ['$expectedDate', ctx.period.today] }, 1, 0] } } } }]),
    agg('Grn', [{ $match: { supplier: { $in: ids }, status: { $ne: 'CANCELLED' }, date: { $gte: ctx.period.from, $lt: ctx.period.to } } },
      { $lookup: { from: 'purchaseorders', localField: 'purchaseOrder', foreignField: '_id', as: 'po', pipeline: [{ $project: { expectedDate: 1 } }] } },
      { $project: { supplier: 1, date: 1, exp: { $arrayElemAt: ['$po.expectedDate', 0] } } }, { $match: { exp: { $ne: null } } },
      { $group: { _id: '$supplier', n: { $sum: 1 }, ok: { $sum: { $cond: [{ $lte: [{ $dateTrunc: { date: '$date', unit: 'day', timezone: 'Asia/Kolkata' } }, { $dateTrunc: { date: '$exp', unit: 'day', timezone: 'Asia/Kolkata' } }] }, 1, 0] } } } }]),
    agg('IncomingInspection', [{ $match: { supplier: { $in: ids }, inspectedAt: { $gte: ctx.period.from, $lt: ctx.period.to } } }, { $unwind: '$lines' }, { $group: { _id: '$supplier', rec: { $sum: { $ifNull: ['$lines.receivedQty', 0] } }, rej: { $sum: { $ifNull: ['$lines.rejectedQty', 0] } } } }]),
    agg('VendorBill', [{ $match: { supplier: { $in: ids }, status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.005 } } }, { $group: { _id: '$supplier', v: { $sum: '$outstanding' } } }]),
  ]);
  const get = (k) => { if (!out.has(k)) out.set(k, {}); return out.get(k); };
  for (const r of pos) Object.assign(get(S(r._id)), { pos: r.n, spend: r.v });
  for (const r of open) Object.assign(get(S(r._id)), { open: r.n, late: r.late });
  for (const r of grns) Object.assign(get(S(r._id)), { otd: r.n ? Math.round((r.ok / r.n) * 1000) / 10 : null, receipts: r.n });
  for (const r of iqc) Object.assign(get(S(r._id)), { reject: r.rec ? Math.round((r.rej / r.rec) * 1000) / 10 : null });
  for (const r of bills) Object.assign(get(S(r._id)), { payable: r.v });
  return out;
}

/* ------------------------------------------------------------------ store */

/** Usable stock per item (scrap and quarantine stores left out). */
export async function stockByItem({ warehouse } = {}) {
  const { agg } = await import('./kit.js');
  const unusable = (await find('Warehouse', { type: { $in: ['SCRAP', 'QUARANTINE'] } }, { select: '_id', limit: 100 })).map((w) => w._id);
  const match = warehouse ? { warehouse: oid(warehouse) } : { warehouse: { $nin: unusable } };
  const rows = await agg('StockBalance', [{ $match: match }, { $group: { _id: '$item', q: { $sum: '$quantity' }, v: { $sum: { $ifNull: ['$valuation', { $multiply: ['$quantity', { $ifNull: ['$avgCost', 0] }] }] } }, last: { $max: '$lastMovementAt' } } }]);
  return new Map(rows.map((r) => [S(r._id), { qty: r2(r.q), value: r2(r.v), last: r.last }]));
}

const STOCK_TYPES = ['RAW', 'CONSUMABLE', 'SPARE'];
export const stock = entity({
  title: 'Stock', model: 'Item', perms: ['inventory.read', 'purchase.read', 'production.read'],
  select: 'sku name type category materialGroup reorderLevel reorderQty uom', populate: [{ path: 'materialGroup', select: 'name' }, { path: 'uom', select: 'code' }],
  search: ['sku', 'name', 'category'], sort: { sku: 1 }, base: { isActive: { $ne: false } },
  columns: [col('sku', 'Item code', 'text', { sort: 'sku' }), col('name', 'Item', 'text', { sort: 'name' }), col('group', 'Material group'), col('type', 'Type', 'status'), col('qty', 'On hand', 'qty'), col('uom', 'Unit'), col('reorder', 'Reorder level', 'qty'), col('value', 'Stock value', 'money'), col('last', 'Last movement', 'date')],
  views: {
    all: { title: 'Items in stock', match: async (ctx, p) => ({ _id: { $in: [...(await stockByItem({ warehouse: p.warehouse || ctx.filters.warehouse })).entries()].filter(([, s]) => s.qty > 0).map(([k]) => oid(k)).slice(0, 5000) } }) },
    low: { title: 'Items at or below their reorder level', hint: 'Raw material, consumables and spares with a reorder level; usable stores only.', match: async (ctx, p) => {
      const st = await stockByItem({ warehouse: p.warehouse || ctx.filters.warehouse });
      const items = await find('Item', { isActive: { $ne: false }, type: { $in: STOCK_TYPES }, reorderLevel: { $gt: 0 } }, { select: 'reorderLevel', limit: 20000 });
      return { _id: { $in: items.filter((i) => { const q = st.get(S(i._id))?.qty || 0; return q > 0 && q <= i.reorderLevel; }).map((i) => i._id) } };
    } },
    out: { title: 'Items out of stock', hint: 'Stocked items (a balance on record or a reorder level) with nothing usable on hand.', match: async (ctx, p) => {
      const st = await stockByItem({ warehouse: p.warehouse || ctx.filters.warehouse });
      const items = await find('Item', { isActive: { $ne: false }, type: { $in: STOCK_TYPES } }, { select: 'reorderLevel', limit: 20000 });
      return { _id: { $in: items.filter((i) => (st.has(S(i._id)) || i.reorderLevel > 0) && (st.get(S(i._id))?.qty || 0) <= 0).map((i) => i._id) } };
    } },
    nonMoving: { title: 'Items with stock and no movement for 90 days', match: async (ctx, p) => {
      const st = await stockByItem({ warehouse: p.warehouse || ctx.filters.warehouse }); const cut = ago(ctx, 90);
      return { _id: { $in: [...st.entries()].filter(([, s]) => s.qty > 0 && (!s.last || s.last < cut)).map(([k]) => oid(k)).slice(0, 5000) } };
    } },
    shortage: { title: 'Items short on open work orders', hint: 'Right now: what each open work order still needs against free stock and open requests, as on its material check.', match: async () => ({ _id: { $in: [...(await liveShort()).items.keys()].map(oid) } }) },
  },
  by: { material: (v) => ({ materialGroup: oid(v) }), type: (v) => ({ type: v }), item: (v) => ({ _id: oid(v) }), warehouse: () => ({}) },
  prepare: async (docs, ctx) => stockByItem({ warehouse: ctx.params?.warehouse || ctx.filters.warehouse }),
  row: (d, st) => { const s = st?.get(S(d._id)) || {}; return { sku: d.sku, name: d.name, group: nameOf(d.materialGroup) || d.category || null, type: d.type, qty: s.qty ?? 0, uom: d.uom?.code || null, reorder: d.reorderLevel || null, value: r2(s.value || 0), last: s.last || null, _link: `/inventory/balances?q=${encodeURIComponent(d.sku || d.name)}` }; },
});

export const stockLedger = entity({
  title: 'Stock movements', model: 'StockLedgerEntry', perms: ['inventory.read'],
  select: 'item warehouse direction quantity value movementType referenceType referenceNumber postedAt createdAt', populate: [{ path: 'item', select: 'sku name' }, { path: 'warehouse', select: 'code name' }],
  search: ['referenceNumber'], sort: { postedAt: -1 },
  columns: [col('at', 'Date', 'date', { sort: 'postedAt' }), col('item', 'Item'), col('store', 'Store'), col('type', 'Movement', 'status', { sort: 'movementType' }), col('dir', 'In / out', 'status'), col('qty', 'Quantity', 'qty', { sort: 'quantity' }), col('value', 'Value', 'money', { sort: 'value' }), col('ref', 'Reference')],
  views: {
    all: { title: 'Stock movements in the period', match: (ctx) => inPeriod(ctx, 'postedAt') },
    in: { title: 'Stock received in the period', match: (ctx) => ({ direction: 'IN', movementType: { $ne: 'OPENING' }, ...inPeriod(ctx, 'postedAt') }) },
    out: { title: 'Stock issued in the period', match: (ctx) => ({ direction: 'OUT', ...inPeriod(ctx, 'postedAt') }) },
  },
  by: { type: (v) => ({ movementType: v }), item: (v) => ({ item: oid(v) }), warehouse: (v) => ({ warehouse: oid(v) }), dir: (v) => ({ direction: v }) },
  row: (d) => ({ at: d.postedAt || d.createdAt, item: d.item ? `${d.item.sku ? `${d.item.sku} — ` : ''}${d.item.name}` : null, store: d.warehouse?.code || nameOf(d.warehouse), type: d.movementType, dir: d.direction, qty: r2(d.quantity), value: r2(Math.abs(d.value || 0)), ref: d.referenceNumber || null, _link: '/inventory/ledger' }),
});

export const storeRequisitions = entity({
  title: 'Store requisitions', model: 'StoreRequisition', perms: ['inventory.read', 'production.read'],
  select: 'number date mode workOrderNumber departmentName priority requiredBy status estimatedValue', search: ['number', 'workOrderNumber', 'departmentName'], sort: { date: -1 },
  columns: [col('number', 'Requisition', 'text', { sort: 'number' }), col('mode', 'For', 'status'), col('wo', 'Work order / department'), col('date', 'Date', 'date', { sort: 'date' }), col('required', 'Required by', 'date'), col('priority', 'Priority', 'status'), col('status', 'Status', 'status'), col('value', 'Value', 'money')],
  views: {
    all: { title: 'Store requisitions in the period', match: (ctx) => inPeriod(ctx, 'date') },
    toIssue: { title: 'Store requisitions waiting to be issued', match: () => ({ status: { $in: ['PENDING_APPROVAL', 'APPROVED', 'PARTIAL', 'RELEASED'] } }) },
  },
  by: { status: (v) => ({ status: v }) },
  row: (d) => ({ number: d.number, mode: d.mode, wo: d.workOrderNumber || d.departmentName || null, date: d.date, required: d.requiredBy, priority: d.priority || 'NORMAL', status: d.status, value: r2(d.estimatedValue), _link: `/inventory/requisitions/${d._id}` }),
});

/* ------------------------------------------------------------------ production */

/**
 * Where a work order is on the plant's production flow. The ERP records the WO stage and each
 * routing operation; the flow step comes from the stage, and on the floor from the name of the
 * first operation not yet done (core cutting, winding, assembly, oil filling / vacuum, testing,
 * painting, packing). The mapping is by keyword and is shown on the dashboard.
 */
export const FLOW_STEPS = [
  { key: 'MATERIAL', label: 'Material' },
  { key: 'CORE_CUTTING', label: 'Core cutting' },
  { key: 'WINDING', label: 'Winding' },
  { key: 'ASSEMBLY', label: 'Assembly' },
  { key: 'OIL_VACUUM', label: 'Oil filling / vacuum' },
  { key: 'TESTING', label: 'Testing' },
  { key: 'PAINTING', label: 'Painting' },
  { key: 'PACKING', label: 'Packing' },
  { key: 'DISPATCH', label: 'Dispatch' },
];
const OP_RULES = [
  [/\boil\b|vacuum|filling|drying|impregnat/i, 'OIL_VACUUM'],
  [/test|inspect/i, 'TESTING'],
  [/paint|powder|coat|primer/i, 'PAINTING'],
  [/pack/i, 'PACKING'],
  [/core cut|cutting|cut sheet|cut /i, 'CORE_CUTTING'],
  [/wind|coil(?! assembl)/i, 'WINDING'],
  [/assembl|core and coil|tank|fabricat|weld|frame|machin|form|bend|wiring|busbar/i, 'ASSEMBLY'],
];
export function opStep(name) {
  for (const [rx, key] of OP_RULES) if (rx.test(String(name || ''))) return key;
  return 'ASSEMBLY';
}
/** null for work orders not yet on the production flow (engineering, not released). */
export function flowStep(wo) {
  const st = wo.productionStage;
  if (['MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY', 'READY_FOR_PRODUCTION'].includes(st)) return st === 'READY_FOR_PRODUCTION' && !wo.releasedToProductionAt ? null : 'MATERIAL';
  if (st === 'IN_PRODUCTION') {
    const ops = wo.operations || [];
    /* No routing on the work order: on the floor, step not recorded — counted under assembly. */
    if (!ops.length) return 'ASSEMBLY';
    const next = ops.filter((o) => o.status !== 'DONE' && o.status !== 'SKIPPED').sort((a, b) => (a.seq || 0) - (b.seq || 0))[0];
    return next ? opStep(next.name) : 'TESTING';
  }
  if (st === 'COMPLETED' || st === 'INSPECTION') return 'TESTING';
  if (st === 'QC_PASSED' || st === 'INVOICING') return 'DISPATCH';
  return null;
}

const woLink = (ctx, d) => (ctx.has('production.read', 'inventory.read') ? `/workflow/work-orders/${d._id}` : (d.salesOrder ? `/o2c/orders/${S(d.salesOrder)}` : '/workflow/work-orders'));
export const workOrders = entity({
  title: 'Work orders', model: 'WorkOrder', perms: ['production.read', 'inventory.read', 'quality.read', 'design.read', 'sales.read'], allowNone: ['workCenter'],
  select: 'number item salesOrder salesOrderNumber customer quantity producedQty productionStage status plannedStart plannedEnd requiredBy planWorkCenter priority releasedToProductionAt materialStatus operations.name operations.status operations.seq',
  populate: [{ path: 'item', select: 'sku name' }, { path: 'customer', select: 'name' }, { path: 'planWorkCenter', select: 'code name' }],
  search: ['number', 'salesOrderNumber'], sort: { plannedEnd: 1, requiredBy: 1 },
  columns: [col('number', 'Work order', 'text', { sort: 'number' }), col('product', 'Product'), col('so', 'Sales order'), col('party', 'Customer'), col('qty', 'Qty', 'qty'), col('done', 'Produced', 'qty'), col('stage', 'Stage', 'status', { sort: 'productionStage' }),
    col('step', 'Flow step'), col('plannedEnd', 'Planned finish', 'date', { sort: 'plannedEnd' }), col('required', 'Required by', 'date', { sort: 'requiredBy' }), col('late', 'Days late', 'days'), col('wc', 'Work centre')],
  views: {
    all: { title: 'Open work orders', match: () => OPEN_WO },
    started: { title: 'Work orders created in the period', match: (ctx) => ({ status: { $ne: 'CANCELLED' }, ...inPeriod(ctx, 'createdAt') }) },
    wip: { title: 'Work orders on the floor', hint: 'Moved to production: material check to final inspection.', match: () => ({ ...OPEN_WO, productionStage: { $in: ['MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY', 'IN_PRODUCTION', 'COMPLETED', 'INSPECTION'] } }) },
    floor: { title: 'Work orders in production', hint: 'Material check to the end of the floor; not yet built.', match: () => ({ ...OPEN_WO, productionStage: { $in: ['MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY', 'IN_PRODUCTION'] } }) },
    engineering: { title: 'Work orders in engineering', match: () => ({ ...OPEN_WO, productionStage: { $in: ['ORDER_RECEIVED', 'ENGINEERING', 'READY_FOR_PRODUCTION'] } }) },
    delayed: { title: 'Work orders past their planned finish or required-by date', hint: 'Not yet built; planned finish (else required-by) before today.', match: (ctx) => ({ ...OPEN_WO, productionStage: { $nin: ['CANCELLED', ...BUILT] }, $or: [{ plannedEnd: { $lt: ctx.period.today } }, { plannedEnd: null, requiredBy: { $lt: ctx.period.today } }] }) },
    shortage: { title: 'Work orders short of material', hint: 'Right now, as on each work order\'s material check — whether or not the store has run it yet.', match: async () => ({ ...OPEN_WO, _id: { $in: (await liveShort()).workOrderIds } }) },
    unplanned: { title: 'Released work orders with no plan', hint: 'No planned start or finish date.', match: () => ({ ...OPEN_WO, productionStage: { $nin: ['CANCELLED', ...BUILT, 'ORDER_RECEIVED', 'ENGINEERING'] }, plannedStart: null }) },
    planned: { title: 'Work orders planned to finish in the period', match: (ctx) => ({ status: { $ne: 'CANCELLED' }, $or: [inPeriod(ctx, 'plannedEnd'), { plannedEnd: null, ...inPeriod(ctx, 'requiredBy') }] }) },
    completed: { title: 'Work orders built in the period', hint: 'Reached completed or later, by the date production finished (else last update).', match: (ctx) => ({ productionStage: { $in: BUILT }, $or: [inPeriod(ctx, 'actualEnd'), { actualEnd: null, ...inPeriod(ctx, 'updatedAt') }] }) },
    testing: { title: 'Work orders waiting for final testing', match: () => ({ ...OPEN_WO, productionStage: { $in: ['COMPLETED', 'INSPECTION'] } }) },
    ready: { title: 'Work orders QC passed, to dispatch', match: () => ({ ...OPEN_WO, productionStage: { $in: ['QC_PASSED', 'INVOICING'] } }) },
    slipping: { title: 'Planned start passed, not yet in production', hint: 'Planned start before today; still in engineering or the material check.', match: (ctx) => ({ ...OPEN_WO, productionStage: { $in: ['ORDER_RECEIVED', 'ENGINEERING', 'READY_FOR_PRODUCTION', 'MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY'] }, plannedStart: { $lt: ctx.period.today } }) },
    startSoon: { title: 'Planned to start within 7 days', match: (ctx) => ({ ...OPEN_WO, productionStage: { $nin: ['CANCELLED', ...BUILT] }, plannedStart: { $gte: ctx.period.today, $lt: ahead(ctx, 7) } }) },
    dueSoon: { title: 'Required within 14 days, not yet built', match: (ctx) => ({ ...OPEN_WO, productionStage: { $nin: ['CANCELLED', ...BUILT] }, $or: [{ plannedEnd: { $gte: ctx.period.today, $lt: ahead(ctx, 14) } }, { plannedEnd: null, requiredBy: { $gte: ctx.period.today, $lt: ahead(ctx, 14) } }] }) },
    released: { title: 'Work orders released to production in the period', match: (ctx) => ({ status: { $ne: 'CANCELLED' }, ...inPeriod(ctx, 'releasedToProductionAt') }) },
    bomPending: { title: 'Work orders waiting for an approved BOM', match: () => ({ ...OPEN_WO, productionStage: { $in: ['ORDER_RECEIVED', 'ENGINEERING', 'READY_FOR_PRODUCTION'] }, bomApprovedAt: null }) },
    designPending: { title: 'Work orders waiting for an approved design', match: () => ({ ...OPEN_WO, productionStage: { $in: ['ORDER_RECEIVED', 'ENGINEERING', 'READY_FOR_PRODUCTION'] }, designApprovalRequired: { $ne: false }, designApprovedAt: null }) },
  },
  by: {
    stage: (v) => ({ productionStage: v }),
    status: (v) => ({ productionStage: v }),
    step: async (v, ctx) => {
      if (!FLOW_STEPS.some((s) => s.key === v)) throw badRequest('step is not valid.');
      const wos = await find('WorkOrder', { ...OPEN_WO }, { select: 'productionStage releasedToProductionAt operations.name operations.status operations.seq', limit: 5000 });
      return { _id: { $in: wos.filter((w) => flowStep(w) === v).map((w) => w._id) } };
    },
    workCenter: (v) => (v === 'NONE' ? { planWorkCenter: null } : { planWorkCenter: oid(v) }),
    customer: (v) => ({ customer: oid(v) }),
    item: (v) => ({ item: oid(v) }),
    salesOrder: (v) => ({ salesOrder: oid(v) }),
  },
  row: (d, x, ctx) => {
    const due = d.plannedEnd || d.requiredBy;
    const built = BUILT.includes(d.productionStage);
    const step = flowStep(d);
    return { number: d.number, product: d.item ? `${d.item.sku ? `${d.item.sku} — ` : ''}${d.item.name}` : null, so: d.salesOrderNumber || null, party: nameOf(d.customer), qty: r2(d.quantity), done: r2(d.producedQty),
      stage: d.productionStage, step: step ? FLOW_STEPS.find((s) => s.key === step).label : null, plannedEnd: d.plannedEnd, required: d.requiredBy,
      late: !built && due && dayNo(due) < dayNo(ctx.period.now) ? lateDays(due, ctx) : null, wc: d.planWorkCenter?.code || nameOf(d.planWorkCenter), _link: woLink(ctx, d) };
  },
});

export const productionEntries = entity({
  title: 'Production bookings', model: 'ProductionEntry', perms: ['production.read'],
  select: 'number workOrder operationSeq date okQty scrapQty reworkQty downtimeMinutes downtimeReason machine runMinutes status', populate: [{ path: 'workOrder', select: 'number' }, { path: 'machine', select: 'code name' }],
  search: ['number'], sort: { date: -1 }, base: { status: 'POSTED' },
  columns: [col('number', 'Booking', 'text', { sort: 'number' }), col('wo', 'Work order'), col('date', 'Date', 'date', { sort: 'date' }), col('op', 'Operation'), col('ok', 'Good qty', 'qty', { sort: 'okQty' }), col('scrap', 'Scrap', 'qty'), col('rework', 'Rework', 'qty'), col('run', 'Run (min)', 'count'), col('down', 'Downtime (min)', 'count', { sort: 'downtimeMinutes' }), col('machine', 'Machine')],
  views: {
    all: { title: 'Production booked in the period', match: (ctx) => inPeriod(ctx, 'date') },
    downtime: { title: 'Bookings with downtime in the period', match: (ctx) => ({ downtimeMinutes: { $gt: 0 }, ...inPeriod(ctx, 'date') }) },
  },
  by: { machine: (v) => ({ machine: oid(v) }) },
  row: (d) => ({ number: d.number, wo: d.workOrder?.number || null, date: d.date, op: d.operationSeq != null ? `Op ${d.operationSeq}` : 'Final', ok: r2(d.okQty), scrap: r2(d.scrapQty), rework: r2(d.reworkQty), run: d.runMinutes || null, down: d.downtimeMinutes || null, machine: d.machine?.code || null, _link: d.workOrder ? `/production/work-orders/${d.workOrder._id}` : '/production/entries' }),
});

/* ------------------------------------------------------------------ engineering */

export const boms = entity({
  title: 'Bills of material', model: 'Bom', perms: ['production.read', 'design.read'],
  select: 'number code item version kind status salesOrderNumber customerName createdAt approval.approvedAt', populate: [{ path: 'item', select: 'sku name' }],
  search: ['number', 'code', 'salesOrderNumber', 'customerName'], sort: { createdAt: -1 },
  columns: [col('code', 'BOM', 'text', { sort: 'code' }), col('version', 'Version'), col('product', 'Product'), col('so', 'Sales order'), col('party', 'Customer'), col('status', 'Status', 'status', { sort: 'status' }), col('created', 'Created', 'date', { sort: 'createdAt' }), col('approved', 'Approved', 'date')],
  views: {
    all: { title: 'BOMs created in the period', match: (ctx) => inPeriod(ctx, 'createdAt') },
    pending: { title: 'BOMs waiting for approval', match: () => ({ status: 'PENDING_APPROVAL' }) },
    draft: { title: 'BOMs in draft', match: () => ({ status: 'DRAFT' }) },
    approved: { title: 'BOMs approved in the period', match: (ctx) => ({ status: 'APPROVED', ...inPeriod(ctx, 'approval.approvedAt') }) },
  },
  by: { status: (v) => ({ status: v }), item: (v) => ({ item: oid(v) }) },
  row: (d) => ({ code: d.code || d.number, version: d.version, product: d.item ? `${d.item.sku ? `${d.item.sku} — ` : ''}${d.item.name}` : null, so: d.salesOrderNumber || null, party: d.customerName || null, status: d.status, created: d.createdAt, approved: d.approval?.approvedAt || null, _link: `/production/boms/${d._id}` }),
});

export const designRevisions = entity({
  title: 'Design revisions', model: 'DesignRevision', perms: ['design.read', 'production.read'],
  select: 'package revisionNo status changeReason createdAt approval.approvedAt', populate: [{ path: 'package', select: 'code title salesOrderNumber customerName' }],
  search: ['revisionNo', 'changeReason'], sort: { createdAt: -1 },
  columns: [col('pkg', 'Design package'), col('rev', 'Revision'), col('so', 'Sales order'), col('party', 'Customer'), col('reason', 'Change'), col('status', 'Status', 'status', { sort: 'status' }), col('created', 'Created', 'date', { sort: 'createdAt' })],
  views: {
    all: { title: 'Design revisions in the period', match: (ctx) => inPeriod(ctx, 'createdAt') },
    pending: { title: 'Design revisions waiting for approval', match: () => ({ status: 'PENDING_APPROVAL' }) },
    draft: { title: 'Design revisions in draft', match: () => ({ status: { $in: ['DRAFT', 'CHANGES_REQUESTED'] } }) },
    approved: { title: 'Design revisions approved in the period', match: (ctx) => ({ status: 'APPROVED', ...inPeriod(ctx, 'approval.approvedAt') }) },
  },
  by: { status: (v) => ({ status: v }) },
  row: (d) => ({ pkg: d.package ? `${d.package.code || ''} ${d.package.title || ''}`.trim() : null, rev: d.revisionNo, so: d.package?.salesOrderNumber || null, party: d.package?.customerName || null, reason: d.changeReason || null, status: d.status, created: d.createdAt, _link: d.package ? `/design/packages/${d.package._id}` : '/design/packages' }),
});

export const costingRequests = entity({
  title: 'Costing requests', model: 'CostingRequest', perms: ['costing.read', 'design.read', 'sales.read'],
  select: 'number status priority productName customerName quantity requiredBy requestedByName assignedToName createdAt targetPrice', search: ['number', 'productName', 'customerName'], sort: { createdAt: -1 },
  columns: [col('number', 'Request', 'text', { sort: 'number' }), col('product', 'Product'), col('party', 'Customer'), col('qty', 'Qty', 'qty'), col('required', 'Required by', 'date', { sort: 'requiredBy' }), col('priority', 'Priority', 'status'), col('status', 'Status', 'status', { sort: 'status' }), col('by', 'Requested by'), col('to', 'With')],
  views: {
    all: { title: 'Costing requests in the period', match: (ctx) => inPeriod(ctx, 'createdAt') },
    open: { title: 'Open costing requests', match: () => ({ status: { $in: ['SUBMITTED', 'IN_PROGRESS', 'REVISION_REQUESTED'] } }) },
    overdue: { title: 'Costing requests past their required-by date', match: (ctx) => ({ status: { $in: ['SUBMITTED', 'IN_PROGRESS', 'REVISION_REQUESTED'] }, requiredBy: { $lt: ctx.period.today } }) },
  },
  by: { status: (v) => ({ status: v }), customer: (v) => ({ customer: oid(v) }) },
  row: (d) => ({ number: d.number, product: d.productName, party: d.customerName, qty: d.quantity, required: d.requiredBy, priority: d.priority, status: d.status, by: d.requestedByName, to: d.assignedToName || null, _link: `/costing/requests/${d._id}` }),
});

export const costCloses = entity({
  title: 'Work order cost closes', model: 'WoCostClose', perms: ['costing.read', 'design.read', 'accounts.read', 'production.read'],
  select: 'workOrder woNumber version status submittedByName submittedAt decidedAt', search: ['woNumber'], sort: { submittedAt: -1 },
  columns: [col('wo', 'Work order'), col('version', 'Version'), col('status', 'Status', 'status'), col('by', 'Submitted by'), col('at', 'Submitted', 'date', { sort: 'submittedAt' }), col('decided', 'Decided', 'date')],
  views: { all: { title: 'Cost closes in the period', match: (ctx) => inPeriod(ctx, 'submittedAt') }, pending: { title: 'Cost closes waiting for a decision', match: () => ({ status: 'SUBMITTED' }) } },
  by: {},
  row: (d) => ({ wo: d.woNumber, version: d.version, status: d.status, by: d.submittedByName, at: d.submittedAt, decided: d.decidedAt || null, _link: `/costing/work-orders/${d.workOrder}` }),
});

export const woBomChanges = entity({
  title: 'BOM change requests on work orders', model: 'WoBomChange', perms: ['production.read', 'design.read'],
  select: 'workOrder woNumber status source reason proposedByName createdAt decidedAt', search: ['woNumber', 'reason'], sort: { createdAt: -1 },
  columns: [col('wo', 'Work order'), col('source', 'Source', 'status'), col('reason', 'Reason'), col('by', 'Proposed by'), col('at', 'Proposed', 'date', { sort: 'createdAt' }), col('status', 'Status', 'status')],
  views: { all: { title: 'BOM changes proposed in the period', match: (ctx) => inPeriod(ctx, 'createdAt') }, pending: { title: 'BOM changes waiting for a decision', match: () => ({ status: 'PROPOSED' }) } },
  by: {},
  row: (d) => ({ wo: d.woNumber, source: d.source, reason: d.reason, by: d.proposedByName, at: d.createdAt, status: d.status, _link: `/workflow/work-orders/${d.workOrder}` }),
});

export const lifecycles = entity({
  title: 'Orders on the order-to-cash workflow', model: 'OrderLifecycle', perms: ['sales.read', 'production.read', 'design.read', 'accounts.read', 'dispatch.read', 'costing.read'],
  select: 'salesOrder soNumber customer current.code current.name current.department current.since costing.status', populate: [{ path: 'customer', select: 'name' }],
  search: ['soNumber', 'current.name'], sort: { 'current.since': 1 },
  columns: [col('so', 'Sales order', 'text', { sort: 'soNumber' }), col('party', 'Customer'), col('step', 'Current step'), col('dept', 'With'), col('since', 'Since', 'date', { sort: 'current.since' }), col('days', 'Days at step', 'days')],
  views: {
    all: { title: 'Orders on the workflow' },
    design: { title: 'Orders at a Design step', match: () => ({ 'current.department': /design/i }) },
    stuck: { title: 'Orders at the same step for over 7 days', match: (ctx) => ({ 'current.since': { $lt: ago(ctx, 7) }, 'closure.status': { $ne: 'CLOSED' } }) },
  },
  by: { code: (v) => ({ 'current.code': v }), dept: (v) => ({ 'current.department': v }), customer: (v) => ({ customer: oid(v) }) },
  row: (d, x, ctx) => ({ so: d.soNumber, party: nameOf(d.customer), step: d.current?.code ? `${d.current.code} ${d.current.name || ''}`.trim() : null, dept: d.current?.department || null, since: d.current?.since || null, days: d.current?.since ? lateDays(d.current.since, ctx) : null, _link: `/o2c/orders/${d.salesOrder}` }),
});

/* ------------------------------------------------------------------ quality */

export const inspections = entity({
  title: 'Inspections', model: 'Inspection', perms: ['quality.read', 'production.read'],
  select: 'number stage referenceType referenceNumber operationName item date inspectedQty acceptedQty rejectedQty reworkQty verdict status', populate: [{ path: 'item', select: 'sku name' }],
  search: ['number', 'referenceNumber', 'operationName'], sort: { date: -1 },
  columns: [col('number', 'Inspection', 'text', { sort: 'number' }), col('stage', 'Stage', 'status', { sort: 'stage' }), col('ref', 'For'), col('item', 'Item'), col('date', 'Date', 'date', { sort: 'date' }), col('inspected', 'Inspected', 'qty'), col('accepted', 'Accepted', 'qty'), col('rejected', 'Rejected', 'qty'), col('rework', 'Rework', 'qty'), col('verdict', 'Verdict', 'status'), col('status', 'Status', 'status')],
  views: {
    all: { title: 'Inspections in the period', match: (ctx) => inPeriod(ctx, 'date') },
    recorded: { title: 'Inspections recorded in the period', match: (ctx) => ({ status: 'POSTED', ...inPeriod(ctx, 'date') }) },
    pending: { title: 'Inspections not yet recorded', match: () => ({ status: { $nin: ['POSTED', 'CANCELLED'] } }) },
    failed: { title: 'Inspections failed or partly failed in the period', match: (ctx) => ({ verdict: { $in: ['FAIL', 'PARTIAL'] }, ...inPeriod(ctx, 'date') }) },
  },
  by: { stage: (v) => ({ stage: v }), verdict: (v) => ({ verdict: v }), item: (v) => ({ item: oid(v) }) },
  row: (d) => ({ number: d.number, stage: d.stage, ref: [d.referenceNumber, d.operationName].filter(Boolean).join(' · ') || null, item: d.item ? `${d.item.sku ? `${d.item.sku} — ` : ''}${d.item.name}` : null, date: d.date, inspected: r2(d.inspectedQty), accepted: r2(d.acceptedQty), rejected: r2(d.rejectedQty), rework: r2(d.reworkQty), verdict: d.verdict || 'PENDING', status: d.status || 'DRAFT', _link: `/quality/inspections/${d._id}` }),
});

export const ncrs = entity({
  title: 'Non-conformance reports', model: 'Ncr', perms: ['quality.read', 'production.read', 'purchase.read'],
  select: 'number severity defect item supplier workOrder quantity disposition rootCause correctiveAction preventiveAction dueDate closedAt status createdAt', populate: [{ path: 'item', select: 'sku name' }, { path: 'supplier', select: 'name' }, { path: 'workOrder', select: 'number' }],
  search: ['number', 'defect'], sort: { createdAt: -1 },
  columns: [col('number', 'NCR', 'text', { sort: 'number' }), col('severity', 'Severity', 'status', { sort: 'severity' }), col('defect', 'Defect'), col('source', 'Vendor / work order'), col('qty', 'Qty', 'qty'), col('disposition', 'Disposition', 'status'), col('capa', 'CAPA', 'status'), col('due', 'Due', 'date', { sort: 'dueDate' }), col('status', 'Status', 'status')],
  views: {
    all: { title: 'NCRs raised in the period', match: (ctx) => inPeriod(ctx, 'createdAt') },
    open: { title: 'Open NCRs', match: () => OPEN_NCR },
    overdue: { title: 'Open NCRs past their due date', match: (ctx) => ({ ...OPEN_NCR, dueDate: { $lt: ctx.period.today } }) },
    capaOpen: { title: 'Open NCRs without corrective and preventive action', hint: 'CAPA is recorded on the NCR: corrective and preventive action.', match: () => ({ ...OPEN_NCR, $or: [{ correctiveAction: { $in: [null, ''] } }, { preventiveAction: { $in: [null, ''] } }] }) },
    supplier: { title: 'Supplier NCRs in the period', match: (ctx) => ({ supplier: { $ne: null }, ...inPeriod(ctx, 'createdAt') }) },
    critical: { title: 'Open critical NCRs', match: () => ({ ...OPEN_NCR, severity: 'CRITICAL' }) },
  },
  by: { severity: (v) => ({ severity: v }), supplier: (v) => ({ supplier: oid(v) }), item: (v) => ({ item: oid(v) }), status: (v) => ({ status: v }) },
  row: (d) => ({ number: d.number, severity: d.severity, defect: d.defect, source: nameOf(d.supplier) || d.workOrder?.number || null, qty: r2(d.quantity), disposition: d.disposition || 'PENDING',
    capa: d.correctiveAction && d.preventiveAction ? 'RECORDED' : (d.correctiveAction || d.preventiveAction ? 'PARTIAL' : 'MISSING'), due: d.dueDate, status: d.status, _link: '/quality/ncrs' }),
});

export const reworks = entity({
  title: 'Rework orders', model: 'ReworkOrder', perms: ['quality.read', 'production.read'],
  select: 'number woNumber item stage operationName round quantity status createdAt closedAt', populate: [{ path: 'item', select: 'sku name' }],
  search: ['number', 'woNumber', 'operationName'], sort: { createdAt: -1 },
  columns: [col('number', 'Rework', 'text', { sort: 'number' }), col('wo', 'Work order'), col('stage', 'Stage', 'status'), col('op', 'Operation'), col('round', 'Round', 'count'), col('qty', 'Qty', 'qty'), col('status', 'Status', 'status', { sort: 'status' }), col('created', 'Opened', 'date', { sort: 'createdAt' })],
  views: { all: { title: 'Rework opened in the period', match: (ctx) => inPeriod(ctx, 'createdAt') }, open: { title: 'Open rework', match: () => ({ status: { $in: OPEN_RW } }) } },
  by: { status: (v) => ({ status: v }) },
  row: (d) => ({ number: d.number, wo: d.woNumber, stage: d.stage, op: d.operationName || null, round: d.round || 1, qty: r2(d.quantity), status: d.status, created: d.createdAt, _link: '/quality/rework' }),
});

/* ------------------------------------------------------------------ dispatch */

/** Where a shipment is on the dispatch flow. */
export const DISPATCH_STEPS = [
  { key: 'PACKING', label: 'Packing', match: { status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] }, 'packing.at': null } },
  { key: 'CLEARANCE', label: 'Clearance', match: { status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] }, 'packing.at': { $ne: null }, 'clearance.at': null } },
  { key: 'CHALLAN', label: 'Challan', match: { status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] }, 'clearance.at': { $ne: null } } },
  { key: 'INVOICE', label: 'Invoice / e-way bill', match: { status: { $in: ['POSTED', 'COMPLETED'] }, salesInvoice: null } },
  { key: 'GATE_OUT', label: 'Gate-out', match: { status: { $in: ['POSTED', 'COMPLETED'] }, salesInvoice: { $ne: null }, 'gateOut.at': null, transitStatus: { $in: ['NOT_STARTED', null] } } },
  { key: 'IN_TRANSIT', label: 'In transit', match: { status: { $in: ['POSTED', 'COMPLETED'] }, transitStatus: { $in: ['IN_TRANSIT', 'DELAYED', 'AT_DESTINATION'] } } },
  { key: 'DELIVERED', label: 'Delivered (POD)', match: { status: { $in: ['POSTED', 'COMPLETED'] }, transitStatus: 'DELIVERED' } },
];
export const shipments = entity({
  title: 'Shipments', model: 'Shipment', perms: ['dispatch.read', 'sales.read', 'accounts.read'],
  select: 'number salesOrder salesOrderNumber customer plannedDate dispatchedAt deliveredAt transporter vehicleNumber challanNumber salesInvoiceNumber status transitStatus packing.at clearance.at gateOut.at',
  populate: [{ path: 'customer', select: 'name' }], search: ['number', 'salesOrderNumber', 'challanNumber', 'vehicleNumber', 'lrNumber'], sort: { createdAt: -1 }, base: { status: { $ne: 'CANCELLED' } },
  columns: [col('number', 'Shipment', 'text', { sort: 'number' }), col('so', 'Sales order'), col('party', 'Customer'), col('planned', 'Planned', 'date', { sort: 'plannedDate' }), col('dispatched', 'Dispatched', 'date', { sort: 'dispatchedAt' }),
    col('vehicle', 'Vehicle / transporter'), col('challan', 'Challan'), col('invoice', 'Invoice'), col('status', 'Status', 'status'), col('transit', 'Transit', 'status')],
  views: {
    all: { title: 'Shipments dispatched in the period', match: (ctx) => ({ status: { $in: ['POSTED', 'COMPLETED'] }, ...inPeriod(ctx, 'dispatchedAt') }) },
    planned: { title: 'Shipments planned, not yet dispatched', match: () => ({ status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] } }) },
    late: { title: 'Planned shipments past their planned date', match: (ctx) => ({ status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] }, plannedDate: { $lt: ctx.period.today } }) },
    today: { title: 'Shipments that left today', match: (ctx) => ({ status: { $in: ['POSTED', 'COMPLETED'] }, $or: [{ 'gateOut.at': { $gte: ctx.period.today, $lt: ctx.period.tomorrow } }, { 'gateOut.at': null, dispatchedAt: { $gte: ctx.period.today, $lt: ctx.period.tomorrow } }] }) },
    delivered: { title: 'Shipments delivered in the period', match: (ctx) => ({ transitStatus: 'DELIVERED', $or: [inPeriod(ctx, 'deliveredAt'), { deliveredAt: null, ...inPeriod(ctx, 'dispatchedAt') }] }) },
    transitDelayed: { title: 'Shipments delayed in transit', match: () => ({ transitStatus: 'DELAYED' }) },
  },
  by: {
    step: (v) => { const s = DISPATCH_STEPS.find((x) => x.key === v); if (!s) throw badRequest('step is not valid.'); return s.match; },
    transit: (v) => ({ transitStatus: v }), customer: (v) => ({ customer: oid(v) }), salesOrder: (v) => ({ salesOrder: oid(v) }),
  },
  row: (d) => ({ number: d.number, so: d.salesOrderNumber || null, party: nameOf(d.customer), planned: d.plannedDate, dispatched: d.dispatchedAt, vehicle: [d.vehicleNumber, d.transporter].filter(Boolean).join(' · ') || null,
    challan: d.challanNumber || null, invoice: d.salesInvoiceNumber || null, status: d.status, transit: d.transitStatus || 'NOT_STARTED', _link: `/dispatch/desk/shipments/${d._id}` }),
});

export const gatePasses = entity({
  title: 'Gate passes', model: 'GatePass', perms: ['inventory.read', 'gate.read', 'sales.read', 'maintenance.read'],
  select: 'number type reason party.name date expectedReturnDate returnStatus totalValue status', search: ['number', 'party.name'], sort: { date: -1 },
  columns: [col('number', 'Gate pass', 'text', { sort: 'number' }), col('type', 'Type', 'status'), col('reason', 'Reason', 'status'), col('party', 'Party'), col('date', 'Date', 'date', { sort: 'date' }), col('expected', 'Return due', 'date', { sort: 'expectedReturnDate' }), col('ret', 'Return', 'status'), col('value', 'Value', 'money')],
  views: {
    all: { title: 'Gate passes in the period', match: (ctx) => inPeriod(ctx, 'date') },
    open: { title: 'Returnable material still out', match: () => ({ type: 'RGP', returnStatus: { $in: ['PENDING', 'PARTIAL'] }, status: { $ne: 'CANCELLED' } }) },
    overdue: { title: 'Returnable material overdue', match: (ctx) => ({ type: 'RGP', returnStatus: { $in: ['PENDING', 'PARTIAL'] }, status: { $ne: 'CANCELLED' }, expectedReturnDate: { $lt: ctx.period.today } }) },
    service: { title: 'Service gate passes (warranty, replacement, repair)', match: (ctx) => ({ reason: { $in: SERVICE_REASONS }, ...inPeriod(ctx, 'date') }) },
    serviceOpen: { title: 'Open service jobs (warranty, replacement, repair)', match: () => ({ reason: { $in: SERVICE_REASONS }, returnStatus: { $in: ['PENDING', 'PARTIAL'] }, status: { $ne: 'CANCELLED' } }) },
  },
  by: { reason: (v) => ({ reason: v }), ret: (v) => ({ returnStatus: v }), customer: (v) => ({ 'party.customer': oid(v) }), supplier: (v) => ({ 'party.supplier': oid(v) }) },
  row: (d) => ({ number: d.number, type: d.type, reason: d.reason, party: d.party?.name || null, date: d.date, expected: d.expectedReturnDate || null, ret: d.returnStatus, value: r2(d.totalValue), _link: '/inventory/gate-passes' }),
});

export const salesReturns = entity({
  title: 'Sales returns', model: 'SalesReturn', perms: ['sales.read', 'inventory.read', 'quality.read'],
  select: 'number customer invoice date status', populate: [{ path: 'customer', select: 'name' }, { path: 'invoice', select: 'number' }], search: ['number'], sort: { date: -1 },
  columns: [col('number', 'Return', 'text', { sort: 'number' }), col('party', 'Customer'), col('invoice', 'Invoice'), col('date', 'Date', 'date', { sort: 'date' }), col('status', 'Status', 'status')],
  views: { all: { title: 'Sales returns in the period', match: (ctx) => inPeriod(ctx, 'date') }, open: { title: 'Sales returns not yet posted', match: () => ({ status: { $nin: ['POSTED', 'CANCELLED', 'CLOSED'] } }) } },
  by: { customer: (v) => ({ customer: oid(v) }) },
  row: (d) => ({ number: d.number, party: nameOf(d.customer), invoice: d.invoice?.number || null, date: d.date, status: d.status, _link: '/accounts/sales-invoices' }),
});

export const creditNotes = entity({
  title: 'Credit and debit notes', model: 'CreditNote', perms: ['sales.read', 'accounts.read'],
  select: 'number type customer invoice date reason grandTotal status', populate: [{ path: 'customer', select: 'name' }, { path: 'invoice', select: 'number' }], search: ['number', 'reason'], sort: { date: -1 },
  columns: [col('number', 'Note', 'text', { sort: 'number' }), col('type', 'Type', 'status'), col('party', 'Customer'), col('invoice', 'Invoice'), col('date', 'Date', 'date', { sort: 'date' }), col('reason', 'Reason'), col('total', 'Amount', 'money'), col('status', 'Status', 'status')],
  views: { all: { title: 'Credit and debit notes in the period', match: (ctx) => inPeriod(ctx, 'date') } },
  by: { customer: (v) => ({ customer: oid(v) }), type: (v) => ({ type: v }) },
  row: (d) => ({ number: d.number, type: d.type, party: nameOf(d.customer), invoice: d.invoice?.number || null, date: d.date, reason: d.reason || null, total: r2(d.grandTotal), status: d.status, _link: '/accounts/sales-invoices' }),
});

/* ------------------------------------------------------------------ finance */

export const journals = entity({
  title: 'Journal entries', model: 'JournalEntry', perms: ['accounts.read'],
  select: 'number date type narration referenceType referenceNumber totalDebit status lines.account lines.debit lines.credit', search: ['number', 'narration', 'referenceNumber'], sort: { date: -1 }, base: { status: 'POSTED' },
  columns: [col('number', 'Entry', 'text', { sort: 'number' }), col('date', 'Date', 'date', { sort: 'date' }), col('type', 'Type', 'status', { sort: 'type' }), col('narration', 'Narration'), col('ref', 'Reference'), col('amount', 'Amount', 'money', { sort: 'totalDebit' })],
  views: { all: { title: 'Journal entries posted in the period', match: (ctx) => inPeriod(ctx, 'date') } },
  by: {
    type: (v) => ({ type: v }), account: (v) => ({ 'lines.account': oid(v) }),
    kind: async (v) => { if (!['INCOME', 'EXPENSE', 'ASSET', 'LIABILITY', 'EQUITY'].includes(v)) throw badRequest('kind is not valid.'); return { 'lines.account': { $in: await M('Account').distinct('_id', { type: v }) } }; },
  },
  /* With an account (or kind of account) chosen, the amount shown is that account's share of the entry. */
  prepare: async (docs, ctx) => {
    const p = ctx.params || {};
    if (p.account) return new Set([String(p.account)]);
    if (p.kind) return new Set((await M('Account').distinct('_id', { type: p.kind })).map(String));
    return null;
  },
  row: (d, only) => {
    const lines = only ? (d.lines || []).filter((l) => only.has(S(l.account))) : null;
    const amount = lines ? Math.abs(lines.reduce((t, l) => t + Number(l.debit || 0) - Number(l.credit || 0), 0)) : d.totalDebit;
    return { number: d.number, date: d.date, type: d.type, narration: d.narration || null, ref: d.referenceNumber || null, amount: r2(amount), _link: '/accounts/journals' };
  },
});

export const accounts = entity({
  title: 'Ledger accounts', model: 'Account', perms: ['accounts.read'],
  select: 'code name type subType isBank isGroup', search: ['code', 'name'], sort: { code: 1 }, base: { isGroup: { $ne: true } },
  columns: [col('code', 'Code', 'text', { sort: 'code' }), col('name', 'Account', 'text', { sort: 'name' }), col('type', 'Type', 'status'), col('dr', 'Debits in period', 'money'), col('cr', 'Credits in period', 'money'), col('net', 'Net in period', 'money'), col('balance', 'Balance now', 'money')],
  views: {
    all: { title: 'Ledger accounts' },
    bank: { title: 'Bank and cash accounts', match: async () => { const { moneyAccounts } = await import('../moneyAccounts.js'); return { _id: { $in: (await moneyAccounts()).map((a) => a._id) } }; } },
  },
  by: { type: (v) => ({ type: v }), code: (v) => ({ code: v }) },
  prepare: async (docs, ctx) => {
    const { agg } = await import('./kit.js');
    const ids = docs.map((d) => d._id);
    const [per, all] = await Promise.all([
      agg('JournalEntry', [{ $match: { status: 'POSTED', 'lines.account': { $in: ids }, date: { $gte: ctx.period.from, $lt: ctx.period.to } } }, { $unwind: '$lines' }, { $match: { 'lines.account': { $in: ids } } }, { $group: { _id: '$lines.account', dr: { $sum: '$lines.debit' }, cr: { $sum: '$lines.credit' } } }]),
      agg('JournalEntry', [{ $match: { status: 'POSTED', 'lines.account': { $in: ids } } }, { $unwind: '$lines' }, { $match: { 'lines.account': { $in: ids } } }, { $group: { _id: '$lines.account', dr: { $sum: '$lines.debit' }, cr: { $sum: '$lines.credit' } } }]),
    ]);
    return { per: new Map(per.map((r) => [S(r._id), r])), all: new Map(all.map((r) => [S(r._id), r])) };
  },
  row: (d, x) => {
    const p = x?.per?.get(S(d._id)) || {}; const a = x?.all?.get(S(d._id)) || {};
    const debitNature = ['ASSET', 'EXPENSE'].includes(d.type);
    const net = (dr, cr) => r2(debitNature ? (dr || 0) - (cr || 0) : (cr || 0) - (dr || 0));
    return { code: d.code, name: d.name, type: d.type, dr: r2(p.dr), cr: r2(p.cr), net: net(p.dr, p.cr), balance: net(a.dr, a.cr), _link: '/accounts/chart' };
  },
});

export const expenses = entity({
  title: 'Expense vouchers', model: 'Expense', perms: ['accounts.read'],
  select: 'number date category account costCenter amount taxAmount vendor description status', populate: [{ path: 'account', select: 'code name' }, { path: 'costCenter', select: 'code name' }, { path: 'vendor', select: 'name' }],
  search: ['number', 'category', 'description'], sort: { date: -1 },
  columns: [col('number', 'Voucher', 'text', { sort: 'number' }), col('date', 'Date', 'date', { sort: 'date' }), col('category', 'Category'), col('account', 'Account'), col('cc', 'Cost centre'), col('party', 'Vendor'), col('amount', 'Amount', 'money', { sort: 'amount' }), col('status', 'Status', 'status')],
  views: {
    all: { title: 'Expense vouchers in the period', match: (ctx) => ({ status: { $ne: 'CANCELLED' }, ...inPeriod(ctx, 'date') }) },
    pending: { title: 'Expense vouchers not yet posted', match: () => ({ status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] } }) },
  },
  by: { category: (v) => ({ category: v }), account: (v) => ({ account: oid(v) }), supplier: (v) => ({ vendor: oid(v) }) },
  row: (d) => ({ number: d.number, date: d.date, category: d.category || null, account: d.account ? `${d.account.code} ${d.account.name}` : null, cc: d.costCenter?.name || null, party: nameOf(d.vendor), amount: r2(d.amount), status: d.status, _link: '/accounts/expenses' }),
});

/* ------------------------------------------------------------------ people, plant */

export const employees = entity({
  title: 'Employees', model: 'Employee', perms: ['hr.read'], allowNone: ['department'],
  select: 'code name department designation employmentType dateOfJoining exitDate status onboarding.status', populate: [{ path: 'department', select: 'name' }],
  search: ['code', 'name', 'designation'], sort: { name: 1 },
  columns: [col('code', 'Code', 'text', { sort: 'code' }), col('name', 'Name', 'text', { sort: 'name' }), col('dept', 'Department'), col('designation', 'Designation'), col('type', 'Employment', 'status'), col('joined', 'Joined', 'date', { sort: 'dateOfJoining' }), col('status', 'Status', 'status')],
  views: {
    all: { title: 'Employees on the rolls', match: () => ({ status: { $in: ['ACTIVE', 'ON_NOTICE'] } }) },
    joined: { title: 'Joined in the period', match: (ctx) => inPeriod(ctx, 'dateOfJoining') },
    exited: { title: 'Left in the period', match: (ctx) => ({ status: 'EXITED', ...inPeriod(ctx, 'exitDate') }) },
    notice: { title: 'Employees on notice', match: () => ({ status: 'ON_NOTICE' }) },
    onboarding: { title: 'Joining details pending', match: () => ({ status: { $ne: 'EXITED' }, 'onboarding.status': { $in: ['DETAILS_PENDING', 'SUBMITTED', 'RETURNED'] } }) },
    probation: { title: 'Probation ending within 30 days', match: (ctx) => ({ status: 'ACTIVE', employmentType: 'PROBATION', probationEndDate: { $gte: ctx.period.today, $lt: ahead(ctx, 30) } }) },
  },
  by: { department: (v) => (v === 'NONE' ? { department: null } : { department: oid(v) }), type: (v) => ({ employmentType: v }) },
  row: (d) => ({ code: d.code, name: d.name, dept: nameOf(d.department), designation: d.designation || null, type: d.employmentType, joined: d.dateOfJoining, status: d.status, _link: `/hr/employees/${d._id}` }),
});

export const attendance = entity({
  title: 'Attendance', model: 'AttendanceDay', perms: ['hr.read'],
  select: 'employee day status inTime outTime hours source', populate: [{ path: 'employee', select: 'code name' }], sort: { day: -1 },
  columns: [col('day', 'Day', 'text', { sort: 'day' }), col('emp', 'Employee'), col('status', 'Status', 'status', { sort: 'status' }), col('in', 'In'), col('out', 'Out'), col('hours', 'Hours', 'qty')],
  views: {
    all: { title: 'Attendance marked in the period', match: (ctx) => ({ day: { $gte: ymd(ctx.period.from), $lte: ymd(new Date(ctx.period.to.getTime() - 1)) } }) },
    today: { title: 'Attendance today', match: (ctx) => ({ day: ymd(ctx.period.now) }) },
  },
  by: { status: (v) => ({ status: v }) },
  row: (d) => ({ day: d.day, emp: d.employee ? `${d.employee.code || ''} ${d.employee.name || ''}`.trim() : null, status: d.status, in: d.inTime || null, out: d.outTime || null, hours: d.hours ?? null, _link: '/hr/attendance' }),
});
const ymd = (d) => new Date(new Date(d).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);

export const leaves = entity({
  title: 'Leave requests', model: 'LeaveRequest', perms: ['hr.read'],
  select: 'number employee typeCode from to days status appliedByName decidedByName createdAt', populate: [{ path: 'employee', select: 'code name' }], search: ['number', 'typeCode'], sort: { from: -1 },
  columns: [col('number', 'Request'), col('emp', 'Employee'), col('type', 'Leave'), col('from', 'From', 'date', { sort: 'from' }), col('to', 'To', 'date'), col('days', 'Days', 'qty'), col('status', 'Status', 'status', { sort: 'status' })],
  views: {
    all: { title: 'Leave in the period', match: (ctx) => ({ status: { $ne: 'CANCELLED' }, from: { $lt: ctx.period.to }, to: { $gte: ctx.period.from } }) },
    pending: { title: 'Leave requests waiting for a decision', match: () => ({ status: 'PENDING' }) },
    today: { title: 'On approved leave today', match: (ctx) => ({ status: 'APPROVED', from: { $lt: ctx.period.tomorrow }, to: { $gte: ctx.period.today } }) },
  },
  by: { status: (v) => ({ status: v }), type: (v) => ({ typeCode: v }) },
  row: (d) => ({ number: d.number, emp: d.employee ? `${d.employee.code || ''} ${d.employee.name || ''}`.trim() : null, type: d.typeCode, from: d.from, to: d.to, days: d.days, status: d.status, _link: '/hr/leave' }),
});

export const machines = entity({
  title: 'Machines', model: 'Machine', perms: ['maintenance.read', 'production.read'],
  select: 'code name workCenter status manufacturer model installedOn lastMaintenanceAt nextMaintenanceAt hourlyRate', populate: [{ path: 'workCenter', select: 'code name' }], search: ['code', 'name', 'manufacturer', 'serialNo'], sort: { code: 1 }, base: { isActive: { $ne: false } },
  columns: [col('code', 'Code', 'text', { sort: 'code' }), col('name', 'Machine', 'text', { sort: 'name' }), col('wc', 'Work centre'), col('status', 'Status', 'status', { sort: 'status' }), col('installed', 'Installed', 'date'), col('last', 'Last maintenance', 'date', { sort: 'lastMaintenanceAt' }), col('next', 'Next maintenance', 'date', { sort: 'nextMaintenanceAt' }), col('open', 'Open tickets', 'count')],
  views: {
    all: { title: 'Machines' },
    down: { title: 'Machines in breakdown or under maintenance', match: () => ({ status: { $in: ['BREAKDOWN', 'MAINTENANCE'] } }) },
    pmDue: { title: 'Preventive maintenance due within 7 days or overdue', match: (ctx) => ({ nextMaintenanceAt: { $lt: ahead(ctx, 7) } }) },
    pmOverdue: { title: 'Preventive maintenance overdue', match: (ctx) => ({ nextMaintenanceAt: { $lt: ctx.period.today } }) },
    noPlan: { title: 'Machines with no maintenance date planned', match: () => ({ nextMaintenanceAt: null }) },
  },
  by: { status: (v) => ({ status: v }), workCenter: (v) => ({ workCenter: oid(v) }), machine: (v) => ({ _id: oid(v) }) },
  prepare: async (docs) => {
    const { agg } = await import('./kit.js');
    const rows = await agg('BreakdownTicket', [{ $match: { machine: { $in: docs.map((d) => d._id) }, status: { $in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS'] } } }, { $group: { _id: '$machine', n: { $sum: 1 } } }]);
    return new Map(rows.map((r) => [S(r._id), r.n]));
  },
  row: (d, open) => ({ code: d.code, name: d.name, wc: d.workCenter?.code || nameOf(d.workCenter), status: d.status, installed: d.installedOn || null, last: d.lastMaintenanceAt || null, next: d.nextMaintenanceAt || null, open: open?.get(S(d._id)) || 0, _link: '/maintenance/machines' }),
});

export const tickets = entity({
  title: 'Breakdown tickets', model: 'BreakdownTicket', perms: ['maintenance.read', 'production.read'],
  select: 'number machine severity symptom reportedAt resolvedAt downtimeMinutes cost status assignedTo', populate: [{ path: 'machine', select: 'code name' }, { path: 'assignedTo', select: 'name' }],
  search: ['number', 'symptom'], sort: { reportedAt: -1 },
  columns: [col('number', 'Ticket', 'text', { sort: 'number' }), col('machine', 'Machine'), col('severity', 'Severity', 'status', { sort: 'severity' }), col('symptom', 'Problem'), col('reported', 'Reported', 'date', { sort: 'reportedAt' }), col('resolved', 'Resolved', 'date'), col('down', 'Downtime (min)', 'count', { sort: 'downtimeMinutes' }), col('cost', 'Cost', 'money'), col('with', 'With'), col('status', 'Status', 'status')],
  views: {
    all: { title: 'Breakdowns reported in the period', match: (ctx) => inPeriod(ctx, 'reportedAt') },
    open: { title: 'Open breakdown tickets', match: () => ({ status: { $in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS'] } }) },
    resolved: { title: 'Breakdowns resolved in the period', match: (ctx) => ({ status: { $in: ['RESOLVED', 'CLOSED'] }, ...inPeriod(ctx, 'resolvedAt') }) },
    lineDown: { title: 'Open line-down breakdowns', match: () => ({ status: { $in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS'] }, severity: { $in: ['LINE_DOWN', 'HIGH'] } }) },
  },
  by: { severity: (v) => ({ severity: v }), machine: (v) => ({ machine: oid(v) }), status: (v) => ({ status: v }) },
  row: (d) => ({ number: d.number, machine: d.machine ? `${d.machine.code} ${d.machine.name || ''}`.trim() : null, severity: d.severity, symptom: d.symptom || null, reported: d.reportedAt, resolved: d.resolvedAt || null, down: d.downtimeMinutes || null, cost: d.cost ? r2(d.cost) : null, with: nameOf(d.assignedTo), status: d.status, _link: '/maintenance/tickets' }),
});

export const pmSchedules = entity({
  title: 'Preventive maintenance plans', model: 'MaintenanceSchedule', perms: ['maintenance.read'],
  select: 'code machine title frequency intervalValue lastPerformedAt nextDueAt assignedTo', populate: [{ path: 'machine', select: 'code name' }, { path: 'assignedTo', select: 'name' }], search: ['code', 'title'], sort: { nextDueAt: 1 }, base: { isActive: { $ne: false } },
  columns: [col('code', 'Plan'), col('title', 'Task'), col('machine', 'Machine'), col('freq', 'Frequency', 'status'), col('last', 'Last done', 'date'), col('next', 'Due', 'date', { sort: 'nextDueAt' }), col('with', 'With')],
  views: { all: { title: 'Preventive maintenance plans' }, due: { title: 'Plans due within 7 days or overdue', match: (ctx) => ({ nextDueAt: { $lt: ahead(ctx, 7) } }) } },
  by: { machine: (v) => ({ machine: oid(v) }) },
  row: (d) => ({ code: d.code, title: d.title, machine: d.machine ? `${d.machine.code} ${d.machine.name || ''}`.trim() : null, freq: d.frequency, last: d.lastPerformedAt || null, next: d.nextDueAt || null, with: nameOf(d.assignedTo), _link: '/maintenance/machines' }),
});

export const mroIssues = entity({
  title: 'Maintenance and consumable issues', model: 'MroIssue', perms: ['maintenance.read', 'inventory.read'],
  select: 'number date purpose machine department issuedToName totalValue status', populate: [{ path: 'machine', select: 'code name' }, { path: 'department', select: 'name' }], search: ['number', 'issuedToName'], sort: { date: -1 },
  columns: [col('number', 'Issue', 'text', { sort: 'number' }), col('date', 'Date', 'date', { sort: 'date' }), col('purpose', 'Purpose', 'status'), col('machine', 'Machine'), col('dept', 'Department'), col('to', 'Issued to'), col('value', 'Value', 'money', { sort: 'totalValue' }), col('status', 'Status', 'status')],
  views: { all: { title: 'MRO issues in the period', match: (ctx) => ({ status: { $ne: 'CANCELLED' }, ...inPeriod(ctx, 'date') }) } },
  by: { purpose: (v) => ({ purpose: v }), machine: (v) => ({ machine: oid(v) }) },
  row: (d) => ({ number: d.number, date: d.date, purpose: d.purpose, machine: d.machine?.code || null, dept: nameOf(d.department), to: d.issuedToName || null, value: r2(d.totalValue), status: d.status, _link: '/inventory/mro-issues' }),
});

/* ------------------------------------------------------------------ approvals, audit */

const APPROVAL_LINKS = {
  PurchaseOrder: (id) => `/purchase/orders/${id}`, MaterialRequest: (id) => `/workflow/requisitions/${id}`, VendorBill: (id) => `/purchase/bills/${id}`,
  SalesOrder: (id) => `/sales/orders/${id}`, Quotation: (id) => `/sales/quotations/${id}`, Bom: (id) => `/production/boms/${id}`,
};
export const approvals = entity({
  title: 'Approvals', model: 'ApprovalRequest', perms: ['approvals.read', 'approvals.approve', 'admin.read'],
  /* Approvers see the requests they are named on (Setup › Approval configuration); an administrator sees all. */
  scope: async (ctx) => (await import('../approvalEngine.js')).approverScope(ctx.user),
  select: 'module entityType entityId entityNumber amount requestedBy currentStep steps.order steps.name steps.dueAt status createdAt closedAt', populate: [{ path: 'requestedBy', select: 'name' }],
  search: ['entityNumber', 'entityType'], sort: { createdAt: 1 },
  columns: [col('number', 'Document', 'text', { sort: 'entityNumber' }), col('type', 'Type'), col('module', 'Module', 'status'), col('amount', 'Amount', 'money', { sort: 'amount' }), col('by', 'Requested by'), col('since', 'Waiting since', 'date', { sort: 'createdAt' }), col('days', 'Days waiting', 'days'), col('step', 'Step'), col('sla', 'Past its SLA', 'status')],
  views: {
    all: { title: 'Approvals waiting', match: () => ({ status: 'PENDING' }) },
    decided: { title: 'Approvals decided in the period', match: (ctx) => ({ status: { $in: ['APPROVED', 'REJECTED', 'CHANGES_REQUESTED'] }, ...inPeriod(ctx, 'closedAt') }) },
    mine: { title: 'Waiting on you', match: async (ctx) => { const { pendingForUser } = await import('../approvalEngine.js'); return { _id: { $in: (await pendingForUser(ctx.user)).map((r) => r._id) } }; } },
  },
  by: { types: (v) => ({ entityType: { $in: csv(v) } }), module: (v) => ({ module: v }) },
  row: (d, x, ctx) => {
    const step = (d.steps || []).find((s) => s.order === d.currentStep);
    const word = String(d.entityType || '').replace(/([a-z])([A-Z])/g, '$1 $2');
    return { number: d.entityNumber, type: word, module: d.module, amount: d.amount ? r2(d.amount) : null, by: nameOf(d.requestedBy), since: d.createdAt, days: d.status === 'PENDING' ? lateDays(d.createdAt, ctx) : null, step: step?.name || null,
      sla: d.status === 'PENDING' && step?.dueAt && new Date(step.dueAt) < ctx.period.now ? 'OVERDUE' : null, _link: APPROVAL_LINKS[d.entityType] ? APPROVAL_LINKS[d.entityType](d.entityId) : '/approvals' };
  },
});

export const audit = entity({
  title: 'Activity log', model: 'AuditEvent', perms: ['admin.read', 'reports.read'],
  select: 'action module entityType entityNumber actorName message createdAt', search: ['entityNumber', 'actorName', 'message'], sort: { createdAt: -1 },
  columns: [col('at', 'When', 'date', { sort: 'createdAt' }), col('action', 'Action', 'status', { sort: 'action' }), col('module', 'Module'), col('doc', 'Document'), col('who', 'By'), col('message', 'What')],
  views: {
    all: { title: 'Activity in the period', match: (ctx) => ({ action: { $nin: ['LOGIN', 'LOGOUT'] }, ...inPeriod(ctx, 'createdAt') }) },
    exports: { title: 'Exports and downloads in the period', match: (ctx) => ({ action: 'EXPORT', ...inPeriod(ctx, 'createdAt') }) },
    denied: { title: 'Refused requests in the period', hint: 'Someone asked for a screen or action outside their role.', match: (ctx) => ({ action: 'DENY', ...inPeriod(ctx, 'createdAt') }) },
    overrides: { title: 'Overrides in the period', match: (ctx) => ({ action: 'OVERRIDE', ...inPeriod(ctx, 'createdAt') }) },
  },
  by: { action: (v) => ({ action: v }), module: (v) => ({ module: v }) },
  row: (d) => ({ at: d.createdAt, action: d.action, module: d.module || null, doc: [d.entityType, d.entityNumber].filter(Boolean).join(' ') || null, who: d.actorName || null, message: d.message || null, _link: '/admin/audit' }),
});

export const logins = entity({
  title: 'Sign-ins', model: 'LoginHistory', perms: ['admin.read'],
  select: 'email success reason ip createdAt', search: ['email', 'ip'], sort: { createdAt: -1 },
  columns: [col('at', 'When', 'date', { sort: 'createdAt' }), col('email', 'Login'), col('ok', 'Result', 'status'), col('reason', 'Reason'), col('ip', 'From')],
  views: { all: { title: 'Sign-ins in the period', match: (ctx) => inPeriod(ctx, 'createdAt') }, failed: { title: 'Failed sign-ins in the period', match: (ctx) => ({ success: false, ...inPeriod(ctx, 'createdAt') }) } },
  by: {},
  row: (d) => ({ at: d.createdAt, email: d.email, ok: d.success ? 'OK' : 'FAILED', reason: d.reason || null, ip: d.ip || null, _link: '/admin/audit' }),
});

export { ref, nameOf, ago, ahead, ymd };

/* ------------------------------------------------------------------ gate, vendor quotes */

export const gateEntries = entity({
  title: 'Inward gate entries', model: 'GateEntry', perms: ['purchase.read', 'inventory.read', 'gate.read'],
  select: 'number entryDate sourceType purchaseOrderNumber supplier partyName supplierInvoiceNo vehicleNumber gateStatus materialInAt', populate: [{ path: 'supplier', select: 'name' }],
  search: ['number', 'purchaseOrderNumber', 'supplierInvoiceNo', 'vehicleNumber', 'partyName'], sort: { entryDate: -1 },
  columns: [col('number', 'Gate entry', 'text', { sort: 'number' }), col('date', 'Date', 'date', { sort: 'entryDate' }), col('po', 'PO'), col('party', 'Vendor'), col('bill', 'Vendor invoice'), col('vehicle', 'Vehicle'), col('status', 'At the gate', 'status')],
  views: {
    all: { title: 'Material arrived at the gate in the period', match: (ctx) => inPeriod(ctx, 'entryDate') },
    open: { title: 'Material at the gate, GRN not yet made', match: () => ({ gateStatus: 'OPEN', status: { $ne: 'CANCELLED' } }) },
  },
  by: { supplier: (v) => ({ supplier: oid(v) }) },
  row: (d) => ({ number: d.number, date: d.entryDate, po: d.purchaseOrderNumber || null, party: nameOf(d.supplier) || d.partyName || null, bill: d.supplierInvoiceNo || null, vehicle: d.vehicleNumber || null, status: d.gateStatus, _link: '/store/gate-entries' }),
});

export const supplierQuotes = entity({
  title: 'Vendor quotations', model: 'SupplierQuotation', perms: ['purchase.read'],
  select: 'number rfq supplier date validUntil leadTimeDays grandTotal status selected technicallyQualified', populate: [{ path: 'supplier', select: 'name' }, { path: 'rfq', select: 'number' }],
  search: ['number', 'supplierRefNo'], sort: { date: -1 },
  columns: [col('number', 'Quotation', 'text', { sort: 'number' }), col('rfq', 'RFQ'), col('party', 'Vendor'), col('date', 'Date', 'date', { sort: 'date' }), col('lead', 'Lead time (days)', 'count'), col('total', 'Total', 'money', { sort: 'grandTotal' }), col('chosen', 'Chosen', 'status')],
  views: {
    all: { title: 'Vendor quotations received in the period', match: (ctx) => inPeriod(ctx, 'date') },
    open: { title: 'Vendor quotations on open RFQs', match: async () => ({ rfq: { $in: await M('Rfq').distinct('_id', { status: { $nin: ['CLOSED', 'CANCELLED', 'COMPLETED'] } }) }, status: { $ne: 'CANCELLED' } }) },
  },
  by: { supplier: (v) => ({ supplier: oid(v) }) },
  row: (d) => ({ number: d.number, rfq: d.rfq?.number || null, party: nameOf(d.supplier), date: d.date, lead: d.leadTimeDays ?? null, total: r2(d.grandTotal), chosen: d.selected ? 'YES' : 'NO', _link: d.rfq ? `/purchase/rfqs/${d.rfq._id}/comparison` : '/purchase/rfqs' }),
});

export const maintenanceLogs = entity({
  title: 'Maintenance done', model: 'MaintenanceLog', perms: ['maintenance.read'],
  select: 'machine type performedAt durationMinutes cost status notes', populate: [{ path: 'machine', select: 'code name' }], sort: { performedAt: -1 },
  columns: [col('at', 'Done', 'date', { sort: 'performedAt' }), col('machine', 'Machine'), col('type', 'Type', 'status'), col('mins', 'Duration (min)', 'count'), col('cost', 'Cost', 'money'), col('notes', 'Notes')],
  views: { all: { title: 'Maintenance done in the period', match: (ctx) => inPeriod(ctx, 'performedAt') }, preventive: { title: 'Preventive maintenance done in the period', match: (ctx) => ({ type: 'PREVENTIVE', ...inPeriod(ctx, 'performedAt') }) } },
  by: { machine: (v) => ({ machine: oid(v) }), type: (v) => ({ type: v }) },
  row: (d) => ({ at: d.performedAt, machine: d.machine ? `${d.machine.code} ${d.machine.name || ''}`.trim() : null, type: d.type, mins: d.durationMinutes || null, cost: d.cost ? r2(d.cost) : null, notes: d.notes || null, _link: '/maintenance/machines' }),
});

export const people = entity({
  title: 'People active in the ERP', model: 'User', perms: ['admin.read', 'reports.read'],
  select: 'name email lastLoginAt department', populate: [{ path: 'department', select: 'name' }], search: ['name', 'email'], sort: { name: 1 },
  columns: [col('name', 'Name', 'text', { sort: 'name' }), col('dept', 'Department'), col('actions', 'Actions in the period', 'count'), col('last', 'Last sign-in', 'datetime', { sort: 'lastLoginAt' })],
  views: { all: { title: 'People who recorded an action in the period', match: async (ctx) => ({ _id: { $in: await M('AuditEvent').distinct('actor', { action: { $nin: ['LOGIN', 'LOGOUT'] }, ...inPeriod(ctx, 'createdAt') }).maxTimeMS(8000) } }) } },
  by: {},
  prepare: async (docs, ctx) => {
    const { agg } = await import('./kit.js');
    const rows = await agg('AuditEvent', [{ $match: { actor: { $in: docs.map((d) => d._id) }, action: { $nin: ['LOGIN', 'LOGOUT'] }, createdAt: { $gte: ctx.period.from, $lt: ctx.period.to } } }, { $group: { _id: '$actor', n: { $sum: 1 } } }]);
    return new Map(rows.map((r) => [S(r._id), r.n]));
  },
  row: (d, n) => ({ name: d.name, dept: nameOf(d.department), actions: n?.get(S(d._id)) || 0, last: d.lastLoginAt || null, _link: '/admin/audit' }),
});
