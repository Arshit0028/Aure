import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter, once } from 'node:events';
import express from 'express';
import { createHealth, installProbes } from '../../src/services/apiHealth.js';
import { createLane, readLane, admitRead, capacitySnapshot } from '../../src/services/readCapacity.js';

test('readiness coalesces probes, bounds ping time, detects disconnects and recovers', async () => {
  let calls = 0, now = 0;
  const db = { readyState: 1, db: { admin: () => ({ ping: ({timeoutMS}) => {
    assert.equal(timeoutMS, 20);
    calls++;
    if (calls === 2) return new Promise(() => {});
    if (calls === 3) throw Error('private driver detail');
  } }) } };
  const monitor = createHealth(db, { timeoutMS: 20, now: () => now });
  const checks = await Promise.all(Array.from({ length: 100 }, () => monitor.ready()));
  assert.ok(checks.every(Boolean));
  assert.equal(await monitor.ready(), true);
  assert.equal(calls, 1);
  db.readyState = 0;
  assert.equal(await monitor.ready(), false);
  db.readyState = 1;
  assert.equal(await monitor.ready(), false);
  now += 1001;
  assert.equal(await monitor.ready(), false);
  now += 1001;
  assert.equal(await monitor.ready(), true);
  assert.equal(calls, 4);
  now += 1001;
  const outstanding = monitor.ready();
  monitor.drain();
  assert.equal(await outstanding, false);
});

test('HTTP liveness stays cheap and readiness fails closed while draining', async t => {
  let calls = 0;
  const monitor = createHealth({ readyState: 1, db: { admin: () => ({ ping() { calls++; } }) } });
  const app = express();
  installProbes(app, monitor);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const check = async (path, status, value) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/health/' + path);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { status: value });
  };
  await check('live', 200, 'alive');
  assert.equal(calls, 0);
  await check('ready', 200, 'ready');
  monitor.drain();
  await check('ready', 503, 'unavailable');
  await check('live', 200, 'alive');
  assert.equal(calls, 1);
});

test('verified reads take turns under contention and retain the original async context', async () => {
  const scope = new AsyncLocalStorage();
  const lane = createLane({ limit: 1, maxQueued: 10 });
  const running = new EventEmitter();
  assert.equal(await lane.enter('first', running), 'admitted');
  const started = [];
  const jobs = ['A1', 'A2', 'A3', 'B1', 'B2', 'C1'].map(id => scope.run(id, async () => {
    const res = new EventEmitter();
    assert.equal(await lane.enter(id[0], res), 'admitted');
    assert.equal(scope.getStore(), id);
    started.push(id);
    res.emit('finish');
    res.emit('close');
  }));
  assert.equal(lane.snapshot().queued, 6);
  running.emit('finish');
  await Promise.all(jobs);
  assert.deepEqual(started, ['A1', 'B1', 'C1', 'A2', 'B2', 'A3']);
  const { peak, active, queued, waited } = lane.snapshot();
  assert.deepEqual({ peak, active, queued, waited }, { peak: 1, active: 0, queued: 0, waited: 6 });
});

test('one caller cannot fill the queue, disconnected and expired requests release their places', async () => {
  const lane = createLane({ limit: 1, maxQueued: 2, waitMs: 30 });
  const active = new EventEmitter(), gone = new EventEmitter();
  await lane.enter('a', active);
  const waiting = lane.enter('a', gone);
  assert.equal(await lane.enter('a', new EventEmitter()), 'busy');
  const expired = lane.enter('b', new EventEmitter());
  assert.equal(await lane.enter('c', new EventEmitter()), 'busy');
  gone.emit('close');
  assert.equal(await waiting, 'cancelled');
  assert.equal(await expired, 'busy');
  const { cancelled, refused, queued } = lane.snapshot();
  assert.deepEqual({ cancelled, refused, queued }, { cancelled: 1, refused: 2, queued: 0 });
  lane.reset();
  assert.equal(lane.snapshot().active, 1);
  active.emit('close');
  assert.equal(lane.snapshot().active, 0);
});

test('separate capacity for expensive reads, ordinary screens and documents without queueing writes or auth', async () => {
  const req = (originalUrl, method = 'GET') => ({ originalUrl, method });
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) assert.equal(readLane(req('/api/reports', method)), null);
  for (const path of ['/api/auth/me','/api/admin/performance', '/api/plant-access/me','/health']) assert.equal(readLane(req(path)), null);
  assert.equal(readLane(req('/api/items?q=/pdf')), 'interactive');
  assert.equal(readLane(req('/api/o2c/overview/profit?ids=123')), 'reports');
  assert.equal(readLane(req('/api/workflow/purchase-orders/xyz/pdf')), 'documents');
  const reports = () => capacitySnapshot().lanes.find(l => l.name === 'reports');
  const active = Array.from({length:reports().limit}, () => new EventEmitter());
  for (const res of active) {
    const incoming = req('/api/o2c/overview/profit');
    assert.ok(await admitRead(incoming, res, 'reader'));
    assert.ok(await admitRead(incoming, res, 'reader'));
  }
  const queued = Array.from({length:reports().maxQueued / 2}, () => new EventEmitter());
  const waiting = queued.map(res => admitRead(req('/api/o2c/overview/profit'), res, 'reader'));
  let status, retry, payload;
  const response = { set(name, value) { assert.equal(name, 'Retry-After'); retry = value; return this; },
    status(code) { status = code; return this; }, json(body) { payload = body; } };
  assert.equal(await admitRead(req('/api/reports'), response, 'reader'), false);
  assert.deepEqual([status, retry, payload.error.code], [503, '1', 'READ_CAPACITY']);
  for (const path of ['/api/items', '/api/workflow/purchase-orders/1/pdf']) {
    const res = new EventEmitter();
    assert.ok(await admitRead(req(path), res, 'reader'));
    res.emit('finish');
  }
  for (const res of queued) res.emit('close');
  for (const res of active) res.emit('finish');
  assert.ok((await Promise.all(waiting)).every(ok => !ok));
  assert.equal(reports().active + reports().queued, 0);
});
