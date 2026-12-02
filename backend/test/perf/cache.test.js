import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

/*
 * Round 117 — the two-level cache (src/services/cache.js).
 *
 * The rules it must keep: a value is computed once however many ask at the same moment; a write
 * to a model the namespace depends on puts it out at once — and again when a transaction ends, so
 * a reader during the transaction cannot leave the old value behind; a namespace whose model was
 * compiled before the cache loaded is never cached; the memory budget holds; and with Redis two
 * server processes share values and invalidations.
 *
 * The database parts need MONGO_URI (a replica set for the transaction and change-stream parts),
 * the Redis part REDIS_URL — each skips without.
 */

/* Compiled BEFORE the cache loads: it never gets the write hooks. */
const Early = mongoose.model(`CacheEarly${process.pid}`, new mongoose.Schema({ a: Number }));
const cache = await import('../../src/services/cache.js');
const { remember, many, bump, dependsOn, stats, watchChanges, close } = cache;

const URI = process.env.MONGO_URI || process.env.MONGODB_URI;
const REDIS = process.env.REDIS_URL;
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const ns = (label) => `t${process.pid}:${label}:${++n}`;

after(async () => {
  await close();
  if (mongoose.connection.readyState) await mongoose.disconnect().catch(() => {});
});

test('a value is computed once, then served from the cache until its namespace is bumped', async () => {
  const space = ns('basic');
  let calls = 0;
  const f = async () => { calls += 1; return { v: calls }; };
  assert.deepEqual(await remember(space, 'k', 60, f), { v: 1 });
  assert.deepEqual(await remember(space, 'k', 60, f), { v: 1 });
  assert.equal(calls, 1);
  bump(space);
  assert.deepEqual(await remember(space, 'k', 60, f), { v: 2 });
  assert.equal(calls, 2);
});

test('a value expires after its time to live', async () => {
  const space = ns('ttl');
  let calls = 0;
  await remember(space, 'k', 0.05, async () => ++calls);
  await tick(80);
  await remember(space, 'k', 0.05, async () => ++calls);
  assert.equal(calls, 2);
});

test('fifty callers missing at the same moment share one computation', async () => {
  const space = ns('flight');
  let calls = 0;
  const slow = async () => { calls += 1; await tick(30); return 'x'; };
  const out = await Promise.all(Array.from({ length: 50 }, () => remember(space, 'k', 60, slow)));
  assert.equal(calls, 1);
  assert.ok(out.every((v) => v === 'x'));
});

