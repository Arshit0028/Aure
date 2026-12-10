import mongoose from 'mongoose';
import { PARENTS, deriveDivision, invalidateAccess, loadAccess } from '../tenancy/divisionScope.js';
import { invalidateVisibility, MODULES } from '../tenancy/ownerScope.js';
import { recordAudit } from './audit.js';
import { OPERATIONAL_DIVISIONS, operationalChoices } from './prDivisions.js';

/**
 * Access control administration: divisions, who belongs to which, management-
 * approved exceptions, the access policy switch and its pre-flight check.
 * Every change: reason required, audit-logged, never by the person it concerns.
 */
const db = () => mongoose.connection.db;
const S = (v) => String(v?._id || v || '');
const OID = (v) => new mongoose.Types.ObjectId(S(v));
const E = (status, message, code, details) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code, details });
const ALWAYS_ALL = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((s) => s.trim().toUpperCase());
const reasonOf = (r) => { const w = String(r || '').trim(); if (w.length < 5) throw E(400, 'Give the reason (at least 5 characters). It is kept in the audit log.', 'REASON'); return w.slice(0, 500); };
/** Granting access is for management and administrators. */
export function isAccessAdmin(user) { return Boolean(user?.permissionSet?.has?.('admin.update') || (user?.roleCodes || []).some((r) => ALWAYS_ALL().includes(r))); }
const mustAdmin = (actor) => { if (!isAccessAdmin(actor)) throw E(403, 'Only management or an administrator can change access.', 'NOT_ACCESS_ADMIN'); };
const notSelf = (actor, userId) => { if (S(actor?._id) === S(userId)) throw E(403, 'Nobody changes their own access. Ask another administrator.', 'SELF'); };
/* A script runs as a named system actor with no user id: record its name, not the object. */
const audit = (actor, entityType, entityNumber, message, entityId) => recordAudit({
  action: 'UPDATE', module: 'security', entityType, entityId, entityNumber, message,
  ...(actor?._id ? { actor } : { actorName: actor?.name || 'system' }),
}).catch(() => {});

export const DEFAULT_DIVISIONS = [
  { code: 'TRANSFORMER', name: 'Transformer', groups: ['A', 'B', 'C', 'D', 'E'], categoryPattern: '', note: 'Transformers, compact sub-stations, MV (HT) and LV (LT) panels, bus ducts' },
  { code: 'MEDICAL', name: 'Medical', groups: [], categoryPattern: 'medical', note: 'Medical equipment' },
];

