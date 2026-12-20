import assert from 'node:assert/strict';

// Uses the same disposable replica set and real API sessions as the project suite.
export async function materialControls({ db, api, m, f, manager, approver, national, id, unit, warehouse }) {
  assert.equal(db.databaseName, 'aure_ci_projects');
  const sku = (suffix, extra = {}) => ({ _id: id(), sku: 'CI-MRP-' + suffix, name: suffix,
    plant: national, uom: unit, isActive: true, type: 'RAW', ...extra });
  const product = sku('PRODUCT', { type: 'FINISHED' });
  const A = sku('A'), B = sku('B'), C = sku('C', { reorderLevel: 10 });
  await db.collection('items').insertMany([product, A, B, C]);
  const parts = [A, B].map((item, index) => ({ _id: id(), plant: national, number: item.sku,
    code: item.sku, version: index + 1, item: product._id, status: 'APPROVED', quantity: 1,
    components: [{ item: item._id, quantity: 1 }] }));
  await db.collection('boms').insertMany(parts);
  const lines = parts.map(p => ({ _id: id(), item: product._id, quantity: 1, bom: p._id }));
  const so = { _id: id(), number: 'CI-MRP-SO', status: 'CONFIRMED', plant: national, lines };
  await db.collection('salesorders').insertOne(so);
  const work = { _id: id(), number: 'CI-MRP-WO', status: 'RELEASED', plant: national, salesOrder: so._id,
    salesOrderLine: lines[1]._id, item: product._id, quantity: 1, components: [{item: B._id, requiredQty: 1}] };
  const jobs = db.collection('workorders');
  await jobs.insertOne(work);
  const po = { _id: id(), number: 'CI-MRP-PO', plant: national, status: 'APPROVED',
    lines: [{ _id: id(), item: C._id, quantity: 10, receivedQty: 0 }] };
  await db.collection('purchaseorders').insertOne(po);
  async function plan(user) {
    const res = await user.c.request.get(api + '/api/mrp/plan', { headers: user.h });
    assert.equal(res.status(), 200, await res.text());
    return (await res.json()).data.rows.filter(r => r.item.sku?.startsWith('CI-MRP-'));
  }
  const rows = await plan(m);
  assert.deepEqual(rows.map(r => [r.item.sku, r.demand]).sort(), [[A.sku, 1], [B.sku, 1]]);
  assert.equal((await plan(f)).length, 0);
  // Synthetic read-only workload. Compare the same demand under bounded
  // concurrency without applying unstable wall-clock thresholds on CI runners.
  for (const parallel of [1, 5, 10]) {
    const times = [];
    const start = performance.now();
    await Promise.all(Array.from({ length: parallel }, async () => {
      for (let i = 0; i < 30 / parallel; i++) {
        const t = performance.now();
        const actual = await plan(m);
        times.push(performance.now() - t);
        assert.deepEqual(actual, rows);
      }
    }));
    times.sort((a,b) => a-b);
    console.log('Synthetic MRP reads', JSON.stringify({ parallel, samples: times.length,
      p50Ms: Math.round(times[14]), p95Ms: Math.round(times[28]), elapsedMs: Math.round(performance.now() - start) }));
  }

  const purchaseOrderLine = po.lines[0]._id;
  const receipt = { _id: id(), number: 'CI-MRP-GRN', plant: national, purchaseOrder: po._id,
    status: 'DRAFT', qcStatus: 'PENDING', lines: [{ item: C._id, purchaseOrderLine, receivedQty: 2 }] };
  const balance = { _id: id(), item: C._id, warehouse, quantity: 4, reserved: 1, batchNo: 'CI-MRP' };
  await db.collection('stockbalances').insertOne(balance);
  await db.collection('purchaseorders').updateOne({ _id: po._id }, { $set: { 'lines.0.receivedQty': 4 } });
  await db.collection('grns').insertOne(receipt);
  const reorder = async () => (await plan(m)).find(r => r.item.sku === C.sku);
  assert.equal(await reorder(), undefined, '4 accepted + 2 pending + 4 still due cover the reorder point');
  const adjustment = { plant: national, purchaseOrder: po._id, purchaseOrderLine };
  await db.collection('po_line_closures').insertOne({ ...adjustment, type: 'SHORT_CLOSE', qty: 3 });
  const short = await reorder();
  assert.deepEqual([short.onHand, short.unreserved, short.reserved, short.inQc, short.onOrder, short.shortBy, short.suggested],
    [4,3,1,2,1,3,3]);
  await db.collection('po_line_closures').insertOne({ ...adjustment, type: 'REOPEN', qty: 1 });
  const reopened = await reorder();
  assert.deepEqual([reopened.suggested, reopened.pegs.adjustments[0].netClosed], [2,2]);
  await db.collection('po_line_closures').deleteMany({ purchaseOrder: po._id });
  await db.collection('grns').deleteOne({ _id: receipt._id });
  await db.collection('stockbalances').deleteOne({ _id: balance._id });
  await db.collection('purchaseorders').updateOne({ _id: po._id }, { $set: { 'lines.0.quantity': 7, 'lines.0.receivedQty': 0 } });
  assert.equal((await plan(m)).find(r => r.item.sku === C.sku).suggested, 3);

  const headers = { ...m.h, 'Idempotency-Key': String(id()) };
  const submit = quantity => m.c.request.post(api + '/api/production/mrp/create-material-request',
    { headers, data: { lines: [{ item: C._id, quantity, free: 0, shortage: 3 }] } });
  const attempts = await Promise.all([submit(3), submit(3)]);
  for (const res of attempts) assert.equal(res.status(), 201, await res.text());
  assert.equal((await attempts[0].json()).data.number, (await attempts[1].json()).data.number);
  assert.equal((await submit(4)).status(), 409);
  assert.equal(await reorder(), undefined, 'the existing open request covers the residual gap');

  const before = [...work.components, {item: A._id, requiredQty: 3}];
  const ch = { _id: id(), plant: national, workOrder: work._id, status: 'PROPOSED',
    proposedBy: approver, before, after: work.components, reason: 'Test removal' };
  await db.collection('wo_bom_changes').insertOne(ch);
  await jobs.updateOne({_id: work._id}, { $set: { components: [before[0], {...before[1], issuedQty: 2}] } });
  const decide = () => m.c.request.post(api + '/api/bom-engineering/changes/' + ch._id + '/decision',
    { headers: m.h, data: { approve: true } });
  const blocked = await decide();
  assert.equal(blocked.status(), 409, await blocked.text());
  assert.equal((await jobs.findOne({_id: work._id})).components.length, 2);
  await jobs.updateOne({_id: work._id}, { $set: { 'components.1.returnedQty': 2 } });
  await jobs.updateOne({_id: work._id}, { $set: { engineeringFrozen: { at: new Date() } } });
  const frozen = await decide();
  assert.equal(frozen.status(), 409, await frozen.text());
  assert.equal((await db.collection('wo_bom_changes').findOne({_id: ch._id})).status, 'PROPOSED');
  await jobs.updateOne({_id: work._id}, { $unset: { engineeringFrozen: 1 } });
  const results = await Promise.all([decide(), decide()]);
  assert.deepEqual(results.map(r => r.status()).sort(), [200,409], (await Promise.all(results.map(r=>r.text()))).join(' '));
  assert.equal((await jobs.findOne({_id: work._id})).bomChangeCount, 1);
  assert.equal((await db.collection('wo_bom_changes').findOne({_id: ch._id})).decidedBy.toString(), manager.toString());
  console.log('Line-specific MRP, plant isolation, reorder supply, safe retry and atomic BOM decisions passed.');
}
