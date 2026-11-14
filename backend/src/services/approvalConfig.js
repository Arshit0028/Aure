import mongoose from 'mongoose';
import { ApprovalPolicy, ApprovalRequest, AppSetting, User, Role, Department } from '../models/index.js';
import { recordAudit } from './audit.js';
import { badRequest, notFound } from '../utils/errors.js';
import { expand, withImplied } from '../utils/permissions.js';

/**
 * Setup › Approval configuration — who approves which document.
 *
 * Each document type that goes through an approval has rules: a value band (₹ from–to) and the
 * steps that sign it off in order. A step names its approver: a specific user, everyone in a
 * role, or the head of a department (Sales: or the requester's manager). The rules are the
 * ApprovalPolicy rows the approval engine and the sales approvals already read, so a change here
 * is what the next document sent for approval follows. Requests already waiting keep the steps
 * they were sent with.
 *
 * What an approver is shown follows the same assignment (approvalEngine.approverScope).
 *
 * Two things are configured here that are not approval chains:
 *   - purchase requisitions are reviewed by the purchase desk (the purchase team or the buyer a
 *     requisition is assigned to) and take no approval rules;
 *   - the management users explicitly authorised to amend a purchase order once goods have been
 *     received (services/procurement/poAmendment.js).
 *
 * Writes go through the collection, setting only the fields this screen owns: sales rules carry
 * fields of their own (conditions, auto-approve, codes) that a save here must not strip.
 */

export const DOCUMENT_TYPES = [
  { module: 'purchase', documentType: 'PurchaseOrder', label: 'Purchase order', group: 'Purchase', amount: 'Order total (incl. GST)' },
  { module: 'purchase', documentType: 'VendorBill', label: 'Vendor bill', group: 'Finance', amount: 'Bill total' },
  { module: 'accounts', documentType: 'JournalEntry', label: 'Journal entry', group: 'Finance', amount: 'Total debit' },
  { module: 'accounts', documentType: 'Expense', label: 'Expense', group: 'Finance', amount: 'Amount' },
  { module: 'sales', documentType: 'Quotation', label: 'Quotation', group: 'Sales', amount: 'Quotation value', sales: true },
  { module: 'sales', documentType: 'SalesOrder', label: 'Sales order', group: 'Sales', amount: 'Order value', sales: true },
  { module: 'production', documentType: 'WorkOrder', label: 'Work order release', group: 'Production', amount: 'Quantity' },
  { module: 'production', documentType: 'Bom', label: 'Bill of materials', group: 'Production', amount: 'Estimated material cost' },
  { module: 'production', documentType: 'BomDownload', label: 'BOM download', group: 'Production', amount: null },
  { module: 'design', documentType: 'DesignRevision', label: 'Design revision', group: 'Design', amount: null },
  { module: 'inventory', documentType: 'StoreRequisition', label: 'Store requisition', group: 'Stores', amount: 'Estimated value' },
  { module: 'inventory', documentType: 'MroIssue', label: 'MRO issue', group: 'Stores', amount: 'Issue value' },
  { module: 'inventory', documentType: 'GatePass', label: 'Gate pass', group: 'Stores', amount: 'Value' },
  { module: 'dispatch', documentType: 'Shipment', label: 'Shipment', group: 'Dispatch', amount: null },
];

const TYPE_OF = new Map(DOCUMENT_TYPES.map((t) => [t.documentType, t]));
export const APPROVER_TYPES = { engine: ['USER', 'ROLE', 'DEPARTMENT_HEAD'], sales: ['USER', 'ROLE', 'MANAGER'] };
export const AMENDMENT_KEY = 'po.amendment.authorisers';
const MAX = Number.MAX_SAFE_INTEGER;
const S = (v) => String(v?._id ?? v ?? '');
const isId = (v) => mongoose.isValidObjectId(S(v)) && /^[a-f0-9]{24}$/i.test(S(v));
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const txt = (v, n = 300) => String(v ?? '').trim().slice(0, n);

/* ------------------------------------------------------------------------ *
 * People and what they may do
 * ------------------------------------------------------------------------ */

/** A user's effective permissions from their roles and direct grants, denials last (as at sign-in). */
export function permissionsOf(user, roleById) {
  const raw = [];
  for (const r of user.roles || []) raw.push(...((roleById.get(S(r))?.permissions) || []));
  raw.push(...(user.extraPermissions || []));
  const set = withImplied(expand(raw));
  for (const d of user.deniedPermissions || []) set.delete(d);
  return set;
}

