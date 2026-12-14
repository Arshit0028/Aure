import { col, istDay, ensureIndexes } from './store.js';
import { hrPlantScope } from '../hrAccess.js';
import { recordAudit } from '../audit.js';

/**
 * HR › Biometric (round 119): what the OnTime bridge delivered, organised for HR — separate from the
 * HR employee records, which it never touches.
 *
 *   Two sources, shown side by side and never mixed up:
 *     punches     the raw punches (time, device) — first in, last out, hours on site
 *     OnTime day  OnTime's own processed day (FinalDay_Attendance): day status, first / second half,
 *                 late, overtime — read through the code legend HR keeps in Setup
 *
 *   OnTime's status codes are not documented: HR says once what each code means (Present, Half day,
 *   Leave …). Obvious ones are suggested and marked so until HR confirms them. A device can be a
 *   canteen terminal: its punches are listed but never count as attendance.
 *
 *   Who sees what: HR with every plant sees everything. HR limited to some plants sees the OnTime
 *   companies that Setup ties to those plants — a company tied to no plant, only HR with every plant.
 */

export const DAY_MEANINGS = ['PRESENT', 'HALF_DAY', 'ABSENT', 'LEAVE', 'WEEKLY_OFF', 'HOLIDAY', 'IGNORE'];
export const HALF_MEANINGS = ['PRESENT', 'ABSENT', 'LEAVE', 'OFF', 'IGNORE'];
export const DEVICE_ROLES = ['ATTENDANCE', 'CANTEEN', 'IGNORE'];

const E = (status, message) => Object.assign(new Error(message), { status, expose: true });
const DAY_RX = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RX = /^\d{4}-\d{2}$/;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

export const currentSource = async () => process.env.BIOMETRIC_SOURCE_ID
  || (await col('employees').findOne({}, { projection: { source: 1 }, sort: { syncedAt: -1 } }))?.source || null;

/* ------------------------------------------------------------------------------------------- *
 * Codes (pure — tested)
 * ------------------------------------------------------------------------------------------- */

/** A meaning for an OnTime day-status code when it is obvious; null when HR must say. */
export function suggestDayMeaning(code) {
  const c = String(code ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!c) return null;
  if (/^(P|PR|PRE|PRESENT|OD|POD)$/.test(c)) return 'PRESENT';
  if (/^(A|AB|ABS|ABSENT)$/.test(c)) return 'ABSENT';
  if (/^(HD|H\/D|HALF|HALFDAY|½P|P\/2|1\/2P|HP|P½|PA|AP)$/.test(c)) return 'HALF_DAY';
  if (/^(L|LV|LEAVE|CL|SL|EL|PL|ML|LWP|CO|COFF|SPL)$/.test(c)) return 'LEAVE';
  if (/^(WO|W\/O|WOFF|OFF|WEEKOFF)$/.test(c)) return 'WEEKLY_OFF';
  if (/^(HO|HOL|HOLIDAY|PH|NH|FH|GH)$/.test(c)) return 'HOLIDAY';
  return null;
}

/** HR's legend as lookups: confirmed meanings, else suggestions. */
export function legend(settings = {}) {
  const pick = (list, suggest) => {
    const m = new Map();
    for (const x of list || []) if (x?.code !== undefined && x.meaning) m.set(String(x.code), { meaning: x.meaning, confirmed: true });
    return (code) => {
      const k = String(code ?? '');
      if (k === '' || k === 'null') return null;
      return m.get(k) || (suggest && suggest(k) ? { meaning: suggest(k), confirmed: false } : null);
    };
  };
  return { day: pick(settings.dayStatus, suggestDayMeaning), half: pick(settings.halfStatus, null) };
}

/**
 * One OnTime day, read through the legend → what it counts as. The two halves decide when both are
 * known; else the day status; else it is "not yet mapped".
 *   kind: PRESENT | HALF_DAY | ABSENT | LEAVE | WEEKLY_OFF | HOLIDAY | UNMAPPED
 *   present / leave / absent: 0, 0.5 or 1 (a half-day with leave is ½ present, ½ leave)
 */
