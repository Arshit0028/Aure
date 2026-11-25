import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Employee, EMPLOYMENT_TYPES } from '../models/hr.js';
import { readEmployee, nextEmployeeCode, shape, istDay } from './hr.js';
import { plantReach, hrPlantScope, privileged, isAdminActor } from './hrAccess.js';
import { invalidatePlantScope, currentPlantScope } from '../tenancy/plantScope.js';
import { recordAudit } from './audit.js';
import { forgetUser } from './authCache.js';

/**
 * Joining — one person, one employee record, one login.
 *
 * HR (or an administrator) creates the joiner with only what the company
 * decides: name, plant, department, designation, joining date, employment type,
 * roles. The ERP generates the rest of the access:
 *
 *   User ID             the employee code (NEMR001-0007) — signs in with it, or a work e-mail if given
 *   temporary password  shown once on the joining slip; changed at first sign-in
 *   roles + plant       what they may do, and where
 *
 * The person then fills in their own details at first sign-in — date of birth,
 * phone, address, emergency contact, PAN / Aadhaar (last four only) / UAN /
 * ESIC, bank — and submits them. HR verifies or sends them back with a note.
 * Company fields (plant, department, designation, grade, joining date, manager,
 * status) are never editable by the person.
 *
 * Every existing login is linked to an employee record by
 * src/seed/linkUsersToEmployees.js, so HR sees everyone who signs in.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const clean = (v, max) => (v == null ? undefined : String(v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) || undefined);
const audit = (e) => recordAudit({ module: 'hr', ...e }).catch(() => {});
export const PLACEHOLDER_DOMAIN = () => String(process.env.LOGIN_PLACEHOLDER_DOMAIN || 'no-email.invalid').toLowerCase();
const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/* ------------------------------- pure rules ------------------------------- */

