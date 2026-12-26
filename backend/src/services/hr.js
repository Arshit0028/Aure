import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Employee, AttendanceDay, LeaveType, LeaveRequest, LeaveAdjustment, Holiday, EMPLOYMENT_TYPES, ATTENDANCE } from '../models/hr.js';
import { recordAudit } from './audit.js';
import { withoutDivisionScope } from '../tenancy/divisionScope.js';
import { writeNotifications } from './notificationStore.js';
import { resolveRecipients } from './notifications/recipients.js';
import * as bioView from './biometric/hrView.js';

/**
 * HRMS service. Connected to the ERP, not beside it:
 *   - an employee belongs to a Plant and a Department (the ERP masters) and may
 *     be linked to their ERP login (User) and production Shift;
 *   - production entries an operator booked mark them present for that day;
 *   - approved leave writes itself into attendance;
 *   - documents use the business-document register (entity Employee).
 *
 * Days are India-time calendar days ("YYYY-MM-DD"). The leave year runs April–
 * March unless HR_LEAVE_YEAR_START_MONTH says otherwise.
 */

const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const bad = (m, c = 'BAD_REQUEST') => E(400, m, c);
const conflict = (m, c = 'CONFLICT') => E(409, m, c);
const notFound = (m = 'Employee not found.') => E(404, m, 'NOT_FOUND');
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));
const oid = (v) => new mongoose.Types.ObjectId(String(v?._id || v));
const S = (v) => String(v?._id || v || '');
const name = (a) => a?.name || a?.email || 'system';
const clean = (v, max) => (v == null ? undefined : String(v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) || undefined);
const audit = (e) => recordAudit({ module: 'hr', ...e }).catch(() => {});
const M = (n) => mongoose.models[n];

/* ------------------------------------------------------------------------ *
 * Days (pure — tested)
 * ------------------------------------------------------------------------ */

export const istDay = (d = new Date()) => new Date(new Date(d).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
const asDay = (v, label = 'Date') => {
  const s = String(v || '').slice(0, 10);
  const date = new Date(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== s) throw bad(`${label} must be a date (YYYY-MM-DD).`);
  return s;
};
export function daysBetween(from, to) {
  const out = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 864e5) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}
