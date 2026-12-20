import { test } from 'node:test';
import assert from 'node:assert/strict';
import { observe, assess, intervalMs as t } from '../../src/services/perfWindows.js';

test('only two fully observed, consecutive windows with enough traffic warn', () => {
  const windows = [], bounds = [800, 2000];
  const fill = (at, n, ms) => {
    for (let i = 0; i < n; i++) observe(windows, at, ms, i === 0, bounds);
  };
  const check = (route = 'GET /orders', at = 2*t, since = 0) => assess(windows, at, since, route, bounds).warnings;
  fill(0, 200, 801);
  fill(t, 29, 801);
  assert.deepEqual(check(), []);
  fill(t, 1, 801);
  assert.deepEqual(check(), ['latency', '5xx']);
  assert.deepEqual(check('PUT /orders'), ['5xx']);
  assert.deepEqual(check('GET /orders/export'), ['5xx']);
  assert.deepEqual(check(undefined, 2*t, 1), []);
  assert.deepEqual(check(undefined, 3*t), []);
  fill(2*t, 201, 800);
  fill(3*t, 201, 800);
  assert.deepEqual(check(undefined, 4*t), []);
  assert.equal(windows.length, 3);
});
