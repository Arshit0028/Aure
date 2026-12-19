import mongoose from 'mongoose';
import { OrderInquiry } from '../models/orderInquiry.js';
import { OrderLifecycle } from '../models/orderLifecycle.js';
import { BusinessDocument, APPROVABLE_TYPES } from '../models/businessDocument.js';
import { withLock } from './locks.js';
import { recordAudit } from './audit.js';
import { getPolicy } from './o2c/policy.js';
import { shopfloorOf, shopfloorLabel, designLinesFor, nationalFloorPlantId } from './shopfloors.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';

/**
 * Design work — who in Design works an order inquiry or a sales order, and the customer's approval
 * of the drawings / GTP Design prepares, through Sales.
 *
 *   Design Head (design.approve; management and administrators too) receives the work and assigns an
 *   engineer, with a due date. The engineer must hold the record's division and, when lines are set
 *   for them (Setup › Access), its product line. Reassigning keeps the history.
 *
 *   The engineer sends the drawings / GTP to the customer through Sales (a round). Sales records the
 *   customer's decision: approved, or changes requested with the customer's comments — then the
 *   engineer revises (a new version of the document) and sends the next round, until approved. The
 *   documents carry the approval themselves (BusinessDocument.approval), so the order's and the
 *   inquiry's document lists show the same badge. A standard product the customer need not approve:
 *   the Design Head records why (a waiver), kept with the record.
 *
 * The same actions serve both records: an inquiry keeps them on OrderInquiry.design, an order on its
 * lifecycle (OrderLifecycle.designWork). Each change is locked per record, audited, kept in the
 * record's history and told to the next person.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const nameOf = (u) => u?.name || u?.email || null;
const txt = (v, max = 2000) => String(v ?? '').trim().slice(0, max);
const has = (u, p) => Boolean(u?.permissionSet?.has?.(p));
const ALWAYS_ALL = () => String(process.env.VISIBILITY_ALL_ROLES || 'ADMIN,MANAGEMENT').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);

export const isManagement = (u) => has(u, 'approvals.approve') || has(u, 'admin.update');
/** The Design Head: allocates work, waives an approval, sees every engineer's desk. */
export const isDesignHead = (u) => has(u, 'design.approve') || isManagement(u);
export const canAssignDesign=(u)=>isDesignHead(u)||((u?.roleCodes||[]).includes('DESIGN_COORDINATOR')&&has(u,'design.read'));
export const DESIGN_DOC_TYPES = ['DRAWING', 'GTP'];
const DOC_WORD = { DRAWING: 'Drawing', GTP: 'GTP', DATASHEET: 'Datasheet', SPECIFICATION: 'Specification' };
const INQ_OPEN = ['WITH_DESIGN', 'IN_DESIGN', 'CUSTOMER_REVIEW', 'REVISION', 'APPROVED'];
/** A round the customer has not decided yet: with them, or put on hold. */
export const OPEN_ROUND = ['SENT', 'ON_HOLD'];

/* ------------------------------------------------------------------------ *
 * Records
 * ------------------------------------------------------------------------ */

async function productsOf(ids) {
  const list = [...new Set(ids.filter(Boolean).map(S))];
  if (!list.length) return new Map();
  return new Map((await M('Item').find({ _id: { $in: list } }).select('plant category subCategory specSheet sku name').lean()).map((i) => [S(i._id), i]));
}

/** Pure: the product lines of a record, from its products, else the line chosen for it. */
export function linesOf({ products = [], chosen, nationalPlant = null } = {}) {
  const keys = [...new Set(products.filter(Boolean).map((p) => shopfloorOf(p,nationalPlant).key))];
  if (keys.length) return keys;
  return chosen ? [chosen] : [];
}

async function loadTarget(kind, id) {
  if (!mongoose.isValidObjectId(S(id))) throw notFound(kind === 'inquiry' ? 'Order inquiry not found.' : 'Sales order not found.');
  const nationalPlant = await nationalFloorPlantId();
  if (kind === 'inquiry') {
    const doc = await OrderInquiry.findById(id);
    if (!doc || doc.deletedAt) throw notFound('Order inquiry not found.');
    const items = await productsOf((doc.lines || []).map((l) => l.product));
    return {
      kind, doc, work: doc.design, number: doc.number, owner: doc.owner, entityType: 'OrderInquiry', entityId: doc._id,
      division: doc.division || null, lines: linesOf({ products: (doc.lines || []).map((l) => items.get(S(l.product))), chosen: doc.productLine, nationalPlant }),
      link: `/design/inquiries/${doc._id}`, salesLink: `/sales/inquiries/${doc._id}`, label: `inquiry ${doc.number}`,
    };
  }
  const so = await M('SalesOrder').findById(id).select('number owner plant division lines.item status confirmedAt deletedAt customer').lean();
  if (!so || so.deletedAt) throw notFound('Sales order not found.');
  const { ensureLifecycle } = await import('./o2c/lifecycle.js');
  const lc = await ensureLifecycle(so);
  const items = await productsOf((so.lines || []).map((l) => l.item));
  return {
    kind, so, doc: lc, work: lc.designWork, number: so.number, owner: so.owner, entityType: 'SalesOrder', entityId: so._id,
    division: so.division || null, lines: linesOf({ products: (so.lines || []).map((l) => items.get(S(l.item))), nationalPlant }),
    link: `/design/orders/${so._id}`, salesLink: `/sales/orders/${so._id}`, label: so.number,
  };
}

