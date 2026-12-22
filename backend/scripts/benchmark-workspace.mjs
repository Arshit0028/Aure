import mongoose from 'mongoose';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { thresholdStock } from '../src/services/thresholdStock.js';
import { listProjects } from '../src/modules/projects/service.js';
// A private scratch database on an explicitly selected, disposable loopback replica.
// Do not inherit the application's Mongo URI or run against an existing database.
assert.equal(process.argv[2], '--local-fixture', 'Pass --local-fixture on a disposable local replica set');
const uri =
  'mongodb://127.0.0.1:27017/aure_perf_' +
  new mongoose.Types.ObjectId() +
  '?replicaSet=rs0&directConnection=true';
mongoose.set('autoIndex', false);
await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 5000 });
try {
  const db = mongoose.connection.db,
    oid = () => new mongoose.Types.ObjectId();
  const plant = oid(),
    warehouse = oid(),
    user = oid();
  assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), []);
  console.log('Isolated fixture', db.databaseName);
  const items = Array.from({ length: 4000 }, (_, i) => ({
    _id: oid(),
    plant,
    isActive: true,
    reorderLevel: i % 20 === 0 ? 10 : 0,
    minStock: i % 40 === 1 ? 10 : 0,
    sku: 'IT' + String(i).padStart(5, '0'),
    name: 'Item ' + i,
    type: 'RAW',
  }));
  const balances = items.map((x, i) => ({
    item: x._id,
    warehouse,
    quantity: 3,
    lastMovementAt: new Date(i % 100 === 0 ? '2025-12-20' : '2026-12-20'),
  }));
  const group = oid();
  for (let i = 0; i < items.length; i++) {
    items[i].materialGroup = group;
    balances[i].valuation = 15;
    balances[i].avgCost = 5;
    balances[i].batchNo = 'B' + i;
    balances[i].reserved = 0;
  }
  await db.collection('warehouses').insertOne({ _id: warehouse, code: 'STR', name: 'Store' });
  await db.collection('materialgroups').insertOne({ _id: group, code: 'CU', name: 'Copper' });
  const projects = Array.from({ length: 90 }, (_, i) => ({
    _id: oid(),
    plant,
    updatedAt: new Date(1730000000000 + i),
    clientName: 'Test',
    name: 'Test ' + i,
    number: 'PROJ' + i,
    sourceReview: { metadata: 'review'.repeat(800) },
    status: 'IN_PROGRESS',
    contractValue: 3500,
    totalBilled: 1000,
    totalMaterial: 0,
    totalExpense: 0,
    viewers: [user],
  }));
  for (const [name, rows] of Object.entries({ items, stockbalances: balances, nationalprojects: projects }))
    await db.collection(name).insertMany(rows);
  await db.collection('stockbalances').createIndex({ item: 1, warehouse: 1, batchNo: 1 }, { unique: true });
  await db
    .collection('stockbalances')
    .createIndex({ warehouse: 1, quantity: -1 }, { name: 'stock_by_store' });
  await db.collection('items').createIndex({ plant: 1 });
  await db.collection('nationalprojects').createIndex({ plant: 1, status: 1, updatedAt: -1 });
  const stats = async () => {
    const queries = {
      threshold: db.collection('items').find({ isActive: true, reorderLevel: { $gt: 0 } }),
      low: db
        .collection('items')
        .find({ isActive: true, $or: [{ reorderLevel: { $gt: 0 } }, { minStock: { $gt: 0 } }] }),
      dead: db
        .collection('stockbalances')
        .find({
          warehouse: { $in: [warehouse] },
          quantity: { $gt: 0 },
          $or: [{ lastMovementAt: null }, { lastMovementAt: { $lt: new Date('2026-06-24') } }],
        }),
      project: db.collection('nationalprojects').find({ plant }).sort({ updatedAt: -1, _id: -1 }).limit(30),
    };
    for (const [k, query] of Object.entries(queries)) {
      const { executionStats: s, queryPlanner: p } = await query.explain('executionStats');
      console.log(
        k,
        s.nReturned,
        s.totalDocsExamined,
        s.totalKeysExamined,
        [...JSON.stringify(p.winningPlan).matchAll(/"stage":"([^"]+)"/g)].map((m) => m[1]).join(' '),
      );
    }
  };
  const migration = (...args) =>
    execFileSync(process.execPath, ['scripts/create-indexes.ts', ...args], {
      encoding: 'utf8',
      env: { ...process.env, MONGO_URI: uri },
    });
  await stats();
  const preview = migration(),
    applied = migration('--apply'),
    repeat = migration('--apply');
  console.log(preview, applied, repeat);
  assert.equal(repeat.match(/^present /gm)?.length, 4);
  assert.ok(!repeat.includes('creating'));
  await stats();
  const measure = (label, data, meta = null) => {
    const payload = JSON.stringify({ data, meta, error: null });
    console.log(label, Buffer.byteLength(payload), gzipSync(payload).length);
  };
  const actor = { _id: user, permissionSet: new Set(['projects.update']) };
  const before = await listProjects(plant, {}, actor);
  const after = await listProjects(plant, { view: 'cards' }, actor);
  assert.equal(before.rows.length, 30);
  assert.deepEqual(
    before.rows.map((x) => x._id),
    after.rows.map((x) => x._id),
  );
  assert.equal(after.rows[0].sourceReview, undefined);
  measure('project.full', before);
  measure('project.cards', after);
  for (const reorder of [false, true]) {
    const old = await thresholdStock({}, reorder);
    const page = await thresholdStock({ page: 1, limit: 50 }, reorder);
    assert.equal(old.rows.length, reorder ? 200 : 300);
    assert.equal(old.rows.length, page.meta.total);
    assert.equal(page.rows.length, 50);
    assert.deepEqual(
      old.rows.sort((a, b) => (a.sku || a.item.sku).localeCompare(b.sku || b.item.sku)).slice(0, 50),
      page.rows,
    );
    measure('stock.full.' + reorder, old.rows, old.meta);
    measure('stock.paged.' + reorder, page.rows, page.meta);
  }
  const { stockSnapshot } = await import('../src/services/stockService.js');
  const { batchPage } = await import('../src/services/batchPage.js');
  const { Item } = await import('../src/models/index.js');
  const raw = await stockSnapshot();
  assert.equal(raw.length, 4000);
  const reduced = await stockSnapshot({ compact: true });
  const { rows, meta } = batchPage(reduced, {}, { limit: 100, page: 1, skip: 0 });
  await Item.populate(
    rows.map((row) => row.item),
    { path: 'materialGroup', select: 'code name', options: { lean: true } },
  );
  assert.equal(meta.batchCount, 4000);
  assert.equal(meta.totalValue, 60000);
  assert.equal(rows.length, 100);
  for (const row of rows) {
    const old = raw.find((x) => String(x._id) === String(row._id));
    assert.deepEqual(row.fifo, old.fifo);
    assert.equal(row.item.materialGroup.code, 'CU');
    assert.deepEqual(row.item.materialGroup, old.item.materialGroup);
    assert.deepEqual(row.warehouse, old.warehouse);
  }
  measure('batches.full', raw, { count: raw.length });
  measure('batches.page', rows, meta);
  if (process.argv.includes('--registers')) {
    const { benchmarkRegisters } = await import('./benchmark-registers.mjs');
    await benchmarkRegisters({ plant, item: items[0]._id, migration, measure });
  }
} finally {
  await mongoose.disconnect();
}
