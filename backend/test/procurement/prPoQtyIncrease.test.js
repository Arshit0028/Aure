import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import {
  createPurchaseOrder,
  releaseLineToRequisitions,
  reclaimLineFromRequisitions,
} from '../../src/services/purchaseOrders.js';
import { createPurchaseOrder as createPoFromRequisition } from '../../src/services/procurementWorkflow.js';
import { requirements, boqLineRequirements } from '../../src/modules/projects/boqRequisitions.js';
import {
  NumberSeries, MaterialRequest, Item, Supplier, PurchaseOrder, AuditEvent, Plant, Warehouse, Uom,
} from '../../src/models/index.js';
import { PlantDocumentProfile, PlantBrandAsset } from '../../src/models/plantDocuments.js';
import { DocumentSettings, BrandAsset, DocumentTermsTemplate } from '../../src/models/documentCentre.js';

mongoose.set('bufferCommands', false);
const { ObjectId } = mongoose.Types;
const S = (v) => String(v?._id ?? v ?? '');
const getPath = (o, p) => p.split('.').reduce((x, k) => (x == null ? x : Array.isArray(x) ? x.map((e) => e?.[k]) : x[k]), o);
const eq = (a, b) => (Array.isArray(a) ? a.some((x) => S(x) === S(b)) : S(a) === S(b));

function matchCond(v, c) {
  if (c instanceof RegExp) return c.test(String(v ?? ''));
  if (c && typeof c === 'object' && !(c instanceof ObjectId) && !(c instanceof Date)) {
    if ('$ne' in c && eq(v, c.$ne)) return false;
    if ('$in' in c && !c.$in.some((x) => eq(v, x))) return false;
    if ('$nin' in c && c.$nin.some((x) => eq(v, x))) return false;
    if ('$lte' in c && !(Number(v ?? 0) <= c.$lte)) return false;
    if ('$lt' in c && !(Number(v ?? 0) < c.$lt)) return false;
    if ('$gte' in c && !(Number(v ?? 0) >= c.$gte)) return false;
    if ('$gt' in c && !(Number(v ?? 0) > c.$gt)) return false;
    if ('$exists' in c && Boolean(v !== undefined) !== c.$exists) return false;
    return true;
  }
  return eq(v, c);
}

function matches(doc, f = {}) {
  return Object.entries(f).every(([k, c]) => {
    if (k === '$and') return (c || []).every((sub) => matches(doc, sub));
    if (k === '$or') return (c || []).some((sub) => matches(doc, sub));
    return matchCond(getPath(doc, k), c);
  });
}

const clone = (v) => (v instanceof ObjectId
  ? new ObjectId(v.toHexString())
  : v instanceof Date
    ? new Date(v)
    : Array.isArray(v)
      ? v.map(clone)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]))
        : v);

const query = (run) => {
  const p = {
    select: () => p,
    sort: () => p,
    limit: () => p,
    session: () => p,
    setOptions: () => p,
    lean: () => p,
    populate: () => p,
    then: (a, b) => Promise.resolve().then(run).then(a, b),
    catch: (b) => Promise.resolve().then(run).catch(b),
  };
  return p;
};

function applyUpdate(doc, u, arrayFilters = []) {
  let matched = 0;
  const resolve = (path, fn) => {
    const m = /^(\w+)\.\$\[(\w+)\]\.(\w+)$/.exec(path);
    if (!m) {
      matched += 1;
      return fn(doc, path);
    }
    const prefix = `${m[2]}.`;
    const filt = arrayFilters.find((af) => Object.keys(af).some((k) => k.startsWith(prefix))) || {};
    for (const el of doc[m[1]] || []) {
      const ok = Object.entries(filt).every(([fk, fv]) => {
        if (!fk.startsWith(prefix)) return true;
        return matchCond(el[fk.slice(prefix.length)], fv);
      });
      if (ok) {
        matched += 1;
        fn(el, m[3]);
      }
    }
    return null;
  };
  for (const [k, v] of Object.entries(u.$set || {})) resolve(k, (o, key) => { o[key] = v; });
  for (const [k, v] of Object.entries(u.$inc || {})) resolve(k, (o, key) => { o[key] = Number(o[key] || 0) + v; });
  for (const [k, v] of Object.entries(u.$addToSet || {})) {
    matched += 1;
    doc[k] = doc[k] || [];
    if (!doc[k].some((x) => S(x) === S(v))) doc[k].push(v);
  }
  return matched;
}

