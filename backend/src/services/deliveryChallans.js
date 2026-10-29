import mongoose from 'mongoose';
import { DeliveryChallan, DC_SOURCES, DC_PURPOSES } from '../models/index.js';
import { nextNumber } from './numberSeries.js';
import { recordAudit } from './audit.js';
import { round2 } from '../utils/totals.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/**
 * Delivery challans raised in Finance.
 *
 *   MANUAL         a party and lines typed in (items from the master or described).
 *   SALES_ORDER    lines from the order, never beyond ordered − dispatched − other live challans.
 *   SHIPMENT       a dispatch already issues its own challan when it posts (Shipment.challanNumber):
 *                  that challan is pointed at, not issued a second time.
 *   SALES_INVOICE  lines from the invoice. An invoice raised from a shipment already has the
 *                  shipment's challan — pointed at. One live Finance challan per invoice.
 *   GATE_PASS      the RGP / NRGP's lines and party (the challan job work needs). One live challan
 *                  per pass, linked both ways; cancelling the pass cancels it.
 *
 * No challan moves stock: the gate pass or the shipment did, and the challan says which. Numbers
 * come from the same DC series as the dispatch challans, so a number is never used twice.
 * The same form sent twice (request key) makes one challan.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const isId = (v) => /^[a-f0-9]{24}$/i.test(S(v));
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const txt = (v, n = 200) => (v == null ? '' : String(v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n));
const err409 = (message, code, details) => Object.assign(conflict(message), { code, details });

const ACTIVE = { $ne: 'CANCELLED' };
const LIVE_SHIPMENT = ['POSTED', 'COMPLETED'];
const PURPOSE_OF_REASON = { JOB_WORK: 'JOB_WORK', PLATING: 'JOB_WORK', REPAIR: 'REPAIR', CALIBRATION: 'REPAIR', TRIAL: 'SUPPLY_ON_APPROVAL', EXHIBITION: 'EXHIBITION', LOAN: 'OTHER', SAMPLE: 'SAMPLE', SCRAP_SALE: 'SUPPLY', FREE_REPLACEMENT: 'SUPPLY', WARRANTY: 'REPAIR', GIFT: 'OTHER', DISPOSAL: 'OTHER', OTHER: 'OTHER' };

const addressText = (a) => (typeof a === 'string' ? a : [a?.line1, a?.line2, a?.city, a?.state, a?.pincode].filter(Boolean).join(', '));
async function uomCodes(ids) {
  const refs = [...new Set(ids.map(S).filter(isId))];
  if (!refs.length) return new Map();
  return new Map((await M('Uom').find({ _id: { $in: refs.map(oid) } }).select('code').lean()).map((u) => [S(u._id), u.code]));
}
const uomOf = (codes, u) => (isId(u) ? codes.get(S(u)) || '' : txt(u, 20));

/* -------------------------------------------------------------------------- *
 * What a source already has, and what a new challan for it would carry
 * -------------------------------------------------------------------------- */

/** An existing challan for this source, if any: a dispatch challan or a live Finance one. */
async function existingFor(source, id) {
  if (source === 'SHIPMENT') {
    const sh = await M('Shipment').findById(id).select('number challanNumber status').lean();
    if (sh?.challanNumber) return { kind: 'DISPATCH', number: sh.challanNumber, shipment: sh._id, shipmentNumber: sh.number, printPath: `/print/shipments/${sh._id}` };
    return null;
  }
  if (source === 'SALES_INVOICE') {
    const inv = await M('SalesInvoice').collection.findOne({ _id: oid(id) }, { projection: { number: 1, deliveryChallan: 1, 'soBilling.shipment': 1, 'woBilling.shipment': 1 } });
    const shipId = inv?.soBilling?.shipment || inv?.woBilling?.shipment;
    if (shipId) {
      const sh = await M('Shipment').findById(shipId).select('number challanNumber').lean();
      if (sh?.challanNumber) return { kind: 'DISPATCH', number: sh.challanNumber, shipment: sh._id, shipmentNumber: sh.number, printPath: `/print/shipments/${sh._id}` };
    }
    const live = await DeliveryChallan.findOne({ activeKey: `INV:${S(id)}` }).select('number status').lean();
    return live ? { kind: 'FINANCE', number: live.number, id: live._id, status: live.status, printPath: `/print/delivery-challans/${live._id}` } : null;
  }
  if (source === 'GATE_PASS') {
    const live = await DeliveryChallan.findOne({ activeKey: `GP:${S(id)}` }).select('number status').lean();
    return live ? { kind: 'FINANCE', number: live.number, id: live._id, status: live.status, printPath: `/print/delivery-challans/${live._id}` } : null;
  }
  return null;
}

