import mongoose from 'mongoose';
import { runReport, catalogue as reportCatalogue } from './reportCenter.js';

/**
 * Copilot tools — the only way the AI touches company data.
 *
 * The model never writes a database query. It picks one of these functions and
 * fills in its arguments; the server checks the caller's permissions, runs a
 * fixed, read-only query (plant isolation applies as for any other request),
 * trims the result and hands it back. So Copilot can see exactly what the
 * person asking could see through the normal screens, and can change nothing.
 *
 *   find_people        who is who (admin / HR)
 *   person_activity    a person's daily progress report — attendance, logins,
 *                      every document they created / changed / approved,
 *                      production they booked (admin / HR, or yourself)
 *   team_activity      everyone's day at a glance, incl. who did nothing (admin / HR)
 *   list_reports       the Report Centre catalogue
 *   run_report         one Report Centre report for a period
 *   find_document      a document by its number (SO/…, PO/…, WO/…)
 *   business_snapshot  open orders, stock, approvals, receivables … (per permission)
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const E = (status, message) => Object.assign(new Error(message), { status, expose: true });
const IST_MS = 5.5 * 3600e3;

/* -------------------------------------------------------------------------- *
 * Dates — everything is an IST calendar day
 * -------------------------------------------------------------------------- */

export const istDay = (d = new Date()) => new Date(new Date(d).getTime() + IST_MS).toISOString().slice(0, 10);
const startOfIstDay = (day) => new Date(new Date(`${day}T00:00:00.000Z`).getTime() - IST_MS);
const addDays = (day, n) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const istTime = (d) => (d ? new Date(new Date(d).getTime() + IST_MS).toISOString().slice(11, 16) : null);

/**
 * Pure: a period from words or dates (English and Hinglish). Exported for tests.
 * Returns { from, to } as IST days, inclusive. Defaults to today. Max 31 days.
 */
export function resolvePeriod({ from, to, period } = {}, now = new Date()) {
  const today = istDay(now);
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (from && iso.test(from)) {
    const end = to && iso.test(to) ? to : from;
    return clamp(from <= end ? { from, to: end } : { from: end, to: from });
  }
  const p = String(period || '').toLowerCase();
  if (/yesterday|\bkal\b|pichhle din/.test(p)) { const y = addDays(today, -1); return { from: y, to: y }; }
  if (/last\s*7|past\s*week|pichhle\s*(7|saat)|last week/.test(p)) return { from: addDays(today, -7), to: addDays(today, -1) };
  if (/this week|is hafte|week/.test(p)) {
    const dow = new Date(startOfIstDay(today).getTime() + IST_MS).getUTCDay(); // 0 = Sunday
    return { from: addDays(today, -((dow + 6) % 7)), to: today };
  }
  if (/last month|pichhle mahine/.test(p)) {
    const [y, m] = today.split('-').map(Number);
    const first = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
    const last = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
    return { from: first, to: last };
  }
  if (/this month|is mahine|month/.test(p)) return { from: `${today.slice(0, 8)}01`, to: today };
  return { from: today, to: today };

  function clamp(r) {
    const span = (startOfIstDay(r.to) - startOfIstDay(r.from)) / 864e5;
    return span > 30 ? { from: addDays(r.to, -30), to: r.to } : r;
  }
}
const range = ({ from, to }) => ({ $gte: startOfIstDay(from), $lt: startOfIstDay(addDays(to, 1)) });

/* -------------------------------------------------------------------------- *
 * Permissions
 * -------------------------------------------------------------------------- */

const has = (user, ...keys) => keys.some((k) => user?.permissionSet?.has?.(k));
/** Watching what colleagues do is a management / HR power, not a desk one. */
const canSeePeople = (user) => has(user, 'admin.read', 'hr.read');

/* -------------------------------------------------------------------------- *
 * People
 * -------------------------------------------------------------------------- */

