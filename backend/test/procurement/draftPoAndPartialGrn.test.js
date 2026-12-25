import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import receiving from '../../src/services/procurement/receiving.js';
import { positionOf } from '../../src/services/procurement/poPosition.js';
import { accountsMailbox, DEFAULT_ACCOUNTS_EMAIL } from '../../src/services/procurement/accountsHandoff.js';
import { createProcurementRouter } from '../../src/modules/procurement/routes.js';
import { PoLineClosure, IncomingInspection, SupplierInvoiceMatch } from '../../src/models/procurementControl.js';
import { NumberSeries } from '../../src/models/index.js';

const { ObjectId } = mongoose.Types;
const S = (v) => String(v?._id ?? v ?? '');
const getPath = (o, p) => p.split('.').reduce((x, k) => (x == null ? x : Array.isArray(x) ? x.map((e) => e?.[k]) : x[k]), o);
const eq = (a, b) => (Array.isArray(a) ? a.some((x) => S(x) === S(b)) : S(a) === S(b));
function matches(doc, f = {}) {
  return Object.entries(f).every(([k, c]) => {
    if (k === '$and') return (c || []).every((sub) => matches(doc, sub));
    if (k === '$or') return (c || []).some((sub) => matches(doc, sub));
    if (k === '$expr') return true;
    const v = getPath(doc, k);
    if (c instanceof RegExp) return c.test(String(v ?? ''));
    if (c && typeof c === 'object' && !(c instanceof ObjectId) && !(c instanceof Date)) {
      if ('$ne' in c) return !eq(v, c.$ne);
      if ('$in' in c) return c.$in.some((x) => eq(v, x));
      if ('$nin' in c) return !c.$nin.some((x) => eq(v, x));
    }
    return eq(v, c);
  });
}
const clone = (v) => (v instanceof ObjectId ? new ObjectId(v.toHexString()) : v instanceof Date ? new Date(v) : Array.isArray(v) ? v.map(clone) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v);
const q = (run) => {
  const p = {
    select: () => p, sort: () => p, limit: () => p, setOptions: () => p, lean: () => p, populate: () => p,
    then: (a, b) => Promise.resolve().then(run).then(a, b), catch: (b) => Promise.resolve().then(run).catch(b),
  };
  return p;
};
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
    collection: {
      updateOne: async (f, u, o = {}) => { const d = one(f); if (d) applyUpdate(d, u, o.arrayFilters); return { modifiedCount: d ? 1 : 0 }; },
      findOne: async (f) => clone(one(f) || null),
    },
    create: async (obj) => {
      const d = { _id: new ObjectId(), ...obj, createdAt: new Date() };
      for (const [k, v] of Object.entries(d)) if (Array.isArray(v)) d[k] = v.map((x) => (x && typeof x === 'object' && !(x instanceof ObjectId) && !x._id ? { _id: new ObjectId(), ...x } : x));
      rows.push(d);
      return { ...clone(d), toObject: () => clone(d) };
    },
  };
}

