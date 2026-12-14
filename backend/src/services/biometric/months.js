import { actualLeavingDate, isOnTimeActive } from './hrView.js';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { col, istDay, ensureIndexes } from './store.js';
import { currentSource, getSettings, legend, classifyDay, allowedCompanies } from './hrView.js';
import { hrPlantScope } from '../hrAccess.js';
import { recordAudit } from '../audit.js';

/**
 * HR › Biometric › Saved months (round 121): the attendance of each month, kept month by month.
 *
 * OnTime's day table (FinalDay_Attendance) arrives as a snapshot that replaces the one before, and
 * the HR PC can reprocess or trim old months. So when a month is over and HR has checked it, HR
 * closes it: every employee's month is saved here exactly as it was read that day — the counted
 * days, the day-by-day muster roll, the minutes, the punches — and it no longer changes with later
 * snapshots. A month is closed once; it can be reopened with a reason and closed again, and each
 * closing is kept as its own version (nothing is overwritten).
 *
 *   ontime_months       one per (source, month): _id "<source>:<YYYY-MM>"
 *                       status OPEN | CLOSED | REOPENED, version (the latest closed version),
 *                       who closed it and when, the snapshot and the code legend it used, history
 *   ontime_month_rows   one per (source, month, version, employee) — never changed after writing
 *
 * Closing is refused, with the reason listed, until the month can be read without guessing:
 *   the month has ended (India time) · OnTime's latest snapshot is ready · OnTime sent day rows for
 *   the month, and its snapshot covers the month from the first day to the last (otherwise the
 *   missing days would be saved blank) · every day and half-day code in the month has a meaning HR confirmed (not just a
 *   suggestion) · no day row is without any status · no person has two rows on one day that say
 *   different things.
 *
 * Only HR with every plant and HR approval rights (hr.approve) may close or reopen, because the saved
 * register covers every plant; HR limited to some plants reads only the people of its plants.
 */

export const MONTH_RX = /^\d{4}-\d{2}$/;
const E = (status, message, code, extra) => Object.assign(new Error(message), { status, expose: true, code, ...(extra || {}) });
const S = (v) => String(v ?? '');
const MCOLL = { months: 'ontime_months', rows: 'ontime_month_rows' };
const mcol = (k) => mongoose.connection.db.collection(MCOLL[k]);
const headerId = (source, month) => `${source}:${month}`;
const CLAIM_MS = 10 * 60e3;

/* ------------------------------------------------------------------------------------------- *
 * Pure (tested)
 * ------------------------------------------------------------------------------------------- */

