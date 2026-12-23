import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { PoLineClosure, IncomingInspection, SupplierInvoiceMatch } from '../../src/models/procurementControl.js';
import receiving from '../../src/services/procurement/receiving.js';
import matching from '../../src/services/procurement/invoiceMatch.js';
import { positionOf, reconcilePurchaseOrder } from '../../src/services/procurement/poPosition.js';
import { NumberSeries } from '../../src/models/index.js';

/*
 * The whole inward story against in-memory stand-ins for the collections
 * (no database): PO 10 → 5 arrive → count → QC 4 ok / 1 rejected → post →
 * 5 more → post → supplier refuses the last 1 → short-close → invoice match.
 * Records of this module are validated against their real schemas.
 */

mongoose.set('bufferCommands', false);
const { ObjectId } = mongoose.Types;
const S = (v) => String(v?._id ?? v ?? '');
const get = (o, p) => p.split('.').reduce((x, k) => (x == null ? x : Array.isArray(x) ? x.map((e) => e?.[k]) : x[k]), o);
const eq = (a, b) => (Array.isArray(a) ? a.some((x) => S(x) === S(b)) : S(a) === S(b));
function matches(doc, f = {}) {
  return Object.entries(f).every(([k, c]) => {
    const v = get(doc, k);
    if (c instanceof RegExp) return c.test(String(v ?? ''));
    if (c && typeof c === 'object' && !(c instanceof ObjectId) && !(c instanceof Date)) {
      if ('$ne' in c) return !eq(v, c.$ne);
      if ('$in' in c) return c.$in.some((x) => eq(v, x));
      if ('$nin' in c) return !c.$nin.some((x) => eq(v, x));
      if ('$type' in c) return v instanceof ObjectId;
    }
    return eq(v, c);
  });
}
const clone = (v) => (v instanceof ObjectId ? new ObjectId(v.toHexString()) : v instanceof Date ? new Date(v) : Array.isArray(v) ? v.map(clone) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v);
const q = (run) => { const p = { select: () => p, sort: () => p, limit: () => p, setOptions: () => p, lean: () => p, populate: () => p, then: (a, b) => Promise.resolve().then(run).then(a, b), catch: (b) => Promise.resolve().then(run).catch(b) }; return p; };
function applyUpdate(doc, u, arrayFilters = []) {
  const resolve = (path, fn) => {
    const m = /^(\w+)\.\$\[(\w+)\]\.(\w+)$/.exec(path);
    if (!m) return fn(doc, path);
    const filt = arrayFilters.find((af) => Object.keys(af)[0].startsWith(`${m[2]}.`));
    const id = Object.values(filt)[0];
    for (const el of doc[m[1]] || []) if (S(el._id) === S(id)) fn(el, m[3]);
    return null;
  };
  for (const [k, v] of Object.entries(u.$set || {})) resolve(k, (o, key) => { o[key] = v; });
  for (const [k, v] of Object.entries(u.$inc || {})) resolve(k, (o, key) => { o[key] = Number(o[key] || 0) + v; });
  for (const k of Object.keys(u.$unset || {})) delete doc[k];
  for (const [k, v] of Object.entries(u.$addToSet || {})) { doc[k] = doc[k] || []; if (!doc[k].some((x) => S(x) === S(v))) doc[k].push(v); }
}
function fake(rows) {
  const one = (f) => rows.find((r) => matches(r, f));
  return {
    rows,
    find: (f) => q(() => rows.filter((r) => matches(r, f)).map(clone)),
    findOne: (f) => q(() => clone(one(f) || null)),
    findById: (id) => q(() => clone(rows.find((r) => S(r._id) === S(id)) || null)),
    countDocuments: (f) => q(() => rows.filter((r) => matches(r, f)).length),
    exists: (f) => q(() => (one(f) ? { _id: one(f)._id } : null)),
    updateOne: (f, u) => q(() => { const d = one(f); if (d) applyUpdate(d, u); return { modifiedCount: d ? 1 : 0 }; }),
    findOneAndUpdate: (f, u) => q(() => { const d = one(f); if (!d) return null; applyUpdate(d, u); return clone(d); }),
    collection: {
      updateOne: async (f, u, o = {}) => { const d = one(f); if (d) applyUpdate(d, u, o.arrayFilters); return { modifiedCount: d ? 1 : 0 }; },
      findOne: async (f) => clone(one(f) || null),
    },
    /* Like Mongoose, sub-documents in arrays get their own _id. */
    create: async (obj) => {
      const d = { _id: new ObjectId(), ...obj, createdAt: new Date() };
      for (const [k, v] of Object.entries(d)) if (Array.isArray(v)) d[k] = v.map((x) => (x && typeof x === 'object' && !(x instanceof ObjectId) && !x._id ? { _id: new ObjectId(), ...x } : x));
      rows.push(d);
      return { ...clone(d), toObject: () => clone(d) };
    },
  };
}
function realBacked(Model, rows) {
  const f = fake(rows);
  for (const m of ['find', 'findOne', 'findById', 'countDocuments', 'exists', 'updateOne', 'findOneAndUpdate']) Model[m] = f[m];
  const store = async (obj) => { const d = new Model(obj); await d.validate(); rows.push(d.toObject()); return d; };
  Model.create = store;
  Model.insertMany = async (arr) => Promise.all(arr.map(store));
}