/** Per sales-order line: ordered, dispatched (posted shipments), on other live challans, open. */
async function orderPosition(soId, excludeId) {
  const so = await M('SalesOrder').findById(soId).populate('customer', 'name gstin billingAddress shippingAddress stateCode').populate('lines.item', 'sku name hsnSac hsnCode uom').lean();
  if (!so) throw notFound('Sales order not found');
  if (['CANCELLED', 'DRAFT'].includes(so.status)) throw conflict(`${so.number} is ${String(so.status).toLowerCase()} — a challan goes with a confirmed order.`);
  const shipped = await M('Shipment').aggregate([
    { $match: { salesOrder: so._id, status: { $in: LIVE_SHIPMENT } } }, { $unwind: '$lines' },
    { $group: { _id: '$lines.salesOrderLine', qty: { $sum: '$lines.quantity' } } },
  ]);
  const onDc = await DeliveryChallan.aggregate([
    { $match: { salesOrder: so._id, status: ACTIVE, ...(excludeId ? { _id: { $ne: oid(excludeId) } } : {}) } }, { $unwind: '$lines' },
    { $group: { _id: '$lines.salesOrderLine', qty: { $sum: '$lines.quantity' } } },
  ]);
  const sh = new Map(shipped.map((r) => [S(r._id), r.qty]));
  const dc = new Map(onDc.map((r) => [S(r._id), r.qty]));
  const codes = await uomCodes((so.lines || []).map((l) => l.uom || l.item?.uom));
  return {
    so,
    lines: (so.lines || []).map((l) => {
      const ordered = round2(l.quantity);
      const dispatched = round2(sh.get(S(l._id)) || 0);
      const challaned = round2(dc.get(S(l._id)) || 0);
      return {
        salesOrderLine: l._id, item: l.item?._id || l.item, sku: l.item?.sku || '', description: l.description || l.item?.name || '',
        hsn: l.hsnSac || l.item?.hsnSac || l.item?.hsnCode || '', uom: uomOf(codes, l.uom || l.item?.uom), rate: round2(l.rate || 0),
        ordered, dispatched, challaned, open: round2(Math.max(0, ordered - dispatched - challaned)),
      };
    }),
  };
}