test('partial GRN through gate entry keeps pending quantity open for subsequent GRN and supports closeGateEntryShort to release balance back to PO', async () => {
  const prevPo = mongoose.models.PurchaseOrder;
  const prevGate = mongoose.models.GateEntry;
  const prevGrn = mongoose.models.Grn;
  const prevBill = mongoose.models.VendorBill;
  const prevClosureFind = PoLineClosure.find;
  const prevMatchFind = SupplierInvoiceMatch.find;
  const prevInspFind = IncomingInspection.find;
  const prevSeriesFindOne = NumberSeries.findOne;
  const prevSeriesFau = NumberSeries.findOneAndUpdate;

  try {
    const PO_ID = new ObjectId();
    const L1 = new ObjectId();
    const L2 = new ObjectId();
    const SUP = new ObjectId();
    const WH = new ObjectId();
    const ITEM1 = { _id: new ObjectId(), sku: 'COPPER-BAR', name: 'Copper Bar', type: 'CONSUMABLE' };
    const ITEM2 = { _id: new ObjectId(), sku: 'INSULATOR', name: 'Insulator', type: 'CONSUMABLE' };
    const store = { po: [], gate: [], grn: [], closures: [], matches: [], bills: [] };

    store.po.push({
      _id: PO_ID, number: 'PO/2026/00101', status: 'APPROVED', supplier: SUP, date: new Date('2026-10-01'), warehouse: WH,
      lines: [
        { _id: L1, item: ITEM1, quantity: 10, rate: 100, taxRate: 18, receivedQty: 0 },
        { _id: L2, item: ITEM2, quantity: 20, rate: 50, taxRate: 18, receivedQty: 0 },
      ],
    });
    const GL1 = new ObjectId();
    const GL2 = new ObjectId();
    const GE1 = {
      _id: new ObjectId(), number: 'GE/2026/00001', purchaseOrder: PO_ID, supplier: SUP, warehouse: WH, gateStatus: 'OPEN', vehicleNumber: 'HR55AB1234',
      lines: [
        { _id: GL1, purchaseOrderLine: L1, item: ITEM1._id, documentQty: 10, receivedQty: 0, discrepancyQty: 0 },
        { _id: GL2, purchaseOrderLine: L2, item: ITEM2._id, documentQty: 20, receivedQty: 0, discrepancyQty: 0 },
      ],
    };
    store.gate.push(GE1);

    mongoose.models.PurchaseOrder = fake(store.po);
    mongoose.models.GateEntry = fake(store.gate);
    mongoose.models.Grn = fake(store.grn);
    mongoose.models.VendorBill = fake(store.bills);
    PoLineClosure.find = fake(store.closures).find;
    SupplierInvoiceMatch.find = fake(store.matches).find;
    IncomingInspection.find = fake([]).find;

    const series = { _id: new ObjectId(), documentType: 'Grn', prefix: 'GRN', padding: 5, nextNumber: 1, resetPolicy: 'NEVER', lastResetKey: null };
    NumberSeries.findOne = async () => ({ ...series });
    NumberSeries.findOneAndUpdate = async (f, u) => {
      const prev = { ...series };
      if (u.$set) Object.assign(series, u.$set);
      if (u.$inc) series.nextNumber += u.$inc.nextNumber;
      return prev;
    };
    const actor = { _id: new ObjectId(), name: 'Storekeeper' };

    // 1. Receive partial 4 of 10 on line 1 (leaving line 2 untouched with 0 counted)
    const r1 = await receiving.receiveFromGateEntry({
      id: S(GE1._id),
      lines: [{ gateEntryLine: GL1, countedQty: 4 }],
      actor,
    });
    assert.equal(r1.grn.lines[0].receivedQty, 4);
    assert.equal(r1.gateEntry.gateStatus, 'RECEIVED', 'gate entry must stay RECEIVED when balance remains');
    assert.equal(store.gate[0].lines[0].receivedQty, 4);
    assert.equal(store.gate[0].lines[0].discrepancyQty, 0, 'partial receipt must NOT wipe remainder as discrepancyQty');
    assert.equal(store.gate[0].lines[1].receivedQty, 0);
    assert.equal(store.gate[0].lines[1].discrepancyQty, 0, 'uncounted line 2 must stay completely open');

    // 2. Receive another 3 of line 1 on the SAME gate entry -> 3 still left on line 1
    const r2 = await receiving.receiveFromGateEntry({
      id: S(GE1._id),
      lines: [{ gateEntryLine: GL1, countedQty: 3 }],
      actor,
    });
    assert.equal(r2.grn.lines[0].receivedQty, 3);
    assert.equal(store.gate[0].lines[0].receivedQty, 7);
    assert.equal(store.gate[0].gateStatus, 'RECEIVED');

    // 3. Close short on GE1 -> remaining 3 of line 1 and 20 of line 2 are released back to PO as receivable for a future truck!
    const closed = await receiving.closeGateEntryShort({ id: S(GE1._id), reason: 'Balance on next truck', actor });
    assert.equal(closed.gateStatus, 'CLOSED');
    assert.equal(closed.releasedQty, 23);
    assert.equal(store.gate[0].gateStatus, 'CLOSED');
    assert.equal(store.gate[0].lines[0].discrepancyQty, 3);
    assert.equal(store.gate[0].lines[1].discrepancyQty, 20);

    // 4. PO now shows receivable = 3 on line 1 and 20 on line 2 for the next gate entry!
    const { position } = await positionOf(PO_ID);
    assert.equal(position.lines[0].receivable, 3, 'pending 3 is receivable on a new gate entry');
    assert.equal(position.lines[1].receivable, 20, 'pending 20 is receivable on a new gate entry');
    const openPos = await receiving.openOrdersForGate();
    assert.equal(openPos.length, 1);
    assert.equal(openPos[0].lines[0].outstandingQty, 3);
    assert.equal(openPos[0].lines[1].outstandingQty, 20);
  } finally {
    mongoose.models.PurchaseOrder = prevPo;
    mongoose.models.GateEntry = prevGate;
    mongoose.models.Grn = prevGrn;
    mongoose.models.VendorBill = prevBill;
    PoLineClosure.find = prevClosureFind;
    SupplierInvoiceMatch.find = prevMatchFind;
    IncomingInspection.find = prevInspFind;
    NumberSeries.findOne = prevSeriesFindOne;
    NumberSeries.findOneAndUpdate = prevSeriesFau;
  }
});

