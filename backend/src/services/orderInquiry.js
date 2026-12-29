import mongoose from 'mongoose';
import { OrderInquiry, INQUIRY_STATUSES } from '../models/orderInquiry.js';
import { OrderLifecycle } from '../models/orderLifecycle.js';
import { BusinessDocument } from '../models/businessDocument.js';
import { nextNumber } from './numberSeries.js';
import { recordAudit } from './audit.js';
import { withLock } from './locks.js';
import { withTransaction } from '../config/db.js';
import { getPolicy } from './o2c/policy.js';
import { workspaceShopfloors, shopfloorLabel, designLinesFor } from './shopfloors.js';
import dw from './designWork.js';
import { inquiryQuoteProblems } from './inquiryQuotationPolicy.js';
import {cleanTechnicalHeader,missingDesignHeader} from './designRequestHeader.js';
import { COORDINATION_TYPES, fingerprintOf, costingDecisionView, requestNext, responsibleSide, canCoordinate } from './inquiryCoordinationPolicy.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';

/**
 * Order inquiries — pre-sales work with Design before there is an order.
 *
 *   Sales     writes the customer's requirement, specification and attachments, sends it to Design
 *   Design    the Design Head assigns an engineer (designWork.js); the engineer settles each line's
 *             product and BOM (or why there is none), has each line costed (a costing request on
 *             Design's costing desk — the price and floor come back to the inquiry, never the cost),
 *             prepares the drawings / GTP and sends them to the customer through Sales, revising
 *             until approved
 *   Sales     records the customer's decision, then converts the approved inquiry into one sales
 *             order: customer, lines, approved prices with their costing references, the BOM per
 *             line, the documents (same stored files, approval kept) and the design history travel;
 *             nothing is typed again
 *
 * One inquiry, one order: the conversion is claimed atomically on the inquiry and the sales order
 * carries a unique `inquiry` reference, so a double click, a retry or two people at once give the
 * same order. The order then follows the existing order flow — PO review, confirmation, Design's
 * technical review, BOM and work-order costing, management's approval, freeze, handover.
 *
 * Management or an administrator may forward an inquiry straight to Production when Design is
 * unavailable: it is converted without the design steps (rates given by management), the reason is
 * kept, and the order goes to Production when it is confirmed.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const isId = (v) => mongoose.isValidObjectId(S(v));
const nameOf = (u) => u?.name || u?.email || null;
const txt = (v, max = 2000) => (v == null ? '' : String(v).replace(/[\u0000-\u001f‪-‮]/g, ' ').trim().slice(0, max));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const has = (u, p) => Boolean(u?.permissionSet?.has?.(p));

export const OPEN = ['DRAFT', 'WITH_DESIGN', 'IN_DESIGN', 'CUSTOMER_REVIEW', 'REVISION', 'APPROVED'];
const WITH_DESIGN = ['WITH_DESIGN', 'IN_DESIGN', 'CUSTOMER_REVIEW', 'REVISION', 'APPROVED'];
const CLOSED = ['CONVERTED', 'LOST', 'CANCELLED'];
const LINE_EDITABLE = ['DRAFT', 'REVISION'];
const STATUS_WORD = {
  DRAFT: 'a draft', WITH_DESIGN: 'with Design (to be assigned)', IN_DESIGN: 'in design', CUSTOMER_REVIEW: 'with the customer for approval',
  REVISION: 'being revised', APPROVED: 'approved', CONVERTED: 'converted', LOST: 'lost', CANCELLED: 'cancelled',
};
const COSTING_SENT = ['COSTED', 'ACCEPTED'];

const lockKey = (id) => `inq:${S(id)}`;
const withInquiryLock = (id, fn) => withLock(lockKey(id), fn, { busyMessage: 'This inquiry is being updated by someone else right now — refresh in a moment.' });

function dateOrNull(v, label) {
  if (v == null || v === '') return null;
  const d = new Date(`${String(v).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw badRequest(`${label} must be a date (YYYY-MM-DD).`);
  return d;
}
const log = (inq, actor, action, note) => inq.history.push({ at: new Date(), by: actor?._id, byName: nameOf(actor), action, note: note ? txt(note, 1000) : undefined });
const audit = (inq, actor, action, message) => recordAudit({ action, module: 'sales', entityType: 'OrderInquiry', entityId: inq._id, entityNumber: inq.number, actor, message }).catch(() => {});

async function tell(recipients, inq, { title, body, link, severity = 'INFO', module = 'sales' }) {
  try {
    const {announce}=await import('./notificationCentre.js');
    const roles=await M('Role').find({code:'DESIGN_COORDINATOR'}).select('_id').lean();
    const coordinators=await M('User').find({roles:{$in:roles.map(r=>r._id)},isActive:{$ne:false}}).select('_id').lean();
    if(inq.plant)await announce('OrderInquiry.statusChanged',{_id:inq._id,number:inq.number,plant:inq.plant,productLine:inq.productLine,notificationTitle:title,notificationBody:body,notificationLink:link||`/sales/inquiries/${inq._id}`,notificationRecipients:[...new Set([...recipients.filter(Boolean).map(S),...coordinators.map(u=>S(u._id))])]},{module,severity});
  } catch { /* the lists still show it */ }
}
async function tellPermission(permission, inq, opts) {
  try {
    const { usersWithPermission } = await import('./salesNotifications.js');
    await tell((await usersWithPermission(permission)).map((u) => u._id), inq, opts);
  } catch { /* the desk still shows it */ }
}

async function load(id) {
  if (!isId(id)) throw notFound('Order inquiry not found.');
  const inq = await OrderInquiry.findById(id);
  if (!inq || inq.deletedAt) throw notFound('Order inquiry not found.');
  return inq;
}

/* ------------------------------------------------------------------------ *
 * Sales: write, send, close
 * ------------------------------------------------------------------------ */

async function productOf(id) {
  if (!id) return null;
  if (!isId(id)) throw badRequest('That product is not valid.');
  const p = await M('Item').findById(id).select('sku name isProduct isActive productStatus category specSheet uom').populate('uom', 'code').lean();
  if (!p || !p.isProduct) throw badRequest('That item is not in the Product Master.');
  if (p.isActive === false || ['DISCONTINUED', 'OBSOLETE'].includes(p.productStatus)) throw badRequest(`${p.sku} is ${p.isActive === false ? 'deactivated' : String(p.productStatus).toLowerCase()} on the Product Master — choose a current product.`);
  return p;
}

/** A product a line already carries: still on the master (it may have been retired since it was chosen). */
async function keptProduct(id) {
  if (!isId(id)) throw badRequest('That product is not valid.');
  const p = await M('Item').findById(id).select('sku name isProduct category specSheet uom').populate('uom', 'code').lean();
  if (!p || !p.isProduct) throw badRequest('A line points at a product that is no longer in the Product Master — choose the product again.');
  return p;
}

/** The lines as Sales sends them: a Product Master product and the quantity, a description and specification beside it. */
async function readLines(given = [], existing = []) {
  if (!Array.isArray(given)) throw badRequest('Send the lines as a list.');
  if (given.length > 100) throw badRequest('An inquiry takes at most 100 lines.');
  const byId = new Map(existing.map((l) => [S(l._id), l]));
  const out = [];
  for (const [i, g] of given.entries()) {
    const prior = g?._id && byId.get(S(g._id));
    /* Product Master only (round 67): every line is a product chosen from the master — nothing typed in. An
       unchanged line keeps the product it already has, so a product retired since does not block other edits. */
    if (!g?.product) throw badRequest(`Line ${i + 1}: choose the product from the Product Master — a line cannot be typed in.`);
    const product = prior && S(prior.product) === S(g.product) ? await keptProduct(g.product) : await productOf(g.product);
    const description = txt(g?.description, 300) || product?.name || '';
    const quantity = Number(g?.quantity);
    if (!(quantity > 0) || quantity > 1e7) throw badRequest(`Line ${i + 1}: enter the quantity.`);
    const base = prior ? (prior.toObject ? prior.toObject() : { ...prior }) : {};
    const row = {
      ...base,
      product: product?._id || undefined, productCode: product?.sku || undefined,
      description, quantity, uom: txt(g?.uom, 20) || product?.uom?.code || base.uom || 'NOS',
      specification: txt(g?.specification, 4000) || undefined,
    };
    /* A line whose product or quantity changed is costed again; its old costing no longer stands. */
    if (prior && (S(prior.product) !== S(row.product) || Number(prior.quantity) !== quantity)) {
      for (const k of ['costingRequest', 'costingNumber', 'costingStatus', 'approvedPrice', 'minimumPrice', 'costingApprovedAt', 'costingVersion', 'costingBom']) row[k] = undefined;
      if (S(prior.product) !== S(row.product)) for (const k of ['bom', 'bomCode', 'bomVersion', 'noBomReason']) row[k] = undefined;
    }
    out.push(row);
  }
  return out;
}

