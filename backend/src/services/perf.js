import { capacitySnapshot, resetCapacity } from './readCapacity.js';
import { randomUUID } from 'node:crypto';
import { observe, assess, minimumSamples, intervalMs } from './perfWindows.js';
import { pdfActivity, resetPdfActivity } from './pdfActivity.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { bucketIndex, percentileUpperBound } from './performancePolicy.js';
import { getRequestStore } from '../tenancy/plantScope.js';

/**
 * Request performance — level 1 of round 117: what every request costs, measured where it happens.
 *
 * Each API response carries a Server-Timing header (the browser's network panel shows it):
 *
 *   total;dur=412, db;dur=96;desc="14 queries", cpu;dur=38
 *
 * — wall time, the time and number of MongoDB commands it made, and the CPU it used in this
 * process. The database figures come from the driver's own command events, attributed to the
 * request through the request context (tenancy/plantScope.js), so every query counts, whichever
 * layer made it.
 *
 * Per route, the process keeps counts and timings (Setup › Performance, GET /api/admin/performance)
 * and the last slow requests (over PERF_SLOW_MS, default 800 ms), which are also logged. Nothing is
 * stored in the database; a restart starts the figures again.
 */

// Fixed buckets: constant memory per route; approximate upper-bound percentiles.
const LATENCY_BOUNDS = [25,50,100,150,200,300,400,500,650,800,1000,1500,2000,3000,5000,8000,15000,30000,60000,120000];
const SLOW_MS = () => Number(process.env.PERF_SLOW_MS || 800);
const routes = new Map();
const slow = [];
const pending = new Map();
let started = Date.now();
const instance = randomUUID();
const build = process.env.RENDER_GIT_COMMIT || process.env.VERCEL_GIT_COMMIT_SHA || process.env.GIT_SHA || '';
const deployment = /^[0-9a-f]{7,40}$/i.test(build) ? build.slice(0, 12) : null;
const LOOP_RES_MS = 20;
const loop = monitorEventLoopDelay({ resolution: LOOP_RES_MS });
loop.enable();

const ID = /\b[0-9a-f]{24}\b/gi;
const routeKey = (req) => {
  const base = (req.baseUrl || '').replace(ID, ':id')
    .replace(/(\/quotations|\/products)\/[^/]+(?=\/(?:annexures|media))/, '$1/:id');
  const path = req.route?.path ? `${base}${req.route.path}` : String(req.originalUrl || req.url || '').split('?')[0].replace(ID, ':id');
  return `${req.method} ${path}`;
};

/** Listens to the MongoDB driver's command events (the connection needs monitorCommands: true). */
export function attachClient(client) {
  if (!client || client.__perfAttached) return;
  client.__perfAttached = true;
  client.on('commandStarted', (e) => {
    const perf = getRequestStore()?.req?.perf;
    if (!perf) return;
    if (pending.size > 5000) pending.clear(); // commands that never reported back (a dropped connection)
    pending.set(e.requestId, perf);
  });
  const done = (e) => {
    const perf = pending.get(e.requestId);
    if (!perf) return;
    pending.delete(e.requestId);
    perf.db += 1;
    perf.dbMs += Number(e.duration) || 0;
  };
  client.on('commandSucceeded', done);
  client.on('commandFailed', done);
}

