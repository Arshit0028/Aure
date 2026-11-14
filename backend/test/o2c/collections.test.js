import test from 'node:test';
import assert from 'node:assert/strict';
import { customerRollup, summarise, promiseList, planConversation } from '../../src/services/o2c/collections.js';

const IST = 5.5 * 3600e3;
const dayNo = (d) => Math.floor((new Date(d).getTime() + IST) / 86400000);
const TODAY = dayNo('2026-11-14T06:00:00Z');
const on = (offset) => new Date((TODAY + offset) * 86400000 - IST + 3600e3);
const A = { _id: 'a'.repeat(24), name: 'Alpha Foods' };
const B = { _id: 'b'.repeat(24), name: 'Beta Autos' };
const row = (o) => ({ customer: A, outstanding: 1000, grandTotal: 1000, daysOverdue: 0, bucket: 'NOT_DUE', followUps: 0, lastFollowUp: null, nextFollowUpOn: null, promise: null, reminders: 0, due: false, owner: { name: 'Rahul' }, ...o });

const rows = [
  row({ _id: '1', number: 'INV/1', outstanding: 5000, daysOverdue: 45, bucket: 'D31_60', due: true }),
  row({ _id: '2', number: 'INV/2', outstanding: 3000, daysOverdue: 10, bucket: 'D1_30', followUps: 2, lastFollowUp: { kind: 'CALL', outcome: 'PROMISED', at: on(-2), byName: 'Rahul' }, nextFollowUpOn: on(3), promise: { date: on(2), amount: 3000, broken: false } }),
  row({ _id: '3', number: 'INV/3', customer: B, outstanding: 8000, daysOverdue: 70, bucket: 'D61_90', followUps: 1, lastFollowUp: { kind: 'EMAIL', outcome: 'PROMISED', at: on(-9), byName: 'Asha' }, nextFollowUpOn: on(-4), promise: { date: on(-5), amount: 8000, broken: true }, due: true, owner: { name: 'Asha' } }),
  row({ _id: '4', number: 'INV/4', customer: B, outstanding: 2000 }),
];

test('payment follow-up: invoices roll up to one row per customer — what is owed, how old, what was said, what was promised', () => {
  const c = customerRollup(rows, TODAY);
  assert.equal(c.length, 2);
  const a = c.find((x) => x.customer.name === 'Alpha Foods');
  assert.deepEqual([a.invoices, a.outstanding, a.overdue, a.overdueInvoices, a.oldestDays, a.bucket], [2, 8000, 8000, 2, 45, 'D31_60']);
  assert.equal(a.neverChased, 1, 'the 45-day invoice has no follow-up yet');
  assert.equal(a.lastFollowUp.invoice, 'INV/2');
  assert.deepEqual([a.promise.amount, a.promise.count, a.missed], [3000, 1, null]);
  assert.equal(a.daysToNext, 3);
  assert.equal(a.due, true);
  const b = c.find((x) => x.customer.name === 'Beta Autos');
  assert.deepEqual([b.outstanding, b.overdue, b.oldestDays, b.bucket], [10000, 8000, 70, 'D61_90']);
  assert.deepEqual([b.missed.amount, b.missed.count, b.promise], [8000, 1, null]);
  assert.equal(b.daysToNext, -4, 'a follow-up four days late');
  assert.deepEqual(b.owners, ['Asha', 'Rahul']);
});

test('payment follow-up: the customer with a missed promise is rung first, then the oldest money', () => {
  const c = customerRollup(rows, TODAY);
  assert.deepEqual(c.map((x) => x.customer.name), ['Beta Autos', 'Alpha Foods']);
  const quiet = customerRollup([row({ _id: '9', number: 'INV/9', customer: { _id: 'c'.repeat(24), name: 'Calm Co' }, outstanding: 99999 }), ...rows], TODAY);
  assert.equal(quiet.at(-1).customer.name, 'Calm Co', 'nothing due comes last, however large');
});

