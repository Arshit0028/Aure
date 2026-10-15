import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../../src/config/env.js';
import { clientKey, apiLimiter } from '../../src/middleware/rateLimit.js';

const token = (sub) => jwt.sign({ sub, typ: 'access' }, env.jwt.accessSecret, { expiresIn: '5m' });
const req = (headers = {}, ip = '203.0.113.7') => ({ headers, ip });

test('a signed-in request counts against the person, not the shared factory IP', () => {
  assert.equal(clientKey(req({ authorization: `Bearer ${token('64a000000000000000000001')}` })), 'u:64a000000000000000000001');
  assert.equal(clientKey(req({ authorization: `Bearer ${token('64a000000000000000000002')}` })), 'u:64a000000000000000000002');
  /* No token, a forged one, or a refresh token: the address. */
  assert.equal(clientKey(req()), 'ip:203.0.113.7');
  assert.equal(clientKey(req({ authorization: 'Bearer not-a-jwt' })), 'ip:203.0.113.7');
  const forged = jwt.sign({ sub: 'x', typ: 'access' }, 'some-other-secret');
  assert.equal(clientKey(req({ authorization: `Bearer ${forged}` })), 'ip:203.0.113.7');
  const refresh = jwt.sign({ sub: 'x', typ: 'refresh' }, env.jwt.accessSecret);
  assert.equal(clientKey(req({ authorization: `Bearer ${refresh}` })), 'ip:203.0.113.7');
});

test('many people behind one IP each get their own budget', async () => {
  process.env.API_RATE_LIMIT_USER = '5';
  const app = express();
  app.set('trust proxy', false);
  app.use(apiLimiter, (q, r) => r.json({ ok: true }));
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const hit = (t) => fetch(url, { headers: { authorization: `Bearer ${t}` } }).then((r) => r.status);
    const people = Array.from({ length: 40 }, (_, i) => token(`64a0000000000000000001${String(i).padStart(2, '0')}`));
    /* 40 people × 5 requests from the same address: all allowed. */
    const statuses = await Promise.all(people.flatMap((t) => Array.from({ length: 5 }, () => hit(t))));
    assert.equal(statuses.filter((s) => s === 200).length, 200);
    /* The sixth request of one person is refused; the others are unaffected. */
    assert.equal(await hit(people[0]), 429);
    assert.equal(await hit(token('64a000000000000000000999')), 200);
  } finally {
    delete process.env.API_RATE_LIMIT_USER;
    await new Promise((r) => server.close(r));
  }
});