async function findPeople({ query }, user) {
  if (!canSeePeople(user)) throw E(403, 'Looking up colleagues needs admin or HR access.');
  const q = String(query || '').trim().slice(0, 60);
  if (!q) return [];
  const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const users = await M('User').find({ $or: [{ name: rx }, { email: rx }, { employeeCode: rx }] })
    .select('name email employeeCode isActive lastLoginAt roles department').populate('roles', 'code').populate('department', 'name').limit(15).lean();
  const emps = M('Employee') ? await M('Employee').find({ user: { $in: users.map((u) => u._id) } }).select('user code designation').lean() : [];
  const empOf = new Map(emps.map((e) => [S(e.user), e]));
  return users.map((u) => ({
    id: S(u._id), name: u.name, email: u.email, active: u.isActive !== false,
    roles: (u.roles || []).map((r) => r.code), department: u.department?.name || null,
    designation: empOf.get(S(u._id))?.designation || null, lastLogin: u.lastLoginAt || null,
  }));
}

/** Resolves a person from an id, email or name. Throws a helpful error on 0 or many. */
async function resolvePerson(ref, user) {
  const s = String(ref || '').trim();
  if (!s || /^(me|myself|mera|mujhe|main)$/i.test(s)) return { _id: user._id, name: user.name, email: user.email };
  if (mongoose.isValidObjectId(s)) {
    const u = await M('User').findById(s).select('name email').lean();
    if (u) return u;
  }
  const people = await findPeople({ query: s }, user);
  if (!people.length) throw E(404, `Nobody called "${s}" was found.`);
  const exact = people.filter((p) => p.name.toLowerCase() === s.toLowerCase() || p.email.toLowerCase() === s.toLowerCase());
  const pick = exact.length === 1 ? exact[0] : people.length === 1 ? people[0] : null;
  if (!pick) throw Object.assign(E(409, `"${s}" matches ${people.length} people — say which one.`), { candidates: people.map((p) => `${p.name} <${p.email}>`) });
  return { _id: pick.id, name: pick.name, email: pick.email };
}

const ACTION_WORDS = { CREATE: 'created', UPDATE: 'updated', DELETE: 'deleted', SUBMIT: 'submitted', APPROVE: 'approved', REJECT: 'rejected', REQUEST_CHANGES: 'sent back', CANCEL: 'cancelled', POST: 'posted', REVERSE: 'reversed', RELEASE: 'released', OVERRIDE: 'overrode', IMPORT: 'imported', UPLOAD: 'uploaded', EXPORT: 'exported' };