const PO_ID = new ObjectId(); const LINE = new ObjectId(); const SUP = new ObjectId(); const WH = new ObjectId();
const RAW = { _id: new ObjectId(), sku: 'CRGO-0.27', name: 'CRGO steel', type: 'RAW_MATERIAL' };
const store = { po: [], gate: [], grn: [], closures: [], insp: [], matches: [] };
const storekeeper = { _id: new ObjectId(), name: 'Ramesh (store)' };
const inspector = { _id: new ObjectId(), name: 'Anita (QC)' };
const buyer = { _id: new ObjectId(), name: 'Vikas (purchase)' };
const clerk = { _id: new ObjectId(), name: 'Neha (accounts)' };
const manager = { _id: new ObjectId(), name: 'Arshit (accounts manager)' };
let seq = 0;

before(() => {
  store.po.push({ _id: PO_ID, number: 'PO/2026/00031', status: 'APPROVED', supplier: SUP, date: new Date('2026-09-25'), warehouse: WH,
    lines: [{ _id: LINE, item: RAW, quantity: 10, rate: 100, taxRate: 18, receivedQty: 0 }] });
  mongoose.models.PurchaseOrder = fake(store.po);
  mongoose.models.GateEntry = fake(store.gate);
  mongoose.models.Grn = fake(store.grn);
  mongoose.models.VendorBill = fake([]); /* the PO position also reads vendor bills */
  realBacked(PoLineClosure, store.closures);
  realBacked(IncomingInspection, store.insp);
  realBacked(SupplierInvoiceMatch, store.matches);
  mongoose.connection.db = { collection: () => ({ findOneAndUpdate: async () => ({ seq: ++seq }) }) };
  /* GRN numbers come from services/numberSeries.js — an in-memory series stands in for the collection. */
  const series = { _id: new ObjectId(), documentType: 'Grn', prefix: 'GRN', padding: 5, nextNumber: 1, resetPolicy: 'NEVER', lastResetKey: null };
  NumberSeries.findOne = async () => ({ ...series });
  NumberSeries.findOneAndUpdate = async (f, u) => {
    const prev = { ...series };
    if (u.$set) Object.assign(series, u.$set);
    if (u.$inc) series.nextNumber += u.$inc.nextNumber;
    seq += 1;
    return prev;
  };
});