function fakeModel(rows) {
  const one = (f) => rows.find((r) => matches(r, f));
  const wrapSave = (row) => {
    if (!row) return null;
    const copy = clone(row);
    copy.save = async () => {
      const idx = rows.findIndex((r) => S(r._id) === S(copy._id));
      const plain = clone(copy);
      delete plain.save;
      delete plain.toObject;
      if (idx >= 0) rows[idx] = plain;
      else rows.push(plain);
      return copy;
    };
    copy.toObject = () => {
      const plain = clone(copy);
      delete plain.save;
      delete plain.toObject;
      return plain;
    };
    return copy;
  };
  return {
    rows,
    find: (f = {}) => query(() => rows.filter((r) => matches(r, f)).map(clone)),
    findOne: (f = {}) => query(() => clone(one(f) || null)),
    findById: (id) => query(() => wrapSave(rows.find((r) => S(r._id) === S(id)) || null)),
    countDocuments: (f = {}) => query(() => rows.filter((r) => matches(r, f)).length),
    exists: (f = {}) => query(() => (one(f) ? { _id: one(f)._id } : null)),
    updateOne: (f, u, o = {}) => query(() => {
      const d = one(f);
      if (!d) return { modifiedCount: 0 };
      const touched = applyUpdate(d, u, o.arrayFilters || []);
      return { modifiedCount: touched > 0 ? 1 : 0 };
    }),
    collection: {
      findOne: async (f = {}) => clone(one(f) || null),
    },
    create: async (docs) => {
      const arr = Array.isArray(docs) ? docs : [docs];
      const out = arr.map((obj) => {
        const d = { _id: new ObjectId(), ...clone(obj), createdAt: new Date() };
        for (const [k, v] of Object.entries(d)) {
          if (Array.isArray(v)) {
            d[k] = v.map((x) => (x && typeof x === 'object' && !(x instanceof ObjectId) && !x._id ? { _id: new ObjectId(), ...x } : x));
          }
        }
        rows.push(d);
        return wrapSave(d);
      });
      return Array.isArray(docs) ? out : out[0];
    },
  };
}

