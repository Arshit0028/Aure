import mongoose from 'mongoose';
import { DocumentTransmittal, ITEM_STATUSES } from '../models/documentTransmittal.js';
import { BusinessDocument } from '../models/businessDocument.js';
import { nextNumber } from './numberSeries.js';
import { recordAudit } from './audit.js';
import { getPolicy } from './o2c/policy.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';

/**
 * Document exchange between Sales and Design, on order inquiries and sales orders.
 *
 * Sales sends Design the customer's documents (the enquiry, specification, PO…); Design sends Sales
 * its drawings, GTP and datasheets. The receiving department answers on each document: Accepted,
 * Not accepted (with what is wrong) or On hold (with why). Every answer is kept, and the latest
 * shows on the record's document list, so both departments see where each document stands at every
 * step. A document not accepted is corrected as a new version and sent again.
 *
 * A customer-approval round is a Design → Sales transmittal too; it is answered with the customer's
 * decision (services/designWork.js customerDecision → recordCustomerDecision), not by Sales itself.
 *
 * Sales and Design talk to each other here; neither reaches Production through it.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const isId = (v) => mongoose.isValidObjectId(S(v));
const nameOf = (u) => u?.name || u?.email || null;
const txt = (v, max = 1000) => (v == null ? '' : String(v).replace(/[\u0000-\u001f‪-‮]/g, ' ').trim().slice(0, max));
const has = (u, p) => Boolean(u?.permissionSet?.has?.(p));

export const SIDE_WORD = { SALES: 'Sales', DESIGN: 'Design' };
export const STATUS_WORD = { PENDING: 'pending', ACCEPTED: 'accepted', NOT_ACCEPTED: 'not accepted', ON_HOLD: 'on hold' };
export const PURPOSE_WORD = { INPUTS: 'Customer documents for design', FOR_REVIEW: 'For review', CUSTOMER_APPROVAL: "For the customer's approval", RELEASE: 'Released by Design' };
const ENTITIES = {
  OrderInquiry: { model: 'OrderInquiry', number: (d) => d.number, link: { SALES: (id) => `/sales/inquiries/${id}`, DESIGN: (id) => `/design/inquiries/${id}` } },
  SalesOrder: { model: 'SalesOrder', number: (d) => d.number, link: { SALES: (id) => `/sales/orders/${id}`, DESIGN: (id) => `/design/orders/${id}` } },
};

/* ------------------------------------------------------------------------ *
 * Who is on which side
 * ------------------------------------------------------------------------ */

const isManagement = (u) => has(u, 'approvals.approve') || has(u, 'admin.update');
export const onSalesSide = (u) => has(u, 'sales.create') || has(u, 'sales.update') || isManagement(u);
export const onDesignSide = (u) => has(u, 'design.update') || has(u, 'design.approve') || isManagement(u);

/** The record's design work (who is assigned), for the Design side's checks. */
async function designWorkOf(entityType, entityId) {
  if (entityType === 'OrderInquiry') return (await M('OrderInquiry').findById(entityId).select('design.engineer design.engineerName').lean())?.design || null;
  return (await M('OrderLifecycle').findOne({ salesOrder: entityId }).select('designWork.engineer designWork.engineerName').lean())?.designWork || null;
}

/** May this person act for `side` on this record? Design: the assigned engineer or the Head (as design work). */
async function assertSide(side, entityType, entityId, actor) {
  if (side === 'SALES') {
    if (!onSalesSide(actor)) throw forbidden('Sales sends and answers here (sales.create / sales.update).');
    return;
  }
  if (!onDesignSide(actor)) throw forbidden('Design sends and answers here (design.update).');
  const { canWork } = await import('./designWork.js');
  const r = canWork(await designWorkOf(entityType, entityId), actor);
  if (!r.ok && !isManagement(actor)) throw forbidden(r.reason);
}

/** The record, read through the caller's scopes (plant, division, own records): 404 when not theirs. */
async function loadRecord(entityType, entityId) {
  const cfg = ENTITIES[entityType];
  if (!cfg) throw badRequest('Documents are exchanged on order inquiries and sales orders.');
  if (!isId(entityId)) throw notFound('Record not found.');
  const doc = await M(cfg.model).findById(entityId).select('number owner status deletedAt').lean();
  if (!doc || doc.deletedAt) throw notFound(`That ${entityType === 'OrderInquiry' ? 'inquiry' : 'sales order'} was not found.`);
  return { cfg, doc };
}

