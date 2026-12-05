import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateAvailability } from '../src/services/woAvailability.js';
test('repeated item lines cannot claim the same free stock twice', () => {
  const rows = allocateAvailability([{_id:'a',item:'x',requiredQty:7},{_id:'b',item:'x',requiredQty:7}],new Map([['x',{quantity:10,free:10}]]));
  assert.deepEqual(rows.map(x=>x.allocatedFree),[7,3]);
  assert.deepEqual(rows.map(x=>x.shortage),[0,4]);
});
test('returns increase outstanding quantity without rounding to whole units', () => {
  const [row]=allocateAvailability([{item:'x',requiredQty:1.123456,issuedQty:1,returnedQty:.1}],new Map());
  assert.equal(row.shortage,.223456);
});
