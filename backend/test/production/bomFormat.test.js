import { test } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { buildFormatWorkbook, FORMAT_HEADERS, parseTemplate } from '../../src/services/bomExcel.js';
import { parseWorkbook } from '../../src/services/bomIngest.js';

/* The "Download format" file must be readable by the importer every BOM upload screen uses. */

const fill = (buffer, rows) => {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  XLSX.utils.sheet_add_aoa(wb.Sheets.BOM, rows, { origin: 'A2' });
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

test('the blank format has the BOM sheet first with the headers on row 1', () => {
  const wb = XLSX.read(buildFormatWorkbook({ items: [{ sku: 'CU-01', name: 'Copper', uom: { code: 'KG' }, type: 'RAW_MATERIAL' }] }), { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['BOM', 'Instructions', 'Item codes']);
  const header = XLSX.utils.sheet_to_json(wb.Sheets.BOM, { header: 1 })[0];
  assert.deepEqual(header, FORMAT_HEADERS);
  const ref = XLSX.utils.sheet_to_json(wb.Sheets['Item codes'], { header: 1 });
  assert.deepEqual(ref[1], ['CU-01', 'Copper', 'KG', 'RAW_MATERIAL']);
});

test('a filled-in format is read by the general BOM importer with every column mapped', () => {
  const buffer = fill(buildFormatWorkbook(), [
    ['CRGO-0.27', 'CRGO steel', 2.5, 'KG', 2, 'Core'],
    ['CU-01', 'Copper winding', 12, 'KG', '', ''],
  ]);
  const parsed = parseWorkbook(buffer);
  assert.equal(parsed.sheet, 'BOM', 'reads the BOM sheet, not the instructions');
  assert.equal(parsed.columns.sku, 'Item code');
  assert.equal(parsed.columns.name, 'Item name');
  assert.equal(parsed.columns.quantity, 'Qty per unit');
  assert.equal(parsed.columns.uom, 'UOM');
  assert.equal(parsed.columns.scrapPct, 'Scrap %');
  assert.equal(parsed.columns.remarks, 'Remarks');
  assert.equal(parsed.rows.length, 2);
});

test('the format is not mistaken for the exported AURE layout', () => {
  assert.equal(parseTemplate(buildFormatWorkbook()), null);
});