function setupEnvironment() {
  const UOM_ID = new ObjectId();
  const SUP_ID = new ObjectId();
  const WH_ID = new ObjectId();
  const PLANT_ID = new ObjectId();
  const ITEM_ID = new ObjectId();
  const MR_ID = new ObjectId();
  const MR_LINE_ID = new ObjectId();
  const ACTOR = { _id: new ObjectId(), name: 'Buyer One' };

  const store = {
    suppliers: [{
      _id: SUP_ID, code: 'SUP-01', name: 'Apex Steels', gstin: '02AAAAA0000A1Z5', stateCode: '02',
      isActive: true, registrationStatus: 'APPROVED',
    }],
    uoms: [{ _id: UOM_ID, code: 'NOS', name: 'Numbers', isActive: true }],
    plants: [{ _id: PLANT_ID, code: 'NEMR', name: 'NEMR Plant', isActive: true }],
    profiles: [{
      _id: new ObjectId(), plant: PLANT_ID, legalName: 'NEMR Electric', gstin: '02BBBBB0000B1Z5',
      signatoryName: 'Plant Head', isActive: true,
      address: { line1: 'Industrial Area', city: 'Baddi', state: 'Himachal Pradesh', stateCode: '02', pincode: '173205' },
      isDefault: true,
    }],
    warehouses: [{ _id: WH_ID, code: 'WH-1', name: 'Main Store', plant: PLANT_ID, stateCode: '02', isActive: true }],
    items: [{
      _id: ITEM_ID, sku: 'SS-304-SHEET', name: 'SS 304 Sheet', type: 'RAW', uom: UOM_ID,
      hsnSac: '7219', tax: { code: 'GST18', rate: 18, type: 'GST' }, lastPurchaseRate: 250,
      approvedSuppliers: [{ supplier: SUP_ID }], preferredSupplier: SUP_ID, plant: PLANT_ID, isActive: true,
    }],
    mrs: [{
      _id: MR_ID, number: 'MR/2026/00050', status: 'APPROVED', procurementStatus: 'NOT_STARTED',
      source: 'STORE', warehouse: WH_ID, plant: PLANT_ID, purchaseOrders: [],
      lines: [{
        _id: MR_LINE_ID, item: ITEM_ID, description: 'SS 304 Sheet', uom: UOM_ID,
        quantity: 10, orderedQty: 0, status: 'OPEN',
      }],
    }],
    pos: [],
    audits: [],
    terms: [],
  };

  const stubs = [
    [Supplier, fakeModel(store.suppliers)],
    [Uom, fakeModel(store.uoms)],
    [Plant, fakeModel(store.plants)],
    [PlantDocumentProfile, fakeModel(store.profiles)],
    [PlantBrandAsset, fakeModel([])],
    [DocumentSettings, fakeModel([])],
    [BrandAsset, fakeModel([])],
    [DocumentTermsTemplate, fakeModel(store.terms)],
    [Warehouse, fakeModel(store.warehouses)],
    [Item, fakeModel(store.items)],
    [MaterialRequest, fakeModel(store.mrs)],
    [PurchaseOrder, fakeModel(store.pos)],
    [AuditEvent, fakeModel(store.audits)],
  ];
  const METHODS = ['find', 'findOne', 'findById', 'countDocuments', 'exists', 'updateOne', 'create'];
  const restorers = [];
  for (const [Model, stub] of stubs) {
    const prev = {};
    for (const m of METHODS) {
      prev[m] = Model[m];
      Model[m] = stub[m];
    }
    const prevCollection = Model.collection;
    const prevCollFindOne = prevCollection?.findOne;
    if (prevCollection) prevCollection.findOne = stub.collection.findOne;
    restorers.push(() => {
      for (const m of METHODS) Model[m] = prev[m];
      if (prevCollection) prevCollection.findOne = prevCollFindOne;
    });
  }

  let seq = 1;
  const series = { _id: new ObjectId(), documentType: 'PurchaseOrder', prefix: 'PO', padding: 5, nextNumber: 1, resetPolicy: 'NEVER', lastResetKey: null };
  const prevSeriesFindOne = NumberSeries.findOne;
  const prevSeriesFau = NumberSeries.findOneAndUpdate;
  const prevDb = mongoose.connection.db;
  NumberSeries.findOne = async () => ({ ...series });
  NumberSeries.findOneAndUpdate = async (_f, u) => {
    const prev = { ...series, nextNumber: seq };
    if (u?.$inc?.nextNumber) seq += u.$inc.nextNumber;
    return prev;
  };
  mongoose.connection.db = {
    collection: () => ({
      findOneAndUpdate: async () => ({ seq: seq++, next: seq }),
      findOne: async () => null,
    }),
  };
  restorers.push(() => {
    NumberSeries.findOne = prevSeriesFindOne;
    NumberSeries.findOneAndUpdate = prevSeriesFau;
    mongoose.connection.db = prevDb;
  });

  const restore = () => {
    for (const fn of restorers) fn();
  };

  return { store, ids: { UOM_ID, SUP_ID, WH_ID, PLANT_ID, ITEM_ID, MR_ID, MR_LINE_ID }, actor: ACTOR, restore };
}

