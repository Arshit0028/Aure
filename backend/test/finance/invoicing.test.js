import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gstinProblem, paymentStatus } from '../../src/services/salesInvoicing.js';

test('a valid GSTIN passes, blank is B2C', () => {
  assert.equal(gstinProblem('27AAPFU0939F1ZV'), null);
  assert.equal(gstinProblem(''), null);
});

test('a GSTIN with a typo fails its check digit', () => {
  assert.match(gstinProblem('27AAPFU0939F1ZX'), /check digit/);
});

test('wrong shape and unknown state code are refused', () => {
  assert.match(gstinProblem('27AAPFU0939F1Z'), /15-character/);
  assert.match(gstinProblem('99AAPFU0939F1ZV'), /state code|check digit/);
});

test('payment status follows the amounts and the due date', () => {
  const past = new Date(Date.now() - 864e5); const future = new Date(Date.now() + 864e5);
  assert.equal(paymentStatus({ status: 'POSTED', grandTotal: 100, amountPaid: 0, outstanding: 100, dueDate: future }), 'UNPAID');
  assert.equal(paymentStatus({ status: 'POSTED', grandTotal: 100, amountPaid: 40, outstanding: 60, dueDate: future }), 'PARTIAL');
  assert.equal(paymentStatus({ status: 'POSTED', grandTotal: 100, amountPaid: 40, outstanding: 60, dueDate: past }), 'PARTIAL_OVERDUE');
  assert.equal(paymentStatus({ status: 'POSTED', grandTotal: 100, amountPaid: 100, outstanding: 0, dueDate: past }), 'PAID');
  assert.equal(paymentStatus({ status: 'POSTED', grandTotal: 100, amountPaid: 0, outstanding: 100, dueDate: past }), 'OVERDUE');
  assert.equal(paymentStatus({ status: 'CANCELLED', grandTotal: 100 }), 'CANCELLED');
});