/* --------------------------------- divisions --------------------------------- */
export async function divisions() { return db().collection('divisions').find({}).sort({ code: 1 }).toArray(); }
export async function saveDivision({ body = {}, actor }) {
  mustAdmin(actor);
  const why = reasonOf(body.reason);
  const code = String(body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
  if (!code || code.length > 30) throw E(400, 'A division code is 1–30 letters, digits or _.', 'BAD_CODE');
  const groups = (Array.isArray(body.groups) ? body.groups : []).map((g) => String(g).trim().toUpperCase()).filter((g) => /^[A-Z]$/.test(g));
  const pattern = String(body.categoryPattern || '').trim().slice(0, 120);
  if (pattern) { try { new RegExp(pattern, 'i'); } catch { throw E(400, 'The category pattern is not valid.', 'BAD_PATTERN'); } }
  const others = await db().collection('divisions').find({ code: { $ne: code }, active: { $ne: false } }).toArray();
  const clash = groups.filter((g) => others.some((o) => (o.groups || []).includes(g)));
  if (clash.length) throw E(409, `Group ${clash.join(', ')} already belongs to another division — a product may be in one division only.`, 'GROUP_CLASH');
  await db().collection('divisions').updateOne({ code }, { $set: { code, name: String(body.name || code).trim().slice(0, 80), groups, categoryPattern: pattern, active: body.active !== false, updatedAt: new Date(), updatedBy: actor?._id } }, { upsert: true });
  invalidateAccess();
  await audit(actor, 'Division', code, `Division ${code}: groups ${groups.join(', ') || '—'} · categories /${pattern || '—'}/ — ${why}`);
  return divisions();
}

/* ----------------------------------- people ----------------------------------- */
export async function people() {
  const [users, roles, grants] = await Promise.all([
    db().collection('users').find({}).project({ name: 1, email: 1, isActive: 1, roles: 1, divisions: 1, primaryDivision: 1, allDivisions: 1, reportsTo: 1, shopfloors: 1 }).sort({ name: 1 }).toArray(),
    db().collection('roles').find({}).project({ code: 1 }).toArray(),
    db().collection('accessgrants').find({ revokedAt: null, expiresAt: { $gt: new Date() } }).toArray(),
  ]);
  const code = new Map(roles.map((r) => [S(r._id), r.code]));
  return users.map((u) => {
    const roleCodes = (u.roles || []).map((r) => code.get(S(r))).filter(Boolean);
    return {
      _id: u._id, name: u.name, email: u.email, active: u.isActive !== false, roles: roleCodes,
      divisions: u.divisions || [], primaryDivision: u.primaryDivision || null, allDivisions: Boolean(u.allDivisions) || roleCodes.some((r) => ALWAYS_ALL().includes(r)),
      locked: roleCodes.some((r) => ALWAYS_ALL().includes(r)),
      shopfloors: u.shopfloors || [],
      exceptions: grants.filter((g) => S(g.user) === S(u._id)).map((g) => ({ _id: g._id, division: g.division, expiresAt: g.expiresAt })),
    };
  });
}
export async function assignPerson({ userId, body = {}, actor }) {
  mustAdmin(actor); notSelf(actor, userId);
  const why = reasonOf(body.reason);
  const known = new Set((await divisions()).filter((d) => d.active !== false).map((d) => d.code));
  const list = [...new Set((body.divisions || []).map((d) => String(d).toUpperCase()))];
  const bad = list.filter((d) => !known.has(d));
  if (bad.length) throw E(400, `Unknown division: ${bad.join(', ')}.`, 'BAD_DIVISION');
  const all = Boolean(body.allDivisions);
  if (!all && !list.length) throw E(400, 'Give at least one division, or all divisions.', 'NO_DIVISION');
  const primary = body.primaryDivision ? String(body.primaryDivision).toUpperCase() : list[0] || null;
  if (primary && !all && !list.includes(primary)) throw E(400, 'The primary division must be one of the divisions.', 'BAD_PRIMARY');
  const u = await db().collection('users').findOne({ _id: OID(userId) }, { projection: { name: 1, email: 1, divisions: 1, allDivisions: 1 } });
  if (!u) throw E(404, 'User not found.', 'NOT_FOUND');
  await db().collection('users').updateOne({ _id: u._id }, { $set: { divisions: list, primaryDivision: primary, allDivisions: all, accessChangedAt: new Date(), accessChangedBy: actor?._id } });
  invalidateAccess();
  await audit(actor, 'User', u.email, `Divisions: ${(u.allDivisions ? 'ALL' : (u.divisions || []).join(', ')) || 'none'} → ${all ? 'ALL' : list.join(', ')} (primary ${primary || '—'}) — ${why}`, u._id);
  return (await people()).find((p) => S(p._id) === S(u._id));
}

/** The same divisions for several people at once (everyone the pre-flight lists). Own account skipped. */
export async function assignPeople({ body = {}, actor }) {
  mustAdmin(actor);
  const users = [...new Set((body.users || []).map(S).filter(Boolean))];
  if (!users.length) throw E(400, 'Choose the people to assign.', 'NO_USERS');
  const done = []; const skipped = [];
  for (const userId of users) {
    if (S(actor?._id) === userId) { skipped.push({ user: userId, reason: 'your own access is changed by another administrator' }); continue; }
    try { done.push(await assignPerson({ userId, body: { divisions: body.divisions, allDivisions: body.allDivisions, primaryDivision: body.primaryDivision, reason: body.reason }, actor })); }
    catch (e) { if (e.code === 'REASON' || e.code === 'BAD_DIVISION' || e.code === 'NO_DIVISION' || e.code === 'BAD_PRIMARY') throw e; skipped.push({ user: userId, reason: e.message }); }
  }
  return { assigned: done.length, skipped };
}

/**
 * What the signed-in person holds — for the "no division" banner and for forms that let them file
 * a record under one of their divisions when nothing it is raised against decides.
 */
export async function myAccess(user) {
  const { policy, divisions: active } = await loadAccess();
  const enforced = Boolean(policy?.divisionEnforced);
  const unrestricted = isAccessAdmin(user);
  const u = await db().collection('users').findOne({ _id: OID(user._id) }, { projection: { divisions: 1, primaryDivision: 1, allDivisions: 1 } });
  const all = unrestricted || Boolean(u?.allDivisions);
  const own = (u?.divisions || []).map((d) => String(d).toUpperCase());
  const named = (c) => ({ code: c, name: active.find((d) => d.code === c)?.name || c });
  const choices = (all ? active.map((d) => d.code) : own.filter((c) => active.some((d) => d.code === c))).map(named);
  return { enforced, all, divisions: own.map(named), primary: u?.primaryDivision || own[0] || null, choices, available: active.map((d) => named(d.code)), operationalDivisions: operationalChoices(choices.map(d=>d.code)) };
}

/* ---------------------------------- exceptions ---------------------------------- */
export async function grants() {
  return db().collection('accessgrants').find({}).sort({ createdAt: -1 }).limit(300).toArray();
}
export async function grant({ body = {}, actor }) {
  mustAdmin(actor); notSelf(actor, body.user);
  const why = reasonOf(body.reason);
  const division = String(body.division || '').toUpperCase();
  if (!(await divisions()).some((d) => d.code === division && d.active !== false)) throw E(400, 'Choose an active division.', 'BAD_DIVISION');
  const days = Math.min(90, Math.max(1, Number(body.days) || 7));
  const u = await db().collection('users').findOne({ _id: OID(body.user) }, { projection: { name: 1, email: 1, divisions: 1, allDivisions: 1, isActive: 1 } });
  if (!u || u.isActive === false) throw E(404, 'User not found or inactive.', 'NOT_FOUND');
  if (u.allDivisions || (u.divisions || []).includes(division)) throw E(409, `${u.name} already has ${division}.`, 'ALREADY');
  const g = { user: u._id, userName: u.name, kind: 'DIVISION', division, reason: why, grantedBy: actor?._id, grantedByName: actor?.name, createdAt: new Date(), expiresAt: new Date(Date.now() + days * 864e5), revokedAt: null };
  const r = await db().collection('accessgrants').insertOne(g);
  invalidateAccess();
  await audit(actor, 'AccessGrant', u.email, `Exception: ${u.name} may see ${division} for ${days} day(s) — ${why}`, r.insertedId);
  return { ...g, _id: r.insertedId };
}
export async function revoke({ id, body = {}, actor }) {
  mustAdmin(actor);
  const why = reasonOf(body.reason);
  const g = await db().collection('accessgrants').findOne({ _id: OID(id) });
  if (!g) throw E(404, 'Exception not found.', 'NOT_FOUND');
  if (g.revokedAt) throw E(409, 'Already revoked.', 'ALREADY');
  await db().collection('accessgrants').updateOne({ _id: g._id }, { $set: { revokedAt: new Date(), revokedBy: actor?._id, revokeReason: why } });
  invalidateAccess();
  await audit(actor, 'AccessGrant', g.userName, `Exception revoked: ${g.userName} · ${g.division} — ${why}`, g._id);
  return { ok: true };
}

/* ------------------------------ policy & pre-flight ------------------------------ */
export async function preflight() {
  const people_ = await people();
  const unassigned = people_.filter((p) => p.active && !p.allDivisions && !p.divisions.length);
  const docs = [];
  for (const name of Object.keys(PARENTS)) {
    const M = mongoose.models[name];
    if (!M) continue;
    const n = await M.collection.countDocuments({ $or: [{ division: null }, { division: { $exists: false } }] });
    if (n) docs.push({ model: name, withoutDivision: n });
  }
  const rules = await db().collection('visibilityrules').find({}).toArray();
  const roles = await db().collection('roles').find({}).project({ code: 1 }).toArray();
  const roleNoRules = roles.filter((r) => !ALWAYS_ALL().includes(r.code) && !rules.some((x) => x.role === r.code)).map((r) => r.code);
  const { policy } = await loadAccess();
  return { operationalDivisions: OPERATIONAL_DIVISIONS, policy: { divisionEnforced: Boolean(policy?.divisionEnforced), ownerDefault: policy?.ownerDefault || 'ALL', activatedAt: policy?.activatedAt || null }, unassigned: unassigned.map((p) => ({ _id: p._id, name: p.name, email: p.email })), documents: docs, rolesWithoutRules: roleNoRules, ready: !unassigned.length && !docs.length };
}
export async function setPolicy({ activate, reason, actor, force = false }) {
  mustAdmin(actor);
  const why = reasonOf(reason);
  if (activate) {
    const p = await preflight();
    if (!p.ready && !force) throw E(409, `Not ready: ${p.unassigned.length} active user(s) without a division, ${p.documents.reduce((a, d) => a + d.withoutDivision, 0)} document(s) without one. Run src/seed/setupAccess.js.`, 'NOT_READY', p);
  }
  await db().collection('accesspolicy').updateOne({ _id: 'policy' }, { $set: activate
    ? { divisionEnforced: true, ownerDefault: 'OWN', activatedAt: new Date(), activatedBy: actor?._id || null }
    : { divisionEnforced: false, ownerDefault: 'ALL', deactivatedAt: new Date(), deactivatedBy: actor?._id || null } }, { upsert: true });
  invalidateAccess(); invalidateVisibility();
  await audit(actor, 'AccessPolicy', 'policy', `${activate ? 'ACTIVATED' : 'DEACTIVATED'}: division isolation ${activate ? 'on' : 'off'}, ownership default ${activate ? 'own records' : 'all records'} — ${why}`);
  return preflight();
}
export async function denials({ days = 7 } = {}) {
  return db().collection('auditevents').find({ action: 'ACCESS_DENIED', createdAt: { $gte: new Date(Date.now() - days * 864e5) } }).sort({ createdAt: -1 }).limit(200).toArray();
}

/* --------------------------------- roll-out helpers --------------------------------- */
/** Pure: the starting level per role · module from what the role may do. Tested. */
export function defaultLevel(roleCode, permissions, module) {
  const has = (k) => permissions.includes(k) || permissions.includes(`${module}.*`) || permissions.includes('*');
  if (!has(`${module}.read`) && !has(`${module}.create`) && !has(`${module}.approve`)) return null;
  /* Roles that process everyone's documents in their division: store receives POs, accounts bills orders, … */
  if (/STORE|ACCOUNT|FINANCE|PLANT_HEAD|DISPATCH|QUALITY|QC|PRODUCTION|PLANNER|COSTING/.test(roleCode)) return 'ALL';
  if (has(`${module}.approve`)) return 'TEAM';
  if (has(`${module}.create`)) return 'OWN';
  return 'ALL';
}
export const BACKFILL_ORDER = ['Lead', 'Quotation', 'CostingRequest', 'SalesOrder', 'ProformaInvoice', 'FollowUp', 'LeadEvent', 'CustomerResponse', 'Handoff', 'WorkOrder', 'Bom', 'WoBomChange', 'DesignPackage', 'DesignRevision',
  'MaterialRequest', 'Rfq', 'SupplierQuotation', 'PurchaseOrder', 'GateEntry', 'Grn', 'IncomingInspection', 'VendorBill', 'PurchaseReturn', 'MaterialIssue', 'ProductionEntry', 'Inspection', 'Ncr', 'Shipment',
  'DeliveryChallan', 'SalesInvoice', 'CreditNote', 'SalesReturn', 'CustomerReceipt', 'ApprovalRequest', 'BusinessDocument'];

/**
 * Pure: resolves every record, in passes, letting a record use a parent resolved
 * earlier in the same run (so the report shows what --apply will really do).
 * Whatever is still open after the passes takes the default division, if given. Tested.
 */
export async function planBackfill({ order, rowsByModel, derive, defaultDivision = null, maxPasses = 5 }) {
  const planned = new Map(); // "Model:id" → division
  const lookup = (model, id) => planned.get(`${model}:${id}`);
  const problems = new Map();
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let progress = 0;
    for (const model of order) {
      for (const r of rowsByModel[model] || []) {
        const key = `${model}:${S(r._id)}`;
        if (planned.has(key)) continue;
        try {
          const d = await derive(model, r, lookup);
          if (d) { planned.set(key, d); problems.delete(key); progress += 1; }
        } catch (e) { problems.set(key, e.message); }
      }
    }
    if (!progress) break;
  }
  const out = [];
  for (const model of order) {
    const rows = rowsByModel[model] || [];
    if (!rows.length) continue;
    const derived = rows.filter((r) => planned.has(`${model}:${S(r._id)}`)).length;
    const open = rows.filter((r) => !planned.has(`${model}:${S(r._id)}`));
    const mixed = open.filter((r) => problems.has(`${model}:${S(r._id)}`)).map((r) => `${r.number || S(r._id)}: ${problems.get(`${model}:${S(r._id)}`)}`);
    const defaulted = defaultDivision ? open.filter((r) => !problems.has(`${model}:${S(r._id)}`)) : [];
    for (const r of defaulted) planned.set(`${model}:${S(r._id)}`, defaultDivision);
    out.push({ model, missing: rows.length, derived, defaulted: defaulted.length, unresolved: open.filter((r) => !planned.has(`${model}:${S(r._id)}`)).map((r) => r.number || S(r._id)), mixed });
  }
  return { planned, report: out };
}

