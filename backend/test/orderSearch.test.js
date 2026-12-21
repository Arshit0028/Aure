import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuery } from '../src/utils/http.js';
import { registerPage, withPartySearch } from '../src/services/orderSearch.js';

test('supplier name/code expands number search without dropping PO restrictions', async () => {
  const { filter } = parseQuery({ query: { q: 'a+b.', poType: 'SERVICE', status: 'APPROVED', supplier: 's1' } },
    { searchable: ['number'], allowed: ['supplier', 'poType'] });
  const Party = { find({ $or: [name, code] }) {
    assert.ok(name.name.test('Alpha A+B. Works'));
    assert.ok(code.code.test('SUP-A+B.12'));
    assert.ok(!name.name.test('aabX'));
    return { select: () => ({ lean: () => [{ _id: 's1' }, { _id: 's2' }] }) };
  } };
  const result = await withPartySearch(filter, 'supplier', Party);
  assert.deepEqual(result, { ...filter, $or: [{ number: filter.$or[0].number }, { supplier: { $in: ['s1', 's2'] } }] });
  assert.equal(result.supplier, 's1');
  assert.equal(result.poType, 'SERVICE');
  assert.deepEqual(result.status, { $in: ['APPROVED'] });
  assert.deepEqual(await withPartySearch({}, 'supplier', null), {});
});

test('customer search keeps SO and customer PO alternatives', async () => {
  const { filter } = parseQuery({ query: { q: 'Jupiter' } }, { searchable: ['number','customerPoNumber'] });
  const Party = { find: () => ({ select: () => ({ lean: () => [{ _id: 'c' }] }) }) };
  const result = await withPartySearch(filter, 'customer', Party);
  assert.deepEqual(result.$or, [...filter.$or, { customer: { $in: ['c'] } }]);
});

test('register can reach orders beyond the queue cap and counts with the same scope', async () => {
  const filter = { deletedAt: null, _id: { $in: ['allowed'] } };
  const Order = {
    countDocuments(q) { assert.equal(q, filter); return 301; },
    find(q) { assert.equal(q, filter); return this; },
    sort(sort) { assert.equal(sort._id, -1); return this; },
    skip(n) { assert.equal(n, 300); return this; },
    limit(n) { assert.equal(n, 25); return this; },
    select() { return this; }, populate() { return this; },
    lean() { return [{ _id: 'allowed', status: 'CLOSED', customer: { name: 'A' }, grandTotal: 500 }]; },
  };
  const result = await registerPage(Order, filter, 99);
  assert.equal(result.page, 13);
  assert.equal(result.rows[0].link, '/design/orders/allowed');
  assert.equal(result.rows[0].customer, 'A');
  assert.equal(result.rows[0].grandTotal, undefined);
});