/** What a new challan from `source` would carry. Refuses where one already exists. */
export async function prepare({ source, id, excludeId } = {}) {
  if (!DC_SOURCES.includes(source)) throw badRequest('Choose what the challan is for.');
  if (source === 'MANUAL') return { source, lines: [] };
  if (!isId(id)) throw badRequest('Choose the document the challan is for.');
  const existing = await existingFor(source, id);
  /* Only a Finance draft being edited or issued may match itself; a dispatch challan never does. */
  const itself = existing?.kind === 'FINANCE' && excludeId && S(existing.id) === S(excludeId);
  if (existing && !itself) {
    throw err409(existing.kind === 'DISPATCH'
      ? `This already has delivery challan ${existing.number} (issued with dispatch ${existing.shipmentNumber}). Print that one — a second challan for the same goods is not issued.`
      : `This already has delivery challan ${existing.number} (${existing.status === 'POSTED' ? 'issued' : String(existing.status).toLowerCase()}). Open that one, or cancel it first.`, 'DC_EXISTS', existing);
  }

  if (source === 'SHIPMENT') {
    const sh = await M('Shipment').findById(id).select('number status').lean();
    if (!sh) throw notFound('Dispatch not found');
    throw err409(`${sh.number} has no challan yet — the dispatch desk issues it when the shipment is posted.`, 'DC_FROM_DISPATCH');
  }

  if (source === 'SALES_ORDER') {
    const { so, lines } = await orderPosition(id, excludeId);
    const c = so.customer || {};
    return {
      source, salesOrder: so._id, salesOrderNumber: so.number, purpose: 'SUPPLY', customer: c._id,
      party: { name: c.name, address: addressText(c.shippingAddress || c.billingAddress), gstin: c.gstin, stateCode: c.stateCode || c.billingAddress?.stateCode },
      lines: lines.filter((l) => l.open > 0).map((l) => ({ ...l, quantity: l.open, max: l.open })),
      position: lines,
    };
  }

  if (source === 'SALES_INVOICE') {
    const inv = await M('SalesInvoice').findById(id).populate('customer', 'name gstin billingAddress shippingAddress stateCode').populate('lines.item', 'sku name hsnSac hsnCode uom').lean();
    if (!inv) throw notFound('Invoice not found');
    if (inv.status !== 'POSTED') throw conflict(`${inv.number} is ${String(inv.status).toLowerCase()} — a challan goes with a posted invoice.`);
    const codes = await uomCodes((inv.lines || []).map((l) => l.uom || l.item?.uom));
    const c = inv.customer || {};
    return {
      source, salesInvoice: inv._id, salesInvoiceNumber: inv.number, salesOrder: inv.salesOrder || undefined, purpose: 'SUPPLY', customer: c._id,
      party: { name: c.name, address: addressText(c.shippingAddress || c.billingAddress), gstin: c.gstin, stateCode: c.stateCode || c.billingAddress?.stateCode },
      lines: (inv.lines || []).map((l) => ({
        item: l.item?._id || l.item, sku: l.item?.sku || '', description: l.description || l.item?.name || '', hsn: l.hsnCode || l.item?.hsnSac || l.item?.hsnCode || '',
        uom: uomOf(codes, l.uom || l.item?.uom), quantity: round2(l.quantity), max: round2(l.quantity), rate: round2(l.rate || 0),
      })),
    };
  }

  /* GATE_PASS */
  const gp = await M('GatePass').findById(id).populate('lines.item', 'sku name hsnSac hsnCode').populate('lines.uom', 'code')
    .populate('party.supplier', 'name gstin billingAddress address stateCode').populate('party.customer', 'name gstin billingAddress stateCode').lean();
  if (!gp) throw notFound('Gate pass not found');
  if (!['APPROVED', 'POSTED', 'CLOSED'].includes(gp.status)) throw conflict(`${gp.number} is ${String(gp.status).toLowerCase().replace(/_/g, ' ')} — a challan goes with an approved or issued gate pass.`);
  const p = gp.party?.supplier || gp.party?.customer || {};
  return {
    source, gatePass: gp._id, gatePassNumber: gp.number, purpose: PURPOSE_OF_REASON[gp.reason] || 'OTHER',
    returnable: gp.type === 'RGP', expectedReturnDate: gp.type === 'RGP' ? gp.expectedReturnDate : undefined,
    supplier: gp.party?.supplier?._id, customer: gp.party?.customer?._id, warehouse: gp.warehouse,
    party: { name: gp.party?.name || p.name, address: gp.party?.address || addressText(p.billingAddress || p.address), gstin: gp.party?.gstin || p.gstin, stateCode: p.stateCode || p.billingAddress?.stateCode, contact: gp.party?.contact },
    vehicleNumber: gp.vehicleNumber, transporter: gp.transporter,
    lines: (gp.lines || []).map((l) => ({
      item: l.item?._id || l.item, gatePassLine: l._id, sku: l.item?.sku || '', description: l.description || l.item?.name || '', hsn: l.item?.hsnSac || l.item?.hsnCode || '',
      uom: l.uom?.code || '', quantity: round2(l.quantity), max: round2(l.quantity), rate: round2(Number(l.declaredValue || l.value || 0) / (Number(l.quantity) || 1)),
    })),
  };
}

/* -------------------------------------------------------------------------- *
 * Writing
 * -------------------------------------------------------------------------- */

