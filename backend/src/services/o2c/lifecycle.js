import mongoose from 'mongoose';
import { OrderLifecycle } from '../../models/orderLifecycle.js';
import { COMMERCIAL_CHECKLIST, TECHNICAL_CHECKLIST, codeOf } from './stages.js';
import { getPolicy } from './policy.js';
import { withLock } from '../locks.js';
import { withTransaction } from '../../config/db.js';
import { eligibleForSharedPlan, validDateRange } from './sharedProductionPlan.js';
import { recordAudit } from '../audit.js';
import { nextNumber } from '../numberSeries.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';

/**
 * The order lifecycle's own records — the control points of the order-to-cash flow that no
 * existing document held. Each action checks where the order is, writes the record, keeps the
 * stage history and tells the next department.
 *
 *   O2C-106/107/108  commercial review of the customer PO, clarifications with the customer
 *   O2C-110          sales → design handover (raised when the order is confirmed)
 *   O2C-201..204     design's technical review, technical clarifications through Sales
 *   O2C-308          freeze drawings and BOM (after management approved costing and margin)
 *   O2C-309          design → production handover
 *   O2C-401          production plan and schedule per work order
 *
 * Costing and margin (O2C-301..307) are in costing.js, the sales amendment in amend.js,
 * closure in closure.js.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const nameOf = (u) => u?.name || u?.email || null;
const txt = (v, max = 2000) => String(v ?? '').trim().slice(0, max);
const LIVE_WO = { $nin: ['CANCELLED'] };

export const lockKey = (soId) => `o2c:${S(soId)}`;
export const withOrderLock = (soId, fn) => withLock(lockKey(soId), fn, { busyMessage: 'This order is being updated by someone else right now — refresh in a moment.' });

/** The order's lifecycle record, created on first use. Enrolment is decided once, here. */
export async function ensureLifecycle(orderOrId, { session, newOrder = false } = {}) {
  const so = orderOrId?._id && orderOrId.number ? orderOrId : await M('SalesOrder').findById(orderOrId).select('number customer confirmedAt').lean();
  if (!so) throw notFound('Sales order not found.');
  const existing = await OrderLifecycle.findOne({ salesOrder: so._id }).session(session || null);
  if (existing) return existing;
  /* Confirmed just now (newOrder) or not yet: the workflow applies. Confirmed before go-live: tracked only. */
  const enforced = newOrder || !so.confirmedAt;
  /* The customer's approval of drawings before the freeze applies to orders enrolled from now on. */
  const customerApprovalRequired = enforced && (await getPolicy()).customerApprovalBeforeFreeze !== false;
  try {
    const [doc] = await OrderLifecycle.create([{
      salesOrder: so._id, soNumber: so.number, customer: so.customer?._id || so.customer,
      enforced, enrolment: enforced ? 'NEW_ORDER' : 'CONFIRMED_BEFORE_GO_LIVE',
      designWork: { customerApprovalRequired },
      history: [{ code: 'O2C-000', event: enforced ? 'Order follows the order-to-cash workflow' : 'Order was confirmed before the workflow went live — tracked, not gated', at: new Date() }],
    }], session ? { session } : {});
    return doc;
  } catch (e) {
    if (e?.code === 11000) return OrderLifecycle.findOne({ salesOrder: so._id }).session(session || null);
    throw e;
  }
}

export function pushHistory(lc, key, event, actor, note) {
  lc.history.push({ code: codeOf(key) || key, event, note: note ? txt(note, 500) : undefined, by: actor?._id, byName: nameOf(actor), at: new Date() });
}

/* Where a notice opens: the screen of the department that acts on it (the SO control tower only tracks). */
const DESK_LINK = {
  'design.update': (id) => `/design/orders/${id}`,
  'costing.update': (id) => `/design/orders/${id}`,
  'sales.update': (id) => `/sales/orders/${id}`,
  'production.update': () => '/production/handovers',
  'quality.update': () => '/quality/rework',
};

/** Best-effort in-app notice to everyone holding a permission (and the order owner). */
export async function tell(permission, { title, body, order, severity = 'INFO', type = 'O2C', extra = [], link }) {
  try {
    const { notify, usersWithPermission } = await import('../salesNotifications.js');
    const to = [...(permission ? await usersWithPermission(permission) : []), ...extra].filter(Boolean);
    if (!to.length) return;
    await notify({
      recipients: to, type, title, body, severity, module: 'sales',
      entityType: 'SalesOrder', entityId: order?._id, entityNumber: order?.number,
      link: link || (order?._id ? (DESK_LINK[permission]?.(order._id) || `/o2c/orders/${order._id}`) : undefined),
    });
  } catch { /* the tracker still shows the step as waiting */ }
}

async function loadOrder(soId) {
  if (!mongoose.isValidObjectId(S(soId))) throw notFound('Sales order not found.');
  const so = await M('SalesOrder').findById(soId);
  if (!so || so.deletedAt) throw notFound('Sales order not found.');
  /* A closed order is finished: nothing in its workflow changes after O2C-707. */
  if (so.status === 'CLOSED') throw conflict(`${so.number} is closed — its workflow is complete.`);
  return so;
}

/** A checklist answered for every point; "not OK" needs a remark. */
function readChecklist(template, given = []) {
  const byKey = new Map((Array.isArray(given) ? given : []).map((g) => [String(g?.key), g]));
  const out = [];
  const missing = [];
  for (const t of template) {
    const g = byKey.get(t.key);
    const result = String(g?.result || '').toUpperCase();
    if (!['OK', 'NOT_OK', 'NA'].includes(result)) { missing.push(t.label); continue; }
    const remark = txt(g?.remark, 500);
    if (result === 'NOT_OK' && remark.length < 3) throw badRequest(`Say what is wrong with "${t.label}" (a remark is needed for every point that is not OK).`);
    out.push({ key: t.key, label: t.label, result, remark: remark || undefined });
  }
  if (missing.length) throw badRequest(`Answer every point of the review (OK, not OK or not applicable). Missing: ${missing.slice(0, 4).join('; ')}${missing.length > 4 ? '…' : ''}.`);
  return out;
}