async function headerFrom(body = {}, current = {}) {
  const out = {};
  if (body.title !== undefined) {
    out.title = txt(body.title, 200);
    if (out.title.length < 3) throw badRequest('Give the inquiry a title (what the customer is asking for).');
  }
  if (body.customer !== undefined) {
    if (body.customer) {
      if (!isId(body.customer)) throw badRequest('That customer is not valid.');
      const c = await M('Customer').findById(body.customer).select('name').lean();
      if (!c) throw badRequest('That customer was not found.');
      out.customer = c._id; out.customerName = c.name;
    } else out.customer = undefined;
  }
  if (body.customerName !== undefined && !out.customer && !current.customer) out.customerName = txt(body.customerName, 200) || undefined;
  if (body.lead !== undefined) {
    if (body.lead) {
      if (!isId(body.lead)) throw badRequest('That lead is not valid.');
      const lead = await M('Lead').findById(body.lead).select('companyName customerName contactName name phone mobile customer').lean();
      if (!lead) throw badRequest('That lead was not found.');
      out.lead = lead._id;
      if (!out.customerName && !current.customerName && !out.customer) out.customerName = lead.companyName || lead.customerName || lead.name || undefined;
      if (!out.customer && !current.customer && lead.customer) {
        const c = await M('Customer').findById(lead.customer).select('name').lean();
        if (c) { out.customer = c._id; out.customerName = c.name; }
      }
    } else out.lead = undefined;
  }
  for (const [k, max] of [['contactName', 120], ['contactPhone', 40], ['requirements', 6000], ['specifications', 6000]]) {
    if (body[k] !== undefined) out[k] = txt(body[k], max) || undefined;
  }
  if(body.technicalHeader!==undefined)out.technicalHeader=cleanTechnicalHeader(body.technicalHeader);
  if (body.requiredBy !== undefined) out.requiredBy = dateOrNull(body.requiredBy, '"Required by"') || undefined;
  if (body.priority !== undefined) {
    const p = String(body.priority || 'NORMAL').toUpperCase();
    if (!['NORMAL', 'HIGH', 'URGENT'].includes(p)) throw badRequest('Priority is NORMAL, HIGH or URGENT.');
    out.priority = p;
  }
  if (body.productLine !== undefined) {
    const k = String(body.productLine || '').toUpperCase();
    const choices = (await workspaceShopfloors()).map(f=>f.key);
    if (k && k !== current.productLine && !choices.includes(k)) throw badRequest(`Product line must be one of ${choices.join(', ')}.`);
    out.productLine = k || undefined;
  }
  if (body.division !== undefined && body.division) {
    const code = String(body.division).trim().toUpperCase();
    const known = await mongoose.connection.db.collection('divisions').findOne({ code, active: { $ne: false } });
    if (!known) throw badRequest(`Unknown division ${code}.`);
    out.division = code;
  }
  return out;
}

async function settleLine(inq) {
  const ids = (inq.lines || []).map((l) => l.product).filter(Boolean);
  if (!ids.length) return;
  const { shopfloorOf, shopfloorPlantIds } = await import('./shopfloors.js');
  const p = await M('Item').findById(ids[0]).select('plant category subCategory specSheet').lean();
  if (p) inq.productLine = shopfloorOf(p,await shopfloorPlantIds()).key;
}

export async function inquiriesForLead({leadId,actor}){
  if(!isId(leadId))throw notFound('Lead not found.');
  const lead=await M('Lead').findById(leadId).select('number title companyName contactName phone mobile customer owner plant').populate('customer','name').lean();
  if(!lead)throw notFound('Lead not found.');
  const rows=await OrderInquiry.find({lead:lead._id,deletedAt:null}).select('number title status').sort({createdAt:-1}).lean();
  return {lead,rows};
}
export async function createInquiry({body={},actor}){
  if(!body.lead)return createInquiryRecord({body,actor});
  return withLock('design-inquiry:lead:'+S(body.lead),async()=>{
    const {lead,rows}=await inquiriesForLead({leadId:body.lead,actor});
    const {withoutOwnerScope}=await import('../tenancy/ownerScope.js');
    const exists=await withoutOwnerScope(()=>OrderInquiry.exists({lead:lead._id,deletedAt:null}));
    if(exists){
      if(rows.length===1)return rows[0];
      throw conflict('A Design inquiry already exists for this lead. Open its existing records; ask the coordinator if access is restricted.');
    }
    if(body.customer&&lead.customer&&S(body.customer)!==S(lead.customer))throw badRequest('The inquiry customer must match its lead.');
    return createInquiryRecord({body:{...body,lead:lead._id,...(lead.customer?{customer:lead.customer._id||lead.customer}:{}),customerName:lead.customer?.name||lead.companyName||body.customerName,contactName:body.contactName||lead.contactName,contactPhone:body.contactPhone||lead.phone||lead.mobile},actor});
  },{ttlMs:120000});
}
async function createInquiryRecord({ body = {}, actor }) {
  const head = await headerFrom({ ...body, title: body.title ?? '' });
  const lines = await readLines(body.lines || []);
  const inq = new OrderInquiry({
    ...head, lines, number: await nextNumber('OrderInquiry'), status: 'DRAFT',
    owner: actor?._id, ownerName: nameOf(actor), createdBy: actor?._id,
  });
  await settleLine(inq);
  log(inq, actor, 'CREATED', `${lines.length} line(s)`);
  await inq.save();
  await audit(inq, actor, 'CREATE', `Order inquiry ${inq.number} created: ${inq.title}${inq.customerName ? ` for ${inq.customerName}` : ''}`);
  if (body.sendToDesign === true) return sendToDesign({ id: inq._id, note: body.note, actor });
  return inq.toObject();
}

export async function updateInquiry({ id, body = {}, actor }) {
  return withInquiryLock(id, async () => {
    const inq = await load(id);
    if (CLOSED.includes(inq.status)) throw conflict(`${inq.number} is ${STATUS_WORD[inq.status]} — it can no longer change.`);
    if(body.lead!==undefined&&S(body.lead)!==S(inq.lead))throw conflict('The source lead cannot be changed after an inquiry is created.');
    const head = await headerFrom(body, inq);
    if (body.lines !== undefined) {
      if (!LINE_EDITABLE.includes(inq.status)) throw conflict(`${inq.number} is ${STATUS_WORD[inq.status]} — its lines change while it is a draft, or when the customer asked for changes.`);
      inq.lines = await readLines(body.lines, inq.lines);
    }
    const changed = Object.keys(head).filter((k) => S(inq[k] ?? '') !== S(head[k] ?? ''));
    Object.assign(inq, head);
    await settleLine(inq);
    if (changed.length || body.lines !== undefined) log(inq, actor, 'UPDATED', [changed.join(', '), body.lines !== undefined ? 'lines' : ''].filter(Boolean).join(', '));
    await inq.save();
    if (inq.status !== 'DRAFT' && (changed.includes('requirements') || changed.includes('specifications') || body.lines !== undefined)) {
      await tell([inq.design?.engineer], inq, { title: `${inq.number}: Sales updated the requirement`, body: `${nameOf(actor)} changed ${[...changed, body.lines !== undefined ? 'lines' : ''].filter(Boolean).join(', ')}.`, link: `/design/inquiries/${inq._id}`, module: 'design' });
    }
    return inq.toObject();
  });
}