export function classifyDay(row, lg) {
  const d = lg.day(row?.dayStatus)?.meaning || null;
  const h1 = lg.half(row?.firstHalfStatus)?.meaning || null;
  const h2 = lg.half(row?.secondHalfStatus)?.meaning || null;
  const out = (kind, present = 0, leave = 0, absent = 0) => ({ kind, present, leave, absent });
  if (d === 'WEEKLY_OFF' || d === 'HOLIDAY') return out(d);
  if (h1 && h2 && h1 !== 'IGNORE' && h2 !== 'IGNORE') {
    const halves = [h1, h2];
    const part = (m) => halves.filter((h) => h === m).length / 2;
    const present = part('PRESENT'); const leave = part('LEAVE'); const off = part('OFF'); const absent = 1 - present - leave - off;
    if (off === 1) return out(d === 'HOLIDAY' ? 'HOLIDAY' : 'WEEKLY_OFF');
    if (present === 1) return out('PRESENT', 1);
    if (present === 0.5) return out('HALF_DAY', 0.5, leave, Math.max(0, absent));
    if (leave > 0) return out('LEAVE', 0, leave, Math.max(0, absent));
    return out('ABSENT', 0, 0, 1);
  }
  if (d === 'PRESENT') return out('PRESENT', 1);
  if (d === 'HALF_DAY') {
    const leaveHalf = [h1, h2].includes('LEAVE');
    return out('HALF_DAY', 0.5, leaveHalf ? 0.5 : 0, leaveHalf ? 0 : 0.5);
  }
  if (d === 'LEAVE') return out('LEAVE', 0, 1);
  if (d === 'ABSENT') return out('ABSENT', 0, 0, 1);
  return out('UNMAPPED');
}

/* ------------------------------------------------------------------------------------------- *
 * Settings
 * ------------------------------------------------------------------------------------------- */

export async function getSettings(source) {
  const s = source ? await col('settings').findOne({ _id: source }) : null;
  return { dayStatus: [], halfStatus: [], devices: [], companies: [], departments: [], ...(s || {}) };
}

const cleanList = (list, fn) => (Array.isArray(list) ? list.map(fn).filter(Boolean) : undefined);
export async function saveSettings(body = {}, actor, { canDecideCodes = false } = {}) {
  const source = await currentSource();
  if (!source) throw E(409, 'No biometric data has arrived yet.');
  const $set = { updatedAt: new Date(), updatedBy: actor?._id || null };
  const code = (x) => String(x?.code ?? '').trim().slice(0, 40);
  if ((body.dayStatus || body.halfStatus) && !canDecideCodes) throw E(403, 'What a status code means decides leave and absence: it needs HR approval rights (hr.approve).');
  const day = cleanList(body.dayStatus, (x) => (code(x) && DAY_MEANINGS.includes(x.meaning) ? { code: code(x), meaning: x.meaning } : null));
  const half = cleanList(body.halfStatus, (x) => (code(x) && HALF_MEANINGS.includes(x.meaning) ? { code: code(x), meaning: x.meaning } : null));
  const devices = cleanList(body.devices, (x) => (code({ code: x?.deviceId }) ? { deviceId: code({ code: x.deviceId }), name: String(x.name || '').trim().slice(0, 60), role: DEVICE_ROLES.includes(x.role) ? x.role : 'ATTENDANCE' } : null));
  const companies = cleanList(body.companies, (x) => (Number.isSafeInteger(num(x?.id)) ? { id: num(x.id), name: String(x.name || '').trim().slice(0, 80), plant: /^[a-f0-9]{24}$/i.test(String(x.plant || '')) ? String(x.plant) : null } : null));
  const departments = cleanList(body.departments, (x) => (Number.isSafeInteger(num(x?.id)) && String(x.name || '').trim() ? { id: num(x.id), name: String(x.name).trim().slice(0, 80) } : null));
  if (day) $set.dayStatus = day;
  if (half) $set.halfStatus = half;
  if (devices) $set.devices = devices;
  if (companies) $set.companies = companies;
  if (departments) $set.departments = departments;
  await col('settings').updateOne({ _id: source }, { $set }, { upsert: true });
  await recordAudit({
    module: 'hr', action: 'UPDATE', entityType: 'BiometricSettings', entityNumber: source, actor,
    message: `Biometric setup: ${Object.keys($set).filter((k) => !['updatedAt', 'updatedBy'].includes(k)).join(', ')} updated`,
  }).catch(() => {});
  return getSettings(source);
}

