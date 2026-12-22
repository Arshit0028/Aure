import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { registerRead } from '../src/services/registerReads.js';
import { paginate } from '../src/utils/http.js';
import { stockOnHand } from '../src/services/stockOnHand.js';
import indexes from '../src/models/performanceIndexes.js';

// Runs only inside benchmark-workspace's disposable loopback fixture.
// Exercise the ordinary Mongoose read, never an alternate aggregate without scope.
export async function benchmarkRegisters({ plant, item, migration, measure }) {
  const other = new mongoose.Types.ObjectId();
  const party = new mongoose.Types.ObjectId();
  const models = mongoose.models;
  for (const model of [models.Customer, models.Supplier]) {
    await model.collection.insertOne({ _id: party, name: 'Sample', code: 'S' });
  }
  const profiles = [
    ['PurchaseOrder', 'purchaseOrders', 'supplier'],
    ['Grn', 'grns', 'supplier'],
    ['VendorBill', 'vendorBills', 'supplier'],
    ['Shipment', 'shipments', 'customer'],
    ['Bom', 'boms', 'item'],
    ['SalesOrder'],
  ];
  const sample = Array.from({ length: 40 }, (_, i) => ({ item, quantity: i + 1, remarks: 'sample line', rate: 4.5 }));
  const query = name => ({
    filter: { plant: { $in: [plant] } },
    sort: name === 'SalesOrder' ? { date: -1, createdAt: -1, _id: -1 } : { createdAt: -1 },
    page: 1, skip: 0, limit: 25,
  });
  async function explain(name) {
    const { filter, sort, limit } = query(name);
    const result = await models[name].collection.find(filter).sort(sort).limit(limit).explain('executionStats');
    const { nReturned, totalDocsExamined, totalKeysExamined } = result.executionStats;
    const blockingSort = JSON.stringify(result.queryPlanner.winningPlan).includes('"SORT"');
    console.log(name, { nReturned, totalDocsExamined, totalKeysExamined, blockingSort });
    return { nReturned, totalDocsExamined, blockingSort };
  }

  for (const [name] of profiles) {
    const collection = models[name].collection;
    await collection.insertMany(Array.from({ length: 1200 }, (_, i) => {
      const date = new Date(1650000000000 + i);
      return {
        plant: i % 3 === 0 ? other : plant, number: name + i, createdAt: date, date,
        status: 'DRAFT', grandTotal: 98765.43, receiptStatus: 'PENDING', billingStatus: 'PENDING',
        poType: 'MATERIAL', match: { status: 'MATCHED' }, supplier: party, customer: party, item,
        ...(i > 1150 ? { [name === 'Bom' ? 'components' : 'lines']: sample } : {}),
      };
    }));
    await collection.createIndex({ plant: 1 });
    for (const [model, keys] of indexes.INDEXES) {
      if (model === name && !keys.plant) await collection.createIndex(keys);
    }
    await explain(name);
  }
  assert.equal(migration('--registers').match(/^would create /gm)?.length, profiles.length);
  assert.equal(migration('--registers', '--apply').match(/^creating /gm)?.length, profiles.length);
  assert.equal(migration('--registers', '--apply').match(/^present /gm)?.length, profiles.length);

  for (const [name, profile, path] of profiles) {
    assert.deepEqual(await explain(name), { nReturned: 25, totalDocsExamined: 25, blockingSort: false });
    if (!profile) continue;
    const refs = [{ path, select: path === 'item' ? 'name sku' : 'name code' }];
    const view = registerRead(name, profile, refs);
    const full = await paginate(models[name], query(name), refs);
    const small = await paginate(models[name], query(name), view.populate, view.projection);
    assert.equal(full.meta.total, 800);
    assert.deepEqual(small.meta, full.meta);
    assert.equal(small.data.length, 25);
    small.data.forEach((row, i) => {
      const original = full.data[i];
      assert.equal(String(row._id), String(original._id));
      assert.equal(row[path].name, original[path].name);
      assert.equal(row.status, original.status);
      if (name === 'Bom') assert.equal(row.componentCount, original.components.length);
      assert.ok(!row.components && !row.lines);
    });
    measure(profile + '.full', full.data, full.meta);
    measure(profile + '.register', small.data, small.meta);
  }
  const all = await stockOnHand({ limit: 'all' });
  const second = await stockOnHand({ limit: 50, page: 2 });
  assert.equal(second.rows.length, 50);
  assert.equal(second.rows[0].materialGroup.code, 'CU');
  assert.deepEqual(second.rows, all.rows.slice(50, 100));
  assert.deepEqual(second.meta.totals, all.meta.totals);
}