const openClarifications = (lc, type) => (lc.clarifications || []).filter((c) => c.type === type && ['OPEN', 'SENT', 'ANSWERED'].includes(c.status));

/* -------------------------------------------------------------------------- *
 * O2C-106 / 107 — commercial review of the customer's PO
 * -------------------------------------------------------------------------- */

export async function commercialReview({ soId, checklist, remarks, actor }) {
  const so = await loadOrder(soId);
  if (so.status === 'CANCELLED') throw conflict(`${so.number} is cancelled.`);
  if (so.confirmedAt) throw conflict(`${so.number} is already confirmed — the commercial review is done before the order is created. Use a sales amendment for later changes.`);
  return withOrderLock(so._id, async () => {
    const { commitmentStatus } = await import('../documents/businessDocuments.js');
    const docs = await commitmentStatus({ entityId: so._id });
    if (!docs.hasCommitment) throw conflict(`File the customer's PO (or letter of intent) on ${so.number} first — Customer documents on the order. The review is of that PO.`);
    const list = readChecklist(COMMERCIAL_CHECKLIST, checklist);
    const lc = await ensureLifecycle(so);
    const outcome = list.some((c) => c.result === 'NOT_OK') ? 'NOT_CLEAR' : 'CLEAR';
    const open = openClarifications(lc, 'COMMERCIAL');
    if (outcome === 'CLEAR' && open.length) throw conflict(`Close the open commercial clarification${open.length > 1 ? 's' : ''} (${open.map((c) => c.number).join(', ')}) before clearing the PO — or mark the point it concerns as not OK.`);
    const now = new Date();
    const r = lc.commercialReview;
    r.round = (r.round || 0) + 1;
    Object.assign(r, { checklist: list, outcome, remarks: txt(remarks, 1000) || undefined, by: actor?._id, byName: nameOf(actor), at: now, status: outcome === 'CLEAR' ? 'CLEARED' : 'CLARIFICATION' });
    r.rounds.push({ round: r.round, checklist: list, outcome, remarks: r.remarks, by: actor?._id, byName: nameOf(actor), at: now });
    pushHistory(lc, 'PO_CLEAR', outcome === 'CLEAR' ? `PO clear and complete (review round ${r.round})` : `PO not clear — clarification needed (review round ${r.round})`, actor, remarks);
    await lc.save();
    await recordAudit({ action: 'UPDATE', module: 'sales', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor,
      message: `Commercial review round ${r.round}: ${outcome === 'CLEAR' ? 'PO clear and complete' : `not clear — ${list.filter((c) => c.result === 'NOT_OK').map((c) => c.label).join('; ')}`}` });
    return lc;
  });
}

/* -------------------------------------------------------------------------- *
 * O2C-108 / 203 / 204 — clarifications with the customer, always through Sales
 * -------------------------------------------------------------------------- */

const CLAR_PERM = { COMMERCIAL: 'sales.update', TECHNICAL: 'design.update' };

export async function raiseClarification({ soId, type, subject, question, actor, can }) {
  const t = String(type || '').toUpperCase();
  if (!['COMMERCIAL', 'TECHNICAL'].includes(t)) throw badRequest('A clarification is COMMERCIAL (Sales, about the PO) or TECHNICAL (Design, about the specification).');
  if (can && !can(CLAR_PERM[t])) throw forbidden(t === 'TECHNICAL' ? 'Technical clarifications are raised by Design (design.update).' : 'Commercial clarifications are raised by Sales (sales.update).');
  const sub = txt(subject, 200);
  const q = txt(question, 4000);
  if (sub.length < 3 || q.length < 10) throw badRequest('Give the clarification a subject and say what is unclear (at least 10 characters).');
  const so = await loadOrder(soId);
  if (so.status === 'CANCELLED') throw conflict(`${so.number} is cancelled.`);
  if (t === 'COMMERCIAL' && so.confirmedAt) throw conflict(`${so.number} is confirmed — later changes with the customer go through a sales amendment.`);
  if (t === 'TECHNICAL' && !so.confirmedAt) throw conflict(`${so.number} is not confirmed yet — Design reviews it once it is handed over.`);
  const number = await nextNumber('OrderClarification');
  return withOrderLock(so._id, async () => {
    const lc = await ensureLifecycle(so);
    const now = new Date();
    lc.clarifications.push({ number, type: t, subject: sub, question: q, status: 'OPEN', raisedBy: actor?._id, raisedByName: nameOf(actor), raisedAt: now });
    if (t === 'COMMERCIAL') lc.commercialReview.status = 'CLARIFICATION';
    else lc.technicalReview.status = 'CLARIFICATION';
    pushHistory(lc, t === 'COMMERCIAL' ? 'PO_CLARIFICATION' : 'TECHNICAL_CLARIFICATION', `${number} raised: ${sub}`, actor);
    await lc.save();
    await recordAudit({ action: 'CREATE', module: 'sales', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor, message: `${t.toLowerCase()} clarification ${number} raised: ${sub}` });
    if (t === 'TECHNICAL') await tell('sales.update', { order: so, title: `${so.number}: technical clarification ${number} for the customer`, body: `Design asks: ${sub}. Send it to the customer and record the answer on the order lifecycle.`, extra: [so.owner] });
    return lc;
  });
}