/* ------------------------------------------------------------------------------------------- *
 * Scope and lookups
 * ------------------------------------------------------------------------------------------- */

/** The OnTime companies this person may see: null = all. */
export async function allowedCompanies(settings) {
  const scope = await hrPlantScope();
  if (!scope) return null;
  const mine = new Set(scope.map(String));
  return (settings.companies || []).filter((c) => c.plant && mine.has(String(c.plant))).map((c) => c.id);
}

function lookups(settings) {
  const devices = new Map((settings.devices || []).map((d) => [String(d.deviceId), d]));
  const roleOf = (id) => devices.get(String(id))?.role || 'ATTENDANCE';
  const deviceName = (id) => devices.get(String(id))?.name || null;
  const company = new Map((settings.companies || []).map((c) => [Number(c.id), c.name || null]));
  const dept = new Map((settings.departments || []).map((d) => [Number(d.id), d.name]));
  return { roleOf, deviceName, companyName: (id) => company.get(Number(id)) || null, deptName: (id) => dept.get(Number(id)) || null };
}

// OnTime/SQL uses 1900-01-01 as a placeholder for no leaving date.
export function actualLeavingDate(value) {
  return value == null || value === '' || value === '1900-01-01' ? null : value;
}
export function isOnTimeActive(e) {
  return e.isActive !== false && !e.isDeleted && !actualLeavingDate(e.leavingDate);
}
const NO_LEAVING_DATE = [null, '', '1900-01-01'];

const fullName = (e) => [e.firstName, e.lastName].filter((x) => x && String(x).trim()).join(' ').trim();
const minutes = (a, b) => (a && b ? Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000)) : null);

/** The OnTime employees in view, as a filter and a list. */
async function employeesInView({ source, settings, company, department, q, status = 'ACTIVE' }) {
  const allowed = await allowedCompanies(settings);
  const f = { source };
  if (allowed) f.sourceCompanyId = { $in: allowed };
  if (company !== undefined && company !== '' && Number.isSafeInteger(num(company))) f.sourceCompanyId = allowed ? { $in: allowed.filter((c) => c === num(company)) } : num(company);
  if (department !== undefined && department !== '' && Number.isSafeInteger(num(department))) f.departmentId = num(department);
  if (status === 'ACTIVE') { f.isDeleted = { $ne: true }; f.isActive = { $ne: false }; f.leavingDate = { $in: NO_LEAVING_DATE }; }
  if (status === 'LEFT') f.$or = [{ isActive: false }, { isDeleted: true }, { leavingDate: { $exists: true, $nin: NO_LEAVING_DATE } }];
  if (q) {
    const rx = new RegExp(esc(String(q).trim().slice(0, 60)), 'i');
    f.$and = [{ $or: [{ employeeCode: rx }, { firstName: rx }, { lastName: rx }] }];
  }
  const list = await col('employees').find(f).project({ _id: 0, source: 0, syncedAt: 0 }).sort({ employeeCode: 1 }).limit(5000).toArray();
  return { list, allowed };
}

const view = (e, lk) => ({
  id: e.sourceEmployeeId, code: e.employeeCode, name: fullName(e) || e.employeeCode,
  company: e.sourceCompanyId, companyName: lk.companyName(e.sourceCompanyId),
  department: e.departmentId, departmentName: lk.deptName(e.departmentId),
  joiningDate: e.joiningDate || null, leavingDate: actualLeavingDate(e.leavingDate),
  active: isOnTimeActive(e),
});

async function manifest(source) {
  return (await col('manifests').findOne({ _id: source })) || null;
}

/* ------------------------------------------------------------------------------------------- *
 * Screens
 * ------------------------------------------------------------------------------------------- */