/** Pure: checks the lines typed or adjusted on the form against what the source allows. Tested. */
export function cleanLines(input = [], { source, allowed = [] } = {}) {
  if (!Array.isArray(input) || !input.length) throw badRequest('A challan needs at least one line.');
  if (input.length > 200) throw badRequest('A challan takes up to 200 lines.');
  const byKey = new Map(allowed.map((a) => [S(a.salesOrderLine || a.gatePassLine || a.item), a]));
  const out = input.map((l, i) => {
    const quantity = round2(Number(l.quantity));
    if (!Number.isFinite(quantity) || quantity <= 0) throw badRequest(`Line ${i + 1}: enter a quantity above zero.`);
    const rate = l.rate === '' || l.rate == null ? 0 : round2(Number(l.rate));
    if (!Number.isFinite(rate) || rate < 0) throw badRequest(`Line ${i + 1}: the rate must be zero or more.`);
    if (source === 'MANUAL') {
      const description = txt(l.description, 300);
      if (!isId(l.item) && !description) throw badRequest(`Line ${i + 1}: choose an item or describe the goods.`);
      return { item: isId(l.item) ? l.item : undefined, sku: txt(l.sku, 60), description, hsn: txt(l.hsn, 10), uom: txt(l.uom, 20) || 'NOS', quantity, rate, value: round2(quantity * rate), batchNo: txt(l.batchNo, 60) || undefined, serialNo: txt(l.serialNo, 120) || undefined };
    }
    const key = S(l.salesOrderLine || l.gatePassLine || l.item);
    const a = byKey.get(key);
    if (!a) throw badRequest(`Line ${i + 1} is not on the ${source === 'SALES_ORDER' ? 'sales order' : source === 'GATE_PASS' ? 'gate pass' : 'invoice'}.`);
    if (quantity > a.max + 1e-9) throw conflict(`Line ${i + 1} (${a.sku || a.description}): at most ${a.max} can go on this challan, ${quantity} entered.`);
    return { item: a.item, sku: a.sku, description: a.description, hsn: a.hsn, uom: a.uom, salesOrderLine: a.salesOrderLine, gatePassLine: a.gatePassLine, quantity, rate: a.rate, value: round2(quantity * a.rate), batchNo: txt(l.batchNo, 60) || undefined, serialNo: txt(l.serialNo, 120) || undefined };
  });
  const keys = out.map((l) => S(l.salesOrderLine || l.gatePassLine)).filter(Boolean);
  if (new Set(keys).size !== keys.length) throw badRequest('The same line appears twice on the challan.');
  return out;
}

const pickTransport = (b) => ({
  vehicleNumber: txt(b.vehicleNumber, 20).toUpperCase().replace(/\s+/g, '') || undefined, transporter: txt(b.transporter, 120) || undefined,
  lrNumber: txt(b.lrNumber, 40) || undefined, lrDate: b.lrDate ? new Date(b.lrDate) : undefined,
  ewayBillNumber: txt(b.ewayBillNumber, 20).replace(/\s+/g, '') || undefined, remarks: txt(b.remarks, 1000) || undefined,
});

async function partyFrom(body, base = {}) {
  const party = { ...(base.party || {}), ...(body.party || {}) };
  let customer = base.customer;
  let supplier = base.supplier;
  if (body.source === 'MANUAL' || !base.party) {
    if (isId(body.customer)) {
      const c = await M('Customer').findById(body.customer).select('name gstin billingAddress shippingAddress stateCode').lean();
      if (!c) throw badRequest('That customer was not found.');
      customer = c._id; party.name ||= c.name; party.gstin ||= c.gstin; party.address ||= addressText(c.shippingAddress || c.billingAddress);
    } else if (isId(body.supplier)) {
      const s = await M('Supplier').findById(body.supplier).select('name gstin billingAddress address stateCode').lean();
      if (!s) throw badRequest('That supplier was not found.');
      supplier = s._id; party.name ||= s.name; party.gstin ||= s.gstin; party.address ||= addressText(s.billingAddress || s.address);
    }
  }
  const clean = { name: txt(party.name, 160), address: txt(party.address, 400), gstin: txt(party.gstin, 15).toUpperCase() || undefined, stateCode: txt(party.stateCode, 2) || undefined, contact: txt(party.contact, 120) || undefined };
  if (!clean.name) throw badRequest('Say who the goods are going to (the consignee).');
  if (clean.gstin && !/^[0-9]{2}[A-Z0-9]{13}$/.test(clean.gstin)) throw badRequest('The consignee GSTIN is not in the 15-character format.');
  return { party: clean, customer, supplier };
}