async function onClarification({ soId, clarificationId, mutate, actor, auditMessage }) {
  const so = await loadOrder(soId);
  return withOrderLock(so._id, async () => {
    const lc = await ensureLifecycle(so);
    const c = lc.clarifications.id(clarificationId);
    if (!c) throw notFound('Clarification not found on this order.');
    const result = mutate(c, lc, so);
    await lc.save();
    await recordAudit({ action: 'UPDATE', module: 'sales', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor, message: auditMessage(c) });
    if (result?.after) await result.after(so, c);
    return lc;
  });
}

/** Sales sends it to the customer (O2C-108 / 203). */
export function sendClarification({ soId, clarificationId, via, note, actor }) {
  const how = txt(via, 60) || 'email';
  return onClarification({
    soId, clarificationId, actor,
    mutate: (c, lc) => {
      if (c.status !== 'OPEN') throw conflict(`${c.number} is ${c.status.toLowerCase()} — only an open clarification is sent.`);
      Object.assign(c, { status: 'SENT', sentBy: actor?._id, sentByName: nameOf(actor), sentAt: new Date(), sentVia: how, sentNote: txt(note, 1000) || undefined });
      pushHistory(lc, c.type === 'COMMERCIAL' ? 'PO_CLARIFICATION' : 'TECHNICAL_CLARIFICATION', `${c.number} sent to the customer (${how})`, actor, note);
    },
    auditMessage: (c) => `Clarification ${c.number} sent to the customer (${how})`,
  });
}

/** Sales records the customer's answer — a revised PO or letter can be filed with it (O2C-108 / 204). */
export function recordClarificationResponse({ soId, clarificationId, response, documentId, actor }) {
  const answer = txt(response, 4000);
  if (answer.length < 3) throw badRequest('Record what the customer answered.');
  if (documentId && !mongoose.isValidObjectId(S(documentId))) throw badRequest('That is not a valid document id.');
  return onClarification({
    soId, clarificationId, actor,
    mutate: (c, lc) => {
      if (!['OPEN', 'SENT'].includes(c.status)) throw conflict(`${c.number} is ${c.status.toLowerCase()}.`);
      Object.assign(c, { status: 'ANSWERED', response: answer, respondedAt: new Date(), recordedBy: actor?._id, recordedByName: nameOf(actor), responseDocument: documentId || undefined });
      pushHistory(lc, c.type === 'COMMERCIAL' ? 'PO_CLARIFICATION' : 'CUSTOMER_CLARIFICATION', `${c.number} answered by the customer`, actor);
      return {
        after: async (so) => {
          if (c.type === 'TECHNICAL') await tell('design.update', { order: so, title: `${so.number}: customer answered ${c.number}`, body: `${c.subject} — review the answer and close the clarification, then complete the technical review.` });
        },
      };
    },
    auditMessage: (c) => `Customer response recorded on clarification ${c.number}`,
  });
}

/** Closed by the side that raised it, once the answer settles the point; or withdrawn. */
export function closeClarification({ soId, clarificationId, note, withdraw = false, actor, can }) {
  return onClarification({
    soId, clarificationId, actor,
    mutate: (c, lc) => {
      if (can && !can(CLAR_PERM[c.type])) throw forbidden(c.type === 'TECHNICAL' ? 'Design closes a technical clarification (design.update).' : 'Sales closes a commercial clarification (sales.update).');
      if (withdraw) {
        if (!['OPEN', 'SENT'].includes(c.status)) throw conflict(`${c.number} is ${c.status.toLowerCase()} — it cannot be withdrawn.`);
        if (txt(note).length < 5) throw badRequest('Say why the clarification is withdrawn.');
      } else if (c.status !== 'ANSWERED') throw conflict(`${c.number} has no customer answer yet — record the answer first, or withdraw it.`);
      Object.assign(c, { status: withdraw ? 'WITHDRAWN' : 'CLOSED', closedBy: actor?._id, closedByName: nameOf(actor), closedAt: new Date(), closeNote: txt(note, 1000) || undefined });
      pushHistory(lc, c.type === 'COMMERCIAL' ? 'PO_CLARIFICATION' : 'CUSTOMER_CLARIFICATION', `${c.number} ${withdraw ? 'withdrawn' : 'closed'} — review again`, actor, note);
    },
    auditMessage: (c) => `Clarification ${c.number} ${withdraw ? 'withdrawn' : 'closed'}`,
  });
}

/* -------------------------------------------------------------------------- *
 * O2C-110 — sales hands the confirmed order to design
 * -------------------------------------------------------------------------- */

/* What goes to Design with the order: the customer's PO and the technical documents on it. */
export const HANDOVER_DOC_TYPES = ['CUSTOMER_PO', 'PO_AMENDMENT', 'LOI', 'GTP', 'DRAWING', 'SPECIFICATION', 'DATASHEET'];
const DOC_SHORT = { CUSTOMER_PO: 'PO', PO_AMENDMENT: 'PO amendment', LOI: 'LOI', GTP: 'GTP', DRAWING: 'Drawing', SPECIFICATION: 'Specification', DATASHEET: 'Datasheet' };
const APPROVAL_WORD = { REVIEWING: 'reviewing', APPROVED: 'approved', NOT_APPROVED: 'not approved' };

/** The order's current documents for Design (plant-scoped model read), newest first. */
export async function orderDocuments(soId) {
  const BD = mongoose.models.BusinessDocument;
  if (!BD) return [];
  return BD.find({ entityType: 'SalesOrder', entityId: soId, status: 'ACTIVE', docType: { $in: HANDOVER_DOC_TYPES } })
    .select('docType title version reference approval.status approval.remark approval.at approval.byName file.name file.mimeType createdAt').sort({ createdAt: -1 }).lean();
}