test('payment follow-up: the tiles — overdue, to chase today, promised this week, promises missed, never chased', () => {
  const s = summarise(rows, customerRollup(rows, TODAY), TODAY);
  assert.deepEqual([s.outstanding, s.invoices, s.customers], [18000, 4, 2]);
  assert.deepEqual([s.overdue, s.overdueInvoices], [16000, 3]);
  assert.deepEqual(s.chaseToday, { customers: 2, amount: 18000 });
  assert.deepEqual(s.promisedThisWeek, { count: 1, amount: 3000 });
  assert.deepEqual(s.missedPromises, { count: 1, amount: 8000 });
  assert.deepEqual(s.neverChased, { count: 1, amount: 5000 });
  const far = summarise([row({ promise: { date: on(20), amount: 500, broken: false } })], undefined, TODAY);
  assert.deepEqual(far.promisedThisWeek, { count: 0, amount: 0 }, 'a promise three weeks out is not this week');
});

test('payment follow-up: the promises, missed ones first', () => {
  const p = promiseList(rows, TODAY);
  assert.deepEqual(p.map((x) => [x.invoice.number, x.amount, x.daysToGo, x.broken]), [['INV/3', 8000, -5, true], ['INV/2', 3000, 2, false]]);
});

const open = [
  { _id: 'i1', number: 'INV/10', outstanding: 5000, dueDate: '2026-09-01' },
  { _id: 'i2', number: 'INV/11', outstanding: 3000, dueDate: '2026-10-01' },
  { _id: 'i3', number: 'INV/12', outstanding: 2000, dueDate: '2026-11-01' },
];

test('one conversation, several invoices: a full promise is each invoice in full', () => {
  const plan = planConversation({ invoices: open, picks: ['i2', 'i1'], outcome: 'PROMISED' });
  assert.deepEqual(plan.map((p) => [p.number, p.outcome, p.promisedAmount, p.cover]), [['INV/10', 'PROMISED', 5000, 'FULL'], ['INV/11', 'PROMISED', 3000, 'FULL']]);
});

test('one conversation, several invoices: a part payment goes to the oldest first — full, part, then nothing', () => {
  const plan = planConversation({ invoices: open, picks: ['i3', 'i1', 'i2'], outcome: 'PART_PAYMENT_PROMISED', promisedAmount: 6500 });
  assert.deepEqual(plan.map((p) => [p.number, p.outcome, p.promisedAmount, p.cover]), [
    ['INV/10', 'PROMISED', 5000, 'FULL'],
    ['INV/11', 'PART_PAYMENT_PROMISED', 1500, 'PART'],
    ['INV/12', 'OTHER', null, 'NONE'],
  ]);
  assert.equal(plan.reduce((t, p) => t + (p.promisedAmount || 0), 0), 6500, 'the rows add up to what was promised');
  const exact = planConversation({ invoices: open, picks: ['i1', 'i2', 'i3'], outcome: 'PART_PAYMENT_PROMISED', promisedAmount: 5000 });
  assert.deepEqual(exact.map((p) => p.cover), ['FULL', 'NONE', 'NONE'], 'an amount that ends exactly on an invoice leaves no part row');
});

test('one conversation: any other outcome is the same on every invoice, with no amount', () => {
  const plan = planConversation({ invoices: open, picks: ['i1', 'i3'], outcome: 'no_response' });
  assert.deepEqual(plan.map((p) => [p.number, p.outcome, p.promisedAmount]), [['INV/10', 'NO_RESPONSE', null], ['INV/12', 'NO_RESPONSE', null]]);
});

test('one conversation: what is refused — no invoice, another customer\'s invoice, a part payment that is the whole or nothing', () => {
  assert.throws(() => planConversation({ invoices: open, picks: [], outcome: 'PROMISED' }), /Choose the invoice/);
  assert.throws(() => planConversation({ invoices: open, picks: ['i1', 'zz'], outcome: 'PROMISED' }), /not an open invoice of this customer/);
  assert.throws(() => planConversation({ invoices: open, picks: ['i1', 'i2'], outcome: 'PART_PAYMENT_PROMISED', promisedAmount: 8000 }), /record it as "promised"/);
  assert.throws(() => planConversation({ invoices: open, picks: ['i1', 'i2'], outcome: 'PART_PAYMENT_PROMISED', promisedAmount: 0 }), /Enter the amount promised/);
  assert.throws(() => planConversation({ invoices: open, picks: ['i1'], outcome: 'PART_PAYMENT_PROMISED' }), /Enter the amount promised/);
  const twice = planConversation({ invoices: open, picks: ['i1', 'i1'], outcome: 'DISPUTE' });
  assert.equal(twice.length, 1, 'an invoice named twice is recorded once');
});