/** Day register: everyone in view on one day — punches, and OnTime's own reading of the day. */
export async function dayRegister({ day, company, department, q, status } = {}) {
  const source = await currentSource();
  if (!source) return { configured: false, rows: [] };
  if (!DAY_RX.test(String(day || ''))) day = istDay(new Date());
  await ensureIndexes();
  const settings = await getSettings(source);
  const lk = lookups(settings); const lg = legend(settings);
  const { list, allowed } = await employeesInView({ source, settings, company, department, q, status: status || 'ALL' });
  const ids = list.map((e) => e.sourceEmployeeId);
  const m = await manifest(source);
  const snap = m?.materializedSnapshotId || null;
  const [punches, daily] = await Promise.all([
    col('punches').find({ source, day, sourceEmployeeId: { $in: ids }, ...(allowed ? { sourceCompanyId: { $in: allowed } } : {}) })
      .project({ _id: 0, sourceEmployeeId: 1, punchTime: 1, deviceId: 1, punchDirection: 1 }).sort({ punchTime: 1 }).toArray(),
    snap ? col('daily').find({ source, snapshotId: snap, day, sourceEmployeeId: { $in: ids } }).project({ _id: 0, source: 0, snapshotId: 0 }).toArray() : [],
  ]);
  const pBy = new Map(); for (const p of punches) { if (!pBy.has(p.sourceEmployeeId)) pBy.set(p.sourceEmployeeId, []); pBy.get(p.sourceEmployeeId).push(p); }
  const dBy = new Map(); for (const d of daily) { if (!dBy.has(d.sourceEmployeeId)) dBy.set(d.sourceEmployeeId, []); dBy.get(d.sourceEmployeeId).push(d); }
  const rows = [];
  for (const e of list) {
    const ps = pBy.get(e.sourceEmployeeId) || [];
    const att = ps.filter((p) => lk.roleOf(p.deviceId) === 'ATTENDANCE');
    const canteen = ps.filter((p) => lk.roleOf(p.deviceId) === 'CANTEEN');
    const od = (dBy.get(e.sourceEmployeeId) || [])[0] || null;
    const base = view(e, lk);
    if (!base.active && !ps.length && !od) continue; // left before and nothing that day
    const cls = od ? classifyDay(od, lg) : null;
    const first = att[0]?.punchTime || null; const last = att.length > 1 ? att[att.length - 1].punchTime : null;
    rows.push({
      ...base,
      punches: att.length, canteenPunches: canteen.length, firstIn: first, lastOut: last, onSiteMinutes: minutes(first, last),
      missingOut: att.length === 1,
      devices: [...new Set(att.map((p) => lk.deviceName(p.deviceId) || String(p.deviceId)))],
      times: att.map((p) => ({ t: p.punchTime, device: lk.deviceName(p.deviceId) || String(p.deviceId), direction: p.punchDirection })),
      ontime: od ? {
        dayStatus: od.dayStatus, firstHalf: od.firstHalfStatus, secondHalf: od.secondHalfStatus,
        dayMeaning: lg.day(od.dayStatus), firstHalfMeaning: lg.half(od.firstHalfStatus), secondHalfMeaning: lg.half(od.secondHalfStatus),
        inTime: od.inTime, outTime: od.outTime, workingMinutes: od.workingMinutes, lateMinutes: od.lateMinutes,
        earlyDepartureMinutes: od.earlyDepartureMinutes, overtimeMinutes: od.overtimeMinutes, rowsThatDay: (dBy.get(e.sourceEmployeeId) || []).length,
      } : null,
      kind: cls ? cls.kind : (att.length ? 'PUNCHED' : 'NO_PUNCH'),
      present: cls ? cls.present : null, leave: cls ? cls.leave : null,
    });
  }
  const count = (k) => rows.filter((r) => r.kind === k).length;
  const totals = {
    people: rows.length, punchedIn: rows.filter((r) => r.punches > 0).length, missingOut: rows.filter((r) => r.missingOut).length,
    canteen: rows.filter((r) => r.canteenPunches > 0).length,
    present: count('PRESENT'), halfDay: count('HALF_DAY'), leave: count('LEAVE'), absent: count('ABSENT'),
    off: count('WEEKLY_OFF') + count('HOLIDAY'), unmapped: count('UNMAPPED'), noPunch: count('NO_PUNCH'),
  };
  return { configured: true, source, day, ontimeDay: Boolean(daily.length), snapshot: snapInfo(m), totals, rows };
}

