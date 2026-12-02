import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

/*
 * Round 117, level 3 — a 64-panel sales order carried every panel's BOQ sheet inside its lines
 * (~880 KB), and every screen reading the order read all of it. The sheets now live in their own
 * collection (OrderPanelSheet), keyed by lines.panel.sheetKey. Orders punched before are moved at
 * start-up by relocateInline(): each sheet is copied, read back and compared before it is taken
 * off the line, a second run finds nothing to do, and the sheets read back are the same.
 *
 * Needs MONGO_URI (it uses its own database next to the one named); skips without.
 */
const URI = process.env.MONGO_URI || process.env.MONGODB_URI;
const dbName = `panelsheets_test_${process.pid}`;

after(async () => {
  if (mongoose.connection.readyState === 1) {
    if (mongoose.connection.name === dbName) await mongoose.connection.db.dropDatabase().catch(() => {});
    await mongoose.disconnect().catch(() => {});
  }
});

const sheet = (n) => ({
  enclosure: { sections: [{ name: `Section ${n}`, qty: n }] },
  busbars: { lines: [{ size: '50x10', length: 1200 + n }] },
  groups: [{ title: 'Breakers', lines: Array.from({ length: 40 }, (_, i) => ({ description: `MCCB ${n}-${i}`, make: 'L&T', qty: i + 1, rate: 1000 + i })) }],
});

test('sheets inside order lines are moved out, read back identical, and a second run does nothing', async (t) => {
  if (!URI) return t.skip('no MONGO_URI');
  try { await mongoose.connect(URI, { dbName, serverSelectionTimeoutMS: 4000 }); } catch { return t.skip('MongoDB not reachable'); }
  const cache = await import('../../src/services/cache.js'); // first, as in the app: the models get its hooks
  await import('../../src/models/index.js');
  const { relocateInline, sheetsByKey } = await import('../../src/services/orderPanelSheets.js');
  const coll = mongoose.model('SalesOrder').collection;

  const lines = Array.from({ length: 6 }, (_, i) => ({
    _id: new mongoose.Types.ObjectId(), description: `Panel ${i + 1}`, quantity: 1,
    ...(i < 5 ? { panel: { title: `Panel ${i + 1}`, printBom: true, sheet: sheet(i + 1), boq: { sheetName: `P${i + 1}` } } } : {}),
  }));
  const { insertedId } = await coll.insertOne({ number: 'SO/TEST/0001', customer: new mongoose.Types.ObjectId(), status: 'DRAFT', lines });
  const before = await coll.findOne({ _id: insertedId });

  const first = await relocateInline();
  assert.deepEqual(first, { orders: 1, sheets: 5, skipped: 0 });

  const after_ = await coll.findOne({ _id: insertedId });
  for (const [i, l] of after_.lines.entries()) {
    if (i === 5) { assert.equal(l.panel, undefined, 'a line without a panel is left alone'); continue; }
    assert.equal(l.panel.sheet, undefined, 'the sheet is off the line');
    assert.ok(l.panel.sheetKey, 'and the line names where it went');
    assert.equal(l.panel.title, before.lines[i].panel.title, 'everything else on the panel stays');
    assert.deepEqual(l.panel.boq, before.lines[i].panel.boq);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(after_)) < Buffer.byteLength(JSON.stringify(before)) / 5, 'the order is a fraction of its size');

  const stored = await sheetsByKey(insertedId);
  assert.equal(stored.size, 5);
  for (const [i, l] of after_.lines.slice(0, 5).entries()) {
    assert.deepEqual(stored.get(l.panel.sheetKey), before.lines[i].panel.sheet, `sheet ${i + 1} reads back exactly`);
  }
  /* A second read comes from the cache — the same sheets, and each caller its own copy. */
  const again = await sheetsByKey(insertedId);
  const k = after_.lines[0].panel.sheetKey;
  assert.deepEqual(again.get(k), stored.get(k));
  assert.ok((await cache.stats()).hits >= 5, 'the second read was served from the cache');
  again.get(k).groups[0].lines.length = 0;
  assert.equal((await sheetsByKey(insertedId)).get(k).groups[0].lines.length, 40, 'changing one copy changes no other');

  assert.deepEqual(await relocateInline(), { orders: 0, sheets: 0, skipped: 0 }, 'nothing left to move');
});