/** First and last day of a 'YYYY-MM', and how many days it has. */
export function monthBounds(month) {
  if (!MONTH_RX.test(S(month))) throw E(400, 'Month must be YYYY-MM.', 'BAD_MONTH');
  const [y, m] = month.split('-').map(Number);
  if (m < 1 || m > 12 || y < 2000 || y > 2100) throw E(400, 'Month must be YYYY-MM.', 'BAD_MONTH');
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(days).padStart(2, '0')}`, days };
}

/** True once the whole month is over in India: today (IST) is in a later month. */
export const monthEnded = (month, now = new Date()) => istDay(now).slice(0, 7) > month;

/** Grid mark for one counted day. HL = half present + half leave; HD = half present + half absent. */
export function markOf(c) {
  switch (c.kind) {
    case 'PRESENT': return 'P';
    case 'HALF_DAY': return c.leave > 0 ? 'HL' : 'HD';
    case 'ABSENT': return 'A';
    case 'LEAVE': return c.leave < 1 ? 'L½' : 'L';
    case 'WEEKLY_OFF': return 'WO';
    case 'HOLIDAY': return 'H';
    case 'IGNORED': return '-';
    default: return '?';
  }
}
export const MARKS = [
  ['P', 'Present'], ['HD', 'Half day (other half absent)'], ['HL', 'Half day (other half on leave)'], ['L', 'Leave'],
  ['L½', 'Half day leave (other half absent)'], ['A', 'Absent'], ['WO', 'Weekly off'], ['H', 'Holiday'],
  ['-', 'Not counted (code set to Ignore)'], ['', 'No OnTime row for that day'],
];

/** One OnTime day row → what it counts as, with a confirmed "Ignore" kept apart from "not mapped". */
export function readDay(row, lg) {
  const c = classifyDay(row, lg);
  if (c.kind === 'UNMAPPED' && lg.day(row?.dayStatus)?.meaning === 'IGNORE' && lg.day(row?.dayStatus)?.confirmed) return { kind: 'IGNORED', present: 0, leave: 0, absent: 0 };
  return c;
}

const same = (a, b) => a.kind === b.kind && a.present === b.present && a.leave === b.leave && a.absent === b.absent;
const order = (a, b) => (S(a.inTime && new Date(a.inTime).toISOString()) || '~').localeCompare(S(b.inTime && new Date(b.inTime).toISOString()) || '~')
  || (Number(b.workingMinutes) || 0) - (Number(a.workingMinutes) || 0);

/**
 * Everything that stops a month being closed, from its OnTime day rows and HR's legend.
 * Returns { problems: [{ code, message, items }] } — empty when the month can be closed.
 */
export function blockersOf(rows, lg, names = new Map()) {
  const dayCodes = new Map(); const halfCodes = new Map();
  const noStatus = []; const byKey = new Map();
  for (const r of rows) {
    const d = r.dayStatus; const h1 = r.firstHalfStatus; const h2 = r.secondHalfStatus;
    if (d !== null && d !== undefined && d !== '' && !lg.day(d)?.confirmed) dayCodes.set(S(d), (dayCodes.get(S(d)) || 0) + 1);
    for (const h of [h1, h2]) if (h !== null && h !== undefined && h !== '' && !lg.half(h)?.confirmed) halfCodes.set(S(h), (halfCodes.get(S(h)) || 0) + 1);
    const c = readDay(r, lg);
    if (c.kind === 'UNMAPPED' && (d === null || d === undefined || d === '')) noStatus.push(`${names.get(r.sourceEmployeeId) || `#${r.sourceEmployeeId}`} on ${r.day}`);
    const k = `${r.sourceEmployeeId}|${r.day}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push({ r, c });
  }
  const conflicts = [];
  for (const [k, list] of byKey) {
    if (list.length > 1 && list.some((x) => !same(x.c, list[0].c))) {
      const [id, day] = k.split('|');
      conflicts.push(`${names.get(Number(id)) || `#${id}`} on ${day}: ${list.map((x) => S(x.r.dayStatus) || '—').join(' / ')}`);
    }
  }
  const problems = [];
  if (dayCodes.size) problems.push({ code: 'DAY_CODES', message: `Day-status codes without a meaning HR confirmed: ${[...dayCodes.keys()].join(', ')}. Confirm them in Setup › Status codes.`, items: [...dayCodes].map(([c, n]) => `${c} (${n} rows)`) });
  if (halfCodes.size) problems.push({ code: 'HALF_CODES', message: `Half-day codes without a meaning HR confirmed: ${[...halfCodes.keys()].join(', ')}. Confirm them in Setup › Status codes.`, items: [...halfCodes].map(([c, n]) => `${c} (${n} rows)`) });
  if (noStatus.length) problems.push({ code: 'NO_STATUS', message: `${noStatus.length} OnTime day row(s) have no day status, and their half-day statuses do not cover the whole day — reprocess the month in OnTime, let the bridge sync, then close.`, items: noStatus.slice(0, 50) });
  if (conflicts.length) problems.push({ code: 'CONFLICTS', message: `${conflicts.length} person-day(s) have two OnTime rows that say different things — correct them in OnTime, let the bridge sync, then close.`, items: conflicts.slice(0, 50) });
  return { problems };
}

/**
 * One person's month from their OnTime day rows: one reading per day (rows that repeat a day and
 * agree count once), the muster-roll marks and the totals. Only for a month with no blockers.
 */