/** "GTP approved · Drawing reviewing · PO" — for the history line and the notification. */
export function documentsLine(docs = []) {
  if (!docs.length) return 'no documents attached on the order';
  return docs.map((d) => `${DOC_SHORT[d.docType] || d.docType}${(d.approvalStatus || d.approval?.status) ? ` ${APPROVAL_WORD[d.approvalStatus || d.approval?.status]}` : ''}`).join(' · ');
}

async function snapshotDocuments(soId) {
  const docs = await orderDocuments(soId);
  return docs.map((d) => ({ doc: d._id, docType: d.docType, title: d.title, version: d.version || 1, reference: d.reference || undefined, approvalStatus: d.approval?.status || undefined }));
}

// Run only after commit. The line lock and remaining-quantity check live in
// openWorkOrder. Do not acknowledge Production or set any planned dates here.
export async function openConfirmedLines(order, actor, services = {}) {
  if (!order.confirmedAt || ['CANCELLED', 'CLOSED'].includes(order.status)) return;
  const openWorkOrder = services.openWorkOrder || (await import('../orderWorkflow.js')).openWorkOrder;
  const linePlan = services.linePlan || (await import('../woMaterialPlan.js')).linePlan;
  const failed = [];
  for (const line of order.lines || []) {
    if (!line.item || !(line.quantity > 0)) continue;
    try {
      if ((await linePlan(order._id, line)).remaining > 0) {
        await openWorkOrder({ orderId: order._id, lineId: line._id, actor });
      }
    } catch (error) {
      // Confirmation has committed. Keep processing other lines and give
      // Design an actionable exception instead of inviting a second punch.
      failed.push(String(line._id));
      console.error('[confirmation] work order creation failed', order.number, line._id, error.message);
    }
  }
  if (failed.length) {
    await recordAudit({ action: 'UPDATE', module: 'sales', entityType: 'SalesOrder', entityId: order._id,
      entityNumber: order.number, actor, message: 'Review work orders for lines ' + failed.join(', ') });
    await tell('design.update', { order, title: `${order.number} needs work order review`,
      body: `Check ${failed.length} line(s) before handover. The sales order is already confirmed.`, severity: 'WARNING' });
  }
}

/** Called by confirmOrder: the confirmed order goes to Design for technical review. */
export async function onOrderConfirmed({ order, actor }) {
  const lc = await ensureLifecycle(order, { newOrder: true });
  pushHistory(lc, 'SALES_ORDER', `${order.number} confirmed`, actor);
  let docs = [];
  // An unconfirmed legacy inquiry may have requested a direct transfer.
  if (!lc.productionHandover?.at) lc.directForward = undefined;
  /* Converted from an order inquiry: Design already has it (same engineer, the customer's approval kept). */
  const fromInquiry = Boolean(lc.designWork?.fromInquiry?.inquiry);
  const handedNow = !lc.designHandover?.at;
  if (handedNow) {
    docs = await snapshotDocuments(order._id);
    Object.assign(lc.designHandover, { note: 'Handed over on confirmation', by: actor?._id, byName: nameOf(actor), at: new Date(), documents: docs });
    pushHistory(lc, 'DESIGN_HANDOVER', `Handed over to Design for technical review — with ${documentsLine(docs)}`, actor);
    if (fromInquiry && lc.designWork?.engineer) {
      Object.assign(lc.designHandover, { acknowledgedBy: lc.designWork.engineer, acknowledgedByName: lc.designWork.engineerName, acknowledgedAt: new Date(), acknowledgeNote: `Designed on inquiry ${lc.designWork.fromInquiry.number} — same engineer` });
    }
  }
  await lc.save();
  await openConfirmedLines(order, actor);
  if (handedNow) await sendHandoverDocuments(order, actor, 'Handed over on confirmation');
  if (lc.designHandover?.at) {
    const engineer = fromInquiry ? lc.designWork?.engineer : null;
    if (engineer) {
      await tell(null, { order, extra: [engineer], title: `${order.number} confirmed — from inquiry ${lc.designWork.fromInquiry.number}`, body: `The order you designed on ${lc.designWork.fromInquiry.number} is confirmed. Review the customer's PO against the approved design (O2C-201), then the BOM and costing.${order.customerPoNumber ? ` Customer PO ${order.customerPoNumber}.` : ''}` });
    } else {
      await tell('design.update', { order, title: `${order.number} handed over to Design`, body: `Technical review of the PO and specifications is due (O2C-201). On the order: ${documentsLine(docs)}. ${order.customerPoNumber ? `Customer PO ${order.customerPoNumber}.` : ''}` });
    }
  }
  return lc;
}

/** The handover's documents go to Design on the document exchange, for Design to accept (never fails the handover). */
async function sendHandoverDocuments(order, actor, note) {
  const { sendOnFile } = await import('../documentExchange.js');
  await sendOnFile({ entityType: 'SalesOrder', entityId: order._id, from: 'SALES', docTypes: HANDOVER_DOC_TYPES, purpose: 'INPUTS', note, actor });
}

export async function handOverToDesign({ soId, note, actor }) {
  const so = await loadOrder(soId);
  if (!so.confirmedAt) throw conflict(`${so.number} is not confirmed yet.`);
  return withOrderLock(so._id, async () => {
    const lc = await ensureLifecycle(so);
    if (lc.designHandover?.at) throw conflict(`${so.number} was handed over to Design on ${lc.designHandover.at.toISOString().slice(0, 10)}.`);
    const docs = await snapshotDocuments(so._id);
    Object.assign(lc.designHandover, { note: txt(note, 1000) || undefined, by: actor?._id, byName: nameOf(actor), at: new Date(), documents: docs });
    pushHistory(lc, 'DESIGN_HANDOVER', `Handed over to Design for technical review — with ${documentsLine(docs)}`, actor, note);
    await lc.save();
    await recordAudit({ action: 'UPDATE', module: 'sales', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor, message: `Handed over to Design with ${documentsLine(docs)}` });
    await sendHandoverDocuments(so, actor, note);
    await tell('design.update', { order: so, title: `${so.number} handed over to Design`, body: `Technical review of the PO and specifications is due (O2C-201). On the order: ${documentsLine(docs)}.` });
    return lc;
  });
}

