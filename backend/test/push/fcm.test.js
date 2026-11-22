import test from 'node:test';
import assert from 'node:assert/strict';

import { pushWorthy, buildMessage, isDeadToken, sendToTokens } from '../../src/services/push/fcm.js';
import { groupByRecipient } from '../../src/services/push/dispatch.js';

/* ---------------------------------------------------------------------------
 * Which notifications reach a phone
 * ------------------------------------------------------------------------ */

test('only URGENT and HIGH ring a phone', () => {
  assert.equal(pushWorthy({ priority: 'URGENT' }), true);
  assert.equal(pushWorthy({ priority: 'HIGH' }), true);
  assert.equal(pushWorthy({ priority: 'NORMAL' }), false);
  assert.equal(pushWorthy({ priority: 'LOW' }), false);
});

test('a row with no priority does not ring a phone', () => {
  /* The store always sets one, but a caller writing rows by hand must not get
     a buzz by accident — silence is the safe default for a device in a pocket. */
  assert.equal(pushWorthy({}), false);
  assert.equal(pushWorthy(null), false);
  assert.equal(pushWorthy({ priority: '' }), false);
});

test('priority is matched whatever its case', () => {
  assert.equal(pushWorthy({ priority: 'urgent' }), true);
});

/* ---------------------------------------------------------------------------
 * The message
 * ------------------------------------------------------------------------ */

const row = {
  _id: '6500000000000000000000aa',
  title: 'Payment overdue',
  body: 'Himachal Power Distribution Ltd. is 12 days past due.',
  priority: 'URGENT',
  type: 'PAYMENT_OVERDUE',
  link: '/sales/payment-follow-ups',
  entityNumber: 'SO/2026/00001',
  dedupeKey: 'PAYMENT_OVERDUE|SalesOrder:123',
};

test('the document number is in the title, where a glance will find it', () => {
  const { message } = buildMessage(row, 'tok');
  assert.equal(message.notification.title, 'Payment overdue · SO/2026/00001');
  assert.equal(message.token, 'tok');
});

test('a row with no document number still has a usable title', () => {
  const { message } = buildMessage({ ...row, entityNumber: '' }, 'tok');
  assert.equal(message.notification.title, 'Payment overdue');
});

test('the link rides along so a tap opens the record', () => {
  const { message } = buildMessage(row, 'tok');
  assert.equal(message.data.link, '/sales/payment-follow-ups');
  assert.equal(message.data.notificationId, '6500000000000000000000aa');
});

test('every data value is a string — FCM rejects anything else', () => {
  const { message } = buildMessage({ ...row, _id: 42, link: null, type: undefined }, 'tok');
  for (const [k, v] of Object.entries(message.data)) {
    assert.equal(typeof v, 'string', `data.${k} must be a string`);
  }
});

test('a long body is cut, not sent whole', () => {
  const { message } = buildMessage({ ...row, body: 'x'.repeat(1000) }, 'tok');
  assert.equal(message.notification.body.length, 240);
});

test('URGENT wakes a dozing phone, HIGH waits for the next window', () => {
  assert.equal(buildMessage({ ...row, priority: 'URGENT' }, 't').message.android.priority, 'HIGH');
  assert.equal(buildMessage({ ...row, priority: 'HIGH' }, 't').message.android.priority, 'NORMAL');
});

test('the collapse tag is the dedupe key, so a repeat replaces itself', () => {
  const { message } = buildMessage(row, 'tok');
  assert.equal(message.android.notification.tag, 'PAYMENT_OVERDUE|SalesOrder:123');
});

/* ---------------------------------------------------------------------------
 * Which failures mean the device is gone
 * ------------------------------------------------------------------------ */

test('UNREGISTERED and a 404 mean the token is gone for good', () => {
  assert.equal(isDeadToken(404, {}), true);
  assert.equal(isDeadToken(400, { error: { details: [{ errorCode: 'UNREGISTERED' }] } }), true);
  assert.equal(isDeadToken(400, { error: { status: 'INVALID_ARGUMENT' } }), true);
});

test('a rate limit or an outage is not the device’s fault, so the row stays', () => {
  assert.equal(isDeadToken(429, { error: { status: 'RESOURCE_EXHAUSTED' } }), false);
  assert.equal(isDeadToken(500, { error: { status: 'INTERNAL' } }), false);
  assert.equal(isDeadToken(503, {}), false);
  assert.equal(isDeadToken(401, { error: { status: 'UNAUTHENTICATED' } }), false);
});

/* ---------------------------------------------------------------------------
 * Fan-out
 * ------------------------------------------------------------------------ */

test('one entry per recipient, carrying all of their rows', () => {
  const grouped = groupByRecipient([
    { recipient: 'u1', priority: 'URGENT', title: 'a' },
    { recipient: 'u1', priority: 'HIGH', title: 'b' },
    { recipient: 'u2', priority: 'URGENT', title: 'c' },
    { recipient: 'u2', priority: 'NORMAL', title: 'd' },
  ]);
  assert.equal(grouped.size, 2);
  assert.equal(grouped.get('u1').length, 2);
  assert.equal(grouped.get('u2').length, 1, 'the NORMAL row is left for the bell');
});

test('a row with no recipient is dropped rather than thrown on', () => {
  assert.equal(groupByRecipient([{ priority: 'URGENT', title: 'orphan' }]).size, 0);
});

/* ---------------------------------------------------------------------------
 * Degrading honestly
 * ------------------------------------------------------------------------ */

test('with no Firebase credentials nothing is sent and nothing pretends it was', async () => {
  const saved = { ...process.env };
  delete process.env.FCM_PROJECT_ID;
  delete process.env.FCM_CLIENT_EMAIL;
  delete process.env.FCM_PRIVATE_KEY;
  try {
    const res = await sendToTokens(row, ['tok-a', 'tok-b']);
    assert.equal(res.mode, 'console');
    assert.equal(res.sent, 0);
    assert.deepEqual(res.dead, []);
  } finally {
    Object.assign(process.env, saved);
  }
});

test('no devices is a no-op, not a call', async () => {
  const res = await sendToTokens(row, []);
  assert.equal(res.mode, 'noop');
  assert.equal(res.sent, 0);
});