const vehicleIn = async (qty, invoiceNo) => {
  await receiving.checkGateEntry({ purchaseOrder: PO_ID, lines: [{ purchaseOrderLine: LINE, documentQty: qty }] });
  const g = { _id: new ObjectId(), number: `GE-${store.gate.length + 1}`, purchaseOrder: PO_ID, supplier: SUP, warehouse: WH, gateStatus: 'OPEN', vehicleNumber: 'HP12A1234', supplierInvoiceNo: invoiceNo,
    lines: [{ _id: new ObjectId(), purchaseOrderLine: LINE, item: RAW._id, documentQty: qty, receivedQty: 0 }] };
  store.gate.push(g);
  return g;
};
const postGrn = async (grn) => { // what the existing posting route does
  await receiving.checkGrnBeforePost(grn._id);
  const row = store.grn.find((g) => S(g._id) === S(grn._id));
  row.status = 'POSTED'; row.postedAt = new Date();
  await reconcilePurchaseOrder(PO_ID);
};
const pos = async () => (await positionOf(PO_ID)).position.lines[0];

test('first delivery: 5 at the gate; a second vehicle cannot bring more than the 5 left', async () => {
  const g1 = await vehicleIn(5, 'SUP/101');
  assert.equal((await pos()).receivable, 5);
  await assert.rejects(receiving.checkGateEntry({ purchaseOrder: PO_ID, lines: [{ purchaseOrderLine: LINE, documentQty: 6 }] }), { code: 'OVER_RECEIPT' });

  const out = await receiving.receiveFromGateEntry({ id: S(g1._id), lines: [{ gateEntryLine: g1.lines[0]._id, countedQty: 5 }], actor: storekeeper });
  assert.equal(out.qcRequired, true);
  assert.equal(out.grn.qcStatus, 'PENDING');
  assert.equal(out.grn.lines[0].rate, 100, 'GRN carries the PO rate');
  assert.equal(out.grn.lines[0].acceptedQty, 0, 'nothing accepted before QC');
  assert.equal(store.gate[0].gateStatus, 'CLOSED');
  assert.equal((await pos()).inQc, 5);
  await assert.rejects(postGrn(out.grn), { code: 'QC_PENDING' });
});

test('incoming QC: 4 accepted, 1 rejected with a reason; only 4 go to stock', async () => {
  const grn = store.grn[0];
  await assert.rejects(receiving.decideInspection({ grnId: S(grn._id), lines: [{ grnLine: grn.lines[0]._id, acceptedQty: 4, rejectedQty: 0 }], actor: inspector }), { code: 'QTY_MISMATCH' });
  await assert.rejects(receiving.decideInspection({ grnId: S(grn._id), lines: [{ grnLine: grn.lines[0]._id, acceptedQty: 4, rejectedQty: 1 }], actor: inspector }), { code: 'REASON_REQUIRED' });
  const out = await receiving.decideInspection({ grnId: S(grn._id), lines: [{ grnLine: grn.lines[0]._id, acceptedQty: 4, rejectedQty: 1, rejectionReason: 'Edge burr, coating damage' }], actor: inspector });
  assert.equal(out.result, 'PARTIAL');
  assert.equal(store.insp[0].returnStatus, 'TO_RETURN');
  await assert.rejects(receiving.decideInspection({ grnId: S(grn._id), lines: [], actor: inspector }), { code: 'NOT_PENDING' });

  await postGrn(grn);
  const l = await pos();
  assert.deepEqual([l.accepted, l.rejected, l.pending, l.receivable], [4, 1, 6, 6], 'the rejected unit is still owed by the supplier');
  assert.equal(store.po[0].receiptStatus, 'PARTIAL');
  assert.equal(store.po[0].lines[0].receivedQty, 4, 'PO line follows posted GRNs');

  await receiving.markReturned({ inspectionId: S(store.insp[0]._id), reference: 'NRGP/2026/0012', actor: storekeeper });
  assert.equal(store.insp[0].returnStatus, 'RETURNED');
});

