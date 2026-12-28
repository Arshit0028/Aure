import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remainingPayable } from '../src/lib/billPayment.js';

test('preview matches paise amounts and rejects unsupported entries', () => {
  assert.equal(remainingPayable(980986, '300000.05'), 680985.95);
  assert.equal(remainingPayable(0.3, '0.10'), 0.2);
  assert.equal(remainingPayable(0.01, '0.01'), 0);
  for (const input of ['', '0', '0.001', '1e2', '-2', '10.01']) assert.equal(remainingPayable(10, input), null);
  assert.equal(remainingPayable(null, '1'), null);
});
