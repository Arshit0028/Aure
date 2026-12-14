import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import '../../src/models/index.js';
import { applySalesUpgrade } from '../../src/models/salesUpgrade.js';
import { workOrderBlockers, orderedOn, removalPlan, removeOrder, seams } from '../../src/services/orderRemoval.js';

/* Round 121 — deleting a sales order punched twice (SO/2026/00008) with its 64 work orders: a preview
   of everything it touches and everything that stops it, then the deletion through the ERP's own
   cancel paths; the BOMs stay (SO/2026/00014 is built to them). */
mongoose.set('bufferCommands', false);
applySalesUpgrade();
const oid = () => new mongoose.Types.ObjectId();
const chain = (v) => { const q = { select: () => q, populate: () => q, sort: () => q, limit: () => q, session: () => q, lean: async () => v, then: (r, j) => Promise.resolve(v).then(r, j) }; return q; };
const stubbed = [];
const stub = (obj, key, fn) => { stubbed.push([obj, key, obj[key]]); obj[key] = fn; };
const restore = () => { while (stubbed.length) { const [o, k, v] = stubbed.pop(); o[k] = v; } };
const keep = { ...seams };

const BOM = oid();
const so = () => ({ _id: oid(), number: 'SO/2026/00008', status: 'DRAFT', confirmedAt: new Date(), invoiceStatus: 'NOT_INVOICED', customer: { name: 'Jupiter' },
  lines: Array.from({ length: 60 }, (_, i) => ({ _id: oid(), bom: i === 0 ? BOM : null, description: `Panel ${i + 1}`, quantity: 1 })) });
const wo = (o, i, over = {}) => ({ _id: oid(), number: `WO/2026/0008-${i + 1}`, status: 'RELEASED', salesOrderLine: o.lines[i % 60]._id, quantity: 1, producedQty: 0, releasedToFgQty: 0, dispatchedQty: 0, components: [{ issuedQty: 0, returnedQty: 0 }], bom: BOM, ...over });
const world = ({ order, wos, prs = [], smrs = [], challans = [], others = [] }) => {
  stub(mongoose.model('SalesOrder'), 'findById', () => chain(order));
  stub(mongoose.model('SalesOrder'), 'find', () => chain(others));
  stub(mongoose.model('WorkOrder'), 'find', () => chain(wos));
  stub(mongoose.model('MaterialRequest'), 'find', () => chain(prs));
  stub(mongoose.model('StoreRequisition'), 'find', () => chain(smrs));
  stub(mongoose.model('DeliveryChallan'), 'find', () => chain(challans));
  stub(mongoose.model('Shipment'), 'find', () => chain([]));
  stub(mongoose.model('SalesInvoice'), 'find', () => chain([]));
  stub(mongoose.model('Bom'), 'find', () => chain([{ _id: BOM, number: 'BOM/NEMR001/0018', version: 3, status: 'APPROVED' }]));
};

