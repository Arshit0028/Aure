import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAdminVerified, verificationState } from '../../src/services/mail/verified.js';
import { sendState } from '../../src/services/mail/mailCentre.js';

/*
 * Round 121 — an address counts only when an administrator verified that exact address, and mail
 * leaves only from the sender's own Gmail.
 */

const at = new Date('2026-12-01T10:00:00Z');
const admin = '64b000000000000000000001';

test('verified only by an administrator, only for the address on the login now', () => {
  assert.equal(isAdminVerified({ email: 'ravi@nemrgroup.com', emailVerifiedAt: at, emailVerifiedFor: 'ravi@nemrgroup.com', emailVerifiedBy: admin }), true);
  assert.equal(isAdminVerified({ email: 'Ravi@NemrGroup.com ', emailVerifiedAt: at, emailVerifiedFor: 'ravi@nemrgroup.com', emailVerifiedBy: admin }), true);
  /* A code mailed to the person, or Google sign-in, in rounds 119–120 left no administrator: not enough now. */
  assert.equal(isAdminVerified({ email: 'ravi@nemrgroup.com', emailVerifiedAt: at, emailVerifiedFor: 'ravi@nemrgroup.com' }), false);
  /* The login's address changed after verification: it lapses by itself. */
  assert.equal(isAdminVerified({ email: 'ravi.k@nemrgroup.com', emailVerifiedAt: at, emailVerifiedFor: 'ravi@nemrgroup.com', emailVerifiedBy: admin }), false);
  assert.equal(isAdminVerified({ email: '', emailVerifiedAt: at, emailVerifiedFor: '', emailVerifiedBy: admin }), false);
  assert.equal(isAdminVerified(null), false);
});

test('what the screens show: verified, or waiting after a Google sign-in attempt for this address', () => {
  const v = verificationState({ email: 'a@x.com', emailVerifiedAt: at, emailVerifiedFor: 'a@x.com', emailVerifiedBy: admin, emailVerifiedByName: 'Admin', googleRequestedAt: at, googleRequestedEmail: 'a@x.com' });
  assert.deepEqual(v, { verified: true, verifiedAt: at, verifiedBy: admin, verifiedByName: 'Admin', requestedAt: null });
  const w = verificationState({ email: 'a@x.com', googleRequestedAt: at, googleRequestedEmail: 'A@x.com' });
  assert.equal(w.verified, false);
  assert.equal(w.requestedAt, at);
  /* A request made for an earlier address is not shown against the new one. */
  assert.equal(verificationState({ email: 'b@x.com', googleRequestedAt: at, googleRequestedEmail: 'a@x.com' }).requestedAt, null);
});

test('who can send: Gmail sending must be on, the address verified, and the Gmail connected — in that order', () => {
  const off = sendState({ googleOn: false, verified: true, gmail: { email: 'a@x.com' }, email: 'a@x.com' });
  assert.deepEqual([off.ready, off.reason, off.code, off.status], [false, 'GOOGLE_OFF', 'MAIL_OFF', 409]);
  const nv = sendState({ googleOn: true, verified: false, gmail: { email: 'a@x.com' }, email: 'a@x.com' });
  assert.deepEqual([nv.ready, nv.reason, nv.code, nv.status], [false, 'NOT_VERIFIED', 'EMAIL_NOT_VERIFIED', 403]);
  assert.match(nv.message, /a@x\.com/);
  const nc = sendState({ googleOn: true, verified: true, gmail: null, email: 'a@x.com' });
  assert.deepEqual([nc.ready, nc.reason, nc.code, nc.status], [false, 'NOT_CONNECTED', 'GMAIL_NOT_CONNECTED', 409]);
  const ok = sendState({ googleOn: true, verified: true, gmail: { email: 'a@x.com' }, email: 'a@x.com' });
  assert.deepEqual([ok.ready, ok.reason], [true, null]);
});