/** A temporary password: 12 characters in three groups, no look-alike characters. Tested. */
export function generatePassword(random = crypto.randomBytes) {
  const upper = 'ABCDEFGHJKMNPQRSTUVWXYZ'; const lower = 'abcdefghjkmnpqrstuvwxyz'; const digit = '23456789';
  const all = upper + lower + digit;
  const bytes = random(24);
  const chars = Array.from({ length: 12 }, (_, i) => all[bytes[i] % all.length]);
  /* At least one of each, at fixed but non-obvious places. */
  chars[bytes[12] % 4] = upper[bytes[13] % upper.length];
  chars[4 + (bytes[14] % 4)] = digit[bytes[15] % digit.length];
  chars[8 + (bytes[16] % 4)] = lower[bytes[17] % lower.length];
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}-${chars.slice(8).join('')}`;
}
/** The address a login gets when the person has no work e-mail. Reserved .invalid: never delivered. */
export const placeholderEmail = (loginId, domain = PLACEHOLDER_DOMAIN()) => `${String(loginId).toLowerCase()}@${domain}`;
export const isPlaceholderEmail = (email) => /\.invalid$/i.test(String(email || '')) || String(email || '').toLowerCase().endsWith(`@${PLACEHOLDER_DOMAIN()}`);

/** What the person may fill in themselves. Company fields are not here. */
export const SELF_FIELDS = ['name', 'gender', 'dateOfBirth', 'phone', 'email', 'address', 'emergencyContact', 'statutory', 'bank'];
/** After HR has verified: contact details only; statutory and bank changes go through HR. */
export const SELF_FIELDS_VERIFIED = ['phone', 'email', 'address', 'emergencyContact'];
export const REQUIRED_TO_SUBMIT = [
  ['name', 'Full name'], ['gender', 'Gender'], ['dateOfBirth', 'Date of birth'], ['phone', 'Mobile number'],
  ['address', 'Address'], ['emergencyContact.name', 'Emergency contact name'], ['emergencyContact.phone', 'Emergency contact phone'],
];

/** Pure: the subset of a body the person may write in this state. Throws when locked. Tested. */
export function pickSelf(body = {}, status) {
  if (status === 'SUBMITTED') throw E(409, 'Your details are with HR for verification. Ask HR if something needs to change.', 'LOCKED');
  const allowed = status === 'VERIFIED' || !status ? SELF_FIELDS_VERIFIED : SELF_FIELDS;
  const out = {};
  for (const k of allowed) if (body[k] !== undefined) out[k] = body[k];
  if (out.statutory) out.statutory = { pan: out.statutory.pan, aadhaar: out.statutory.aadhaar, uan: out.statutory.uan, esicNumber: out.statutory.esicNumber };
  if (out.bank) out.bank = { name: out.bank.name, ifsc: out.bank.ifsc, account: out.bank.account };
  return out;
}

/** Pure: required details still missing. Tested. */
export function missingForSubmit(emp = {}) {
  const get = (path) => path.split('.').reduce((o, k) => o?.[k], emp);
  return REQUIRED_TO_SUBMIT.filter(([path]) => {
    const v = get(path);
    return v == null || String(v).trim() === '';
  }).map(([, label]) => label);
}

/* ------------------------------ login identity ------------------------------ */

let indexed = false;
async function ensureLoginIndex() {
  if (indexed) return;
  indexed = true;
  await M('User').collection.createIndex({ username: 1 }, { unique: true, name: 'uniq_username', partialFilterExpression: { username: { $type: 'string' } } }).catch((e) => {
    indexed = false;
    console.error('[hr] could not index User IDs:', e.message);
  });
}

/**
 * POST /api/auth/login with a User ID instead of an e-mail: swaps in that
 * login's e-mail and lets the normal sign-in run (same password check,
 * history and audit). An unknown User ID gets the same answer as a wrong password.
 */
export async function resolveLoginId(req, res, next) {
  try {
    const id = String(req.body?.email || '').trim();
    if (!id || id.includes('@')) return next();
    if (/^[A-Za-z0-9._-]{3,40}$/.test(id)) {
      const u = await M('User').collection.findOne({ username: id.toLowerCase() }, { projection: { email: 1 } });
      if (u?.email) { req.body.email = u.email; return next(); }
    }
    return res.status(401).json({ data: null, meta: null, error: { message: 'Email / User ID or password is incorrect', code: 'UNAUTHORIZED' } });
  } catch (e) { return next(e); }
}

/* ------------------------------- HR: joining ------------------------------- */

async function rolesFor(roleIds, actor) {
  const ids = [...new Set((roleIds || []).map(S))].filter(isId);
  if (!ids.length) throw E(400, 'Choose at least one role — it decides what they can do.', 'NO_ROLE');
  const roles = await M('Role').find({ _id: { $in: ids.map(oid) } }).select('code name').lean();
  if (roles.length !== ids.length) throw E(400, 'One of the roles does not exist.', 'BAD_ROLE');
  if (!isAdminActor(actor)) {
    const locked = roles.filter((r) => privileged().includes(r.code));
    if (locked.length) throw E(403, `${locked.map((r) => r.code).join(', ')} can only be given by an administrator.`, 'PRIVILEGED');
  }
  return roles;
}

async function assertPlantForActor(plant) {
  if (!isId(plant)) throw E(400, 'Choose the plant they join.', 'PLANT');
  const p = await M('Plant').findById(plant).select('code isActive').lean();
  if (!p || p.isActive === false) throw E(400, 'That plant does not exist.', 'PLANT');
  const mine = await hrPlantScope();
  if (mine && !mine.includes(S(plant))) throw E(403, 'You can only add people to the plants you manage.', 'OTHER_PLANT');
  /* And the plant they are working in right now (plant switcher): records are created there. */
  const working = await currentPlantScope();
  if (working && !working.ids.some((x) => S(x) === S(plant))) throw E(409, `You are working in another plant — switch to ${p.code} (plant switcher) or choose "All my plants" first.`, 'WORKING_PLANT');
  return p;
}

/** Create the joiner: employee record + login (User ID, temporary password, roles, plant). */
export async function onboard({ body = {}, actor }) {
  await ensureLoginIndex();
  const name = clean(body.name, 120);
  if (!name || name.length < 2) throw E(400, 'Enter the name of the person joining.', 'NAME');
  const plant = await assertPlantForActor(body.plant);
  const createLogin = body.createLogin !== false;
  const roles = createLogin ? await rolesFor(body.roles, actor) : [];
  if (body.employmentType && !EMPLOYMENT_TYPES.includes(body.employmentType)) throw E(400, 'Choose the employment type.', 'TYPE');
  const workEmail = clean(body.email, 120)?.toLowerCase();
  if (workEmail && !EMAIL_RX.test(workEmail)) throw E(400, 'That is not an e-mail address.', 'EMAIL');
  if (workEmail && await M('User').exists({ email: workEmail })) throw E(409, `${workEmail} already signs in to the ERP.`, 'EMAIL_USED');

  const company = readEmployee({
    name, plant: S(plant._id), department: body.department, designation: body.designation, employmentType: body.employmentType || 'PERMANENT',
    dateOfJoining: body.dateOfJoining || istDay(), reportingManager: body.reportingManager, probationEndDate: body.probationEndDate || undefined, email: workEmail,
  });
  const code = await nextEmployeeCode(plant._id);
  const now = new Date();

  let user = null; let password = null;
  if (createLogin) {
    const argon2 = (await import('argon2')).default;
    password = generatePassword();
    user = await M('User').create({
      name, email: workEmail || placeholderEmail(code), passwordHash: await argon2.hash(password), roles: roles.map((r) => r._id),
      department: company.department || undefined, plants: [plant._id], employeeCode: code, mustChangePassword: true, isActive: true,
    });
    await M('User').collection.updateOne({ _id: user._id }, { $set: { username: code.toLowerCase() } });
    await M('UserPlantAccess').create({ user: user._id, allPlants: false, plants: [plant._id], defaultPlant: plant._id, reason: `Joined — created by ${actor?.name || 'HR'}` });
    invalidatePlantScope(user._id);
  }
  let emp;
  try {
    emp = await Employee.create({
      ...company, code, user: user?._id, status: 'ACTIVE', createdBy: actor?._id,
      onboarding: createLogin ? { status: 'DETAILS_PENDING', invitedAt: now, invitedBy: actor?._id } : undefined,
    });
  } catch (e) {
    /* No transactions on a standalone server: undo the login so nobody is left with access and no record. */
    if (user) {
      await M('UserPlantAccess').deleteOne({ user: user._id }).catch(() => {});
      await M('User').deleteOne({ _id: user._id }).catch(() => {});
    }
    throw e;
  }
  await audit({ action: 'CREATE', entityType: 'Employee', entityId: emp._id, entityNumber: code, actor,
    message: `${name} joins ${plant.code} on ${istDay(emp.dateOfJoining)}${user ? ` · login ${code} (${roles.map((r) => r.code).join(', ')}) · temporary password issued` : ' · no ERP login'}` });
  return {
    employee: { _id: emp._id, code, name, plant: plant.code, dateOfJoining: istDay(emp.dateOfJoining) },
    login: user ? { userId: code, email: workEmail || null, password, roles: roles.map((r) => r.code), plant: plant.code } : null,
  };
}

/** An existing login with no employee record: put them on the rolls and ask for their details. */
export async function linkLogin({ userId, plant: plantId, actor }) {
  await ensureLoginIndex();
  if (!isId(userId)) throw E(404, 'Login not found.', 'NOT_FOUND');
  const user = await M('User').findById(userId).select('name email roles department isActive createdAt').populate('roles', 'code').lean();
  if (!user) throw E(404, 'Login not found.', 'NOT_FOUND');
  const access = await M('UserPlantAccess').findOne({ user: user._id }).lean();
  const reach = plantReach({ scopeIds: await hrPlantScope(), access, roleCodes: (user.roles || []).map((r) => r.code) });
  if (reach !== 'EDIT') throw E(403, `${user.name} works in a plant you do not manage.`, 'OTHER_PLANT');
  if (await Employee.exists({ user: user._id }).setOptions({ skipPlantScope: true })) throw E(409, `${user.name} is already on the rolls.`, 'LINKED');
  const plant = await assertPlantForActor(plantId || access?.defaultPlant || access?.plants?.[0]);
  const code = await nextEmployeeCode(plant._id);
  const emp = await Employee.create({
    code, name: user.name, plant: plant._id, department: user.department || undefined, email: isPlaceholderEmail(user.email) ? undefined : user.email,
    dateOfJoining: user.createdAt || new Date(), user: user._id, status: 'ACTIVE', createdBy: actor?._id,
    onboarding: { status: 'DETAILS_PENDING', invitedAt: new Date(), invitedBy: actor?._id },
  });
  await M('User').collection.updateOne({ _id: user._id, username: { $exists: false } }, { $set: { username: code.toLowerCase(), employeeCode: code } });
  await audit({ action: 'CREATE', entityType: 'Employee', entityId: emp._id, entityNumber: code, actor, message: `${user.name} (${user.email}) put on the rolls of ${plant.code}; asked for their details` });
  return { _id: emp._id, code, name: user.name, plant: plant.code };
}

/** A new temporary password for someone who forgot theirs. Shown once; they change it at sign-in. */
export async function resetPassword({ employeeId, actor }) {
  if (!isId(employeeId)) throw E(404, 'Employee not found.', 'NOT_FOUND');
  const emp = await Employee.findById(employeeId).select('code name user').lean(); // plant-scoped
  if (!emp?.user) throw E(409, 'This employee has no ERP login.', 'NO_LOGIN');
  if (S(emp.user) === S(actor?._id)) throw E(403, 'Change your own password from your profile.', 'SELF');
  const user = await M('User').findById(emp.user).select('name roles isActive').populate('roles', 'code').lean();
  if (!user) throw E(409, 'The linked login no longer exists.', 'NO_LOGIN');
  const codes = (user.roles || []).map((r) => r.code);
  if (codes.includes('ADMIN') && !isAdminActor(actor)) throw E(403, 'Only an administrator resets an administrator\'s password.', 'ADMIN_TARGET');
  const reach = plantReach({ scopeIds: await hrPlantScope(), access: await M('UserPlantAccess').findOne({ user: user._id }).lean(), roleCodes: codes });
  if (reach !== 'EDIT') throw E(403, `${user.name} also works in a plant you do not manage — an administrator resets it.`, 'OTHER_PLANT');
  const argon2 = (await import('argon2')).default;
  const password = generatePassword();
  await M('User').collection.updateOne({ _id: user._id }, { $set: { passwordHash: await argon2.hash(password), mustChangePassword: true, passwordChangedAt: new Date(), sessions: [] }, $unset: { refreshTokenHash: 1 } });
  forgetUser(user._id); // old sessions end now, not after the cache expires
  await audit({ action: 'UPDATE', entityType: 'User', entityId: user._id, entityNumber: emp.code, actor, message: `Temporary password issued for ${user.name}; signed out everywhere` });
  const u = await M('User').collection.findOne({ _id: user._id }, { projection: { username: 1, email: 1 } });
  return { userId: u?.username ? u.username.toUpperCase() : null, email: isPlaceholderEmail(u?.email) ? null : u?.email, password };
}

/** HR: verify the details, or send them back with what to fix. */
export async function review({ id, decision, note, actor }) {
  if (!isId(id)) throw E(404, 'Employee not found.', 'NOT_FOUND');
  const emp = await Employee.findById(id).select('code name onboarding user').lean(); // plant-scoped
  if (!emp) throw E(404, 'Employee not found.', 'NOT_FOUND');
  if (S(emp.user) && S(emp.user) === S(actor?._id)) throw E(403, 'Someone else in HR verifies your own details.', 'SELF');
  if (emp.onboarding?.status !== 'SUBMITTED') throw E(409, `${emp.name}'s details are ${String(emp.onboarding?.status || 'not collected').toLowerCase().replace(/_/g, ' ')}, not waiting for verification.`, 'STATE');
  const why = clean(note, 300);
  if (decision === 'RETURN') {
    if (!why || why.length < 5) throw E(400, 'Say what they need to correct.', 'NOTE');
    await Employee.updateOne({ _id: emp._id }, { $set: { 'onboarding.status': 'RETURNED', 'onboarding.returnedAt': new Date(), 'onboarding.returnNote': why } });
  } else if (decision === 'VERIFY') {
    await Employee.updateOne({ _id: emp._id }, { $set: { 'onboarding.status': 'VERIFIED', 'onboarding.verifiedAt': new Date(), 'onboarding.verifiedBy': actor?._id }, $unset: { 'onboarding.returnNote': 1 } });
  } else throw E(400, 'Verify or return.', 'DECISION');
  await audit({ action: 'UPDATE', entityType: 'Employee', entityId: emp._id, entityNumber: emp.code, actor, message: decision === 'VERIFY' ? `${emp.name}'s joining details verified` : `${emp.name}'s joining details returned: ${why}` });
  return { status: decision === 'VERIFY' ? 'VERIFIED' : 'RETURNED' };
}