export function freezeEmployee(rows, lg, { from, days }) {
  const byDay = new Map();
  for (const r of rows) { if (!byDay.has(r.day)) byDay.set(r.day, []); byDay.get(r.day).push(r); }
  const grid = []; const detail = [];
  const t = { daysWithRow: 0, present: 0, halfDays: 0, leave: 0, absent: 0, weeklyOff: 0, holidays: 0, ignored: 0, noRow: 0, lateDays: 0, lateMinutes: 0, earlyMinutes: 0, overtimeMinutes: 0, workingMinutes: 0, duplicateRows: 0 };
  const base = new Date(`${from}T00:00:00Z`);
  for (let i = 0; i < days; i += 1) {
    const day = new Date(base.getTime() + i * 86400e3).toISOString().slice(0, 10);
    const list = (byDay.get(day) || []).slice().sort(order);
    if (!list.length) { grid.push(''); t.noRow += 1; continue; }
    const r = list[0]; const c = readDay(r, lg);
    t.duplicateRows += list.length - 1; t.daysWithRow += 1;
    t.present += c.present; t.leave += c.leave; t.absent += c.absent;
    if (c.kind === 'HALF_DAY') t.halfDays += 1;
    if (c.kind === 'WEEKLY_OFF') t.weeklyOff += 1;
    if (c.kind === 'HOLIDAY') t.holidays += 1;
    if (c.kind === 'IGNORED') t.ignored += 1;
    const late = Number(r.lateMinutes) > 0 ? Number(r.lateMinutes) : 0;
    if (late) { t.lateDays += 1; t.lateMinutes += late; }
    t.earlyMinutes += Number(r.earlyDepartureMinutes) > 0 ? Number(r.earlyDepartureMinutes) : 0;
    t.overtimeMinutes += Number(r.overtimeMinutes) > 0 ? Number(r.overtimeMinutes) : 0;
    t.workingMinutes += Number(r.workingMinutes) > 0 ? Number(r.workingMinutes) : 0;
    const mark = markOf(c);
    grid.push(mark);
    detail.push({
      day, mark, kind: c.kind, present: c.present, leave: c.leave, absent: c.absent,
      dayStatus: r.dayStatus ?? null, firstHalf: r.firstHalfStatus ?? null, secondHalf: r.secondHalfStatus ?? null,
      inTime: r.inTime || null, outTime: r.outTime || null, lateMinutes: r.lateMinutes ?? null, overtimeMinutes: r.overtimeMinutes ?? null, workingMinutes: r.workingMinutes ?? null,
    });
  }
  return { grid, days: detail, totals: t };
}

/* ------------------------------------------------------------------------------------------- *
 * Reading
 * ------------------------------------------------------------------------------------------- */

let indexed = false;
async function ensureMonthIndexes() {
  if (indexed) return;
  await Promise.all([
    mcol('rows').createIndex({ source: 1, month: 1, version: 1, employee: 1 }, { unique: true }),
    mcol('rows').createIndex({ source: 1, employee: 1, month: -1 }),
    mcol('months').createIndex({ source: 1, month: -1 }),
  ]);
  indexed = true;
}

const fullName = (e) => [e?.firstName, e?.lastName].filter((x) => x && S(x).trim()).join(' ').trim();
const publicHeader = (h) => (h ? {
  month: h.month, status: h.status, version: h.version || 0, final: h.status === 'CLOSED',
  closedAt: h.closedAt || null, closedByName: h.closedByName || null, reopenedAt: h.reopenedAt || null, reopenedByName: h.reopenedByName || null, reopenReason: h.reopenReason || null,
  people: h.people || 0, totals: h.totals || null, snapshot: h.snapshot || null, legendUsed: h.legendUsed || null,
  history: (h.history || []).map((x) => ({ action: x.action, version: x.version, at: x.at, byName: x.byName || null, reason: x.reason || null, people: x.people ?? null })),
} : null);

