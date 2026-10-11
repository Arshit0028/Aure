import test from 'node:test';
import assert from 'node:assert/strict';
import { assertReadyToPost } from '../src/services/documentFlow.js';

test('a draft document may be posted', () => {
  assert.equal(assertReadyToPost({ status: 'DRAFT', number: 'GRN/2026/00001' }, 'GRN'), true);
});

test('a document awaiting approval cannot be posted', () => {
  assert.throws(
    () => assertReadyToPost({ status: 'PENDING_APPROVAL', number: 'PO/2026/00007' }, 'purchase order'),
    /awaiting approval/
  );
});

test('a rejected document cannot be posted', () => {
  assert.throws(() => assertReadyToPost({ status: 'REJECTED', number: 'SO/1' }), /rejected/);
});

test('a document cannot be posted twice', () => {
  assert.throws(() => assertReadyToPost({ status: 'POSTED', number: 'INV/1' }), /already posted/);
});

test('a cancelled document cannot be posted', () => {
  assert.throws(() => assertReadyToPost({ status: 'CANCELLED', number: 'SO/2' }, 'sales order'), /cancelled/);
});