test('accountsMailbox defaults to accounts@nemrgroup.com and respects per-plant and global overrides', () => {
  const bill = { plant: '650000000000000000000001' };
  assert.equal(DEFAULT_ACCOUNTS_EMAIL, 'accounts@nemrgroup.com');
  assert.equal(accountsMailbox(bill, {}), 'accounts@nemrgroup.com');
  assert.equal(accountsMailbox(bill, { ACCOUNTS_EMAIL: 'finance@company.com' }), 'finance@company.com');
  assert.equal(
    accountsMailbox(bill, { ACCOUNTS_EMAIL: 'finance@company.com', ['ACCOUNTS_EMAIL_' + bill.plant]: 'plant-acc@company.com' }),
    'plant-acc@company.com',
  );
});

test('procurement router wires draft PO add-lines, close-short/reopen gate entry, PO payment terms billing, and restricts vendor billing to Purchase & Finance (not Store)', () => {
  const mounted = [];
  const auth = (req, res, next) => next();
  const requirePermission = (...perms) => {
    const mw = (req, res, next) => next();
    mw.__perms = perms;
    return mw;
  };
  const router = createProcurementRouter({ authenticate: auth, requirePermission });
  for (const layer of router.stack) {
    if (!layer.route) continue;
    const method = Object.keys(layer.route.methods)[0]?.toUpperCase();
    const perms = layer.route.stack.flatMap((s) => s.handle?.__perms || []);
    mounted.push({ method, path: layer.route.path, perms });
  }
  const findRoute = (method, path) => mounted.find((r) => r.method === method && r.path === path);

  const addLines = findRoute('POST', '/purchase-orders/:id/lines');
  assert.ok(addLines, 'POST /purchase-orders/:id/lines mounted');
  assert.ok(addLines.perms.includes('purchase.create'));
  assert.ok(addLines.perms.includes('purchase.update'));

  const closeShort = findRoute('POST', '/gate-entries/:id/close-short');
  assert.ok(closeShort, 'POST /gate-entries/:id/close-short mounted');
  assert.ok(closeShort.perms.includes('inventory.create'));

  const reopenGate = findRoute('POST', '/gate-entries/:id/reopen');
  assert.ok(reopenGate, 'POST /gate-entries/:id/reopen mounted');
  assert.ok(reopenGate.perms.includes('inventory.create'));

  const poTermsList = findRoute('GET', '/po-payment-terms');
  assert.ok(poTermsList, 'GET /po-payment-terms mounted');
  assert.ok(poTermsList.perms.includes('purchase.read'));
  assert.ok(poTermsList.perms.includes('accounts.read'));

  const poTermsOne = findRoute('GET', '/purchase-orders/:id/payment-terms');
  assert.ok(poTermsOne, 'GET /purchase-orders/:id/payment-terms mounted');

  const poTermsBill = findRoute('POST', '/purchase-orders/:id/payment-term-bill');
  assert.ok(poTermsBill, 'POST /purchase-orders/:id/payment-term-bill mounted');
  assert.deepEqual(poTermsBill.perms, ['accounts.create', 'purchase.create']);

  const billCreate = findRoute('POST', '/vendor-bills/from-receipts');
  assert.deepEqual(billCreate.perms, ['accounts.create', 'purchase.create'], 'GRN-to-accounts Store billing removed; only Purchase & Finance create vendor bills');

  const rateVar = findRoute('POST', '/vendor-bills/:id/rate-variance');
  assert.ok(rateVar, 'POST /vendor-bills/:id/rate-variance mounted');
  assert.deepEqual(rateVar.perms, ['accounts.create', 'purchase.create']);

  const accountsHandoff = findRoute('POST', '/vendor-bills/:id/accounts');
  assert.deepEqual(accountsHandoff.perms, ['accounts.create', 'purchase.create']);

  const override = findRoute('POST', '/vendor-bills/:id/override-match');
  assert.deepEqual(override.perms, ['accounts.approve', 'admin.update'], 'Only Finance/Admin can accept rate variance');
});