export async function sendToDesign({ id, note, actor }) {
  return withInquiryLock(id, async () => {
    const inq = await load(id);
    if (inq.status !== 'DRAFT') throw conflict(`${inq.number} is ${STATUS_WORD[inq.status]} — it was sent to Design on ${inq.sentToDesignAt ? new Date(inq.sentToDesignAt).toISOString().slice(0, 10) : '—'}.`);
    const missing = missingDesignHeader(inq);
    if (!inq.lines?.length) missing.push('at least one line (what and how many)');
    if (!inq.customer && !inq.customerName) missing.push('the customer');
    const docs = await BusinessDocument.countDocuments({ entityType: 'OrderInquiry', entityId: inq._id, status: 'ACTIVE' });
    if (!txt(inq.requirements) && !txt(inq.specifications) && !docs) missing.push('the requirement or specification (typed, or attached)');
    if (!inq.productLine) missing.push('the product line (Transformer, LT, HT, …) so the Design Head can route it');
    if (missing.length) throw badRequest(`Before Design can work on ${inq.number}, add ${missing.join('; ')}.`);
    const now = new Date();
    inq.designRequestNumber ||= await nextNumber('DesignRequest');
    Object.assign(inq, { status: 'WITH_DESIGN', sentToDesignAt: now, sentToDesignBy: actor?._id, sentToDesignByName: nameOf(actor) });
    log(inq, actor, 'SENT_TO_DESIGN', `With ${docs} document(s)${note ? ` — ${txt(note, 300)}` : ''}`);
    await inq.save();
    await audit(inq, actor, 'UPDATE', `Sent to Design (${shopfloorLabel(inq.productLine)}) with ${docs} document(s)`);
    /* What is on file goes to Design on the document exchange, for Design to accept. */
    const { sendOnFile } = await import('./documentExchange.js');
    await sendOnFile({ entityType: 'OrderInquiry', entityId: inq._id, from: 'SALES', purpose: 'INPUTS', note: note || 'Sent with the inquiry', actor });
    await tellPermission('design.approve', inq, { title: `New inquiry for Design: ${inq.number}`, body: `${inq.title}${inq.customerName ? ` — ${inq.customerName}` : ''} (${shopfloorLabel(inq.productLine)}). Assign an engineer.${note ? ` ${txt(note, 200)}` : ''}`, link: `/design/inquiries/${inq._id}`, module: 'design', severity: inq.priority === 'URGENT' ? 'WARNING' : 'INFO' });
    return inq.toObject();
  });
}

export async function closeInquiry({ id, mode, reason, actor }) {
  const to = String(mode || '').toUpperCase();
  if (!['LOST', 'CANCELLED'].includes(to)) throw badRequest('Close an inquiry as LOST or CANCELLED.');
  const why = txt(reason, 500);
  if (why.length < 5) throw badRequest(`Say why the inquiry is ${to === 'LOST' ? 'lost' : 'cancelled'} (at least 5 characters).`);
  return withInquiryLock(id, async () => {
    const inq = await load(id);
    if (CLOSED.includes(inq.status)) throw conflict(`${inq.number} is already ${STATUS_WORD[inq.status]}.`);
    if (inq.converting) throw conflict(`${inq.number} is being converted into an order right now.`);
    inq.status = to; inq.closedReason = why;
    log(inq, actor, to, why);
    await inq.save();
    /* Costing not yet sent for it is no longer needed: the desk is not left working on it. */
    const ids = (inq.lines || []).map((l) => l.costingRequest).filter(Boolean);
    if (ids.length) {
      const { withoutOwnerScope } = await import('../tenancy/ownerScope.js');
      await withoutOwnerScope(() => M('CostingRequest').updateMany(
        { _id: { $in: ids }, status: { $in: ['SUBMITTED', 'IN_PROGRESS', 'REVISION_REQUESTED'] } },
        { $set: { status: 'CANCELLED', closedReason: `Inquiry ${inq.number} ${to.toLowerCase()}: ${why}` }, $push: { history: { at: new Date(), by: actor?._id, byName: nameOf(actor), action: 'CANCELLED', text: `Inquiry ${inq.number} ${to.toLowerCase()}` } } },
      ));
    }
    await audit(inq, actor, to === 'LOST' ? 'UPDATE' : 'CANCEL', `Inquiry ${to.toLowerCase()}: ${why}`);
    if (inq.design?.engineer) await tell([inq.design.engineer], inq, { title: `${inq.number} ${to === 'LOST' ? 'lost' : 'cancelled'}`, body: why, link: `/design/inquiries/${inq._id}`, module: 'design' });
    return inq.toObject();
  });
}

/* ------------------------------------------------------------------------ *
 * Design: lines, BOM, costing
 * ------------------------------------------------------------------------ */

export async function setLineDesign({ id, lineId, body = {}, actor }) {
  return withInquiryLock(id, async () => {
    const inq = await load(id);
    if (!WITH_DESIGN.includes(inq.status)) throw conflict(`${inq.number} is ${STATUS_WORD[inq.status]} — Design settles its lines while it is with Design.`);
    dw.assertCanWork(inq.design, actor);
    const line = inq.lines.id(lineId);
    if (!line) throw notFound('That line is not on this inquiry.');
    const notes = [];
    if (body.product !== undefined) {
      const p = await productOf(body.product || null);
      if (!p) throw badRequest('Choose the Product Master product for this line.');
      if (S(p._id) !== S(line.product)) {
        Object.assign(line, { product: p._id, productCode: p.sku, bom: undefined, bomCode: undefined, bomVersion: undefined });
        for (const k of ['costingRequest', 'costingNumber', 'costingStatus', 'approvedPrice', 'minimumPrice', 'costingApprovedAt', 'costingVersion', 'costingBom']) line[k] = undefined;
        notes.push(`product ${p.sku}`);
      }
    }
    if (body.bom !== undefined) {
      if (body.bom) {
        if (!line.product) throw badRequest('Choose the product first — a BOM belongs to a product.');
        if (!isId(body.bom)) throw badRequest('That BOM is not valid.');
        const bom = await M('Bom').findById(body.bom).select('item code number version status').lean();
        if (!bom) throw badRequest('That BOM was not found.');
        if (S(bom.item) !== S(line.product)) throw conflict(`BOM ${bom.code} is for a different product.`);
        if (['OBSOLETE', 'CANCELLED', 'REJECTED'].includes(bom.status)) throw conflict(`BOM ${bom.code} v${bom.version} is ${bom.status.toLowerCase()} — choose the current revision.`);
        Object.assign(line, { bom: bom._id, bomCode: bom.number || bom.code, bomVersion: bom.version, noBomReason: undefined });
        notes.push(`BOM ${bom.number || bom.code} v${bom.version}`);
      } else {
        const why = txt(body.noBomReason, 300);
        if (why.length < 5) throw badRequest('Say why this line has no BOM (bought out, service, …) — at least 5 characters.');
        Object.assign(line, { bom: undefined, bomCode: undefined, bomVersion: undefined, noBomReason: why });
        notes.push(`no BOM: ${why}`);
      }
    } else if (body.noBomReason !== undefined && !line.bom) {
      const why = txt(body.noBomReason, 300);
      if (why.length < 5) throw badRequest('Say why this line has no BOM (bought out, service, …) — at least 5 characters.');
      line.noBomReason = why; notes.push(`no BOM: ${why}`);
    }
    if (!notes.length) return inq.toObject();
    await settleLine(inq);
    if (!inq.design.startedAt) inq.design.startedAt = new Date();
    log(inq, actor, 'LINE_DESIGN', `${line.description}: ${notes.join('; ')}`);
    await inq.save();
    await audit(inq, actor, 'UPDATE', `Line "${line.description}": ${notes.join('; ')}`);
    return inq.toObject();
  });
}

