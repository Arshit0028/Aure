import mongoose from 'mongoose';
import { logger } from '../config/logger.js';

/**
 * Two-level cache (round 117).
 *
 *   L1  in this process — a least-recently-used map of up to CACHE_L1_MAX entries (default 5000),
 *       each with its own time to live. Always on.
 *   L2  Redis, when REDIS_URL is set (Render › Key Value, or any Redis) — shared by every server
 *       process and kept across restarts. Optional: without it, or while it is unreachable, the ERP
 *       runs on L1 alone and gives the same answers.
 *
 * What may be cached is decided by the caller, and one rule holds: a cached value must be the same
 * for every user who may ask. Anything read through the plant, owner or division scope is computed
 * per request, never served from here (read with the scopes off, or not cached at all).
 *
 * Values live in namespaces. remember(ns, key, ttl, compute) stores under `ns:version:key`; bump(ns)
 * moves the version, so every value of the namespace is out at once. A namespace is bumped by
 *   - a write through Mongoose to a model it depends on (dependsOn) — save, insert, update, delete,
 *     bulkWrite — at once, and again when the write's transaction ends (a reader in between could
 *     have cached what was there before the commit);
 *   - a MongoDB change stream on those collections, where the database has one (Atlas does): it
 *     also sees writes made straight on the collection, and by other server processes;
 *   - and its time to live, the last guard.
 * Concurrent misses for the same key share one computation (no stampede after an invalidation).
 *
 * This file must load before the models compile (app.js imports it second, after the plant scope):
 * every model is given its write hooks as it compiles. A namespace depending on a model compiled
 * earlier (a test importing a service directly) is never cached — always computed.
 */

const L1_MAX = () => Number(process.env.CACHE_L1_MAX || 5000);
const L1_BYTES = () => Number(process.env.CACHE_L1_MB || 64) * 1024 * 1024; // strings are counted
const enabled = () => String(process.env.CACHE || 'on').toLowerCase() !== 'off';
const l1 = new Map();
let l1Bytes = 0;
const versions = new Map();
const inflight = new Map();
const nsOfModel = new Map(); // model name → Set(ns)
const hookedModels = new Set(); // models compiled with the write hooks
const uncachable = new Set(); // namespaces depending on a model without them
const stats = { hits: 0, l2hits: 0, misses: 0, bypassed: 0, bumps: 0, l2errors: 0 };

const now = () => Date.now();
const sizeOf = (v) => (typeof v === 'string' ? v.length : 0);
function l1Del(k) {
  const e = l1.get(k);
  if (e) { l1Bytes -= e.n; l1.delete(k); }
}
function l1Get(k) {
  const e = l1.get(k);
  if (!e) return undefined;
  if (e.exp < now()) { l1Del(k); return undefined; }
  l1.delete(k); l1.set(k, e); // most recently used last
  return e.v;
}
function l1Set(k, v, ttlMs) {
  l1Del(k);
  const n = sizeOf(v);
  l1.set(k, { v, exp: now() + ttlMs, n });
  l1Bytes += n;
  const max = L1_MAX(), bytes = L1_BYTES();
  while (l1.size > max || l1Bytes > bytes) { const oldest = l1.keys().next().value; if (oldest === undefined) break; l1Del(oldest); }
}

/* ------------------------------- L2: Redis -------------------------------- */

let redis = null;
let redisState = 'off';
const R = () => (redis && redisState === 'ready' ? redis : null);