/* ------------------------------------------------------------------------ *
 * Pure rules (tested)
 * ------------------------------------------------------------------------ */

/** Pure: an answer on one document — Not accepted and On hold say why. */
export function readAnswer(raw = {}) {
  const status = String(raw.status || '').toUpperCase();
  if (!['ACCEPTED', 'NOT_ACCEPTED', 'ON_HOLD'].includes(status)) throw badRequest('Answer each document Accepted, Not accepted or On hold.');
  const remark = txt(raw.remark, 1000);
  if (status !== 'ACCEPTED' && remark.length < 3) throw badRequest(status === 'NOT_ACCEPTED' ? 'Say what is wrong with the document (it goes back to the sender).' : 'Say why the document is on hold.');
  return { status, remark: remark || undefined };
}

/** Pure: why documents cannot be sent on a record in this state (null: they can). */
export function sendBlocker(entityType, status) {
  if (entityType === 'OrderInquiry' && status === 'DRAFT') return 'Send the inquiry to Design first — its documents go with it.';
  if (['LOST', 'CANCELLED'].includes(status)) return `This ${entityType === 'OrderInquiry' ? 'inquiry' : 'order'} is ${status.toLowerCase()} — nothing more is exchanged on it.`;
  return null;
}

/** Pure: a transmittal is open while a document is pending or on hold. */
export const transmittalStatus = (items = []) => (items.some((i) => ['PENDING', 'ON_HOLD'].includes(i.status)) ? 'OPEN' : 'CLOSED');

/** Pure: the customer's decision as the exchange's answer. */
export const answerOfDecision = (d) => ({ APPROVED: 'ACCEPTED', CHANGES_REQUESTED: 'NOT_ACCEPTED', ON_HOLD: 'ON_HOLD' }[d] || null);

/* ------------------------------------------------------------------------ *
 * Sending
 * ------------------------------------------------------------------------ */

async function tell(recipients, { title, body, link, severity = 'INFO', module, entityType, entityId, number }) {
  try {
    const { notify } = await import('./salesNotifications.js');
    await notify({ recipients: [].concat(recipients).filter(Boolean), type: 'DOCUMENT_EXCHANGE', title, body, severity, module, entityType, entityId, entityNumber: number, link });
  } catch { /* the exchange panel still shows it */ }
}

async function receivers(to, entityType, entityId, record) {
  if (to === 'SALES') return [record.owner];
  const work = await designWorkOf(entityType, entityId);
  if (work?.engineer) return [work.engineer];
  try {
    const { usersWithPermission } = await import('./salesNotifications.js');
    return (await usersWithPermission('design.approve')).map((u) => u._id);
  } catch { return []; }
}

/**
 * Sends documents of the record to the other department. `system` skips the side check: used when
 * the workflow itself sends (an inquiry sent to Design, an order handed over, a customer round).
 */