const lockOf = (kind, id) => (kind === 'inquiry' ? `inq:${S(id)}` : `o2c:${S(id)}`);
/** Loads the record inside its lock, runs fn, saves it. */
async function mutate(kind, id, fn) {
  return withLock(lockOf(kind, id), async () => {
    const t = await loadTarget(kind, id);
    const out = await fn(t);
    await t.doc.save();
    return out ?? t;
  }, { busyMessage: 'This record is being updated by someone else right now — refresh in a moment.' });
}

function note(t, actor, action, message, extra) {
  if (t.kind === 'inquiry') {
    t.doc.history.push({ at: new Date(), by: actor?._id, byName: nameOf(actor), action, note: txt(`${message}${extra ? ` — ${extra}` : ''}`, 1000) });
  } else {
    const key = /ROUND|APPROV|WAIVE/.test(action) ? 'FINAL_DRAWINGS' : 'DESIGN_HANDOVER';
    t.doc.history.push({ code: key === 'FINAL_DRAWINGS' ? 'O2C-205' : 'O2C-110', event: message, note: extra ? txt(extra, 500) : undefined, by: actor?._id, byName: nameOf(actor), at: new Date() });
  }
}

async function audit(t, actor, action, message) {
  await recordAudit({ action, module: 'design', entityType: t.entityType, entityId: t.entityId, entityNumber: t.number, actor, message }).catch(() => {});
}

async function tellPeople(recipients, { title, body, link, severity = 'INFO', t, module = 'design' }) {
  try {
    const {announce}=await import('./notificationCentre.js');
    const source=t.kind==='inquiry'?t.doc:t.so;
    if(!source.plant)return;
    const roles=await M('Role').find({code:'DESIGN_COORDINATOR'}).select('_id').lean();
    const coordinators=await M('User').find({roles:{$in:roles.map(r=>r._id)},isActive:{$ne:false}}).select('_id').lean();
    await announce(t.kind==='inquiry'?'OrderInquiry.statusChanged':'SalesOrder.designStatusChanged',{_id:t.entityId,number:t.number,plant:source.plant,productLine:source.productLine,lines:source.lines,notificationTitle:title,notificationBody:body,notificationLink:link,notificationRecipients:[...new Set([...recipients.filter(Boolean).map(S),...coordinators.map(u=>S(u._id))])]},{module,severity});
  } catch { /* the desks still show it */ }
}
async function tellHeads(t, { title, body }) {
  try {
    const { usersWithPermission } = await import('./salesNotifications.js');
    const heads = await usersWithPermission('design.approve');
    await tellPeople(heads.map((u) => u._id), { title, body, link: t.link, t });
  } catch { /* the head's dashboard still shows it */ }
}

/* ------------------------------------------------------------------------ *
 * Who may act
 * ------------------------------------------------------------------------ */

/**
 * Pure: may this person work the record? The Design Head always; once an engineer is assigned, that
 * engineer; before anyone is assigned, anyone in Design (as before this layer existed). Tested.
 */
export function canWork(work, actor) {
  if (isDesignHead(actor)) return { ok: true };
  if (!has(actor, 'design.update')) return { ok: false, reason: 'Design work is done by Design (design.update).' };
  if (work?.engineer && S(work.engineer) !== S(actor?._id)) {
    return { ok: false, reason: `This is assigned to ${work.engineerName || 'another engineer'} — the Design Head reassigns it.` };
  }
  return { ok: true };
}
export function assertCanWork(work, actor) {
  const r = canWork(work, actor);
  if (!r.ok) throw forbidden(r.reason);
}

/**
 * An engineer opening a record by its address: when engineers are kept to assigned work (O2C
 * policy), one assigned to someone else is not theirs to open. Heads, management and everyone
 * outside Design are not narrowed here (their own permissions and scopes apply).
 */
export async function assertCanSee({ kind, id, actor }) {
  if (isDesignHead(actor) || !has(actor, 'design.update')) return;
  const policy = await getPolicy();
  if (!policy.engineersSeeAssignedOnly || !mongoose.isValidObjectId(S(id))) return;
  const work = kind === 'inquiry'
    ? (await OrderInquiry.findById(id).select('design.engineer design.engineerName').lean())?.design
    : (await OrderLifecycle.findOne({ salesOrder: id }).select('designWork.engineer designWork.engineerName').lean())?.designWork;
  if (work?.engineer && S(work.engineer) !== S(actor?._id)) throw forbidden(`This is assigned to ${work.engineerName || 'another engineer'} — your desk shows the work assigned to you.`);
}

/** A person's divisions, for the assignment check (null = every division). */
async function divisionsOf(user) {
  const { loadAccess, userDivisions } = await import('../tenancy/divisionScope.js');
  const { policy } = await loadAccess();
  if (!policy?.divisionEnforced) return null;
  if (has(user, 'admin.update') || (user.roleCodes || []).some((r) => ALWAYS_ALL().includes(r))) return null;
  const a = await userDivisions(user);
  if (a.all) return null;
  return [...new Set([...(a.own || []), ...(a.granted || [])])];
}

/**
 * Pure: why this person cannot be assigned the record, or null. Engineers need design.update, the
 * record's division and (when lines are set for them) one of its product lines. Tested.
 */
export function engineerProblem({ user, divisions, record }) {
  if (!user || user.isActive === false) return 'is not an active user';
  if (!has(user, 'design.update')) return 'is not in Design (needs design.update)';
  if (divisions && record.division && !divisions.includes(record.division)) return `does not work in the ${record.division} division`;
  const lines = designLinesFor(user);
  if (lines && !lines.length) return 'has no shop floor assigned';
  if (lines && record.lines?.length && !record.lines.every((l) => lines.includes(l))) {
    return `works on ${lines.map(shopfloorLabel).join(', ')}, not ${record.lines.map(shopfloorLabel).join(', ')}`;
  }
  return null;
}

