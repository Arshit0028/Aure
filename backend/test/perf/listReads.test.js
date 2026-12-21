import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { Item, StockBalance } from '../../src/models/index.js';
import { listWindow, listMeta } from '../../src/utils/listWindow.js';
import { thresholdStock } from '../../src/services/thresholdStock.js';
import { encodeWorkbook } from '../../src/modules/projects/workbook.js';

test('unpaged clients retain count and explicit pages are bounded', () => {
  assert.equal(listWindow({}), null);
  assert.deepEqual(listMeta(null, 123), { count: 123 });
  assert.deepEqual(listWindow({ page: '2', limit: '999' }), { page: 2, limit: 100, skip: 100 });
  assert.deepEqual(listWindow({ page: '-2', limit: '0' }), { page: 1, limit: 50, skip: 0 });
});

test('reorder batches only candidates, filters before paging and populates only visible suppliers', async t => {
  const items = ['A', 'B', 'C'].map(_id => ({ _id, sku: _id, reorderLevel: 10, minStock: 0 }));
  t.mock.method(Item, 'find', () => ({ select() { return this; }, sort() { return this; }, lean: () => items }));
  t.mock.method(StockBalance, 'aggregate', async pipeline => {
    assert.deepEqual(pipeline[0].$match.item.$in, ['A','B','C']);
    return [{ _id: 'A', qty: 12 }, { _id: 'C', qty: 9 }];
  });
  const populate = t.mock.method(Item, 'populate', async rows => rows);
  const legacy = await thresholdStock({}, true);
  assert.equal(legacy.meta.count, 2);
  assert.equal(legacy.rows[0].suggestedQty, 20);
  const result = await thresholdStock({ page: 2, limit: 1 }, true);
  assert.deepEqual(result.rows, legacy.rows.slice(1));
  assert.equal(result.rows[0].suggestedQty, 11);
  assert.equal(result.meta.pages, 2);
  assert.deepEqual(populate.mock.calls[1].arguments[0], [items[2]]);
});

test('off-thread workbook preserves sheet order, dates and numeric cells', async () => {
  const sheets = [['BOQ', [['Point', 'Qty'], ['1', 1.25]]], ['Register', [[new Date('2026-01-02T00:00Z')]]]];
  const wb = XLSX.read(await encodeWorkbook(sheets), { type: 'buffer', cellDates: true });
  assert.deepEqual(wb.SheetNames, ['BOQ', 'Register']);
  assert.equal(wb.Sheets.BOQ.B2.v, 1.25);
  assert.equal(wb.Sheets.Register.A1.t, 'd');
});