/** A person's daily progress report for a period. */
export async function personActivity({ person, from, to, period }, user) {
  const who = await resolvePerson(person, user);
  const self = S(who._id) === S(user._id);
  if (!self && !canSeePeople(user)) throw E(403, 'Seeing a colleague\'s work needs admin or HR access. You can always ask about your own.');
  const p = resolvePeriod({ from, to, period });
  const uid = new mongoose.Types.ObjectId(S(who._id));

  const [events, logins, emp, entries] = await Promise.all([
    M('AuditEvent').find({ actor: uid, createdAt: range(p), action: { $nin: ['LOGIN', 'LOGOUT', 'DENY'] } })
      .select('action module entityType entityNumber message createdAt').sort({ createdAt: 1 }).limit(400).lean(),
    M('LoginHistory').find({ user: uid, createdAt: range(p) }).select('success createdAt').sort({ createdAt: 1 }).limit(200).lean(),
    M('Employee') ? M('Employee').findOne({ user: uid }).select('_id code designation').lean() : null,
    M('ProductionEntry') ? M('ProductionEntry').find({ operator: uid, date: range(p) }).select('number workOrder okQty scrapQty reworkQty runMinutes downtimeMinutes status date').populate('workOrder', 'number').limit(200).lean() : [],
  ]);
  const attendance = emp && M('AttendanceDay')
    ? await M('AttendanceDay').find({ employee: emp._id, day: { $gte: p.from, $lte: p.to } }).select('day status inTime outTime hours').lean()
    : [];

  const days = [];
  for (let d = p.from; d <= p.to; d = addDays(d, 1)) {
    const inDay = (t) => istDay(t) === d;
    const ev = events.filter((e) => inDay(e.createdAt));
    const li = logins.filter((l) => l.success && inDay(l.createdAt));
    const pe = entries.filter((e) => inDay(e.date));
    const att = attendance.find((a) => a.day === d);
    const byModule = {};
    for (const e of ev) byModule[e.module || 'other'] = (byModule[e.module || 'other'] || 0) + 1;
    days.push({
      day: d,
      attendance: att ? { status: att.status, in: att.inTime || null, out: att.outTime || null, hours: att.hours ?? null } : null,
      signedIn: li.length ? { first: istTime(li[0].createdAt), last: istTime(li[li.length - 1].createdAt), times: li.length } : null,
      actions: ev.length,
      byModule,
      work: ev.slice(0, 60).map((e) => ({
        at: istTime(e.createdAt), did: ACTION_WORDS[e.action] || e.action.toLowerCase(),
        what: [e.entityType, e.entityNumber].filter(Boolean).join(' '), module: e.module, note: (e.message || '').slice(0, 140),
      })),
      production: pe.length ? {
        entries: pe.length, okQty: r2(pe.reduce((s, e) => s + (e.okQty || 0), 0)), scrapQty: r2(pe.reduce((s, e) => s + (e.scrapQty || 0), 0)),
        runMinutes: pe.reduce((s, e) => s + (e.runMinutes || 0), 0), downtimeMinutes: pe.reduce((s, e) => s + (e.downtimeMinutes || 0), 0),
        workOrders: [...new Set(pe.map((e) => e.workOrder?.number).filter(Boolean))],
      } : null,
      moreNotShown: Math.max(0, ev.length - 60),
    });
  }
  return {
    person: { id: S(who._id), name: who.name, email: who.email, employeeCode: emp?.code || null, designation: emp?.designation || null },
    period: p,
    totals: { actions: events.length, daysWithWork: days.filter((d) => d.actions || d.production).length, productionOk: r2(entries.reduce((s, e) => s + (e.okQty || 0), 0)) },
    days,
    source: 'Audit trail (every create / update / approve / post), sign-ins, HR attendance and production entries booked as operator.',
  };
}

