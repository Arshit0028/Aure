import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { idempotent } from '../../src/middleware/idempotency.js';

function fakeRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (body) => { res.body = body; res.emit('finish'); return res; };
  return res;
}
const req = (key, url = '/x') => ({ headers: { 'idempotency-key': key }, method: 'POST', originalUrl: url, user: { _id: 'u1' } });

test('a repeat after the answer gets the same answer, without running again', async () => {
  let runs = 0;
  const handler = (rq, rs) => { runs += 1; rs.status(201).json({ data: { n: runs } }); };
  const a = fakeRes(); idempotent(req('k1'), a, () => handler(null, a));
  const b = fakeRes(); idempotent(req('k1'), b, () => handler(null, b));
  assert.equal(runs, 1);
  assert.deepEqual(b.body, { data: { n: 1 } });
  assert.equal(b.headers['Idempotent-Replay'], 'true');
});

test('a repeat that arrives while the first is still running waits for it and gets its answer', async () => {
  let runs = 0;
  let finishFirst;
  const a = fakeRes();
  idempotent(req('k2'), a, () => { runs += 1; finishFirst = () => a.status(200).json({ data: 'first' }); });
  const b = fakeRes();
  idempotent(req('k2'), b, () => { runs += 1; b.json({ data: 'second' }); });
  assert.equal(runs, 1, 'the duplicate did not run while the first was in flight');
  finishFirst();
  await new Promise((r) => setImmediate(r));
  assert.equal(runs, 1);
  assert.deepEqual(b.body, { data: 'first' });
});

test('when the first fails, the repeat runs on its own', async () => {
  let runs = 0;
  const a = fakeRes();
  let failFirst;
  idempotent(req('k3'), a, () => { runs += 1; failFirst = () => a.status(409).json({ error: 'busy' }); });
  const b = fakeRes();
  idempotent(req('k3'), b, () => { runs += 1; b.status(200).json({ data: 'ok' }); });
  failFirst();
  await new Promise((r) => setImmediate(r));
  assert.equal(runs, 2);
  assert.deepEqual(b.body, { data: 'ok' });
});

test('no key, no idempotency', () => {
  let ran = false;
  idempotent({ headers: {}, method: 'POST', originalUrl: '/x' }, fakeRes(), () => { ran = true; });
  assert.equal(ran, true);
});
