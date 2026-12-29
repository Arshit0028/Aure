import { openSalesFilter, openWorkFilter, activeWorkFilter, openPurchaseFilter } from './orderCounts.js';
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

/** Resolves a person from an id, email or name. Auto-resolves to the signed-in user when unambiguous or matching caller's own name. */
export async function resolvePerson(ref, user, { findPeopleFn = findPeople } = {}) {
  const s = String(ref || '').trim();
  if (!s || /^(me|myself|mera|mujhe|main|apna|khud)$/i.test(s)) return { _id: user._id, name: user.name, email: user.email };
  if (user?.email && s.toLowerCase() === String(user.email).trim().toLowerCase()) {
    return { _id: user._id, name: user.name, email: user.email };
  }
  if (mongoose.isValidObjectId(s)) {
    const u = await M('User').findById(s).select('name email').lean();
    if (u) return u;
  }
  const people = await findPeopleFn({ query: s }, user);
  if (!people.length) throw E(404, `Nobody called "${s}" was found.`);
  const exact = people.filter((p) => p.name.toLowerCase() === s.toLowerCase() || p.email.toLowerCase() === s.toLowerCase());
  let pick = exact.length === 1 ? exact[0] : people.length === 1 ? people[0] : null;
  /* If multiple accounts share the signed-in user's display name and they didn't specify a different email, resolve to their own active account. */
  if (!pick && !s.includes('@') && user?._id) {
    const selfMatch = exact.find((p) => S(p.id) === S(user._id)) || people.find((p) => S(p.id) === S(user._id));
    if (selfMatch) pick = selfMatch;
  }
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
  { model: 'SalesOrder', perm: ['sales.read', 'accounts.read'], select: 'number date status grandTotal customer deliveryStatus', populate: ['customer', 'name'] },
  { model: 'Quotation', perm: 'sales.read', select: 'number date status grandTotal customer', populate: ['customer', 'name'] },
  { model: 'SalesInvoice', perm: ['sales.read', 'accounts.read'], select: 'number date dueDate status grandTotal outstanding customer', populate: ['customer', 'name'] },
  { model: 'CustomerReceipt', perm: ['accounts.read', 'sales.read'], select: 'number date status amount mode reference customer', populate: ['customer', 'name'] },
  { model: 'PurchaseOrder', perm: ['purchase.read', 'accounts.read'], select: 'number date expectedDate status grandTotal paymentTerms paymentTermDays supplier receiptStatus billingStatus', populate: ['supplier', 'name'] },
  { model: 'VendorBill', perm: ['accounts.read', 'purchase.read'], select: 'number date dueDate status billingMode paymentTerm supplierBillNo grandTotal amountPaid outstanding supplier purchaseOrder', populate: ['supplier', 'name'] },
  { model: 'SupplierPayment', perm: ['accounts.read', 'purchase.read'], select: 'number date status amount mode reference supplier', populate: ['supplier', 'name'] },
  { model: 'Grn', perm: ['purchase.read', 'inventory.read'], select: 'number date status qcStatus supplier', populate: ['supplier', 'name'] },
  { model: 'GateEntry', perm: ['inventory.read', 'purchase.read'], select: 'number date status supplier vehicleNo supplierChallanNo', populate: ['supplier', 'name'] },
  { model: 'WorkOrder', perm: 'production.read', select: 'number status productionStage quantity producedQty item requiredBy', populate: ['item', 'sku name'] },
  { model: 'MaterialRequest', perm: ['purchase.read', 'inventory.read', 'production.read'], select: 'number date status' },
  { model: 'Inspection', perm: ['quality.read', 'inventory.read'], select: 'number stage verdict rejectedQty' },
  { model: 'Shipment', perm: ['dispatch.read', 'sales.read'], select: 'number date status customer carrier trackingNumber', populate: ['customer', 'name'] },
  { model: 'DeliveryChallan', perm: ['dispatch.read', 'sales.read'], select: 'number date status customer', populate: ['customer', 'name'] },
  { model: 'NationalProject', perm: ['projects.read', 'sales.read', 'purchase.read'], select: 'number name clientName tenderNo awardNo poNo status contractValue awardValue totalBilled totalExpense totalMaterial cashIn cashOut', inPaise: ['contractValue', 'awardValue', 'totalBilled', 'totalExpense', 'totalMaterial', 'cashIn', 'cashOut'] },
];

const hasDocPerm = (user, perm) => (Array.isArray(perm) ? has(user, ...perm) : has(user, perm));