const snapInfo = (m) => (m ? { publishedAt: m.publishedAt || null, rows: m.rowCount || 0, ready: Boolean(m.materializedSnapshotId && m.materializedSnapshotId === m.snapshotId), readyAt: m.materializedAt || null } : null);
const monthRange = (month) => {
  const [y, mo] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}`, days: last };
};

/** Month summary per person: OnTime's days counted through the legend, and days on site from punches. */
export async function monthSummary({ month, company, department, q, status } = {}) {
  const source = await currentSource();
  if (!source) return { configured: false, rows: [] };
  if (!MONTH_RX.test(String(month || ''))) month = istDay(new Date()).slice(0, 7);
  const { from, to, days } = monthRange(month);
  await ensureIndexes();
  const settings = await getSettings(source);
  const lk = lookups(settings); const lg = legend(settings);
  const { list, allowed } = await employeesInView({ source, settings, company, department, q, status: status || 'ALL' });
  const ids = list.map((e) => e.sourceEmployeeId);
  const m = await manifest(source);
  const snap = m?.materializedSnapshotId || null;
  const excluded = (settings.devices || []).filter((d) => d.role !== 'ATTENDANCE').map((d) => String(d.deviceId));
  const [daily, onSite] = await Promise.all([
    snap ? col('daily').find({ source, snapshotId: snap, day: { $gte: from, $lte: to }, sourceEmployeeId: { $in: ids } })
      .project({ _id: 0, sourceEmployeeId: 1, day: 1, dayStatus: 1, firstHalfStatus: 1, secondHalfStatus: 1, lateMinutes: 1, overtimeMinutes: 1, workingMinutes: 1, earlyDepartureMinutes: 1 }).toArray() : [],
    col('punches').aggregate([
      { $match: { source, day: { $gte: from, $lte: to }, sourceEmployeeId: { $in: ids }, ...(excluded.length ? { deviceId: { $nin: excluded } } : {}), ...(allowed ? { sourceCompanyId: { $in: allowed } } : {}) } },
      { $group: { _id: { e: '$sourceEmployeeId', d: '$day' }, first: { $min: '$punchTime' }, last: { $max: '$punchTime' }, n: { $sum: 1 } } },
      { $group: { _id: '$_id.e', days: { $sum: 1 }, single: { $sum: { $cond: [{ $eq: ['$n', 1] }, 1, 0] } }, ms: { $sum: { $cond: [{ $gt: ['$n', 1] }, { $subtract: ['$last', '$first'] }, 0] } } } },
    ]).toArray(),
  ]);
  const site = new Map(onSite.map((x) => [x._id, x]));
  const acc = new Map();
  for (const r of daily) {
    const a = acc.get(r.sourceEmployeeId) || { rows: 0, present: 0, halfDays: 0, leave: 0, absent: 0, weeklyOff: 0, holidays: 0, unmapped: 0, lateDays: 0, lateMinutes: 0, earlyMinutes: 0, overtimeMinutes: 0, workingMinutes: 0, dayKeys: new Set() };
    const c = classifyDay(r, lg);
    a.rows += 1; a.dayKeys.add(r.day);
    a.present += c.present; a.leave += c.leave; a.absent += c.absent;
    if (c.kind === 'HALF_DAY') a.halfDays += 1;
    if (c.kind === 'WEEKLY_OFF') a.weeklyOff += 1;
    if (c.kind === 'HOLIDAY') a.holidays += 1;
    if (c.kind === 'UNMAPPED') a.unmapped += 1;
    if (Number(r.lateMinutes) > 0) { a.lateDays += 1; a.lateMinutes += Number(r.lateMinutes); }
    a.earlyMinutes += Number(r.earlyDepartureMinutes) > 0 ? Number(r.earlyDepartureMinutes) : 0;
    a.overtimeMinutes += Number(r.overtimeMinutes) > 0 ? Number(r.overtimeMinutes) : 0;
    a.workingMinutes += Number(r.workingMinutes) > 0 ? Number(r.workingMinutes) : 0;
    acc.set(r.sourceEmployeeId, a);
  }
  const rows = [];
  for (const e of list) {
    const a = acc.get(e.sourceEmployeeId); const s = site.get(e.sourceEmployeeId);
    const base = view(e, lk);
    if (!base.active && !a && !s) continue;
    rows.push({
      ...base,
      ontime: a ? { days: a.dayKeys.size, duplicateRows: a.rows - a.dayKeys.size, present: a.present, halfDays: a.halfDays, leave: a.leave, absent: a.absent, weeklyOff: a.weeklyOff, holidays: a.holidays, unmapped: a.unmapped, lateDays: a.lateDays, lateMinutes: a.lateMinutes, earlyMinutes: a.earlyMinutes, overtimeMinutes: a.overtimeMinutes, workingMinutes: a.workingMinutes } : null,
      punches: s ? { daysOnSite: s.days, daysOneP: s.single, onSiteMinutes: Math.round(s.ms / 60000) } : { daysOnSite: 0, daysOneP: 0, onSiteMinutes: 0 },
    });
  }
  const sum = (f) => rows.reduce((t, r) => t + (f(r) || 0), 0);
  return {
    configured: true, source, month, from, to, days, ontimeMonth: Boolean(daily.length), snapshot: snapInfo(m),
    totals: {
      people: rows.length, present: sum((r) => r.ontime?.present), halfDays: sum((r) => r.ontime?.halfDays), leave: sum((r) => r.ontime?.leave),
      absent: sum((r) => r.ontime?.absent), unmapped: sum((r) => r.ontime?.unmapped), lateDays: sum((r) => r.ontime?.lateDays),
      overtimeMinutes: sum((r) => r.ontime?.overtimeMinutes), daysOnSite: sum((r) => r.punches.daysOnSite),
    },
    rows,
  };
}

/** Leave, half-days and absences in a month — one line per person-day, with OnTime's own codes. */
export async function records({ month, kind = 'LEAVE_HALF', company, department, q } = {}) {
  const source = await currentSource();
  if (!source) return { configured: false, rows: [] };
  if (!MONTH_RX.test(String(month || ''))) month = istDay(new Date()).slice(0, 7);
  const { from, to } = monthRange(month);
  const settings = await getSettings(source);
  const lk = lookups(settings); const lg = legend(settings);
  const { list } = await employeesInView({ source, settings, company, department, q, status: 'ALL' });
  const byId = new Map(list.map((e) => [e.sourceEmployeeId, e]));
  const m = await manifest(source);
  const snap = m?.materializedSnapshotId || null;
  if (!snap) return { configured: true, source, month, kind, snapshot: snapInfo(m), rows: [] };
  const daily = await col('daily').find({ source, snapshotId: snap, day: { $gte: from, $lte: to }, sourceEmployeeId: { $in: [...byId.keys()] } })
    .project({ _id: 0, source: 0, snapshotId: 0 }).sort({ day: 1, sourceEmployeeId: 1 }).toArray();
  const want = { LEAVE_HALF: ['LEAVE', 'HALF_DAY'], LEAVE: ['LEAVE'], HALF_DAY: ['HALF_DAY'], ABSENT: ['ABSENT'], UNMAPPED: ['UNMAPPED'], ALL: null }[kind] || ['LEAVE', 'HALF_DAY'];
  const rows = [];
  for (const r of daily) {
    const c = classifyDay(r, lg);
    if (want && !want.includes(c.kind)) continue;
    rows.push({
      ...view(byId.get(r.sourceEmployeeId), lk), day: r.day, kind: c.kind, present: c.present, leave: c.leave, absent: c.absent,
      dayStatus: r.dayStatus, firstHalf: r.firstHalfStatus, secondHalf: r.secondHalfStatus,
      dayMeaning: lg.day(r.dayStatus), firstHalfMeaning: lg.half(r.firstHalfStatus), secondHalfMeaning: lg.half(r.secondHalfStatus),
      inTime: r.inTime, outTime: r.outTime, workingMinutes: r.workingMinutes, lateMinutes: r.lateMinutes,
    });
    if (rows.length >= 5000) break;
  }
  return { configured: true, source, month, kind, snapshot: snapInfo(m), rows };
}

/** Raw punches: a day, or a person over a range. */
export async function punchLog({ day, from, to, employee, device, page = 1, limit = 200 } = {}) {
  const source = await currentSource();
  if (!source) return { configured: false, rows: [] };
  const settings = await getSettings(source);
  const lk = lookups(settings);
  const allowed = await allowedCompanies(settings);
  const f = { source };
  if (DAY_RX.test(String(day || ''))) f.day = day;
  else if (DAY_RX.test(String(from || '')) && DAY_RX.test(String(to || ''))) f.day = { $gte: from, $lte: to };
  else f.day = istDay(new Date());
  if (Number.isSafeInteger(num(employee))) f.sourceEmployeeId = num(employee);
  if (device) f.deviceId = String(device);
  if (allowed) f.sourceCompanyId = { $in: allowed };
  const lim = Math.min(1000, Math.max(1, Number(limit) || 200)); const pg = Math.max(1, Number(page) || 1);
  const [total, list] = await Promise.all([
    col('punches').countDocuments(f),
    col('punches').find(f).project({ _id: 0, source: 0 }).sort({ punchTime: 1, sourceRecordId: 1 }).skip((pg - 1) * lim).limit(lim).toArray(),
  ]);
  const emp = new Map((await col('employees').find({ source, sourceEmployeeId: { $in: [...new Set(list.map((p) => p.sourceEmployeeId))] } }).project({ _id: 0, sourceEmployeeId: 1, employeeCode: 1, firstName: 1, lastName: 1 }).toArray()).map((e) => [e.sourceEmployeeId, e]));
  return {
    configured: true, source, total, page: pg, limit: lim,
    rows: list.map((p) => {
      const e = emp.get(p.sourceEmployeeId);
      return {
        record: p.sourceRecordId, employee: p.sourceEmployeeId, code: e?.employeeCode || null, name: e ? fullName(e) : null,
        punchTime: p.punchTime, day: p.day, device: p.deviceId, deviceName: lk.deviceName(p.deviceId), role: lk.roleOf(p.deviceId),
        direction: p.punchDirection, verification: p.verificationMethod, status: p.attendanceStatus, downloadedAt: p.downloadedAt,
      };
    }),
  };
}

/** OnTime's employee list (not the HR employee records) with each person's last punch. */
export async function employees({ q, status = 'ACTIVE', company, department } = {}) {
  const source = await currentSource();
  if (!source) return { configured: false, rows: [] };
  const settings = await getSettings(source);
  const lk = lookups(settings);
  const { list } = await employeesInView({ source, settings, company, department, q, status });
  const last = await col('punches').aggregate([
    { $match: { source, sourceEmployeeId: { $in: list.map((e) => e.sourceEmployeeId) } } },
    { $group: { _id: '$sourceEmployeeId', last: { $max: '$punchTime' }, total: { $sum: 1 } } },
  ]).toArray();
  const lastBy = new Map(last.map((x) => [x._id, x]));
  return {
    configured: true, source,
    rows: list.map((e) => ({ ...view(e, lk), designation: e.designationId, branch: e.branchId, shift: e.shiftId, lastPunch: lastBy.get(e.sourceEmployeeId)?.last || null, punches: lastBy.get(e.sourceEmployeeId)?.total || 0 })),
  };
}

/** Sync health and what still needs HR: codes without a meaning, devices without a role. */
export async function status() {
  const configured = Boolean(process.env.BIOMETRIC_SYNC_TOKEN && process.env.BIOMETRIC_SOURCE_ID);
  const source = await currentSource();
  if (!source) return { configured, source: null, hasData: false };
  await ensureIndexes();
  const settings = await getSettings(source);
  const lg = legend(settings);
  const m = await manifest(source);
  const snap = m?.materializedSnapshotId || null;
  const [health, employeesN, punchesN, lastPunch, lastSynced, devices, dayCodes, half1, half2, snapshots, companies, departments] = await Promise.all([
    col('health').findOne({ _id: source }),
    col('employees').countDocuments({ source }),
    col('punches').estimatedDocumentCount(),
    col('punches').find({ source }).project({ punchTime: 1, _id: 0 }).sort({ punchTime: -1 }).limit(1).next(),
    col('punches').find({ source }).project({ syncedAt: 1, _id: 0 }).sort({ syncedAt: -1 }).limit(1).next(),
    col('punches').aggregate([{ $match: { source } }, { $group: { _id: '$deviceId', punches: { $sum: 1 }, last: { $max: '$punchTime' } } }, { $sort: { _id: 1 } }]).toArray(),
    snap ? col('daily').aggregate([{ $match: { source, snapshotId: snap } }, { $group: { _id: '$dayStatus', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray() : [],
    snap ? col('daily').aggregate([{ $match: { source, snapshotId: snap } }, { $group: { _id: '$firstHalfStatus', n: { $sum: 1 } } }]).toArray() : [],
    snap ? col('daily').aggregate([{ $match: { source, snapshotId: snap } }, { $group: { _id: '$secondHalfStatus', n: { $sum: 1 } } }]).toArray() : [],
    col('batches').distinct('snapshotId', { source }),
    col('employees').distinct('sourceCompanyId', { source }),
    col('employees').aggregate([{ $match: { source } }, { $group: { _id: '$departmentId', n: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
  ]);
  const halfCounts = new Map();
  for (const x of [...half1, ...half2]) halfCounts.set(String(x._id), (halfCounts.get(String(x._id)) || 0) + x.n);
  const lk = lookups(settings);
  const dayCodeRows = dayCodes.filter((x) => x._id !== null).map((x) => ({ code: String(x._id), rows: x.n, ...(lg.day(x._id) || { meaning: null, confirmed: false }) }));
  const halfCodeRows = [...halfCounts].filter(([k]) => k !== 'null').map(([code, n]) => ({ code, rows: n, ...(lg.half(code) || { meaning: null, confirmed: false }) })).sort((a, b) => b.rows - a.rows);
  return {
    configured, source, hasData: true,
    lastHeartbeat: health?.lastSeenAt || null, lastReceived: lastSynced?.syncedAt || null, lastPunch: lastPunch?.punchTime || null,
    counts: { employees: employeesN, punches: punchesN },
    snapshot: snapInfo(m), snapshotsStored: snapshots.length,
    devices: devices.map((d) => ({ deviceId: String(d._id), punches: d.punches, lastPunch: d.last, name: lk.deviceName(d._id), role: lk.roleOf(d._id), set: (settings.devices || []).some((x) => String(x.deviceId) === String(d._id)) })),
    dayCodes: dayCodeRows, halfCodes: halfCodeRows,
    needsHr: {
      dayCodes: dayCodeRows.filter((c) => !c.confirmed).length, halfCodes: halfCodeRows.filter((c) => !c.confirmed).length,
      devices: devices.filter((d) => !(settings.devices || []).some((x) => String(x.deviceId) === String(d._id))).length,
      companies: companies.filter((c) => !(settings.companies || []).some((x) => Number(x.id) === Number(c))).length,
    },
    companies: companies.sort((a, b) => a - b).map((id) => ({ id, ...((settings.companies || []).find((c) => Number(c.id) === Number(id)) || {}) })),
    departments: departments.filter((d) => d._id !== null).map((d) => ({ id: d._id, people: d.n, name: lk.deptName(d._id) })),
    settings,
  };
}

/** For the HR dashboard: today's punches in a line. */
export async function today() {
  const source = await currentSource();
  if (!source) return { configured: false };
  const reg = await dayRegister({ day: istDay(new Date()), status: 'ACTIVE' });
  const health = await col('health').findOne({ _id: source });
  return { configured: true, day: reg.day, ontimeDay: reg.ontimeDay, totals: reg.totals, lastHeartbeat: health?.lastSeenAt || null };
}

export default { DAY_MEANINGS, HALF_MEANINGS, DEVICE_ROLES, suggestDayMeaning, legend, classifyDay, getSettings, saveSettings, dayRegister, monthSummary, records, punchLog, employees, status, today, currentSource };