/** HR's joining queue, and logins that are not on the rolls yet (for the plants HR manages). */
export async function queue() {
  const rows = await Employee.find({ 'onboarding.status': { $in: ['DETAILS_PENDING', 'SUBMITTED', 'RETURNED'] } })
    .select('code name plant designation onboarding user dateOfJoining').populate('plant', 'code').sort({ 'onboarding.submittedAt': -1, 'onboarding.invitedAt': -1 }).limit(500).lean();
  const users = await M('User').find({ isActive: { $ne: false } }).select('name email roles createdAt').populate('roles', 'code').lean();
  const linked = new Set((await Employee.find({ user: { $in: users.map((u) => u._id) } }).setOptions({ skipPlantScope: true }).select('user').lean()).map((e) => S(e.user)));
  const scopeIds = await hrPlantScope();
  const acc = new Map((await M('UserPlantAccess').find({ user: { $in: users.map((u) => u._id) } }).select('user allPlants plants defaultPlant').lean()).map((a) => [S(a.user), a]));
  const plants = new Map((await M('Plant').find({}).select('code').lean()).map((p) => [S(p._id), p.code]));
  const notOnRolls = users.filter((u) => !linked.has(S(u._id)))
    .filter((u) => plantReach({ scopeIds, access: acc.get(S(u._id)), roleCodes: (u.roles || []).map((r) => r.code) }) === 'EDIT')
    .map((u) => {
      const a = acc.get(S(u._id));
      const home = a?.defaultPlant || a?.plants?.[0] || null;
      return { _id: u._id, name: u.name, email: isPlaceholderEmail(u.email) ? null : u.email, roles: (u.roles || []).map((r) => r.code), plant: home ? { _id: home, code: plants.get(S(home)) } : null, allPlants: Boolean(a?.allPlants) };
    });
  const pick = (st) => rows.filter((r) => r.onboarding?.status === st).map((r) => ({
    _id: r._id, code: r.code, name: r.name, plant: r.plant?.code, designation: r.designation || null, hasLogin: Boolean(r.user),
    invitedAt: r.onboarding?.invitedAt, submittedAt: r.onboarding?.submittedAt, returnNote: r.onboarding?.returnNote || null,
  }));
  return { toVerify: pick('SUBMITTED'), waiting: pick('DETAILS_PENDING'), returned: pick('RETURNED'), notOnRolls };
}

