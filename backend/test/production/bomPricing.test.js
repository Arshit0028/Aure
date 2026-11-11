import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { parseWorkbook, readRate } from '../../src/services/bomIngest.js';
import { chargesOn, BOM_HEADS } from '../../src/services/costing.js';
import { cleanComponents } from '../../src/services/bomEngineering.js';

const book = (rows) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'BOM');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

test('a BOM sheet\'s Rate column is read; its Amount column never is', () => {
  const p = parseWorkbook(book([
    ['Item code', 'Item name', 'Qty per unit', 'UOM', 'Scrap %', 'Remarks', 'Rate (₹)', 'Amount (₹)'],
    ['', 'Copper brazing rod', 0.4, 'KG', '', '', '1,450.00', 580],
  ]));
  assert.equal(p.columns.rate, 'Rate (₹)');
  assert.equal(p.columns.quantity, 'Qty per unit');
});

test('a plant BOM: Production Std Cost is the rate, Total Production Std Cost is not', () => {
  const p = parseWorkbook(book([
    ['Item Name', 'Description', 'Qty', 'UNIT', 'Production Std Cost', 'Total Production Std Cost'],
    ['CORE', 'CRGO', 293.13, 'KGS', 180, 52763.4],
  ]));
  assert.equal(p.columns.rate, 'Production Std Cost');
});

test('a sheet without a price column has no rate', () => {
  const p = parseWorkbook(book([['Item code', 'Item name', 'Qty per unit'], ['RM-1', 'x', 2]]));
  assert.equal(p.columns.rate, undefined);
});

test('rates: Indian grouping and ₹ are read; empty, text or negative mean "use the item\'s rate"', () => {
  assert.equal(readRate('1,450.00'), 1450);
  assert.equal(readRate('₹ 85'), 85);
  assert.equal(readRate(12.5), 12.5);
  assert.equal(readRate(''), null);
  assert.equal(readRate(null), null);
  assert.equal(readRate('n/a'), null);
  assert.equal(readRate('-5'), null);
});

test('other charges: amounts and % of material first, then % of works cost on top of them', () => {
  const r = chargesOn({
    material: 1000,
    operations: 200,
    heads: [
      { key: 'overhead', basis: 'PCT_OF_WORKS_COST', value: 10 },
      { key: 'transport', basis: 'AMOUNT', value: 500 },
      { key: 'packing', basis: 'PCT_OF_MATERIAL', value: 2 },
    ],
  });
  // works cost = 1000 + 200 + 500 + 20 = 1720; overhead = 172
  assert.equal(r.worksCost, 1720);
  assert.deepEqual(r.heads.map((h) => [h.key, h.amount]), [['overhead', 172], ['transport', 500], ['packing', 20]]);
  assert.equal(r.otherCharges, 692);
  assert.equal(r.totalCost, 1892);
});

test('no charges: the total is material plus operations', () => {
  const r = chargesOn({ material: 285145.5, operations: 0, heads: [] });
  assert.equal(r.totalCost, 285145.5);
  assert.equal(r.otherCharges, 0);
});

test('the heads a BOM may carry are a work order\'s: everything but material', () => {
  assert.deepEqual(BOM_HEADS.map((h) => h.key), ['labour', 'manufacturing', 'overhead', 'transport', 'packing', 'testing', 'other']);
});

test('a BOM line keeps its rate; an empty rate is "use the item\'s"; a negative one is refused', () => {
  const id = '64b000000000000000000001';
  const [a] = cleanComponents([{ item: id, quantity: 2, rate: '1450' }]);
  assert.equal(a.rate, 1450);
  const [b] = cleanComponents([{ item: id, quantity: 2, rate: '' }]);
  assert.equal('rate' in b, false);
  assert.throws(() => cleanComponents([{ item: id, quantity: 2, rate: -1 }]), /rate must be zero or more/);
});