/** One costing request per line on Design's costing desk; a line already being costed is left alone. */
export async function requestCosting({ id, lineIds, note, actor }) {
  return withInquiryLock(id, async () => {
    const inq = await load(id);
    if (!WITH_DESIGN.includes(inq.status)) throw conflict(`${inq.number} is ${STATUS_WORD[inq.status]}.`);
    dw.assertCanWork(inq.design, actor);
    await syncCosting(inq);
    const wanted = Array.isArray(lineIds) && lineIds.length ? new Set(lineIds.map(S)) : null;
    const { createRequest } = await import('./costingRequests.js');
    const { withoutOwnerScope } = await import('../tenancy/ownerScope.js');
    const made = []; const skipped = [];
    const noProduct = inq.lines.filter((l) => (!wanted || wanted.has(S(l._id))) && !l.product && !(l.costingRequest && !['REJECTED', 'CANCELLED'].includes(l.costingStatus)));
    if (noProduct.length) throw badRequest(`Choose the Product Master product first for: ${noProduct.map((l) => l.description).join('; ')} — costing is for a Product Master product.`);
    for (const line of inq.lines) {
      if (wanted && !wanted.has(S(line._id))) continue;
      if (line.costingRequest && !['REJECTED', 'CANCELLED'].includes(line.costingStatus)) { skipped.push(`${line.description} (${line.costingNumber})`); continue; }
      const requiredBy = inq.requiredBy && new Date(inq.requiredBy) > new Date() ? new Date(inq.requiredBy).toISOString().slice(0, 10) : undefined;
      const req = await createRequest({
        actor,
        body: {
          product: line.product || undefined, productName: line.description, specifications: line.specification || inq.specifications || undefined,
          quantity: line.quantity, uom: line.uom, customer: inq.customer || undefined, lead: inq.lead || undefined, requiredBy,
          priority: inq.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
          notes: `For order inquiry ${inq.number}${line.bomCode ? ` — BOM ${line.bomCode} v${line.bomVersion}` : ''}${note ? ` — ${txt(note, 300)}` : ''}`,
        },
      });
      await withoutOwnerScope(() => M('CostingRequest').updateOne({ _id: req._id }, { $set: { inquiry: inq._id, inquiryLine: line._id }, $addToSet: { sharedWith: { $each: [inq.owner].filter(Boolean) } } }));
      Object.assign(line, { costingRequest: req._id, costingNumber: req.number, costingStatus: req.status, approvedPrice: undefined, minimumPrice: undefined, costingApprovedAt: undefined, costingVersion: undefined, costingBom: undefined });
      made.push(`${line.description} (${req.number})`);
    }
    if (!made.length && !skipped.length) throw badRequest('Choose the lines to cost.');
    if (made.length) {
      log(inq, actor, 'COSTING_REQUESTED', made.join('; '));
      await inq.save();
      await audit(inq, actor, 'UPDATE', `Costing requested: ${made.join('; ')}`);
    }
    return { inquiry: inq.toObject(), requested: made, alreadyCosting: skipped };
  });
}

/**
 * Reads each line's costing request: the price and floor of the version costing sent, never the cost.
 * Marks the inquiry modified when something changed (the caller saves).
 */
export async function syncCosting(inq) {
  const ids = (inq.lines || []).map((l) => l.costingRequest).filter(Boolean);
  if (!ids.length) return false;
  const { withoutOwnerScope } = await import('../tenancy/ownerScope.js');
  const reqs = new Map((await withoutOwnerScope(() => M('CostingRequest').find({ _id: { $in: ids } }).select('number status sentVersion sentAt versions.version versions.unitPrice versions.minimumPrice versions.sentAt versions.sent versions.bom').lean())).map((r) => [S(r._id), r]));
  let changed = false;
  for (const line of inq.lines) {
    if (!line.costingRequest) continue;
    const r = reqs.get(S(line.costingRequest));
    const next = { costingStatus: r?.status || 'MISSING', approvedPrice: undefined, minimumPrice: undefined, costingApprovedAt: undefined, costingVersion: undefined, costingBom: undefined };
    if (r && COSTING_SENT.includes(r.status)) {
      const v = (r.versions || []).find((x) => x.version === r.sentVersion && x.sent);
      if (v) Object.assign(next, { approvedPrice: r2(v.unitPrice), minimumPrice: r2(v.minimumPrice), costingApprovedAt: v.sentAt || r.sentAt, costingVersion: v.version, costingBom: v.bom || undefined });
    }
    for (const [k, val] of Object.entries(next)) {
      if (S(line[k] ?? '') !== S(val ?? '')) { line[k] = val; changed = true; }
    }
  }
  return changed;
}

/* ------------------------------------------------------------------------ *
 * Conversion
 * ------------------------------------------------------------------------ */

/**
 * Pure: what stands between the inquiry and its sales order. `direct` (management forwarding it to
 * Production) needs only a customer and a product on every line. Tested.
 */
export function readiness(inq, { approvalBlocker = null, bomStatus = new Map(), direct = false } = {}) {
  const out = [];
  if (CLOSED.includes(inq.status)) return [{ code: 'CLOSED', message: `${inq.number} is ${STATUS_WORD[inq.status]}.` }];
  if (!direct && inq.status !== 'APPROVED') out.push({ code: 'NOT_APPROVED', message: `${inq.number} is ${STATUS_WORD[inq.status]} — it is converted once the customer approved the design.` });
  if (!inq.customer) out.push({ code: 'NO_CUSTOMER', message: 'Choose the customer from the Customer Master (the order needs one).' });
  if (!inq.lines?.length) out.push({ code: 'NO_LINES', message: 'The inquiry has no lines.' });
  for (const l of inq.lines || []) {
    const name = `"${l.description}"`;
    if (!l.product) { out.push({ code: 'NO_PRODUCT', line: l._id, message: `${name}: Design has not chosen the Product Master product yet.` }); continue; }
    if (direct) continue;
    if (!l.bom && !l.noBomReason) out.push({ code: 'NO_BOM', line: l._id, message: `${name}: no BOM yet (or Design's reason why there is none).` });
    if (l.bom && bomStatus.get(S(l.bom)) && bomStatus.get(S(l.bom)) !== 'APPROVED') out.push({ code: 'BOM_NOT_APPROVED', line: l._id, message: `${name}: BOM ${l.bomCode} v${l.bomVersion} is ${String(bomStatus.get(S(l.bom))).toLowerCase().replace('_', ' ')} — it is approved before the order.` });
    if (l.approvedPrice == null) out.push({ code: 'NO_PRICE', line: l._id, message: `${name}: no approved price yet${l.costingNumber ? ` (${l.costingNumber} is ${String(l.costingStatus || '').toLowerCase().replace('_', ' ')})` : ' — Design has it costed'}.` });
    else if (l.bom && l.costingBom && S(l.bom) !== S(l.costingBom)) out.push({ code: 'COSTED_ON_OTHER_BOM', line: l._id, message: `${name}: costed on another BOM than the line's ${l.bomCode} v${l.bomVersion} — have it costed again.` });
  }
  if (!direct && approvalBlocker) out.push({ code: approvalBlocker.code, message: approvalBlocker.message });
  return out;
}

async function readinessOf(inq, { direct = false } = {}) {
  const t = { kind: 'inquiry', work: inq.design, number: inq.number, entityType: 'OrderInquiry', entityId: inq._id };
  const { blocker } = await dw.approvalState(t);
  const bomIds = (inq.lines || []).map((l) => l.bom).filter(Boolean);
  const bomStatus = new Map(bomIds.length ? (await M('Bom').find({ _id: { $in: bomIds } }).select('status').lean()).map((b) => [S(b._id), b.status]) : []);
  return readiness(inq, { approvalBlocker: blocker, bomStatus, direct });
}

/** Pure: the order lines and the price check against the costing floor. Tested. */
export function orderLines(inq, given = [], { direct = false } = {}) {
  const byLine = new Map((Array.isArray(given) ? given : []).map((g) => [S(g.lineId), g]));
  const problems = [];
  const lines = (inq.lines || []).map((l) => {
    const g = byLine.get(S(l._id)) || {};
    const rate = g.rate === undefined || g.rate === '' || g.rate == null ? l.approvedPrice : Number(g.rate);
    const disc = g.discountPercent == null || g.discountPercent === '' ? 0 : Number(g.discountPercent);
    if (!(Number(rate) > 0)) problems.push(`"${l.description}": give the rate${direct ? '' : ' (no approved price came back from costing)'}.`);
    if (!(disc >= 0 && disc <= 100)) problems.push(`"${l.description}": the discount is a percentage from 0 to 100.`);
    const net = r2(Number(rate) * (1 - disc / 100));
    if (l.minimumPrice != null && net < Number(l.minimumPrice)) problems.push(`"${l.description}": ₹${net} is below the floor of ₹${l.minimumPrice} costing set — ask Design to revise the costing.`);
    return {
      item: l.product, quantity: l.quantity, rate: r2(rate), discountPercent: disc || undefined,
      description: l.description, specifications: l.specification || undefined,
      costingRequest: l.approvedPrice != null && COSTING_SENT.includes(l.costingStatus) ? l.costingRequest : undefined,
      inquiryLine: l._id, bom: l.bom || undefined, bomVersion: l.bomVersion || undefined,
    };
  });
  return { lines, problems };
}