export async function backfillDivisions({ apply = false, defaultDivision = null } = {}) {
  if (defaultDivision && !(await db().collection('divisions').findOne({ code: defaultDivision }))) throw E(400, `No division ${defaultDivision}.`, 'BAD_DIVISION');
  const rowsByModel = {};
  for (const name of BACKFILL_ORDER) {
    const M = mongoose.models[name];
    if (M) rowsByModel[name] = await M.collection.find({ $or: [{ division: null }, { division: { $exists: false } }] }).toArray();
  }
  const { planned, report } = await planBackfill({
    order: BACKFILL_ORDER, rowsByModel, defaultDivision,
    derive: (model, r, lookup) => deriveDivision(model, r, { userId: r.owner || r.createdBy || r.requestedBy || r.recordedBy || r.actor, lookup }),
  });
  if (apply) {
    for (const [key, division] of planned) {
      const [model, id] = key.split(':');
      await mongoose.models[model].collection.updateOne({ _id: OID(id), $or: [{ division: null }, { division: { $exists: false } }] }, { $set: { division } });
    }
  }
  return report;
}

export default { DEFAULT_DIVISIONS, divisions, saveDivision, people, assignPerson, grants, grant, revoke, preflight, setPolicy, denials, defaultLevel, backfillDivisions, planBackfill, isAccessAdmin, MODULES };