test('a failed computation is not cached', async () => {
  const space = ns('fail');
  await assert.rejects(remember(space, 'k', 60, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await remember(space, 'k', 60, async () => 'ok'), 'ok');
});

test('many(): cached keys from the cache, the rest from one computation', async () => {
  const space = ns('many');
  const asked = [];
  const compute = async (keys) => { asked.push([...keys]); return new Map(keys.map((k) => [k, `v-${k}`])); };
  const first = await many(space, ['a', 'b'], 60, compute);
  assert.deepEqual([...first], [['a', 'v-a'], ['b', 'v-b']]);
  const second = await many(space, ['a', 'b', 'c'], 60, compute);
  assert.equal(second.get('c'), 'v-c');
  assert.deepEqual(asked, [['a', 'b'], ['c']], 'only the missing key is computed the second time');
});

test('the memory budget evicts the least recently used values', async () => {
  const before = process.env.CACHE_L1_MB;
  process.env.CACHE_L1_MB = String(1 / 1024); // 1 KB
  try {
    const space = ns('budget');
    let calls = 0;
    const big = async () => { calls += 1; return 'x'.repeat(600); };
    await remember(space, 'a', 60, big);
    await remember(space, 'b', 60, big); // a + b > 1 KB → a goes
    await remember(space, 'b', 60, big);
    assert.equal(calls, 2, 'b is still cached');
    await remember(space, 'a', 60, big);
    assert.equal(calls, 3, 'a was evicted');
    assert.ok((await stats()).l1Mb <= 1 / 1024 + 0.001);
  } finally {
    if (before === undefined) delete process.env.CACHE_L1_MB; else process.env.CACHE_L1_MB = before;
  }
});

test('CACHE=off computes every time', async () => {
  process.env.CACHE = 'off';
  try {
    const space = ns('off');
    let calls = 0;
    await remember(space, 'k', 60, async () => ++calls);
    await remember(space, 'k', 60, async () => ++calls);
    assert.equal(calls, 2);
  } finally { delete process.env.CACHE; }
});

test('a namespace depending on a model compiled before the cache loaded is never cached', async () => {
  const space = ns('early');
  dependsOn(space, [Early.modelName]);
  let calls = 0;
  await remember(space, 'k', 60, async () => ++calls);
  await remember(space, 'k', 60, async () => ++calls);
  assert.equal(calls, 2);
  assert.equal((await stats()).namespaces.find((x) => x.ns === space)?.cached, false);
});

/* ------------------------------ with MongoDB ------------------------------ */

async function connect(t) {
  if (!URI) { t.skip('no MONGO_URI'); return false; }
  if (mongoose.connection.readyState === 1) return true;
  try { await mongoose.connect(URI, { serverSelectionTimeoutMS: 4000 }); return true; } catch { t.skip('MongoDB not reachable'); return false; }
}

test('every kind of Mongoose write to a model puts its namespaces out', async (t) => {
  if (!(await connect(t))) return;
  const Probe = mongoose.model(`CacheProbe${process.pid}`, new mongoose.Schema({ k: String, v: Number }));
  const space = ns('writes');
  dependsOn(space, [Probe.modelName]);
  try {
    await Probe.create({ k: 'a', v: 1 });
    const read = () => remember(space, 'sum', 600, async () => (await Probe.find().lean()).reduce((s, d) => s + d.v, 0));
    assert.equal(await read(), 1);
    const writes = [
      ['save', async () => { const d = await Probe.findOne({ k: 'a' }); d.v += 1; await d.save(); }],
      ['updateOne', () => Probe.updateOne({ k: 'a' }, { $inc: { v: 1 } })],
      ['findOneAndUpdate', () => Probe.findOneAndUpdate({ k: 'a' }, { $inc: { v: 1 } })],
      ['insertMany', () => Probe.insertMany([{ k: 'b', v: 10 }])],
      ['bulkWrite', () => Probe.bulkWrite([{ updateOne: { filter: { k: 'b' }, update: { $inc: { v: 5 } } } }])],
      ['deleteOne', () => Probe.deleteOne({ k: 'b' })],
    ];
    for (const [label, write] of writes) {
      const was = await read();
      await write();
      const truth = (await Probe.find().lean()).reduce((s, d) => s + d.v, 0);
      assert.equal(await read(), truth, `after ${label} the cache gives the new value (was ${was})`);
    }
  } finally { await Probe.collection.drop().catch(() => {}); }
});

test('a reader during a transaction cannot leave the old value cached after the commit', async (t) => {
  if (!(await connect(t))) return;
  const hello = await mongoose.connection.db.admin().command({ hello: 1 }).catch(() => ({}));
  if (!hello.setName) return t.skip('needs a replica set for transactions');
  const Probe = mongoose.model(`CacheTxn${process.pid}`, new mongoose.Schema({ v: Number }));
  await Probe.createCollection();
  const space = ns('txn');
  dependsOn(space, [Probe.modelName]);
  try {
    await Probe.create({ v: 1 });
    const read = () => remember(space, 'v', 600, async () => (await Probe.findOne().lean()).v);
    assert.equal(await read(), 1);
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await Probe.updateOne({}, { $set: { v: 2 } }, { session });
        /* The hook has bumped; this read outside the transaction still sees 1 and caches it. */
        assert.equal(await read(), 1);
      });
    } finally { await session.endSession(); }
    assert.equal(await read(), 2, 'the end of the transaction bumped again');
  } finally { await Probe.collection.drop().catch(() => {}); }
});