/* --------------------------- the person: their details --------------------------- */

/* Their own record, whichever plant it is in: bound to the signed-in login, so plant filters do not apply. */
const ownRecord = (actor) => Employee.findOne({ user: actor?._id }).setOptions({ skipPlantScope: true });

/** What the first sign-in needs to know. */
export async function myStatus(actor) {
  const e = await ownRecord(actor).select('onboarding name gender dateOfBirth phone address emergencyContact').lean();
  return {
    mustChangePassword: Boolean(actor?.mustChangePassword),
    onRolls: Boolean(e),
    status: e?.onboarding?.status || null,
    returnNote: e?.onboarding?.status === 'RETURNED' ? e.onboarding.returnNote || null : null,
    missing: e ? missingForSubmit(e) : [],
  };
}

export async function myProfile(actor) {
  const e = await ownRecord(actor).populate('plant', 'code name').populate('department', 'name').populate('reportingManager', 'code name').lean();
  if (!e) return { employee: null };
  const st = e.onboarding?.status || null;
  return {
    employee: shape(e, { sensitive: true }), // their own: PAN in full; bank account still masked
    status: st, returnNote: st === 'RETURNED' ? e.onboarding.returnNote || null : null,
    editable: st === 'SUBMITTED' ? [] : st === 'VERIFIED' || !st ? SELF_FIELDS_VERIFIED : SELF_FIELDS,
    missing: missingForSubmit(e),
  };
}