test('what stops a work order being cancelled: material out and not back, panels made, in stock or dispatched', () => {
  assert.deepEqual(workOrderBlockers({ status: 'RELEASED', components: [{ issuedQty: 5, returnedQty: 5 }] }), []);
  const b = workOrderBlockers({ status: 'IN_PROGRESS', components: [{ issuedQty: 5, returnedQty: 2 }], producedQty: 1, releasedToFgQty: 1, dispatchedQty: 1 });
  assert.equal(b.length, 4);
  assert.match(b[0], /material issued to it and not returned \(3 unit/);
  assert.match(workOrderBlockers({ status: 'CLOSED' })[0], /it is closed/);
  assert.equal(orderedOn({ lines: [{ orderedQty: 4 }, { orderedQty: 3, status: 'CANCELLED' }] }), 4);
});

test('the preview: 64 work orders, the requisitions, the BOMs kept and who else uses them, nothing in the way', async (t) => {
  t.after(restore);
  const o = so();
  const wos = Array.from({ length: 64 }, (_, i) => wo(o, i));
  world({ order: o, wos, prs: [{ _id: oid(), number: 'PR-1', status: 'PENDING_APPROVAL', workOrder: wos[0]._id, lines: [{ orderedQty: 0 }] }], others: [{ number: 'SO/2026/00014', lines: [{ bom: BOM }] }] });
  const plan = await removalPlan(String(o._id));
  assert.equal(plan.canDelete, true);
  assert.equal(plan.summary.workOrders, 64);
  assert.equal(plan.summary.requisitions, 1);
  assert.deepEqual(plan.boms.map((b) => b.usedBy), [['SO/2026/00014']]);
  assert.equal(plan.workOrders[63].number, 'WO/2026/0008-64');
});

test('the preview names every blocker: issued material, a PO on a requisition, a challan, an invoiced order', async (t) => {
  t.after(restore);
  const o = { ...so(), invoiceStatus: 'PARTIAL' };
  const wos = [wo(o, 0, { components: [{ issuedQty: 2, returnedQty: 0 }] }), wo(o, 1)];
  world({ order: o, wos, prs: [{ _id: oid(), number: 'PR-7', status: 'APPROVED', lines: [{ orderedQty: 6 }] }], challans: [{ number: 'DC-3', status: 'APPROVED' }] });
  const plan = await removalPlan(String(o._id));
  assert.equal(plan.canDelete, false);
  const text = plan.blockers.join(' | ');
  assert.match(text, /has been invoiced/);
  assert.match(text, /WO\/2026\/0008-1: material issued/);
  assert.match(text, /PR-7: 6 unit\(s\) already on purchase orders/);
  assert.match(text, /Delivery challan DC-3/);
  assert.equal(plan.blockers.length, 4);
});

test('deleting: refused without a reason, the typed number, or while anything stops it', async (t) => {
  t.after(restore);
  const o = so();
  world({ order: o, wos: [wo(o, 0, { producedQty: 1 })] });
  await assert.rejects(removeOrder({ soId: String(o._id), confirm: 'SO/2026/00008', reason: 'dup', actor: {} }), /at least 10 characters/);
  await assert.rejects(removeOrder({ soId: String(o._id), confirm: 'SO/2026/00014', reason: 'Punched twice by mistake', actor: {} }), /Type the order number, SO\/2026\/00008/);
  await assert.rejects(removeOrder({ soId: String(o._id), confirm: 'so/2026/00008', reason: 'Punched twice by mistake', actor: {} }), /cannot be deleted yet:\n {2}· WO\/2026\/0008-1: 1 panel\(s\) produced/);
});

test('deleting: requisitions cancelled, every work order cancelled and its reservation released, the order cancelled and archived, BOMs kept', async (t) => {
  t.after(() => { restore(); Object.assign(seams, keep); });
  const o = so();
  const wos = Array.from({ length: 64 }, (_, i) => wo(o, i, i === 5 ? { status: 'CANCELLED' } : {}));
  world({ order: o, wos, prs: [{ _id: oid(), number: 'PR-1', status: 'DRAFT', lines: [] }, { _id: oid(), number: 'PR-2', status: 'CANCELLED', lines: [] }], smrs: [{ _id: oid(), number: 'SMR-4', status: 'DRAFT', workOrder: wos[1]._id }] });
  const calls = { pr: [], smr: [], res: 0, cancelOrder: 0, audit: 0 };
  Object.assign(seams, {
    cancelPr: async ({ id, reason }) => { calls.pr.push(String(id)); assert.match(reason, /SO\/2026\/00008 deleted: Punched twice/); },
    cancelSmr: async () => { calls.smr.push(1); },
    releaseReservation: async () => { calls.res += 1; return 2; },
    cancelOrder: async ({ order }) => { calls.cancelOrder += 1; assert.equal(order.number, 'SO/2026/00008'); },
    audit: async () => { calls.audit += 1; },
  });
  const cancelled = []; stub(mongoose.model('WorkOrder'), 'updateOne', async (f, u) => { cancelled.push(String(f._id)); assert.deepEqual(u, { $set: { status: 'CANCELLED' } }); assert.deepEqual(f.status, { $nin: ['CANCELLED', 'COMPLETED', 'CLOSED'] }); return { modifiedCount: 1 }; });
  let archived; stub(mongoose.model('SalesOrder'), 'updateOne', async (f, u) => { archived = u.$set; return { modifiedCount: 1 }; });
  const out = await removeOrder({ soId: String(o._id), confirm: ' SO/2026/00008 ', reason: 'Punched twice by mistake — SO/2026/00014 is the order', actor: { _id: oid() } });
  assert.equal(calls.pr.length, 1, 'a cancelled requisition is passed over');
  assert.equal(calls.smr.length, 1);
  assert.equal(cancelled.length, 63, 'the one already cancelled is passed over');
  assert.equal(calls.res, 63);
  assert.equal(out.done.reservationsReleased, 126);
  assert.equal(calls.cancelOrder, 1);
  assert.ok(archived.deletedAt instanceof Date);
  assert.deepEqual(out.kept.boms.map((b) => b.label), ['BOM/NEMR001/0018 v3']);
});

test('a work order that changed under the deletion stops it, named', async (t) => {
  t.after(() => { restore(); Object.assign(seams, keep); });
  const o = so();
  world({ order: o, wos: [wo(o, 0), wo(o, 1)] });
  Object.assign(seams, { releaseReservation: async () => 0, audit: async () => {} });
  let n = 0; stub(mongoose.model('WorkOrder'), 'updateOne', async () => ({ modifiedCount: n++ === 0 ? 1 : 0 }));
  await assert.rejects(removeOrder({ soId: String(o._id), confirm: 'SO/2026/00008', reason: 'Punched twice by mistake', actor: { _id: oid() } }), /WO\/2026\/0008-2 changed while the order was being deleted/);
});