/** Connects to REDIS_URL if set. Never throws: without Redis the cache is this process's alone. */
export async function connectRedis(url = process.env.REDIS_URL) {
  if (!url || !enabled()) { redisState = 'off'; return null; }
  if (redis) { const old = redis, ready = redisState === 'ready'; redis = null; redisState = 'off'; await shut(old, ready); }
  try {
    const { createClient } = await import('redis');
    const client = createClient({ url, socket: { connectTimeout: 5000, reconnectStrategy: (n) => Math.min(250 * n, 5000) } });
    const current = () => redis === client; // a replaced client's events change nothing
    client.on('ready', () => {
      if (!current()) return;
      redisState = 'ready';
      /* Whatever changed while it was away: start every namespace afresh. */
      for (const ns of versions.keys()) bump(ns);
      logger.info('cache: Redis connected — shared cache on');
    });
    client.on('end', () => { if (current()) redisState = 'down'; });
    client.on('error', (err) => {
      if (!current()) return;
      if (redisState !== 'error') logger.warn({ err: err?.message }, "cache: Redis unreachable — carrying on with this process's own cache");
      redisState = 'error';
    });
    /* A Redis that does not answer must not hold the server's start: wait at most 5 s, then carry
       on without it; the client keeps trying in the background and is used once it is ready. */
    redis = client;
    const connected = await Promise.race([
      client.connect().then(() => true, () => false),
      new Promise((r) => { setTimeout(() => r(false), 5000).unref(); }),
    ]);
    if (!connected) logger.warn("cache: Redis not answering yet — this process's own cache meanwhile");
    return client;
  } catch (err) {
    redisState = 'unavailable';
    logger.warn({ err: err?.message }, "cache: Redis not used (no connection, or the redis package is missing) — this process's own cache only");
    return null;
  }
}

/*
 * A namespace's version. With Redis it is the shared one — every process builds the same keys, so
 * what one stores another finds; re-read at most once a second (a bump made in ANOTHER process
 * reaches this one within that second; one made here, at once). Without Redis, this process's own.
 */
async function versionOf(ns) {
  const v = versions.get(ns) || { v: 0, at: 0, shared: 0 };
  versions.set(ns, v);
  const r = R();
  if (!r) return `l${v.v}`;
  if (now() - v.at > 1000) {
    try { v.shared = Number(await r.get(`cache:ver:${ns}`)) || 0; v.at = now(); } catch { stats.l2errors += 1; return `l${v.v}`; }
  }
  return `s${v.shared}`;
}

/* Lets go of a Redis client whatever its state — never waits on one that does not answer. */
async function shut(c, wasReady) {
  if (!c) return;
  if (wasReady) await Promise.race([c.quit().catch(() => {}), new Promise((r) => { setTimeout(r, 2000).unref(); })]);
  try { await c.disconnect(); } catch { /* already closed */ }
}

/** Everything cached in `ns` is out, here and (with Redis) in every process. */
export function bump(ns) {
  const v = versions.get(ns) || { v: 0, at: 0, shared: 0 };
  v.v += 1; v.at = 0;
  versions.set(ns, v);
  stats.bumps += 1;
  const r = R();
  if (r) r.incr(`cache:ver:${ns}`).catch(() => { stats.l2errors += 1; });
}

/**
 * The cached value of `key` in `ns`, else `compute()` — kept `ttl` seconds. What comes back is
 * shared with the next caller: read it, never change it. A value must survive JSON (Redis stores
 * it as JSON): plain objects, arrays, strings, numbers — ids as strings.
 */
export async function remember(ns, key, ttl, compute) {
  if (!enabled() || uncachable.has(ns)) { stats.bypassed += 1; return compute(); }
  const full = `${ns}:${await versionOf(ns)}:${key}`;
  const hit = l1Get(full);
  if (hit !== undefined) { stats.hits += 1; return hit; }
  if (inflight.has(full)) return inflight.get(full);
  const p = (async () => {
    const r = R();
    if (r) {
      try {
        const s = await r.get(`cache:${full}`);
        if (s != null) { const v = JSON.parse(s); l1Set(full, v, ttl * 1000); stats.l2hits += 1; return v; }
      } catch { stats.l2errors += 1; }
    }
    stats.misses += 1;
    const v = await compute();
    if (v !== undefined) {
      l1Set(full, v, ttl * 1000);
      if (r) r.set(`cache:${full}`, JSON.stringify(v), { EX: ttl }).catch(() => { stats.l2errors += 1; });
    }
    return v;
  })().finally(() => inflight.delete(full));
  inflight.set(full, p);
  return p;
}