export async function acknowledgeDesignHandover({ soId, note, actor }) {
  const so = await loadOrder(soId);
  return withOrderLock(so._id, async () => {
    const lc = await ensureLifecycle(so);
    if (!lc.designHandover?.at) throw conflict(`${so.number} has not been handed over to Design yet.`);
    if (lc.designHandover.acknowledgedAt) return lc;
    Object.assign(lc.designHandover, { acknowledgedBy: actor?._id, acknowledgedByName: nameOf(actor), acknowledgedAt: new Date(), acknowledgeNote: txt(note, 500) || undefined });
    pushHistory(lc, 'DESIGN_HANDOVER', 'Design acknowledged the handover', actor, note);
    await lc.save();
    return lc;
  });
}

/* -------------------------------------------------------------------------- *
 * O2C-201 / 202 — design's technical review of the PO and specifications
 * -------------------------------------------------------------------------- */

export async function technicalReview({ soId, checklist, remarks, actor }) {
  const so = await loadOrder(soId);
  if (so.status === 'CANCELLED') throw conflict(`${so.number} is cancelled.`);
  if (!so.confirmedAt) throw conflict(`${so.number} is not confirmed yet — Design reviews it once Sales hands it over.`);
  return withOrderLock(so._id, async () => {
    const lc = await ensureLifecycle(so);
    if (lc.costing?.status === 'APPROVED' || lc.freeze?.at) throw conflict(`${so.number}'s costing is approved and its engineering frozen — reopen engineering first.`);
    const list = readChecklist(TECHNICAL_CHECKLIST, checklist);
    const outcome = list.some((c) => c.result === 'NOT_OK') ? 'NOT_CLEAR' : 'CLEAR';
    const open = openClarifications(lc, 'TECHNICAL');
    if (outcome === 'CLEAR' && open.length) throw conflict(`Close the open technical clarification${open.length > 1 ? 's' : ''} (${open.map((c) => c.number).join(', ')}) before marking the technical inputs complete.`);
    const now = new Date();
    if (lc.designHandover?.at && !lc.designHandover.acknowledgedAt) Object.assign(lc.designHandover, { acknowledgedBy: actor?._id, acknowledgedByName: nameOf(actor), acknowledgedAt: now, acknowledgeNote: 'Acknowledged by the technical review' });
    if (!lc.designHandover?.at) Object.assign(lc.designHandover, { note: 'Taken up by Design directly', by: actor?._id, byName: nameOf(actor), at: now, acknowledgedBy: actor?._id, acknowledgedByName: nameOf(actor), acknowledgedAt: now, documents: await snapshotDocuments(so._id) });
    const r = lc.technicalReview;
    r.round = (r.round || 0) + 1;
    Object.assign(r, { checklist: list, outcome, remarks: txt(remarks, 1000) || undefined, by: actor?._id, byName: nameOf(actor), at: now, status: outcome === 'CLEAR' ? 'CLEARED' : 'CLARIFICATION' });
    r.rounds.push({ round: r.round, checklist: list, outcome, remarks: r.remarks, by: actor?._id, byName: nameOf(actor), at: now });
    pushHistory(lc, 'TECHNICAL_COMPLETE', outcome === 'CLEAR' ? `Technical inputs complete (review round ${r.round})` : `Technical inputs incomplete — clarification through Sales (round ${r.round})`, actor, remarks);
    await lc.save();
    await recordAudit({ action: 'UPDATE', module: 'design', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor,
      message: `Technical review round ${r.round}: ${outcome === 'CLEAR' ? 'inputs complete' : `incomplete — ${list.filter((c) => c.result === 'NOT_OK').map((c) => c.label).join('; ')}`}` });
    return lc;
  });
}

/* -------------------------------------------------------------------------- *
 * O2C-308 — freeze drawings and BOM; reopen with a reason
 * -------------------------------------------------------------------------- */

