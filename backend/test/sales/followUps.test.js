import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asDate, reminderAtOf, isOverdue, cleanFollowUp } from '../../src/services/followUps.js';

test('reminder time is the scheduled time minus the minutes; none without both', () => {
  const at = new Date('2026-10-21T05:30:00Z');
  assert.equal(reminderAtOf(at, 30).toISOString(), '2026-10-21T05:00:00.000Z');
  assert.equal(reminderAtOf(at, 0).toISOString(), at.toISOString());
  assert.equal(reminderAtOf(at, ''), null);
  assert.equal(reminderAtOf(null, 30), null);
  assert.equal(reminderAtOf(at, -5), null);
});

test('overdue is worked out from the time, only while still planned', () => {
  const now = new Date('2026-10-20T10:00:00Z');
  assert.equal(isOverdue({ status: 'PLANNED', scheduledAt: '2026-10-20T09:59:00Z' }, now), true);
  assert.equal(isOverdue({ status: 'PLANNED', scheduledAt: '2026-10-20T10:01:00Z' }, now), false);
  assert.equal(isOverdue({ status: 'DONE', scheduledAt: '2026-10-19T10:00:00Z' }, now), false);
  assert.equal(isOverdue({ status: 'CANCELLED', scheduledAt: '2026-10-19T10:00:00Z' }, now), false);
});

test('an edit takes only the follow-up fields — never status, outcome, number or dates', () => {
  const out = cleanFollowUp({ subject: ' Chase drawing ', priority: 'HIGH', status: 'DONE', outcome: 'CONVERTED', number: 'X', scheduledAt: '2026-01-01', lead: 'abc', reminderMinutes: '30' });
  assert.deepEqual(out, { subject: 'Chase drawing', priority: 'HIGH', reminderMinutes: 30 });
});

test('bad values are refused with a reason', () => {
  assert.throws(() => cleanFollowUp({ priority: 'SOMEDAY' }), /Priority/);
  assert.throws(() => cleanFollowUp({ type: 'FAX' }), /Type/);
  assert.throws(() => cleanFollowUp({ reminderMinutes: 99999 }), /reminder/);
  assert.throws(() => cleanFollowUp({ subject: '   ' }), /about/);
  assert.throws(() => asDate('not a date'), /valid/);
});

test('a new follow-up: planned needs a time; logged as done needs a real outcome', () => {
  const planned = cleanFollowUp({ subject: 'Call', scheduledAt: '2026-10-22T04:30:00Z' }, { mode: 'create' });
  assert.equal(planned.status, 'PLANNED');
  assert.equal(planned.outcome, 'PENDING');
  assert.throws(() => cleanFollowUp({ subject: 'Call' }, { mode: 'create' }), /date/);
  assert.throws(() => cleanFollowUp({ subject: 'Call', scheduledAt: '2026-10-20', status: 'DONE', outcome: 'PENDING' }, { mode: 'create' }), /outcome/);
  assert.throws(() => cleanFollowUp({ subject: 'Call', scheduledAt: '2026-10-20', status: 'DONE', outcome: 'NEEDS_QUOTE' }, { mode: 'create' }), /outcome/);
  const done = cleanFollowUp({ subject: 'Call', scheduledAt: '2026-10-20', status: 'DONE', outcome: 'QUOTE_REQUESTED' }, { mode: 'create' });
  assert.equal(done.outcome, 'QUOTE_REQUESTED');
});