/** Moves the inquiry's documents onto its order (same stored files, approvals kept). Idempotent. */
async function carryDocuments(inq, order, actor) {
  const docs = await BusinessDocument.find({ entityType: 'OrderInquiry', entityId: inq._id, status: 'ACTIVE' }).select('_id title').lean();
  const { carryForward } = await import('./documents/businessDocuments.js');
  let carried = 0; const failed = [];
  for (const d of docs) {
    try {
      const out = await carryForward({ entityType: 'SalesOrder', entityId: order._id, sourceId: d._id, actor, from: 'OrderInquiry' });
      if (!out?.alreadyThere) carried += 1;
    } catch (e) { failed.push(`${d.title}: ${e.message}`); }
  }
  return { carried, total: docs.length, failed };
}

/** The order's lifecycle starts with the inquiry's design work: the engineer, the rounds, the approval. */
async function importDesignWork(inq, order, actor, { direct, reason } = {}) {
  const { ensureLifecycle } = await import('./o2c/lifecycle.js');
  const lc = await ensureLifecycle(order);
  const w = inq.design || {};
  const approved = (w.rounds || []).filter((r) => r.decision === 'APPROVED').at(-1);
  const dwk = lc.designWork;
  if (dwk.fromInquiry?.inquiry) return lc;
  for (const k of ['receivedAt', 'receivedBy', 'receivedByName', 'engineer', 'engineerName', 'assignedBy', 'assignedByName', 'assignedAt', 'dueDate', 'assignmentNote', 'startedAt', 'approvalStatus']) {
    if (w[k] != null) dwk[k] = w[k];
  }
  dwk.assignments = (w.assignments || []).map((a) => (a.toObject ? a.toObject() : a));
  const carried = await BusinessDocument.find({ entityType: 'SalesOrder', entityId: order._id, 'carriedFrom.entityType': 'OrderInquiry' }).select('_id carriedFrom.doc').lean();
  const mapped = new Map(carried.map(d => [S(d.carriedFrom.doc), d._id]));
  dwk.rounds = (w.rounds || []).map(r => { const copy = r.toObject ? r.toObject() : r; return { ...copy, documents: (copy.documents || []).map(d => ({ ...d, doc: mapped.get(S(d.doc)) || d.doc })) }; });
  if (w.waived?.at) dwk.waived = w.waived.toObject ? w.waived.toObject() : w.waived;
  dwk.fromInquiry = { inquiry: inq._id, number: inq.number, approvedRound: approved?.round || undefined };
  if (direct) lc.directForward = { at: new Date(), by: actor?._id, byName: nameOf(actor), reason, documents: undefined };
  lc.history.push({ code: 'O2C-000', event: `From order inquiry ${inq.number}${approved ? ` — drawings approved by the customer in round ${approved.round}` : ''}${direct ? ' — forwarded by management straight to Production on confirmation' : ''}`, note: direct ? reason : undefined, by: actor?._id, byName: nameOf(actor), at: new Date() });
  await lc.save();
  return lc;
}