test('purchaser can preview and create PO with quantity greater than PR requested quantity, updating orderedQty and audit trail', async () => {
  const { store, ids, actor, restore } = setupEnvironment();
  try {
    // 1. Preview with increased qty (15 vs 10 requested)
    const preview = await createPurchaseOrder({
      supplier: ids.SUP_ID,
      warehouse: ids.WH_ID,
      lines: [{
        item: ids.ITEM_ID,
        rate: 200,
        allocations: [{ materialRequest: ids.MR_ID, materialRequestLine: ids.MR_LINE_ID, quantity: 15 }],
      }],
      actor,
      dryRun: true,
    });
    assert.equal(preview.lines[0].quantity, 15);
    assert.equal(preview.lines[0].requestedOpen, 10);
    assert.equal(preview.lines[0].maxQuantity, null);
    assert.equal(preview.subTotal, 3000);
    assert.equal(preview.taxTotal, 540);
    assert.equal(preview.grandTotal, 3540);

    // 2. Create PO via procurementWorkflow.createPurchaseOrder (RequisitionDetail / Comparison path) with 15 > 10
    const po = await createPoFromRequisition({
      requisitionId: ids.MR_ID,
      supplierId: ids.SUP_ID,
      warehouse: ids.WH_ID,
      lines: [{ requisitionLine: ids.MR_LINE_ID, quantity: 15, rate: 200 }],
      actor,
      session: { _fake: true },
    });
    assert.equal(po.lines[0].quantity, 15);
    assert.equal(po.lines[0].allocations[0].quantity, 15);
    assert.equal(po.grandTotal, 3540);

    // Requisition is now fully ordered with orderedQty = 15
    assert.equal(store.mrs[0].lines[0].orderedQty, 15);
    assert.equal(store.mrs[0].lines[0].status, 'ORDERED');
    assert.equal(store.mrs[0].procurementStatus, 'ORDERED');

    // Audit trail explicitly logs the quantity increase
    assert.ok(store.audits.some((a) => /Qty increased above PR/.test(a.message || '') && /10 → ordered 15, \+5/.test(a.message || '')));

    // 3. Ordering again against the now-fully-ordered PR line is still refused
    await assert.rejects(
      createPurchaseOrder({
        supplier: ids.SUP_ID,
        warehouse: ids.WH_ID,
        lines: [{
          item: ids.ITEM_ID,
          rate: 200,
          allocations: [{ materialRequest: ids.MR_ID, materialRequestLine: ids.MR_LINE_ID, quantity: 5 }],
        }],
        actor,
        session: { _fake: true },
      }),
      (err) => err.status === 409 && err.details?.code === 'OVER_ORDER' && /nothing left open/i.test(err.message),
    );
  } finally {
    restore();
  }
});

test('partial PO followed by increased second PO succeeds, and concurrent double-order is still blocked', async () => {
  const { store, ids, actor, restore } = setupEnvironment();
  try {
    // First buyer orders 4 of 10
    await createPurchaseOrder({
      supplier: ids.SUP_ID,
      warehouse: ids.WH_ID,
      lines: [{
        item: ids.ITEM_ID,
        rate: 100,
        allocations: [{ materialRequest: ids.MR_ID, materialRequestLine: ids.MR_LINE_ID, quantity: 4 }],
      }],
      actor,
      session: { _fake: true },
    });
    assert.equal(store.mrs[0].lines[0].orderedQty, 4);
    assert.equal(store.mrs[0].lines[0].status, 'PARTIAL');

    // Second buyer increases the remaining 6 to 10 (total ordered = 14 against PR of 10)
    const po2 = await createPurchaseOrder({
      supplier: ids.SUP_ID,
      warehouse: ids.WH_ID,
      lines: [{
        item: ids.ITEM_ID,
        rate: 100,
        allocations: [{ materialRequest: ids.MR_ID, materialRequestLine: ids.MR_LINE_ID, quantity: 10 }],
      }],
      actor,
      session: { _fake: true },
    });
    assert.equal(po2.lines[0].quantity, 10);
    assert.equal(store.mrs[0].lines[0].orderedQty, 14);
    assert.equal(store.mrs[0].lines[0].status, 'ORDERED');

    // Simulate optimistic race: another buyer bumps orderedQty between read and conditional updateOne
    store.mrs[0].lines[0].orderedQty = 0;
    store.mrs[0].lines[0].status = 'OPEN';
    const origUpdate = MaterialRequest.updateOne;
    MaterialRequest.updateOne = (f, u, o) => {
      // Another transaction just ordered 2 units before our conditional update lands
      store.mrs[0].lines[0].orderedQty = 2;
      return origUpdate(f, u, o);
    };
    await assert.rejects(
      createPurchaseOrder({
        supplier: ids.SUP_ID,
        warehouse: ids.WH_ID,
        lines: [{
          item: ids.ITEM_ID,
          rate: 100,
          allocations: [{ materialRequest: ids.MR_ID, materialRequestLine: ids.MR_LINE_ID, quantity: 15 }],
        }],
        actor,
        session: { _fake: true },
      }),
      (err) => err.status === 409 && err.details?.code === 'OVER_ORDER' && /ordered by someone else/i.test(err.message),
    );
  } finally {
    restore();
  }
});