export async function send({ entityType, entityId, from, documentIds, note, purpose, round, actor, system = false }) {
  const side = String(from || '').toUpperCase();
  if (!['SALES', 'DESIGN'].includes(side)) throw badRequest('Say who sends: SALES or DESIGN.');
  const to = side === 'SALES' ? 'DESIGN' : 'SALES';
  const { cfg, doc: record } = await loadRecord(entityType, entityId);
  if (!system) {
    const blocked = sendBlocker(entityType, record.status);
    if (blocked) throw conflict(blocked);
    await assertSide(side, entityType, entityId, actor);
  }
  const ids = (Array.isArray(documentIds) ? documentIds : []).filter(isId).map(S);
  if (!ids.length) throw badRequest('Choose the documents to send.');
  const docs = await BusinessDocument.find({ _id: { $in: ids }, entityType, entityId: record._id, status: 'ACTIVE' })
    .select('docType title version file.name').lean();
  if (docs.length !== new Set(ids).size) throw badRequest("Send only this record's current documents (a replaced or voided one cannot be sent).");
  const p = purpose || (side === 'SALES' ? 'INPUTS' : 'FOR_REVIEW');
  const t = await DocumentTransmittal.create({
    number: await nextNumber('DocumentTransmittal'),
    entityType, entityId: record._id, entityNumber: cfg.number(record), from: side, to, purpose: p, round: round || undefined,
    note: txt(note, 2000) || undefined, sentBy: actor?._id, sentByName: nameOf(actor) || 'System', sentAt: new Date(),
    items: docs.map((d) => ({ doc: d._id, docType: d.docType, title: d.title, version: d.version || 1, fileName: d.file?.name, status: 'PENDING' })),
    status: 'OPEN',
  });
  await recordAudit({ action: 'CREATE', module: side === 'SALES' ? 'sales' : 'design', entityType, entityId: record._id, entityNumber: cfg.number(record), actor,
    message: `${t.number}: ${docs.length} document(s) sent ${SIDE_WORD[side]} → ${SIDE_WORD[to]} (${PURPOSE_WORD[p]}): ${docs.map((d) => `${d.title} v${d.version || 1}`).join(', ')}` }).catch(() => {});
  if (p !== 'CUSTOMER_APPROVAL') {
    await tell(await receivers(to, entityType, record._id, record), {
      title: `${cfg.number(record)}: ${docs.length} document(s) from ${SIDE_WORD[side]} to review`,
      body: `${nameOf(actor) || 'The workflow'} sent ${docs.map((d) => d.title).slice(0, 4).join(', ')}${docs.length > 4 ? '…' : ''}. Accept each, or mark it Not accepted or On hold with your remark.${note ? ` Note: ${txt(note, 200)}` : ''}`,
      link: cfg.link[to](record._id), module: to === 'SALES' ? 'sales' : 'design', entityType, entityId: record._id, number: cfg.number(record),
    });
  }
  return t.toObject();
}

/** The workflow sends what is on file — nothing when there is nothing (never fails the caller). */
export async function sendOnFile({ entityType, entityId, from, docTypes, note, purpose, actor }) {
  try {
    const q = { entityType, entityId, status: 'ACTIVE', ...(docTypes ? { docType: { $in: docTypes } } : {}) };
    const docs = await BusinessDocument.find(q).select('_id').lean();
    if (!docs.length) return null;
    return await send({ entityType, entityId, from, documentIds: docs.map((d) => d._id), note, purpose, actor, system: true });
  } catch (e) {
    console.warn(`[documentExchange] ${entityType} ${S(entityId)}: documents not sent automatically: ${e.message}`);
    return null;
  }
}

/* ------------------------------------------------------------------------ *
 * Answering
 * ------------------------------------------------------------------------ */

export async function review({ id, reviews, actor }) {
  if (!isId(id)) throw notFound('Transmittal not found.');
  const t = await DocumentTransmittal.findById(id);
  if (!t) throw notFound('Transmittal not found.');
  const { cfg, doc: record } = await loadRecord(t.entityType, t.entityId);
  if (t.purpose === 'CUSTOMER_APPROVAL') throw conflict("A customer-approval round is answered with the customer's decision (Design work › Record the customer's decision).");
  await assertSide(t.to, t.entityType, t.entityId, actor);
  const list = Array.isArray(reviews) ? reviews : [];
  if (!list.length) throw badRequest('Answer at least one document.');
  const active = new Set((await BusinessDocument.find({ _id: { $in: t.items.map((i) => i.doc) }, status: 'ACTIVE' }).select('_id').lean()).map((d) => S(d._id)));
  const now = new Date();
  const changed = [];
  for (const r of list) {
    const item = t.items.find((i) => S(i.doc) === S(r.doc) || S(i._id) === S(r.item));
    if (!item) throw badRequest('That document is not on this transmittal.');
    const a = readAnswer(r);
    if (!active.has(S(item.doc)) && a.status !== 'NOT_ACCEPTED') throw conflict(`"${item.title}" v${item.version} was replaced or voided after it was sent — answer the new version when it comes.`);
    if (item.status === a.status && (item.remark || '') === (a.remark || '')) continue;
    Object.assign(item, { status: a.status, remark: a.remark, reviewedBy: actor?._id, reviewedByName: nameOf(actor), reviewedAt: now });
    item.history.push({ status: a.status, remark: a.remark, by: actor?._id, byName: nameOf(actor), at: now });
    changed.push(`${item.title} v${item.version}: ${STATUS_WORD[a.status]}${a.remark ? ` (${a.remark})` : ''}`);
  }
  if (!changed.length) return t.toObject();
  t.status = transmittalStatus(t.items);
  await t.save();
  await recordAudit({ action: 'UPDATE', module: t.to === 'SALES' ? 'sales' : 'design', entityType: t.entityType, entityId: t.entityId, entityNumber: t.entityNumber, actor,
    message: `${t.number} answered by ${SIDE_WORD[t.to]}: ${changed.join('; ')}` }).catch(() => {});
  const bad = t.items.filter((i) => i.status === 'NOT_ACCEPTED');
  await tell([t.sentBy, ...(t.from === 'SALES' ? [record.owner] : [])].filter((x, i, a) => x && a.findIndex((y) => S(y) === S(x)) === i), {
    title: `${t.entityNumber}: ${SIDE_WORD[t.to]} answered ${t.number}`,
    body: changed.join(' · ').slice(0, 600) + (bad.length ? ' — correct the documents not accepted and send them again.' : ''),
    link: cfg.link[t.from](t.entityId), severity: bad.length ? 'WARNING' : 'INFO', module: t.from === 'SALES' ? 'sales' : 'design',
    entityType: t.entityType, entityId: t.entityId, number: t.entityNumber,
  });
  return t.toObject();
}

