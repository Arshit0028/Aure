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

/* ------------------------------------------------------------------ *
 * Real registers: an instructions sheet first, a title above the table
 * ------------------------------------------------------------------ */

import { inspectSheet, resolveUnit, resolveMaster, looksLikeNote, readMapping } from '../../src/services/stockIngest.js';

const register = () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['RAW MATERIAL STOCK – PHYSICAL COUNT & DAILY REGISTER', ''],
    ['Source', 'Transcribed line by line from the photos of the store count registers and issue diaries.'],
    ['Stock Summary', 'One row per item (standard name + UOM). Physically counted, received and issued after the count, closing stock.'],
    ['Units', 'Quantities are compared only in the same unit.'],
  ]), 'Read Me');
  const summary = XLSX.utils.aoa_to_sheet([
    ['STOCK SUMMARY – one row per item, totals across all racks.'],
    ['Ref prefix: T = transformer store, P = panel store.'],
    ['Ref', 'Item name (standard nomenclature)', 'Category', 'UOM', 'Store', 'Physically counted', 'Closing stock', 'Status'],
    ['T-0001', 'Air release plug', 'Cable lugs & connectors', 'Nos', 'Transformer / RM store', 0, 300, 'OK'],
    [],
    ['T-0291', 'Aluminium winding strip 11.20 x 3.50', 'Winding wire & conductor', 'kg', 'Transformer / RM store', 65.74, 65.74, 'OK'],
  ]);
  summary.G6.z = '#,##0'; // shows "66" — the count is 65.74
  XLSX.utils.book_append_sheet(wb, summary, 'Stock Summary');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['Date', 'IN / OUT', 'Item name', 'Qty'],
    ['', 'OUT', 'Bushing clamp', 15],
  ]), 'Daily Register');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

test('the table sheet is chosen over a Read Me, with its header found under the title rows', () => {
  for (const mode of ['items', 'opening']) {
    const p = parseWorkbook(register(), { mode });
    assert.equal(p.sheet, 'Stock Summary');
    assert.equal(p.headerRow, 3);
    assert.equal(p.columns.name, 'Item name (standard nomenclature)');
    assert.equal(p.columns.quantity, 'Closing stock');
    assert.equal(p.columns.warehouse, 'Store');
    assert.equal(p.columns.status, 'Status');
    assert.equal(p.rows.length, 2, 'the blank row is skipped');
    assert.deepEqual(p.rows.map((r) => r.__row), [4, 6], 'rows carry the sheet\'s own numbers');
  }
  assert.equal(parseWorkbook(register()).sheets.find((s) => s.name === 'Read Me').suitable, false);
});

test('a named sheet without an item table is refused, naming the sheets', () => {
  assert.throws(() => parseWorkbook(register(), { sheet: 'Read Me' }), /Sheet "Read Me" has no header row.*Stock Summary/);
});

test('quantities come from the cell value, not a display format that rounds them', () => {
  const p = parseWorkbook(register(), { mode: 'opening' });
  assert.equal(p.rows[1].__raw['Closing stock'], 65.74);
});

test('the stock export layout still reads from row 1', () => {
  const p = parseWorkbook(sheet([{ 'Item Code': 'RM-1', Description: 'Bearing', Quantity: 2 }]), { mode: 'opening' });
  assert.equal(p.headerRow, 1);
  assert.equal(p.rows[0].__row, 2);
});

test('units: exact, the usual spellings, and never a unit written with "?"', () => {
  const uoms = [{ _id: 'n', code: 'NOS', name: 'Numbers' }, { _id: 'k', code: 'KG', name: 'Kilogram' }, { _id: 'm', code: 'MTR', name: 'Metre' }];
  assert.equal(resolveUnit('Nos', uoms).uom.code, 'NOS');
  assert.equal(resolveUnit('kg', uoms).via, 'EXACT');
  assert.equal(resolveUnit('Pcs', uoms).uom.code, 'NOS');
  assert.equal(resolveUnit('metres', uoms).uom.code, 'MTR');
  const q = resolveUnit('Nos?', uoms);
  assert.equal(q.uom, null);
  assert.equal(q.uncertain, true);
  assert.equal(resolveUnit('Nos?', uoms, { 'Nos?': 'n' }).uom.code, 'NOS', 'a person may confirm it');
  assert.equal(resolveUnit('Roll', uoms).uom, null, 'a unit the master lacks is not invented');
});

