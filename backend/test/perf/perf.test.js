import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import perf from '../../src/services/perf.js';

/*
 * Round 117, level 1 — every answer says what it cost (Server-Timing: total, database, CPU), and
 * Setup › Performance (GET /api/admin/performance) lists the routes that cost the most and the
 * last slow requests.
 */

async function serve(app, fn) {
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

test('every answer carries Server-Timing, and its route is counted under its pattern', async () => {
  perf.reset();
  const app = express();
  app.use(perf.perfTiming);
  app.get('/api/things/:id', (req, res) => res.json({ id: req.params.id, pad: 'x'.repeat(5000) }));
  await serve(app, async (base) => {
    for (const id of ['64b7f0a1c2d3e4f5a6b7c8d9', '64b7f0a1c2d3e4f5a6b7c8da']) {
      const r = await fetch(`${base}/api/things/${id}`);
      assert.equal(r.status, 200);
      const st = r.headers.get('server-timing');
      assert.match(st, /total;dur=\d+(\.\d+)?/);
      assert.match(st, /db;dur=[\d.]+;desc="0 queries"/);
      assert.match(st, /cpu;dur=[\d.]+/);
      await r.text();
    }
  });
  await new Promise((r) => setTimeout(r, 20));
  const snap = perf.snapshot();
  const row = snap.routes.find((x) => x.route === 'GET /api/things/:id');
  assert.ok(row, 'the two calls are one route, not two');
  assert.equal(row.count, 2);
  assert.ok(row.avgKb >= 4, 'the size of what was sent is counted');
  assert.ok(snap.process.rssMb > 0 && snap.process.eventLoopDelayMs.p99 >= 0);
});

test('a request over PERF_SLOW_MS is listed as slow; an unmatched path has its ids masked', async () => {
  perf.reset();
  process.env.PERF_SLOW_MS = '20';
  try {
    const app = express();
    app.use(perf.perfTiming);
    app.use((req, res) => setTimeout(() => res.status(404).json({ error: 'none' }), 40));
    await serve(app, async (base) => { await (await fetch(`${base}/api/nowhere/64b7f0a1c2d3e4f5a6b7c8d9/x?y=1`)).text(); });
    await new Promise((r) => setTimeout(r, 20));
    const snap = perf.snapshot();
    assert.equal(snap.routes[0].route, 'GET /api/nowhere/:id/x');
    assert.equal(snap.slow.length, 1);
    assert.equal(snap.slow[0].status, 404);
    assert.ok(snap.slow[0].ms >= 20);
  } finally { delete process.env.PERF_SLOW_MS; }
});

test('slow samples keep templates and correlation IDs without emails, query strings or media paths', async () => {
  perf.reset();
  process.env.PERF_SLOW_MS = '0';
  try {
    const app = express();
    const media = express.Router();
    const id = 'b57d861f-b1c1-48f7-85ad-d4e70145425f';
    app.use(perf.perfTiming);
    media.get('/:image', (req, res) => {
      req.id = id;
      req.user = { email: 'private@example.test' };
      res.send('ok');
    });
    app.use('/api/masters/products/:id/media', media);
    await serve(app, async base => {
      await (await fetch(base + '/api/masters/products/privatepart/media/privatefile?token=secret')).text();
    });
    const snap = perf.snapshot();
    assert.equal(snap.slow[0].requestId, id);
    assert.equal(snap.routes[0].route, 'GET /api/masters/products/:id/media/:image');
    assert.doesNotMatch(JSON.stringify(snap), /private|secret/);
  } finally { delete process.env.PERF_SLOW_MS; }
});