/** The customer's decision on a round, on its transmittal. No transmittal (rounds sent earlier): nothing. */
export async function recordCustomerDecision({ entityType, entityId, round, decision, comments, actor }) {
  const status = answerOfDecision(decision);
  if (!status) return null;
  const t = await DocumentTransmittal.findOne({ entityType, entityId, purpose: 'CUSTOMER_APPROVAL', round }).sort({ createdAt: -1 });
  if (!t) return null;
  const now = new Date();
  const remark = txt(comments, 1000) || (status === 'ACCEPTED' ? 'Accepted by the customer' : undefined);
  for (const item of t.items) {
    Object.assign(item, { status, remark, reviewedBy: actor?._id, reviewedByName: `${nameOf(actor)} (customer's decision)`, reviewedAt: now });
    item.history.push({ status, remark, by: actor?._id, byName: nameOf(actor), at: now });
  }
  t.status = transmittalStatus(t.items);
  await t.save();
  return t.toObject();
}

/* ------------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------------ */

function view(t, actor, activeIds) {
  return {
    _id: t._id, number: t.number, from: t.from, to: t.to, purpose: t.purpose, purposeLabel: PURPOSE_WORD[t.purpose], round: t.round || null,
    note: t.note || null, sentByName: t.sentByName, sentAt: t.sentAt, status: t.status, entityType: t.entityType, entityId: t.entityId, entityNumber: t.entityNumber,
    items: (t.items || []).map((i) => ({
      _id: i._id, doc: i.doc, docType: i.docType, title: i.title, version: i.version, fileName: i.fileName || null,
      status: i.status, remark: i.remark || null, reviewedByName: i.reviewedByName || null, reviewedAt: i.reviewedAt || null,
      replaced: activeIds ? !activeIds.has(S(i.doc)) : false,
      history: (i.history || []).map((h) => ({ status: h.status, remark: h.remark || null, byName: h.byName || null, at: h.at })),
    })),
    counts: Object.fromEntries(ITEM_STATUSES.map((s) => [s, (t.items || []).filter((i) => i.status === s).length])),
    can: actor ? { review: t.purpose !== 'CUSTOMER_APPROVAL' && (t.to === 'SALES' ? onSalesSide(actor) : onDesignSide(actor)) } : undefined,
  };
}

/** Every transmittal on the record, newest first, and each document's latest answer. */
export async function listFor({ entityType, entityId, actor }) {
  const { doc: record } = await loadRecord(entityType, entityId);
  const rows = await DocumentTransmittal.find({ entityType, entityId: record._id }).sort({ createdAt: -1 }).limit(200).lean();
  const docIds = [...new Set(rows.flatMap((t) => t.items.map((i) => S(i.doc))))];
  const activeIds = new Set((docIds.length ? await BusinessDocument.find({ _id: { $in: docIds }, status: 'ACTIVE' }).select('_id').lean() : []).map((d) => S(d._id)));
  const transmittals = rows.map((t) => view(t, actor, activeIds));
  const pending = { SALES: 0, DESIGN: 0 };
  for (const t of rows) if (t.purpose !== 'CUSTOMER_APPROVAL') pending[t.to] += t.items.filter((i) => ['PENDING', 'ON_HOLD'].includes(i.status) && activeIds.has(S(i.doc))).length;
  let sides = { sales: false, design: false };
  if (actor) {
    sides = { sales: onSalesSide(actor), design: false };
    if (onDesignSide(actor)) {
      const { canWork } = await import('./designWork.js');
      sides.design = isManagement(actor) || canWork(await designWorkOf(entityType, record._id), actor).ok;
    }
  }
  const blocked = sendBlocker(entityType, record.status);
  return { transmittals, latest: Object.fromEntries((await latestFor(entityType, record._id)).entries()), pending, sendBlocked: blocked, can: { sendAsSales: sides.sales && !blocked, sendAsDesign: sides.design && !blocked, answerAsSales: sides.sales, answerAsDesign: sides.design } };
}