test('stores and groups: exact first, a single whole-word match as a suggestion, otherwise nothing', () => {
  const groups = [{ _id: 't', code: 'TRF', name: 'Transformer' }, { _id: 'p', code: 'PNL', name: 'Panel parts' }, { _id: 'a', code: 'AST', name: 'Assets' }];
  assert.deepEqual(resolveMaster('TRF', groups), { record: groups[0], via: 'EXACT' });
  assert.deepEqual(resolveMaster('Transformer / RM store', groups), { record: groups[0], via: 'SUGGESTED' });
  assert.deepEqual(resolveMaster('Panel store', groups), { record: groups[1], via: 'SUGGESTED' });
  assert.equal(resolveMaster('Main store', groups).record, null);
  assert.equal(resolveMaster('Panel store', groups, { 'Panel store': 'a' }).record.code, 'AST', 'a choice wins');
  const whs = [{ _id: 'r', code: 'RM', name: 'Raw material store' }, { _id: 'f', code: 'FG', name: 'Finished goods' }];
  assert.equal(resolveMaster('Transformer / RM store', whs).record.code, 'RM');
});

test('struck lines in brackets are notes, not items; choices are read defensively', () => {
  assert.equal(looksLikeNote('(struck 146 GI nut 25 mm 70 kg)'), true);
  assert.equal(looksLikeNote('Bolt M-8 (zinc)'), false);
  assert.deepEqual(readMapping('not json'), { units: {}, groups: {}, warehouses: {}, asNew: new Set() });
  assert.deepEqual([...readMapping({ asNew: ['38', 'x', 41] }).asNew], [38, 41]);
});

import { nameKey } from '../../src/services/stockIngest.js';

test('names compare without spacing and punctuation, but keep the marks inside a size', () => {
  assert.notEqual(nameKey('MPCB 0-1.6 A (Moeller)'), nameKey('MPCB 0-16 A (Moeller)'));
  assert.notEqual(nameKey('CT 300/5 A'), nameKey('CT 3005 A'));
  assert.equal(nameKey('Push button – Green'), nameKey('Push button Green'));
  assert.equal(nameKey('Bolt M-8'), nameKey('Bolt M8'));
  assert.equal(nameKey('MCCB 250 A 3P 25 kA DU250C (L&T)'), nameKey('MCCB 250A 3P 25kA DU250C L&T'));
  assert.equal(looksLikeNote('— not on page —'), true);
});

test('a product list reads its selling price, GST, sub-category and specifications on their own fields', () => {
  const { columns } = parseWorkbook(sheet([{ 'Item Code': 'DT-0250-11KV-CU-OIL', 'Product Name': '250 kVA Distribution Transformer', Category: 'Transformer', 'Sub Category': 'Distribution Transformer', Rating: '250 kVA', 'Voltage Ratio': '11/0.433 kV', UOM: 'NOS', HSN: '85042100', 'GST %': 18, 'Selling Price': 450000, Specifications: '250 kVA, oil-immersed', Status: 'Active' }]));
  assert.equal(columns.sku, 'Item Code');
  assert.equal(columns.name, 'Product Name');
  assert.equal(columns.subCategory, 'Sub Category');
  assert.equal(columns.sellingPrice, 'Selling Price', 'the selling price is not read as the cost');
  assert.equal(columns.rate, undefined);
  assert.equal(columns.gst, 'GST %');
  assert.equal(columns.specifications, 'Specifications');
  assert.equal(columns.status, 'Status');
  assert.equal(Object.values(columns).includes('Rating'), false, 'spec columns stay free for the specification lines');
});

test('a product list\'s "Sales can quote" and "Production builds" columns are read', () => {
  const { columns } = parseWorkbook(sheet([{ 'Item Code': 'DT-1', 'Product Name': 'X', Status: 'Active', 'Sales can quote': 'Yes', 'Production builds': 'No' }]));
  assert.equal(columns.saleable, 'Sales can quote');
  assert.equal(columns.manufactured, 'Production builds');
  assert.equal(columns.status, 'Status');
});