/**
 * remember() for many keys of one namespace in one go: what is cached comes from the cache, the
 * rest from ONE computeMissing(keys) → Map(key → value). Returns Map(key → value).
 */
export async function many(ns, keys, ttl, computeMissing) {
  const list = [...new Set(keys)];
  if (!list.length) return new Map();
  if (!enabled() || uncachable.has(ns)) { stats.bypassed += list.length; return computeMissing(list); }
  const ver = await versionOf(ns);
  const full = (k) => `${ns}:${ver}:${k}`;
  const out = new Map();
  let missing = [];
  for (const k of list) {
    const v = l1Get(full(k));
    if (v !== undefined) { out.set(k, v); stats.hits += 1; } else missing.push(k);
  }
  const r = R();
  if (r && missing.length) {
    try {
      const vals = await r.mGet(missing.map((k) => `cache:${full(k)}`));
      const still = [];
      missing.forEach((k, i) => {
        if (vals[i] == null) { still.push(k); return; }
        const v = JSON.parse(vals[i]);
        l1Set(full(k), v, ttl * 1000); out.set(k, v); stats.l2hits += 1;
      });
      missing = still;
    } catch { stats.l2errors += 1; }
  }
  if (missing.length) {
    stats.misses += missing.length;
    const got = await computeMissing(missing);
    for (const [k, v] of got || []) {
      out.set(k, v);
      if (v === undefined) continue;
      l1Set(full(k), v, ttl * 1000);
      if (r) r.set(`cache:${full(k)}`, JSON.stringify(v), { EX: ttl }).catch(() => { stats.l2errors += 1; });
    }
  }
  return out;
}

/* ---------------------------- Invalidation -------------------------------- */