async function loadPerson(id) {
  if (!mongoose.isValidObjectId(S(id))) return null;
  const { loadUserWithPermissions } = await import('../middleware/auth.js');
  return loadUserWithPermissions(id);
}

/** Engineers the Design Head may assign this record to, with their open work (assign dialog). */
export async function engineersFor({ kind, id }) {
  const t = await loadTarget(kind, id);
  const { usersWithPermission } = await import('./salesNotifications.js');
  const people = await usersWithPermission('design.update');
  const workload = await openWorkload();
  const out = [];
  for (const p of people) {
    const u = await loadPerson(p._id);
    if (!u) continue;
    const problem = engineerProblem({ user: u, divisions: await divisionsOf(u), record: t });
    const w = workload.get(S(u._id)) || { open: 0, overdue: 0 };
    out.push({ _id: u._id, name: u.name, email: u.email, lines: (designLinesFor(u) || []).map(shopfloorLabel), eligible: !problem, reason: problem ? `${u.name} ${problem}` : null, open: w.open, overdue: w.overdue, head: isDesignHead(u) });
  }
  out.sort((a, b) => Number(b.eligible) - Number(a.eligible) || a.open - b.open || String(a.name).localeCompare(String(b.name)));
  return { record: { kind, number: t.number, division: t.division, lines: t.lines.map(shopfloorLabel) }, engineers: out };
}

/** Open assigned work per engineer (inquiries in Design + orders not yet with Production). */
async function openWorkload() {
  const now = new Date();
  const map = new Map();
  const add = (id, overdue) => { const k = S(id); const w = map.get(k) || { open: 0, overdue: 0 }; w.open += 1; if (overdue) w.overdue += 1; map.set(k, w); };
  const inqs = await OrderInquiry.find({ status: { $in: INQ_OPEN }, 'design.engineer': { $ne: null } }).select('design.engineer design.dueDate').lean();
  for (const i of inqs) add(i.design.engineer, i.design.dueDate && new Date(i.design.dueDate) < now);
  const lcs = await OrderLifecycle.find({ 'designWork.engineer': { $ne: null }, 'productionHandover.at': null, 'closure.status': 'OPEN' }).select('designWork.engineer designWork.dueDate').lean();
  for (const l of lcs) add(l.designWork.engineer, l.designWork.dueDate && new Date(l.designWork.dueDate) < now);
  return map;
}

/* ------------------------------------------------------------------------ *
 * Allocation
 * ------------------------------------------------------------------------ */