export async function freezeEngineering({ soId, note, actor }) {
  const so = await loadOrder(soId);
  return withOrderLock(so._id, async () => {
    const lc = await ensureLifecycle(so);
    if (lc.freeze?.at) throw conflict(`${so.number}'s drawings and BOM were frozen on ${lc.freeze.at.toISOString().slice(0, 10)}.`);
    const round = (lc.costing?.rounds || []).at(-1);
    if (lc.costing?.status !== 'APPROVED' || round?.status !== 'APPROVED') throw conflict(`Management has not approved ${so.number}'s costing and margin yet (O2C-304) — drawings and BOM are frozen after approval.`);
    /* What is frozen is what the customer approved (orders enrolled with the requirement, designWork.js). */
    const { freezeBlocker } = await import('../designWork.js');
    const notApproved = await freezeBlocker(lc, so);
    if (notApproved) throw Object.assign(conflict(`${notApproved.message} The drawings are frozen once the customer has approved them.`), { code: 'CUSTOMER_APPROVAL_PENDING' });
    /* The engineering frozen must be the engineering that was costed and approved. */
    const costed = new Map(round.lines.flatMap((l) => l.workOrders.map((w) => [S(w.workOrder), w])));
    const wos = await M('WorkOrder').find({ salesOrder: so._id, status: LIVE_WO }).select('number bom bomVersion designRevision designRevisionNo engineeringFrozen').lean();
    const drift = [];
    for (const wo of wos) {
      const c = costed.get(S(wo._id));
      if (!c) { drift.push(`${wo.number} was opened after the costing was approved`); continue; }
      if (S(c.bom) !== S(wo.bom) || Number(c.bomVersion || 0) !== Number(wo.bomVersion || 0)) drift.push(`${wo.number}: BOM is v${wo.bomVersion ?? '—'}, costed on v${c.bomVersion ?? '—'}`);
      if (S(c.designRevision) !== S(wo.designRevision)) drift.push(`${wo.number}: drawing is ${wo.designRevisionNo || '—'}, costed on ${c.designRevisionNo || '—'}`);
    }
    if (drift.length) throw conflict(`The engineering changed after management approved the costing, so it cannot be frozen as approved: ${drift.join('; ')}. Resubmit the costing.`, { drift });
    const now = new Date();
    for (const wo of wos) {
      await M('WorkOrder').updateOne({ _id: wo._id }, { $set: { engineeringFrozen: { at: now, by: actor?._id, byName: nameOf(actor), bomVersion: wo.bomVersion, designRevisionNo: wo.designRevisionNo } } });
    }
    Object.assign(lc.freeze, { by: actor?._id, byName: nameOf(actor), at: now });
    lc.freeze.workOrders = wos.map((w) => ({ workOrder: w._id, number: w.number, bom: w.bom, bomVersion: w.bomVersion, designRevision: w.designRevision, designRevisionNo: w.designRevisionNo }));
    pushHistory(lc, 'FREEZE', `Drawings and BOM frozen on ${wos.length} work order(s)`, actor, note);
    /* Round 110: the freeze is Design's decision; handing the frozen order to Production is a
       hand-off, done at once (Order workflow › Automation can switch it off). */
    const auto = await import('../orderAutomation.js');
    const handNow = auto.handOverOnFreeze(await auto.getAutomationSettings(), lc);
    if (handNow) {
      Object.assign(lc.productionHandover, { note: 'Handed over automatically when the drawings and BOM were frozen', by: actor?._id, byName: nameOf(actor), at: now });
      pushHistory(lc, 'PRODUCTION_HANDOVER', 'Handed over to Production with frozen drawings and BOM — automatically, on the freeze', actor);
      lc.automationLog.push({ at: now, kind: 'HANDOVER', code: 'O2C-309', text: 'Handed over to Production automatically when the drawings and BOM were frozen', desk: 'Production', byName: 'Automatic' });
    }
    await lc.save();
    await recordAudit({ action: 'UPDATE', module: 'design', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor, message: `Drawings and BOM frozen: ${wos.map((w) => `${w.number} (BOM v${w.bomVersion ?? '—'}, drawing ${w.designRevisionNo || '—'})`).join(', ')}` });
    if (handNow) {
      await recordAudit({ action: 'UPDATE', module: 'design', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actorName: 'System', message: 'Automatic: handed over to Production on the freeze (O2C-309)' });
      await tell('production.update', { order: so, title: `${so.number} handed over to Production`, body: 'Drawings and BOM are frozen. Plan and schedule its work orders (O2C-401).' });
    }
    return lc;
  });
}

/**
 * Reopens a frozen order's engineering: the freeze, the approved costing, the handover and the
 * plan are undone, and the order goes back through costing and approval. Not once material has
 * been issued — from then on the work orders' own BOM / drawing change routes apply.
 */
export async function reopenEngineering({ soId, reason, actor }) {
  const why = txt(reason, 1000);
  if (why.length < 10) throw badRequest('Say why the order\'s engineering is reopened (at least 10 characters) — it is kept on the order.');
  const so = await loadOrder(soId);
  return withOrderLock(so._id, async () => {
    const lc = await ensureLifecycle(so);
    if (!lc.freeze?.at && lc.costing?.status !== 'APPROVED') throw conflict(`${so.number}'s engineering is not frozen and its costing not approved — nothing to reopen.`);
    const wos = await M('WorkOrder').find({ salesOrder: so._id, status: LIVE_WO }).select('number productionStage components.issuedQty').lean();
    const started = wos.filter((w) => (w.components || []).some((c) => Number(c.issuedQty || 0) > 0) || ['MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY', 'IN_PRODUCTION', 'COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'].includes(w.productionStage));
    if (started.length) throw conflict(`${started.map((w) => w.number).join(', ')} already moved to production — change their BOM or drawing from the work order (engineering change) instead.`);
    const now = new Date();
    await M('WorkOrder').updateMany({ salesOrder: so._id }, { $unset: { engineeringFrozen: 1 } });
    const round = (lc.costing?.rounds || []).at(-1);
    if (round && round.status === 'APPROVED') { round.status = 'SUPERSEDED'; round.supersededReason = `Engineering reopened: ${why}`; }
    lc.costing.status = 'NOT_SUBMITTED';
    lc.freeze.reopened.push({ reason: why, by: actor?._id, byName: nameOf(actor), at: now });
    lc.freeze.at = undefined; lc.freeze.by = undefined; lc.freeze.byName = undefined; lc.freeze.workOrders = [];
    for (const k of ['note', 'by', 'byName', 'at', 'acknowledgedBy', 'acknowledgedByName', 'acknowledgedAt', 'acknowledgeNote']) lc.productionHandover[k] = undefined;
    lc.planning.status = 'NOT_PLANNED'; lc.planning.workOrders = []; lc.planning.by = undefined; lc.planning.byName = undefined; lc.planning.at = undefined;
    pushHistory(lc, 'FREEZE', 'Engineering reopened — costing to be resubmitted', actor, why);
    await lc.save();
    await recordAudit({ action: 'OVERRIDE', module: 'design', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor, message: `Engineering reopened: ${why}` });
    await tell('costing.update', { order: so, title: `${so.number}: engineering reopened`, body: `${why} — the costing goes back to management once drawings and BOM are final.`, severity: 'WARNING' });
    return lc;
  });
}

