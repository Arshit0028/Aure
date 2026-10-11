import test from 'node:test';
import assert from 'node:assert/strict';
import { assertBalanced } from '../src/services/ledgerService.js';

test('a balanced journal passes and reports its totals', () => {
  const { debit, credit } = assertBalanced([
    { debit: 1180, credit: 0 },
    { debit: 0, credit: 1000 },
    { debit: 0, credit: 180 }
  ]);
  assert.equal(debit, 1180);
  assert.equal(credit, 1180);
});

test('an unbalanced journal is rejected with the difference in the message', () => {
  assert.throws(
    () => assertBalanced([{ debit: 100, credit: 0 }, { debit: 0, credit: 90 }]),
    /out of balance by 10/
  );
});

test('a line cannot carry both a debit and a credit', () => {
  assert.throws(() => assertBalanced([{ debit: 50, credit: 50 }]), /cannot carry both/);
});

test('an empty journal is rejected', () => {
  assert.throws(() => assertBalanced([]), /at least one line/);
});