export async function createChallan({ body = {}, actor }) {
  const requestKey = body.requestKey ? txt(body.requestKey, 80) : undefined;
  if (requestKey && actor?._id) {
    const again = await DeliveryChallan.findOne({ createdBy: actor._id, requestKey });
    if (again) return again;
  }
  const source = DC_SOURCES.includes(body.source) ? body.source : 'MANUAL';
  const id = body.salesOrder || body.salesInvoice || body.gatePass || body.shipment;
  const base = await prepare({ source, id: source === 'SALES_ORDER' ? body.salesOrder : source === 'SALES_INVOICE' ? body.salesInvoice : source === 'GATE_PASS' ? body.gatePass : id });
  const lines = cleanLines(body.lines?.length ? body.lines : base.lines, { source, allowed: base.lines });
  const { party, customer, supplier } = await partyFrom({ ...body, source }, source === 'MANUAL' ? {} : base);
  const purpose = DC_PURPOSES.includes(body.purpose) ? body.purpose : base.purpose || 'SUPPLY';
  const returnable = source === 'GATE_PASS' ? Boolean(base.returnable) : Boolean(body.returnable);
  const expectedReturnDate = returnable ? (base.expectedReturnDate || (body.expectedReturnDate ? new Date(body.expectedReturnDate) : undefined)) : undefined;
  if (returnable && !expectedReturnDate) throw badRequest('A returnable challan needs the date the goods are due back.');

  const activeKey = source === 'GATE_PASS' ? `GP:${S(base.gatePass)}` : source === 'SALES_INVOICE' ? `INV:${S(base.salesInvoice)}` : undefined;
  let doc;
  try {
    doc = await DeliveryChallan.create({
      number: await nextNumber('DeliveryChallan'), date: body.date ? new Date(body.date) : new Date(), source, purpose, returnable, expectedReturnDate,
      customer, supplier, party,
      salesOrder: base.salesOrder, salesOrderNumber: base.salesOrderNumber, salesInvoice: base.salesInvoice, salesInvoiceNumber: base.salesInvoiceNumber,
      gatePass: base.gatePass, gatePassNumber: base.gatePassNumber, warehouse: base.warehouse, activeKey,
      lines, totalValue: round2(lines.reduce((s, l) => s + l.value, 0)),
      ...pickTransport({ vehicleNumber: base.vehicleNumber, transporter: base.transporter, ...body }),
      status: 'DRAFT', requestKey, createdBy: actor?._id,
    });
  } catch (e) {
    if (e?.code === 11000 && requestKey) {
      const again = await DeliveryChallan.findOne({ createdBy: actor?._id, requestKey });
      if (again) return again;
    }
    if (e?.code === 11000 && activeKey) {
      const live = await DeliveryChallan.findOne({ activeKey }).select('number status').lean();
      throw err409(`This already has delivery challan ${live?.number || ''} — open that one, or cancel it first.`, 'DC_EXISTS', live ? { kind: 'FINANCE', id: live._id, number: live.number } : undefined);
    }
    throw e;
  }
  await recordAudit({ action: 'CREATE', module: 'accounts', entityType: 'DeliveryChallan', entityId: doc._id, entityNumber: doc.number, actor,
    message: `Delivery challan (${source.toLowerCase().replace(/_/g, ' ')}${base.gatePassNumber || base.salesInvoiceNumber || base.salesOrderNumber ? ` ${base.gatePassNumber || base.salesInvoiceNumber || base.salesOrderNumber}` : ''}) to ${party.name}: ${lines.length} line(s), ₹${doc.totalValue}` });
  return doc;
}

export async function updateChallan({ id, body = {}, actor }) {
  const doc = await DeliveryChallan.findById(id);
  if (!doc) throw notFound('Delivery challan not found');
  if (doc.status !== 'DRAFT') throw conflict(`${doc.number} is ${doc.status === 'POSTED' ? 'issued' : String(doc.status).toLowerCase()} — only a draft is edited.`);
  if (body.lines) {
    const base = await prepare({ source: doc.source, id: doc.gatePass || doc.salesInvoice || doc.salesOrder, excludeId: doc._id });
    doc.lines = cleanLines(body.lines, { source: doc.source, allowed: base.lines });
    doc.totalValue = round2(doc.lines.reduce((s, l) => s + l.value, 0));
  }
  if (doc.source === 'MANUAL' && (body.party || body.customer || body.supplier)) {
    const p = await partyFrom({ ...body, source: 'MANUAL' });
    doc.party = p.party; doc.customer = p.customer; doc.supplier = p.supplier;
  }
  if (body.purpose && DC_PURPOSES.includes(body.purpose)) doc.purpose = body.purpose;
  Object.assign(doc, Object.fromEntries(Object.entries(pickTransport({ ...doc.toObject(), ...body })).filter(([, v]) => v !== undefined)));
  doc.updatedBy = actor?._id;
  await doc.save();
  await recordAudit({ action: 'UPDATE', module: 'accounts', entityType: 'DeliveryChallan', entityId: doc._id, entityNumber: doc.number, actor, message: 'Draft challan edited' });
  return doc;
}