const weekday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();
const startMonth = () => Math.min(12, Math.max(1, Number(process.env.HR_LEAVE_YEAR_START_MONTH) || 4));
export function leaveYearOf(day, sm = startMonth()) {
  const [y, m] = day.split('-').map(Number);
  const start = m >= sm ? y : y - 1;
  return sm === 1 ? String(start) : `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}
export function leaveYearRange(ly, sm = startMonth()) {
  const y = Number(ly.slice(0, 4));
  const from = `${y}-${String(sm).padStart(2, '0')}-01`;
  const end = new Date(Date.UTC(sm === 1 ? y + 1 : y + 1, sm - 1, 0)).toISOString().slice(0, 10);
  return { from, to: end };
}

/** Working days of a leave: weekly offs and holidays don't count; one day can be a half. */
export function countLeaveDays({ from, to, halfDay = false, weeklyOffs = [0], holidays = [] }) {
  const hol = new Set(holidays);
  const days = daysBetween(from, to).filter((d) => !weeklyOffs.includes(weekday(d)) && !hol.has(d));
  if (halfDay) {
    if (from !== to) throw bad('A half day is a single date.');
    return { days: days.length ? 0.5 : 0, dates: days };
  }
  return { days: days.length, dates: days };
}

/** Yearly quota, prorated by whole months from the joining date; rounded down to half days. */
export function entitlement({ quota, joining, yearFrom, yearTo }) {
  if (!quota) return 0;
  if (!joining || joining <= yearFrom) return quota;
  if (joining > yearTo) return 0;
  const [jy, jm] = joining.split('-').map(Number);
  const [ty, tm] = yearTo.split('-').map(Number);
  const monthsLeft = (ty - jy) * 12 + (tm - jm) + 1;
  return Math.floor((quota * monthsLeft) / 12 * 2) / 2;
}

/* ------------------------------------------------------------------------ *
 * Sensitive fields
 * ------------------------------------------------------------------------ */

function key() {
  const raw = process.env.HR_DATA_KEY || '';
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  return buf.length === 32 ? buf : null;
}
export function encrypt(plain) {
  const k = key();
  if (!k) throw bad('Bank account numbers are stored encrypted. Set HR_DATA_KEY (32 bytes, hex or base64) in backend/.env first.', 'NO_KEY');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${enc.toString('base64')}`;
}
export function decrypt(blob) {
  const k = key();
  if (!k || !blob) return null;
  const [iv, tag, enc] = blob.split('.').map((x) => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', k, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}
const maskPan = (p) => (p ? `${p.slice(0, 2)}XXXXX${p.slice(-3)}` : null);

export function shape(e, { sensitive = false } = {}) {
  if (!e) return e;
  const out = { ...e };
  out.statutory = { ...(e.statutory || {}), pan: sensitive ? e.statutory?.pan || null : maskPan(e.statutory?.pan) };
  out.bank = { name: e.bank?.name || null, ifsc: e.bank?.ifsc || null, account: e.bank?.accountLast4 ? `XXXXXX${e.bank.accountLast4}` : null };
  return out;
}

/* ------------------------------------------------------------------------ *
 * Employees
 * ------------------------------------------------------------------------ */

export async function nextEmployeeCode(plant) {
  const p = await M('Plant').findById(plant).select('code').lean();
  if (!p) throw bad('Choose the plant.');
  const res = await mongoose.connection.db.collection('hr_counters').findOneAndUpdate({ _id: `emp:${p._id}` }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
  const seq = res?.value?.seq ?? res?.seq;
  return `${String(p.code).toUpperCase()}-${String(seq).padStart(4, '0')}`;
}

export function readEmployee(body = {}, { partial = false } = {}) {
  const v = {};
  const set = (k, x) => { if (x !== undefined) v[k] = x; };
  set('name', clean(body.name, 120));
  if (!partial && !v.name) throw bad('Enter the employee\'s name.');
  set('gender', body.gender ? String(body.gender).toUpperCase() : undefined);
  set('dateOfBirth', body.dateOfBirth ? new Date(`${asDay(body.dateOfBirth, 'Date of birth')}T00:00:00Z`) : undefined);
  set('phone', clean(body.phone, 20));
  set('email', clean(body.email, 120)?.toLowerCase());
  set('address', clean(body.address, 500));
  if (body.emergencyContact) v.emergencyContact = { name: clean(body.emergencyContact.name, 80), relation: clean(body.emergencyContact.relation, 40), phone: clean(body.emergencyContact.phone, 20) };
  if (body.plant !== undefined) { if (!isId(body.plant)) throw bad('Choose the plant.'); v.plant = oid(body.plant); }
  if (body.department !== undefined) v.department = isId(body.department) ? oid(body.department) : null;
  set('designation', clean(body.designation, 80));
  set('grade', clean(body.grade, 20));
  if (body.employmentType !== undefined) { if (!EMPLOYMENT_TYPES.includes(body.employmentType)) throw bad('Choose the employment type.'); v.employmentType = body.employmentType; }
  if (body.dateOfJoining !== undefined) v.dateOfJoining = new Date(`${asDay(body.dateOfJoining, 'Date of joining')}T00:00:00Z`);
  if (!partial && !v.dateOfJoining) throw bad('Enter the date of joining.');
  if (body.probationEndDate !== undefined) v.probationEndDate = body.probationEndDate ? new Date(`${asDay(body.probationEndDate, 'Probation end')}T00:00:00Z`) : null;
  if (body.reportingManager !== undefined) v.reportingManager = isId(body.reportingManager) ? oid(body.reportingManager) : null;
  if (body.shift !== undefined) v.shift = isId(body.shift) ? oid(body.shift) : null;
  if (body.user !== undefined) v.user = isId(body.user) ? oid(body.user) : null;
  if (body.weeklyOffs !== undefined) v.weeklyOffs = [...new Set((body.weeklyOffs || []).map(Number).filter((n) => n >= 0 && n <= 6))];
  if (body.statutory) {
    const st = body.statutory;
    if (st.aadhaar && String(st.aadhaar).replace(/\D/g, '').length >= 4) v['statutory.aadhaarLast4'] = String(st.aadhaar).replace(/\D/g, '').slice(-4); // never the full number
    if (st.pan !== undefined) v['statutory.pan'] = st.pan ? String(st.pan).toUpperCase().trim() : null;
    if (st.uan !== undefined) v['statutory.uan'] = st.uan ? String(st.uan).replace(/\D/g, '') : null;
    if (st.esicNumber !== undefined) v['statutory.esicNumber'] = clean(st.esicNumber, 17) || null;
    if (st.pfApplicable !== undefined) v['statutory.pfApplicable'] = Boolean(st.pfApplicable);
    if (st.esiApplicable !== undefined) v['statutory.esiApplicable'] = Boolean(st.esiApplicable);
  }
  if (body.bank) {
    if (body.bank.name !== undefined) v['bank.name'] = clean(body.bank.name, 80) || null;
    if (body.bank.ifsc !== undefined) v['bank.ifsc'] = body.bank.ifsc ? String(body.bank.ifsc).toUpperCase().trim() : null;
    if (body.bank.account) {
      const acc = String(body.bank.account).replace(/\s/g, '');
      if (!/^\d{6,18}$/.test(acc)) throw bad('A bank account number is 6 to 18 digits.');
      v['bank.accountEncrypted'] = encrypt(acc);
      v['bank.accountLast4'] = acc.slice(-4);
    }
  }
  return v;
}

export async function listEmployees({ q, plant, department, status = 'ACTIVE', type, onboarding, limit = 500 } = {}) {
  const f = {};
  if (status && status !== 'ALL') f.status = status === 'CURRENT' ? { $in: ['ACTIVE', 'ON_NOTICE'] } : status;
  if (isId(plant)) f.plant = oid(plant);
  if (isId(department)) f.department = oid(department);
  if (type) f.employmentType = type;
  if (q) { const rx = new RegExp(String(q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); f.$or = [{ name: rx }, { code: rx }, { designation: rx }, { phone: rx }]; }
  if (onboarding) f['onboarding.status'] = onboarding === 'OPEN' ? { $in: ['DETAILS_PENDING', 'SUBMITTED', 'RETURNED'] } : onboarding;
  const rows = await Employee.find(f).sort({ code: 1 }).limit(Math.min(Number(limit) || 500, 2000))
    .populate('plant', 'code name').populate('department', 'code name').populate('reportingManager', 'code name').lean();
  /* The login each person signs in with: User ID and work e-mail (not placeholder addresses). */
  const ids = rows.map((e) => e.user).filter(Boolean);
  const logins = new Map(ids.length ? (await mongoose.connection.db.collection('users').find({ _id: { $in: ids } }, { projection: { username: 1, email: 1, isActive: 1 } }).toArray()).map((u) => [S(u._id), u]) : []);
  return rows.map((e) => {
    const u = e.user && logins.get(S(e.user));
    return { ...shape(e), login: u ? { userId: u.username ? u.username.toUpperCase() : null, email: /\.invalid$/i.test(u.email || '') ? null : u.email, active: u.isActive !== false } : null };
  });
}

export async function getEmployee(id, { sensitive = false } = {}) {
  if (!isId(id)) throw notFound();
  const e = await Employee.findById(id).populate('plant', 'code name').populate('department', 'code name').populate('reportingManager', 'code name')
    .populate('shift', 'code name startTime endTime').populate('user', 'name email').lean();
  if (!e) throw notFound();
  return shape(e, { sensitive });
}

export async function createEmployee(body, actor) {
  const v = readEmployee(body);
  if (!v.plant) throw bad('Choose the plant.');
  const code = clean(body.code, 30)?.toUpperCase() || await nextEmployeeCode(v.plant);
  if (await Employee.exists({ code }).setOptions({ skipPlantScope: true })) throw conflict(`Employee code ${code} is already used.`);
  if (v.user && await Employee.exists({ user: v.user }).setOptions({ skipPlantScope: true })) throw conflict('That ERP login is already linked to another employee.');
  const nested = {};
  for (const [k, x] of Object.entries(v)) {
    if (k.includes('.')) { const [a, b] = k.split('.'); nested[a] = { ...(nested[a] || {}), [b]: x }; } else nested[k] = x;
  }
  const doc = await Employee.create({ ...nested, code, status: 'ACTIVE', createdBy: actor?._id });
  await audit({ action: 'CREATE', entityType: 'Employee', entityId: doc._id, entityNumber: code, actor, message: `Employee ${code} ${doc.name} joined ${doc.dateOfJoining.toISOString().slice(0, 10)}` });
  return getEmployee(doc._id, { sensitive: true });
}

export async function updateEmployee(id, body, actor) {
  if (!isId(id)) throw notFound();
  const v = readEmployee(body, { partial: true });
  delete v.code;
  if (v.user && await Employee.exists({ user: v.user, _id: { $ne: oid(id) } }).setOptions({ skipPlantScope: true })) throw conflict('That ERP login is already linked to another employee.');
  if (v.reportingManager && S(v.reportingManager) === S(id)) throw bad('An employee cannot report to themselves.');
  const res = await Employee.updateOne({ _id: oid(id) }, { $set: { ...v, updatedBy: actor?._id } }, { runValidators: true });
  if (!res.matchedCount) throw notFound();
  await audit({ action: 'UPDATE', entityType: 'Employee', entityId: id, actor, message: `Employee record updated: ${Object.keys(v).filter((k) => !k.includes('Encrypted')).join(', ')}` });
  return getEmployee(id, { sensitive: true });
}

export async function changeStatus(id, { status, date, reason }, actor) {
  if (!['ON_NOTICE', 'EXITED', 'ACTIVE'].includes(status)) throw bad('Unknown status.');
  const day = date ? asDay(date) : istDay();
  const why = clean(reason, 300);
  if (status !== 'ACTIVE' && (!why || why.length < 3)) throw bad('Give the reason.');
  const $set = { status };
  if (status === 'ON_NOTICE') $set.noticeDate = new Date(`${day}T00:00:00Z`);
  if (status === 'EXITED') { $set.exitDate = new Date(`${day}T00:00:00Z`); $set.exitReason = why; }
  const res = await Employee.updateOne({ _id: oid(id) }, { $set });
  if (!res.matchedCount) throw notFound();
  await audit({ action: 'UPDATE', entityType: 'Employee', entityId: id, actor, message: `Status → ${status}${why ? `: ${why}` : ''}` });
  return getEmployee(id);
}

export async function revealBankAccount(id, actor) {
  const e = await Employee.findById(id).select('+bank.accountEncrypted code').lean();
  if (!e) throw notFound();
  await audit({ action: 'VIEW', entityType: 'Employee', entityId: id, entityNumber: e.code, actor, message: 'Full bank account number viewed' });
  return { account: decrypt(e.bank?.accountEncrypted) };
}

/* ------------------------------------------------------------------------ *
 * Holidays
 * ------------------------------------------------------------------------ */

const HOLIDAY_KINDS = ['NATIONAL', 'FESTIVAL', 'OPTIONAL'];
const DAY_RX = /^\d{4}-\d{2}-\d{2}$/;

export async function listHolidays({ year, plant, from, to } = {}) {
  const f = {};
  if (year) f.day = { $gte: `${year}-01-01`, $lte: `${year}-12-31` };
  if (DAY_RX.test(String(from || '')) || DAY_RX.test(String(to || ''))) {
    f.day = { ...(DAY_RX.test(String(from || '')) ? { $gte: from } : {}), ...(DAY_RX.test(String(to || '')) ? { $lte: to } : {}) };
  }
  if (isId(plant)) f.plant = oid(plant);
  return Holiday.find(f).sort({ day: 1 }).populate('plant', 'code name').populate('departments', 'code name').lean();
}

/**
 * The company's coming holidays, for every signed-in user — the holiday master is the one
 * source; the screens only read it. One entry per day and name, with the plants it applies to
 * (the master keeps a row per plant). The plant scope decides what a person sees: their own
 * plants, or every plant for management. A holiday limited to some departments is shown to
 * people of those departments, to anyone not tied to a department, and to HR (hr.read).
 */
export async function upcomingHolidays({ days = 120, limit = 12, from } = {}, actor) {
  const start = DAY_RX.test(String(from || '')) ? from : istDay();
  const span = Math.min(Math.max(Number(days) || 120, 1), 400);
  const end = new Date(Date.parse(`${start}T00:00:00Z`) + span * 864e5).toISOString().slice(0, 10);
  const rows = await Holiday.find({ day: { $gte: start, $lte: end } }).sort({ day: 1 })
    .populate('plant', 'code name').populate('departments', 'code name').lean();
  const allPlants = await M('Plant').countDocuments({});
  /* HR sees every holiday; anyone else, the ones for their department (or the whole plant). */
  const seesAll = Boolean(actor?.permissionSet?.has?.('hr.read'));
  const me = actor?._id && !seesAll ? await Employee.findOne({ user: actor._id }).select('department plant').lean().catch(() => null) : null;
  const myDept = seesAll ? null : me?.department ? String(me.department) : actor?.department ? String(actor.department?._id || actor.department) : null;
  const byKey = new Map();
  for (const h of rows) {
    const depts = (h.departments || []).filter(Boolean);
    if (depts.length && myDept && !depts.some((d) => String(d._id) === myDept)) continue;
    const k = `${h.day}|${h.name}`;
    const g = byKey.get(k) || { day: h.day, name: h.name, kind: h.kind, note: h.note || null, plants: [], departments: depts.map((d) => ({ _id: d._id, code: d.code, name: d.name })), ids: [] };
    if (h.plant) g.plants.push({ _id: h.plant._id, code: h.plant.code, name: h.plant.name });
    g.ids.push(h._id);
    byKey.set(k, g);
  }
  const today = istDay();
  return [...byKey.values()].slice(0, Math.min(Number(limit) || 12, 60)).map((g) => ({
    ...g,
    allPlants: allPlants > 0 && g.plants.length >= allPlants,
    weekday: new Date(`${g.day}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'long', timeZone: 'UTC' }),
    inDays: Math.round((Date.parse(`${g.day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 864e5),
  }));
}

/* Departments a holiday is limited to; each must be on the department master. */
async function cleanDepartments(list) {
  const ids = [...new Set((Array.isArray(list) ? list : []).filter(isId).map(String))];
  if (!ids.length) return [];
  const found = await M('Department').countDocuments({ _id: { $in: ids.map(oid) } });
  if (found !== ids.length) throw bad('One of the departments is not on the department master.');
  return ids.map(oid);
}

export async function addHoliday({ day, name: n, kind, plants, departments, note }, actor) {
  const d = asDay(day);
  const title = clean(n, 80);
  if (!title) throw bad('Name the holiday.');
  if (kind && !HOLIDAY_KINDS.includes(kind)) throw bad(`Type must be one of ${HOLIDAY_KINDS.join(', ')}.`);
  const ids = (Array.isArray(plants) && plants.length ? plants : (await M('Plant').find({}).select('_id').lean()).map((p) => p._id)).filter(isId);
  const set = { day: d, name: title, kind: kind || 'FESTIVAL', departments: await cleanDepartments(departments), updatedBy: actor?._id, ...(clean(note, 200) ? { note: clean(note, 200) } : {}) };
  let added = 0;
  const existing = [];
  const outside = [];
  for (const p of ids) {
    try {
      // A scoped upsert repeats the plant equality and MongoDB rejects it.
      // The unique plant/day index plus scoped save is atomic and preserves isolation.
      await Holiday.create({ ...set, plant: oid(p) });
      added++;
    } catch (err) {
      /* "All plants" from someone who manages only some: theirs are added, the others are not theirs to change. */
      if (Number(err.status || err.statusCode) === 403) { outside.push(String(p)); continue; }
      if (err.code === 11000) { existing.push(String(p)); continue; }
      throw err;
    }
  }
  if (!added && outside.length && !existing.length) throw E(403, 'No selected plants are within your access.', 'FORBIDDEN');
  if (!added && existing.length) {
    const had = await Holiday.find({ day: d, plant: { $in: existing.map(oid) } }).populate('plant', 'code').select('name plant').lean();
    throw bad(`${d} is already a holiday${had.length ? ` (${[...new Set(had.map((h) => h.name))].join(', ')} — ${had.map((h) => h.plant?.code).filter(Boolean).join(', ')})` : ''}. Edit it instead of adding it again.`, 'HOLIDAY_EXISTS');
  }
  await audit({ action: 'CREATE', entityType: 'Holiday', entityNumber: d, actor, message: `Holiday ${d} ${title} for ${added} plant(s)${existing.length ? `; ${existing.length} already had a holiday that day` : ''}` });
  return { added, alreadyHoliday: existing.length, notYourPlants: outside.length };
}

/**
 * Edits a holiday: name, type, departments, note — and the date. `everyPlant` applies the
 * change to the same holiday in every plant it is kept for (the master holds a row per plant).
 */
export async function updateHoliday(id, { name: n, kind, departments, note, day, everyPlant } = {}, actor) {
  if (!isId(id)) throw notFound('Holiday not found.');
  const h = await Holiday.findById(id).lean();
  if (!h) throw notFound('Holiday not found.');
  const $set = { updatedBy: actor?._id };
  if (n !== undefined) { const t = clean(n, 80); if (!t) throw bad('Name the holiday.'); $set.name = t; }
  if (kind !== undefined) { if (!HOLIDAY_KINDS.includes(kind)) throw bad(`Type must be one of ${HOLIDAY_KINDS.join(', ')}.`); $set.kind = kind; }
  if (departments !== undefined) $set.departments = await cleanDepartments(departments);
  if (note !== undefined) $set.note = clean(note, 200) || '';
  if (day !== undefined && day !== h.day) $set.day = asDay(day);
  const filter = everyPlant ? { day: h.day, name: h.name } : { _id: h._id };
  try {
    const r = await Holiday.updateMany(filter, { $set });
    await audit({ action: 'UPDATE', entityType: 'Holiday', entityNumber: h.day, actor, message: `Holiday ${h.day} ${h.name} edited${everyPlant ? ` in ${r.modifiedCount} plant(s)` : ''}: ${Object.keys($set).filter((k) => k !== 'updatedBy').join(', ')}` });
    return { updated: r.modifiedCount };
  } catch (err) {
    if (err?.code === 11000) throw bad(`${$set.day} is already a holiday in one of these plants.`, 'HOLIDAY_EXISTS');
    throw err;
  }
}
/**
 * A year's list at once — pasted from the company's holiday circular. Each row goes through
 * addHoliday (same checks, same audit); a day that is already a holiday is reported, not added
 * twice, so pasting the same list again changes nothing.
 */
export async function addHolidays({ rows, plants, departments } = {}, actor) {
  if (!Array.isArray(rows) || !rows.length) throw bad('Paste at least one holiday.');
  if (rows.length > 100) throw bad('At most 100 holidays at a time.');
  const out = [];
  for (const [i, row] of rows.entries()) {
    try {
      const r = await addHoliday({ day: row?.day, name: row?.name, kind: row?.kind, note: row?.note, plants, departments }, actor);
      out.push({ row: i + 1, day: row?.day, name: row?.name, ...r, status: r.added ? 'ADDED' : 'SKIPPED' });
    } catch (err) {
      out.push({ row: i + 1, day: row?.day, name: row?.name, status: err.code === 'HOLIDAY_EXISTS' ? 'ALREADY' : 'ERROR', message: err.expose ? err.message : 'Could not be saved.' });
    }
  }
  const count = (s) => out.filter((r) => r.status === s).length;
  return { rows: out, added: count('ADDED'), already: count('ALREADY'), errors: count('ERROR') };
}
/** Removes a holiday from one plant, or (`everyPlant`) from every plant it is kept for. */
export async function removeHoliday(id, actor, { everyPlant = false } = {}) {
  if (!isId(id)) throw notFound('Holiday not found.');
  if (everyPlant) {
    const h = await Holiday.findById(id).lean();
    if (!h) throw notFound('Holiday not found.');
    const r = await Holiday.deleteMany({ day: h.day, name: h.name });
    await audit({ action: 'DELETE', entityType: 'Holiday', entityNumber: h.day, actor, message: `Holiday removed: ${h.day} ${h.name} from ${r.deletedCount} plant(s)` });
    return { ok: true, removed: r.deletedCount };
  }
  const h = await Holiday.findOneAndDelete({ _id: oid(id) }).lean();
  if (!h) throw notFound('Holiday not found.');
  await audit({ action: 'DELETE', entityType: 'Holiday', entityNumber: h.day, actor, message: `Holiday removed: ${h.day} ${h.name}` });
  return { ok: true, removed: 1 };
}
const holidayDays = async (plant, from, to) => (await Holiday.find({ plant, day: { $gte: from, $lte: to } }).select('day').lean()).map((h) => h.day);

/* ------------------------------------------------------------------------ *
 * Attendance
 * ------------------------------------------------------------------------ */

const onRoll = (day) => ({ dateOfJoining: { $lte: new Date(`${day}T23:59:59Z`) }, $or: [{ exitDate: null }, { exitDate: { $gte: new Date(`${day}T00:00:00Z`) } }] });

/** Pure helper: whether a company holiday applies to a specific employee (plant + optional department restriction). */
export function holidayMatchesEmployee(holiday, employee) {
  if (!holiday || !employee) return false;
  if (S(holiday.plant) !== S(employee.plant)) return false;
  const depts = Array.isArray(holiday.departments) ? holiday.departments.filter(Boolean) : [];
  if (!depts.length) return true;
  const empDept = S(employee.department);
  return Boolean(empDept && depts.some((d) => S(d) === empDept));
}

export async function dayRegister({ day, plant, department } = {}) {
  const d = asDay(day || istDay());
  const f = { ...onRoll(d) };
  if (isId(plant)) f.plant = oid(plant);
  if (isId(department)) f.department = oid(department);
  const emps = await Employee.find(f).sort({ code: 1 }).select('code name plant department designation weeklyOffs shift').populate('department', 'name').populate('shift', 'code').lean();
  const [marks, hols] = await Promise.all([
    AttendanceDay.find({ day: d, employee: { $in: emps.map((e) => e._id) } }).lean(),
    Holiday.find({ day: d }).select('plant departments name').lean(),
  ]);
  const markByEmp = new Map(marks.map((a) => [S(a.employee), a]));
  return {
    day: d, plant: plant || '',
    rows: emps.map((e) => {
      const a = markByEmp.get(S(e._id));
      const hol = hols.find((h) => holidayMatchesEmployee(h, e)) || null;
      const expected = hol ? 'HOLIDAY' : (e.weeklyOffs || [0]).includes(weekday(d)) ? 'WEEKLY_OFF' : null;
      return { employee: { _id: e._id, code: e.code, name: e.name, designation: e.designation, department: e.department?.name, shift: e.shift?.code }, record: a || null, expected, holiday: hol?.name || null };
    }),
  };
}

export async function markAttendance({ day, entries = [] }, actor) {
  const d = asDay(day);
  if (d > istDay()) throw bad('Attendance cannot be marked for a future day.');
  if (!Array.isArray(entries) || !entries.length) throw bad('Nothing to mark.');
  const emps = new Map((await Employee.find({ _id: { $in: entries.map((x) => x.employee).filter(isId).map(oid) } }).select('plant').lean()).map((e) => [S(e._id), e]));
  const locked = new Map((await AttendanceDay.find({ day: d, employee: { $in: [...emps.keys()].map(oid) }, source: 'LEAVE' }).select('employee').lean()).map((a) => [S(a.employee), true]));
  let saved = 0; const skipped = [];
  for (const x of entries) {
    const e = emps.get(S(x.employee));
    if (!e) continue;
    if (!ATTENDANCE.includes(x.status)) throw bad(`Unknown attendance status ${x.status}.`);
    if (locked.get(S(x.employee))) { skipped.push(S(x.employee)); continue; } // approved leave: cancel the leave to change it
    if (x.status === 'LEAVE') throw bad('Leave is recorded by approving a leave request, not by marking attendance.');
    const time = (t) => (t && /^\d{2}:\d{2}$/.test(t) ? t : undefined);
    const inT = time(x.inTime); const outT = time(x.outTime);
    const hours = inT && outT ? Math.max(0, Math.round(((Date.parse(`1970-01-01T${outT}:00Z`) - Date.parse(`1970-01-01T${inT}:00Z`)) / 36e5 + (outT < inT ? 24 : 0)) * 100) / 100) : undefined;
    await AttendanceDay.updateOne({ employee: oid(x.employee), day: d }, { $set: { plant: e.plant, status: x.status, fraction: x.status === 'HALF_DAY' ? 0.5 : 1, inTime: inT, outTime: outT, hours, source: 'MANUAL', remarks: clean(x.remarks, 200), markedBy: actor?._id } }, { upsert: true });
    saved += 1;
  }
  await audit({ action: 'UPDATE', entityType: 'Attendance', entityNumber: d, actor, message: `Attendance marked for ${saved} employee(s)${skipped.length ? `; ${skipped.length} on approved leave left as is` : ''}` });
  return { saved, skipped: skipped.length };
}

/** Operators who booked production that day are present (only where nothing is marked yet). */
export async function fillFromProduction({ day, plant }, actor) {
  const d = asDay(day);
  const start = new Date(`${d}T00:00:00+05:30`); const end = new Date(`${d}T23:59:59.999+05:30`);
  const users = new Set();
  for (const model of ['ProductionEntry', 'ProductionBooking']) {
    if (!M(model)) continue;
    /* Attendance is a plant matter: every operator who booked at this plant, whichever business line the
       work order is for. Plant isolation still applies; division and ownership do not. */
    const ids = await withoutDivisionScope(() => M(model).distinct('operator', { date: { $gte: start, $lte: end }, operator: { $ne: null }, ...(isId(plant) ? { plant: oid(plant) } : {}) })).catch(() => []);
    ids.forEach((u) => users.add(S(u)));
  }
  if (!users.size) return { marked: 0, operators: 0 };
  const emps = await Employee.find({ user: { $in: [...users].map(oid) }, ...onRoll(d) }).select('plant').lean();
  let marked = 0;
  for (const e of emps) {
    const r = await AttendanceDay.updateOne({ employee: e._id, day: d }, { $setOnInsert: { employee: e._id, day: d, plant: e.plant, status: 'PRESENT', fraction: 1, source: 'PRODUCTION', remarks: 'Booked production', markedBy: actor?._id } }, { upsert: true });
    marked += r.upsertedCount || 0;
  }
  await audit({ action: 'UPDATE', entityType: 'Attendance', entityNumber: d, actor, message: `Present from production bookings: ${marked} of ${emps.length} linked operator(s)` });
  return { marked, operators: emps.length, unlinked: users.size - emps.length };
}

const istClock = (val) => {
  if (!val) return undefined;
  const s = String(val).trim();
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(s)) return s.slice(0, 5);
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms + 5.5 * 3600e3).toISOString().slice(11, 16);
};
const normCode = (v) => String(v || '').trim().toUpperCase();
const normLooseCode = (v) => normCode(v).replace(/[^A-Z0-9]/g, '').replace(/^0+/, '') || normCode(v);
const normPersonName = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Sync attendance for a day from OnTime biometric punches (only where nothing is marked yet).
 * Matches by exact employee code first, then unique normalized code, then unique full name.
 * Never overwrites manual HR marks or approved leave ($setOnInsert).
 */
export async function fillFromBiometric({ day, plant } = {}, actor, { biometricRegister = bioView.dayRegister, EmployeeModel = Employee, AttendanceModel = AttendanceDay, auditFn = audit } = {}) {
  const d = asDay(day || istDay());
  if (d > istDay()) throw bad('Attendance cannot be synced for a future day.');
  const reg = await biometricRegister({ day: d, status: 'ACTIVE' });
  if (!reg?.configured) return { configured: false, marked: 0, matched: 0, unmatched: 0, skippedExisting: 0 };
  const bioRows = (reg.rows || []).filter((r) => r.kind === 'PRESENT' || r.kind === 'HALF_DAY' || r.kind === 'PUNCHED' || Number(r.punches) > 0);
  if (!bioRows.length) return { configured: true, marked: 0, matched: 0, unmatched: 0, skippedExisting: 0 };

  const f = { ...onRoll(d) };
  if (isId(plant)) f.plant = oid(plant);
  const emps = await EmployeeModel.find(f).select('code name plant').lean();
  const byExactCode = new Map();
  const byLooseCode = new Map();
  const looseCounts = new Map();
  const byName = new Map();
  const nameCounts = new Map();
  for (const e of emps) {
    const c = normCode(e.code);
    if (c) byExactCode.set(c, e);
    const lc = normLooseCode(e.code);
    if (lc) { looseCounts.set(lc, (looseCounts.get(lc) || 0) + 1); byLooseCode.set(lc, e); }
    const nm = normPersonName(e.name);
    if (nm) { nameCounts.set(nm, (nameCounts.get(nm) || 0) + 1); byName.set(nm, e); }
  }

  let marked = 0; let matched = 0; let unmatched = 0; let skippedExisting = 0;
  const seenEmp = new Set();
  for (const r of bioRows) {
    const rc = normCode(r.code);
    const rlc = normLooseCode(r.code);
    const rnm = normPersonName(r.name);
    const emp = (rc && byExactCode.get(rc))
      || (rlc && looseCounts.get(rlc) === 1 && byLooseCode.get(rlc))
      || (rnm && nameCounts.get(rnm) === 1 && byName.get(rnm))
      || null;
    if (!emp) { unmatched += 1; continue; }
    if (seenEmp.has(S(emp._id))) continue;
    seenEmp.add(S(emp._id));
    matched += 1;

    const isHalf = r.kind === 'HALF_DAY';
    const inTime = istClock(r.firstIn || r.ontime?.inTime);
    const outTime = istClock(r.lastOut || r.ontime?.outTime);
    const mins = Number.isFinite(Number(r.onSiteMinutes)) ? Number(r.onSiteMinutes) : Number(r.ontime?.workingMinutes);
    const hours = Number.isFinite(mins) && mins > 0 ? Math.round((mins / 60) * 100) / 100 : undefined;

    const res = await AttendanceModel.updateOne(
      { employee: emp._id, day: d },
      {
        $setOnInsert: {
          employee: emp._id,
          day: d,
          plant: emp.plant,
          status: isHalf ? 'HALF_DAY' : 'PRESENT',
          fraction: isHalf ? 0.5 : 1,
          ...(inTime ? { inTime } : {}),
          ...(outTime ? { outTime } : {}),
          ...(hours != null ? { hours } : {}),
          source: 'BIOMETRIC',
          remarks: 'Synced from biometric',
          markedBy: actor?._id,
        },
      },
      { upsert: true },
    );
    if (res?.upsertedCount) marked += 1;
    else skippedExisting += 1;
  }
  await auditFn({ action: 'UPDATE', entityType: 'Attendance', entityNumber: d, actor, message: `Biometric sync: ${marked} marked (${matched} matched, ${skippedExisting} already marked, ${unmatched} unmatched)` });
  return { configured: true, marked, matched, unmatched, skippedExisting };
}

/**
 * Pure payroll-ready calculation for one employee's monthly attendance row:
 *  - excludes days before joining and after exit from `unmarked`
 *  - excludes company holidays (matching plant + department) and weekly offs from `unmarked`
 *  - separates paid leave from unpaid leave (LOP) so `paidDays` never over-pays LOP
 *  - sums worked hours cleanly
 */
export function computeMonthRow({ employee: e, records = [], days = [], holidays = [], leavePaidById = new Map(), leavePaidByCode = new Map(), leaveRequestById = new Map() }) {
  const c = Object.fromEntries(ATTENDANCE.map((s) => [s, 0]));
  let paidLeave = 0;
  let unpaidLeave = 0;
  let workedHours = 0;
  for (const r of records) {
    const qty = r.status === 'HALF_DAY' ? 0.5 : r.status === 'LEAVE' ? (Number(r.fraction) || 1) : 1;
    if (c[r.status] !== undefined) c[r.status] += qty;
    if (r.status === 'LEAVE') {
      const lr = r.leaveRequest ? leaveRequestById.get(S(r.leaveRequest)) : null;
      const remarkCode = String(r.remarks || '').trim().split(/\s+/)[0]?.toUpperCase();
      let isPaid = true;
      if (lr?.type && leavePaidById.has(S(lr.type))) isPaid = leavePaidById.get(S(lr.type));
      else if (lr?.typeCode && leavePaidByCode.has(String(lr.typeCode).toUpperCase())) isPaid = leavePaidByCode.get(String(lr.typeCode).toUpperCase());
      else if (remarkCode && leavePaidByCode.has(remarkCode)) isPaid = leavePaidByCode.get(remarkCode);
      else if (remarkCode === 'LOP' || remarkCode === 'LWP') isPaid = false;
      if (isPaid) paidLeave += qty;
      else unpaidLeave += qty;
    }
    if (Number.isFinite(Number(r.hours)) && Number(r.hours) > 0) workedHours += Number(r.hours);
  }
  const marked = new Set(records.map((r) => r.day));
  const joinedDay = e.dateOfJoining ? istDay(e.dateOfJoining) : null;
  const exitedDay = e.exitDate ? istDay(e.exitDate) : null;
  const weeklyOffs = Array.isArray(e.weeklyOffs) && e.weeklyOffs.length ? e.weeklyOffs : [0];
  let unmarked = 0;
  let calendarOffs = 0;
  for (const d of days) {
    if (joinedDay && d < joinedDay) continue;
    if (exitedDay && d > exitedDay) continue;
    if (marked.has(d)) continue;
    const isHoliday = holidays.some((h) => h.day === d && holidayMatchesEmployee(h, e));
    if (isHoliday || weeklyOffs.includes(weekday(d))) { calendarOffs += 1; continue; }
    unmarked += 1;
  }
  const paidDays = Math.round((c.PRESENT + c.HALF_DAY + c.ON_DUTY + c.WEEKLY_OFF + c.HOLIDAY + paidLeave) * 2) / 2;
  return {
    employee: { _id: e._id, code: e.code, name: e.name, department: e.department?.name },
    ...c,
    paidLeave: Math.round(paidLeave * 2) / 2,
    unpaidLeave: Math.round(unpaidLeave * 2) / 2,
    calendarOffs,
    workedHours: Math.round(workedHours * 10) / 10,
    unmarked,
    paidDays,
  };
}

export async function monthSummary({ month, plant } = {}) {
  const m = /^\d{4}-\d{2}$/.test(String(month || '')) ? month : istDay().slice(0, 7);
  const from = `${m}-01`; const to = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const f = { dateOfJoining: { $lte: new Date(`${to}T23:59:59Z`) }, $or: [{ exitDate: null }, { exitDate: { $gte: new Date(`${from}T00:00:00Z`) } }] };
  if (isId(plant)) f.plant = oid(plant);
  const emps = await Employee.find(f).sort({ code: 1 }).select('code name department weeklyOffs plant dateOfJoining exitDate').populate('department', 'name').lean();
  const [recs, hols, lTypes] = await Promise.all([
    AttendanceDay.find({ day: { $gte: from, $lte: to }, employee: { $in: emps.map((e) => e._id) } }).lean(),
    Holiday.find({ ...(isId(plant) ? { plant: oid(plant) } : {}), day: { $gte: from, $lte: to } }).select('plant departments day name').lean(),
    LeaveType.find({}).select('_id code paid').lean(),
  ]);
  const leaveReqIds = [...new Set(recs.map((r) => r.leaveRequest).filter(Boolean).map(S))];
  const leaveReqs = leaveReqIds.length ? await LeaveRequest.find({ _id: { $in: leaveReqIds.map(oid) } }).select('_id type typeCode').lean() : [];
  const leaveRequestById = new Map(leaveReqs.map((lr) => [S(lr._id), lr]));
  const leavePaidById = new Map(lTypes.map((lt) => [S(lt._id), lt.paid !== false]));
  const leavePaidByCode = new Map(lTypes.map((lt) => [String(lt.code || '').toUpperCase(), lt.paid !== false]));

  const by = new Map();
  for (const r of recs) { const k = S(r.employee); by.set(k, [...(by.get(k) || []), r]); }
  const days = daysBetween(from, to).filter((d) => d <= istDay());
  return {
    month: m, days: days.length,
    rows: emps.map((e) => computeMonthRow({
      employee: e,
      records: by.get(S(e._id)) || [],
      days,
      holidays: hols,
      leavePaidById,
      leavePaidByCode,
      leaveRequestById,
    })),
  };
}

/* ------------------------------------------------------------------------ *
 * Leave
 * ------------------------------------------------------------------------ */

export const DEFAULT_LEAVE_TYPES = [
  { code: 'CL', name: 'Casual leave', annualQuota: 8, paid: true, allowHalfDay: true },
  { code: 'SL', name: 'Sick leave', annualQuota: 8, paid: true, allowHalfDay: true },
  { code: 'EL', name: 'Earned leave', annualQuota: 15, paid: true, allowHalfDay: false, maxCarryForward: 30 },
  { code: 'LOP', name: 'Leave without pay', annualQuota: 0, paid: false, allowHalfDay: true, allowNegative: true },
];
export const leaveTypes = () => LeaveType.find({ isActive: true }).sort({ code: 1 }).lean();
export async function saveLeaveType(body, actor) {
  const code = clean(body.code, 10)?.toUpperCase();
  if (!code || !clean(body.name, 60)) throw bad('Code and name are required.');
  const $set = { name: clean(body.name, 60), annualQuota: Math.max(0, Number(body.annualQuota) || 0), paid: body.paid !== false, allowHalfDay: body.allowHalfDay !== false, allowNegative: Boolean(body.allowNegative), maxCarryForward: Math.max(0, Number(body.maxCarryForward) || 0), isActive: body.isActive !== false };
  await LeaveType.updateOne({ code }, { $set, $setOnInsert: { code } }, { upsert: true });
  await audit({ action: 'UPDATE', entityType: 'LeaveType', entityNumber: code, actor, message: `Leave type ${code}: ${$set.annualQuota} days/year` });
  return LeaveType.findOne({ code }).lean();
}

export async function balances(employeeId, ly = leaveYearOf(istDay())) {
  const e = await Employee.findById(employeeId).select('dateOfJoining').lean();
  if (!e) throw notFound();
  const { from, to } = leaveYearRange(ly);
  const [types, taken, adj] = await Promise.all([
    leaveTypes(),
    LeaveRequest.aggregate([{ $match: { employee: oid(employeeId), leaveYear: ly, status: { $in: ['APPROVED', 'PENDING'] } } }, { $group: { _id: { t: '$type', s: '$status' }, days: { $sum: '$days' } } }]),
    LeaveAdjustment.aggregate([{ $match: { employee: oid(employeeId), leaveYear: ly } }, { $group: { _id: '$type', days: { $sum: '$days' } } }]),
  ]);
  const t = (type, s) => taken.find((x) => S(x._id.t) === S(type) && x._id.s === s)?.days || 0;
  return types.map((lt) => {
    const ent = entitlement({ quota: lt.annualQuota, joining: e.dateOfJoining.toISOString().slice(0, 10), yearFrom: from, yearTo: to });
    const adjusted = adj.find((x) => S(x._id) === S(lt._id))?.days || 0;
    const used = t(lt._id, 'APPROVED'); const pending = t(lt._id, 'PENDING');
    return { type: { _id: lt._id, code: lt.code, name: lt.name, paid: lt.paid, allowHalfDay: lt.allowHalfDay }, leaveYear: ly, entitled: ent, adjusted, used, pending, available: lt.paid ? Math.round((ent + adjusted - used - pending) * 2) / 2 : null };
  });
}

async function nextLeaveNumber() {
  const y = istDay().slice(0, 4);
  const res = await mongoose.connection.db.collection('hr_counters').findOneAndUpdate({ _id: `leave:${y}` }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
  return `LV/${y}/${String(res?.value?.seq ?? res?.seq).padStart(5, '0')}`;
}

async function notifyLeaveApplied({ doc, employee, leaveType, actor }) {
  try {
    const audience = await resolveRecipients(
      { to: [employee?.reportingManager?.user, 'hr.approve'].filter(Boolean) },
      { plant: employee?.plant, actor: actor?._id },
    );
    const recipients = [...(audience?.to || [])].map((u) => u?._id).filter(Boolean);
    if (!recipients.length) return;
    await writeNotifications(recipients.map((recipient) => ({
      recipient,
      plant: employee?.plant,
      module: 'hr',
      type: 'LeaveRequest.applied',
      severity: 'INFO',
      title: `${employee.name} applied for ${leaveType.code} (${doc.days}d)`,
      body: `${doc.from}${doc.to !== doc.from ? ` → ${doc.to}` : ''}${doc.halfDay ? ' (half day)' : ''} · ${doc.reason}`,
      entityType: 'LeaveRequest',
      entityId: doc._id,
      entityNumber: doc.number,
      link: '/hr/leave',
      createdBy: actor?._id,
    })));
  } catch { /* notification failure never blocks leave workflow */ }
}

async function notifyLeaveDecided({ leave, employee, approve, note, actor }) {
  try {
    if (!employee?.user) return;
    await writeNotifications([{
      recipient: employee.user,
      plant: employee.plant,
      module: 'hr',
      type: 'LeaveRequest.decided',
      severity: approve ? 'SUCCESS' : 'WARNING',
      title: `Leave ${leave.number} ${approve ? 'approved' : 'rejected'}`,
      body: `${leave.typeCode} · ${leave.from}${leave.to !== leave.from ? ` → ${leave.to}` : ''}${note ? ` — ${clean(note, 200)}` : ''}`,
      entityType: 'LeaveRequest',
      entityId: leave._id,
      entityNumber: leave.number,
      link: '/hr/me',
      createdBy: actor?._id,
    }]);
  } catch { /* notification failure never blocks leave workflow */ }
}

export async function applyLeave({ employee, type, from, to, halfDay = false, reason }, actor) {
  if (!isId(employee)) throw notFound();
  const e = await Employee.findById(employee).select('code name plant weeklyOffs status dateOfJoining exitDate reportingManager').populate('reportingManager', 'user').lean();
  if (!e || e.status === 'EXITED') throw notFound('Employee not found, or has left.');
  const lt = isId(type) ? await LeaveType.findById(type).lean() : await LeaveType.findOne({ code: String(type || '').toUpperCase() }).lean();
  if (!lt || !lt.isActive) throw bad('Choose the leave type.');
  const f = asDay(from, 'From'); const t = asDay(to || from, 'To');
  if (t < f) throw bad('"To" is before "From".');
  if (halfDay && !lt.allowHalfDay) throw bad(`${lt.name} cannot be taken as a half day.`);
  if (leaveYearOf(f) !== leaveYearOf(t)) throw bad('A leave cannot cross the leave year; apply for each year separately.');
  const why = clean(reason, 500);
  if (!why || why.length < 3) throw bad('Give a reason.');
  const { days } = countLeaveDays({ from: f, to: t, halfDay, weeklyOffs: e.weeklyOffs || [0], holidays: await holidayDays(e.plant, f, t) });
  if (!days) throw bad('Those dates are all weekly offs or holidays.');
  const overlap = await LeaveRequest.findOne({ employee: e._id, status: { $in: ['PENDING', 'APPROVED'] }, from: { $lte: t }, to: { $gte: f } }).select('number').lean();
  if (overlap) throw conflict(`Overlaps leave ${overlap.number}.`);
  const ly = leaveYearOf(f);
  if (lt.paid && !lt.allowNegative) {
    const b = (await balances(e._id, ly)).find((x) => S(x.type._id) === S(lt._id));
    if (b && days > b.available) throw conflict(`${e.name} has ${b.available} day(s) of ${lt.name} left in ${ly}; this needs ${days}. Use leave without pay for the rest.`);
  }
  const doc = await LeaveRequest.create({ number: await nextLeaveNumber(), employee: e._id, plant: e.plant, type: lt._id, typeCode: lt.code, from: f, to: t, halfDay, days, leaveYear: ly, reason: why, appliedBy: actor?._id, appliedByName: name(actor) });
  await audit({ action: 'CREATE', entityType: 'LeaveRequest', entityId: doc._id, entityNumber: doc.number, actor, message: `${e.code} ${lt.code} ${f}${t !== f ? `–${t}` : ''} (${days} day)` });
  await notifyLeaveApplied({ doc, employee: e, leaveType: lt, actor });
  return doc.toObject();
}

export async function decideLeave({ id, approve, note }, actor, { approveAll = false } = {}) {
  if (!isId(id)) throw notFound('Leave request not found.');
  const r = await LeaveRequest.findById(id).lean();
  if (!r) throw notFound('Leave request not found.');
  if (r.status !== 'PENDING') throw conflict(`${r.number} is already ${r.status.toLowerCase()}.`);
  const e = await Employee.findById(r.employee).select('user reportingManager weeklyOffs plant code').populate('reportingManager', 'user').lean();
  if (S(e?.user) && S(e.user) === S(actor?._id)) throw E(403, 'You cannot approve your own leave.', 'SELF_APPROVAL');
  const isManager = S(e?.reportingManager?.user) && S(e.reportingManager.user) === S(actor?._id);
  if (!approveAll && !isManager) throw E(403, 'Only HR or the employee\'s reporting manager can decide this leave.', 'FORBIDDEN');
  if (!approve && (!clean(note, 300) || clean(note, 300).length < 3)) throw bad('Say why it is rejected.');
  const res = await LeaveRequest.updateOne({ _id: r._id, status: 'PENDING' }, { $set: { status: approve ? 'APPROVED' : 'REJECTED', decidedBy: actor?._id, decidedByName: name(actor), decidedAt: new Date(), decisionNote: clean(note, 300) } });
  if (!res.modifiedCount) throw conflict('Decided a moment ago — refresh.');
  if (approve) {
    const { dates } = countLeaveDays({ from: r.from, to: r.to, halfDay: false, weeklyOffs: e.weeklyOffs || [0], holidays: await holidayDays(e.plant, r.from, r.to) });
    for (const d of dates) {
      await AttendanceDay.updateOne({ employee: r.employee, day: d }, { $set: { plant: e.plant, status: 'LEAVE', fraction: r.halfDay ? 0.5 : 1, source: 'LEAVE', leaveRequest: r._id, remarks: `${r.typeCode} ${r.number}`, markedBy: actor?._id } }, { upsert: true });
    }
  }
  await audit({ action: 'UPDATE', entityType: 'LeaveRequest', entityId: r._id, entityNumber: r.number, actor, message: `${approve ? 'Approved' : 'Rejected'}${note ? `: ${note}` : ''}` });
  await notifyLeaveDecided({ leave: r, employee: e, approve, note, actor });
  return LeaveRequest.findById(r._id).lean();
}

export async function cancelLeave({ id, reason }, actor, { approveAll = false } = {}) {
  const r = isId(id) ? await LeaveRequest.findById(id).lean() : null;
  if (!r) throw notFound('Leave request not found.');
  if (!['PENDING', 'APPROVED'].includes(r.status)) throw conflict(`${r.number} is ${r.status.toLowerCase()}.`);
  const own = S(r.appliedBy) === S(actor?._id);
  if (!approveAll && !own) throw E(403, 'Only HR or the applicant can cancel this leave.', 'FORBIDDEN');
  if (!approveAll && r.status === 'APPROVED' && r.from <= istDay()) throw conflict('Leave that has started can only be cancelled by HR.');
  await LeaveRequest.updateOne({ _id: r._id }, { $set: { status: 'CANCELLED', decisionNote: clean(reason, 300) || 'Cancelled', decidedBy: actor?._id, decidedByName: name(actor), decidedAt: new Date() } });
  await AttendanceDay.deleteMany({ leaveRequest: r._id, source: 'LEAVE' });
  await audit({ action: 'UPDATE', entityType: 'LeaveRequest', entityId: r._id, entityNumber: r.number, actor, message: `Cancelled: ${clean(reason, 300) || ''}` });
  return { ok: true };
}

export async function listLeave({ status, plant, employee, limit = 300 } = {}) {
  const f = {};
  if (status && status !== 'ALL') f.status = status;
  if (isId(plant)) f.plant = oid(plant);
  if (isId(employee)) f.employee = oid(employee);
  return LeaveRequest.find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 300, 1000)).populate('employee', 'code name designation').populate('type', 'code name').lean();
}

export async function adjustLeave({ employee, type, days, kind, reason, leaveYear }, actor) {
  const e = isId(employee) ? await Employee.findById(employee).select('plant code').lean() : null;
  if (!e) throw notFound();
  const lt = isId(type) ? await LeaveType.findById(type).lean() : null;
  if (!lt) throw bad('Choose the leave type.');
  const n = Number(days);
  if (!Number.isFinite(n) || n === 0 || Math.abs(n) > 365 || Math.round(n * 2) !== n * 2) throw bad('Days must be a non-zero multiple of 0.5.');
  if (!clean(reason, 300)) throw bad('Give the reason.');
  const doc = await LeaveAdjustment.create({ employee: e._id, plant: e.plant, type: lt._id, leaveYear: leaveYear || leaveYearOf(istDay()), days: n, kind: kind || 'CORRECTION', reason: clean(reason, 300), by: actor?._id, byName: name(actor) });
  await audit({ action: 'UPDATE', entityType: 'Employee', entityId: e._id, entityNumber: e.code, actor, message: `${lt.code} ${n > 0 ? '+' : ''}${n} (${doc.kind}): ${doc.reason}` });
  return doc.toObject();
}

/* ------------------------------------------------------------------------ *
 * Dashboard and self-service
 * ------------------------------------------------------------------------ */

const md = (d) => (d ? new Date(d).toISOString().slice(5, 10) : null);
function upcoming(list, field, n = 14) {
  const today = istDay();
  const keys = new Set(daysBetween(today, new Date(Date.parse(`${today}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10)).map((d) => d.slice(5)));
  return list.filter((e) => keys.has(md(e[field])));
}

/** Pure helper: compute today's accurate attendance breakdown (respects company holidays & weekly offs). */
export function computeDashboardAttendance({ employees = [], marks = [], today, holidays = [] }) {
  const marked = new Map(marks.map((a) => [S(a.employee), a.status]));
  const att = { PRESENT: 0, ABSENT: 0, LEAVE: 0, HALF_DAY: 0, OFF: 0, UNMARKED: 0 };
  for (const e of employees) {
    const s = marked.get(S(e._id));
    const hasHoliday = holidays.some((h) => holidayMatchesEmployee(h, e));
    const isWeeklyOff = (e.weeklyOffs || [0]).includes(weekday(today));
    if (s === 'WEEKLY_OFF' || s === 'HOLIDAY' || (!s && (hasHoliday || isWeeklyOff))) att.OFF += 1;
    else if (s === 'ON_DUTY') att.PRESENT += 1;
    else if (s) att[s] = (att[s] || 0) + 1;
    else att.UNMARKED += 1;
  }
  const expectedWorking = Math.max(0, employees.length - att.OFF);
  const attendanceRatePct = expectedWorking > 0
    ? Math.round(((att.PRESENT + att.HALF_DAY * 0.5) / expectedWorking) * 1000) / 10
    : null;
  return { ...att, expectedWorking, attendanceRatePct };
}

export async function dashboard({ plant } = {}) {
  const today = istDay();
  const pf = isId(plant) ? { plant: oid(plant) } : {};
  const current = await Employee.find({ ...pf, status: { $in: ['ACTIVE', 'ON_NOTICE'] } })
    .select('code name plant department employmentType dateOfBirth dateOfJoining probationEndDate weeklyOffs status user statutory.pan bank.accountLast4')
    .populate('department', 'name').populate('plant', 'code').lean();
  const monthStart = `${today.slice(0, 7)}-01`;
  const yearAgo = new Date(Date.parse(`${today}T00:00:00Z`) - 365 * 864e5);
  const [marks, todayHols, pendingLeave, exitsMonth, exits12, docsExpiring, pendingCount, joinVerify, joinWaiting] = await Promise.all([
    AttendanceDay.find({ ...pf, day: today }).select('employee status').lean(),
    Holiday.find({ ...pf, day: today }).select('plant departments name kind').lean(),
    LeaveRequest.find({ ...pf, status: 'PENDING' }).sort({ from: 1, _id: 1 }).limit(8)
      .select('employee typeCode from to days createdAt').populate('employee', 'code name').lean(),
    Employee.countDocuments({ ...pf, status: 'EXITED', exitDate: { $gte: new Date(`${monthStart}T00:00:00Z`) } }),
    Employee.countDocuments({ ...pf, status: 'EXITED', exitDate: { $gte: yearAgo } }),
    M('BusinessDocument') ? M('BusinessDocument').countDocuments({ ...pf, entityType: 'Employee', status: 'ACTIVE', validUntil: { $lte: new Date(Date.now() + 30 * 864e5) } }).catch(() => null) : null,
    LeaveRequest.countDocuments({ ...pf, status: 'PENDING' }),
    Employee.countDocuments({ ...pf, 'onboarding.status': 'SUBMITTED' }),
    Employee.countDocuments({ ...pf, 'onboarding.status': { $in: ['DETAILS_PENDING', 'RETURNED'] } }),
  ]);
  const count = (key) => current.reduce((m, e) => { const k = key(e) || '—'; m[k] = (m[k] || 0) + 1; return m; }, {});
  const att = computeDashboardAttendance({ employees: current, marks, today, holidays: todayHols });
  const missingPan = current.filter((e) => !e.statutory?.pan).length;
  const missingBank = current.filter((e) => !e.bank?.accountLast4).length;
  const missingLogin = current.filter((e) => !e.user).length;
  const payrollReady = current.filter((e) => e.statutory?.pan && e.bank?.accountLast4).length;
  const in30 = new Date(Date.parse(`${today}T00:00:00Z`) + 30 * 864e5);
  return {
    today,
    todayHolidays: [...new Set(todayHols.map((h) => h.name).filter(Boolean))],
    headcount: current.length,
    onNotice: current.filter((e) => e.status === 'ON_NOTICE').length,
    byPlant: count((e) => e.plant?.code), byDepartment: count((e) => e.department?.name), byType: count((e) => e.employmentType),
    joinersThisMonth: current.filter((e) => e.dateOfJoining && istDay(e.dateOfJoining) >= monthStart).length,
    exitsThisMonth: exitsMonth,
    attritionPct: current.length ? Math.round((exits12 / ((current.length + exits12) || 1)) * 1000) / 10 : 0,
    attendanceToday: att,
    compliance: {
      total: current.length,
      payrollReady,
      completePct: current.length ? Math.round((payrollReady / current.length) * 100) : 100,
      missingPan,
      missingBank,
      missingLogin,
    },
    pendingLeave: { count: pendingCount, items: pendingLeave.map(l => ({
      ...l, waitingDays: l.createdAt ? Math.max(0, Math.floor((Date.now() - l.createdAt.getTime()) / 864e5)) : null,
    })) },
    birthdays: upcoming(current, 'dateOfBirth').map((e) => ({ _id: e._id, code: e.code, name: e.name, date: md(e.dateOfBirth) })),
    anniversaries: upcoming(current, 'dateOfJoining').filter((e) => istDay(e.dateOfJoining).slice(0, 4) < today.slice(0, 4))
      .map((e) => ({ _id: e._id, code: e.code, name: e.name, date: md(e.dateOfJoining), years: Number(today.slice(0, 4)) - Number(istDay(e.dateOfJoining).slice(0, 4)) })),
    probationEnding: current.filter((e) => e.probationEndDate && e.probationEndDate >= new Date(`${today}T00:00:00Z`) && e.probationEndDate <= in30)
      .map((e) => ({ _id: e._id, code: e.code, name: e.name, date: istDay(e.probationEndDate) })),
    documentsExpiring: docsExpiring,
    joining: { toVerify: joinVerify, waitingForDetails: joinWaiting },
  };
}

export async function me(actor) {
  const e = await Employee.findOne({ user: actor?._id }).populate('plant', 'code name').populate('department', 'name').populate('reportingManager', 'code name').lean();
  if (!e) return { employee: null };
  const [bal, requests] = await Promise.all([balances(e._id), LeaveRequest.find({ employee: e._id }).sort({ createdAt: -1 }).limit(20).populate('type', 'code name').lean()]);
  return { employee: shape(e), balances: bal, requests };
}

export default {
  istDay, daysBetween, leaveYearOf, leaveYearRange, countLeaveDays, entitlement, encrypt, decrypt,
  holidayMatchesEmployee, computeMonthRow, computeDashboardAttendance,
  listEmployees, getEmployee, createEmployee, updateEmployee, changeStatus, revealBankAccount,
  listHolidays, upcomingHolidays, addHoliday, addHolidays, updateHoliday, removeHoliday, dayRegister, markAttendance, fillFromProduction, fillFromBiometric, monthSummary,
  leaveTypes, saveLeaveType, balances, applyLeave, decideLeave, cancelLeave, listLeave, adjustLeave, dashboard, me, DEFAULT_LEAVE_TYPES,
};