/** Everyone's day at a glance — who worked on what, and who has nothing recorded. */
export async function teamActivity({ day, period, department }, user) {
  if (!canSeePeople(user)) throw E(403, 'Seeing the team\'s work needs admin or HR access.');
  const p = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? { from: day, to: day } : resolvePeriod({ period });
  const userFilter = { isActive: { $ne: false } };
  if (department) {
    const dep = await M('Department').findOne({ $or: [{ code: String(department).toUpperCase() }, { name: new RegExp(`^${String(department).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i') }] }).select('_id').lean();
    if (dep) userFilter.department = dep._id;
  }
  const users = await M('User').find(userFilter).select('name email department').populate('department', 'name').limit(500).lean();
  const ids = users.map((u) => u._id);
  const [events, logins, entries] = await Promise.all([
    M('AuditEvent').aggregate([
      { $match: { actor: { $in: ids }, createdAt: range(p), action: { $nin: ['LOGIN', 'LOGOUT', 'DENY'] } } },
      { $group: { _id: { actor: '$actor', module: '$module' }, n: { $sum: 1 }, last: { $max: '$createdAt' } } },
    ]),
    M('LoginHistory').aggregate([
      { $match: { user: { $in: ids }, success: true, createdAt: range(p) } },
      { $group: { _id: '$user', first: { $min: '$createdAt' }, n: { $sum: 1 } } },
    ]),
    M('ProductionEntry') ? M('ProductionEntry').aggregate([
      { $match: { operator: { $in: ids }, date: range(p) } },
      { $group: { _id: '$operator', ok: { $sum: '$okQty' }, entries: { $sum: 1 } } },
    ]) : [],
  ]);
  const rows = users.map((u) => {
    const mine = events.filter((e) => S(e._id.actor) === S(u._id));
    const login = logins.find((l) => S(l._id) === S(u._id));
    const prod = entries.find((e) => S(e._id) === S(u._id));
    const actions = mine.reduce((s, e) => s + e.n, 0);
    return {
      name: u.name, email: u.email, department: u.department?.name || null,
      signedIn: login ? istTime(login.first) : null, actions,
      byModule: Object.fromEntries(mine.map((e) => [e._id.module || 'other', e.n])),
      lastAction: mine.length ? istTime(new Date(Math.max(...mine.map((e) => new Date(e.last))))) : null,
      productionOk: prod ? r2(prod.ok) : 0,
    };
  }).sort((a, b) => b.actions - a.actions);
  return {
    period: p,
    active: rows.filter((r) => r.actions || r.productionOk),
    signedInButNothingRecorded: rows.filter((r) => r.signedIn && !r.actions && !r.productionOk).map((r) => r.name),
    notSignedIn: rows.filter((r) => !r.signedIn && !r.actions && !r.productionOk).map((r) => r.name),
  };
}

/* -------------------------------------------------------------------------- *
 * Reports and documents
 * -------------------------------------------------------------------------- */

function listReports(args, user) {
  if (!has(user, 'reports.read')) throw E(403, 'Reports need reports.read.');
  return reportCatalogue();
}

async function runReportTool({ key, from, to, period }, user) {
  if (!has(user, 'reports.read')) throw E(403, 'Reports need reports.read.');
  const p = resolvePeriod({ from, to, period: period || 'this month' });
  const out = await runReport(String(key || ''), { from: p.from, to: p.to }, user);
  return {
    report: out.report.label, period: p, columns: out.columns.map((c) => c.label),
    rows: out.rows.slice(0, 50), rowCount: out.rows.length, totals: out.totals, warnings: out.warnings,
    note: out.rows.length > 50 ? `Showing the first 50 of ${out.rows.length} rows — the full report is in Reports › Report centre.` : null,
  };
}

const DOCS = [
  { model: 'SalesOrder', perm: 'sales.read', select: 'number date status grandTotal customer deliveryStatus', populate: ['customer', 'name'] },
  { model: 'Quotation', perm: 'sales.read', select: 'number date status grandTotal customer', populate: ['customer', 'name'] },
  { model: 'SalesInvoice', perm: 'sales.read', select: 'number date status grandTotal outstanding customer', populate: ['customer', 'name'] },
  { model: 'PurchaseOrder', perm: 'purchase.read', select: 'number date status grandTotal supplier receiptStatus', populate: ['supplier', 'name'] },
  { model: 'Grn', perm: 'purchase.read', select: 'number date status qcStatus supplier', populate: ['supplier', 'name'] },
  { model: 'WorkOrder', perm: 'production.read', select: 'number status productionStage quantity producedQty item requiredBy', populate: ['item', 'sku name'] },
  { model: 'MaterialRequest', perm: 'purchase.read', select: 'number date status' },
  { model: 'Inspection', perm: 'quality.read', select: 'number stage verdict rejectedQty' },
];

async function findDocument({ number }, user) {
  const n = String(number || '').trim().slice(0, 40);
  if (!n) throw E(400, 'Give a document number.');
  const rx = new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  const found = [];
  for (const d of DOCS) {
    if (!M(d.model) || !has(user, d.perm)) continue;
    let q = M(d.model).findOne({ number: rx }).select(`${d.select} createdBy createdAt updatedAt`);
    if (d.populate) q = q.populate(d.populate[0], d.populate[1]);
    const doc = await q.populate('createdBy', 'name').lean();
    if (doc) found.push({ type: d.model, ...doc, createdBy: doc.createdBy?.name || null });
  }
  if (!found.length) return { found: false, note: `Nothing numbered ${n} that you are allowed to see.` };
  const history = has(user, 'admin.read') || has(user, 'reports.read')
    ? await M('AuditEvent').find({ entityNumber: rx }).select('action actorName message createdAt').sort({ createdAt: -1 }).limit(15).lean()
    : [];
  return { found: true, documents: found, history: history.map((h) => ({ at: h.createdAt, by: h.actorName, did: ACTION_WORDS[h.action] || h.action, note: (h.message || '').slice(0, 140) })) };
}

/* -------------------------------------------------------------------------- *
 * Business snapshot (moved from modules/ai/routes.js; still used there)
 * -------------------------------------------------------------------------- */

/**
 * Builds the ERP context the assistant is allowed to see.
 * Scoped by the caller's permissions — the model never receives data the user
 * could not read through the normal API.
 */
export async function buildContext(user, topics = []) {
  const can = (p) => user.permissionSet.has(p);
  const ctx = { generatedAt: new Date().toISOString() };
  const want = (t) => !topics.length || topics.includes(t);

  if (can('inventory.read') && want('stock')) {
    const balances = await M('StockBalance').find({ quantity: { $gt: 0 } }).populate('item', 'sku name reorderLevel').populate('warehouse', 'code').limit(200).lean();
    ctx.stock = balances.map((b) => ({ sku: b.item?.sku, name: b.item?.name, warehouse: b.warehouse?.code, qty: b.quantity, reserved: b.reserved, reorderLevel: b.item?.reorderLevel }));
    ctx.lowStock = ctx.stock.filter((s) => s.reorderLevel > 0 && s.qty <= s.reorderLevel);
  }
  if (can('sales.read') && want('sales')) {
    ctx.openSalesOrders = await M('SalesOrder').find({ status: { $in: ['APPROVED', 'PARTIAL', 'PENDING_APPROVAL'] } })
      .populate('customer', 'name').select('number date promisedDate grandTotal status deliveryStatus').limit(100).lean();
  }
  if (can('purchase.read') && want('purchase')) {
    ctx.openPurchaseOrders = await M('PurchaseOrder').find({ status: { $in: ['APPROVED', 'PARTIAL', 'PENDING_APPROVAL'] } })
      .populate('supplier', 'name').select('number date expectedDate grandTotal status receiptStatus').limit(100).lean();
  }
  if (can('production.read') && want('production')) {
    ctx.workOrders = await M('WorkOrder').find({ status: { $in: ['RELEASED', 'PARTIAL', 'IN_PROGRESS', 'APPROVED'] } })
      .populate('item', 'sku name').select('number quantity producedQty scrapQty plannedEnd status priority').limit(100).lean();
    ctx.overdueOperations = ctx.workOrders.filter((w) => w.plannedEnd && new Date(w.plannedEnd) < new Date() && w.producedQty < w.quantity);
  }
  if (can('approvals.read') && want('approvals')) {
    ctx.pendingApprovals = await M('ApprovalRequest').find({ status: 'PENDING' }).select('module entityType entityNumber currentStep createdAt amount').limit(100).lean();
  }
  if (can('accounts.read') && want('accounts')) {
    ctx.overdueReceivables = await M('SalesInvoice').find({ outstanding: { $gt: 0 }, dueDate: { $lt: new Date() } }).populate('customer', 'name').select('number dueDate outstanding').limit(100).lean();
    ctx.overduePayables = await M('VendorBill').find({ outstanding: { $gt: 0 }, dueDate: { $lt: new Date() } }).populate('supplier', 'name').select('number dueDate outstanding').limit(100).lean();
  }
  if (can('maintenance.read') && want('machines')) {
    ctx.machinesDown = await M('Machine').find({ status: { $in: ['BREAKDOWN', 'MAINTENANCE'] } }).select('code name status').lean();
  }
  if (can('quality.read') && want('quality')) {
    ctx.qcRejections = await M('Inspection').find({ verdict: { $in: ['FAIL', 'PARTIAL'] }, createdAt: { $gte: new Date(Date.now() - 30 * 864e5) } })
      .select('number stage verdict rejectedQty referenceNumber').limit(50).lean();
  }
  return ctx;
}


/* -------------------------------------------------------------------------- *
 * Registry
 * -------------------------------------------------------------------------- */

const period = { type: 'string', description: 'Natural period: "today", "yesterday", "this week", "last 7 days", "this month", "last month" (Hinglish such as "aaj", "kal" also works). Ignored when from is given.' };
const date = (what) => ({ type: 'string', description: `${what} as YYYY-MM-DD (IST). Optional.` });

export const TOOLS = [
  {
    name: 'find_people', description: 'Find employees / ERP users by name, email or employee code. Use this first when a person is named and you are unsure who.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, run: findPeople,
  },
  {
    name: 'person_activity', description: 'Daily progress report (DPR) of one person: attendance, sign-in times, every document they created, updated, approved or posted, and production they booked. Use for "what is X doing / what did X do / X ka kaam / X ki DPR".',
    parameters: { type: 'object', properties: { person: { type: 'string', description: 'Name, email, user id, or "me".' }, period, from: date('Start day'), to: date('End day') }, required: ['person'] }, run: personActivity,
  },
  {
    name: 'team_activity', description: 'Everyone\'s activity for a day or period: who did how much in which module, who signed in but recorded nothing, who did not sign in. Optional department.',
    parameters: { type: 'object', properties: { day: date('Day'), period, department: { type: 'string' } } }, run: teamActivity,
  },
  { name: 'list_reports', description: 'List the reports available in the Report Centre (sales register, GST, purchase, stock movement, production output …).', parameters: { type: 'object', properties: {} }, run: listReports },
  {
    name: 'run_report', description: 'Run one Report Centre report for a period and return its rows and totals. Call list_reports first if unsure of the key.',
    parameters: { type: 'object', properties: { key: { type: 'string' }, period, from: date('Start day'), to: date('End day') }, required: ['key'] }, run: runReportTool,
  },
  {
    name: 'business_snapshot', description: 'Current position across the plant, limited to what the asker may see: open sales and purchase orders, stock and low stock, running work orders and overdue ones, pending approvals, overdue receivables and payables, machines down, recent QC rejections.',
    parameters: { type: 'object', properties: { topics: { type: 'array', items: { type: 'string', enum: ['stock', 'sales', 'purchase', 'production', 'approvals', 'accounts', 'machines', 'quality'] } } } },
    run: ({ topics } = {}, user) => buildContext(user, Array.isArray(topics) ? topics : []),
  },
  {
    name: 'find_document', description: 'Look up a document by its number (sales order, quotation, invoice, PO, GRN, work order, requisition, inspection) with its status and recent history.',
    parameters: { type: 'object', properties: { number: { type: 'string' } }, required: ['number'] }, run: findDocument,
  },
];

/** Tools the model may be offered — it never sees one the caller cannot use. */
export function toolsFor(user) {
  return TOOLS.filter((t) => {
    if (t.name === 'find_people' || t.name === 'team_activity') return canSeePeople(user);
    if (t.name === 'list_reports' || t.name === 'run_report') return has(user, 'reports.read');
    return true;
  });
}

const MAX_OUTPUT = 60_000;
/** Runs one tool call. Never throws: errors go back to the model as data so it can explain them. */
export async function runTool(name, args, user) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { error: `No tool called ${name}.` };
  try {
    const out = await tool.run(args || {}, user);
    let json = JSON.stringify(out);
    if (json.length > MAX_OUTPUT) json = `${json.slice(0, MAX_OUTPUT)}…(truncated)`;
    return { ok: true, json, data: out };
  } catch (err) {
    return { error: err.expose || err.status ? err.message : 'That lookup failed.', candidates: err.candidates };
  }
}

export default { TOOLS, toolsFor, runTool, resolvePeriod, personActivity, teamActivity, istDay };