test('reopenGateEntry recovers previously closed partial gate entries (with or without stripped discrepancyQty) and caps strictly at live PO receivable', async () => {
  const prevPo = mongoose.models.PurchaseOrder;
  const prevGate = mongoose.models.GateEntry;
  const prevGrn = mongoose.models.Grn;
  const prevBill = mongoose.models.VendorBill;
  const prevClosureFind = PoLineClosure.find;
  const prevMatchFind = SupplierInvoiceMatch.find;
  const prevInspFind = IncomingInspection.find;
  const prevSeriesFindOne = NumberSeries.findOne;
  const prevSeriesFau = NumberSeries.findOneAndUpdate;

  try {
    const PO_ID = new ObjectId();
    const L1 = new ObjectId();
    const SUP = new ObjectId();
    const WH = new ObjectId();
    const ITEM1 = { _id: new ObjectId(), sku: 'PANEL-PART', name: 'Panel Part', type: 'CONSUMABLE' };
    const GL1 = new ObjectId();
    const GE1 = {
      _id: new ObjectId(), number: 'GE/NEMR/2026/00004', purchaseOrder: PO_ID, supplier: SUP, warehouse: WH,
      gateStatus: 'CLOSED', vehicleNumber: 'HR55XY9999',
      /* Legacy closed partial entry where discrepancyQty was stripped to 0 after Vehicle Out save */
      lines: [{ _id: GL1, purchaseOrderLine: L1, item: ITEM1._id, documentQty: 10, receivedQty: 4, discrepancyQty: 0 }],
    };
    const store = {
      po: [{
        _id: PO_ID, number: 'PO/2026/00024', status: 'PARTIAL', supplier: SUP, date: new Date('2026-10-01'), warehouse: WH,
        lines: [{ _id: L1, item: ITEM1, quantity: 10, rate: 250, taxRate: 18, receivedQty: 4 }],
      }],
      gate: [GE1],
      grn: [{
        _id: new ObjectId(), number: 'GRN/2026/00004', purchaseOrder: PO_ID, status: 'POSTED', qcStatus: 'NOT_REQUIRED',
        lines: [{ _id: new ObjectId(), purchaseOrderLine: L1, item: ITEM1._id, receivedQty: 4, acceptedQty: 4 }],
      }],
      closures: [], matches: [], bills: [],
    };

    mongoose.models.PurchaseOrder = fake(store.po);
    mongoose.models.GateEntry = fake(store.gate);
    mongoose.models.Grn = fake(store.grn);
    mongoose.models.VendorBill = fake(store.bills);
    PoLineClosure.find = fake(store.closures).find;
    SupplierInvoiceMatch.find = fake(store.matches).find;
    IncomingInspection.find = fake([]).find;

    const series = { _id: new ObjectId(), documentType: 'Grn', prefix: 'GRN', padding: 5, nextNumber: 5, resetPolicy: 'NEVER', lastResetKey: null };
    NumberSeries.findOne = async () => ({ ...series });
    NumberSeries.findOneAndUpdate = async (f, u) => {
      const prev = { ...series };
      if (u.$set) Object.assign(series, u.$set);
      if (u.$inc) series.nextNumber += u.$inc.nextNumber;
      return prev;
    };
    const actor = { _id: new ObjectId(), name: 'Storekeeper' };

    // 1. Before reopen, computeGateReopenable sees 6 units recoverable even with stripped discrepancyQty = 0
    const beforePos = (await positionOf(PO_ID)).position;
    const preview = receiving.computeGateReopenable(store.gate[0], beforePos);
    assert.equal(preview.reopenableQty, 6);

    // 2. Reopen GE/NEMR/2026/00004 -> becomes RECEIVED with discrepancyQty 0 (6 open for GRN)
    const reopened = await receiving.reopenGateEntry({ id: S(GE1._id), reason: 'Receive balance', actor });
    assert.equal(reopened.gateStatus, 'RECEIVED');
    assert.equal(reopened.reopenedQty, 6);
    assert.equal(store.gate[0].gateStatus, 'RECEIVED');
    assert.equal(store.gate[0].lines[0].discrepancyQty, 0);

    // 3. Receive 2 more on GE/NEMR/2026/00004 -> 4 still open, then close short -> 4 released back to PO
    await receiving.receiveFromGateEntry({ id: S(GE1._id), lines: [{ gateEntryLine: GL1, countedQty: 2 }], actor });
    assert.equal(store.gate[0].lines[0].receivedQty, 6);
    assert.equal(store.gate[0].gateStatus, 'RECEIVED');
    await receiving.closeGateEntryShort({ id: S(GE1._id), reason: 'Short 4', actor });
    assert.equal(store.gate[0].gateStatus, 'CLOSED');
    assert.equal(store.gate[0].lines[0].discrepancyQty, 4);

    // 4. Suppose another truck brought 3 of the 4 -> only 1 remains receivable on PO
    store.gate.push({
      _id: new ObjectId(), number: 'GE/NEMR/2026/00009', purchaseOrder: PO_ID, supplier: SUP, warehouse: WH,
      gateStatus: 'OPEN', vehicleNumber: 'HR55ZZ1111',
      lines: [{ _id: new ObjectId(), purchaseOrderLine: L1, item: ITEM1._id, documentQty: 3, receivedQty: 0, discrepancyQty: 0 }],
    });
    const capped = await receiving.reopenGateEntry({ id: S(GE1._id), reason: 'Cap test', actor });
    assert.equal(capped.reopenedQty, 1, 'reopen must strictly cap at live PO receivable (1), never allowing over-receipt');
    assert.equal(store.gate[0].lines[0].discrepancyQty, 3, '3 remains closed short because another gate holds 3');
  } finally {
    mongoose.models.PurchaseOrder = prevPo;
    mongoose.models.GateEntry = prevGate;
    mongoose.models.Grn = prevGrn;
    mongoose.models.VendorBill = prevBill;
    PoLineClosure.find = prevClosureFind;
    SupplierInvoiceMatch.find = prevMatchFind;
    IncomingInspection.find = prevInspFind;
    NumberSeries.findOne = prevSeriesFindOne;
    NumberSeries.findOneAndUpdate = prevSeriesFau;
  }
});

