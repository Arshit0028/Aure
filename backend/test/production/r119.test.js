import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import mongoose from 'mongoose';
import '../../src/models/index.js';
import { readPanelBoq } from '../../src/services/panelBoq.js';
import { boqPricing, previewBoq } from '../../src/services/panelOrders.js';

/* Round 119 — the punch screen said "No panel BOQ sheet" for a BOM import file prepared with the PO's
   prices (ItemName · ItemType · Quantity · Unit · RateType · BaseRate, one sheet per panel, the
   panel's price beside the table). That layout is read now, its price used, and a file that is
   not a BOQ at all is named for what it is. */
const XLSX = createRequire(import.meta.url)('xlsx');
const HEAD = ['ItemName', 'ItemType', 'Quantity', 'Unit', 'RateType', 'BaseRate', null, 'Panel price (from PO)', null];
const sheet = ({ name, qty, rate, discount = 0.1454605905873349, pctFormat = true, lines = 2 }) => {
  const rows = [HEAD];
  const block = [['PO Sr', 57], ['Panel', name], ['Panel qty', qty], ['Panel price each (Rs)', rate], ['Amount (Rs)', rate * qty], ['PO discount %', discount]];
  for (let i = 0; i < Math.max(lines, block.length); i += 1) {
    const item = i < lines ? [`MCCB ${100 + i}A 4P 36kA TM`, 'RM', i + 1, 'NOS', 'Fixed', null] : [null, null, null, null, null, null];
    rows.push([...item, null, ...(block[i] || [null, null])]);
  }
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const at = rows.findIndex((r) => r[7] === 'PO discount %');
  if (pctFormat) ws[XLSX.utils.encode_cell({ r: at, c: 8 })].z = '0.0000%';
  return ws;
};
const book = (sheets) => {
  const wb = XLSX.utils.book_new();
  for (const [n, ws] of sheets) XLSX.utils.book_append_sheet(wb, ws, n);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

test('the ERP\'s BOM import layout is a panel BOQ: ItemName, the panel\'s name, quantity and price beside the table', () => {
  const boq = readPanelBoq(book([['UPS SDB-12-1-7', sheet({ name: 'UPS SDB-12.1 TO 12.7', qty: 7, rate: 492210.2 })], ['LDB', sheet({ name: 'LDB-1 TO 3', qty: 3, rate: 660890.65 })]]), '1.xlsx');
  const [a, b] = boq.panels;
  assert.equal(a.name, 'UPS SDB-12.1 TO 12.7', 'the price block names the panel when there is no title');
  assert.equal(a.quantity, 7);
  assert.equal(a.quantitySource, 'SHEET');
  assert.equal(a.lines.length, 2);
  assert.equal(a.lines[1].qty, 2);
  assert.deepEqual({ rate: a.sheetPrice.rate, qty: a.sheetPrice.qty }, { rate: 492210.2, qty: 7 });
  assert.ok(Math.abs(a.sheetPrice.discountPercent - 14.546059) < 1e-5, 'a cell formatted as % is read as shown');
  assert.equal(b.type, 'LDB');
  assert.equal(boq.summary.units, 10);
});

test('a discount typed as text "14.54%" or as a plain 14.54 is 14.54', () => {
  const t = readPanelBoq(book([['A', sheet({ name: 'UPS DB-1', qty: 1, rate: 5, discount: '14.54%', pctFormat: false })]]), 'x.xlsx');
  assert.equal(t.panels[0].sheetPrice.discountPercent, 14.54);
  const n = readPanelBoq(book([['A', sheet({ name: 'UPS DB-1', qty: 1, rate: 5, discount: 14.54, pctFormat: false })]]), 'x.xlsx');
  assert.equal(n.panels[0].sheetPrice.discountPercent, 14.54);
});

test('with no price list given, the panel sheets price the order — each from its own sheet', () => {
  const buf = book([['PCC-1', sheet({ name: 'MAIN PCC PANEL-1.', qty: 1, rate: 10617148.6 })], ['APFC', sheet({ name: 'APFC PANEL 250kVAR', qty: 12, rate: 856036.9 })]]);
  const boq = readPanelBoq(buf, '1.xlsx');
  const pricing = boqPricing(boq, { buffer: buf, filename: '1.xlsx' });
  assert.equal(pricing.list.fromSheets, true);
  assert.equal(pricing.match.byKey.size, 2);
  assert.equal(pricing.match.byKey.get('APFC').how, 'SHEET');
  assert.equal(pricing.match.byKey.get('APFC').rate, 856036.9);
  assert.ok(Math.abs(pricing.list.check.discount.percent - 14.5460590587) < 1e-9);
  assert.deepEqual(pricing.warnings, []);
});

test('a price list given beside the file wins over the prices on the sheets', () => {
  const buf = book([['APFC', sheet({ name: 'APFC PANEL 250kVAR', qty: 12, rate: 1 })]]);
  const prices = book([['P', XLSX.utils.aoa_to_sheet([['Description', 'Rate each', 'Qty'], ['APFC PANEL 250kVAR', 856036.9, 12]])]]);
  const boq = readPanelBoq(buf, '1.xlsx');
  const pricing = boqPricing(boq, { buffer: buf, filename: '1.xlsx', priceBuffer: prices, priceFilename: 'po.xlsx' });
  assert.equal(pricing.list.fromSheets, undefined);
  assert.equal(pricing.match.byKey.get('APFC').rate, 856036.9);
});

test('sheets that disagree on the discount, or carry no price, are named', () => {
  const plain = XLSX.utils.aoa_to_sheet([['ItemName', 'Quantity', 'Unit'], ['MCB 6A SP', 4, 'NOS']]);
  const buf = book([['A', sheet({ name: 'UPS DB-1', qty: 1, rate: 5, discount: 0.1 })], ['B', sheet({ name: 'UPS DB-2', qty: 1, rate: 6, discount: 0.2 })], ['C', plain]]);
  const pricing = boqPricing(readPanelBoq(buf, '1.xlsx'), { buffer: buf, filename: '1.xlsx' });
  assert.equal(pricing.list.check.discount, null);
  const kinds = pricing.warnings.map((w) => w.kind).sort();
  assert.deepEqual(kinds, ['DISCOUNT', 'UNPRICED']);
});

test('a price list put in the BOQ box is named for what it is; any other file says what its sheet starts with', async () => {
  mongoose.set('bufferCommands', false);
  const po = book([['PRICE SCHEDULE', XLSX.utils.aoa_to_sheet([['Sr. No.', 'DESCRIPTION', 'RATE EACH', 'QTY.', 'AMOUNT'], [1, 'MAIN PCC PANEL-1.', 10, 1, 10]])]]);
  await assert.rejects(previewBoq({ buffer: po, filename: '1.xlsx' }), /"1\.xlsx" is a price list \(sheet "PRICE SCHEDULE", 1 priced lines\), not a panel BOQ\. Put it in the price list box/);
  const master = book([['Raw Materials', XLSX.utils.aoa_to_sheet([['Plant', 'Material Name', 'Material Code', 'Store'], ['NEMR NALAGARH', 'MCB 6A', 'RM-1', 'FFS01']])]]);
  assert.throws(() => readPanelBoq(master, '1.xlsx'), /Sheet "Raw Materials" starts with Plant · Material Name · Material Code · Store/);
});