/** Who may act on a step of this module's approvals: the generic inbox, the module's approve key, or admin. */
export const canApproveIn = (perms, module) => perms.has('admin.approve') || perms.has('approvals.approve') || perms.has(`${module}.approve`) || (module === 'sales' && perms.has('sales.admin'));
/** "Management" for the amendment authority: holds admin.read (Administrator, Plant head, Management). */
export const isManagement = (perms) => perms.has('admin.read') || perms.has('admin.approve');

async function directory() {
  const [users, roles, departments] = await Promise.all([
    User.find({ deletedAt: null }).select('name email roles extraPermissions deniedPermissions isActive department').sort({ name: 1 }).lean(),
    Role.find({}).select('code name permissions').sort({ name: 1 }).lean(),
    Department.find({}).select('name code head').sort({ name: 1 }).lean(),
  ]);
  const roleById = new Map(roles.map((r) => [S(r._id), r]));
  const people = users.map((u) => {
    const perms = permissionsOf(u, roleById);
    return {
      _id: u._id, name: u.name, email: u.email, active: u.isActive !== false,
      roles: (u.roles || []).map((r) => roleById.get(S(r))).filter(Boolean).map((r) => r.name || r.code),
      management: isManagement(perms),
      approves: [...new Set(DOCUMENT_TYPES.map((t) => t.module))].filter((m) => canApproveIn(perms, m)),
      _perms: perms, _roleIds: (u.roles || []).map(S), _department: u.department ? S(u.department) : null,
    };
  });
  return { people, roles, departments, roleById, personById: new Map(people.map((p) => [S(p._id), p])) };
}

/* ------------------------------------------------------------------------ *
 * Can anyone actually decide this step?
 * ------------------------------------------------------------------------ */

/**
 * Where each document's approval is decided, apart from the Approvals inbox. The inbox takes
 * `approvals.approve`; a document with a decision of its own also takes its desk's approve key.
 * A vendor bill has no decision of its own — it is decided in the inbox only.
 */
export const DECISION_KEYS = {
  PurchaseOrder: ['purchase.approve'],
  VendorBill: [],
  JournalEntry: ['accounts.approve'],
  Expense: ['accounts.approve'],
  WorkOrder: ['production.approve'],
  Bom: ['production.approve'],
  DesignRevision: ['design.approve'],
  StoreRequisition: ['inventory.approve'],
};

/**
 * Pure: the active people who can decide a step, and what is wrong when nobody can.
 *
 * A step is decided by someone it names (the person, a holder of the role, the head of the
 * department) who can also reach the decision: the Approvals inbox, or the document's own. A
 * rule can name a role whose holders can do neither — the request then waits for ever, and only
 * an administrator's override clears it. Nothing is changed here; the screen only says so.
 * Returns null for a document this check does not cover (the Sales rules run on their own engine).
 */
export function whoCanDecide(step, documentType, { people = [], departments = [] } = {}) {
  const keys = DECISION_KEYS[documentType];
  if (!keys || !step) return null;
  const reach = (p) => p._perms.has('approvals.approve') || keys.some((k) => p._perms.has(k));
  const dept = step.department ? departments.find((d) => S(d._id) === S(step.department)) : null;
  const named = (p) => {
    if (step.approverType === 'USER') return S(p._id) === S(step.user);
    if (step.approverType === 'ROLE') return (p._roleIds || []).includes(S(step.role));
    if (step.approverType === 'DEPARTMENT_HEAD') return dept?.head ? S(dept.head) === S(p._id) : Boolean(dept) && p._department === S(dept._id);
    return false;
  };
  const active = people.filter((p) => p.active);
  const holders = active.filter(named);
  const can = holders.filter(reach);
  const need = keys.length ? `${keys.join(' or ')}, or approvals.approve` : 'approvals.approve (this document is decided in the Approvals inbox)';
  let problem = null;
  if (!can.length) {
    if (step.approverType === 'USER') problem = holders.length ? `${holders[0].name} cannot decide it: they do not hold ${need}.` : 'The person named is not an active user.';
    else if (step.approverType === 'ROLE') problem = holders.length ? `Nobody in this role can decide it: the role does not carry ${need}.` : 'No active user holds this role.';
    else if (step.approverType === 'DEPARTMENT_HEAD') problem = !dept ? 'The department no longer exists.' : holders.length ? `${dept.head ? 'The head of the department' : 'Nobody in the department'} cannot decide it: they do not hold ${need}.` : (dept.head ? 'The head of the department is not an active user.' : 'The department has no head and no active member.');
    if (problem) problem += ' A request sent to this step waits until an administrator overrides it.';
  }
  return { count: can.length, names: can.slice(0, 3).map((p) => p.name), problem };
}