/* -------------------------------------------------------------------------- *
 * O2C-309 — design hands the frozen order to production
 * -------------------------------------------------------------------------- */

export async function handOverToProduction({ soId, note, actor }) {
  const so = await loadOrder(soId);
  return withOrderLock(so._id, async () => {
    const lc = await ensureLifecycle(so);
    if (!lc.freeze?.at) throw conflict(`Freeze ${so.number}'s drawings and BOM first (O2C-308).`);
    if (lc.productionHandover?.at) return lc;
    Object.assign(lc.productionHandover, { note: txt(note, 1000) || undefined, by: actor?._id, byName: nameOf(actor), at: new Date() });
    pushHistory(lc, 'PRODUCTION_HANDOVER', 'Handed over to Production with frozen drawings and BOM', actor, note);
    await lc.save();
    await recordAudit({ action: 'UPDATE', module: 'design', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor, message: 'Design handed the order over to Production' });
    await tell('production.update', { order: so, title: `${so.number} handed over to Production`, body: 'Drawings and BOM are frozen. Plan and schedule its work orders (O2C-401).' });
    return lc;
  });
}

export async function acknowledgeProductionHandover({ soId, note, actor }) {
  const so = await loadOrder(soId);
  return withOrderLock(so._id, async () => {
    const lc = await ensureLifecycle(so);
    if (!lc.productionHandover?.at) throw conflict(`${so.number} has not been handed over to Production yet.`);
    if (lc.productionHandover.acknowledgedAt) return lc;
    Object.assign(lc.productionHandover, { acknowledgedBy: actor?._id, acknowledgedByName: nameOf(actor), acknowledgedAt: new Date(), acknowledgeNote: txt(note, 500) || undefined });
    pushHistory(lc, 'PRODUCTION_HANDOVER', 'Production acknowledged the handover', actor, note);
    await lc.save();
    return lc;
  });
}

/* -------------------------------------------------------------------------- *
 * O2C-401 — production planning and scheduling
 * -------------------------------------------------------------------------- */

export async function planProduction({ soId, workOrders = [], note, actor }) {
  const so = await loadOrder(soId);
  if (!Array.isArray(workOrders) || !workOrders.length) throw badRequest('Plan at least one work order: planned start, planned end and sequence.');
  return withOrderLock(so._id, async () => {
    const lc = await ensureLifecycle(so);
    if (lc.enforced && !lc.productionHandover?.at) throw conflict(`${so.number} has not been handed over to Production yet (O2C-309) — it is planned once drawings and BOM are frozen.`);
    const live = await M('WorkOrder').find({ salesOrder: so._id, status: LIVE_WO }).select('number productionStage plannedStart plannedEnd').lean();
    const byId = new Map(live.map((w) => [S(w._id), w]));
    const wcIds = workOrders.map((w) => w.workCenter).filter(Boolean);
    if (wcIds.some((id) => !mongoose.isValidObjectId(S(id)))) throw badRequest('That is not a valid work centre.');
    const wcs = wcIds.length && M('WorkCenter') ? new Set((await M('WorkCenter').find({ _id: { $in: wcIds } }).select('_id').lean()).map((w) => S(w._id))) : new Set();
    const now = new Date();
    const rows = [];
    for (const w of workOrders) {
      const wo = byId.get(S(w.workOrder));
      if (!wo) throw badRequest(`Work order ${w.workOrder} is not a live work order of ${so.number}.`);
      const start = new Date(w.plannedStart);
      const end = new Date(w.plannedEnd);
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw badRequest(`${wo.number}: give a planned start and a planned end date.`);
      if (end < start) throw badRequest(`${wo.number}: the planned end is before the planned start.`);
      const seq = w.sequence == null || w.sequence === '' ? null : Number(w.sequence);
      if (seq != null && (!Number.isInteger(seq) || seq < 1)) throw badRequest(`${wo.number}: sequence is a whole number from 1.`);
      if (w.workCenter && !wcs.has(S(w.workCenter))) throw badRequest(`${wo.number}: that work centre does not exist.`);
      rows.push({ workOrder: wo._id, number: wo.number, plannedStart: start, plannedEnd: end, sequence: seq ?? undefined, workCenter: w.workCenter || undefined, note: txt(w.note, 300) || undefined });
    }
    for (const r of rows) {
      await M('WorkOrder').updateOne({ _id: r.workOrder }, { $set: { plannedStart: r.plannedStart, plannedEnd: r.plannedEnd, planSequence: r.sequence ?? null, planWorkCenter: r.workCenter ?? null, plannedAt: now, plannedBy: actor?._id } });
    }
    const merged = new Map((lc.planning?.workOrders || []).map((p) => [S(p.workOrder), p.toObject?.() || p]));
    for (const r of rows) merged.set(S(r.workOrder), r);
    const planned = [...merged.values()].filter((p) => byId.has(S(p.workOrder)));
    const all = live.every((w) => planned.some((p) => S(p.workOrder) === S(w._id)));
    if (lc.productionHandover?.at && !lc.productionHandover.acknowledgedAt) Object.assign(lc.productionHandover, { acknowledgedBy: actor?._id, acknowledgedByName: nameOf(actor), acknowledgedAt: now, acknowledgeNote: 'Acknowledged by planning' });
    Object.assign(lc.planning, { status: all ? 'PLANNED' : 'NOT_PLANNED', by: actor?._id, byName: nameOf(actor), at: now });
    lc.planning.workOrders = planned;
    pushHistory(lc, 'PRODUCTION_PLANNING', `${rows.length} work order(s) planned${all ? ' — plan complete' : ` (${planned.length} of ${live.length})`}`, actor, note);
    await lc.save();
    await recordAudit({ action: 'UPDATE', module: 'production', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor,
      message: `Production plan: ${rows.map((r) => `${r.number} ${r.plannedStart.toISOString().slice(0, 10)} → ${r.plannedEnd.toISOString().slice(0, 10)}${r.sequence ? ` #${r.sequence}` : ''}`).join('; ')}` });
    return lc;
  });
}