export async function createInquiryQuotation({ id, actor }) {
  assertSalesWriter(actor);
  return withInquiryLock(id, async () => {
    const inq = await load(id);
    const query = { inquirySource: inq._id, isLatestRevision: { $ne: false }, deletedAt: null };
    const existing = await M('Quotation').findOne(query).select('number status').lean();
    if (existing) return { quotation: existing, created: false };
    assertOpenInquiry(inq);
    if (inq.converting) throw conflict('Inquiry conversion is in progress.');
    if (await syncCosting(inq)) await inq.save();
    const fingerprint = fingerprintOf(inq.lines);
    if (!inq.customer || !fingerprint || costingDecisionView(inq.lines, inq.costingDecisions || []).status !== 'ACCEPTED') throw conflict('Choose a Customer Master record and record acceptance of current costing first.');
    const { lines, problems } = orderLines(inq);
    if (problems.length) throw badRequest(problems.join(' '));
    const mapped = lines.map((l, i) => ({ ...l, costingVersion: inq.lines[i].costingVersion }));
    const { createQuotation } = await import('./quotationService.js');
    let quote;
    try {
      quote = await withTransaction(session => createQuotation({ payload: { customer: inq.customer, lead: inq.lead, owner: inq.owner, plant: inq.plant, lines: mapped, notes: 'From inquiry ' + inq.number, deliveryDate: inq.requiredBy || undefined }, inquiryLink: { id: inq._id, fingerprint }, actor, session }));
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const again = await M('Quotation').findOne(query).select('number status').lean();
      if (!again) throw err;
      return { quotation: again, created: false };
    }
    await audit(inq, actor, 'UPDATE', 'Quotation ' + quote.number + ' drafted from accepted costing');
    return { quotation: { _id: quote._id, number: quote.number, status: quote.status }, created: true };
  });
}
export async function validateLinkedQuotation({ quote, session, forOrder = false }) {
  const inq = await OrderInquiry.findOne({ _id: quote.inquirySource, deletedAt: null }).session(session || null);
  if (!inq) throw notFound('Source inquiry not available.');
  assertOpenInquiry(inq);
  await syncCosting(inq);
  const fingerprint = fingerprintOf(inq.lines);
  if (!fingerprint || costingDecisionView(inq.lines, inq.costingDecisions || []).status !== 'ACCEPTED') throw conflict('The customer must accept current inquiry costing first.');
  const problems = inquiryQuoteProblems(inq, quote);
  if (problems.length) throw conflict(problems.join(' '));
  if (forOrder) {
    if (quote.inquiryCostingFingerprint !== fingerprint) throw conflict('Quotation costing is outdated; revise and obtain customer acceptance again.');
    const blockers = await readinessOf(inq);
    if (blockers.length) throw conflict(blockers.map(b => b.message).join(' '));
  }
  return { inquiry: inq, fingerprint };
}
export async function convertToOrder(args) {
  if (args.direct) throw conflict('Convert the inquiry through Design before Production handover.');
  return withInquiryLock(args.id, () => convertToOrderUnlocked(args));
}
async function convertToOrderUnlocked({ id, body = {}, actor, direct = false, reason }) {
  if (direct && !dw.isManagement(actor)) throw forbidden('Only management or an administrator forwards an inquiry straight to Production.');
  const why = txt(reason, 1000);
  if (direct && why.length < 10) throw badRequest('Say why the inquiry goes to Production without Design (at least 10 characters) — it is kept on the order.');
  const inq = await load(id);
  /* Already converted: the same order, whoever asks again. */
  if (inq.salesOrder) {
    const existing = await M('SalesOrder').findById(inq.salesOrder).select('number status').lean();
    if (existing) return { order: existing, created: false };
  }
  if (await M('Quotation').exists({ inquiryRoot: inq._id })) throw conflict('This inquiry already has a quotation. Place the order from its accepted quotation.');
  if (await syncCosting(inq)) await inq.save();
  const blockers = await readinessOf(inq, { direct });
  if (blockers.length) throw conflict(`${inq.number} cannot become an order yet: ${blockers.map((b) => b.message).join(' ')}`, { blockers });
  const { lines, problems } = orderLines(inq, body.lines, { direct });
  if (problems.length) throw badRequest(problems.join(' '), { problems });
  const po = txt(body.customerPoNumber, 80) || undefined;
  const poDate = dateOrNull(body.customerPoDate, 'The customer PO date') || undefined;
  const deliveryDate = dateOrNull(body.deliveryDate, 'The delivery date') || inq.requiredBy || undefined;

  /* The claim: one conversion at a time, and never a second order (SalesOrder.inquiry is unique too). */
  const stale = new Date(Date.now() - 5 * 60e3);
  const claimed = await OrderInquiry.findOneAndUpdate(
    { _id: inq._id, salesOrder: null, status: { $in: direct ? OPEN : ['APPROVED'] }, $or: [{ converting: null }, { converting: { $lt: stale } }] },
    { $set: { converting: new Date() } }, { new: true },
  );
  if (!claimed) {
    /* Someone else's conversion of the same inquiry is running (a double click, two tabs): wait for
       it briefly and answer with the order it made. */
    for (let i = 0; i < 20; i += 1) {
      const again = await OrderInquiry.findById(inq._id).select('salesOrder converting').lean();
      if (again?.salesOrder) return { order: await M('SalesOrder').findById(again.salesOrder).select('number status').lean(), created: false };
      if (!again?.converting) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw conflict(`${inq.number} is being converted by someone else right now — refresh in a moment.`);
  }
  let order;
  try {
    order = await withTransaction(async (session) => {
      const { punchFromInquiry } = await import('./orderService.js');
      const out = await punchFromInquiry({
        inquiry: claimed,
        payload: { customer: claimed.customer, lines, customerPoNumber: po, customerPoDate: poDate, deliveryDate, priority: claimed.priority === 'URGENT' ? 'URGENT' : claimed.priority === 'HIGH' ? 'HIGH' : 'NORMAL', notes: txt(body.notes, 1000) || undefined },
        actor, session,
      });
      const now = new Date();
      await OrderInquiry.updateOne({ _id: claimed._id }, {
        $set: { status: 'CONVERTED', salesOrder: out.order._id, salesOrderNumber: out.order.number, convertedAt: now, convertedBy: actor?._id, convertedByName: nameOf(actor), ...(direct ? { directForward: { at: now, by: actor?._id, byName: nameOf(actor), reason: why } } : {}) },
        $unset: { converting: 1 },
        $push: { history: { at: now, by: actor?._id, byName: nameOf(actor), action: direct ? 'FORWARDED_TO_PRODUCTION' : 'CONVERTED', note: `Sales order ${out.order.number}${direct ? ` — forwarded by management: ${why}` : ''}` } },
      }, session ? { session } : {});
      return out.order;
    });
  } catch (e) {
    await OrderInquiry.updateOne({ _id: claimed._id, salesOrder: null }, { $unset: { converting: 1 } }).catch(() => {});
    if (e?.code === 11000 && /inquiry/.test(String(e.message))) {
      const existing = await M('SalesOrder').findOne({ inquiry: claimed._id }).select('number status').lean();
      if (existing) return { order: existing, created: false };
    }
    throw e;
  }
  const docs = await carryDocuments(claimed, order, actor);
  await importDesignWork(claimed, order, actor, { direct, reason: why });
  await audit(claimed, actor, direct ? 'OVERRIDE' : 'UPDATE', `${direct ? 'Forwarded by management straight to Production — ' : ''}converted into sales order ${order.number}: ${lines.length} line(s), ${docs.carried} document(s) carried${direct ? ` — ${why}` : ''}`);
  await tell([claimed.design?.engineer, claimed.owner].filter((x) => S(x) !== S(actor?._id)), claimed, { title: `${claimed.number} is now sales order ${order.number}`, body: `${nameOf(actor)} converted it${po ? ` (customer PO ${po})` : ''}. ${docs.carried} document(s) and the design history went with it.`, link: `/sales/orders/${order._id}` });
  if (direct) await tellPermission('production.update', claimed, { title: `${order.number} (from ${claimed.number}) is coming straight to Production`, body: `Management: ${why}. It reaches Production when Sales confirms it.`, link: '/production/handovers', module: 'production', severity: 'WARNING' });
  return { order: { _id: order._id, number: order.number, status: order.status }, created: true, documents: docs };
}

export async function ensureInquiryHandover({ order, actor }) {
  if (!order?.inquiry) return null;
  return withLock('inq-handover:' + S(order._id), async () => {
    const source = await load(order.inquiry);
    if (S(source.salesOrder) !== S(order._id)) throw conflict('Inquiry does not reference this order.');
    const lifecycle = await OrderLifecycle.findOne({ salesOrder: order._id }).select('designWork.fromInquiry').lean();
    if (lifecycle?.designWork?.fromInquiry?.inquiry) return { alreadyCompleted: true };
    const docs = await carryDocuments(source, order, actor);
    if (docs.failed.length) throw conflict('Inquiry document handover incomplete: ' + docs.failed.join('; ') + '. Retry before confirmation.');
    await importDesignWork(source, order, actor);
    return docs;
  });
}

export const directForwardInquiry = ({ id, body, reason, actor }) => convertToOrder({ id, body, actor, direct: true, reason });

/* ------------------------------------------------------------------------ *
 * Reading — what Sales sees carries prices, never costs
 * ------------------------------------------------------------------------ */

function lineView(l, { designSide }) {
  return {
    _id: l._id, description: l.description, quantity: l.quantity, uom: l.uom, specification: l.specification || null,
    product: l.product ? { _id: l.product._id || l.product, sku: l.product.sku || l.productCode, name: l.product.name || null } : null,
    bom: l.bom ? { _id: l.bom, code: l.bomCode, version: l.bomVersion } : null, noBomReason: l.noBomReason || null,
    costing: l.costingRequest ? {
      number: l.costingNumber, status: l.costingStatus || null, approvedPrice: l.approvedPrice ?? null, minimumPrice: l.minimumPrice ?? null,
      approvedAt: l.costingApprovedAt || null, version: l.costingVersion || null, ...(designSide ? { _id: l.costingRequest } : {}),
    } : null,
  };
}

function assertSalesWriter(actor) {
  if (!has(actor, 'sales.create') && !has(actor, 'sales.update')) throw forbidden('Sales records commercial and document decisions.');
}
function assertOpenInquiry(inq) {
  if (CLOSED.includes(inq.status)) throw conflict('This inquiry is closed.');
}
export async function recordCostingDecision({ id, decision, note, actor }) {
  assertSalesWriter(actor);
  if (!['ACCEPTED', 'REJECTED'].includes(decision)) throw badRequest('Choose accepted or rejected.');
  const why = txt(note, 1000);
  if (!why) throw badRequest('Record the customer response or reference.');
  return withInquiryLock(id, async () => {
    const inq = await load(id);
    assertOpenInquiry(inq);
    await syncCosting(inq);
    const fingerprint = fingerprintOf(inq.lines);
    if (!fingerprint) throw conflict('Every line needs a current approved price before recording the customer decision.');
    const last = inq.costingDecisions?.[inq.costingDecisions.length - 1];
    if (last?.fingerprint === fingerprint && last.decision === decision && last.note === why) return;
    inq.costingDecisions.push({ at: new Date(), by: actor._id, byName: nameOf(actor), decision, note: why, fingerprint });
    log(inq, actor, 'CUSTOMER_COSTING_' + decision, why);
    await inq.save();
    await audit(inq, actor, 'UPDATE', 'Customer costing ' + decision.toLowerCase());
    await tell([inq.design?.engineer], inq, { title: inq.number + ': customer costing ' + decision.toLowerCase(), body: why, link: '/design/inquiries/' + inq._id, module: 'design' });
  });
}
export async function requestDocument({ id, body, actor }) {
  assertSalesWriter(actor);
  const description = txt(body.description, 500);
  const dueDate = dateOrNull(body.dueDate, 'Response due date');
  if (!COORDINATION_TYPES.includes(body.docType) || !description || !dueDate) throw badRequest('Choose a document type, describe the request and enter a due date.');
  return withInquiryLock(id, async () => {
    const inq = await load(id);
    assertOpenInquiry(inq);
    if (inq.status === 'DRAFT') throw conflict('Send the inquiry to Design first.');
    const missing=missingDesignHeader(inq);if(missing.length)throw badRequest('Complete the Design Request header: '+missing.join(', '));
    if (inq.documentRequests.length >= 100) throw conflict('This inquiry has reached its document request limit.');
    if (inq.documentRequests.some((r) => r.status !== 'ACCEPTED' && r.docType === body.docType && r.description === description)) throw conflict('An open request for this document already exists.');
    const now = new Date();
    inq.documentRequests.push({ number:await nextNumber('DesignRequest'), docType: body.docType, description, dueDate, requestedAt: now, requestedBy: actor._id, requestedByName: nameOf(actor), events: [{ at: now, by: actor._id, byName: nameOf(actor), action: 'REQUESTED', note: description }] });
    log(inq, actor, 'DOCUMENT_REQUESTED', body.docType + ': ' + description);
    await inq.save();
    await audit(inq, actor, 'UPDATE', 'Requested ' + body.docType);
    const notice = { title: inq.number + ': ' + body.docType + ' requested', body: description, link: '/design/inquiries/' + inq._id, module: 'design' };
    if (inq.design?.engineer) await tell([inq.design.engineer], inq, notice);
    else await tellPermission('design.approve', inq, notice);
  });
}
export async function actOnDocumentRequest({ id, requestId, body, actor }) {
  return withInquiryLock(id, async () => {
    const inq = await load(id);
    assertOpenInquiry(inq);
    const request = inq.documentRequests.id(requestId);
    if (!request) throw notFound('Document request not found.');
    const action = body.action;
    const next = requestNext(request.status, action);
    if (!next) throw conflict('That response is not valid at this request stage.');
    const note = txt(body.note, 500);
    if (action === 'SUBMIT') {
      if (!has(actor, 'design.update') || !dw.canWork(inq.design, actor).ok) throw forbidden('The assigned Design engineer submits the requested document.');
      if (!isId(body.documentId)) throw badRequest('Choose a document uploaded to this inquiry.');
      const doc = await BusinessDocument.findOne({ _id: body.documentId, entityType: 'OrderInquiry', entityId: inq._id, docType: request.docType, status: 'ACTIVE' }).select('_id version').lean();
      if (!doc) throw badRequest('Choose a current document of the requested type on this inquiry.');
      if (request.document && S(request.document) === S(doc._id)) throw conflict('Upload and select the revised document before resubmitting.');
      request.document = doc._id;
      request.documentVersion = doc.version;
    } else {
      assertSalesWriter(actor);
      if (!note) throw badRequest('Record the review or revision reason.');
      if (action === 'ACCEPT' && !(await BusinessDocument.exists({ _id: request.document, entityType: 'OrderInquiry', entityId: inq._id, status: 'ACTIVE' }))) throw conflict('This document revision is no longer current.');
    }
    request.status = next;
    request.reminder = undefined;
    request.events.push({ at: new Date(), by: actor._id, byName: nameOf(actor), action, note, document: request.document, version: request.documentVersion });
    log(inq, actor, 'DOCUMENT_REQUEST_' + next, request.docType + (note ? ': ' + note : ''));
    await inq.save();
    await audit(inq, actor, 'UPDATE', 'Document request ' + next.toLowerCase());
    const toSales = action === 'SUBMIT';
    const notice = { title: inq.number + ': ' + request.docType + ' ' + next.toLowerCase().replace('_', ' '), body: note || request.description, link: (toSales ? '/sales/inquiries/' : '/design/inquiries/') + inq._id, module: toSales ? 'sales' : 'design' };
    if (toSales) await tell([inq.owner], inq, notice);
    else if (inq.design?.engineer) await tell([inq.design.engineer], inq, notice);
    else await tellPermission('design.approve', inq, notice);
  });
}
export async function coordinationQueue({ actor }) {
  if (!canCoordinate(actor)) throw forbidden('Only authorized coordinators, Management and Admin may open this queue.');
  // Retain plant/division/owner scoping from the model; never elevate an ordinary coordinator.
  const rows = await OrderInquiry.aggregate([
    { $match: { deletedAt: null, status: { $in: OPEN }, 'documentRequests.status': { $in: ['REQUESTED', 'SUBMITTED', 'REVISION_REQUIRED'] } } },
    { $unwind: '$documentRequests' },
    { $match: { 'documentRequests.status': { $in: ['REQUESTED', 'SUBMITTED', 'REVISION_REQUIRED'] } } },
    { $sort: { 'documentRequests.dueDate': 1, _id: 1 } },
    { $limit: 501 },
    { $project: { number: 1, customerName: 1, ownerName: 1, engineer: '$design.engineerName', request: '$documentRequests' } },
  ]);
  const designRows = await OrderInquiry.find({ deletedAt: null, status: { $in: ['WITH_DESIGN', 'IN_DESIGN', 'REVISION'] } }).select('number customerName ownerName status sentToDesignAt design.engineerName design.dueDate lines.costingStatus lines.approvedPrice').sort({ 'design.dueDate': 1, _id: 1 }).limit(501).lean();
  const merged = [
    ...rows.map(({ request, ...i }) => ({ ...i, requestId: request._id, docType: request.docType, description: request.description, dueDate: request.dueDate, status: request.status, waitingOn: responsibleSide(request.status) })),
    ...designRows.map(i => ({ _id: i._id, number: i.number, customerName: i.customerName, ownerName: i.ownerName, engineer: i.design?.engineerName, requestId: 'design:' + i._id, docType: 'COSTING / DESIGN', description: (i.lines || []).filter(l => l.approvedPrice == null).length + ' line(s) awaiting approved price', dueDate: i.design?.dueDate || null, status: i.status, waitingOn: 'DESIGN' })),
  ].sort((a,b) => (a.dueDate ? new Date(a.dueDate).getTime() : Infinity) - (b.dueDate ? new Date(b.dueDate).getTime() : Infinity));
  return { truncated: merged.length > 500, rows: merged.slice(0, 500) };
}

export async function getInquiry({ id, actor }) {
  const inq = await load(id);
  if (await syncCosting(inq)) await inq.save();
  const docInq = await OrderInquiry.findById(inq._id).populate('lines.product', 'sku name').populate('customer', 'name code').lean();
  const designSide = has(actor, 'design.read') || has(actor, 'costing.update');
  const t = { kind: 'inquiry', work: inq.design, number: inq.number, entityType: 'OrderInquiry', entityId: inq._id };
  const { docs, blocker } = await dw.approvalState(t);
  const blockers = CLOSED.includes(inq.status) ? [] : await readinessOf(inq);
  const mine = S(inq.owner) === S(actor?._id);
  const salesWriter = has(actor, 'sales.update') || has(actor, 'sales.create');
  return {
    _id: inq._id, number: inq.number, status: inq.status, statusLabel: STATUS_WORD[inq.status], title: inq.title,
    customer: docInq.customer || null, customerName: inq.customerName || docInq.customer?.name || null, lead: inq.lead || null,
    contactName: inq.contactName || null, contactPhone: inq.contactPhone || null, requirements: inq.requirements || '', specifications: inq.specifications || '',
    technicalHeader:inq.technicalHeader||{}, designRequestNumber:inq.designRequestNumber||null,
    requiredBy: inq.requiredBy || null, priority: inq.priority, division: inq.division || null,
    productLine: inq.productLine ? { key: inq.productLine, label: shopfloorLabel(inq.productLine) } : null,
    owner: inq.owner ? { _id: inq.owner, name: inq.ownerName } : null,
    lines: (docInq.lines || []).map((l) => lineView(l, { designSide })),
    sentToDesign: inq.sentToDesignAt ? { at: inq.sentToDesignAt, byName: inq.sentToDesignByName } : null,
    design: dw.workView(inq.design),
    quotation: !designSide || salesWriter ? await M('Quotation').findOne({ inquirySource: inq._id, isLatestRevision: { $ne: false }, deletedAt: null }).select('number status').lean() : null,
    costingDecision: costingDecisionView(inq.lines, inq.costingDecisions || []),
    documentRequests: (inq.documentRequests || []).map((r) => r.toObject()),
    requestDocuments: CLOSED.includes(inq.status) ? [] : (await BusinessDocument.find({ entityType: 'OrderInquiry', entityId: inq._id, status: 'ACTIVE', docType: { $in: COORDINATION_TYPES } }).select('docType title version').lean()),
    approval: { blocker, documents: docs.map((d) => ({ _id: d._id, docType: d.docType, title: d.title, version: d.version || 1, status: d.approval?.status || null })) },
    readiness: blockers,
    salesOrder: inq.salesOrder ? { _id: inq.salesOrder, number: inq.salesOrderNumber } : null,
    converted: inq.convertedAt ? { at: inq.convertedAt, byName: inq.convertedByName } : null,
    directForward: inq.directForward?.at ? { at: inq.directForward.at, byName: inq.directForward.byName, reason: inq.directForward.reason } : null,
    closedReason: inq.closedReason || null,
    history: [...(inq.history || [])].reverse().slice(0, 100).map((h) => ({ at: h.at, byName: h.byName, action: h.action, note: h.note || null })),
    can: {
      edit: salesWriter && !CLOSED.includes(inq.status), editLines: salesWriter && LINE_EDITABLE.includes(inq.status),
      sendToDesign: salesWriter && inq.status === 'DRAFT', decide: salesWriter && ['SENT', 'ON_HOLD'].includes(inq.design?.approvalStatus),
      convert: salesWriter && inq.status === 'APPROVED' && !inq.salesOrder, close: salesWriter && !CLOSED.includes(inq.status),
      assign: dw.canAssignDesign(actor) && WITH_DESIGN.includes(inq.status), work: WITH_DESIGN.includes(inq.status) && dw.canWork(inq.design, actor).ok && has(actor, 'design.update'),
      waive: dw.isDesignHead(actor) && WITH_DESIGN.includes(inq.status), directForward: false,
    },
    mine,
  };
}

const rx = (s) => new RegExp(String(s).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
export const SALES_TABS = [
  { key: 'OPEN', label: 'Open', statuses: OPEN },
  { key: 'DRAFT', label: 'Drafts', statuses: ['DRAFT'] },
  { key: 'DESIGN', label: 'With Design', statuses: ['WITH_DESIGN', 'IN_DESIGN', 'REVISION'] },
  { key: 'CUSTOMER', label: 'With the customer', statuses: ['CUSTOMER_REVIEW'] },
  { key: 'APPROVED', label: 'Ready to convert', statuses: ['APPROVED'] },
  { key: 'CONVERTED', label: 'Converted', statuses: ['CONVERTED'] },
  { key: 'CLOSED', label: 'Lost / cancelled', statuses: ['LOST', 'CANCELLED'] },
];

function rowOf(i) {
  const lines = i.lines || [];
  const priced = lines.filter((l) => l.approvedPrice != null);
  return {
    _id: i._id, number: i.number, title: i.title, status: i.status, statusLabel: STATUS_WORD[i.status], priority: i.priority,
    customerName: i.customerName || null, productLine: i.productLine ? shopfloorLabel(i.productLine) : null, division: i.division || null,
    lines: lines.length, priced: priced.length, value: priced.length === lines.length && lines.length ? r2(priced.reduce((s, l) => s + Number(l.approvedPrice) * Number(l.quantity), 0)) : null,
    owner: i.ownerName || null, requiredBy: i.requiredBy || null, createdAt: i.createdAt,
    engineer: i.design?.engineerName || null, dueDate: i.design?.dueDate || null,
    overdue: Boolean(i.design?.dueDate && new Date(i.design.dueDate) < new Date() && WITH_DESIGN.includes(i.status) && i.status !== 'APPROVED'),
    approvalStatus: i.design?.approvalStatus || 'NONE', rounds: (i.design?.rounds || []).length,
    salesOrder: i.salesOrder ? { _id: i.salesOrder, number: i.salesOrderNumber } : null,
  };
}

export async function listInquiries({ tab = 'OPEN', mine, q, actor, limit = 200 } = {}) {
  const t = SALES_TABS.find((x) => x.key === String(tab).toUpperCase());
  const base = { deletedAt: null };
  if (mine === '1' || mine === true) base.owner = actor?._id;
  if (q) base.$or = [{ number: rx(q) }, { title: rx(q) }, { customerName: rx(q) }];
  const f = { ...base, ...(t ? { status: { $in: t.statuses } } : {}) };
  const rows = await OrderInquiry.find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 200, 500))
    .select('number title status priority customerName productLine division lines.approvedPrice lines.quantity ownerName requiredBy createdAt design.engineerName design.dueDate design.approvalStatus design.rounds.round salesOrder salesOrderNumber').lean();
  const grouped = await OrderInquiry.aggregate([{ $match: base }, { $group: { _id: '$status', n: { $sum: 1 } } }]);
  const by = Object.fromEntries(grouped.map((g) => [g._id, g.n]));
  const counts = Object.fromEntries(SALES_TABS.map((x) => [x.key, x.statuses.reduce((s, st) => s + (by[st] || 0), 0)]));
  return { rows: rows.map(rowOf), counts, tabs: SALES_TABS.map(({ key, label }) => ({ key, label })) };
}

