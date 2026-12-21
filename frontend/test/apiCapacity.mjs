import assert from 'node:assert/strict';

// Real authentication and plant middleware, loopback test server only.
export async function verifyApiCapacity({ db, api, plants, id }) {
  assert.equal(db.databaseName, 'aure_ci_projects');
  assert.equal(new URL(api).hostname, 'localhost');
  for (const probe of ['live', 'ready']) {
    const response = await fetch(api + '/health/' + probe);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: probe === 'live' ? 'alive' : 'ready' });
  }
  const health = await (await fetch(api + '/health')).json();
  assert.equal(health.data.status, 'ok');
  assert.deepEqual(Object.keys(health.data.fileStorage).sort(), ['configured', 'verdict']);
  const get = async (user, path) => {
    const response = await user.c.request.get(api + path, { headers: user.h });
    assert.equal(response.status(), 200, (await response.text()).slice(0, 350));
    const timing = response.headers()['server-timing'];
    assert.match(timing, /queue;dur=/);
    return { data: (await response.json()).data, queries: Number(timing.match(/"(\d+) queries"/)[1]),
      ms: Number(timing.match(/total;dur=([\d.]+)/)[1]) };
  };
  const checks = [];
  for (const { user, other, code, plant, item, warehouse } of plants) {
    const line = { _id: id(), item, quantity: 8, rate: 100, discountPct: 10 };
    const salesOrder = id(), prefix = 'API-' + code;
    await db.collection('salesorders').insertOne({ _id: salesOrder, plant, number: prefix,
      status: 'CONFIRMED', lines: [line], grandTotal: 720 });
    const jobs = Array.from({ length: 8 }, (_, n) => ({ _id: id(), number: prefix + '-' + n,
      plant, salesOrder, salesOrderLine: line._id, item, quantity: 1, status: 'COMPLETED',
      operations: [], components: [{ item, requiredQty: 3 }], materialCost: 20, fgValueAbsorbed: 0 }));
    await db.collection('workorders').insertMany(jobs);
    const issues = jobs.map((w, i) => ({_id: id(), number: prefix + '-MI-' + i, plant, warehouse, workOrder: w._id, status: 'POSTED'}));
    await db.collection('materialissues').insertMany(issues);
    await db.collection('stockledgerentries').insertMany(issues.flatMap(issue => ['OUT', 'IN'].map(direction => ({
      _id: id(), plant, warehouse, item, referenceType: 'MaterialIssue', referenceId: issue._id,
      direction, quantity: direction === 'OUT' ? 3 : 1, unitCost: 10, postedAt: new Date(),
    }))));
    await db.collection('productionentries').insertMany(jobs.map(w => ({ _id: id(), plant, number: w.number + '-POST',
      workOrder: w._id, status: 'POSTED', runRate: 20, runMinutes: 30, runCost: 10 })));
    await db.collection('wo_cost_sheets').insertMany(jobs.map(w => ({ _id: id(), plant, workOrder: w._id,
      status: 'OPEN', heads: [{key: 'packing', basis: 'AMOUNT', value: 2}, {key: 'transport', basis: 'AMOUNT', value: 7}] })));
    await db.collection('shipments').insertOne({ _id: id(), number: prefix + '-SHIP', plant, status: 'DELIVERED', salesOrder, freightCost: 15 });
    await db.collection('orderlifecycles').insertOne({ _id: id(), plant, salesOrder,
      costing: { rounds: [{ round: 1, status: 'APPROVED', totalCost: 250 }] } });
    const path = '/api/o2c/overview/profit?ids=' + salesOrder;
    const full = await get(user, '/api/bom-engineering/profit/sales-orders/' + salesOrder);
    const summary = await get(user, path + ',' + salesOrder);
    const { revenue, actualCost, costStarted, costComplete, profit, marginPct, expectedMarginPct, costVariancePct } = full.data;
    assert.equal(revenue, 720);
    assert.equal(actualCost, 8 * (20 + 10 + 2) + 15);
    assert.equal(costComplete, true);
    assert.equal(costVariancePct, 8.4);
    const expected = { [salesOrder]: { revenue, actualCost, costStarted, costComplete, actualProfit: profit,
      marginPct, expectedMarginPct, costVariancePct } };
    assert.deepEqual(summary.data, expected);
    assert.ok(summary.queries > 0 && summary.queries * 2 < full.queries, JSON.stringify([summary.queries, full.queries]));
    assert.deepEqual((await get(other, path)).data, {});
    console.log('Profit API', JSON.stringify({ code, workOrders: jobs.length, detailQueries: full.queries,
      summaryQueries: summary.queries, detailMs: full.ms, summaryMs: summary.ms }));
    checks.push({ user, path, expected });
  }
  const responses = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const { user, path, expected } = checks[i % 2];
    const result = await get(user, path);
    assert.deepEqual(result.data, expected);
    return result.ms;
  }));
  const perf = await get(plants[0].user, '/api/admin/performance');
  const lane = perf.data.capacity.lanes.find(l => l.name === 'reports');
  assert.ok(lane.waited > 0 && lane.peak <= lane.limit && lane.queued === 0);
  for (const {user} of plants) {
    await user.p.goto('http://localhost:5174/admin/performance');
    const table = user.p.getByRole('table', {name: 'Read capacity on this instance'});
    await table.getByText('Reports', {exact:true}).waitFor();
    assert.equal(await table.getByRole('row').count(), 4);
  }
  console.log('Two-plant burst', JSON.stringify({ completed: responses.length, peakReports: lane.peak,
    limit: lane.limit, maxResponseMs: Math.max(...responses) }));
}