export async function saveMyProfile({ actor, body = {}, submit = false }) {
  const e = await ownRecord(actor).select('code name onboarding gender dateOfBirth phone address emergencyContact').lean();
  if (!e) throw E(409, 'Your login is not linked to an employee record yet. Ask HR.', 'NOT_ON_ROLLS');
  const st = e.onboarding?.status || null;
  let v;
  try { v = readEmployee(pickSelf(body, st), { partial: true }); } catch (err) {
    if (err.code === 'NO_KEY') throw E(409, 'The bank account number cannot be stored yet (HR has not finished setting up encryption). Leave it blank and give it to HR.', 'NO_KEY');
    throw err;
  }
  if (Object.keys(v).length) {
    await Employee.updateOne({ _id: e._id }, { $set: { ...v, updatedBy: actor?._id } }, { runValidators: true }).setOptions({ skipPlantScope: true });
    /* The name on the login follows the name they gave. */
    if (v.name && v.name !== e.name) await M('User').collection.updateOne({ _id: oid(actor._id) }, { $set: { name: v.name } });
  }
  if (submit) {
    if (!['DETAILS_PENDING', 'RETURNED'].includes(st)) throw E(409, st === 'SUBMITTED' ? 'Already sent to HR.' : 'Nothing to submit — HR already has your details.', 'STATE');
    const now = await Employee.findById(e._id).setOptions({ skipPlantScope: true }).select('name gender dateOfBirth phone address emergencyContact').lean();
    const missing = missingForSubmit(now);
    if (missing.length) throw E(400, `Still needed: ${missing.join(', ')}.`, 'MISSING');
    await Employee.updateOne({ _id: e._id }, { $set: { 'onboarding.status': 'SUBMITTED', 'onboarding.submittedAt': new Date() } }).setOptions({ skipPlantScope: true });
  }
  await audit({ action: 'UPDATE', entityType: 'Employee', entityId: e._id, entityNumber: e.code, actor,
    message: `${submit ? 'Joining details submitted' : 'Own details saved'}: ${Object.keys(v).filter((k) => !k.includes('Encrypted')).map((k) => k.split('.')[0]).filter((k, i, a) => a.indexOf(k) === i).join(', ') || 'no changes'}` });
  return myProfile(actor);
}

export default { generatePassword, placeholderEmail, isPlaceholderEmail, pickSelf, missingForSubmit, resolveLoginId, onboard, linkLogin, resetPassword, review, queue, myStatus, myProfile, saveMyProfile };