/** One date window for explicitly selected, authorized pre-production work orders.
 * The existing individual planning endpoint is unchanged. All writes use normal authorization; internal aggregate counts are explicitly parent-plant bound. */
export async function planSharedProduction({soId,workOrderIds,plannedStart,plannedEnd,note,actor}) {
  if(!Array.isArray(workOrderIds)||!workOrderIds.length||workOrderIds.length>1000||workOrderIds.some(v=>typeof v!=='string'||!mongoose.isValidObjectId(v))||new Set(workOrderIds).size!==workOrderIds.length) throw badRequest('Choose distinct work orders to plan (maximum 1000).');
  if(!validDateRange(plannedStart,plannedEnd)) throw badRequest('Give valid start and end dates, with end on or after start.');
  const so=await loadOrder(soId);
  if(!so.plant) throw conflict('Sales order has no verified plant. Ask management to review its original plant.');
  return withOrderLock(so._id,async()=>{
    const result=await withTransaction(async session=>{
      const order=await M('SalesOrder').findOne({_id:so._id,plant:so.plant,deletedAt:null,status:{$nin:['CANCELLED','CLOSED']}}).session(session);
      if(!order||!order.confirmedAt) throw conflict('Only confirmed open sales orders can be planned.');
      const lc=await ensureLifecycle(order,{session});
      if (lc.enforced && !lc.productionHandover?.at) throw conflict('Production handover is required for this order.');
      const filter={salesOrder:order._id,plant:order.plant,status:LIVE_WO};
      const live=await M('WorkOrder').find(filter).select('number status productionStage actualStart producedQty plannedStart plannedEnd planSequence planWorkCenter').session(session).lean();
      const byId=new Map(live.map(w=>[S(w._id),w]));
      const chosen=workOrderIds.map(v=>byId.get(v));
      if(chosen.some(w=>!w||!eligibleForSharedPlan(w))) throw conflict('One or more work orders are no longer eligible or authorized. Refresh the order and try again.');
      const start=new Date(plannedStart),end=new Date(plannedEnd),now=new Date();
      const updated=await M('WorkOrder').updateMany({...filter,_id:{$in:chosen.map(w=>w._id)},productionStage:{$in:['ORDER_RECEIVED','ENGINEERING','READY_FOR_PRODUCTION','MATERIAL_CHECK','MATERIAL_SHORTAGE','MATERIAL_READY']},actualStart:null,$or:[{producedQty:{$lte:0}},{producedQty:null}]},{$set:{plannedStart:start,plannedEnd:end,plannedAt:now,plannedBy:actor?._id}},{session});
      if(updated.matchedCount!==chosen.length) throw conflict('Work order status changed during planning. No dates were saved.');
      const merged=new Map((lc.planning?.workOrders||[]).map(p=>[S(p.workOrder),p.toObject?.()||p]));
      for(const w of chosen) {
        const old=merged.get(S(w._id))||{};
        merged.set(S(w._id),{...old,workOrder:w._id,number:w.number,plannedStart:start,plannedEnd:end,sequence:w.planSequence??old.sequence,workCenter:w.planWorkCenter??old.workCenter});
      }
      // Never mark the entire order planned from a floor-filtered subset. These internal
      // counts are restricted to the already authorized SO and its explicit plant.
      // Only counts are used; no other floor's records or IDs are returned or modified.
      const total=await M('WorkOrder').countDocuments(filter).setOptions({skipShopfloorScope:true}).session(session);
      const datedIds=[...merged.values()].filter(p=>p.plannedStart&&p.plannedEnd).map(p=>p.workOrder);
      const dated=await M('WorkOrder').countDocuments({...filter,_id:{$in:datedIds},plannedStart:{$ne:null},plannedEnd:{$ne:null}}).setOptions({skipShopfloorScope:true}).session(session);
      const status=total>0&&total===dated?'PLANNED':'NOT_PLANNED';
      if(lc.productionHandover?.at&&!lc.productionHandover.acknowledgedAt) Object.assign(lc.productionHandover,{acknowledgedBy:actor?._id,acknowledgedByName:nameOf(actor),acknowledgedAt:now,acknowledgeNote:'Acknowledged by planning'});
      Object.assign(lc.planning,{status,by:actor?._id,byName:nameOf(actor),at:now});
      lc.planning.workOrders=[...merged.values()];
      pushHistory(lc,'PRODUCTION_PLANNING',`Shared planning window ${plannedStart} → ${plannedEnd} for ${chosen.length} work order(s)`,actor,note);
      await lc.save({session});
      return {updated:chosen.length,plannedStart,plannedEnd,status};
    });
    await recordAudit({action:'UPDATE',module:'production',entityType:'SalesOrder',entityId:so._id,entityNumber:so.number,actor,message:`Shared production plan: ${result.updated} WO(s), ${plannedStart} → ${plannedEnd}`});
    return result;
  });
}

export default {
  planSharedProduction,
  ensureLifecycle, pushHistory, tell, withOrderLock, orderDocuments, documentsLine,
  commercialReview, raiseClarification, sendClarification, recordClarificationResponse, closeClarification,
  onOrderConfirmed, handOverToDesign, acknowledgeDesignHandover, technicalReview,
  freezeEngineering, reopenEngineering, handOverToProduction, acknowledgeProductionHandover, planProduction,
};