async function findDocument({ number }, user) {
  const n = String(number || '').trim().slice(0, 50);
  if (!n) throw E(400, 'Give a document number.');
  const rx = new RegExp(`^${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  const found = [];
  for (const d of DOCS) {
    if (!M(d.model) || !hasDocPerm(user, d.perm)) continue;
    let q = M(d.model).findOne({ number: rx }).select(`${d.select} createdBy createdAt updatedAt`);
    if (d.populate) q = q.populate(d.populate[0], d.populate[1]);
    const doc = await q.populate('createdBy', 'name').lean();
    if (doc) {
      if (d.inPaise) {
        for (const f of d.inPaise) if (typeof doc[f] === 'number') doc[f] = r2(doc[f] / 100);
      }
      found.push({ type: d.model, ...doc, createdBy: doc.createdBy?.name || null });
    }
  }
  if (!found.length) return { found: false, note: `Nothing numbered ${n} that you are allowed to see.` };
  const history = has(user, 'admin.read') || has(user, 'reports.read')
    ? await M('AuditEvent').find({ entityNumber: rx }).select('action actorName message createdAt').sort({ createdAt: -1 }).limit(15).lean()
    : [];
  return { found: true, documents: found, history: history.map((h) => ({ at: h.createdAt, by: h.actorName, did: ACTION_WORDS[h.action] || h.action, note: (h.message || '').slice(0, 140) })) };
}

/* -------------------------------------------------------------------------- *
 * Safe, permission- & plant-scoped MongoDB query tools
 * -------------------------------------------------------------------------- */

const escRx = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const COLLECTIONS = {
  PurchaseOrder: {
    perms: ['purchase.read', 'accounts.read'],
    select: 'number date expectedDate status receiptStatus billingStatus paymentTerms paymentTermDays grandTotal subTotal taxTotal supplier poType',
    populate: [['supplier', 'code name']],
    searchFields: ['number', 'paymentTerms', 'remarks'],
    partyField: 'supplier',
    partyModel: 'Supplier',
    dateField: 'date',
    amountField: 'grandTotal',
  },
  VendorBill: {
    perms: ['accounts.read', 'purchase.read'],
    select: 'number supplierBillNo date dueDate status billingMode paymentTerm grandTotal amountPaid outstanding accountsSentAt accountsMailedAt supplier purchaseOrder match.status match.priceVariance',
    populate: [['supplier', 'code name'], ['purchaseOrder', 'number']],
    searchFields: ['number', 'supplierBillNo', 'remarks'],
    partyField: 'supplier',
    partyModel: 'Supplier',
    dateField: 'date',
    dueField: 'dueDate',
    amountField: 'grandTotal',
    outstandingField: 'outstanding',
  },
  SupplierPayment: {
    perms: ['accounts.read', 'purchase.read'],
    select: 'number date status amount mode reference supplier remarks',
    populate: [['supplier', 'code name']],
    searchFields: ['number', 'reference', 'remarks'],
    partyField: 'supplier',
    partyModel: 'Supplier',
    dateField: 'date',
    amountField: 'amount',
  },
  Supplier: {
    perms: ['purchase.read', 'accounts.read'],
    select: 'code name gstin email phone city state paymentTerms paymentTermDays isActive',
    searchFields: ['code', 'name', 'gstin', 'email', 'city'],
    dateField: 'createdAt',
  },
  Grn: {
    perms: ['purchase.read', 'inventory.read'],
    select: 'number date status qcStatus supplier purchaseOrder supplierDcNumber',
    populate: [['supplier', 'code name'], ['purchaseOrder', 'number']],
    searchFields: ['number', 'supplierDcNumber', 'remarks'],
    partyField: 'supplier',
    partyModel: 'Supplier',
    dateField: 'date',
  },
  GateEntry: {
    perms: ['inventory.read', 'purchase.read'],
    select: 'number date status vehicleNo supplierChallanNo supplier purchaseOrder',
    populate: [['supplier', 'code name'], ['purchaseOrder', 'number']],
    searchFields: ['number', 'vehicleNo', 'supplierChallanNo'],
    partyField: 'supplier',
    partyModel: 'Supplier',
    dateField: 'date',
  },
  SalesOrder: {
    perms: ['sales.read', 'accounts.read'],
    select: 'number date promisedDate status deliveryStatus grandTotal customer customerPoNumber',
    populate: [['customer', 'code name']],
    searchFields: ['number', 'customerPoNumber', 'remarks'],
    partyField: 'customer',
    partyModel: 'Customer',
    dateField: 'date',
    amountField: 'grandTotal',
  },
  Quotation: {
    perms: ['sales.read'],
    select: 'number date validUntil status grandTotal customer',
    populate: [['customer', 'code name']],
    searchFields: ['number', 'remarks'],
    partyField: 'customer',
    partyModel: 'Customer',
    dateField: 'date',
    amountField: 'grandTotal',
  },
  SalesInvoice: {
    perms: ['sales.read', 'accounts.read'],
    select: 'number date dueDate status grandTotal amountReceived outstanding customer salesOrder',
    populate: [['customer', 'code name'], ['salesOrder', 'number']],
    searchFields: ['number', 'remarks'],
    partyField: 'customer',
    partyModel: 'Customer',
    dateField: 'date',
    dueField: 'dueDate',
    amountField: 'grandTotal',
    outstandingField: 'outstanding',
  },
  Customer: {
    perms: ['sales.read', 'accounts.read'],
    select: 'code name gstin email phone city state paymentTermDays isActive',
    searchFields: ['code', 'name', 'gstin', 'email', 'city'],
    dateField: 'createdAt',
  },
  CustomerReceipt: {
    perms: ['accounts.read', 'sales.read'],
    select: 'number date status amount mode reference customer',
    populate: [['customer', 'code name']],
    searchFields: ['number', 'reference', 'remarks'],
    partyField: 'customer',
    partyModel: 'Customer',
    dateField: 'date',
    amountField: 'amount',
  },
  Item: {
    perms: ['inventory.read', 'purchase.read', 'sales.read', 'production.read'],
    select: 'sku name type category materialGroup hsnSac reorderLevel standardCost isActive',
    searchFields: ['sku', 'name', 'category', 'hsnSac'],
    dateField: 'createdAt',
    amountField: 'standardCost',
  },
  StockBalance: {
    perms: ['inventory.read'],
    select: 'item warehouse quantity reserved updatedAt',
    populate: [['item', 'sku name reorderLevel'], ['warehouse', 'code name']],
    searchFields: [],
    dateField: 'updatedAt',
    amountField: 'quantity',
  },
  WorkOrder: {
    perms: ['production.read'],
    select: 'number status productionStage priority quantity producedQty scrapQty plannedStart plannedEnd item salesOrder',
    populate: [['item', 'sku name'], ['salesOrder', 'number']],
    searchFields: ['number', 'remarks'],
    dateField: 'createdAt',
  },
  MaterialRequest: {
    perms: ['purchase.read', 'inventory.read', 'production.read'],
    select: 'number date requiredBy status remarks',
    searchFields: ['number', 'remarks'],
    dateField: 'date',
  },
  Inspection: {
    perms: ['quality.read', 'inventory.read'],
    select: 'number stage verdict inspectedQty acceptedQty rejectedQty referenceNumber createdAt',
    searchFields: ['number', 'referenceNumber'],
    dateField: 'createdAt',
  },
  NationalProject: {
    perms: ['projects.read', 'sales.read', 'purchase.read'],
    select: 'number name clientName tenderNo awardNo poNo site status contractValue awardValue totalBilled totalExpense totalMaterial cashIn cashOut awardDate completionDate',
    searchFields: ['number', 'name', 'clientName', 'tenderNo', 'awardNo', 'poNo', 'site'],
    dateField: 'createdAt',
    amountField: 'contractValue',
    inPaise: ['contractValue', 'awardValue', 'totalBilled', 'totalExpense', 'totalMaterial', 'cashIn', 'cashOut'],
  },
  Expense: {
    perms: ['accounts.read'],
    select: 'number date status category amount description',
    searchFields: ['number', 'category', 'description'],
    dateField: 'date',
    amountField: 'amount',
  },
  Shipment: {
    perms: ['dispatch.read', 'sales.read'],
    select: 'number date status carrier trackingNumber customer',
    populate: [['customer', 'code name']],
    searchFields: ['number', 'carrier', 'trackingNumber'],
    partyField: 'customer',
    partyModel: 'Customer',
    dateField: 'date',
  },
  Employee: {
    perms: ['hr.read', 'admin.read'],
    select: 'code name designation department email phone status joiningDate',
    populate: [['department', 'name']],
    searchFields: ['code', 'name', 'designation', 'email'],
    dateField: 'createdAt',
  },
};

const COLLECTION_ALIASES = new Map([
  ['po', 'PurchaseOrder'], ['pos', 'PurchaseOrder'], ['purchaseorder', 'PurchaseOrder'], ['purchaseorders', 'PurchaseOrder'], ['purchase_order', 'PurchaseOrder'], ['purchase_orders', 'PurchaseOrder'],
  ['bill', 'VendorBill'], ['bills', 'VendorBill'], ['vendorbill', 'VendorBill'], ['vendorbills', 'VendorBill'], ['vendor_bill', 'VendorBill'], ['vendor_bills', 'VendorBill'], ['payable', 'VendorBill'], ['payables', 'VendorBill'],
  ['supplierpayment', 'SupplierPayment'], ['supplierpayments', 'SupplierPayment'], ['supplier_payment', 'SupplierPayment'], ['supplier_payments', 'SupplierPayment'], ['payments', 'SupplierPayment'],
  ['supplier', 'Supplier'], ['suppliers', 'Supplier'], ['vendor', 'Supplier'], ['vendors', 'Supplier'],
  ['grn', 'Grn'], ['grns', 'Grn'],
  ['gateentry', 'GateEntry'], ['gateentries', 'GateEntry'], ['gate_entry', 'GateEntry'], ['gate_entries', 'GateEntry'],
  ['so', 'SalesOrder'], ['sos', 'SalesOrder'], ['salesorder', 'SalesOrder'], ['salesorders', 'SalesOrder'], ['sales_order', 'SalesOrder'], ['sales_orders', 'SalesOrder'],
  ['quotation', 'Quotation'], ['quotations', 'Quotation'], ['quote', 'Quotation'], ['quotes', 'Quotation'],
  ['invoice', 'SalesInvoice'], ['invoices', 'SalesInvoice'], ['salesinvoice', 'SalesInvoice'], ['salesinvoices', 'SalesInvoice'], ['sales_invoice', 'SalesInvoice'], ['sales_invoices', 'SalesInvoice'], ['receivable', 'SalesInvoice'], ['receivables', 'SalesInvoice'],
  ['customer', 'Customer'], ['customers', 'Customer'], ['client', 'Customer'], ['clients', 'Customer'],
  ['receipt', 'CustomerReceipt'], ['receipts', 'CustomerReceipt'], ['customerreceipt', 'CustomerReceipt'], ['customerreceipts', 'CustomerReceipt'], ['customer_receipt', 'CustomerReceipt'],
  ['item', 'Item'], ['items', 'Item'], ['product', 'Item'], ['products', 'Item'], ['material', 'Item'], ['materials', 'Item'],
  ['stock', 'StockBalance'], ['stockbalance', 'StockBalance'], ['stockbalances', 'StockBalance'], ['inventory', 'StockBalance'],
  ['wo', 'WorkOrder'], ['wos', 'WorkOrder'], ['workorder', 'WorkOrder'], ['workorders', 'WorkOrder'], ['work_order', 'WorkOrder'],
  ['mr', 'MaterialRequest'], ['requisition', 'MaterialRequest'], ['materialrequest', 'MaterialRequest'], ['materialrequests', 'MaterialRequest'],
  ['inspection', 'Inspection'], ['inspections', 'Inspection'], ['qc', 'Inspection'],
  ['project', 'NationalProject'], ['projects', 'NationalProject'], ['nationalproject', 'NationalProject'], ['nationalprojects', 'NationalProject'], ['tender', 'NationalProject'], ['tenders', 'NationalProject'],
  ['expense', 'Expense'], ['expenses', 'Expense'],
  ['shipment', 'Shipment'], ['shipments', 'Shipment'], ['dispatch', 'Shipment'],
  ['employee', 'Employee'], ['employees', 'Employee'], ['staff', 'Employee'],
]);

const ALL_DB_PERMS = [...new Set(Object.values(COLLECTIONS).flatMap((c) => c.perms))];
const hasAnyDbPerm = (user) => has(user, 'admin.read', ...ALL_DB_PERMS);

function resolveCollectionName(raw) {
  const key = String(raw || '').trim();
  if (COLLECTIONS[key]) return key;
  const norm = key.toLowerCase().replace(/[\s-]+/g, '');
  return COLLECTION_ALIASES.get(norm) || COLLECTION_ALIASES.get(key.toLowerCase()) || null;
}

export async function queryDatabase({
  collection,
  status,
  search,
  partyName,
  from,
  to,
  period,
  overdueOnly = false,
  minAmount,
  maxAmount,
  sortBy = 'newest',
  groupBy,
  limit = 20,
}, user) {
  const colName = resolveCollectionName(collection);
  if (!colName) {
    throw E(400, `Unknown collection "${collection}". Available collections: ${Object.keys(COLLECTIONS).join(', ')}.`);
  }
  const spec = COLLECTIONS[colName];
  if (!has(user, 'admin.read', ...spec.perms)) {
    throw E(403, `Reading ${colName} requires one of: ${spec.perms.join(', ')}.`);
  }
  const Model = M(colName);
  if (!Model) throw E(404, `Collection ${colName} is not loaded on this server.`);

  const filter = {};
  if (status) {
    const list = String(status).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (list.length === 1) filter.status = list[0];
    else if (list.length > 1) filter.status = { $in: list };
  }

  if (from || to || period) {
    const p = resolvePeriod({ from, to, period });
    filter[spec.dateField || 'createdAt'] = range(p);
  }

  if (overdueOnly && spec.outstandingField && spec.dueField) {
    filter[spec.outstandingField] = { $gt: 0.01 };
    filter[spec.dueField] = { $lt: new Date() };
    if (!filter.status) filter.status = { $in: ['POSTED', 'PARTIAL'] };
  }

  if (spec.amountField && (minAmount != null || maxAmount != null)) {
    const mult = spec.inPaise?.includes(spec.amountField) ? 100 : 1;
    const cond = {};
    if (minAmount != null && Number.isFinite(Number(minAmount))) cond.$gte = Number(minAmount) * mult;
    if (maxAmount != null && Number.isFinite(Number(maxAmount))) cond.$lte = Number(maxAmount) * mult;
    if (Object.keys(cond).length) filter[spec.amountField] = cond;
  }

  if (partyName && spec.partyField && spec.partyModel && M(spec.partyModel)) {
    const rx = new RegExp(escRx(String(partyName).trim().slice(0, 60)), 'i');
    const parties = await M(spec.partyModel).find({ $or: [{ name: rx }, { code: rx }] }).select('_id').limit(40).lean();
    if (!parties.length) return { collection: colName, totalMatched: 0, showing: 0, summary: { totalAmount: 0, totalOutstanding: 0, byStatus: {} }, rows: [] };
    filter[spec.partyField] = { $in: parties.map((p) => p._id) };
  }

  if (search) {
    const term = String(search).trim().slice(0, 60);
    if (term) {
      const rx = new RegExp(escRx(term), 'i');
      const ors = (spec.searchFields || []).map((f) => ({ [f]: rx }));
      if (spec.partyField && spec.partyModel && M(spec.partyModel)) {
        const parties = await M(spec.partyModel).find({ $or: [{ name: rx }, { code: rx }] }).select('_id').limit(30).lean();
        if (parties.length) ors.push({ [spec.partyField]: { $in: parties.map((p) => p._id) } });
      }
      if (colName === 'StockBalance' && M('Item')) {
        const items = await M('Item').find({ $or: [{ sku: rx }, { name: rx }] }).select('_id').limit(40).lean();
        if (items.length) ors.push({ item: { $in: items.map((i) => i._id) } });
      }
      if (ors.length) filter.$or = ors;
    }
  }

  const max = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
  const dateField = spec.dateField || 'createdAt';
  const sort = sortBy === 'oldest' ? { [dateField]: 1, _id: 1 }
    : sortBy === 'amount_desc' && spec.amountField ? { [spec.amountField]: -1, _id: -1 }
      : sortBy === 'amount_asc' && spec.amountField ? { [spec.amountField]: 1, _id: 1 }
        : sortBy === 'due_asc' && spec.dueField ? { [spec.dueField]: 1, _id: 1 }
          : { [dateField]: -1, _id: -1 };

  let q = Model.find(filter).select(spec.select).sort(sort).limit(max);
  for (const [field, sel] of spec.populate || []) q = q.populate(field, sel);

  const amountScale = spec.inPaise?.includes(spec.amountField) ? 100 : 1;
  const aggPromise = Model.aggregate([
    { $match: filter },
    {
      $group: {
        _id: '$status',
        count: { $sum: 1 },
        amount: spec.amountField ? { $sum: { $ifNull: [`$${spec.amountField}`, 0] } } : { $sum: 0 },
        outstanding: spec.outstandingField ? { $sum: { $ifNull: [`$${spec.outstandingField}`, 0] } } : { $sum: 0 },
      },
    },
  ]);

  const partyGroupPromise = groupBy === 'party' && spec.partyField
    ? Model.aggregate([
      { $match: filter },
      {
        $group: {
          _id: `$${spec.partyField}`,
          count: { $sum: 1 },
          amount: spec.amountField ? { $sum: { $ifNull: [`$${spec.amountField}`, 0] } } : { $sum: 0 },
          outstanding: spec.outstandingField ? { $sum: { $ifNull: [`$${spec.outstandingField}`, 0] } } : { $sum: 0 },
        },
      },
      { $sort: { amount: -1, count: -1 } },
      { $limit: 25 },
    ])
    : Promise.resolve(null);

  const [rowsRaw, statusBuckets, partyBuckets] = await Promise.all([q.lean(), aggPromise, partyGroupPromise]);

  const rows = rowsRaw.map((doc) => {
    const out = { ...doc };
    if (spec.inPaise) {
      for (const f of spec.inPaise) if (typeof out[f] === 'number') out[f] = r2(out[f] / 100);
    }
    return out;
  });

  const totalMatched = statusBuckets.reduce((s, b) => s + b.count, 0);
  const totalAmount = r2(statusBuckets.reduce((s, b) => s + (b.amount || 0), 0) / amountScale);
  const totalOutstanding = r2(statusBuckets.reduce((s, b) => s + (b.outstanding || 0), 0));
  const byStatus = {};
  for (const b of statusBuckets) {
    byStatus[b._id || 'UNSPECIFIED'] = {
      count: b.count,
      ...(spec.amountField ? { amount: r2((b.amount || 0) / amountScale) } : {}),
      ...(spec.outstandingField ? { outstanding: r2(b.outstanding || 0) } : {}),
    };
  }

  let groups = undefined;
  if (groupBy === 'status') {
    groups = Object.entries(byStatus).map(([k, v]) => ({ status: k, ...v }));
  } else if (groupBy === 'party' && partyBuckets) {
    const ids = partyBuckets.map((b) => b._id).filter(Boolean);
    const names = spec.partyModel && M(spec.partyModel) && ids.length
      ? new Map((await M(spec.partyModel).find({ _id: { $in: ids } }).select('name code').lean()).map((p) => [S(p._id), p.name]))
      : new Map();
    groups = partyBuckets.map((b) => ({
      party: names.get(S(b._id)) || 'Unassigned',
      count: b.count,
      ...(spec.amountField ? { amount: r2((b.amount || 0) / amountScale) } : {}),
      ...(spec.outstandingField ? { outstanding: r2(b.outstanding || 0) } : {}),
    }));
  }

  return {
    collection: colName,
    currency: 'INR',
    totalMatched,
    showing: rows.length,
    summary: {
      totalAmount: spec.amountField ? totalAmount : undefined,
      totalOutstanding: spec.outstandingField ? totalOutstanding : undefined,
      byStatus,
    },
    ...(groups ? { groups } : {}),
    rows,
  };
}

export async function poPaymentTermsTool({ poNumber, view = 'unbilled', search, limit = 25 } = {}, user) {
  if (!has(user, 'purchase.read', 'accounts.read', 'admin.read')) {
    throw E(403, 'Reading PO payment terms requires purchase.read or accounts.read.');
  }
  const { listPoPaymentTerms, poPaymentSchedule } = await import('./procurement/poPaymentTerms.js');
  if (poNumber) {
    const rx = new RegExp(`^${escRx(String(poNumber).trim())}$`, 'i');
    const po = await M('PurchaseOrder').findOne({ number: rx }).select('_id number').lean();
    if (!po) return { found: false, note: `Purchase order ${poNumber} not found in this plant.` };
    return { found: true, ...(await poPaymentSchedule(S(po._id))) };
  }
  const data = await listPoPaymentTerms({ view, search, limit: Math.min(40, Math.max(1, Number(limit) || 25)) });
  return {
    view,
    summary: data.summary,
    orders: data.rows.map((r) => ({
      poNumber: r.purchaseOrder.number,
      supplier: r.purchaseOrder.supplier?.name || null,
      status: r.purchaseOrder.status,
      receiptState: r.purchaseOrder.receiptState,
      receivedPct: r.purchaseOrder.receivedPct,
      paymentTerms: r.purchaseOrder.paymentTerms || (r.purchaseOrder.paymentTermDays != null ? `${r.purchaseOrder.paymentTermDays} days` : 'Standard'),
      poValue: r.totals.poGrandTotal,
      billed: r.totals.totalBilled,
      paid: r.totals.totalPaid,
      balanceToBill: r.totals.balanceToBill,
      hasOverdue: r.hasOverdue,
      nextMilestone: r.nextDue ? {
        label: r.nextDue.label,
        percentage: r.nextDue.percentage,
        amount: r.nextDue.amount,
        dueDate: r.nextDue.dueDate?.slice(0, 10),
        status: r.nextDue.status,
        overdue: r.nextDue.overdue,
      } : null,
      milestones: r.milestones.map((m) => ({
        label: m.label,
        percentage: m.percentage,
        amount: m.amount,
        dueDate: m.dueDate?.slice(0, 10),
        status: m.status,
        overdue: m.overdue,
        billNumber: m.bill?.number || null,
        evidenceFiles: m.bill?.evidenceCount || 0,
      })),
    })),
  };
}

export async function partyLedgerSummary({ side = 'supplier', query } = {}, user) {
  const isSupplier = String(side || 'supplier').toLowerCase().startsWith('sup');
  if (isSupplier && !has(user, 'accounts.read', 'purchase.read', 'admin.read')) {
    throw E(403, 'Supplier ledger summary requires accounts.read or purchase.read.');
  }
  if (!isSupplier && !has(user, 'accounts.read', 'sales.read', 'admin.read')) {
    throw E(403, 'Customer ledger summary requires accounts.read or sales.read.');
  }
  const PartyModel = M(isSupplier ? 'Supplier' : 'Customer');
  const q = String(query || '').trim().slice(0, 60);
  if (!q) throw E(400, `Provide a ${isSupplier ? 'supplier' : 'customer'} name or code.`);
  const rx = new RegExp(escRx(q), 'i');
  const matches = await PartyModel.find({ $or: [{ name: rx }, { code: rx }, { gstin: rx }] })
    .select('code name gstin paymentTerms paymentTermDays')
    .limit(10)
    .lean();
  if (!matches.length) return { found: false, note: `No ${isSupplier ? 'supplier' : 'customer'} matching "${q}".` };

  const party = matches.find((m) => m.name.toLowerCase() === q.toLowerCase() || m.code?.toLowerCase() === q.toLowerCase()) || matches[0];
  const now = new Date();

  if (isSupplier) {
    const [bills, payments, openPos] = await Promise.all([
      M('VendorBill').find({ supplier: party._id, status: { $nin: ['CANCELLED', 'REJECTED'] } })
        .select('number supplierBillNo date dueDate status billingMode paymentTerm grandTotal amountPaid outstanding purchaseOrder')
        .populate('purchaseOrder', 'number')
        .sort({ date: -1 })
        .limit(50)
        .lean(),
      M('SupplierPayment').find({ supplier: party._id, status: { $nin: ['CANCELLED', 'REJECTED'] } })
        .select('number date status amount mode reference')
        .sort({ date: -1 })
        .limit(30)
        .lean(),
      M('PurchaseOrder').find({ supplier: party._id, status: { $in: ['APPROVED', 'RELEASED', 'PARTIAL'] } })
        .select('number date grandTotal paymentTerms receiptStatus billingStatus')
        .sort({ date: -1 })
        .limit(20)
        .lean(),
    ]);
    const totalBilled = r2(bills.reduce((s, b) => s + Number(b.grandTotal || 0), 0));
    const totalPaid = r2(payments.filter((p) => ['POSTED', 'COMPLETED', 'CLOSED'].includes(p.status)).reduce((s, p) => s + Number(p.amount || 0), 0));
    const openPayable = r2(bills.filter((b) => ['POSTED', 'PARTIAL'].includes(b.status)).reduce((s, b) => s + Number(b.outstanding || 0), 0));
    const overdueBills = bills.filter((b) => ['POSTED', 'PARTIAL'].includes(b.status) && Number(b.outstanding || 0) > 0.01 && b.dueDate && new Date(b.dueDate) < now);
    return {
      found: true,
      side: 'supplier',
      party,
      otherMatches: matches.length > 1 ? matches.slice(1).map((m) => `${m.name} (${m.code})`) : [],
      summary: {
        billCount: bills.length,
        paymentCount: payments.length,
        openPoCount: openPos.length,
        totalBilled,
        totalPaid,
        openPayable,
        overdueCount: overdueBills.length,
        overdueAmount: r2(overdueBills.reduce((s, b) => s + Number(b.outstanding || 0), 0)),
      },
      recentBills: bills.slice(0, 12).map((b) => ({
        number: b.number, supplierBillNo: b.supplierBillNo, poNumber: b.purchaseOrder?.number || null,
        date: b.date?.toISOString?.().slice(0, 10), dueDate: b.dueDate?.toISOString?.().slice(0, 10),
        status: b.status, term: b.paymentTerm?.label || null, total: r2(b.grandTotal), paid: r2(b.amountPaid), outstanding: r2(b.outstanding),
      })),
      recentPayments: payments.slice(0, 10).map((p) => ({
        number: p.number, date: p.date?.toISOString?.().slice(0, 10), status: p.status, amount: r2(p.amount), mode: p.mode, reference: p.reference,
      })),
      openPurchaseOrders: openPos.slice(0, 10),
    };
  }

  const [invoices, receipts, openSos] = await Promise.all([
    M('SalesInvoice').find({ customer: party._id, status: { $nin: ['CANCELLED', 'REJECTED'] } })
      .select('number date dueDate status grandTotal amountReceived outstanding')
      .sort({ date: -1 })
      .limit(50)
      .lean(),
    M('CustomerReceipt').find({ customer: party._id, status: { $nin: ['CANCELLED', 'REJECTED'] } })
      .select('number date status amount mode reference')
      .sort({ date: -1 })
      .limit(30)
      .lean(),
    M('SalesOrder').find({ customer: party._id, ...openSalesFilter() })
      .select('number date grandTotal deliveryStatus')
      .sort({ date: -1 })
      .limit(20)
      .lean(),
  ]);
  const totalInvoiced = r2(invoices.reduce((s, i) => s + Number(i.grandTotal || 0), 0));
  const totalReceived = r2(receipts.filter((r) => ['POSTED', 'COMPLETED', 'CLOSED'].includes(r.status)).reduce((s, r) => s + Number(r.amount || 0), 0));
  const openReceivable = r2(invoices.filter((i) => ['POSTED', 'PARTIAL'].includes(i.status)).reduce((s, i) => s + Number(i.outstanding || 0), 0));
  const overdueInvoices = invoices.filter((i) => ['POSTED', 'PARTIAL'].includes(i.status) && Number(i.outstanding || 0) > 0.01 && i.dueDate && new Date(i.dueDate) < now);
  return {
    found: true,
    side: 'customer',
    party,
    otherMatches: matches.length > 1 ? matches.slice(1).map((m) => `${m.name} (${m.code})`) : [],
    summary: {
      invoiceCount: invoices.length,
      receiptCount: receipts.length,
      openSoCount: openSos.length,
      totalInvoiced,
      totalReceived,
      openReceivable,
      overdueCount: overdueInvoices.length,
      overdueAmount: r2(overdueInvoices.reduce((s, i) => s + Number(i.outstanding || 0), 0)),
    },
    recentInvoices: invoices.slice(0, 12).map((i) => ({
      number: i.number, date: i.date?.toISOString?.().slice(0, 10), dueDate: i.dueDate?.toISOString?.().slice(0, 10),
      status: i.status, total: r2(i.grandTotal), received: r2(i.amountReceived), outstanding: r2(i.outstanding),
    })),
    recentReceipts: receipts.slice(0, 10),
    openSalesOrders: openSos.slice(0, 10),
  };
}

export async function inventoryLookup({ query, lowStockOnly = false, limit = 25 } = {}, user) {
  if (!has(user, 'inventory.read', 'admin.read')) {
    throw E(403, 'Inventory lookup requires inventory.read.');
  }
  const max = Math.max(1, Math.min(50, Math.floor(Number(limit) || 25)));
  const itemFilter = { isActive: { $ne: false } };
  if (query) {
    const rx = new RegExp(escRx(String(query).trim().slice(0, 60)), 'i');
    itemFilter.$or = [{ sku: rx }, { name: rx }, { category: rx }, { hsnSac: rx }];
  }
  if (lowStockOnly) itemFilter.reorderLevel = { $gt: 0 };

  const items = await M('Item').find(itemFilter)
    .select('sku name type category reorderLevel standardCost')
    .limit(lowStockOnly ? 250 : max)
    .lean();
  if (!items.length) return { count: 0, items: [] };

  const balances = await M('StockBalance').find({ item: { $in: items.map((i) => i._id) } })
    .populate('warehouse', 'code name')
    .lean();
  const byItem = new Map();
  for (const b of balances) {
    const k = S(b.item);
    if (!byItem.has(k)) byItem.set(k, []);
    byItem.get(k).push({ warehouse: b.warehouse?.code || b.warehouse?.name || 'WH', qty: r2(b.quantity), reserved: r2(b.reserved) });
  }

  let rows = items.map((it) => {
    const whs = byItem.get(S(it._id)) || [];
    const onHand = r2(whs.reduce((s, w) => s + w.qty, 0));
    const reserved = r2(whs.reduce((s, w) => s + w.reserved, 0));
    const reorderLevel = Number(it.reorderLevel || 0);
    return {
      sku: it.sku,
      name: it.name,
      type: it.type,
      category: it.category || null,
      onHand,
      reserved,
      available: r2(onHand - reserved),
      reorderLevel,
      belowReorder: reorderLevel > 0 && onHand <= reorderLevel,
      warehouses: whs.filter((w) => w.qty !== 0 || w.reserved !== 0),
    };
  });

  if (lowStockOnly) rows = rows.filter((r) => r.belowReorder);
  rows = rows.slice(0, max);
  return { count: rows.length, lowStockOnly, items: rows };
}

export async function databaseOverview(args, user) {
  if (!hasAnyDbPerm(user)) throw E(403, 'Database overview requires read access to at least one ERP module.');
  const now = new Date();
  const out = { generatedAt: now.toISOString(), currency: 'INR', modules: {} };
  const tasks = [];

  if (has(user, 'purchase.read', 'accounts.read', 'admin.read') && M('PurchaseOrder')) {
    tasks.push((async () => {
      const [total, openAgg] = await Promise.all([
        M('PurchaseOrder').countDocuments({}),
        M('PurchaseOrder').aggregate([
          { $match: openPurchaseFilter() },
          { $group: { _id: null, count: { $sum: 1 }, value: { $sum: { $ifNull: ['$grandTotal', 0] } } } },
        ]),
      ]);
      out.modules.purchaseOrders = { total, openCount: openAgg[0]?.count || 0, openValue: r2(openAgg[0]?.value || 0) };
    })());
  }

  if (has(user, 'accounts.read', 'purchase.read', 'admin.read') && M('VendorBill')) {
    tasks.push((async () => {
      const [total, draftCount, unpaidAgg, overdueAgg] = await Promise.all([
        M('VendorBill').countDocuments({ status: { $nin: ['CANCELLED', 'REJECTED'] } }),
        M('VendorBill').countDocuments({ status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] } }),
        M('VendorBill').aggregate([
          { $match: { status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.01 } } },
          { $group: { _id: null, count: { $sum: 1 }, outstanding: { $sum: '$outstanding' } } },
        ]),
        M('VendorBill').aggregate([
          { $match: { status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.01 }, dueDate: { $lt: now } } },
          { $group: { _id: null, count: { $sum: 1 }, outstanding: { $sum: '$outstanding' } } },
        ]),
      ]);
      out.modules.vendorBills = {
        total,
        openDrafts: draftCount,
        unpaidCount: unpaidAgg[0]?.count || 0,
        totalPayable: r2(unpaidAgg[0]?.outstanding || 0),
        overdueCount: overdueAgg[0]?.count || 0,
        overduePayable: r2(overdueAgg[0]?.outstanding || 0),
      };
    })());
  }

  if (has(user, 'sales.read', 'accounts.read', 'admin.read') && M('SalesOrder')) {
    tasks.push((async () => {
      const [total, openAgg] = await Promise.all([
        M('SalesOrder').countDocuments({}),
        M('SalesOrder').aggregate([
          { $match: openSalesFilter() },
          { $group: { _id: null, count: { $sum: 1 }, value: { $sum: { $ifNull: ['$grandTotal', 0] } } } },
        ]),
      ]);
      out.modules.salesOrders = { total, openCount: openAgg[0]?.count || 0, openValue: r2(openAgg[0]?.value || 0) };
    })());
  }

  if (has(user, 'sales.read', 'accounts.read', 'admin.read') && M('SalesInvoice')) {
    tasks.push((async () => {
      const [total, unpaidAgg, overdueAgg] = await Promise.all([
        M('SalesInvoice').countDocuments({ status: { $nin: ['CANCELLED', 'REJECTED'] } }),
        M('SalesInvoice').aggregate([
          { $match: { status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.01 } } },
          { $group: { _id: null, count: { $sum: 1 }, outstanding: { $sum: '$outstanding' } } },
        ]),
        M('SalesInvoice').aggregate([
          { $match: { status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.01 }, dueDate: { $lt: now } } },
          { $group: { _id: null, count: { $sum: 1 }, outstanding: { $sum: '$outstanding' } } },
        ]),
      ]);
      out.modules.salesInvoices = {
        total,
        unpaidCount: unpaidAgg[0]?.count || 0,
        totalReceivable: r2(unpaidAgg[0]?.outstanding || 0),
        overdueCount: overdueAgg[0]?.count || 0,
        overdueReceivable: r2(overdueAgg[0]?.outstanding || 0),
      };
    })());
  }

  if (has(user, 'inventory.read', 'admin.read') && M('Item')) {
    tasks.push((async () => {
      const [items, openGates, stockedSkus] = await Promise.all([
        M('Item').countDocuments({ isActive: { $ne: false } }),
        M('GateEntry') ? M('GateEntry').countDocuments({ status: { $in: ['ARRIVED', 'PARTIAL'] } }) : 0,
        M('StockBalance') ? M('StockBalance').countDocuments({ quantity: { $gt: 0 } }) : 0,
      ]);
      out.modules.inventory = { activeItems: items, stockedLines: stockedSkus, openGateEntries: openGates };
    })());
  }

  if (has(user, 'production.read', 'admin.read') && M('WorkOrder')) {
    tasks.push((async () => {
      const [openWorkOrders, activeWorkOrders] = await Promise.all([
        M('WorkOrder').countDocuments(openWorkFilter()),
        M('WorkOrder').countDocuments(activeWorkFilter()),
      ]);
      out.modules.production = { openWorkOrders, activeWorkOrders };
    })());
  }

  if (has(user, 'projects.read', 'sales.read', 'purchase.read', 'admin.read') && M('NationalProject')) {
    tasks.push((async () => {
      const agg = await M('NationalProject').aggregate([
        { $group: { _id: null, count: { $sum: 1 }, contractPaise: { $sum: { $ifNull: ['$contractValue', 0] } }, expensePaise: { $sum: { $ifNull: ['$totalExpense', 0] } } } },
      ]);
      if (agg[0]?.count) {
        out.modules.projects = {
          count: agg[0].count,
          totalContractValue: r2((agg[0].contractPaise || 0) / 100),
          totalExpense: r2((agg[0].expensePaise || 0) / 100),
        };
      }
    })());
  }

  if (has(user, 'approvals.read', 'admin.read') && M('ApprovalRequest')) {
    tasks.push((async () => {
      const pending = await M('ApprovalRequest').countDocuments({ status: 'PENDING' });
      out.modules.approvals = { pending };
    })());
  }

  await Promise.all(tasks);
  return out;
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
  // Exact counts precede the capped samples, even when a provider truncates a large response.
  const ctx = { generatedAt: new Date().toISOString(), counts: {} };
  const want = (t) => !topics.length || topics.includes(t);

  if (can('inventory.read') && want('stock')) {
    const balances = await M('StockBalance').find({ quantity: { $gt: 0 } }).populate('item', 'sku name reorderLevel').populate('warehouse', 'code').limit(200).lean();
    ctx.stock = balances.map((b) => ({ sku: b.item?.sku, name: b.item?.name, warehouse: b.warehouse?.code, qty: b.quantity, reserved: b.reserved, reorderLevel: b.item?.reorderLevel }));
    ctx.lowStock = ctx.stock.filter((s) => s.reorderLevel > 0 && s.qty <= s.reorderLevel);
  }
  if (can('sales.read') && want('sales')) {
    [ctx.counts.openSalesOrders, ctx.openSalesOrders] = await Promise.all([
      M('SalesOrder').countDocuments(openSalesFilter()),
      M('SalesOrder').find(openSalesFilter()).populate('customer', 'name')
        .select('number date promisedDate grandTotal status confirmedAt deliveryStatus invoiceStatus dispatchStatus').limit(100).lean(),
    ]);
  }
  if (can('purchase.read') && want('purchase')) {
    [ctx.counts.openPurchaseOrders, ctx.openPurchaseOrders] = await Promise.all([
      M('PurchaseOrder').countDocuments(openPurchaseFilter()),
      M('PurchaseOrder').find(openPurchaseFilter()).populate('supplier', 'name')
        .select('number date expectedDate grandTotal status receiptStatus').limit(100).lean(),
    ]);
  }
  if (can('production.read') && want('production')) {
    [ctx.counts.openWorkOrders, ctx.counts.activeWorkOrders, ctx.workOrders] = await Promise.all([
      M('WorkOrder').countDocuments(openWorkFilter()),
      M('WorkOrder').countDocuments(activeWorkFilter()),
      M('WorkOrder').find(openWorkFilter()).populate('item', 'sku name')
        .select('number quantity producedQty scrapQty plannedEnd status priority').limit(100).lean(),
    ]);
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


export async function operationalHealthAudit(args, user) {
  if (!hasAnyDbPerm(user)) throw E(403, 'Operational health audit requires read access to at least one ERP module.');
  const now = new Date();
  const twoDaysAgo = new Date(now.getTime() - 2 * 864e5);
  const threeDaysAgo = new Date(now.getTime() - 3 * 864e5);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 864e5);
  const today = istDay(now);

  const findings = [];
  const metrics = {};
  const tasks = [];

  if (has(user, 'accounts.read', 'purchase.read', 'admin.read') && M('VendorBill')) {
    tasks.push((async () => {
      const [overdueBills, draftBills] = await Promise.all([
        M('VendorBill').find({ status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.01 }, dueDate: { $lt: now } })
          .select('number dueDate outstanding supplier').populate('supplier', 'name').sort({ outstanding: -1 }).limit(10).lean(),
        M('VendorBill').countDocuments({ status: { $in: ['DRAFT', 'PENDING_APPROVAL'] }, createdAt: { $lt: threeDaysAgo } }),
      ]);
      const overdueTotal = r2(overdueBills.reduce((s, b) => s + Number(b.outstanding || 0), 0));
      metrics.payables = { overdueCount: overdueBills.length, overdueTotal, staleDraftsOver3d: draftBills };
      if (overdueBills.length) {
        findings.push({
          area: 'Finance · Payables', severity: 'HIGH',
          signal: `${overdueBills.length} posted vendor bill(s) are overdue totalling ₹${overdueTotal.toLocaleString('en-IN')}.`,
          examples: overdueBills.slice(0, 4).map((b) => `${b.number} (${b.supplier?.name || 'Supplier'} · ₹${r2(b.outstanding)})`),
          suggestion: 'Prioritise supplier payments by critical material dependency and attach UTR receipts on each Vendor Bill so Supplier Ledgers stay audit-ready.',
        });
      }
      if (draftBills > 0) {
        findings.push({
          area: 'Finance · Vendor Bills', severity: 'MEDIUM',
          signal: `${draftBills} draft vendor bill(s) have been sitting unposted for over 3 days.`,
          suggestion: 'Review forwarded bills in the Accounts Inbox and clear any rate/match exceptions to keep payable aging accurate.',
        });
      }
    })());
  }

  if (has(user, 'purchase.read', 'accounts.read', 'admin.read') && M('PurchaseOrder')) {
    tasks.push((async () => {
      const { listPoPaymentTerms } = await import('./procurement/poPaymentTerms.js');
      const [terms, stuckApprovalPos] = await Promise.all([
        listPoPaymentTerms({ view: 'due', limit: 25 }).catch(() => ({ rows: [], summary: {} })),
        M('PurchaseOrder').countDocuments({ status: 'PENDING_APPROVAL', createdAt: { $lt: twoDaysAgo } }),
      ]);
      metrics.procurement = {
        dueMilestones: terms.summary?.dueMilestones || 0,
        overduePoCount: terms.summary?.overduePos || 0,
        unbilledPoBalance: terms.summary?.balanceToBill || 0,
        posWaitingApprovalOver2d: stuckApprovalPos,
      };
      if ((terms.summary?.dueMilestones || 0) > 0) {
        findings.push({
          area: 'Purchase · PO Payment Terms', severity: terms.summary?.overduePos ? 'HIGH' : 'MEDIUM',
          signal: `${terms.summary.dueMilestones} PO payment-term milestone(s) are due now (${terms.summary.overduePos || 0} overdue), with ₹${r2(terms.summary.balanceToBill).toLocaleString('en-IN')} unbilled balance across issued POs.`,
          examples: (terms.rows || []).slice(0, 4).map((r) => `${r.purchaseOrder.number} (${r.purchaseOrder.supplier?.name || 'Supplier'} · next ₹${r.nextDue?.amount || 0})`),
          suggestion: 'Use the PO Payment Terms Tracker on Vendor Bills or PO Detail to auto-create milestone bills and email accounts@nemrgroup.com before suppliers hold dispatches.',
        });
      }
      if (stuckApprovalPos > 0) {
        findings.push({
          area: 'Purchase · Approvals', severity: 'MEDIUM',
          signal: `${stuckApprovalPos} purchase order(s) have waited over 48 hours for approval.`,
          suggestion: 'Tighten approval turnaround SLA or assign backup approvers so raw-material lead times do not slip.',
        });
      }
    })());
  }

  if (has(user, 'sales.read', 'accounts.read', 'admin.read') && M('SalesInvoice')) {
    tasks.push((async () => {
      const [overdueInv, lateSos] = await Promise.all([
        M('SalesInvoice').find({ status: { $in: ['POSTED', 'PARTIAL'] }, outstanding: { $gt: 0.01 }, dueDate: { $lt: now } })
          .select('number dueDate outstanding customer').populate('customer', 'name').sort({ outstanding: -1 }).limit(10).lean(),
        M('SalesOrder') ? M('SalesOrder').countDocuments({ ...openSalesFilter(), promisedDate: { $lt: now } }) : 0,
      ]);
      const overdueRecv = r2(overdueInv.reduce((s, i) => s + Number(i.outstanding || 0), 0));
      metrics.salesAndCashIn = { overdueInvoiceCount: overdueInv.length, overdueReceivables: overdueRecv, salesOrdersPastPromisedDate: lateSos };
      if (overdueInv.length) {
        findings.push({
          area: 'Sales & Finance · Receivables', severity: 'HIGH',
          signal: `${overdueInv.length} customer invoice(s) are overdue totalling ₹${overdueRecv.toLocaleString('en-IN')}.`,
          examples: overdueInv.slice(0, 4).map((i) => `${i.number} (${i.customer?.name || 'Customer'} · ₹${r2(i.outstanding)})`),
          suggestion: 'Schedule automated payment follow-ups on the top overdue accounts and require advance/milestone payments on repeat slow payers.',
        });
      }
      if (lateSos > 0) {
        findings.push({
          area: 'Sales · On-Time Delivery', severity: 'HIGH',
          signal: `${lateSos} open sales order(s) are past their promised delivery date.`,
          suggestion: 'Review blocked material shortages or work-order stages on late orders and proactively communicate revised dates to customers.',
        });
      }
    })());
  }

  if (has(user, 'inventory.read', 'admin.read') && M('Item') && M('StockBalance')) {
    tasks.push((async () => {
      const [negCount, openGatesOld, zeroReorderMissing, overdueRgp] = await Promise.all([
        M('StockBalance').countDocuments({ quantity: { $lt: 0 } }),
        M('GateEntry') ? M('GateEntry').countDocuments({ gateStatus: { $in: ['OPEN', 'RECEIVED'] }, createdAt: { $lt: twoDaysAgo } }) : 0,
        M('Item').countDocuments({ isActive: { $ne: false }, $or: [{ reorderLevel: { $exists: false } }, { reorderLevel: 0 }] }),
        M('GatePass') ? M('GatePass').countDocuments({ type: 'RGP', status: { $in: ['DISPATCHED', 'OUT', 'PARTIAL_RETURN'] }, expectedReturnDate: { $lt: now } }) : 0,
      ]);
      metrics.storeAndGate = {
        negativeStockLines: negCount,
        gateEntriesPendingOver2d: openGatesOld,
        itemsWithoutReorderLevel: zeroReorderMissing,
        overdueReturnableGatePasses: overdueRgp,
      };
      if (negCount > 0) {
        findings.push({
          area: 'Store · Inventory Accuracy', severity: 'CRITICAL',
          signal: `${negCount} stock balance line(s) are negative.`,
          suggestion: 'Run Store › Stock check to trace unposted GRNs or excess issues and reconcile with a physical cycle count.',
        });
      }
      if (openGatesOld > 0) {
        findings.push({
          area: 'Gate & Store · Receiving Bottleneck', severity: 'MEDIUM',
          signal: `${openGatesOld} gate entr(ies) have been open for more than 2 days without full GRN closure.`,
          suggestion: 'Clear pending GRNs or close short deliveries on partial trucks so stock and PO receivable balances stay accurate.',
        });
      }
      if (overdueRgp > 0) {
        findings.push({
          area: 'Gate & Store · Returnable Material', severity: 'MEDIUM',
          signal: `${overdueRgp} returnable gate pass(es) (RGP) are past their expected return date.`,
          suggestion: 'Follow up with vendors/job-workers on overdue RGPs in Store › Overdue returns to avoid material loss.',
        });
      }
      if (zeroReorderMissing > 20) {
        findings.push({
          area: 'Store · Reorder Planning', severity: 'LOW',
          signal: `${zeroReorderMissing} active items have no reorder level configured (so Low Stock alerts stay at 0).`,
          suggestion: 'Configure reorder levels on your top A-class / fast-moving materials so automated low-stock alerts prevent production stoppages.',
        });
      }
    })());
  }

  if (has(user, 'production.read', 'admin.read') && M('WorkOrder')) {
    tasks.push((async () => {
      const [lateWo, qcFails] = await Promise.all([
        M('WorkOrder').countDocuments({ status: { $in: ['RELEASED', 'PARTIAL', 'IN_PROGRESS'] }, plannedEnd: { $lt: now } }),
        has(user, 'quality.read', 'admin.read') && M('Inspection')
          ? M('Inspection').countDocuments({ verdict: { $in: ['FAIL', 'PARTIAL'] }, createdAt: { $gte: thirtyDaysAgo } })
          : 0,
      ]);
      metrics.productionAndQuality = { overdueWorkOrders: lateWo, qcRejectionsLast30d: qcFails };
      if (lateWo > 0) {
        findings.push({
          area: 'Production', severity: 'HIGH',
          signal: `${lateWo} active work order(s) are past their planned completion date.`,
          suggestion: 'Check WO material shortages and machine breakdowns first, then re-sequence shifts on critical customer orders.',
        });
      }
      if (qcFails > 0) {
        findings.push({
          area: 'Quality', severity: 'MEDIUM',
          signal: `${qcFails} QC inspection(s) failed or partially passed in the last 30 days.`,
          suggestion: 'Group failures by supplier or work center to fix root causes rather than reworking repeatedly.',
        });
      }
    })());
  }

  if (has(user, 'hr.read', 'admin.read') && M('Employee')) {
    tasks.push((async () => {
      const [activeEmps, markedToday, pendingLeave, joinVerify, missingStatutory] = await Promise.all([
        M('Employee').countDocuments({ status: { $in: ['ACTIVE', 'ON_NOTICE'] } }),
        M('AttendanceDay') ? M('AttendanceDay').countDocuments({ day: today }) : 0,
        M('LeaveRequest') ? M('LeaveRequest').countDocuments({ status: 'PENDING' }) : 0,
        M('Employee').countDocuments({ 'onboarding.status': 'SUBMITTED' }),
        M('Employee').countDocuments({ status: { $in: ['ACTIVE', 'ON_NOTICE'] }, $or: [{ 'statutory.pan': null }, { 'statutory.pan': '' }, { 'bank.accountLast4': null }] }),
      ]);
      metrics.hr = {
        activeHeadcount: activeEmps,
        attendanceMarkedToday: markedToday,
        unmarkedToday: Math.max(0, activeEmps - markedToday),
        pendingLeaveRequests: pendingLeave,
        joinersAwaitingVerification: joinVerify,
        employeesMissingPanOrBank: missingStatutory,
      };
      if (activeEmps > 0 && markedToday === 0) {
        findings.push({
          area: 'HR · Attendance', severity: 'MEDIUM',
          signal: `0 of ${activeEmps} employees have attendance marked in HR today (${today}).`,
          suggestion: 'Sync Biometric punches into HR Attendance or use "Mark visible unmarked as present" so daily headcount and payroll muster stay accurate.',
        });
      }
      if (joinVerify > 0 || missingStatutory > 0) {
        findings.push({
          area: 'HR · Onboarding & Compliance', severity: 'LOW',
          signal: `${joinVerify} joiner(s) awaiting HR verification; ${missingStatutory} employee(s) missing PAN or bank details.`,
          suggestion: 'Complete onboarding verification and statutory KYC fields early to prevent month-end payroll delays.',
        });
      }
    })());
  }

  await Promise.all(tasks);
  const rank = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  findings.sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));

  return {
    auditedAt: now.toISOString(),
    todayIst: today,
    currency: 'INR',
    findingCount: findings.length,
    metrics,
    findings,
  };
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
    parameters: { type: 'object', properties: { day: date('Day'), period, department: {
      type: ['string', 'null'], description: 'Department name or code. Omit or use null for all departments.',
    } } }, run: teamActivity,
  },
  { name: 'list_reports', description: 'List the reports available in the Report Centre (sales register, GST, purchase, stock movement, production output …).', parameters: { type: 'object', properties: {} }, run: listReports },
  {
    name: 'run_report', description: 'Run one Report Centre report for a period and return its rows and totals. Call list_reports first if unsure of the key.',
    parameters: { type: 'object', properties: { key: { type: 'string' }, period, from: date('Start day'), to: date('End day') }, required: ['key'] }, run: runReportTool,
  },
  {
    name: 'business_snapshot', description: 'Current position across the plant, limited to what the asker may see: open sales and purchase orders, stock and low stock, open work orders including those awaiting Design, active and overdue work orders, pending approvals, overdue receivables and payables, machines down, recent QC rejections.',
    parameters: { type: 'object', properties: { topics: { type: 'array', items: { type: 'string', enum: ['stock', 'sales', 'purchase', 'production', 'approvals', 'accounts', 'machines', 'quality'] } } } },
    run: ({ topics } = {}, user) => buildContext(user, Array.isArray(topics) ? topics : []),
  },
  {
    name: 'find_document', description: 'Look up any document by its number (SO, quotation, sales invoice, receipt, PO, vendor bill, supplier payment, GRN, gate entry, work order, requisition, inspection, shipment, project) with its status and recent history.',
    parameters: { type: 'object', properties: { number: { type: 'string' } }, required: ['number'] }, run: findDocument,
  },
  {
    name: 'database_overview',
    description: 'Live MongoDB overview of counts and financial totals (₹) across all ERP collections the caller is permitted to read: Purchase Orders, Vendor Bills/Payables, Sales Orders, Sales Invoices/Receivables, Inventory, Work Orders, National Projects, and Pending Approvals.',
    parameters: { type: 'object', properties: {} },
    run: databaseOverview,
  },
  {
    name: 'operational_health_audit',
    description: 'Run a live operational health & bottleneck audit across all permitted ERP modules (overdue payables/receivables, due PO payment-term milestones, stale approvals, negative stock, missing reorder levels, slow gate entries, overdue RGPs, late work orders, QC failures, HR attendance & compliance gaps). Call this whenever the user asks for ideas, improvements, bottlenecks, audit, or how to optimize the business.',
    parameters: { type: 'object', properties: {} },
    run: operationalHealthAudit,
  },
  {
    name: 'query_database',
    description: 'Safe read-only MongoDB query and aggregation over live ERP collections (PurchaseOrder, VendorBill, SupplierPayment, Supplier, Grn, GateEntry, SalesOrder, Quotation, SalesInvoice, Customer, CustomerReceipt, Item, StockBalance, WorkOrder, MaterialRequest, Inspection, NationalProject, Expense, Shipment, Employee). Supports status filter, search, partyName filter, date period, overdueOnly, amount bounds, sorting, and groupBy ("status" or "party").',
    parameters: {
      type: 'object',
      properties: {
        collection: { type: 'string', description: 'Collection name, e.g. PurchaseOrder, VendorBill, SupplierPayment, Supplier, SalesOrder, SalesInvoice, Customer, Item, StockBalance, WorkOrder, NationalProject, GateEntry, Grn, Expense.' },
        status: { type: 'string', description: 'Optional status or comma-separated statuses, e.g. "POSTED,PARTIAL" or "APPROVED".' },
        search: { type: 'string', description: 'Optional text search (document number, item SKU/name, remarks, party name).' },
        partyName: { type: 'string', description: 'Optional supplier or customer name filter.' },
        period,
        from: date('Start day'),
        to: date('End day'),
        overdueOnly: { type: 'boolean', description: 'If true on VendorBill or SalesInvoice, returns only unpaid overdue documents.' },
        minAmount: { type: 'number', description: 'Optional minimum value in INR.' },
        maxAmount: { type: 'number', description: 'Optional maximum value in INR.' },
        sortBy: { type: 'string', enum: ['newest', 'oldest', 'amount_desc', 'amount_asc', 'due_asc'] },
        groupBy: { type: 'string', enum: ['status', 'party'], description: 'Optional aggregation grouping.' },
        limit: { type: 'integer', description: 'Max rows to return (1-50, default 20).' },
      },
      required: ['collection'],
    },
    run: queryDatabase,
  },
  {
    name: 'po_payment_terms',
    description: 'Track PO payment terms across all issued Purchase Orders (or inspect one PO by poNumber): parses advance/delivery/credit/retention milestones, exact ₹ amounts, due dates, receipt %, linked Vendor Bills, payment status, and unbilled balance.',
    parameters: {
      type: 'object',
      properties: {
        poNumber: { type: 'string', description: 'Optional specific PO number (e.g. "PO/2026/00024") to inspect its full milestone schedule.' },
        view: { type: 'string', enum: ['unbilled', 'due', 'partial', 'overdue', 'all'], description: 'Filter view when listing multiple POs (default: "unbilled").' },
        search: { type: 'string', description: 'Optional supplier name, PO number, or payment term text filter.' },
        limit: { type: 'integer', description: 'Max POs to return (default 25).' },
      },
    },
    run: poPaymentTermsTool,
  },
  {
    name: 'party_ledger_summary',
    description: 'Live Supplier or Customer ledger summary from MongoDB: total billed/invoiced, total paid/received, open outstanding, overdue amounts, recent bills/invoices, payments/receipts, and open orders.',
    parameters: {
      type: 'object',
      properties: {
        side: { type: 'string', enum: ['supplier', 'customer'], description: '"supplier" for payables ledger or "customer" for receivables ledger.' },
        query: { type: 'string', description: 'Supplier or customer name, code, or GSTIN.' },
      },
      required: ['side', 'query'],
    },
    run: partyLedgerSummary,
  },
  {
    name: 'inventory_lookup',
    description: 'Live inventory lookup by item SKU, name, or category, or all items currently at or below reorder level, with warehouse-wise on-hand and reserved quantities.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional item SKU, name, category, or HSN search.' },
        lowStockOnly: { type: 'boolean', description: 'If true, returns only items at or below their reorder level.' },
        limit: { type: 'integer', description: 'Max items to return (default 25).' },
      },
    },
    run: inventoryLookup,
  },
];

/** Tools the model may be offered — it never sees one the caller cannot use. */
export function toolsFor(user) {
  return TOOLS.filter((t) => {
    if (t.name === 'find_people' || t.name === 'team_activity') return canSeePeople(user);
    if (t.name === 'list_reports' || t.name === 'run_report') return has(user, 'reports.read');
    if (t.name === 'query_database' || t.name === 'database_overview' || t.name === 'operational_health_audit') return hasAnyDbPerm(user);
    if (t.name === 'po_payment_terms') return has(user, 'purchase.read', 'accounts.read', 'admin.read');
    if (t.name === 'party_ledger_summary') return has(user, 'accounts.read', 'purchase.read', 'sales.read', 'admin.read');
    if (t.name === 'inventory_lookup') return has(user, 'inventory.read', 'admin.read');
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

export default {
  TOOLS, toolsFor, runTool, resolvePeriod, personActivity, teamActivity, istDay,
  queryDatabase, poPaymentTermsTool, partyLedgerSummary, inventoryLookup, databaseOverview, operationalHealthAudit,
};