export const DESIGN_TABS = [
  { key: 'UNASSIGNED', label: 'To assign' },
  { key: 'IN_DESIGN', label: 'In design' },
  { key: 'CUSTOMER_REVIEW', label: 'With the customer' },
  { key: 'REVISION', label: 'Revision' },
  { key: 'APPROVED', label: 'Approved' },
];
const designTabOf = (i) => (i.status === 'WITH_DESIGN' && !i.design?.engineer ? 'UNASSIGNED' : i.status === 'WITH_DESIGN' ? 'IN_DESIGN' : i.status);

/** Design's inquiries: the head sees every one on their lines; an engineer, when kept to assigned work, theirs. */
export async function designInquiries({ tab, q, engineer, actor } = {}) {
  const policy = await getPolicy();
  const head = dw.canAssignDesign(actor);
  const assignedOnly = !head && policy.engineersSeeAssignedOnly;
  const lines = designLinesFor(actor);
  const f = { deletedAt: null, status: { $in: WITH_DESIGN } };
  if (lines) f.productLine = { $in: lines };
  if (assignedOnly || engineer === 'me') f['design.engineer'] = actor?._id;
  else if (engineer === 'none') f['design.engineer'] = null;
  else if (engineer && isId(engineer)) f['design.engineer'] = engineer;
  if (q) f.$or = [{ number: rx(q) }, { title: rx(q) }, { customerName: rx(q) }];
  const all = await OrderInquiry.find(f).sort({ priority: -1, createdAt: -1 }).limit(300)
    .select('number title status priority customerName productLine division lines.approvedPrice lines.quantity ownerName requiredBy createdAt design salesOrder salesOrderNumber').lean();
  const rows = all.map((i) => ({ ...rowOf(i), tab: designTabOf(i), startedAt: i.design?.startedAt || null }));
  const counts = Object.fromEntries(DESIGN_TABS.map((x) => [x.key, rows.filter((r) => r.tab === x.key).length]));
  return { rows: tab ? rows.filter((r) => r.tab === tab) : rows, counts, tabs: DESIGN_TABS, scope: { head, assignedOnly, lines: lines ? lines.map(shopfloorLabel) : null } };
}