test('cancelling or short-closing and reopening an increased PO cleanly updates requisition orderedQty', async () => {
  const { store, ids, actor, restore } = setupEnvironment();
  try {
    const po = await createPurchaseOrder({
      supplier: ids.SUP_ID,
      warehouse: ids.WH_ID,
      lines: [{
        item: ids.ITEM_ID,
        rate: 100,
        allocations: [{ materialRequest: ids.MR_ID, materialRequestLine: ids.MR_LINE_ID, quantity: 15 }],
      }],
      actor,
      session: { _fake: true },
    });
    assert.equal(store.mrs[0].lines[0].orderedQty, 15);

    // 12 received, 3 short-closed -> orderedQty drops from 15 to 12 (PR still ORDERED since 12 >= 10)
    await releaseLineToRequisitions(po, po.lines[0], 3, { _fake: true });
    assert.equal(store.mrs[0].lines[0].orderedQty, 12);
    assert.equal(store.mrs[0].lines[0].status, 'ORDERED');

    // Reopening the 3 short-closed units succeeds and brings orderedQty back to 15
    const reclaimed = await reclaimLineFromRequisitions(po, po.lines[0], 3, { _fake: true });
    assert.equal(reclaimed, 3);
    assert.equal(store.mrs[0].lines[0].orderedQty, 15);

    // Full cancellation of all 15 restores PR back to OPEN with orderedQty = 0
    await releaseLineToRequisitions(po, po.lines[0], 15, { _fake: true });
    assert.equal(store.mrs[0].lines[0].orderedQty, 0);
    assert.equal(store.mrs[0].lines[0].status, 'OPEN');
  } finally {
    restore();
  }
});

test('BOQ requirements and boqLineRequirements deduct max(requested, ordered) so over-ordered POs reduce open BOQ capacity accurately', () => {
  const pId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const iId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
  const points = [{
    _id: pId, code: '1.1', kind: 'MATERIAL', item: iId, description: 'SS Pipe', sku: 'SS-PIPE', uom: 'MTR',
    quantity: 10, rate: 100, amount: 1000,
    materials: [{ item: iId, name: 'SS Pipe', sku: 'SS-PIPE', uom: 'MTR', planned: 10, issued: 0 }],
  }];
  // Partial PR requested 4, purchaser increased PO to 7 (within BOQ limit 10) -> remaining open BOQ must be 3, not 6
  const totals = new Map([[`${pId}/${iId}`, { requested: 4, ordered: 7, received: 0 }]]);
  const [matRow] = requirements(points, totals);
  const [boqRow] = boqLineRequirements(points, totals);
  assert.equal(matRow.open, 3);
  assert.equal(matRow.orderCapacity, 3);
  assert.equal(boqRow.open, 3);
  assert.equal(boqRow.orderCapacity, 3);
});
