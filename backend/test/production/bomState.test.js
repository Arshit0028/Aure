import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bomStateOf, BOM_STATES } from '../../src/services/productCatalog.js';

const b = (version, status, isDefault = false) => ({ _id: `b${version}`, version, status, isDefault, code: 'BOM-X', number: 'BOM/P1/0001' });

test('no BOM at all is NOT_CREATED', () => {
  const s = bomStateOf([]);
  assert.equal(s.status, 'NOT_CREATED');
  assert.equal(s.latest, null);
  assert.equal(s.versions, 0);
});

test('the standard (approved and default) wins over a later approved revision not yet activated', () => {
  const s = bomStateOf([b(3, 'APPROVED'), b(2, 'APPROVED', true), b(1, 'OBSOLETE')]);
  assert.equal(s.status, 'APPROVED');
  assert.equal(s.approved.version, 2);
  assert.equal(s.latest.version, 3);
});

test('approved with a revision waiting: APPROVED, the waiting one shown as in progress', () => {
  const s = bomStateOf([b(1, 'APPROVED', true), b(2, 'PENDING_APPROVAL')]);
  assert.equal(s.status, 'APPROVED');
  assert.equal(s.open.version, 2);
  assert.equal(s.open.status, 'PENDING_APPROVAL');
});

test('pending beats draft; a rejected revision counts as a draft being reworked', () => {
  assert.equal(bomStateOf([b(1, 'PENDING_APPROVAL')]).status, 'PENDING_APPROVAL');
  assert.equal(bomStateOf([b(1, 'DRAFT')]).status, 'DRAFT');
  assert.equal(bomStateOf([b(1, 'REJECTED')]).status, 'DRAFT');
});

test('only replaced or cancelled revisions left is OBSOLETE — never shown as approved', () => {
  const s = bomStateOf([b(1, 'OBSOLETE'), b(2, 'CANCELLED')]);
  assert.equal(s.status, 'OBSOLETE');
  assert.equal(s.approved, null);
  assert.equal(s.open, null);
});

test('every status the function returns is one the screens know', () => {
  for (const list of [[], [b(1, 'DRAFT')], [b(1, 'PENDING_APPROVAL')], [b(1, 'APPROVED')], [b(1, 'OBSOLETE')]]) {
    assert.ok(BOM_STATES.includes(bomStateOf(list).status));
  }
});
