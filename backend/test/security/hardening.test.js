import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { redact } from '../../src/services/audit.js';
import { issuedBeforePasswordChange } from '../../src/middleware/auth.js';
import { parseQuery } from '../../src/utils/http.js';
import { derivedSecret } from '../../src/config/env.js';
import { makeToken, readToken } from '../../src/services/salesEmail.js';
import { User, NumberSeries } from '../../src/models/index.js';
import { nextNumber } from '../../src/services/numberSeries.js';

/* Regression tests for the audit-hardening fixes. No database: models are stubbed. */

test('audit redaction removes credential hashes at any depth and in diffs', () => {
  const out = redact({ name: 'A', passwordHash: '$argon2id$x', nested: { refreshTokenHash: 'h', ok: 1 }, list: [{ apiKey: 'k' }] });
  assert.equal(out.name, 'A');
  assert.equal(out.passwordHash, '[redacted]');
  assert.equal(out.nested.refreshTokenHash, '[redacted]');
  assert.equal(out.nested.ok, 1);
  assert.equal(out.list[0].apiKey, '[redacted]');
  const id = new mongoose.Types.ObjectId();
  assert.equal(redact({ id }).id, id, 'ObjectIds pass through untouched');
});

test('User JSON never carries the password or refresh-token hash', () => {
  const u = new User({ name: 'A', email: 'a@x.io', passwordHash: 'secret-hash', refreshTokenHash: 'r' });
  const json = JSON.parse(JSON.stringify(u));
  assert.equal(json.passwordHash, undefined);
  assert.equal(json.refreshTokenHash, undefined);
  assert.equal(json.email, 'a@x.io');
});

test('tokens issued before a password change are refused; later ones are not', () => {
  const changed = new Date('2026-10-11T10:00:00.500Z');
  const user = { passwordChangedAt: changed };
  const at = (iso) => Math.floor(new Date(iso).getTime() / 1000);
  assert.equal(issuedBeforePasswordChange({ iat: at('2026-10-11T09:59:00Z') }, user), true);
  assert.equal(issuedBeforePasswordChange({ iat: at('2026-10-11T10:00:00.900Z') }, user), false, 'same-second fresh token survives');
  assert.equal(issuedBeforePasswordChange({ iat: at('2026-10-11T10:05:00Z') }, user), false);
  assert.equal(issuedBeforePasswordChange({ iat: 1 }, {}), false, 'users who never changed it are unaffected');
});

test('list filters accept plain values and string arrays, never operator objects', () => {
  const q = (query) => parseQuery({ query }, { allowed: ['entityId', 'type'] }).filter;
  assert.deepEqual(q({ entityId: 'abc' }), { entityId: 'abc' });
  assert.deepEqual(q({ type: ['RAW', 'FG'] }), { type: { $in: ['RAW', 'FG'] } });
  assert.deepEqual(q({ entityId: { $ne: 'x' } }), {});
  assert.deepEqual(q({ type: [{ $gt: '' }] }), {});
  const dated = parseQuery({ query: { from: '2026-01-01', dateField: 'createdAt;$where' } }, {}).filter;
  assert.ok(dated.createdAt, 'an invalid dateField falls back to createdAt');
});

test('derived secrets are per-purpose, stable, and an explicit secret wins', () => {
  assert.equal(derivedSecret('a'), derivedSecret('a'));
  assert.notEqual(derivedSecret('a'), derivedSecret('b'));
  assert.notEqual(derivedSecret('sales-email-links'), 'change-me-in-env');
  assert.equal(derivedSecret('a', 'explicit'), 'explicit');
});

test('customer link tokens: round-trip, tamper and malformed input return null (no throw)', () => {
  const t = makeToken({ t: 'Quotation', e: 'abc' });
  assert.deepEqual(readToken(t), { t: 'Quotation', e: 'abc' });
  const [body, sig] = t.split('.');
  assert.equal(readToken(`${body}.${sig.slice(0, -1)}A`), null);
  assert.equal(readToken(`${body}.short`), null, 'length mismatch no longer throws');
  assert.equal(readToken('garbage'), null);
  const forged = Buffer.from(JSON.stringify({ t: 'Quotation', e: 'abc' })).toString('base64url');
  const oldSig = crypto.createHmac('sha256', 'change-me-in-env').update(forged).digest('base64url').slice(0, 32);
  assert.equal(readToken(`${forged}.${oldSig}`), null, 'the old committed fallback secret no longer signs valid links');
});

test('number series: exactly one caller claims a period reset; no duplicates under concurrency', async () => {
  const series = { _id: new mongoose.Types.ObjectId(), documentType: 'Grn', prefix: 'GRN', padding: 5, nextNumber: 57, resetPolicy: 'YEARLY', lastResetKey: '2025' };
  const matches = (f) => (f.$or ? f.$or.some((c) => (c.lastResetKey === null ? series.lastResetKey == null : series.lastResetKey === c.lastResetKey))
    : f.lastResetKey?.$nin ? !f.lastResetKey.$nin.includes(series.lastResetKey) : true);
  const orig = { findOne: NumberSeries.findOne, findOneAndUpdate: NumberSeries.findOneAndUpdate, updateOne: NumberSeries.updateOne };
  /* Staggered latencies so a slow caller's reset can land after a fast caller's increment. */
  let call = 0;
  const ticks = async (n) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };
  NumberSeries.findOne = async () => ({ ...series });
  NumberSeries.updateOne = async (f, u) => { await ticks((call++ * 7) % 6); Object.assign(series, u.$set); };
  NumberSeries.findOneAndUpdate = async (f, u) => {
    await ticks((call++ * 3) % 4);
    if (!matches(f)) return null;
    const prev = { ...series };
    if (u.$set) Object.assign(series, u.$set);
    if (u.$inc) series.nextNumber += u.$inc.nextNumber;
    return prev;
  };
  try {
    const date = new Date('2026-04-01T00:00:00Z');
    const numbers = await Promise.all(Array.from({ length: 20 }, () => nextNumber('Grn', { date })));
    assert.equal(new Set(numbers).size, 20, `duplicates issued: ${numbers.join(' ')}`);
    assert.ok(numbers.includes('GRN/2026/00001'));
    assert.ok(numbers.includes('GRN/2026/00020'));
  } finally {
    Object.assign(NumberSeries, orig);
  }
});