test('a write made straight on the collection is seen through the change stream', async (t) => {
  if (!(await connect(t))) return;
  const hello = await mongoose.connection.db.admin().command({ hello: 1 }).catch(() => ({}));
  if (!hello.setName) return t.skip('change streams need a replica set');
  const Probe = mongoose.model(`CacheStream${process.pid}`, new mongoose.Schema({ v: Number }));
  await Probe.createCollection();
  const space = ns('stream');
  dependsOn(space, [Probe.modelName]);
  try {
    await Probe.create({ v: 1 });
    assert.equal(await watchChanges(), true);
    await tick(300); // the stream is open
    const read = () => remember(space, 'v', 600, async () => (await Probe.findOne().lean()).v);
    assert.equal(await read(), 1);
    await Probe.collection.updateOne({}, { $set: { v: 7 } }); // no Mongoose hook sees this
    let v;
    for (let i = 0; i < 40 && v !== 7; i += 1) { await tick(50); v = await read(); }
    assert.equal(v, 7);
    assert.equal((await stats()).changeStream, true);
  } finally { await Probe.collection.drop().catch(() => {}); }
});

/* ------------------------------- with Redis ------------------------------- */

const CACHE_JS = fileURLToPath(new URL('../../src/services/cache.js', import.meta.url));
/* A second server process: computes (or reads) the value, optionally bumps, prints what it saw. */
function otherProcess(space, action, url = REDIS) {
  const code = `
    const c = await import(${JSON.stringify(CACHE_JS)});
    const t0 = Date.now();
    await c.connectRedis(${JSON.stringify(url || '')});
    let computed = false;
    if (${JSON.stringify(action)} === 'bump') c.bump(${JSON.stringify(space)});
    const v = await c.remember(${JSON.stringify(space)}, 'k', 60, async () => { computed = true; return { from: 'child' }; });
    await new Promise((r) => setTimeout(r, 100));
    console.log(JSON.stringify({ v, computed, ms: Date.now() - t0, redis: (await c.stats()).redis }));
    await c.close();
  `;
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, LOG_LEVEL: 'silent' } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('exit', (code_) => {
      const line = out.trim().split('\n').filter((l) => l.startsWith('{"v"')).pop();
      code_ === 0 && line ? resolve(JSON.parse(line)) : reject(new Error(`child exited ${code_}: ${out}`));
    });
  });
}

test('with Redis, two server processes share values and invalidations', async (t) => {
  if (!REDIS) return t.skip('no REDIS_URL');
  const client = await cache.connectRedis(REDIS);
  if (!client) return t.skip('Redis not reachable');
  await tick(100);
  assert.equal((await stats()).redis, 'ready');
  const space = ns('redis');

  /* This process computes; the other finds it in Redis without computing. */
  assert.deepEqual(await remember(space, 'k', 60, async () => ({ from: 'parent' })), { from: 'parent' });
  await tick(50);
  const seen = await otherProcess(space, 'read');
  assert.deepEqual({ v: seen.v, computed: seen.computed }, { v: { from: 'parent' }, computed: false });

  /* The other process bumps the namespace: this one stops serving its copy (within a second). */
  const bumped = await otherProcess(space, 'bump');
  assert.equal(bumped.computed, true);
  await tick(1100);
  assert.deepEqual(await remember(space, 'k', 60, async () => ({ from: 'parent-again' })), { from: 'child' },
    'after the bump this process reads the value the other one stored');
});

test('a Redis that does not answer holds nothing up: the process carries on with its own cache', async () => {
  const seen = await otherProcess(ns('deadredis'), 'read', 'redis://127.0.0.1:1');
  assert.equal(seen.computed, true);
  assert.deepEqual(seen.v, { from: 'child' });
  assert.ok(seen.ms < 7000, `start waited ${seen.ms} ms`);
  assert.notEqual(seen.redis, 'ready');
});
