import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveHsn, hsnProblem } from '../../src/services/workOrderBilling.js';

/*
 * The Product Master and the Item Master are one record, and it stores HSN in `hsnSac` — the field
 * the product screen writes and shows. Billing used to read `hsnCode`/`hsn`, which an item does not
 * have, so the item master was never actually consulted: an order line left blank and an HSN added
 * to the product afterwards read as "HSN is missing on the order line and the item master".
 *
 * It was fixed twice because there are two invoice paths — from a work order and from a sales
 * order's dispatch — and the second kept its own copy of the fallback. Both now call resolveHsn,
 * and this holds that single rule in place.
 */

test('resolveHsn: the item master HSN lives in hsnSac and is used', () => {
  assert.equal(resolveHsn({ item: { hsnSac: '8537' } }), '8537');
});

test('resolveHsn: a blank order line falls through to the item, it does not stop at ""', () => {
  assert.equal(resolveHsn({ soLine: { hsnCode: '' }, item: { hsnSac: '8537' } }), '8537');
  assert.equal(resolveHsn({ soLine: { hsnCode: null }, item: { hsnSac: '8537' } }), '8537');
});

test('resolveHsn: the order line wins when it carries one, either spelling', () => {
  assert.equal(resolveHsn({ soLine: { hsnCode: '8504' }, item: { hsnSac: '8537' } }), '8504');
  assert.equal(resolveHsn({ soLine: { hsnSac: '8504' }, item: { hsnSac: '8537' } }), '8504');
});

test('resolveHsn: an explicit value typed on the invoice wins over both', () => {
  assert.equal(resolveHsn({ payload: { hsn: '9999' }, soLine: { hsnCode: '8504' }, item: { hsnSac: '8537' } }), '9999');
});

test('resolveHsn: older data spelled hsnCode / hsn on the item is still honoured', () => {
  assert.equal(resolveHsn({ item: { hsnCode: '8537' } }), '8537');
  assert.equal(resolveHsn({ item: { hsn: '8537' } }), '8537');
});

test('resolveHsn: nothing anywhere is still reported as missing, and whitespace is not an HSN', () => {
  assert.equal(resolveHsn({ item: {} }), '');
  assert.equal(resolveHsn(), '');
  assert.equal(resolveHsn({ item: { hsnSac: '  ' } }), '');
  assert.match(hsnProblem(resolveHsn({ item: {} }), 'Compact Sub-Station'), /HSN is missing/);
});

test('hsnProblem: a valid code passes, a malformed one is named', () => {
  assert.equal(hsnProblem('8537'), null);
  assert.equal(hsnProblem('853710'), null);
  assert.equal(hsnProblem('85371000'), null);
  assert.match(hsnProblem('HSN001', 'Panel'), /not a valid HSN/);
});