/* ------------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------------ */

function stepView(st, dir) {
  const role = st.role ? dir.roleById.get(S(st.role)) : (st.roleCode ? dir.roles.find((r) => r.code === st.roleCode) : null);
  const person = st.user ? dir.personById.get(S(st.user)) : null;
  const dept = st.department ? dir.departments.find((d) => S(d._id) === S(st.department)) : null;
  return {
    order: st.order, name: st.name || null, approverType: st.approverType || (st.user ? 'USER' : 'ROLE'), slaHours: st.slaHours ?? 24,
    user: person ? { _id: person._id, name: person.name, email: person.email, active: person.active } : (st.user ? { _id: st.user, name: 'Unknown user', active: false } : null),
    role: role ? { _id: role._id, code: role.code, name: role.name } : (st.roleCode ? { code: st.roleCode, name: st.roleCode } : null),
    department: dept ? { _id: dept._id, name: dept.name } : null,
  };
}

function ruleView(p, dir, documentType = p.documentType) {
  const live = p.enabled !== false && !p.autoApprove;
  return {
    _id: p._id, name: p.name || null, enabled: p.enabled !== false,
    minAmount: Number(p.minAmount || 0), maxAmount: p.maxAmount == null || Number(p.maxAmount) >= MAX ? null : Number(p.maxAmount),
    priority: p.priority || 0, autoApprove: Boolean(p.autoApprove),
    /* Narrower rules (one department / role / named requesters, or sales conditions) are kept as they are. */
    narrowed: Boolean(p.department || p.role || (p.appliesToUsers || []).length || (p.conditions && Object.keys(p.conditions).length) || (Array.isArray(p.conditions) && p.conditions.length)),
    steps: [...(p.steps || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((st) => {
      const v = stepView(st, dir);
      const who = live ? whoCanDecide(st, documentType, dir) : null;
      return who ? { ...v, canDecide: { count: who.count, names: who.names }, problem: who.problem } : v;
    }),
  };
}

export async function getConfig() {
  const dir = await directory();
  const policies = await ApprovalPolicy.collection.find({ isActive: { $ne: false } }).toArray();
  const known = new Set(DOCUMENT_TYPES.map((t) => t.documentType));
  const types = DOCUMENT_TYPES.map((t) => ({
    ...t, approverTypes: t.sales ? APPROVER_TYPES.sales : APPROVER_TYPES.engine,
    rules: policies.filter((p) => p.module === t.module && p.documentType === t.documentType).sort((a, b) => Number(a.minAmount || 0) - Number(b.minAmount || 0)).map((p) => ruleView(p, dir)),
  }));
  const legacy = policies.filter((p) => p.documentType === 'MaterialRequest');
  const others = policies.filter((p) => !known.has(p.documentType) && p.documentType !== 'MaterialRequest');
  const [pendingLegacy, authority] = await Promise.all([
    ApprovalRequest.countDocuments({ entityType: 'MaterialRequest', status: 'PENDING' }),
    amendmentAuthorityConfig(dir),
  ]);
  /* Every step, of every live rule, that nobody it names can decide — shown at the top of the screen. */
  const stuck = types.flatMap((t) => t.rules.flatMap((r) => r.steps.filter((st) => st.problem).map((st) => ({
    documentType: t.documentType, label: t.label, rule: r.name, step: st.order,
    approver: st.user?.name || st.role?.name || (st.department ? `Head of ${st.department.name}` : null), problem: st.problem,
  }))));
  return {
    documentTypes: types,
    stuckSteps: stuck,
    purchaseRequisition: {
      mode: 'PURCHASE_DESK',
      text: 'Reviewed on the purchase desk — accepted, returned or rejected by the purchase team or the buyer it is assigned to. No approval chain applies.',
      ignoredRules: legacy.map((p) => ({ _id: p._id, name: p.name, enabled: p.enabled !== false })),
      pendingInOldChain: pendingLegacy,
    },
    poAmendment: authority,
    otherRules: others.map((p) => ({ module: p.module, documentType: p.documentType, ...ruleView(p, dir) })),
    people: dir.people.filter((p) => p.active).map(({ _perms, _roleIds, _department, ...p }) => p), // eslint-disable-line no-unused-vars
    roles: dir.roles.map((r) => ({ _id: r._id, code: r.code, name: r.name })),
    departments: dir.departments.map((d) => ({ _id: d._id, name: d.name, hasHead: Boolean(d.head) })),
  };
}

/* ------------------------------------------------------------------------ *
 * Saving the rules of one document type
 * ------------------------------------------------------------------------ */

/** Pure: validates and normalises the rules for one document type. Returns { rules, problems }. */
export function normaliseRules(type, rules, { people, roles, departments }) {
  const problems = [];
  const allowed = type.sales ? APPROVER_TYPES.sales : APPROVER_TYPES.engine;
  if (!Array.isArray(rules)) return { rules: [], problems: ['Send the rules as a list.'] };
  if (rules.length > 20) problems.push('At most 20 rules per document type.');
  const out = rules.map((r, i) => {
    const label = `Rule ${i + 1}`;
    const min = Number(r.minAmount ?? 0);
    const max = r.maxAmount === null || r.maxAmount === undefined || r.maxAmount === '' ? MAX : Number(r.maxAmount);
    if (!Number.isFinite(min) || min < 0) problems.push(`${label}: "from" must be 0 or more.`);
    if (!Number.isFinite(max) || max < min) problems.push(`${label}: "up to" must be at least "from".`);
    const steps = Array.isArray(r.steps) ? r.steps : [];
    if (!steps.length && !(type.sales && r.autoApprove)) problems.push(`${label}: add at least one approver.`);
    if (steps.length > 5) problems.push(`${label}: at most 5 steps.`);
    const seen = new Set();
    const normSteps = steps.map((st, j) => {
      const at = `${label}, step ${j + 1}`;
      const kind = String(st.approverType || '').toUpperCase();
      if (!allowed.includes(kind)) { problems.push(`${at}: choose who approves (${allowed.join(', ').toLowerCase().replace(/_/g, ' ')}).`); return null; }
      const sla = Number(st.slaHours ?? 24);
      if (!(sla >= 1 && sla <= 720)) problems.push(`${at}: the time to decide must be 1–720 hours.`);
      const step = { order: j + 1, name: txt(st.name, 80) || null, approverType: kind, slaHours: Math.round(sla) };
      if (kind === 'USER') {
        const p = isId(st.user) ? people.get(S(st.user)) : null;
        if (!p) problems.push(`${at}: choose the person.`);
        else if (!p.active) problems.push(`${at}: ${p.name} is not an active user.`);
        else if (!canApproveIn(p._perms, type.module)) problems.push(`${at}: ${p.name} cannot approve ${type.label.toLowerCase()}s — give them ${type.module}.approve or approvals.approve under Administration › Roles first.`);
        else if (seen.has(S(p._id))) problems.push(`${at}: ${p.name} is already an approver of an earlier step.`);
        if (p) { seen.add(S(p._id)); step.user = p._id; step.name = step.name || p.name; }
      } else if (kind === 'ROLE') {
        const role = isId(st.role) ? roles.get(S(st.role)) : null;
        if (!role) problems.push(`${at}: choose the role.`);
        else { step.role = role._id; step.name = step.name || role.name || role.code; if (type.sales) step.roleCode = role.code; }
      } else if (kind === 'DEPARTMENT_HEAD') {
        const d = isId(st.department) ? departments.get(S(st.department)) : null;
        if (!d) problems.push(`${at}: choose the department.`);
        else { step.department = d._id; step.name = step.name || `Head of ${d.name}`; }
      } else if (kind === 'MANAGER') {
        step.name = step.name || "Requester's manager";
      }
      return step;
    }).filter(Boolean);
    return {
      _id: isId(r._id) ? S(r._id) : null,
      name: txt(r.name, 120) || `${type.label} — ${min > 0 || max < MAX ? `₹${min.toLocaleString('en-IN')}${max < MAX ? ` to ₹${max.toLocaleString('en-IN')}` : ' and above'}` : 'all values'}`,
      enabled: r.enabled !== false, minAmount: min, maxAmount: max, steps: normSteps,
      autoApprove: type.sales ? Boolean(r.autoApprove) : undefined,
      narrowed: Boolean(r.narrowed),
    };
  });
  /* Engine rules pick by band: two plain enabled rules covering the same value would be a coin toss. */
  if (!type.sales) {
    const plain = out.filter((r) => r.enabled && !r.narrowed).sort((a, b) => a.minAmount - b.minAmount);
    for (let i = 1; i < plain.length; i += 1) {
      if (plain[i].minAmount <= plain[i - 1].maxAmount) problems.push(`"${plain[i - 1].name}" and "${plain[i].name}" cover the same values — make the bands follow one another (e.g. 0–2,00,000 and 2,00,001 and above).`);
    }
  }
  return { rules: out, problems };
}

/** Keeps a step's own extra fields (e.g. allowDelegate) when only its approver changes. */
function mergeStep(old, next) {
  const { role, user, department, roleCode, approverType, name, slaHours, order, ...rest } = old || {}; // eslint-disable-line no-unused-vars
  const merged = { ...rest, ...next };
  for (const k of ['role', 'user', 'department', 'roleCode']) if (merged[k] == null) delete merged[k];
  for (const k of ['role', 'user', 'department']) if (merged[k]) merged[k] = oid(merged[k]);
  return merged;
}

export async function saveRules({ documentType, rules, reason, actor }) {
  if (documentType === 'MaterialRequest') throw badRequest('Purchase requisitions are reviewed by the purchase desk (the purchase team or the assigned buyer) — they take no approval rules.');
  const type = TYPE_OF.get(documentType);
  if (!type) throw notFound('That document type has no approvals.');
  const why = txt(reason, 500);
  if (why.length < 5) throw badRequest('Say why the approvers are changing (at least 5 characters) — it is kept in the audit log.');
  const dir = await directory();
  const people = new Map(dir.people.map((p) => [S(p._id), p]));
  const { rules: next, problems } = normaliseRules(type, rules, { people, roles: new Map(dir.roles.map((r) => [S(r._id), r])), departments: new Map(dir.departments.map((d) => [S(d._id), d])) });
  if (problems.length) throw badRequest(problems.join(' '), { code: 'APPROVAL_RULES', problems });

  const col = ApprovalPolicy.collection;
  const existing = await col.find({ module: type.module, documentType, isActive: { $ne: false } }).toArray();
  const byId = new Map(existing.map((p) => [S(p._id), p]));
  for (const r of next) if (r._id && !byId.has(r._id)) throw badRequest('A rule being saved no longer exists — reload the page.');
  const now = new Date();
  const kept = new Set();
  for (const r of next) {
    const old = r._id ? byId.get(r._id) : null;
    const steps = r.steps.map((st) => mergeStep((old?.steps || []).find((o) => o.order === st.order), st));
    const fields = { name: r.name, enabled: r.enabled, minAmount: r.minAmount, maxAmount: r.maxAmount, steps, updatedBy: actor?._id, updatedAt: now, ...(type.sales ? { autoApprove: r.autoApprove } : {}) };
    if (old) { await col.updateOne({ _id: old._id }, { $set: fields }); kept.add(S(old._id)); } else {
      await col.insertOne({ module: type.module, documentType, ...fields, appliesToUsers: [], allowAdminOverride: true, priority: 0, isActive: true, createdBy: actor?._id, createdAt: now });
    }
  }
  /* A rule taken off the screen is switched off, not deleted: requests that used it still point at it. */
  const removed = existing.filter((p) => !kept.has(S(p._id)));
  if (removed.length) await col.updateMany({ _id: { $in: removed.map((p) => p._id) } }, { $set: { enabled: false, isActive: false, updatedBy: actor?._id, updatedAt: now } });

  const describe = (rs) => rs.map((r) => `${r.name}: ${(r.steps || []).map((st) => stepView(st, dir)).map((v) => v.user?.name || v.role?.name || (v.department ? `head of ${v.department.name}` : v.approverType.toLowerCase())).join(' → ') || (r.autoApprove ? 'auto-approved' : 'none')}${r.enabled === false ? ' (off)' : ''}`).join('; ');
  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'ApprovalPolicy', entityNumber: `${type.label} approvals`, actor,
    before: { rules: describe(existing) }, after: { rules: describe(next.map((r) => ({ ...r }))) },
    message: `Approvers for ${type.label.toLowerCase()}s set — ${describe(next.map((r) => ({ ...r }))) || 'no rules (sent documents are approved at once)'}${removed.length ? `; ${removed.length} rule(s) switched off` : ''}. Reason: ${why}`,
  });
  return (await getConfig()).documentTypes.find((t) => t.documentType === documentType);
}