/** docId → the latest exchange answer on it (for the document list badges). */
export async function latestFor(entityType, entityId) {
  const rows = await DocumentTransmittal.find({ entityType, entityId }).sort({ createdAt: 1 }).select('number from to purpose items.doc items.status items.remark items.reviewedAt items.reviewedByName sentAt').lean();
  const out = new Map();
  for (const t of rows) {
    for (const i of t.items) {
      out.set(S(i.doc), { number: t.number, from: t.from, to: t.to, purpose: t.purpose, status: i.status, remark: i.remark || null, at: i.reviewedAt || t.sentAt, byName: i.reviewedByName || null });
    }
  }
  return out;
}

/**
 * A department's inbox: transmittals waiting on it (state=pending), or everything it sent or
 * received (state=all). Only records the person may see; a design engineer kept to assigned work
 * sees the records assigned to them.
 */
export async function inbox({ side, state = 'pending', actor, q, limit = 200 }) {
  const me = String(side || '').toUpperCase();
  if (!['SALES', 'DESIGN'].includes(me)) throw badRequest('Say whose inbox: SALES or DESIGN.');
  if (!has(actor,me==='SALES'?'sales.read':'design.read')&&!isManagement(actor)) throw forbidden('This document inbox is outside your assigned permissions.');
  const f = {};
  if (state === 'pending') Object.assign(f, { to: me, status: 'OPEN', purpose: { $ne: 'CUSTOMER_APPROVAL' } });
  else if (state === 'sent') Object.assign(f, { from: me });
  else f.$or = [{ to: me }, { from: me }];
  if (q) f.entityNumber = new RegExp(String(q).slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const rows = await DocumentTransmittal.find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 200, 400)).lean();
  /* Keep the records this person may open (their own scopes decide). */
  const visible = new Set();
  for (const type of Object.keys(ENTITIES)) {
    const ids = [...new Set(rows.filter((t) => t.entityType === type).map((t) => S(t.entityId)))];
    if (ids.length) (await M(ENTITIES[type].model).find({ _id: { $in: ids } }).select('_id').lean()).forEach((d) => visible.add(`${type}:${S(d._id)}`));
  }
  let kept = rows.filter((t) => visible.has(`${t.entityType}:${S(t.entityId)}`));
  if (me === 'DESIGN') {
    const { isDesignHead } = await import('./designWork.js');
    const policy = await getPolicy();
    if (!isDesignHead(actor) && policy.engineersSeeAssignedOnly) {
      const inq = new Map((await M('OrderInquiry').find({ _id: { $in: kept.filter((t) => t.entityType === 'OrderInquiry').map((t) => t.entityId) } }).select('design.engineer').lean()).map((d) => [S(d._id), S(d.design?.engineer)]));
      const lcs = new Map((await M('OrderLifecycle').find({ salesOrder: { $in: kept.filter((t) => t.entityType === 'SalesOrder').map((t) => t.entityId) } }).select('salesOrder designWork.engineer').lean()).map((l) => [S(l.salesOrder), S(l.designWork?.engineer)]));
      kept = kept.filter((t) => (t.entityType === 'OrderInquiry' ? inq.get(S(t.entityId)) : lcs.get(S(t.entityId))) === S(actor?._id));
    }
  }
  const counts = { pending: kept.filter((t) => t.to === me && t.status === 'OPEN' && t.purpose !== 'CUSTOMER_APPROVAL').length };
  return {
    rows: kept.map((t) => ({ ...view(t, actor, null), link: ENTITIES[t.entityType].link[me](t.entityId) })),
    counts,
  };
}

export default { send, sendOnFile, review, recordCustomerDecision, listFor, latestFor, inbox, readAnswer, sendBlocker, transmittalStatus, answerOfDecision, onSalesSide, onDesignSide };
