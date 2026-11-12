import mongoose from 'mongoose';
import { CostingRequest, COST_HEAD_KEYS } from '../models/costing.js';
import { nextNumber } from './numberSeries.js';
import { recordAudit } from './audit.js';
import { announceAsync } from './notificationCentre.js';
import { normalizeSheet, computeSheet, sheetSummary, roundUp, ROUND_STEPS } from './costSheet/engine.js';

/**
 * Costing & pricing.
 *
 * Sales asks ("what will 2 × 630 kVA, 11/0.433 kV cost us, customer wants it by
 * the 20th") and attaches what the customer sent. The costing desk answers with
 * a cost sheet — from the approved BOM where one exists, by hand where it does
 * not — a recommended price and a floor price, and sends it back. Sales quotes
 * from it: the quotation line carries the costing number, and so does the sales
 * order punched from that quotation. Nothing here posts to accounts.
 *
 * The rule that keeps cost and price honest (see services/costing.js): cost is
 * computed or entered by the costing desk; Sales sets the line rate freely but
 * can see the floor; a price below the floor is visible on the summary.
 */

const S = (v) => String(v?._id || v || '');
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const name = (a) => a?.name || a?.email || 'system';
const err = (status, message, code, details) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code, details });
const bad = (m, c = 'BAD_REQUEST') => err(400, m, c);
const conflict = (m, c = 'CONFLICT') => err(409, m, c);
const notFound = (m = 'Costing request not found.') => err(404, m, 'NOT_FOUND');
const clean = (v, max) => (v == null ? '' : String(v).replace(/[\u0000-\u001f\u202a-\u202e]/g, ' ').trim().slice(0, max));
const audit = (e) => recordAudit({ module: 'costing', entityType: 'CostingRequest', ...e }).catch(() => {});
const dateOrNull = (v) => {
  if (!v) return null;
  const d = new Date(`${String(v).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) throw bad('Dates must be YYYY-MM-DD.');
  return d;
};

const HEAD_LABELS = {
  material: 'Raw material', labour: 'Labour', manufacturing: 'Manufacturing / machine', overhead: 'Factory overhead',
  transport: 'Transport / freight', packing: 'Packing', testing: 'Testing & certification', other: 'Other',
};

async function load(id) {
  if (!isId(id)) throw notFound();
  const doc = await CostingRequest.findById(id);
  if (!doc) throw notFound();
  return doc;
}
const log = (doc, actor, action, text) => doc.history.push({ by: actor?._id, byName: name(actor), action, text });
/* Each hand-off tells the other side (notifications/events.js). The bell groups the desk's under
   Design and the salesperson's under Sales. */
const tell = (event, doc, actor, extra = {}) => announceAsync(`CostingRequest.${event}`, doc, { actor, ...extra });
const latest = (doc) => (doc.versions?.length ? doc.versions[doc.versions.length - 1] : null);

/* ------------------------------------------------------------------------ *
 * Sales: raise, revise, cancel
 * ------------------------------------------------------------------------ */

export async function createRequest({ body = {}, actor }) {
  const Item = mongoose.models.Item;
  /* Product Master only (round 67): a costing is asked for a product chosen from the master. */
  if (!body.product) throw bad('Choose the product from the Product Master — a costing is asked for a Product Master product, not a typed name.', 'PRODUCT_REQUIRED');
  if (!isId(body.product)) throw bad('That product is not valid.');
  const product = await Item.findById(body.product).select('sku name specifications uom isProduct isActive').populate('uom', 'code').lean();
  if (!product || !product.isProduct) throw bad('That item is not in the Product Master.');
  if (product.isActive === false) throw bad(`${product.sku} is deactivated on the Product Master.`);
  const productName = clean(body.productName, 200) || product.name;
  const quantity = Number(body.quantity);
  if (!(quantity > 0) || quantity > 1e7) throw bad('Enter the quantity to be costed.');
  let customer = null;
  if (body.customer) {
    if (!isId(body.customer)) throw bad('That customer is not valid.');
    customer = await mongoose.models.Customer?.findById(body.customer).select('name').lean();
    if (!customer) throw bad('That customer was not found.');
  }
  const requiredBy = dateOrNull(body.requiredBy);
  if (requiredBy && requiredBy < new Date(Date.now() - 36e5 * 24)) throw bad('"Required by" is in the past.');
  const target = body.targetPrice === '' || body.targetPrice == null ? undefined : Number(body.targetPrice);
  if (target !== undefined && !(target >= 0)) throw bad('Target price must be zero or more.');

  const doc = new CostingRequest({
    number: await nextNumber('CostingRequest'),
    status: 'SUBMITTED',
    priority: body.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
    product: product?._id, productCode: product?.sku, productName,
    specifications: clean(body.specifications, 4000) || product?.specifications || undefined,
    quantity, uom: clean(body.uom, 20) || product?.uom?.code || 'NOS',
    customer: customer?._id, customerName: customer?.name,
    lead: isId(body.lead) ? body.lead : undefined,
    quotation: isId(body.quotation) ? body.quotation : undefined,
    targetPrice: target, requiredBy: requiredBy || undefined, notes: clean(body.notes, 2000) || undefined,
    requestedBy: actor?._id, requestedByName: name(actor),
  });
  log(doc, actor, 'SUBMITTED', doc.notes);
  await doc.save();
  await audit({ action: 'CREATE', entityId: doc._id, entityNumber: doc.number, actor, message: `Costing requested: ${doc.quantity} × ${doc.productName}${doc.customerName ? ` for ${doc.customerName}` : ''}` });
  tell('submitted', doc.toObject(), actor, { module: 'design' });
  return doc.toObject();
}

export async function requestRevision({ id, reason, actor }) {
  const doc = await load(id);
  const why = clean(reason, 2000);
  if (why.length < 5) throw bad('Say what needs to change (at least 5 characters).');
  if (!['COSTED', 'ACCEPTED'].includes(doc.status)) throw conflict(`${doc.number} has not been costed yet.`);
  doc.status = 'REVISION_REQUESTED';
  log(doc, actor, 'REVISION_REQUESTED', why);
  await doc.save();
  tell('revisionRequested', doc.toObject(), actor, { module: 'design', comment: why });
  return doc.toObject();
}

export async function cancelRequest({ id, reason, actor }) {
  const doc = await load(id);
  if (['CANCELLED', 'REJECTED'].includes(doc.status)) throw conflict(`${doc.number} is already ${doc.status.toLowerCase()}.`);
  const onOrder = await usage(doc._id, { ordersOnly: true });
  if (onOrder.length) throw conflict(`${doc.number} is on sales order ${onOrder[0].number}; it cannot be cancelled.`);
  doc.status = 'CANCELLED';
  doc.closedReason = clean(reason, 500) || 'Cancelled by sales';
  log(doc, actor, 'CANCELLED', doc.closedReason);
  await doc.save();
  return doc.toObject();
}

export async function addComment({ id, text, actor }) {
  const doc = await load(id);
  const t = clean(text, 2000);
  if (!t) throw bad('Write something.');
  log(doc, actor, 'COMMENT', t);
  await doc.save();
  return doc.toObject();
}

/* ------------------------------------------------------------------------ *
 * Costing desk: take, cost, send, reject
 * ------------------------------------------------------------------------ */

export async function takeRequest({ id, actor }) {
  const doc = await load(id);
  if (!['SUBMITTED', 'REVISION_REQUESTED', 'IN_PROGRESS'].includes(doc.status)) throw conflict(`${doc.number} is ${doc.status.toLowerCase().replace('_', ' ')}.`);
  const newHands = S(doc.assignedTo) !== S(actor?._id) || doc.status !== 'IN_PROGRESS';
  doc.status = 'IN_PROGRESS';
  doc.assignedTo = actor?._id;
  doc.assignedToName = name(actor);
  doc.assignedAt = new Date();
  log(doc, actor, 'TAKEN', null);
  await doc.save();
  if (newHands) tell('taken', doc.toObject(), actor, { module: 'sales' });
  return doc.toObject();
}

export async function rejectRequest({ id, reason, actor }) {
  const doc = await load(id);
  const why = clean(reason, 2000);
  if (why.length < 5) throw bad('Say why it cannot be costed (at least 5 characters).');
  if (!['SUBMITTED', 'IN_PROGRESS', 'REVISION_REQUESTED'].includes(doc.status)) throw conflict(`${doc.number} is ${doc.status.toLowerCase()}.`);
  doc.status = 'REJECTED';
  doc.closedReason = why;
  log(doc, actor, 'REJECTED', why);
  await doc.save();
  tell('rejected', doc.toObject(), actor, { module: 'sales' });
  return doc.toObject();
}

/** Pure: a manual cost version from per-unit head amounts; the price rounded UP to `roundTo` (0 = none). Tested. */
export function computeManual({ heads = [], markupPct = 0, minimumPrice, roundTo = 0 }) {
  const rows = COST_HEAD_KEYS.map((key) => {
    const h = heads.find((x) => x.key === key) || {};
    const amount = Number(h.amount || 0);
    if (!(amount >= 0) || !Number.isFinite(amount)) throw bad(`${HEAD_LABELS[key]}: enter an amount of zero or more.`);
    return { key, label: HEAD_LABELS[key], amount: r2(amount), basis: 'AMOUNT' };
  });
  const unitCost = r2(rows.reduce((s, h) => s + h.amount, 0));
  const markup = Number(markupPct || 0);
  if (!(markup >= 0 && markup <= 1000)) throw bad('Markup must be between 0 and 1000 %.');
  const step = Number(roundTo || 0);
  if (!ROUND_STEPS.includes(step)) throw bad('Round the price to ₹1, ₹10, ₹100 or ₹1,000 — or not at all.');
  const unitPrice = roundUp(unitCost * (1 + markup / 100), step);
  const floor = minimumPrice === '' || minimumPrice == null ? unitCost : r2(minimumPrice);
  if (unitCost <= 0) throw bad('The cost is zero — enter at least the material cost.');
  if (floor < unitCost) throw bad(`The floor price (₹${floor}) is below cost (₹${unitCost}). Sales would be allowed to quote at a loss.`);
  if (floor > unitPrice) throw bad(`The floor price (₹${floor}) is above the recommended price (₹${unitPrice}).`);
  return { heads: rows, unitCost, markupPct: markup, unitPrice, minimumPrice: floor, roundTo: step };
}

/** The heads a cost sheet does not cover, typed per unit beside it. */
const SHEET_DERIVED = ['material', 'labour'];

/**
 * Pure: a SHEET version — the panel cost sheet (material = its raw-material cost, labour = days ×
 * ₹/day) plus the other heads typed per unit, priced like any version. Tested.
 */
export function computeSheetVersion({ sheet: given, heads = [], markupPct = 0, minimumPrice, roundTo = 100, quantity = 1 }) {
  let sheet;
  try { sheet = normalizeSheet(given || {}); } catch (e) { throw bad(e.message, 'SHEET_INVALID'); }
  const others = COST_HEAD_KEYS.filter((k) => !SHEET_DERIVED.includes(k)).map((key) => {
    const amount = Number(heads.find((h) => h.key === key)?.amount || 0);
    if (!(amount >= 0) || !Number.isFinite(amount)) throw bad(`${HEAD_LABELS[key]}: enter an amount of zero or more.`);
    return { key, amount: r2(amount) };
  });
  const result = computeSheet(sheet, { quantity, markupPct, roundTo, otherHeads: others.reduce((t, h) => t + h.amount, 0) });
  if (!(result.rmCost > 0)) throw bad('The cost sheet comes to zero — add the enclosure, busbars or items with their prices.');
  const v = computeManual({ heads: [{ key: 'material', amount: result.rmCost }, { key: 'labour', amount: result.labour }, ...others], markupPct, minimumPrice, roundTo });
  /* One engine, two routes to the price: they must agree to the paisa. */
  if (Math.abs(v.unitPrice - result.unitPrice) > 0.005 || Math.abs(v.unitCost - result.unitCost) > 0.005) throw err(500, 'The cost sheet and the costing disagree — nothing was saved.', 'SHEET_MISMATCH');
  return { ...v, sheet, sheetSummary: { ...sheetSummary(result, sheet), unitCost: result.unitCost, unitPrice: result.unitPrice, gainPctOnPrice: result.gainPctOnPrice, quantity: result.quantity, total: result.total }, result };
}

/**
 * Saves the desk's working costing. basis BOM: from the product's approved BOM
 * (services/costing.js), plus overhead / transport / packing / testing / other
 * typed here; basis MANUAL: every head typed per unit. Overwrites the unsent
 * draft, or starts the next version after one was sent.
 */
export async function saveVersion({ id, body = {}, actor }) {
  const doc = await load(id);
  const picked = ['SUBMITTED', 'REVISION_REQUESTED'].includes(doc.status);
  if (picked) { doc.status = 'IN_PROGRESS'; doc.assignedTo ||= actor?._id; doc.assignedToName ||= name(actor); }
  if (doc.status !== 'IN_PROGRESS') throw conflict(`${doc.number} is ${doc.status.toLowerCase().replace('_', ' ')}; costing can no longer change.`);

  let v;
  if (body.basis === 'SHEET') {
    const { result: _r, ...sv } = computeSheetVersion({ sheet: body.sheet, heads: body.heads, markupPct: body.markupPct, minimumPrice: body.minimumPrice, roundTo: body.roundTo ?? 100, quantity: doc.quantity });
    const src = body.sheetSource && typeof body.sheetSource === 'object' ? { fileName: clean(body.sheetSource.fileName, 200), sheetName: clean(body.sheetSource.sheetName, 100), importedAt: new Date() } : undefined;
    v = { ...sv, basis: 'SHEET', sheetSource: src?.fileName ? src : undefined, confidenceNote: sv.sheetSummary.warnings ? `${sv.sheetSummary.warnings} point(s) on the cost sheet to check — see its warnings.` : undefined };
  } else if (body.basis === 'BOM') {
    if (!doc.product) throw bad('Costing from a BOM needs a product from the Product Master.');
    const costing = await import('./costing.js');
    const extra = (body.heads || []).filter((h) => !['material', 'labour', 'manufacturing'].includes(h.key) && Number(h.amount) > 0)
      .map((h) => ({ key: h.key, label: HEAD_LABELS[h.key] || h.key, basis: 'AMOUNT', value: Number(h.amount) }));
    let sheet;
    try {
      sheet = await costing.buildCostSheet({ item: doc.product, quantity: 1, additional: extra, marginPct: Number(body.markupPct || 0) });
    } catch (e) {
      throw conflict(`${e.message} Use "Enter by hand" to cost it without a BOM.`, 'NO_BOM');
    }
    const s = sheet.summary;
    const heads = [
      { key: 'material', label: HEAD_LABELS.material, amount: r2(s.material) },
      { key: 'labour', label: HEAD_LABELS.labour, amount: r2(s.labour) },
      { key: 'manufacturing', label: HEAD_LABELS.manufacturing, amount: r2(s.manufacturing) },
      ...sheet.heads.map((h) => ({ key: h.key, label: h.label, amount: r2(h.amount), basis: h.basis, value: h.value })),
    ];
    const manual = computeManual({ heads, markupPct: body.markupPct, minimumPrice: body.minimumPrice, roundTo: body.roundTo || 0 });
    v = { ...manual, basis: 'BOM', bom: sheet.bom._id, bomCode: `${sheet.bom.code || ''} v${sheet.bom.version || ''}`.trim(), confidenceNote: sheet.confidence?.note };
  } else {
    v = { ...computeManual({ heads: body.heads, markupPct: body.markupPct, minimumPrice: body.minimumPrice, roundTo: body.roundTo || 0 }), basis: 'MANUAL' };
  }

  const prev = latest(doc);
  const number = prev && !prev.sent ? prev.version : (prev?.version || 0) + 1;
  const version = {
    ...v, version: number, validUntil: dateOrNull(body.validUntil) || undefined, notes: clean(body.notes, 2000) || undefined,
    preparedBy: actor?._id, preparedByName: name(actor), preparedAt: new Date(), sent: false,
  };
  if (prev && !prev.sent) doc.versions[doc.versions.length - 1] = version; else doc.versions.push(version);
  log(doc, actor, 'COSTED_DRAFT', `v${number}${v.basis === 'SHEET' ? ' (cost sheet)' : ''}: cost ₹${v.unitCost} · price ₹${v.unitPrice} · floor ₹${v.minimumPrice}`);
  await doc.save();
  if (picked) tell('taken', doc.toObject(), actor, { module: 'sales' });
  return doc.toObject();
}

/** Approves the working version and sends it to Sales; optionally sets the Product Master price from it. */
export async function sendToSales({ id, applyToProduct = false, actor }) {
  const doc = await load(id);
  const v = latest(doc);
  if (!v || v.sent) throw conflict('Prepare a costing first.');
  if (doc.status !== 'IN_PROGRESS') throw conflict(`${doc.number} is ${doc.status.toLowerCase().replace('_', ' ')}.`);
  v.sent = true;
  v.approvedBy = actor?._id;
  v.approvedByName = name(actor);
  v.sentAt = new Date();
  doc.status = 'COSTED';
  doc.sentVersion = v.version;
  doc.sentAt = v.sentAt;
  if (applyToProduct && doc.product) {
    await mongoose.models.Item.updateOne({ _id: doc.product }, { $set: { sellingPrice: v.unitPrice, standardCost: v.unitCost } });
    v.appliedToProduct = true;
  }
  log(doc, actor, 'SENT', `v${v.version}: recommended ₹${v.unitPrice}, floor ₹${v.minimumPrice}${v.appliedToProduct ? ' — Product Master price updated' : ''}`);
  doc.markModified('versions');
  await doc.save();
  await audit({ action: 'UPDATE', entityId: doc._id, entityNumber: doc.number, actor, message: `Costing v${v.version} sent to sales: cost ₹${v.unitCost}, price ₹${v.unitPrice}, floor ₹${v.minimumPrice}` });
  /* What Sales is told carries the price and the floor only — never the cost (same rule as the API's redaction). */
  const out = doc.toObject();
  tell('sent', { ...out, versions: undefined, history: undefined, sent: { unitPrice: v.unitPrice, minimumPrice: v.minimumPrice, validUntil: v.validUntil, approvedByName: v.approvedByName } }, actor, { module: 'sales', severity: 'SUCCESS' });
  return out;
}

/* ------------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------------ */

const OPEN = ['SUBMITTED', 'IN_PROGRESS', 'REVISION_REQUESTED'];
export async function listRequests({ status, mine, product, customer, q, actor, limit = 200 } = {}) {
  const f = {};
  if (status === 'OPEN') f.status = { $in: OPEN };
  else if (status === 'DONE') f.status = { $in: ['COSTED', 'ACCEPTED'] };
  else if (status === 'CLOSED') f.status = { $in: ['REJECTED', 'CANCELLED'] };
  else if (status && status !== 'ALL') f.status = { $in: String(status).split(',').map((x) => x.trim().toUpperCase()) };
  if (mine === '1' && actor?._id) f.$or = [{ requestedBy: actor._id }, { assignedTo: actor._id }];
  if (isId(product)) f.product = oid(product);
  if (isId(customer)) f.customer = oid(customer);
  if (q) {
    const rx = new RegExp(String(q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$and = [{ $or: [{ number: rx }, { productName: rx }, { productCode: rx }, { customerName: rx }] }];
  }
  const rows = await CostingRequest.find(f).sort({ priority: -1, createdAt: -1 }).limit(Math.min(Number(limit) || 200, 500))
    .select('-history -versions.heads').lean();
  const used = await usageCounts(rows.map((r) => r._id));
  return rows.map((r) => {
    const sent = (r.versions || []).find((v) => v.version === r.sentVersion);
    return { ...r, versions: undefined, versionCount: (r.versions || []).length, sent: sent ? { version: sent.version, unitCost: sent.unitCost, unitPrice: sent.unitPrice, minimumPrice: sent.minimumPrice, validUntil: sent.validUntil } : null, used: used.get(S(r._id)) || { quotations: 0, orders: 0 } };
  });
}

export async function getRequest(id) {
  if (!isId(id)) throw notFound();
  const doc = await CostingRequest.findById(id).lean();
  if (!doc) throw notFound();
  return { ...doc, usedOn: await usage(doc._id) };
}

/** Costed offers Sales can apply to a quotation line for this product. */
export async function offersFor({ product, customer }) {
  if (!isId(product)) return [];
  const rows = await CostingRequest.find({ product: oid(product), status: { $in: ['COSTED', 'ACCEPTED'] } }).sort({ sentAt: -1 }).limit(20).lean();
  const today = new Date(new Date().toISOString().slice(0, 10));
  return rows.map((r) => {
    const v = (r.versions || []).find((x) => x.version === r.sentVersion);
    return v && {
      _id: r._id, number: r.number, version: v.version, quantity: r.quantity, customerName: r.customerName,
      unitPrice: v.unitPrice, minimumPrice: v.minimumPrice, validUntil: v.validUntil, expired: Boolean(v.validUntil && v.validUntil < today),
      forThisCustomer: Boolean(customer && S(r.customer) === S(customer)),
    };
  }).filter(Boolean).sort((a, b) => Number(b.forThisCustomer) - Number(a.forThisCustomer));
}

/* ------------------------------------------------------------------------ *
 * Where a costing was used, and what a product actually sells for
 * ------------------------------------------------------------------------ */

const DOCS = [
  { model: 'Quotation', label: 'Quotation', skip: ['CANCELLED', 'SUPERSEDED', 'REVISED', 'DRAFT'] },
  { model: 'SalesOrder', label: 'Sales order', skip: ['CANCELLED'] },
];

async function linesWhere(match, { ordersOnly = false, limit = 500 } = {}) {
  const out = [];
  for (const d of DOCS) {
    if (ordersOnly && d.model !== 'SalesOrder') continue;
    const M = mongoose.models[d.model];
    if (!M) continue;
    const rows = await M.aggregate([
      { $match: { status: { $nin: d.skip }, ...Object.fromEntries(Object.entries(match).map(([k, v]) => [`lines.${k}`, v])) } },
      { $unwind: '$lines' },
      { $match: Object.fromEntries(Object.entries(match).map(([k, v]) => [`lines.${k}`, v])) },
      { $project: { number: 1, status: 1, customer: 1, date: { $ifNull: ['$date', '$createdAt'] }, qty: '$lines.quantity', rate: '$lines.rate', disc: { $ifNull: ['$lines.discountPct', 0] }, costingNumber: '$lines.costingNumber', costingRequest: '$lines.costingRequest' } },
      { $sort: { date: -1 } }, { $limit: limit },
    ]);
    for (const r of rows) out.push({ ...r, docType: d.model, docLabel: d.label, net: r2(Number(r.rate || 0) * (1 - Number(r.disc || 0) / 100)) });
  }
  return out.sort((a, b) => new Date(b.date) - new Date(a.date));
}

async function usage(id, opts) { return linesWhere({ costingRequest: oid(id) }, opts); }

async function usageCounts(ids) {
  const m = new Map();
  if (!ids.length) return m;
  for (const d of DOCS) {
    const M = mongoose.models[d.model];
    if (!M) continue;
    const rows = await M.aggregate([
      { $match: { status: { $nin: d.skip }, 'lines.costingRequest': { $in: ids.map(oid) } } },
      { $unwind: '$lines' }, { $match: { 'lines.costingRequest': { $in: ids.map(oid) } } },
      { $group: { _id: '$lines.costingRequest', docs: { $addToSet: '$_id' } } },
    ]);
    for (const r of rows) {
      const e = m.get(S(r._id)) || { quotations: 0, orders: 0 };
      e[d.model === 'SalesOrder' ? 'orders' : 'quotations'] += r.docs.length;
      m.set(S(r._id), e);
    }
  }
  return m;
}

/** Pure: rate statistics from deal lines (qty-weighted average of net rates). Tested. */
export function rateStats(rows) {
  if (!rows.length) return null;
  const qty = rows.reduce((s, r) => s + Number(r.qty || 0), 0);
  const value = rows.reduce((s, r) => s + Number(r.qty || 0) * r.net, 0);
  return {
    deals: new Set(rows.map((r) => S(r._id))).size, qty: r2(qty),
    min: Math.min(...rows.map((r) => r.net)), max: Math.max(...rows.map((r) => r.net)),
    avg: qty > 0 ? r2(value / qty) : r2(rows.reduce((s, r) => s + r.net, 0) / rows.length),
    last: { rate: rows[0].net, date: rows[0].date, number: rows[0].number },
  };
}

/**
 * "At what rates are we selling this?" — quotations and orders for one
 * product: lowest, highest, average and last rate, by customer, against the
 * Product Master price and the latest costing.
 */
export async function priceSummary(itemId) {
  if (!isId(itemId)) throw notFound('Product not found.');
  const item = await mongoose.models.Item.findById(itemId).select('sku name sellingPrice standardCost').lean();
  if (!item) throw notFound('Product not found.');
  const rows = await linesWhere({ item: oid(itemId) });
  const custIds = [...new Set(rows.map((r) => S(r.customer)).filter(isId))];
  const customers = custIds.length && mongoose.models.Customer
    ? new Map((await mongoose.models.Customer.find({ _id: { $in: custIds.map(oid) } }).select('name').lean()).map((c) => [S(c._id), c.name])) : new Map();
  const quotes = rows.filter((r) => r.docType === 'Quotation');
  const orders = rows.filter((r) => r.docType === 'SalesOrder');
  const byCustomer = [...new Set(orders.map((r) => S(r.customer)))].map((c) => {
    const st = rateStats(orders.filter((r) => S(r.customer) === c));
    return { customer: customers.get(c) || '—', ...st };
  }).sort((a, b) => b.qty - a.qty).slice(0, 15);
  const lastCosting = await CostingRequest.findOne({ product: oid(itemId), sentVersion: { $gt: 0 } }).sort({ sentAt: -1 }).lean();
  const lc = lastCosting && lastCosting.versions.find((v) => v.version === lastCosting.sentVersion);
  const orderStats = rateStats(orders);
  const cost = lc?.unitCost || item.standardCost || null;
  return {
    product: { _id: item._id, sku: item.sku, name: item.name, listPrice: item.sellingPrice || null, standardCost: item.standardCost || null },
    latestCosting: lc ? { _id: lastCosting._id, number: lastCosting.number, version: lc.version, unitCost: lc.unitCost, unitPrice: lc.unitPrice, minimumPrice: lc.minimumPrice, sentAt: lc.sentAt } : null,
    quotations: rateStats(quotes),
    orders: orderStats,
    marginOnOrdersPct: orderStats && cost ? r2(((orderStats.avg - cost) / orderStats.avg) * 100) : null,
    belowFloor: lc ? rows.filter((r) => r.net < lc.minimumPrice).length : 0,
    byCustomer,
    recent: rows.slice(0, 25).map((r) => ({ docType: r.docLabel, number: r.number, date: r.date, status: r.status, customer: customers.get(S(r.customer)) || '—', qty: r.qty, rate: r.rate, discountPct: r.disc, net: r.net, costingNumber: r.costingNumber || null })),
  };
}

/* ------------------------------------------------------------------------ *
 * Quotation / order lines that cite a costing (called from hydrateLines)
 * ------------------------------------------------------------------------ */

export async function linkCostingOnLines(lines = []) {
  const ids = [...new Set(lines.map((l) => l.costingRequest).filter(Boolean).map(S))];
  if (!ids.length) return lines;
  if (ids.some((x) => !isId(x))) throw bad('A line refers to a costing request that is not valid.');
  const reqs = new Map((await CostingRequest.find({ _id: { $in: ids.map(oid) } }).select('number status product sentVersion').lean()).map((r) => [S(r._id), r]));
  const out = lines.map((l) => {
    if (!l.costingRequest) return l;
    const r = reqs.get(S(l.costingRequest));
    if (!r) throw bad('A line refers to a costing request that was not found.');
    if (!['COSTED', 'ACCEPTED'].includes(r.status)) throw conflict(`${r.number} is ${r.status.toLowerCase().replace('_', ' ')} — only a costing sent to sales can be quoted from.`);
    if (r.product && S(r.product) !== S(l.item)) throw conflict(`${r.number} was costed for a different product than this line.`);
    return { ...l, costingRequest: r._id, costingNumber: r.number, costingVersion: r.sentVersion };
  });
  await CostingRequest.updateMany({ _id: { $in: ids.map(oid) }, status: 'COSTED' }, { $set: { status: 'ACCEPTED', acceptedAt: new Date() } });
  return out;
}

export default {
  createRequest, requestRevision, cancelRequest, addComment, takeRequest, rejectRequest, saveVersion, sendToSales,
  listRequests, getRequest, offersFor, priceSummary, linkCostingOnLines, computeManual, rateStats,
};
