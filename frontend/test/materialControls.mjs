import assert from 'node:assert/strict';

// Uses the same disposable replica set and real API sessions as the project suite.
export async function materialControls({ db, api, web, owner, other, manager, approver, plant, code, id, unit, warehouse }) {
  assert.equal(db.databaseName, 'aure_ci_projects');
  const prefix = 'CI-MRP-' + code + '-';
  const sku = (suffix, extra = {}) => ({ _id: id(), sku: prefix + suffix, name: suffix,
    plant, uom: unit, isActive: true, type: 'RAW', ...extra });
  const product = sku('PRODUCT', { type: 'FINISHED' });
  const A = sku('A'), B = sku('B'), C = sku('C', { reorderLevel: 10 });
  await db.collection('items').insertMany([product, A, B, C]);
  const parts = [A, B].map((item, index) => ({ _id: id(), plant, number: item.sku,
    code: item.sku, version: index + 1, item: product._id, status: 'APPROVED', quantity: 1,
    components: [{ item: item._id, quantity: 1 }] }));
  await db.collection('boms').insertMany(parts);
  const lines = parts.map(p => ({ _id: id(), item: product._id, quantity: 1, bom: p._id }));
  const so = { _id: id(), number: prefix + 'SO', status: 'CONFIRMED', plant, lines };
  await db.collection('salesorders').insertOne(so);
  const work = { _id: id(), number: prefix + 'WO', status: 'RELEASED', plant, salesOrder: so._id,
    salesOrderLine: lines[1]._id, item: product._id, quantity: 1, components: [{item: B._id, requiredQty: 1}] };
  const jobs = db.collection('workorders');
  await jobs.insertOne(work);
  const po = { _id: id(), number: prefix + 'PO', plant, status: 'APPROVED',
    lines: [{ _id: id(), item: C._id, quantity: 10, receivedQty: 0 }] };
  await db.collection('purchaseorders').insertOne(po);
  async function read(user, path) {
    const res = await user.c.request.get(api + path, { headers: user.h });
    assert.equal(res.status(), 200, await res.text());
    const { data } = await res.json();
    const rows = Array.isArray(data) ? data : data.rows;
    const fixture = rows.filter(r => r.item.sku?.startsWith('CI-MRP-'));
    if (user === owner) assert.ok(fixture.every(r => r.item.sku.startsWith(prefix)), 'Cross-plant result');
    return fixture.filter(r => r.item.sku.startsWith(prefix));
  }
  const plan = user => read(user, '/api/mrp/plan');
  const suggestions = user => read(user, '/api/production/mrp/suggestions');
  const rows = await plan(owner);
  const original = await suggestions(owner);
  assert.deepEqual(rows.map(r => [r.item.sku, r.demand]).sort(), [[A.sku, 1], [B.sku, 1]]);
  assert.deepEqual(original.map(r => [r.item.sku, r.required]), [[B.sku, 1]]);
  assert.equal((await plan(other)).length, 0);
  assert.equal((await suggestions(other)).length, 0);

  // Verify the real entry point, not just API availability. Only navigating
  // to the optional review should load the full plan.
  const page = owner.p;
  let coverageRequests = 0;
  const count = request => { if (new URL(request.url()).pathname === '/api/mrp/plan') coverageRequests++; };
  page.on('request', count);
  const start = performance.now();
  await page.goto(web + '/production/mrp');
  const visible = sku => page.getByText(sku, {exact:true});
  await visible(B.sku).waitFor();
  const plannerMs = Math.round(performance.now() - start);
  assert.equal(coverageRequests, 0);
  assert.equal(await visible(A.sku).count(), 0);
  const click = performance.now();
  await page.getByRole('link',{name:'Review supply coverage'}).click();
  await visible(A.sku).waitFor();
  await visible(B.sku).waitFor();
  const coverageMs = Math.round(performance.now() - click);
  assert.ok(coverageRequests > 0);
  await page.getByRole('button',{name:'Show sources for ' + A.sku}).click();
  await page.getByText(/Sales \(no WO\)/).first().waitFor();
  await page.getByRole('link',{name:'Back to MRP planner'}).click();
  // B appears in both screens, so wait for the planner itself to return.
  await page.getByRole('link',{name:'Review supply coverage'}).waitFor();
  await visible(B.sku).waitFor();
  assert.equal(await visible(A.sku).count(), 0);
  page.off('request',count);
  console.log('Portal navigation', JSON.stringify({code,plannerMs,coverageMs}));

  // Simulate the missing legacy owner on the disposable database. A failed
  // refresh must not leave prior rows, or present an empty plan as success.
  const plants = db.collection('plants');
  const nemr = await plants.findOne({code:'NEMR'});
  const retry = () => page.getByRole('button',{name:'Recalculate',exact:true}).click();
  const error = page.getByRole('alert').filter({hasText:'Unable to verify current shortages'});
  const noShortages = page.getByRole('heading',{name:'Nothing is short'});
  try {
    await plants.updateOne({_id:nemr._id},{$set:{code:'CI-UNRESOLVED'}});
    const denied = page.waitForResponse(r => new URL(r.url()).pathname === '/api/production/mrp/suggestions');
    await retry();
    assert.equal((await denied).status(),403);
    await error.waitFor();
    assert.equal(await noShortages.count(),0);
    assert.equal(await visible(B.sku).count(),0);
    await page.goto(web+'/production/mrp');
    await error.waitFor();
    assert.equal(await noShortages.count(),0);
  } finally {
    await plants.updateOne({_id:nemr._id},{$set:{code:'NEMR'}});
  }
  await retry();
  await visible(B.sku).waitFor();
  assert.equal(await error.count(),0);
  const queue = page.waitForResponse(r => new URL(r.url()).pathname === '/api/production/floor/work-orders');
  await page.goto(web+'/production/work-orders');
  const response = await queue;
  assert.equal(response.status(),200,(await response.text()).slice(0,250));
  await page.getByRole('heading',{name:'Production work desk'}).waitFor();
  console.log(code, 'Production work desk, failed planner load, stale row suppression and retry passed.');

  // Same session and data for both endpoints. These are authenticated reads,
  // not distinct users or a production capacity estimate.
  for (const [screen, fetchRows, expected] of [['planner', suggestions, original], ['coverage', plan, rows]]) {
    for (const parallel of [1, 5, 10]) {
      const times = [];
      const begin = performance.now();
      await Promise.all(Array.from({ length: parallel }, async () => {
        for (let i = 0; i < 30 / parallel; i++) {
          const t = performance.now();
          const actual = await fetchRows(owner);
          times.push(performance.now() - t);
          assert.deepEqual(actual, expected);
        }
      }));
      times.sort((a,b) => a-b);
      console.log('Portal reads', JSON.stringify({ code, screen, parallel, samples: times.length,
        p50Ms: Math.round(times[14]), p95Ms: Math.round(times[28]), elapsedMs: Math.round(performance.now() - begin) }));
    }
  }

  const purchaseOrderLine = po.lines[0]._id;
  const stock = { _id:id(), item:B._id, warehouse, quantity:2, reserved:2, batchNo:'CI-DEFAULT' };
  await db.collection('stockbalances').insertOne(stock);
  const held = (await suggestions(owner)).find(r=>r.item.sku===B.sku);
  assert.deepEqual([held.onHand,held.free,held.shortage],[2,0,1]);
  await db.collection('stockbalances').updateOne({_id:stock._id},{$set:{reserved:1}});
  assert.equal((await suggestions(owner)).length,0);
  await db.collection('stockbalances').deleteOne({_id:stock._id});
  const receipt = { _id: id(), number: prefix + 'GRN', plant, purchaseOrder: po._id,
    status: 'DRAFT', qcStatus: 'PENDING', lines: [{ item: C._id, purchaseOrderLine, receivedQty: 2 }] };
  const balance = { _id: id(), item: C._id, warehouse, quantity: 4, reserved: 1, batchNo: 'CI-MRP' };
  await db.collection('stockbalances').insertOne(balance);
  await db.collection('purchaseorders').updateOne({ _id: po._id }, { $set: { 'lines.0.receivedQty': 4 } });
  await db.collection('grns').insertOne(receipt);
  const reorder = async () => (await plan(owner)).find(r => r.item.sku === C.sku);
  assert.equal(await reorder(), undefined, '4 accepted + 2 pending + 4 still due cover the reorder point');
  const adjustment = { plant, purchaseOrder: po._id, purchaseOrderLine };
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
  assert.equal((await plan(owner)).find(r => r.item.sku === C.sku).suggested, 3);

  const foreign = await other.c.request.post(api + '/api/production/mrp/create-material-request', {
    headers: { ...other.h, 'Idempotency-Key': String(id()) }, data: { lines: [{ item: C._id, quantity: 3 }] },
  });
  assert.equal(foreign.status(), 403, await foreign.text());
  assert.equal(await db.collection('materialrequests').countDocuments({'lines.item':C._id}),0);
  const headers = { ...owner.h, 'Idempotency-Key': String(id()) };
  const submit = quantity => owner.c.request.post(api + '/api/production/mrp/create-material-request',
    { headers, data: { lines: [{ item: C._id, quantity, free: 0, shortage: 3 }] } });
  const attempts = await Promise.all([submit(3), submit(3)]);
  for (const res of attempts) assert.equal(res.status(), 201, await res.text());
  const mr = (await attempts[0].json()).data;
  assert.equal(mr.number, (await attempts[1].json()).data.number);
  assert.ok(mr.number.includes('/' + code + '/'), mr.number);
  assert.equal(await db.collection('materialrequests').countDocuments({'lines.item':C._id}),1);
  assert.equal((await submit(4)).status(), 409);
  assert.equal(await reorder(), undefined, 'the existing open request covers the residual gap');

  const before = [...work.components, {item: A._id, requiredQty: 3}];
  const ch = { _id: id(), plant, workOrder: work._id, status: 'PROPOSED',
    proposedBy: approver, before, after: work.components, reason: 'Test removal' };
  await db.collection('wo_bom_changes').insertOne(ch);
  await jobs.updateOne({_id: work._id}, { $set: { components: [before[0], {...before[1], issuedQty: 2}] } });
  const decide = () => owner.c.request.post(api + '/api/bom-engineering/changes/' + ch._id + '/decision',
    { headers: owner.h, data: { approve: true } });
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
  console.log(code, 'Line-specific MRP, plant isolation, reorder supply, safe retry and atomic BOM decisions passed.');
}