/** The saved state of one month, for the Month tab's banner. */
export async function headerOf(month) {
  const source = await currentSource();
  if (!source || !MONTH_RX.test(S(month))) return null;
  const h = await mcol('months').findOne({ _id: headerId(source, month) });
  return h && (h.version || 0) > 0 ? publicHeader(h) : null;
}

/** Every month: saved ones, and ended months OnTime has data for that are not closed yet. */
export async function listMonths() {
  const source = await currentSource();
  if (!source) return { configured: false, months: [] };
  await ensureIndexes(); await ensureMonthIndexes();
  const settings = await getSettings(source);
  const allowed = await allowedCompanies(settings);
  const m = await col('manifests').findOne({ _id: source });
  const snap = m?.materializedSnapshotId || null;
  const [headers, inData, visible] = await Promise.all([
    mcol('months').find({ source, version: { $gt: 0 } }).sort({ month: -1 }).toArray(),
    snap ? col('daily').aggregate([{ $match: { source, snapshotId: snap } }, { $group: { _id: { $substrCP: ['$day', 0, 7] }, rows: { $sum: 1 } } }]).toArray() : [],
    allowed ? mcol('rows').aggregate([{ $match: { source, company: { $in: allowed } } }, { $group: { _id: { m: '$month', v: '$version' }, n: { $sum: 1 } } }]).toArray() : [],
  ]);
  const seen = new Map(inData.map((x) => [x._id, x.rows]));
  const vis = new Map(visible.map((x) => [`${x._id.m}|${x._id.v}`, x.n]));
  const months = new Map();
  for (const h of headers) {
    const p = publicHeader(h);
    months.set(h.month, { ...p, people: allowed ? (vis.get(`${h.month}|${h.version}`) || 0) : p.people, totals: allowed ? null : p.totals, ontimeRows: seen.get(h.month) || 0, ended: monthEnded(h.month) });
  }
  for (const [month, rows] of seen) {
    if (!months.has(month) && MONTH_RX.test(month)) months.set(month, { month, status: 'OPEN', version: 0, final: false, ontimeRows: rows, ended: monthEnded(month) });
  }
  return { configured: true, source, scoped: Boolean(allowed), canClose: !(await hrPlantScope()), months: [...months.values()].sort((a, b) => b.month.localeCompare(a.month)) };
}

/** The saved register of a month (latest closed version, or ?version=n), scoped to the reader's plants. */
export async function savedMonth(month, { version, q, company, department } = {}) {
  monthBounds(month);
  const source = await currentSource();
  if (!source) return { configured: false, rows: [] };
  await ensureMonthIndexes();
  const h = await mcol('months').findOne({ _id: headerId(source, month) });
  if (!h || !(h.version > 0)) throw E(404, `${month} has not been closed yet — there is no saved register.`, 'NOT_SAVED');
  const v = version !== undefined && version !== '' ? Number(version) : h.version;
  if (!Number.isSafeInteger(v) || v < 1 || v > h.version) throw E(404, `${month} has no saved version ${version}.`, 'NO_VERSION');
  const allowed = await allowedCompanies(await getSettings(source));
  const f = { source, month, version: v };
  if (allowed) f.company = { $in: allowed };
  if (company !== undefined && company !== '' && Number.isSafeInteger(Number(company))) f.company = allowed ? { $in: allowed.filter((c) => c === Number(company)) } : Number(company);
  if (department !== undefined && department !== '' && Number.isSafeInteger(Number(department))) f.department = Number(department);
  if (q) { const rx = new RegExp(S(q).trim().slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); f.$or = [{ code: rx }, { name: rx }]; }
  const rows = await mcol('rows').find(f).project({ _id: 0, source: 0, claim: 0 }).sort({ code: 1, employee: 1 }).limit(5000).toArray();
  const header = publicHeader(h);
  const bounds = monthBounds(month);
  return {
    configured: true, source, month, ...bounds, version: v, latest: v === h.version, final: h.status === 'CLOSED' && v === h.version,
    header: allowed ? { ...header, totals: null, people: rows.length } : header, marks: MARKS, rows,
  };
}