/** Express middleware: mount after the request context (plantContext). */
export function perfTiming(req, res, next) {
  const perf = { t0: process.hrtime.bigint(), cpu0: process.cpuUsage(), db: 0, dbMs: 0, bytes: 0 };
  req.perf = perf;
  const ms = () => Number(process.hrtime.bigint() - perf.t0) / 1e6;
  const cpuMs = () => { const c = process.cpuUsage(perf.cpu0); return (c.user + c.system) / 1000; };

  /* The header has to be set before the headers go out. */
  const writeHead = res.writeHead;
  res.writeHead = function patched(...args) {
    if (!res.headersSent) {
      try {
        res.setHeader('Server-Timing', `total;dur=${ms().toFixed(1)}, queue;dur=${(perf.queueMs || 0).toFixed(1)}, db;dur=${perf.dbMs.toFixed(1)};desc="${perf.db} queries", cpu;dur=${cpuMs().toFixed(1)}`);
      } catch { /* headers already gone */ }
    }
    return writeHead.apply(this, args);
  };
  /* What the handler wrote (before compression) — the size of the answer itself. */
  const write = res.write;
  const end = res.end;
  res.write = function w(chunk, ...rest) { if (chunk) perf.bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length || 0; return write.call(this, chunk, ...rest); };
  res.end = function e(chunk, ...rest) { if (chunk && typeof chunk !== 'function') perf.bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length || 0; return end.call(this, chunk, ...rest); };

  res.on('finish', () => {
    const took = ms();
    const key = routeKey(req);
    const r = routes.get(key) || { route: key, matched: Boolean(req.route?.path), windows: [], count: 0, totalMs: 0, maxMs: 0, db: 0, dbMs: 0, cpuMs: 0, bytes: 0, slow: 0, errors: 0, latency: new Array(LATENCY_BOUNDS.length+1).fill(0) };
    r.matched = r.matched && Boolean(req.route?.path);
    observe(r.windows, Date.now(), took, res.statusCode >= 500, LATENCY_BOUNDS);
    r.count += 1; r.totalMs += took; r.maxMs = Math.max(r.maxMs, took);
    r.latency[bucketIndex(took,LATENCY_BOUNDS)] += 1;
    r.db += perf.db; r.dbMs += perf.dbMs; r.cpuMs += cpuMs(); r.bytes += perf.bytes;
    if (res.statusCode >= 500) r.errors += 1;
    if (took >= SLOW_MS()) {
      r.slow += 1;
      slow.unshift({ at: new Date().toISOString(), method: req.method, path: r.matched ? key.slice(req.method.length + 1, 201) : '(unmatched)', status: res.statusCode,
        ms: Math.round(took), db: perf.db, dbMs: Math.round(perf.dbMs), cpuMs: Math.round(cpuMs()), kb: Math.round(perf.bytes / 1024), requestId: /^[0-9a-f-]{36}$/i.test(req.id || '') ? req.id : null });
      if (slow.length > 100) slow.length = 100;
      req.log?.warn?.({ ms: Math.round(took), db: perf.db, dbMs: Math.round(perf.dbMs), kb: Math.round(perf.bytes / 1024) }, 'slow request');
    }
    routes.set(key, r);
    if (routes.size > 2000) routes.delete(routes.keys().next().value);
  });
  next();
}

/** For Setup › Performance: the routes that cost the most, the last slow requests, the process. */
export function snapshot({ sort = 'total', limit = 40 } = {}) {
  const at = Date.now();
  const rows = [...routes.values()].map((r) => ({
    route: r.route, matched: r.matched, count: r.count,
    recent: assess(r.windows, at, started, r.route, LATENCY_BOUNDS),
    p50Ms: percentileUpperBound(r.latency,LATENCY_BOUNDS,50,r.maxMs), avgMs: Math.round(r.totalMs / r.count), maxMs: Math.round(r.maxMs), totalMs: Math.round(r.totalMs),
    p95Ms: percentileUpperBound(r.latency,LATENCY_BOUNDS,95,r.maxMs),
    totalQueries: r.db, totalKb: Math.round(r.bytes / 1024),
    avgQueries: +(r.db / r.count).toFixed(1), avgDbMs: Math.round(r.dbMs / r.count), avgCpuMs: Math.round(r.cpuMs / r.count),
    avgKb: Math.round(r.bytes / r.count / 1024), slow: r.slow, errors: r.errors,
  }));
  const by = { total: (x) => x.totalMs, avg: (x) => x.avgMs, count: (x) => x.count, queries: (x) => x.avgQueries, kb: (x) => x.avgKb, p95: (x) => x.p95Ms || 0, totalQueries: (x) => x.totalQueries, totalKb: (x) => x.totalKb }[sort] || ((x) => x.totalMs);
  rows.sort((a, b) => by(b) - by(a));
  const mem = process.memoryUsage();
  return {
    capturedAt: new Date(at).toISOString(), instance, deployment, minimumSamples, intervalMs,
    capacity: capacitySnapshot(),
    pdf: pdfActivity(),
    signals: rows.filter(r => r.matched && r.recent.warnings.length).map(r => ({route: r.route, ...r.recent})),
    since: new Date(started).toISOString(),
    process: {
      uptimeS: Math.round(process.uptime()),
      rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576),
      /* How late timers fire: high values mean the server was busy computing, not waiting. */
      /* The histogram's values include its own sampling interval: take it off. */
      eventLoopDelayMs: Object.fromEntries([['p50', loop.percentile(50)], ['p99', loop.percentile(99)], ['max', loop.max]]
        .map(([k, ns]) => [k, Number.isFinite(ns) && ns > 0 ? +Math.max(0, ns / 1e6 - LOOP_RES_MS).toFixed(1) : 0])),
    },
    slowMs: SLOW_MS(),
    routes: rows.slice(0, Math.min(Number(limit) || 40, 200)),
    slow: slow.slice(0, 50),
  };
}

export function reset() { started = Date.now(); resetPdfActivity(); resetCapacity(); routes.clear(); slow.length = 0; loop.reset(); }

export default { attachClient, perfTiming, snapshot, reset };
