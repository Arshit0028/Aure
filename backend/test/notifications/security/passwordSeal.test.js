import test from 'node:test';
import assert from 'node:assert/strict';
import { issueSeal, openSeal, sealedSecrets } from '../../src/services/passwordSeal.js';
/* The browser's own sealing code, run here against the server's — one implementation each side. */
import { sealFields } from '../../../frontend/src/lib/passwordSeal.js';

const fakeFetch = () => async () => ({ ok: true, json: async () => ({ data: issueSeal() }) });
const seal = (fields, purpose) => sealFields(fields, purpose, { base: '', fetchImpl: fakeFetch() });
const code = (fn) => { try { fn(); return 'opened'; } catch (e) { return e.code; } };

test('a browser seal opens to exactly the fields that were sealed', async () => {
  const s = await seal({ password: 'Correct-Horse-9' }, 'login');
  assert.match(s, /^v1\.[A-Za-z0-9_-]{12}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.ok(!s.includes('Correct-Horse-9'));
  assert.deepEqual(openSeal(s, 'login'), { password: 'Correct-Horse-9' });
});

test('a seal opens once — the same request sent again is refused', async () => {
  const s = await seal({ password: 'x1234567' }, 'login');
  openSeal(s, 'login');
  assert.equal(code(() => openSeal(s, 'login')), 'SEAL_REUSED');
});

test('a seal made for one purpose does not open for another', async () => {
  const s = await seal({ password: 'x1234567' }, 'change-password');
  assert.equal(code(() => openSeal(s, 'login')), 'SEAL_INVALID');
  assert.equal(code(() => openSeal(s, 'user-password')), 'SEAL_INVALID');
});

test('a changed byte, a stranger\'s key or a garbled string is refused', async () => {
  const s = await seal({ password: 'x1234567' }, 'login');
  const parts = s.split('.');
  const flip = (b64) => { const b = Buffer.from(b64, 'base64url'); b[3] ^= 1; return b.toString('base64url'); };
  assert.equal(code(() => openSeal([...parts.slice(0, 4), flip(parts[4])].join('.'), 'login')), 'SEAL_INVALID');
  assert.equal(code(() => openSeal([parts[0], 'AAAAAAAAAAAA', ...parts.slice(2)].join('.'), 'login')), 'SEAL_KEY_CHANGED');
  assert.equal(code(() => openSeal('hunter2', 'login')), 'SEAL_INVALID');
  assert.equal(code(() => openSeal('', 'login')), 'SEAL_INVALID');
});

test('a seal older than two minutes is refused', async (t) => {
  const s = await seal({ password: 'x1234567' }, 'login');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 2 * 60 * 1000 + 1000);
  assert.equal(code(() => openSeal(s, 'login')), 'SEAL_EXPIRED');
});

test('a challenge signed with another secret is refused even inside a genuine seal', async () => {
  const prev = process.env.PASSWORD_SEAL_SECRET;
  process.env.PASSWORD_SEAL_SECRET = 'one-secret-for-this-test';
  const s = await seal({ password: 'x1234567' }, 'login');
  process.env.PASSWORD_SEAL_SECRET = 'a-different-secret';
  assert.equal(code(() => openSeal(s, 'login')), 'SEAL_KEY_CHANGED');
  if (prev === undefined) delete process.env.PASSWORD_SEAL_SECRET; else process.env.PASSWORD_SEAL_SECRET = prev;
});

const run = (mw, body) => new Promise((resolve) => {
  const req = { method: 'POST', body };
  const res = { status(s) { this.s = s; return this; }, json(j) { resolve({ status: this.s, body: j, req }); } };
  mw(req, res, () => resolve({ status: 'next', req }));
});

test('middleware: a sealed body reaches the route with the fields where it reads them', async () => {
  const mw = sealedSecrets({ purpose: 'change-password', fields: ['currentPassword', 'newPassword'] });
  const s = await seal({ currentPassword: 'old-pass-1', newPassword: 'new-pass-2', role: 'ADMIN' }, 'change-password');
  const out = await run(mw, { sealed: s });
  assert.equal(out.status, 'next');
  assert.deepEqual(out.req.body, { currentPassword: 'old-pass-1', newPassword: 'new-pass-2' }); // only the listed fields
});

test('middleware: plain passwords pass while allowed, and are refused with PASSWORD_PLAIN_TRANSPORT=off', async () => {
  const mw = sealedSecrets({ purpose: 'login', fields: ['password'] });
  assert.equal((await run(mw, { email: 'a@b.c', password: 'plain-1' })).status, 'next');
  process.env.PASSWORD_PLAIN_TRANSPORT = 'off';
  try {
    const out = await run(mw, { email: 'a@b.c', password: 'plain-1' });
    assert.equal(out.status, 400);
    assert.equal(out.body.error.code, 'SEAL_REQUIRED');
    assert.equal((await run(mw, { email: 'a@b.c', sealed: await seal({ password: 'p-1234567' }, 'login') })).status, 'next');
    assert.equal((await run(mw, { reason: 'no password here' })).status, 'next');
  } finally { delete process.env.PASSWORD_PLAIN_TRANSPORT; }
});

test('middleware: a bad seal answers 400 with a plain message, never reaching the route', async () => {
  const out = await run(sealedSecrets({ purpose: 'login', fields: ['password'] }), { email: 'a@b.c', sealed: 'v1.x.y.z.w' });
  assert.equal(out.status, 400);
  assert.match(out.body.error.message, /reload the page/);
});

test('browser: an API from before sealing (404 on /auth/seal) gets the fields as before, so sign-in keeps working mid-deploy', async () => {
  const { sendSealed } = await import('../../../frontend/src/lib/passwordSeal.js');
  const old = async () => ({ ok: false, status: 404, json: async () => ({}) });
  let got;
  await sendSealed({ password: 'p-1234567' }, 'login', async (b) => { got = b; return 'ok'; }, { base: '', fetchImpl: old });
  assert.deepEqual(got, { password: 'p-1234567' });
  const fresh = fakeFetch();
  await sendSealed({ password: 'p-1234567' }, 'login', async (b) => { got = b; return 'ok'; }, { base: '', fetchImpl: fresh });
  assert.ok(got.sealed && !('password' in got));
});

test('browser: a server error other than 404 does not silently fall back to sending the password', async () => {
  const { sendSealed } = await import('../../../frontend/src/lib/passwordSeal.js');
  const down = async () => ({ ok: false, status: 503, json: async () => ({}) });
  let called = false;
  await assert.rejects(sendSealed({ password: 'p-1234567' }, 'login', async () => { called = true; }, { base: '', fetchImpl: down }), /securely/);
  assert.equal(called, false);
});