/** One person across every saved month (latest closed version of each), newest first. */
export async function employeeMonths(employee) {
  const id = Number(employee);
  if (!Number.isSafeInteger(id)) throw E(400, 'Choose an employee.', 'BAD_EMPLOYEE');
  const source = await currentSource();
  if (!source) return { configured: false, rows: [] };
  await ensureMonthIndexes();
  const allowed = await allowedCompanies(await getSettings(source));
  const headers = await mcol('months').find({ source, version: { $gt: 0 } }).project({ month: 1, version: 1, status: 1, closedAt: 1, closedByName: 1 }).toArray();
  if (!headers.length) return { configured: true, source, employee: id, rows: [] };
  const rows = await mcol('rows').find({ source, employee: id, $or: headers.map((h) => ({ month: h.month, version: h.version })), ...(allowed ? { company: { $in: allowed } } : {}) })
    .project({ _id: 0, source: 0, claim: 0, days: 0 }).sort({ month: -1 }).toArray();
  const hBy = new Map(headers.map((h) => [h.month, h]));
  const emp = await col('employees').findOne({ source, sourceEmployeeId: id }, { projection: { _id: 0, employeeCode: 1, firstName: 1, lastName: 1, sourceCompanyId: 1 } });
  if (emp && allowed && !allowed.includes(emp.sourceCompanyId) && !rows.length) throw E(404, 'Employee not found.', 'NOT_FOUND');
  return {
    configured: true, source, employee: id, code: emp?.employeeCode || rows[0]?.code || null, name: emp ? fullName(emp) : (rows[0]?.name || null),
    rows: rows.map((r) => ({ ...r, status: hBy.get(r.month)?.status, final: hBy.get(r.month)?.status === 'CLOSED', closedAt: hBy.get(r.month)?.closedAt || null, closedByName: hBy.get(r.month)?.closedByName || null })),
  };
}

/* ------------------------------------------------------------------------------------------- *
 * Closing and reopening
 * ------------------------------------------------------------------------------------------- */

async function mustBeAllPlantHr(what) {
  if (await hrPlantScope()) throw E(403, `${what} covers every plant, so it needs HR with access to all plants.`, 'ALL_PLANTS_ONLY');
}

/**
 * Reads the month from OnTime's current snapshot and works out every person's saved row — or the
 * reasons it cannot be read without guessing. Used by the check and by closing (the same code, so
 * the check never says yes to a month closing would refuse).
 */