/** Issues the challan: it can be printed and handed over. Once only; the source is checked again. */
export async function issueChallan({ id, actor }) {
  const doc = await DeliveryChallan.findById(id).lean();
  if (!doc) throw notFound('Delivery challan not found');
  if (doc.status === 'POSTED') return DeliveryChallan.findById(id);
  if (doc.status !== 'DRAFT') throw conflict(`${doc.number} is ${String(doc.status).toLowerCase()}.`);
  /* The source may have moved on since the draft: re-check what may still go on a challan. */
  if (doc.source !== 'MANUAL') {
    const base = await prepare({ source: doc.source, id: doc.gatePass || doc.salesInvoice || doc.salesOrder, excludeId: doc._id });
    cleanLines(doc.lines.map((l) => ({ ...l, salesOrderLine: l.salesOrderLine, gatePassLine: l.gatePassLine })), { source: doc.source, allowed: base.lines });
  }
  const now = new Date();
  const claim = await DeliveryChallan.updateOne({ _id: doc._id, status: 'DRAFT' }, { $set: { status: 'POSTED', postedAt: now, postedBy: actor?._id } });
  if (!claim.modifiedCount) return DeliveryChallan.findById(id);
  /* Link back, so the gate pass and the invoice show their challan. */
  if (doc.gatePass) await M('GatePass').updateOne({ _id: doc.gatePass }, { $set: { deliveryChallan: doc._id, deliveryChallanNumber: doc.number } });
  if (doc.salesInvoice) await M('SalesInvoice').collection.updateOne({ _id: oid(doc.salesInvoice), deliveryChallan: { $in: [null, undefined] } }, { $set: { deliveryChallan: doc._id } });
  await recordAudit({ action: 'POST', module: 'accounts', entityType: 'DeliveryChallan', entityId: doc._id, entityNumber: doc.number, actor, message: `Issued to ${doc.party?.name}${doc.gatePassNumber ? ` for ${doc.gatePassNumber}` : ''}` });
  return DeliveryChallan.findById(id);
}

export async function cancelChallan({ id, reason, actor }) {
  const why = txt(reason, 500);
  if (why.length < 5) throw badRequest('Say why the challan is cancelled (at least 5 characters).');
  const doc = await DeliveryChallan.findById(id).lean();
  if (!doc) throw notFound('Delivery challan not found');
  if (doc.status === 'CANCELLED') return DeliveryChallan.findById(id);
  const claim = await DeliveryChallan.updateOne({ _id: doc._id, status: { $ne: 'CANCELLED' } }, { $set: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: actor?._id, cancelReason: why }, $unset: { activeKey: '' } });
  if (!claim.modifiedCount) return DeliveryChallan.findById(id);
  if (doc.gatePass) await M('GatePass').updateOne({ _id: doc.gatePass, deliveryChallan: doc._id }, { $unset: { deliveryChallan: '', deliveryChallanNumber: '' } });
  if (doc.salesInvoice) await M('SalesInvoice').collection.updateOne({ _id: oid(doc.salesInvoice), deliveryChallan: doc._id }, { $unset: { deliveryChallan: '' } });
  await recordAudit({ action: 'CANCEL', module: 'accounts', entityType: 'DeliveryChallan', entityId: doc._id, entityNumber: doc.number, actor, message: `Cancelled: ${why}` });
  return DeliveryChallan.findById(id);
}

/* -------------------------------------------------------------------------- *
 * Reading
 * -------------------------------------------------------------------------- */

/** Which stock document moved the goods this challan describes, in plain words. */
function stockNote(d) {
  if (d.gatePassNumber) return `Stock moved by gate pass ${d.gatePassNumber}.`;
  if (d.source === 'SALES_INVOICE' || d.source === 'SALES_ORDER') return 'No stock movement on this challan — goods leave stock through the dispatch desk.';
  return 'No stock movement — a manual challan is the document only. Material leaving stock goes out on a gate pass or a dispatch.';
}

