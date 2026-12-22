import test from 'node:test';
import assert from 'node:assert/strict';
import { batchPage } from '../../src/services/batchPage.js';
import { listWindow } from '../../src/utils/listWindow.js';

const rows = [3, 1, 2].map(rank => ({
  _id: 'id' + rank, item: { sku: 'CU', name: 'Copper' }, warehouse: { code: 'S1' },
  batchNo: 'lot-' + rank, valuation: 10 * rank, fifo: { rank, of: 3, issuingNow: rank === 1 },
}));
const read = query => batchPage(rows, query, listWindow({ limit: 1, ...query }));

test('batch pages preserve FIFO order, ranks and whole-store value under filters', () => {
  assert.deepEqual([1,2,3].map(page => read({page}).rows[0].fifo.rank), [1,2,3]);
  const second = read({ q: 'LOT-2', page: 5 });
  assert.equal(second.rows[0].fifo.rank, 2);
  assert.deepEqual(second.meta, { count: 1, total: 1, limit: 1, page: 1, pages: 1, batchCount: 3, totalValue: 60 });
  assert.equal(read({ inUse: 'true', q: 'lot-2' }).rows.length, 0);
  assert.equal(read({ inUse: 'true', q: 's1' }).rows[0].fifo.rank, 1);
  assert.deepEqual(rows.map(r => r.fifo.rank), [3,1,2]);
});

test('empty snapshot stays on page 1 and larger requests stay capped', () => {
  const result = batchPage([], {}, listWindow({ page: 2, limit: 1000 }));
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.meta, { count: 0, total: 0, limit: 100, page: 1, pages: 1, batchCount: 0, totalValue: 0 });
});
