import test from 'node:test';
import assert from 'node:assert/strict';
import { expand, hasPermission, ROLE_TEMPLATES } from '../src/utils/permissions.js';

test('the admin wildcard expands to every permission', () => {
  const set = expand(['*']);
  assert.ok(set.has('accounts.post'));
  assert.ok(set.has('design.approve'));
});

test('a module wildcard only covers its own module', () => {
  const set = expand(['sales.*']);
  assert.ok(set.has('sales.approve'));
  assert.equal(set.has('purchase.approve'), false);
});

test('a store operator cannot post accounting entries', () => {
  assert.equal(hasPermission(ROLE_TEMPLATES.STORE, 'accounts.post'), false);
  assert.equal(hasPermission(ROLE_TEMPLATES.STORE, 'inventory.post'), true);
});

test('an operator cannot approve a design revision', () => {
  assert.equal(hasPermission(ROLE_TEMPLATES.PRODUCTION_OPERATOR, 'design.approve'), false);
});