const WRITE_QUERIES = ['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'deleteOne', 'deleteMany', 'replaceOne'];

function sessionOf(ctx) {
  try {
    if (typeof ctx?.$session === 'function') return ctx.$session();
    if (typeof ctx?.getOptions === 'function') return ctx.getOptions().session || null;
  } catch { /* neither a document nor a query */ }
  return null;
}

function writer(name) {
  return function afterWrite() {
    const set = nsOfModel.get(name);
    if (!set || !set.size) return;
    for (const ns of set) bump(ns);
    /* Inside a transaction the change is not visible until it commits: bump again then. */
    const s = sessionOf(this);
    if (s && typeof s.inTransaction === 'function' && s.inTransaction()) {
      if (!s.$cachePending) {
        s.$cachePending = new Set();
        const flush = () => { for (const ns of s.$cachePending) bump(ns); s.$cachePending.clear(); };
        s.once('ended', flush);
        setTimeout(flush, 30_000).unref(); // a session never ended: its transaction timed out by now
      }
      for (const ns of set) s.$cachePending.add(ns);
    }
  };
}

const hooked = new WeakSet();
function hookSchema(name, schema) {
  if (!schema || hooked.has(schema)) return;
  hooked.add(schema);
  const fire = writer(name);
  schema.post('save', fire);
  schema.post('insertMany', fire);
  schema.post(WRITE_QUERIES, { document: false, query: true }, fire);
  schema.post('deleteOne', { document: true, query: false }, fire);
  schema.post('bulkWrite', fire);
}

/** `ns` is out whenever one of these models is written. */
export function dependsOn(ns, modelNames) {
  for (const name of modelNames) {
    if (!nsOfModel.has(name)) nsOfModel.set(name, new Set());
    nsOfModel.get(name).add(ns);
    if (mongoose.models[name] && !hookedModels.has(name)) uncachable.add(ns);
  }
}

/* Every model compiled from now on gets the write hooks (they cost nothing until a namespace
   depends on the model). Compiled before this file loaded → its namespaces are not cached. */
const proto = mongoose.Mongoose.prototype;
if (!proto._model.$cacheWrapped) {
  const original = proto._model;
  const wrapped = function _model(name, schema, ...rest) {
    if (typeof name === 'string' && schema) { hookSchema(name, schema); hookedModels.add(name); }
    return original.call(this, name, schema, ...rest);
  };
  wrapped.$cacheWrapped = true;
  if (original.$plantWrapped) wrapped.$plantWrapped = true;
  proto._model = wrapped;
}

let stream = null;
/* collection → namespaces, rebuilt when a namespace is added (services load lazily). */
let collMap = null, collMapFor = -1;
function namespacesOfCollection(coll) {
  const size = [...nsOfModel.values()].reduce((t, s) => t + s.size, 0);
  if (!collMap || collMapFor !== size) {
    collMap = new Map();
    for (const [name, set] of nsOfModel) {
      const c = mongoose.models[name]?.collection?.collectionName;
      if (c) collMap.set(c, set);
    }
    collMapFor = size;
  }
  return collMap.get(coll);
}

/**
 * One change stream on the database — catches writes made straight on a collection and by other
 * server processes; each change bumps the namespaces depending on its collection. Where the
 * database has none (a standalone server) the model hooks and the time limits do the work.
 * CACHE_CHANGE_STREAM=off skips it.
 */
export async function watchChanges() {
  if (stream || !enabled() || String(process.env.CACHE_CHANGE_STREAM || 'on').toLowerCase() === 'off') return false;
  if (!mongoose.connection.db) return false;
  const everything = () => { for (const set of nsOfModel.values()) for (const ns of set) bump(ns); };
  try {
    const s = mongoose.connection.db.watch(
      [{ $match: { operationType: { $in: ['insert', 'update', 'replace', 'delete'] } } }, { $project: { ns: 1 } }],
    );
    s.on('change', (c) => { for (const ns of namespacesOfCollection(c?.ns?.coll) || []) bump(ns); });
    s.on('error', (err) => {
      if (stream === s) stream = null;
      s.close().catch(() => {});
      if (/not supported|replica set|changeStream/i.test(String(err?.message))) {
        logger.info('cache: no change stream on this database — model hooks and time limits keep the cache right');
        return;
      }
      logger.warn({ err: err?.message }, 'cache: change stream stopped — retrying in 30 s; model hooks and time limits keep the cache right meanwhile');
      everything(); // anything could have changed while it was down
      setTimeout(() => { watchChanges().catch(() => {}); }, 30_000).unref();
    });
    stream = s;
    return true;
  } catch (err) {
    stream = null;
    logger.info({ err: err?.message }, 'cache: no change stream on this database — model hooks and time limits keep the cache right');
    return false;
  }
}

export async function stats_() {
  const asked = stats.hits + stats.l2hits + stats.misses;
  return {
    enabled: enabled(), l1Entries: l1.size, l1Max: L1_MAX(), l1Mb: +(l1Bytes / 1048576).toFixed(2), l1MaxMb: L1_BYTES() / 1048576, ...stats,
    hitRate: asked ? +((stats.hits + stats.l2hits) / asked).toFixed(3) : null,
    redis: redisState, changeStream: Boolean(stream),
    namespaces: [...new Set([...nsOfModel.values()].flatMap((s) => [...s]))].map((ns) => ({ ns, cached: !uncachable.has(ns) })),
  };
}
export { stats_ as stats };

/** Empties this process's cache (tests; Setup › Performance). */
export function clear() { l1.clear(); l1Bytes = 0; for (const ns of [...versions.keys()]) bump(ns); }

export async function close() {
  if (stream) { await stream.close().catch(() => {}); stream = null; }
  if (redis) { const c = redis, ready = redisState === 'ready'; redis = null; redisState = 'off'; await shut(c, ready); }
}

export default { remember, many, bump, dependsOn, watchChanges, connectRedis, stats: stats_, clear, close };
