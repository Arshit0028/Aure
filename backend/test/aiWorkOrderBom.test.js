import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import {
  extractFreeFormatRowsFromWorkbook,
  matchAgainstPlantItems,
  deduplicateMatchedLines,
} from '../src/services/aiWorkOrderBom.js';

function makeWorkbookBuffer(rows, sheetName = 'Custom BOM') {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

test('extractFreeFormatRowsFromWorkbook reads arbitrary non-standard Excel layouts without rigid templates', async () => {
  const buf = makeWorkbookBuffer([
    ['NATIONAL INDUSTRIES - PANEL BOM'],
    ['Project: Clean Room Air Shower'],
    [],
    ['Sl', 'Component Title', 'Tech Spec', 'Needed', 'Measure'],
    [1, 'SS304 Sheet', '1.5mm Matte', 4, 'NOS'],
    [2, 'HEPA Filter', '0.3 Micron 610x610', 2, 'NOS'],
    [3, 'Copper Wire', '2.5 sqmm Red', 15.5, 'MTR'],
    ['', 'Grand Total', '', 21.5, ''],
  ]);

  const res = await extractFreeFormatRowsFromWorkbook(buf, 'arbitrary-bom.xlsx', { useAi: false });
  assert.equal(res.rows.length, 3);
  assert.match(res.rows[0].rawName, /SS304 Sheet/);
  assert.equal(res.rows[0].quantity, 4);
  assert.equal(res.rows[0].rawUom, 'NOS');
  assert.equal(res.rows[2].quantity, 15.5);
  assert.equal(res.rows[2].rawUom, 'MTR');
});

test('matchAgainstPlantItems auto-matches SKU, handles Item Master duplicates, stays dimension-safe, and uses AI semantic matching', async () => {
  const plantItems = [
    { _id: '65f000000000000000000001', sku: 'RM-CU-12X3', name: 'Copper Strip 12x3mm', type: 'RAW', isProduct: false, uom: { _id: 'u1', code: 'KG' }, movingAverageCost: 840 },
    /* Duplicate entry in Item Master with same normalised name (product record vs raw material) */
    { _id: '65f000000000000000000002', sku: 'FG-CU-DUP', name: 'Copper Strip 12 x 3 mm', type: 'FG', isProduct: true, uom: { _id: 'u1', code: 'KG' }, movingAverageCost: 0 },
    { _id: '65f000000000000000000003', sku: 'RM-MCB-32A4P', name: 'MCB 32A 4P 10kA Schneider', type: 'RAW', isProduct: false, uom: { _id: 'u2', code: 'NOS' }, standardCost: 920 },
    { _id: '65f000000000000000000004', sku: 'RM-MCB-63A4P', name: 'MCB 63A 4P 10kA Schneider', type: 'RAW', isProduct: false, uom: { _id: 'u2', code: 'NOS' }, standardCost: 1450 },
    { _id: '65f000000000000000000005', sku: 'RM-BUS-25X5', name: 'Copper Busbar 25x5mm Electrolytic', type: 'RAW', isProduct: false, uom: { _id: 'u1', code: 'KG' }, standardCost: 890 },
  ];

  const rows = [
    { row: 2, rawSku: 'rm-cu-12x3', rawName: 'Copper Strip', rawUom: 'KG', quantity: 5 },
    { row: 3, rawSku: '', rawName: 'Copper Strip 12x3mm', rawUom: 'KG', quantity: 2.5 },
    { row: 4, rawSku: '', rawName: 'MCB 32A 4P Schneider', rawUom: 'NOS', quantity: 2 },
    { row: 5, rawSku: '', rawName: 'MCB 100A 4P Schneider', rawUom: 'NOS', quantity: 1 },
    { row: 6, rawSku: '', rawName: 'Cu Bus Bar 25x5 Electrolytic', rawUom: 'KG', quantity: 8 },
  ];

  const mockGroq = async ({ input }) => {
    const payload = JSON.parse(input);
    const out = [];
    for (const r of payload.rows) {
      if (/Cu Bus Bar/i.test(r.rawName)) {
        out.push({ rowIndex: r.rowIndex, matchedItemId: '65f000000000000000000005', confidence: 0.93, reason: 'Cu Bus Bar 25x5 matches Copper Busbar 25x5mm Electrolytic' });
      } else {
        out.push({ rowIndex: r.rowIndex, matchedItemId: null, confidence: 0, reason: 'Rating 100A does not match 32A or 63A' });
      }
    }
    return { offline: false, data: { matches: out } };
  };

  const matched = await matchAgainstPlantItems(rows, { items: plantItems, useAi: true, groqFn: mockGroq });

  /* Row 0: Exact SKU */
  assert.equal(matched[0].match, 'EXACT_SKU');
  assert.equal(matched[0].item._id, '65f000000000000000000001');

  /* Row 1: Exact name with Item Master duplicate -> picks canonical RAW item & lists duplicate */
  assert.equal(matched[1].match, 'EXACT_NAME_DEDUPED');
  assert.equal(matched[1].item._id, '65f000000000000000000001');
  assert.equal(matched[1].masterDuplicates.length, 1);
  assert.equal(matched[1].masterDuplicates[0].sku, 'FG-CU-DUP');

  /* Row 2: Fuzzy dimension-safe match -> matches 32A, NOT 63A */
  assert.equal(matched[2].item._id, '65f000000000000000000003');

  /* Row 3: 100A must NOT falsely match 32A or 63A */
  assert.equal(matched[3].match, 'UNMATCHED');
  assert.equal(matched[3].item, null);

  /* Row 4: Groq AI semantic match */
  assert.equal(matched[4].match, 'AI_NAME_MATCH');
  assert.equal(matched[4].item._id, '65f000000000000000000005');

  /* Deduplicate sheet lines: rows 2 & 3 both resolved to RM-CU-12X3 (5 + 2.5 = 7.5) */
  const { lines, mergedDuplicates } = deduplicateMatchedLines(matched);
  assert.equal(lines.length, 4);
  assert.equal(mergedDuplicates.length, 1);
  assert.equal(mergedDuplicates[0].combinedQty, 7.5);
  assert.deepEqual(mergedDuplicates[0].rows, [2, 3]);
});