function dateOrNull(v, label) {
  if (v == null || v === '') return null;
  const d = new Date(`${String(v).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw badRequest(`${label} must be a date (YYYY-MM-DD).`);
  return d;
}

export async function assign({ kind, id, engineerId, dueDate, note: why, actor }) {
  if (!canAssignDesign(actor)) throw forbidden('Design Head or Design Coordinator assigns work.');
  const due = dateOrNull(dueDate, 'The due date');
  if(!due)throw badRequest('An assignment needs a response due date.');
  if (due && due < new Date(Date.now() - 864e5)) throw badRequest('The due date is in the past.');
  const engineer = await loadPerson(engineerId);
  if (!engineer) throw badRequest('Choose an active engineer.');
  const divisions = await divisionsOf(engineer);
  return mutate(kind, id, async (t) => {
    if (t.kind === 'inquiry') {
      if (!INQ_OPEN.includes(t.doc.status)) throw conflict(`${t.number} is ${t.doc.status.toLowerCase().replace('_', ' ')} — ${t.doc.status === 'DRAFT' ? 'Sales has not sent it to Design yet' : 'there is no design work left on it'}.`);
    } else {
      if (!t.so.confirmedAt) throw conflict(`${t.number} is not confirmed yet — Design takes it once Sales hands it over.`);
      if (['CANCELLED', 'CLOSED'].includes(t.so.status)) throw conflict(`${t.number} is ${t.so.status.toLowerCase()}.`);
      if (t.doc.productionHandover?.at) throw conflict(`${t.number} is already with Production.`);
    }
    const problem = engineerProblem({ user: engineer, divisions, record: t });
    if (problem) throw conflict(`${engineer.name} ${problem}. Choose an engineer for this work, or set their divisions and lines on Setup › Access.`);
    const w = t.work;
    const before = w.engineer ? w.engineerName : null;
    const beforeId = w.engineer ? S(w.engineer) : null;
    const now = new Date();
    if (!w.receivedAt) Object.assign(w, { receivedAt: now, receivedBy: actor?._id, receivedByName: nameOf(actor) });
    Object.assign(w, { engineer: engineer._id, engineerName: engineer.name, assignedBy: actor?._id, assignedByName: nameOf(actor), assignedAt: now, dueDate: due || undefined, assignmentNote: txt(why, 500) || undefined });
    if (beforeId && beforeId !== S(engineer._id)) w.startedAt = undefined;
    w.assignments.push({ engineer: engineer._id, engineerName: engineer.name, by: actor?._id, byName: nameOf(actor), at: now, dueDate: due || undefined, note: txt(why, 500) || undefined });
    if (t.kind === 'inquiry') {
      if (t.doc.status === 'WITH_DESIGN') t.doc.status = 'IN_DESIGN';
    } else if (t.doc.designHandover?.at && !t.doc.designHandover.acknowledgedAt) {
      /* The Design Head received the handover in assigning it. */
      Object.assign(t.doc.designHandover, { acknowledgedBy: actor?._id, acknowledgedByName: nameOf(actor), acknowledgedAt: now, acknowledgeNote: `Received by the Design Head and assigned to ${engineer.name}` });
    }
    const msg = beforeId && beforeId !== S(engineer._id) ? `Reassigned from ${before} to ${engineer.name}` : `Assigned to ${engineer.name}`;
    note(t, actor, 'ASSIGNED', `${msg}${due ? `, due ${due.toISOString().slice(0, 10)}` : ''}`, why);
    await audit(t, actor, 'UPDATE', `${msg}${due ? ` (due ${due.toISOString().slice(0, 10)})` : ''}${why ? ` — ${txt(why, 200)}` : ''}`);
    await tellPeople([engineer._id], { t, title: `${t.number} assigned to you`, body: `${nameOf(actor)} assigned you the design of ${t.label}${due ? `, due ${due.toISOString().slice(0, 10)}` : ''}.${why ? ` ${txt(why, 200)}` : ''}`, link: t.link });
  });
}

/** The assigned engineer (or the head) starts the work — the desk then shows it in progress. */
export async function start({ kind, id, actor }) {
  return mutate(kind, id, async (t) => {
    assertCanWork(t.work, actor);
    if (t.work.startedAt) return t;
    t.work.startedAt = new Date();
    if (!t.work.engineer && !isDesignHead(actor)) Object.assign(t.work, { engineer: actor._id, engineerName: nameOf(actor), assignedAt: new Date(), assignedByName: nameOf(actor) });
    if (t.kind === 'inquiry' && t.doc.status === 'WITH_DESIGN') t.doc.status = 'IN_DESIGN';
    note(t, actor, 'STARTED', 'Design work started');
    return t;
  });
}

/* ------------------------------------------------------------------------ *
 * The customer's approval of the drawings / GTP, through Sales
 * ------------------------------------------------------------------------ */

const activeDesignDocs = (entityType, entityId) => BusinessDocument.find({ entityType, entityId, status: 'ACTIVE', docType: { $in: APPROVABLE_TYPES } })
  .select('docType title version approval.status approval.remark approval.at createdAt').sort({ createdAt: 1 }).lean();

/**
 * Pure: what still stands between the record and "the customer approved the design", or null. The
 * documents decide (every active drawing / GTP approved); a waiver by the Design Head stands for
 * them. Tested.
 */
export function approvalBlocker(work, docs = [], number = 'this record') {
  if (work?.waived?.at) return null;
  const design = docs.filter((d) => DESIGN_DOC_TYPES.includes(d.docType));
  const last = (work?.rounds || []).at(-1);
  if (!design.length) return { code: 'NO_DRAWINGS', message: `No drawing or GTP is on ${number} for the customer to approve — attach them and send them, or the Design Head records why no approval is needed.` };
  const pending = design.filter((d) => d.approval?.status !== 'APPROVED');
  if (!pending.length) return null;
  if (work?.approvalStatus === 'SENT') return { code: 'WITH_CUSTOMER', message: `Round ${last?.round || 1} of ${number}'s drawings is with the customer — Sales records their decision.` };
  if (work?.approvalStatus === 'ON_HOLD') return { code: 'ON_HOLD', message: `The customer put round ${last?.round || 1} of ${number}'s drawings on hold — Sales records their decision when it comes.` };
  if (work?.approvalStatus === 'CHANGES_REQUESTED') return { code: 'CHANGES_REQUESTED', message: `The customer asked for changes to ${number}'s drawings (round ${last?.round || 1}) — revise and send them again.` };
  const names = pending.map((d) => `${DOC_WORD[d.docType] || d.docType} "${d.title}" v${d.version || 1}`).slice(0, 3).join(', ');
  return { code: work?.approvalStatus === 'APPROVED' ? 'NEW_VERSION' : 'NOT_SENT', message: work?.approvalStatus === 'APPROVED'
    ? `${names} ${pending.length > 1 ? 'were' : 'was'} added after the customer's approval — send ${pending.length > 1 ? 'them' : 'it'} to the customer.`
    : `${number}'s drawings have not been sent to the customer for approval yet (${names}).` };
}

export async function approvalState(t) {
  const docs = await activeDesignDocs(t.entityType, t.entityId);
  return { docs, blocker: approvalBlocker(t.work, docs, t.number) };
}

export async function sendForApproval({ kind, id, documentIds, note: message, actor }) {
  return mutate(kind, id, async (t) => {
    assertCanWork(t.work, actor);
    if (t.kind === 'inquiry' && !['IN_DESIGN', 'REVISION', 'WITH_DESIGN', 'APPROVED', 'CUSTOMER_REVIEW'].includes(t.doc.status)) throw conflict(`${t.number} is ${t.doc.status.toLowerCase().replace('_', ' ')} — drawings are sent while it is with Design.`);
    if (t.kind === 'order') {
      if (t.doc.freeze?.at) throw conflict(`${t.number}'s drawings and BOM are frozen — reopen engineering to change them.`);
      if (t.doc.productionHandover?.at) throw conflict(`${t.number} is already with Production.`);
    }
    const w = t.work;
    const last = (w.rounds || []).at(-1);
    if (OPEN_ROUND.includes(w.approvalStatus)) throw conflict(`Round ${last?.round} is with the customer${w.approvalStatus === 'ON_HOLD' ? ' (on hold)' : ''} — Sales records the customer's decision first.`);
    const all = await activeDesignDocs(t.entityType, t.entityId);
    const wanted = Array.isArray(documentIds) && documentIds.length ? new Set(documentIds.map(S)) : null;
    const docs = wanted ? all.filter((d) => wanted.has(S(d._id))) : all.filter((d) => d.approval?.status !== 'APPROVED');
    if (wanted && docs.length !== wanted.size) throw badRequest('Send only this record\'s current drawings, GTP, datasheets or specifications.');
    if (!docs.length) throw conflict(all.length ? 'Every drawing on file is already approved by the customer — attach the revised one to send it.' : `Attach the drawings / GTP to ${t.number} first (Documents).`);
    if (!docs.some((d) => DESIGN_DOC_TYPES.includes(d.docType))) throw badRequest('Send at least one drawing or GTP for the customer\'s approval.');
    /* A revision is a new version of the document: the version the customer turned down is not sent again. */
    if (last?.decision === 'CHANGES_REQUESTED') {
      const refused = new Set((last.documents || []).filter((d) => d.status === 'NOT_APPROVED').map((d) => S(d.doc)));
      const again = docs.filter((d) => refused.has(S(d._id)));
      if (again.length) throw conflict(`The customer did not approve ${again.map((d) => `"${d.title}" v${d.version || 1}`).join(', ')} in round ${last.round} — upload the revised version (a new version of the same document) and send that.`);
    }
    const { setApproval } = await import('./documents/businessDocuments.js');
    for (const d of docs) {
      await setApproval({ entityType: t.entityType, entityId: t.entityId, docId: d._id, status: 'REVIEWING', remark: `Sent to the customer, round ${(last?.round || 0) + 1}`, actor });
    }
    const round = (last?.round || 0) + 1;
    const now = new Date();
    w.rounds.push({ round, sentBy: actor?._id, sentByName: nameOf(actor), sentAt: now, note: txt(message, 1000) || undefined, documents: docs.map((d) => ({ doc: d._id, docType: d.docType, title: d.title, version: d.version || 1, status: 'REVIEWING' })) });
    w.approvalStatus = 'SENT';
    if (!w.startedAt) w.startedAt = now;
    if (t.kind === 'inquiry') t.doc.status = 'CUSTOMER_REVIEW';
    const list = docs.map((d) => `${DOC_WORD[d.docType] || d.docType} v${d.version || 1}`).join(', ');
    note(t, actor, 'ROUND_SENT', `Round ${round} sent to the customer through Sales: ${list}`, message);
    await audit(t, actor, 'UPDATE', `Drawings round ${round} sent for the customer's approval: ${list}`);
    await tellPeople([t.owner], { t, title: `${t.number}: drawings for the customer's approval (round ${round})`, body: `${nameOf(actor)} sent ${list}. Share them with the customer and record their decision.${message ? ` ${txt(message, 200)}` : ''}`, link: t.salesLink, severity: 'WARNING', module: 'sales' });
    /* The round on the document exchange too (Design → Sales), answered with the customer's decision. */
    const { send } = await import('./documentExchange.js');
    await send({ entityType: t.entityType, entityId: t.entityId, from: 'DESIGN', documentIds: docs.map((d) => d._id), note: message, purpose: 'CUSTOMER_APPROVAL', round, actor, system: true })
      .catch((e) => console.warn(`[designWork] round ${round} of ${t.number} not on the exchange: ${e.message}`));
  });
}

export async function customerDecision({ kind, id, decision, comments, documentId, actor }) {
  if (!(has(actor, 'sales.update') || has(actor, 'sales.create') || isManagement(actor))) throw forbidden('Sales records the customer\'s decision (sales.update).');
  const d = String(decision || '').toUpperCase();
  if (!['APPROVED', 'CHANGES_REQUESTED', 'ON_HOLD'].includes(d)) throw badRequest('The customer accepted the drawings, did not accept them (changes asked), or put them on hold.');
  const why = txt(comments, 2000);
  if (d === 'CHANGES_REQUESTED' && why.length < 5) throw badRequest('Write what the customer asked to change (at least 5 characters) — Design revises from it.');
  if (d === 'ON_HOLD' && why.length < 5) throw badRequest('Say why the customer put it on hold (at least 5 characters).');
  if (documentId && !mongoose.isValidObjectId(S(documentId))) throw badRequest('That is not a valid document.');
  return mutate(kind, id, async (t) => {
    const w = t.work;
    const last = (w.rounds || []).at(-1);
    if (!OPEN_ROUND.includes(w.approvalStatus) || !last) throw conflict(`No drawings of ${t.number} are with the customer right now.`);
    const { setApproval } = await import('./documents/businessDocuments.js');
    const current = new Map((await activeDesignDocs(t.entityType, t.entityId)).map((x) => [S(x._id), x]));
    const stale = (last.documents || []).filter((x) => !current.has(S(x.doc)));
    if (stale.length) throw conflict(`${stale.map((x) => `"${x.title}" v${x.version}`).join(', ')} was replaced after round ${last.round} was sent — Design sends the new version as the next round.`);
    const docStatus = { APPROVED: 'APPROVED', CHANGES_REQUESTED: 'NOT_APPROVED', ON_HOLD: 'ON_HOLD' }[d];
    for (const x of last.documents || []) {
      await setApproval({ entityType: t.entityType, entityId: t.entityId, docId: x.doc, status: docStatus, remark: d === 'APPROVED' ? `Approved by the customer (round ${last.round})` : why, actor });
      x.status = docStatus;
      if (d !== 'APPROVED') x.remark = txt(why, 500);
    }
    if (d === 'ON_HOLD') {
      /* Not a decision yet: the round stays open and the customer's answer can still follow. */
      last.holds = [...(last.holds || []), { comments: why, by: actor?._id, byName: nameOf(actor), at: new Date() }];
    } else {
      Object.assign(last, { decision: d, comments: why || undefined, decidedBy: actor?._id, decidedByName: nameOf(actor), decidedAt: new Date() });
    }
    t.doc.markModified(t.kind === 'inquiry' ? 'design.rounds' : 'designWork.rounds');
    w.approvalStatus = d;
    if (t.kind === 'inquiry') t.doc.status = d === 'APPROVED' ? 'APPROVED' : d === 'ON_HOLD' ? 'CUSTOMER_REVIEW' : 'REVISION';
    const msg = { APPROVED: `Customer accepted round ${last.round}`, CHANGES_REQUESTED: `Customer did not accept round ${last.round} — changes asked`, ON_HOLD: `Customer put round ${last.round} on hold` }[d];
    note(t, actor, { APPROVED: 'ROUND_APPROVED', CHANGES_REQUESTED: 'ROUND_CHANGES', ON_HOLD: 'ROUND_ON_HOLD' }[d], msg, why || (documentId ? 'Customer letter filed' : ''));
    await audit(t, actor, d === 'APPROVED' ? 'APPROVE' : d === 'ON_HOLD' ? 'UPDATE' : 'REJECT', `${msg}${why ? ` — ${txt(why, 300)}` : ''}`);
    /* The same answer on the document exchange, where both departments follow the documents. */
    try {
      const { recordCustomerDecision } = await import('./documentExchange.js');
      await recordCustomerDecision({ entityType: t.entityType, entityId: t.entityId, round: last.round, decision: d, comments: why, actor });
    } catch (e) { console.warn(`[designWork] exchange not updated for ${t.number}: ${e.message}`); }
    const body = { APPROVED: `Round ${last.round} is accepted.${t.kind === 'order' ? ' Finish the BOM and costing; the order can be frozen.' : ' Sales can convert the inquiry once costing is approved.'}`, CHANGES_REQUESTED: `Round ${last.round}: ${txt(why, 300)}. Revise and send the next round.`, ON_HOLD: `Round ${last.round} is on hold: ${txt(why, 300)}. Sales records the customer's answer when it comes.` }[d];
    await tellPeople([w.engineer], { t, title: `${t.number}: ${msg.toLowerCase()}`, body, link: t.link, severity: d === 'APPROVED' ? 'SUCCESS' : 'WARNING' });
    if (!w.engineer) await tellHeads(t, { title: `${t.number}: ${msg.toLowerCase()}`, body: why || 'No engineer is assigned yet.' });
  });
}

/** The Design Head records that the customer need not approve drawings (a standard product). */
export async function waiveApproval({ kind, id, reason, actor }) {
  if (!isDesignHead(actor)) throw forbidden('Only the Design Head records that no customer approval is needed (design.approve).');
  const why = txt(reason, 500);
  if (why.length < 10) throw badRequest('Say why the customer need not approve drawings (at least 10 characters) — it is kept on the record.');
  return mutate(kind, id, async (t) => {
    if (OPEN_ROUND.includes(t.work.approvalStatus)) throw conflict('A round is with the customer — record their decision first.');
    if (t.kind === 'order' && t.doc.freeze?.at) throw conflict(`${t.number} is frozen.`);
    if (t.kind === 'inquiry' && !INQ_OPEN.includes(t.doc.status)) throw conflict(`${t.number} is ${t.doc.status.toLowerCase()}.`);
    t.work.waived = { at: new Date(), by: actor?._id, byName: nameOf(actor), reason: why };
    if (t.kind === 'inquiry' && ['IN_DESIGN', 'REVISION', 'WITH_DESIGN'].includes(t.doc.status)) t.doc.status = 'APPROVED';
    note(t, actor, 'APPROVAL_WAIVED', 'No customer approval of drawings needed', why);
    await audit(t, actor, 'OVERRIDE', `Customer approval of drawings not needed: ${why}`);
  });
}

/* ------------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------------ */

/** Pure: the design-work block a screen shows (no ids it does not need). Tested. */
export function workView(work, now = new Date()) {
  const w = work || {};
  const due = w.dueDate ? new Date(w.dueDate) : null;
  return {
    engineer: w.engineer ? { _id: w.engineer, name: w.engineerName } : null,
    assignedAt: w.assignedAt || null, assignedByName: w.assignedByName || null, dueDate: due, note: w.assignmentNote || null,
    overdue: Boolean(due && due < now && w.approvalStatus !== 'APPROVED'),
    startedAt: w.startedAt || null, receivedAt: w.receivedAt || null, receivedByName: w.receivedByName || null,
    approvalStatus: w.approvalStatus || 'NONE', waived: w.waived?.at ? { at: w.waived.at, byName: w.waived.byName, reason: w.waived.reason } : null,
    rounds: (w.rounds || []).map((r) => ({ round: r.round, sentAt: r.sentAt, sentByName: r.sentByName, note: r.note || null, documents: (r.documents || []).map((d) => ({ doc: d.doc, docType: d.docType, title: d.title, version: d.version, status: d.status, remark: d.remark || null })), decision: r.decision || null, comments: r.comments || null, decidedAt: r.decidedAt || null, decidedByName: r.decidedByName || null, holds: (r.holds || []).map((h) => ({ comments: h.comments, byName: h.byName || null, at: h.at })) })),
    assignments: (w.assignments || []).map((a) => ({ engineerName: a.engineerName, byName: a.byName, at: a.at, dueDate: a.dueDate || null, note: a.note || null })),
    customerApprovalRequired: w.customerApprovalRequired ?? undefined,
    fromInquiry: w.fromInquiry?.inquiry ? { _id: w.fromInquiry.inquiry, number: w.fromInquiry.number, approvedRound: w.fromInquiry.approvedRound || null } : null,
  };
}

export async function orderDesignWork(soId, actor) {
  const t = await loadTarget('order', soId);
  const { docs, blocker } = await approvalState(t);
  const policy = await getPolicy();
  return {
    ...workView(t.work), lines: t.lines.map((k) => ({ key: k, label: shopfloorLabel(k) })), division: t.division,
    approval: { blocker, required: Boolean(t.work.customerApprovalRequired) && policy.customerApprovalBeforeFreeze, documents: docs.map((d) => ({ _id: d._id, docType: d.docType, title: d.title, version: d.version || 1, status: d.approval?.status || null })) },
    directForward: t.doc.directForward?.at ? { at: t.doc.directForward.at, byName: t.doc.directForward.byName, reason: t.doc.directForward.reason } : null,
    /* Where the order stands between Sales, Design and Production — read-only for Sales, who
       reach Production only through Design. */
    stages: stagesOf(t.doc),
    can: { assign: canAssignDesign(actor), work: canWork(t.work, actor).ok, decide: has(actor, 'sales.update') || isManagement(actor), waive: isDesignHead(actor), directForward: isManagement(actor) },
  };
}

/** Pure: the order's hand-offs Sales → Design → Production, for the status card. Tested. */
export function stagesOf(lc = {}) {
  const at = (x) => x || null;
  const dh = lc.designHandover || {};
  const ph = lc.productionHandover || {};
  const costing = lc.costing?.status || 'NOT_SUBMITTED';
  return [
    { key: 'TO_DESIGN', label: 'Handed to Design', done: Boolean(dh.at), at: at(dh.at), byName: dh.byName || null },
    { key: 'RECEIVED', label: 'Received by Design', done: Boolean(dh.acknowledgedAt), at: at(dh.acknowledgedAt), byName: dh.acknowledgedByName || null },
    { key: 'REVIEW', label: 'Technical review', done: lc.technicalReview?.status === 'CLEARED', at: at(lc.technicalReview?.at), byName: lc.technicalReview?.byName || null, attention: lc.technicalReview?.status === 'CLARIFICATION' },
    { key: 'COSTING', label: 'Cost approved by management', done: costing === 'APPROVED', at: null, byName: null, attention: costing === 'REJECTED' },
    { key: 'FREEZE', label: 'Drawings and BOM frozen', done: Boolean(lc.freeze?.at), at: at(lc.freeze?.at), byName: lc.freeze?.byName || null },
    { key: 'TO_PRODUCTION', label: lc.directForward?.at ? 'With Production (forwarded by management)' : 'Handed to Production by Design', done: Boolean(ph.at), at: at(ph.at), byName: ph.byName || null },
    { key: 'PLANNED', label: 'Planned by Production', done: lc.planning?.status === 'PLANNED', at: at(lc.planning?.at), byName: lc.planning?.byName || null },
  ];
}

/* ------------------------------------------------------------------------ *
 * The customer-approved drawings become the work order's drawing revision
 * ------------------------------------------------------------------------ */

/**
 * The drawings / GTP the customer approved on the order go to a work order's drawing revision —
 * the same stored files, no second upload — and through the same internal approval as any drawing
 * uploaded on a work order (engineeringApproval.sendDesignForWorkOrder). Sent once per work order
 * and revision: a second click reports what was sent.
 */
export async function drawingsToWorkOrder({ soId, workOrderId, documentIds, actor }) {
  if (!mongoose.isValidObjectId(S(workOrderId))) throw notFound('Work order not found.');
  return withLock(`wo:design:${S(workOrderId)}`, async () => {
    const wo = await M('WorkOrder').findById(workOrderId).select('number salesOrder designRevision designRevisionNo status').lean();
    if (!wo || S(wo.salesOrder) !== S(soId)) throw notFound('That work order is not on this order.');
    const lc = await OrderLifecycle.findOne({ salesOrder: wo.salesOrder });
    if (!lc) throw notFound('Sales order not found.');
    assertCanWork(lc.designWork, actor);
    const q = { entityType: 'SalesOrder', entityId: wo.salesOrder, status: 'ACTIVE', docType: { $in: DESIGN_DOC_TYPES }, 'approval.status': 'APPROVED' };
    const wanted = (Array.isArray(documentIds) ? documentIds : []).filter((x) => mongoose.isValidObjectId(S(x)));
    if (wanted.length) q._id = { $in: wanted.map((x) => new mongoose.Types.ObjectId(S(x))) };
    const docs = await BusinessDocument.find(q).sort({ createdAt: 1 }).lean();
    if (!docs.length) throw conflict('No customer-approved drawing or GTP is on the order yet — the customer approves them first (Design work › Send to the customer).');
    const ids = docs.map((d) => S(d._id)).sort().join(',');
    const done = (lc.designWork.drawingReleases || []).find((r) => S(r.workOrder) === S(wo._id) && (r.docs || []).map(S).sort().join(',') === ids && S(r.revision) === S(wo.designRevision));
    if (done) return { alreadySent: true, workOrder: wo.number, revisionNo: done.revisionNo };
    const { openDocumentFile } = await import('./documents/businessDocuments.js');
    const { store } = await import('./salesFiles.js');
    const files = [];
    for (const d of docs) {
      const f = await openDocumentFile({ entityType: 'SalesOrder', entityId: wo.salesOrder, docId: d._id, actor });
      const chunks = [];
      for await (const c of f.stream()) chunks.push(c);
      const buffer = Buffer.concat(chunks);
      const asset = await store({ buffer, filename: f.name, mimeType: f.mimeType, size: buffer.length, uploadedBy: actor?._id, folder: 'design', category: 'design' });
      files.push({ file: asset._id, name: f.name, mimeType: f.mimeType, size: buffer.length });
    }
    const ea = (await import('./engineeringApproval.js')).default;
    const list = docs.map((d) => `${DOC_WORD[d.docType] || d.docType} "${d.title}" v${d.version || 1}`).join(', ');
    const out = await ea.sendDesignForWorkOrder({ workOrderId: wo._id, files, changeReason: `Customer-approved on ${lc.soNumber}: ${list}`, actor });
    const after = await M('WorkOrder').findById(wo._id).select('designRevision designRevisionNo').lean();
    lc.designWork.drawingReleases.push({ workOrder: wo._id, workOrderNumber: wo.number, revision: after?.designRevision, revisionNo: after?.designRevisionNo, docs: docs.map((d) => d._id), by: actor?._id, byName: nameOf(actor), at: new Date() });
    lc.history.push({ code: 'O2C-205', event: `Customer-approved drawings sent to ${wo.number}'s drawing revision ${after?.designRevisionNo || ''} for approval: ${list}`, by: actor?._id, byName: nameOf(actor), at: new Date() });
    await lc.save();
    await recordAudit({ action: 'UPDATE', module: 'design', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor, message: `Drawing revision ${after?.designRevisionNo || ''} from the customer-approved documents of ${lc.soNumber}: ${list}` }).catch(() => {});
    return { alreadySent: false, workOrder: wo.number, revisionNo: after?.designRevisionNo || null, files: files.length, result: out ? { status: out.revision?.status || out.status || null } : null };
  }, { busyMessage: 'These drawings are being sent to the work order right now — refresh in a moment.' });
}

/* ------------------------------------------------------------------------ *
 * Freeze gate (O2C-308) and direct forward
 * ------------------------------------------------------------------------ */

/** Called by freezeEngineering: orders enrolled with the requirement need the customer's approval. */
export async function freezeBlocker(lc, so) {
  if (!lc?.designWork?.customerApprovalRequired) return null;
  const policy = await getPolicy();
  if (!policy.customerApprovalBeforeFreeze) return null;
  const docs = await activeDesignDocs('SalesOrder', so._id);
  return approvalBlocker(lc.designWork, docs, so.number);
}

/**
 * Management sends a confirmed order straight to Production when Design is unavailable: the reason
 * is required and kept, the documents on file go with it, Production is told. The release gate then
 * takes management's decision for the costing approval and freeze (o2c/gates.js); planning still
 * applies. Never silent: audited as an override, in the order's history.
 */
export async function directForwardOrder({ soId, reason, actor }) {
  if (!isManagement(actor)) throw forbidden('Only management or an administrator forwards an order straight to Production.');
  const why = txt(reason, 1000);
  if (why.length < 10) throw badRequest('Say why the order goes to Production without Design (at least 10 characters) — it is kept on the order.');
  const { withOrderLock, tell } = await import('./o2c/lifecycle.js');
  const so = await M('SalesOrder').findById(soId).select('number status confirmedAt owner deletedAt').lean();
  if (!so || so.deletedAt) throw notFound('Sales order not found.');
  if (['CANCELLED', 'CLOSED'].includes(so.status)) throw conflict(`${so.number} is ${so.status.toLowerCase()}.`);
  if (!so.confirmedAt) throw conflict(`${so.number} is not confirmed yet — confirm it first (the customer's PO is reviewed as usual).`);
  return withOrderLock(so._id, async () => {
    const t = await loadTarget('order', so._id);
    const lc = t.doc;
    if (lc.productionHandover?.at) throw conflict(`${so.number} is already with Production (${new Date(lc.productionHandover.at).toISOString().slice(0, 10)}).`);
    const docs = await BusinessDocument.countDocuments({ entityType: 'SalesOrder', entityId: so._id, status: 'ACTIVE' });
    const now = new Date();
    lc.directForward = { at: now, by: actor?._id, byName: nameOf(actor), reason: why, documents: docs };
    Object.assign(lc.productionHandover, { note: `Forwarded directly by management (Design unavailable): ${why}`, by: actor?._id, byName: nameOf(actor), at: now });
    lc.history.push({ code: 'O2C-309', event: `Forwarded straight to Production by management — ${docs} document(s) on file`, note: why, by: actor?._id, byName: nameOf(actor), at: now });
    await lc.save();
    await recordAudit({ action: 'OVERRIDE', module: 'production', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor, message: `Forwarded straight to Production without Design: ${why}` });
    await tell('production.update', { order: so, title: `${so.number} forwarded to Production by management`, body: `${why}. ${docs} document(s) on the order; plan its work orders (O2C-401).`, severity: 'WARNING' });
    await tellPeople([so.owner, lc.designWork?.engineer], { t, title: `${so.number} went straight to Production`, body: `${nameOf(actor)}: ${why}`, link: `/sales/orders/${so._id}`, module: 'sales' });
    return lc;
  });
}

export default {
  isDesignHead, canAssignDesign, isManagement, canWork, assertCanWork, assertCanSee, engineerProblem, engineersFor, linesOf,
  assign, start, sendForApproval, customerDecision, waiveApproval, approvalBlocker, approvalState,
  workView, orderDesignWork, stagesOf, freezeBlocker, directForwardOrder, drawingsToWorkOrder,
};