async function build(source, month) {
  const { from, to, days } = monthBounds(month);
  const problems = [];
  if (!monthEnded(month)) problems.push({ code: 'NOT_ENDED', message: `${month} has not ended yet (India time). A month is closed after its last day.` });
  await ensureIndexes();
  const m = await col('manifests').findOne({ _id: source });
  const ready = Boolean(m?.materializedSnapshotId && m.materializedSnapshotId === m.snapshotId);
  if (!ready) problems.push({ code: 'SNAPSHOT_NOT_READY', message: m?.snapshotId ? 'OnTime\'s latest day data is still being prepared — try again in a minute.' : 'OnTime has not sent any day data yet.' });
  const snap = ready ? m.materializedSnapshotId : null;
  const settings = await getSettings(source);
  const lg = legend(settings);
  const [daily, employees, onSite] = await Promise.all([
    snap ? col('daily').find({ source, snapshotId: snap, day: { $gte: from, $lte: to } }).project({ _id: 0, source: 0, snapshotId: 0 }).toArray() : [],
    col('employees').find({ source }).project({ _id: 0, source: 0, syncedAt: 0 }).toArray(),
    (() => {
      const excluded = (settings.devices || []).filter((d) => d.role !== 'ATTENDANCE').map((d) => S(d.deviceId));
      return col('punches').aggregate([
        { $match: { source, day: { $gte: from, $lte: to }, ...(excluded.length ? { deviceId: { $nin: excluded } } : {}) } },
        { $group: { _id: { e: '$sourceEmployeeId', d: '$day' }, first: { $min: '$punchTime' }, last: { $max: '$punchTime' }, n: { $sum: 1 }, company: { $first: '$sourceCompanyId' } } },
        { $group: { _id: '$_id.e', days: { $sum: 1 }, single: { $sum: { $cond: [{ $eq: ['$n', 1] }, 1, 0] } }, ms: { $sum: { $cond: [{ $gt: ['$n', 1] }, { $subtract: ['$last', '$first'] }, 0] } }, company: { $first: '$company' } } },
      ]).toArray();
    })(),
  ]);
  if (snap && !daily.length) problems.push({ code: 'NO_ONTIME_DAYS', message: `OnTime's current data has no day rows for ${month}. If OnTime no longer keeps that month, it cannot be closed from here.` });
  /* The snapshot must cover the whole month: days outside what the bridge sent would be saved as
     "no row" for everyone, which reads like absence on the muster roll. */
  if (snap && daily.length) {
    const edge = (dir) => col('daily').find({ source, snapshotId: snap }).project({ _id: 0, day: 1 }).sort({ day: dir }).limit(1).next();
    const [first, last] = await Promise.all([edge(1), edge(-1)]);
    if (first?.day && first.day > from) problems.push({ code: 'PARTIAL_MONTH', message: `OnTime's current data starts on ${first.day}, after ${from}: the days before it would be saved blank for everyone. Have the bridge send the whole of ${month}, let it sync, then close.` });
    if (last?.day && last.day < to) problems.push({ code: 'PARTIAL_MONTH', message: `OnTime's current data ends on ${last.day}, before ${to}: the days after it would be saved blank for everyone. Check that the bridge is running, let it sync, then close.` });
  }
  const empBy = new Map(employees.map((e) => [e.sourceEmployeeId, e]));
  const names = new Map(employees.map((e) => [e.sourceEmployeeId, `${e.employeeCode} ${fullName(e)}`.trim()]));
  problems.push(...blockersOf(daily, lg, names).problems);
  if (problems.length) return { problems, rows: [], snapshot: m ? { snapshotId: m.snapshotId || null, publishedAt: m.publishedAt || null } : null };

  const dailyBy = new Map();
  for (const r of daily) { if (!dailyBy.has(r.sourceEmployeeId)) dailyBy.set(r.sourceEmployeeId, []); dailyBy.get(r.sourceEmployeeId).push(r); }
  const site = new Map(onSite.map((x) => [x._id, x]));
  const dept = new Map((settings.departments || []).map((d) => [Number(d.id), d.name]));
  const compName = new Map((settings.companies || []).map((c) => [Number(c.id), c.name || null]));
  const ids = new Set([...dailyBy.keys(), ...site.keys()]);
  for (const e of employees) {
    const active = isOnTimeActive(e);
    const joined = /^\d{4}-\d{2}-\d{2}/.test(S(e.joiningDate)) ? S(e.joiningDate).slice(0, 10) : null;
    if (active && !(joined && joined > to)) ids.add(e.sourceEmployeeId);
  }
  const rows = [];
  for (const id of ids) {
    const e = empBy.get(id); const own = dailyBy.get(id) || []; const s = site.get(id);
    const f = freezeEmployee(own, lg, { from, days });
    const company = e?.sourceCompanyId ?? own[0]?.sourceCompanyId ?? s?.company ?? null;
    rows.push({
      employee: id, code: e?.employeeCode || `#${id}`, name: e ? (fullName(e) || e.employeeCode) : null, inOnTimeList: Boolean(e),
      company, companyName: compName.get(Number(company)) || null, department: e?.departmentId ?? null, departmentName: dept.get(Number(e?.departmentId)) || null,
      joiningDate: e?.joiningDate || null, leavingDate: actualLeavingDate(e?.leavingDate),
      totals: f.totals, grid: f.grid, days: f.days,
      punches: s ? { daysOnSite: s.days, daysOneP: s.single, onSiteMinutes: Math.round(s.ms / 60000) } : { daysOnSite: 0, daysOneP: 0, onSiteMinutes: 0 },
    });
  }
  rows.sort((a, b) => S(a.code).localeCompare(S(b.code)) || a.employee - b.employee);
  const used = { day: new Set(), half: new Set() };
  for (const r of daily) { if (r.dayStatus != null && r.dayStatus !== '') used.day.add(S(r.dayStatus)); for (const h of [r.firstHalfStatus, r.secondHalfStatus]) if (h != null && h !== '') used.half.add(S(h)); }
  return {
    problems: [], rows, ontimeRows: daily.length,
    snapshot: { snapshotId: m.snapshotId, publishedAt: m.publishedAt || null, materializedAt: m.materializedAt || null },
    legendUsed: { day: [...used.day].sort().map((c) => ({ code: c, meaning: lg.day(c)?.meaning })), half: [...used.half].sort().map((c) => ({ code: c, meaning: lg.half(c)?.meaning })) },
  };
}