/* ------------------------------------------------------------------------ *
 * PO amendment authority
 * ------------------------------------------------------------------------ */

async function amendmentAuthorityConfig(dir) {
  const s = await AppSetting.findOne({ key: AMENDMENT_KEY }).lean();
  const exceptions = new Set((s?.value?.exceptions || []).map(String));
  const users = (s?.users || []).map((id) => dir.personById.get(S(id))).filter(Boolean).map((p) => ({
    _id: p._id, name: p.name, email: p.email, roles: p.roles, active: p.active, management: p.management,
    separatelyAuthorised: !p.management && exceptions.has(S(p._id)),
    effective: p.active && (p.management || exceptions.has(S(p._id))),
  }));
  return {
    users,
    history: (s?.history || []).slice(-20).reverse(),
    text: 'Only these users can amend a purchase order after it is approved — including after part or all of the goods are received. Each amendment needs a reason, keeps the original, and is visible to Finance.',
  };
}

/** Who may amend purchase orders, re-checked at the moment of every amendment. */
export async function amendmentAuthority(user) {
  if (!user?._id) return { authorised: false, reason: 'Sign in again.' };
  const s = await AppSetting.findOne({ key: AMENDMENT_KEY }).lean();
  const listed = (s?.users || []).some((id) => S(id) === S(user._id));
  if (!listed) return { authorised: false, reason: 'Only management users authorised in Setup › Approval configuration can amend a purchase order.' };
  const perms = user.permissionSet instanceof Set ? user.permissionSet : new Set(user.permissions || []);
  const exception = (s?.value?.exceptions || []).some((id) => S(id) === S(user._id));
  if (!isManagement(perms) && !exception) return { authorised: false, reason: 'You are on the amendment list but no longer a management user — ask the administrator to authorise you again.' };
  return { authorised: true, management: isManagement(perms), separatelyAuthorised: !isManagement(perms) && exception };
}