test('addDraftPurchaseOrderLines strictly allows only DRAFT purchase orders and rejects duplicate items', async () => {
  const { addDraftPurchaseOrderLines } = await import('../../src/services/purchaseOrders.js');
  const prevPo = mongoose.models.PurchaseOrder;
  const prevSup = mongoose.models.Supplier;
  try {
    const poId = new ObjectId();
    const supId = new ObjectId();
    const existingItem = new ObjectId();
    const newItem = new ObjectId();
    const poRows = [{ _id: poId, number: 'PO/2026/00201', status: 'APPROVED', supplier: supId, lines: [{ _id: new ObjectId(), item: existingItem, quantity: 5, rate: 100 }] }];
    mongoose.models.PurchaseOrder = fake(poRows);
    mongoose.models.Supplier = fake([{ _id: supId, name: 'Test Supplier', isActive: true }]);

    await assert.rejects(
      addDraftPurchaseOrderLines({ id: S(poId), lines: [{ item: S(newItem), quantity: 2, rate: 50 }], actor: { _id: new ObjectId(), name: 'Buyer' } }),
      /only be added while a purchase order is in Draft state/i,
    );

    // Switch to DRAFT -> duplicate existing item must be refused cleanly
    poRows[0].status = 'DRAFT';
    await assert.rejects(
      addDraftPurchaseOrderLines({ id: S(poId), lines: [{ item: S(existingItem), quantity: 2, rate: 50 }], actor: { _id: new ObjectId(), name: 'Buyer' } }),
      /already on this draft purchase order/i,
    );
  } finally {
    mongoose.models.PurchaseOrder = prevPo;
    mongoose.models.Supplier = prevSup;
  }
});