const sumTotals = (rows) => {
  const t = { present: 0, halfDays: 0, leave: 0, absent: 0, weeklyOff: 0, holidays: 0, lateDays: 0, overtimeMinutes: 0, daysOnSite: 0 };
  for (const r of rows) { for (const k of Object.keys(t)) t[k] += k === 'daysOnSite' ? r.punches.daysOnSite : (r.totals[k] || 0); }
  return t;
};

/** Can this month be closed now? The same reading closing does, without saving anything. */
export async function checkMonth(month) {
  monthBounds(month);
  await mustBeAllPlantHr('Checking a month for closing');
  const source = await currentSource();
  if (!source) throw E(409, 'No biometric data has arrived yet.', 'NO_DATA');
  const h = await mcol('months').findOne({ _id: headerId(source, month) });
  if (h?.status === 'CLOSED') return { month, closable: false, closed: true, version: h.version, problems: [{ code: 'ALREADY_CLOSED', message: `${month} is already closed (version ${h.version}). Reopen it first to close it again.` }] };
  const b = await build(source, month);
  return { month, closable: !b.problems.length, closed: false, people: b.rows.length, ontimeRows: b.ontimeRows || 0, problems: b.problems, nextVersion: (h?.version || 0) + 1 };
}

/** Closes a month: saves every person's month as a new version. Refused, with the reasons, unless it reads cleanly. */
export async function closeMonth(month, actor) {
  monthBounds(month);
  await mustBeAllPlantHr('Closing a month');
  const source = await currentSource();
  if (!source) throw E(409, 'No biometric data has arrived yet.', 'NO_DATA');
  await ensureMonthIndexes();
  const _id = headerId(source, month);
  const now = new Date();
  const token = crypto.randomUUID();
  try {
    await mcol('months').updateOne({ _id }, { $setOnInsert: { source, month, status: 'OPEN', version: 0, history: [], createdAt: now } }, { upsert: true });
  } catch (e) { if (e?.code !== 11000) throw e; }
  /* One closing at a time per month: claim it (a claim left by a crash lapses after 10 minutes). */
  const claimed = await mcol('months').findOneAndUpdate(
    { _id, status: { $ne: 'CLOSED' }, $or: [{ closing: null }, { 'closing.at': { $lt: new Date(now.getTime() - CLAIM_MS) } }] },
    { $set: { closing: { at: now, by: actor?._id || null, token } } },
    { returnDocument: 'after' },
  );
  if (!claimed) {
    const h = await mcol('months').findOne({ _id });
    if (h?.status === 'CLOSED') throw E(409, `${month} is already closed (version ${h.version}). Reopen it first to close it again.`, 'ALREADY_CLOSED');
    throw E(409, `${month} is being closed by someone else right now. Reload in a minute.`, 'BUSY');
  }
  const version = (claimed.version || 0) + 1;
  let saved = false;
  try {
    const b = await build(source, month);
    if (b.problems.length) throw E(409, `${month} cannot be closed yet: ${b.problems.map((p) => p.message).join(' ')}`, 'NOT_CLOSABLE', { problems: b.problems });
    await mcol('rows').deleteMany({ source, month, version, claim: { $ne: token } }); // anything a crashed attempt left behind
    const at = new Date();
    try {
      for (let i = 0; i < b.rows.length; i += 500) {
        await mcol('rows').insertMany(b.rows.slice(i, i + 500).map((r) => ({ ...r, source, month, version, claim: token, savedAt: at })), { ordered: true });
      }
    } catch (e) {
      if (e?.code === 11000) throw E(409, `${month} was being closed by someone else as well. Reload and check it.`, 'BUSY');
      throw e;
    }
    const totals = sumTotals(b.rows);
    const done = await mcol('months').updateOne({ _id, 'closing.token': token }, {
      $set: {
        status: 'CLOSED', version, closedAt: at, closedBy: actor?._id || null, closedByName: S(actor?.name).slice(0, 120) || null,
        people: b.rows.length, ontimeRows: b.ontimeRows, totals, snapshot: b.snapshot, legendUsed: b.legendUsed,
      },
      $unset: { closing: 1 },
      $push: { history: { action: 'CLOSED', version, at, by: actor?._id || null, byName: S(actor?.name).slice(0, 120) || null, people: b.rows.length } },
    });
    if (!done.matchedCount) throw E(409, `${month} was being closed by someone else as well. Reload and check it.`, 'BUSY');
    saved = true;
    await recordAudit({
      module: 'hr', action: 'APPROVE', entityType: 'BiometricMonth', entityNumber: `${month} v${version}`, actor,
      message: `Attendance month ${month} closed (version ${version}): ${b.rows.length} people saved from OnTime snapshot ${b.snapshot.snapshotId}`,
    }).catch(() => {});
    return { month, version, people: b.rows.length, totals, header: await headerOf(month) };
  } finally {
    if (!saved) {
      await mcol('rows').deleteMany({ source, month, version, claim: token }).catch(() => {});
      await mcol('months').updateOne({ _id, 'closing.token': token }, { $unset: { closing: 1 } }).catch(() => {});
    }
  }
}