export async function setAmendmentAuthority({ users, separatelyAuthorise = [], reason, actor }) {
  const why = txt(reason, 500);
  if (why.length < 10) throw badRequest('Say why the authority is changing (at least 10 characters) — it is kept with the list and in the audit log.');
  if (!Array.isArray(users)) throw badRequest('Send the list of users.');
  if (users.length > 25) throw badRequest('At most 25 users.');
  const dir = await directory();
  const ids = [...new Set(users.map(S))];
  const extra = new Set((separatelyAuthorise || []).map(S));
  const problems = [];
  const picked = ids.map((id) => {
    const p = isId(id) ? dir.personById.get(id) : null;
    if (!p) { problems.push('One of the users does not exist.'); return null; }
    if (!p.active) problems.push(`${p.name} is not an active user.`);
    /* Finance, Purchase or anyone else outside management only when authorised separately, on purpose. */
    if (!p.management && !extra.has(id)) problems.push(`${p.name} is not a management user. Tick "authorise separately" for them if they really should amend purchase orders.`);
    return p;
  }).filter(Boolean);
  if (problems.length) throw badRequest(problems.join(' '), { code: 'AMENDMENT_AUTHORITY', problems });
  const before = await AppSetting.findOne({ key: AMENDMENT_KEY }).lean();
  const exceptions = picked.filter((p) => !p.management).map((p) => p._id);
  await AppSetting.updateOne({ key: AMENDMENT_KEY }, {
    $set: { users: picked.map((p) => p._id), value: { exceptions }, reason: why, updatedBy: actor?._id },
    $setOnInsert: { createdBy: actor?._id, isActive: true },
    $push: { history: { at: new Date(), by: actor?._id, byName: actor?.name, users: picked.map((p) => p._id), names: picked.map((p) => p.name), reason: why } },
  }, { upsert: true });
  const names = (list) => (list || []).map((id) => dir.personById.get(S(id))?.name || 'unknown').join(', ') || 'nobody';
  await recordAudit({
    action: 'UPDATE', module: 'admin', entityType: 'AppSetting', entityNumber: 'PO amendment authority', actor,
    before: { users: names(before?.users) }, after: { users: names(picked.map((p) => p._id)) },
    message: `PO amendment authority: ${names(picked.map((p) => p._id))}${exceptions.length ? ` (authorised separately: ${exceptions.map((id) => dir.personById.get(S(id))?.name).join(', ')})` : ''}. Reason: ${why}`,
  });
  return amendmentAuthorityConfig(await directory());
}

export default { DOCUMENT_TYPES, getConfig, saveRules, normaliseRules, amendmentAuthority, setAmendmentAuthority, permissionsOf, canApproveIn, isManagement };
