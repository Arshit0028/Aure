import test from 'node:test';
import assert from 'node:assert/strict';
import { readAnswer, transmittalStatus, answerOfDecision, onSalesSide, onDesignSide, sendBlocker } from '../../src/services/documentExchange.js';
import { stagesOf, approvalBlocker } from '../../src/services/designWork.js';

test('answers on a document: Accepted, Not accepted (with what is wrong), On hold (with why)', () => {
  assert.deepEqual(readAnswer({ status: 'accepted' }), { status: 'ACCEPTED', remark: undefined });
  assert.throws(() => readAnswer({ status: 'NOT_ACCEPTED' }), /what is wrong/);
  assert.throws(() => readAnswer({ status: 'ON_HOLD', remark: '' }), /why the document is on hold/);
  assert.equal(readAnswer({ status: 'ON_HOLD', remark: 'Awaiting customer GTP' }).remark, 'Awaiting customer GTP');
  assert.throws(() => readAnswer({ status: 'MAYBE' }), /Accepted, Not accepted or On hold/);
});

test('a transmittal stays open while a document is pending or on hold', () => {
  assert.equal(transmittalStatus([{ status: 'ACCEPTED' }, { status: 'NOT_ACCEPTED' }]), 'CLOSED');
  assert.equal(transmittalStatus([{ status: 'ACCEPTED' }, { status: 'ON_HOLD' }]), 'OPEN');
  assert.equal(transmittalStatus([{ status: 'PENDING' }]), 'OPEN');
});

test("the customer's decision is the exchange's answer on a customer round", () => {
  assert.equal(answerOfDecision('APPROVED'), 'ACCEPTED');
  assert.equal(answerOfDecision('CHANGES_REQUESTED'), 'NOT_ACCEPTED');
  assert.equal(answerOfDecision('ON_HOLD'), 'ON_HOLD');
  assert.equal(answerOfDecision('X'), null);
});

test('which side a person answers for: Sales by sales.create/update, Design by design.update', () => {
  const u = (p) => ({ permissionSet: new Set(p) });
  assert.equal(onSalesSide(u(['sales.read'])), false);
  assert.equal(onSalesSide(u(['sales.update'])), true);
  assert.equal(onDesignSide(u(['design.read'])), false);
  assert.equal(onDesignSide(u(['design.update'])), true);
  assert.equal(onDesignSide(u(['approvals.approve'])), true, 'management may act for either side');
});

test('a round on hold keeps the freeze waiting, and says so', () => {
  const doc = (s) => ({ docType: 'DRAWING', title: 'GA', version: 1, approval: { status: s } });
  assert.equal(approvalBlocker({ approvalStatus: 'ON_HOLD', rounds: [{ round: 2 }] }, [doc('ON_HOLD')], 'SO-1').code, 'ON_HOLD');
});

test("Sales sees the order's hand-offs Sales → Design → Production, read only", () => {
  const s = stagesOf({ designHandover: { at: new Date(), acknowledgedAt: new Date(), acknowledgedByName: 'Asha' }, technicalReview: { status: 'CLEARED' }, costing: { status: 'APPROVED' }, freeze: { at: new Date() }, productionHandover: { at: new Date(), byName: 'Asha' } });
  assert.deepEqual(s.map((x) => x.done), [true, true, true, true, true, true, false]);
  assert.equal(s.find((x) => x.key === 'TO_PRODUCTION').label, 'Handed to Production by Design');
  const df = stagesOf({ directForward: { at: new Date() }, productionHandover: { at: new Date() } });
  assert.match(df.find((x) => x.key === 'TO_PRODUCTION').label, /forwarded by management/);
});

test('documents are exchanged once the inquiry is with Design, and not on a lost or cancelled record', () => {
  assert.match(sendBlocker('OrderInquiry', 'DRAFT'), /Send the inquiry to Design first/);
  assert.equal(sendBlocker('OrderInquiry', 'WITH_DESIGN'), null);
  assert.equal(sendBlocker('OrderInquiry', 'CUSTOMER_REVIEW'), null);
  assert.match(sendBlocker('OrderInquiry', 'LOST'), /inquiry is lost/);
  assert.equal(sendBlocker('SalesOrder', 'DRAFT'), null, 'a draft order may carry documents to Design');
  assert.match(sendBlocker('SalesOrder', 'CANCELLED'), /order is cancelled/);
});