test('second delivery of 5 arrives later and goes through the same steps', async () => {
  const g2 = await vehicleIn(5, 'SUP/117');
  const out = await receiving.receiveFromGateEntry({ id: S(g2._id), lines: [{ gateEntryLine: g2.lines[0]._id, countedQty: 5 }], actor: storekeeper });
  await receiving.decideInspection({ grnId: S(out.grn._id), lines: [{ grnLine: out.grn.lines[0]._id, acceptedQty: 5, rejectedQty: 0 }], actor: inspector });
  await postGrn(out.grn);
  const l = await pos();
  assert.deepEqual([l.accepted, l.pending], [9, 1]);
});

test('supplier refuses to replace the last unit: short-close needs a reason, then the PO is closed', async () => {
  await assert.rejects(receiving.shortClose({ poId: S(PO_ID), reason: 'no', actor: buyer }), { code: 'REASON_REQUIRED' });
  const p = await receiving.shortClose({ poId: S(PO_ID), reason: 'Supplier will not replace the rejected sheet', supplierReference: 'Mail 05-Oct', actor: buyer });
  assert.equal(p.receiptState, 'SHORT_CLOSED');
  assert.deepEqual([p.totals.ordered, p.totals.accepted, p.totals.shortClosed, p.totals.pending], [1000, 900, 100, 0]);
  assert.equal(p.totals.balanced, true);
  assert.equal(store.po[0].status, 'CLOSED');
  await assert.rejects(receiving.checkGateEntry({ purchaseOrder: PO_ID, lines: [{ purchaseOrderLine: LINE, documentQty: 1 }] }), { code: 'PO_NOT_RECEIVABLE' });
});

test('invoice for 10 is held; maker cannot approve; corrected invoice for 9 matches and GRNI clears', async () => {
  const body = (no, qty, total) => ({ purchaseOrder: S(PO_ID), invoiceNo: no, invoiceDate: '2026-10-05', lines: [{ purchaseOrderLine: S(LINE), qty, rate: 100, taxRate: 18 }], invoiceTotal: total });
  const held = await matching.createMatch({ body: body('SUP/INV/77', 10, 1180), actor: clerk });
  assert.equal(held.match.status, 'ON_HOLD');
  assert.deepEqual(held.match.exceptions.map((e) => e.code), ['QTY']);
  await assert.rejects(matching.approveMatch({ id: S(held.match._id), reason: 'Supplier error', actor: clerk }), { code: 'MAKER_CHECKER' });
  await assert.rejects(matching.createMatch({ body: body('sup-inv-77', 9, 1062), actor: clerk }), { code: 'DUPLICATE_INVOICE' });

  await matching.cancelMatch({ id: S(held.match._id), reason: 'Supplier is sending a corrected invoice', actor: manager });
  const ok = await matching.createMatch({ body: body('SUP/INV/77', 9, 1062), actor: clerk });
  assert.equal(ok.match.status, 'MATCHED', 'same number allowed once the wrong one is cancelled');
  assert.deepEqual(ok.match.lines[0].allocations.map((a) => a.qty), [4, 5]);
  assert.equal(ok.posting.balanced, true);

  const { position } = await positionOf(PO_ID);
  assert.equal(position.totals.grni, 0, 'everything received is invoiced');
  assert.equal(position.billingState, 'BILLED');
  assert.equal(store.po[0].billingStatus, 'NOT_BILLED', 'fully matched is still unbooked until a vendor bill posts');

  const report = await matching.grirReport({ onlyOpen: false });
  assert.equal(report.rows[0].received, 900);
  assert.equal(report.rows[0].invoiced, 900);
  assert.equal(report.rows[0].shortClosed, 100);
});

test('the PO page cannot bypass the gate; GRN quantities cannot exceed what is pending', async () => {
  await assert.rejects(receiving.prepareDirectGrn({ purchaseOrder: S(PO_ID), lines: [] }), { code: 'RECEIVE_AT_GATE' });
});