/** The BOMs Design may choose for a line's product (current revisions first; retired ones left out). */
export async function bomChoices({ id, lineId }) {
  const inq = await load(id);
  const line = inq.lines.id(lineId);
  if (!line) throw notFound('That line is not on this inquiry.');
  if (!line.product) return [];
  const rows = await M('Bom').find({ item: line.product, status: { $nin: ['OBSOLETE', 'CANCELLED', 'REJECTED'] } })
    .select('code number version status isDefault createdAt').sort({ status: 1, version: -1 }).limit(50).lean();
  return rows.map((b) => ({ _id: b._id, code: b.number || b.code, version: b.version, status: b.status, isDefault: Boolean(b.isDefault) }));
}

/** A line's BOM for Sales: components and quantities — no rates, no cost. */
export async function bomLines({ id, lineId }) {
  const inq = await load(id);
  const line = inq.lines.id(lineId);
  if (!line) throw notFound('That line is not on this inquiry.');
  if (!line.bom) return { bom: null, noBomReason: line.noBomReason || null, components: [] };
  const bom = await M('Bom').findById(line.bom).select('code number version status quantity components.item components.quantity components.uom components.scrapPct components.remarks')
    .populate('components.item', 'sku name').populate('components.uom', 'code').lean();
  if (!bom) return { bom: null, components: [] };
  return {
    bom: { code: bom.number || bom.code, version: bom.version, status: bom.status, perQuantity: bom.quantity || 1 },
    components: (bom.components || []).map((c) => ({ sku: c.item?.sku || null, name: c.item?.name || null, quantity: c.quantity, uom: c.uom?.code || null, scrapPct: c.scrapPct || 0, remarks: c.remarks || null })),
  };
}

export default {
  createInquiry, inquiriesForLead, updateInquiry, sendToDesign, closeInquiry, setLineDesign, requestCosting, syncCosting,
  recordCostingDecision, requestDocument, actOnDocumentRequest, coordinationQueue, createInquiryQuotation, validateLinkedQuotation, ensureInquiryHandover,
  readiness, orderLines, convertToOrder, directForwardInquiry, getInquiry, listInquiries, designInquiries, bomLines, bomChoices,
  SALES_TABS, DESIGN_TABS, OPEN, INQUIRY_STATUSES,
};

