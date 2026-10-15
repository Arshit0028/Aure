import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { parseWorkbook } from '../../src/services/stockIngest.js';

const sheet = (rows) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Stock');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

/* The stock export carries Quantity, Rate and Value; re-importing it must read Rate as the rate. */
test('the stock export layout reads Rate, not Value, as the rate', () => {
  const { columns } = parseWorkbook(sheet([{ 'Item Code': 'RM-1', Description: 'Bearing', Warehouse: 'RM', Batch: '', Quantity: 260, Rate: 145, Value: 37700 }]), { mode: 'opening' });
  assert.equal(columns.rate, 'Rate');
  assert.equal(columns.quantity, 'Quantity');
});

test('a sheet with only a Value column has no rate', () => {
  const { columns } = parseWorkbook(sheet([{ 'Item Code': 'RM-1', Quantity: 2, Value: 10 }]), { mode: 'opening' });
  assert.equal(columns.rate, undefined);
});

test('the item-list layout keeps Min Stock and Standard Cost on their own fields', () => {
  const { columns } = parseWorkbook(sheet([{ 'S.No': 1, 'Item Code': 'RM-WND-0001', Description: 'Strip', 'Material Group': 'WND', Type: 'RAW', UOM: 'KG', 'Min Stock': 1, 'Max Stock': 2, 'Standard Cost': 5, Quantity: 3, Store: 'X', 'Existing ERP Code': '' }]));
  assert.equal(columns.sku, 'Item Code');
  assert.equal(columns.minStock, 'Min Stock');
  assert.equal(columns.maxStock, 'Max Stock');
  assert.equal(columns.rate, 'Standard Cost');
});