/** Reopens a closed month with a reason. The saved versions stay; closing again saves a new one. */
export async function reopenMonth(month, reason, actor) {
  monthBounds(month);
  await mustBeAllPlantHr('Reopening a month');
  const why = S(reason).trim();
  if (why.length < 5) throw E(400, 'Give the reason for reopening (at least 5 characters). It is kept with the month.', 'REASON');
  const source = await currentSource();
  if (!source) throw E(409, 'No biometric data has arrived yet.', 'NO_DATA');
  const at = new Date();
  const byName = S(actor?.name).slice(0, 120) || null;
  const h = await mcol('months').findOneAndUpdate(
    { _id: headerId(source, month), status: 'CLOSED', closing: null },
    { $set: { status: 'REOPENED', reopenedAt: at, reopenedBy: actor?._id || null, reopenedByName: byName, reopenReason: why.slice(0, 500) }, $push: { history: { action: 'REOPENED', at, by: actor?._id || null, byName, reason: why.slice(0, 500) } } },
    { returnDocument: 'after' },
  );
  if (!h) throw E(409, `${month} is not closed, so there is nothing to reopen.`, 'NOT_CLOSED');
  await recordAudit({ module: 'hr', action: 'UPDATE', entityType: 'BiometricMonth', entityNumber: `${month} v${h.version}`, actor, message: `Attendance month ${month} reopened (saved version ${h.version} kept) — ${why}` }).catch(() => {});
  return { month, status: h.status, version: h.version, header: publicHeader(h) };
}

export default { MONTH_RX, MARKS, monthBounds, monthEnded, markOf, readDay, blockersOf, freezeEmployee, headerOf, listMonths, savedMonth, employeeMonths, checkMonth, closeMonth, reopenMonth };