export async function listChallans({ status, source, q, limit = 100 } = {}) {
  const f = {};
  if (status && status !== 'ALL') f.status = { $in: String(status).split(',') };
  if (source && DC_SOURCES.includes(source)) f.source = source;
  if (q) {
    const rx = new RegExp(String(q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ number: rx }, { 'party.name': rx }, { gatePassNumber: rx }, { salesInvoiceNumber: rx }, { salesOrderNumber: rx }];
  }
  const rows = await DeliveryChallan.find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 100, 300)).select('-lines.serialNo').lean();
  return rows.map((d) => ({ ...d, lineCount: (d.lines || []).length, totalQty: round2((d.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0)), lines: undefined, stockNote: stockNote(d) }));
}

export async function getChallan(id) {
  if (!isId(id)) throw notFound('Delivery challan not found');
  const d = await DeliveryChallan.findById(id).populate('postedBy', 'name').populate('createdBy', 'name').populate('cancelledBy', 'name').lean();
  if (!d) throw notFound('Delivery challan not found');
  return { ...d, stockNote: stockNote(d) };
}

/** Documents a challan can be raised from, each with the challan it already has (if any). */
export async function sources({ type, q, limit = 30 } = {}) {
  const rx = q ? new RegExp(String(q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const n = Math.min(Number(limit) || 30, 100);
  if (type === 'GATE_PASS') {
    const rows = await M('GatePass').find({ status: { $in: ['APPROVED', 'POSTED', 'CLOSED'] }, ...(rx ? { $or: [{ number: rx }, { 'party.name': rx }] } : {}) })
      .sort({ createdAt: -1 }).limit(n).select('number type status party.name date expectedReturnDate deliveryChallanNumber totalDeclaredValue').lean();
    const live = new Map((await DeliveryChallan.find({ activeKey: { $in: rows.map((r) => `GP:${S(r._id)}`) } }).select('number activeKey status').lean()).map((d) => [d.activeKey, d]));
    return rows.map((r) => ({ id: r._id, number: r.number, label: `${r.type} · ${r.party?.name || '—'}`, status: r.status, date: r.date, challan: live.get(`GP:${S(r._id)}`)?.number || null }));
  }
  if (type === 'SALES_INVOICE') {
    const rows = await M('SalesInvoice').find({ status: 'POSTED', ...(rx ? { number: rx } : {}) }).sort({ createdAt: -1 }).limit(n).populate('customer', 'name').select('number date customer grandTotal').lean();
    const out = [];
    for (const r of rows) {
      const ex = await existingFor('SALES_INVOICE', r._id);
      out.push({ id: r._id, number: r.number, label: r.customer?.name || '—', date: r.date, challan: ex?.number || null, challanKind: ex?.kind || null });
    }
    return out;
  }
  if (type === 'SALES_ORDER') {
    const rows = await M('SalesOrder').find({ status: { $nin: ['DRAFT', 'CANCELLED', 'CLOSED'] }, ...(rx ? { number: rx } : {}) }).sort({ createdAt: -1 }).limit(n).populate('customer', 'name').select('number date customer status').lean();
    return rows.map((r) => ({ id: r._id, number: r.number, label: r.customer?.name || '—', status: r.status, date: r.date }));
  }
  if (type === 'SHIPMENT') {
    const rows = await M('Shipment').find({ status: { $in: LIVE_SHIPMENT }, ...(rx ? { $or: [{ number: rx }, { challanNumber: rx }] } : {}) }).sort({ createdAt: -1 }).limit(n).populate('customer', 'name').select('number challanNumber customer status dispatchedAt salesOrderNumber').lean();
    return rows.map((r) => ({ id: r._id, number: r.number, label: `${r.customer?.name || '—'}${r.salesOrderNumber ? ` · ${r.salesOrderNumber}` : ''}`, status: r.status, date: r.dispatchedAt, challan: r.challanNumber || null, challanKind: r.challanNumber ? 'DISPATCH' : null, printPath: r.challanNumber ? `/print/shipments/${r._id}` : null }));
  }
  throw badRequest('Choose a source: GATE_PASS, SALES_INVOICE, SALES_ORDER or SHIPMENT.');
}

export default { prepare, createChallan, updateChallan, issueChallan, cancelChallan, listChallans, getChallan, sources, cleanLines };
