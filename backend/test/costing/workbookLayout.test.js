import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { readCostWorkbook } from '../../src/services/costSheet/importWorkbook.js';
import { analyseSheet, translateFormula } from '../../src/services/costSheet/sheetLayout.js';

/*
 * Round 104: a costing workbook is read by what its headings say, not where they are. Before this
 * a title row, a heading written "Description" or "List Price", or an inserted column refused the
 * whole workbook ("No panel costing sheet was found"). Synthetic sheets only — no customer data.
 */

const book = (sheets) => {
  const wb = XLSX.utils.book_new();
  for (const [name, ws] of sheets) XLSX.utils.book_append_sheet(wb, ws, name);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const cell = (v, f) => (f ? { t: typeof v === 'number' ? 'n' : 's', v, f } : typeof v === 'number' ? { t: 'n', v } : { t: 's', v: String(v) });
function sheetOf(rows, ref) {
  const ws = {};
  for (const [addr, v, f] of rows) ws[addr] = cell(v, f);
  ws['!ref'] = ref;
  return ws;
}

/* The costing department's layout, small: enclosure (two sections), one busbar, one group of items. */
function referenceRows() {
  const sec = (c) => `ROUNDUP((((2*${c}2+2*$V$2)*$W$2*$V$3)+((2+$Z$2)*$V$2*$W$2*$W$3)+(${c}2*$V$2*$AB$3*$X$3)+(${c}2*$W$2*(${c}1-1)*($AB$3+1)/$AB$3*$Y$3)+((${c}2-100)*${c}5*$Z$3))*0.00000786,0)`;
  return [
    ['A1', 'S. No.'], ['B1', 'Item'], ['C1', 'Item Description'], ['D1', 'Qty'], ['E1', 'UOM'], ['F1', 'Make'], ['H1', 'Catalogue No.'], ['I1', 'Total'], ['J1', 'LP'], ['K1', 'Dis%'], ['L1', 'Amount'],
    ['V1', 'H'], ['W1', 'W'], ['X1', 'B'], ['Y1', 'R'], ['Z1', 'O'], ['AB1', 'F'], ['AC1', 3], ['AD1', 1],
    ['A2', 'A'], ['B2', 'Enclosure'], ['V2', 1800], ['W2', 650], ['X2', 155], ['Y2', 0], ['Z2', 0], ['AC2', 550], ['AD2', 300],
    ['A3', 1], ['B3', 'Enclosure'], ['C3', 'IP42 modular panel'], ['D3', 1], ['F3', 'NEMR'], ['I3', 208, 'SUM(AC3:XFD3)'], ['J3', 160], ['K3', 0], ['L3', 33280, 'J3*I3*(1-K3)'],
    ['V3', 2], ['W3', 2], ['X3', 2], ['Y3', 1.6], ['Z3', 3], ['AB3', 1], ['AC3', 122, sec('AC')], ['AD3', 86, sec('AD')],
    ['I4', 6, 'SUM(AC4:XFD4)'], ['J4', 160], ['K4', 0], ['L4', 960, 'J4*I4*(1-K4)'], ['AC4', 3, 'ROUNDUP((2*(AC2+$W$2+$Y$2)*$X$2)*0.00000787,0)'], ['AD4', 3, 'ROUNDUP((2*(AD2+$W$2+$Y$2)*$X$2)*0.00000787,0)'],
    ['A5', 'B'], ['C5', 'Busbar'], ['N5', 'P'], ['P5', 'R'], ['R5', 'B'], ['T5', 'T'], ['V5', 'L'], ['AC5', 300], ['AD5', 300],
    ['A6', 1], ['B6', 'Busbar'], ['C6', 'Main Busbar (Phase)'], ['D6', 1], ['I6', 1, 'SUM(D6:D6)'], ['J6', 15624, 'ROUNDUP(IF(M6="Aluminium",2.8*$Y$6,8.9*$Y$7)*N6*P6*R6*T6*V6/1000000,0)'], ['K6', 0], ['L6', 15624, 'J6*I6*(1-K6)'],
    ['M6', 'Aluminium'], ['N6', 3], ['P6', 1], ['R6', 40], ['T6', 10], ['V6', 9300, 'SUM(AD2)+5*V2'], ['Y6', 500], ['Y7', 1500],
    ['A8', 'C'], ['B8', 'TRF'], ['C8', 'Incomer'], ['D8', 2],
    ['A9', 1], ['B9', 'ACB'], ['C9', 'ACB 2000A'], ['D9', 2], ['E9', 'Nos'], ['I9', 2, 'SUM(D9:D9)'], ['J9', 100000], ['K9', 0.5], ['L9', 100000, 'J9*I9*(1-K9)'],
    ['A10', 2], ['B10', 'Meter'], ['C10', 'PM meter'], ['D10', 2], ['I10', 2, 'SUM(D11:D11)'], ['J10', 108000], ['K10', 0.4], ['L10', 129600, 'J10*I10*(1-K10)'],
    ['A11', 3], ['C11', 'LED lamp'], ['D11', 3], ['I11', 3, 'SUM(D11:D11)'], ['J11', 150], ['K11', 0], ['L11', 450, 'J11*I11*(1-K11)'],
    ['K12', 'Total'], ['L12', 279914, 'SUM(L3:L11)'],
  ];
}

/*
 * What Excel does to a sheet when a person inserts `rows` rows at the top and one column before
 * column `before` (an independent implementation of Excel's rule, for the test): every cell and
 * every reference at or beyond the insertion point moves.
 */
function edited(rows, { addRows = 0, insertColBefore = null, rename = {} }) {
  const shiftCol = (c) => (insertColBefore != null && c >= XLSX.utils.decode_col(insertColBefore) ? c + 1 : c);
  const ref = (f) => f.replace(/(\$?)([A-Z]{1,3})(\$?)(\d+)(?![A-Z0-9(])/g, (m, a, col, b, r) => `${a}${XLSX.utils.encode_col(Math.min(16383, shiftCol(XLSX.utils.decode_col(col))))}${b}${Number(r) + addRows}`);
  const out = rows.map(([addr, v, f]) => {
    const { r, c } = XLSX.utils.decode_cell(addr);
    const at = XLSX.utils.encode_cell({ r: r + addRows, c: shiftCol(c) });
    return [at, r === 0 && rename[v] ? rename[v] : v, f ? f.split('"').map((p, i) => (i % 2 ? p : ref(p))).join('"') : undefined];
  });
  if (addRows) out.push(['A1', 'COSTING SHEET — PANEL ONE']);
  if (insertColBefore) out.push([`${insertColBefore}${1 + addRows}`, 'Remarks']);
  return out;
}

const read = (rows, name = 'PANEL 1') => readCostWorkbook(book([[name, sheetOf(rows, 'A1:AF40')]]), 'x.xlsx').panels[0];

test('the reference layout and the same sheet rearranged give the same cost sheet: title rows, renamed headings, an inserted column', () => {
  const base = read(referenceRows());
  assert.equal(base.workbook.rmCost, 279914, 'the workbook\'s own total, from its Total row');
  const incomer = base.sheet.groups.find((g) => g.title.startsWith('Incomer'));
  assert.deepEqual(incomer.lines.map((l) => l.qtyPer), [1, 1, 1.5], 'per incomer (2): each line its own quantity — the meter 2, not the next row\'s 3');
  assert.equal(base.sheet.enclosure.sections.length, 2);
  assert.equal(base.sheet.busbars.lines.length, 1);
  const variants = {
    'two title rows': { addRows: 2 },
    'renamed headings': { rename: { 'Item Description': 'Description', LP: 'List Price', 'Dis%': 'Disc %', Amount: 'Amount (Rs)', UOM: 'Unit', 'S. No.': 'Sr. No.', Total: 'Total Qty' } },
    'a column inserted after Make': { insertColBefore: 'G' },
    'all three': { addRows: 3, insertColBefore: 'G', rename: { 'Item Description': 'Particulars', LP: 'Rate', Amount: 'Net Amount' } },
  };
  for (const [what, edit] of Object.entries(variants)) {
    const p = read(edited(referenceRows(), edit));
    assert.deepEqual(p.sheet, base.sheet, `${what}: the same sheet`);
    assert.deepEqual(p.recalculated, base.recalculated, `${what}: the same prices`);
    assert.equal(p.workbook.rmCost, base.workbook.rmCost, `${what}: the workbook's own total found`);
    assert.equal(p.layout.headerRow, 1 + (edit.addRows || 0), `${what}: headings found on their row`);
    /* Messages name the person's own cells. */
    const meter = p.differences.find((d) => /PM meter/.test(d.label));
    const row = 10 + (edit.addRows || 0);
    const iCol = edit.insertColBefore ? 'J' : 'I';
    assert.equal(meter.row, row, `${what}: the row in the person's sheet`);
    assert.match(meter.reasons[0], new RegExp(`taken from row ${row + 1} \\(${iCol}${row} = SUM\\(D${row + 1}:D${row + 1}\\)\\)`), `${what}: ${meter.reasons[0]}`);
  }
});

test('a plain itemised sheet: title rows, "Rate", discounts as 30 or "30%", sections, a Grand Total — read as it stands', () => {
  for (const disc of [30, '30%']) {
    const rows = [
      ['A1', 'COSTING SHEET'], ['A2', 'Customer: test'],
      ['A4', 'S.No'], ['B4', 'Description'], ['C4', 'Make'], ['D4', 'Qty'], ['E4', 'Unit'], ['F4', 'Rate'], ['G4', 'Disc %'], ['H4', 'Amount'],
      ['A5', 'A'], ['B5', 'Incomer'],
      ['A6', 1], ['B6', 'ACB 800A'], ['C6', 'L&T'], ['D6', 1], ['E6', 'Nos'], ['F6', 245000], ['G6', disc], ['H6', 171500, 'D6*F6*(1-G6/100)'],
      ['A7', 2], ['B7', 'CT 800/5A'], ['C7', 'Kappa'], ['D7', 3], ['E7', 'Nos'], ['F7', 1450], ['G7', 10], ['H7', 3915, 'D7*F7*(1-G7/100)'],
      ['A8', 'B'], ['B8', 'Outgoings'],
      ['A9', 1], ['B9', 'MCCB 250A'], ['C9', 'L&T'], ['D9', 4], ['E9', 'Nos'], ['F9', 38500], ['G9', 32], ['H9', 104720, 'D9*F9*(1-G9/100)'],
      ['B10', 'Grand Total'], ['H10', 280135, 'SUM(H6:H9)'],
    ];
    const p = read(rows, 'Costing');
    assert.deepEqual(p.sheet.groups.map((g) => [g.title, g.lines.length]), [['Incomer', 2], ['Outgoings', 1]]);
    assert.equal(p.recalculated.rmCost, 280135);
    assert.equal(p.workbook.rmCost, 280135);
    assert.equal(p.differences.length, 0, 'every line agrees with the sheet');
    assert.deepEqual(p.sheet.groups[0].lines.map((l) => [l.description, l.make, l.uom, l.listPrice, l.discountPct]), [['ACB 800A', 'L&T', 'Nos', 245000, 30], ['CT 800/5A', 'Kappa', 'Nos', 1450, 10]]);
    assert.ok(!p.notes.some((n) => /vertical sections/.test(n)), 'no enclosure note on a sheet that has no enclosure block');
    assert.equal(p.layout.headerRow, 4);
    assert.deepEqual(Object.fromEntries(p.layout.columns.map((c) => [c.field, c.column])), { description: 'B', amount: 'H', listPrice: 'F', qty: 'D', discount: 'G', uom: 'E', make: 'C', sno: 'A' });
  }
});

test('amounts only (no rate column), no total row, amounts typed as text: priced at amount ÷ quantity, every line counted', () => {
  const rows = [
    ['A1', 'Particulars'], ['B1', 'Qty'], ['C1', 'Amount (Rs.)'],
    ['A2', 'Panel fabrication'], ['B2', 2], ['C2', '₹ 1,20,000'],
    ['A3', 'Wiring and testing'], ['B3', 1], ['C3', 35000],
  ];
  const p = read(rows, 'Sheet1');
  assert.deepEqual(p.sheet.groups[0].lines.map((l) => [l.description, l.qtyPer, l.listPrice]), [['Panel fabrication', 2, 60000], ['Wiring and testing', 1, 35000]]);
  assert.equal(p.recalculated.rmCost, 155000);
  assert.equal(p.workbook.rmCost, 155000);
  assert.ok(p.notes.some((n) => /No total row/.test(n)));
  assert.ok(p.notes.some((n) => /no rate or list-price column/.test(n)));
});

test('a price list with HSN / GST columns is not a costing sheet: skipped beside one, imported with a warning when it is all there is', () => {
  const pi = sheetOf([
    ['B3', 'Sr. No'], ['C3', 'Particulars of Product / Services'], ['D3', 'HSN / SAC'], ['E3', 'Qty'], ['F3', 'U.O.M'], ['G3', 'Unit Rate'], ['H3', 'Discount %'], ['I3', 'Taxable Value'], ['J3', 'IGST%'], ['K3', 'IGST'], ['L3', 'Total Value'],
    ['B4', 1], ['C4', '11kV VCB panel'], ['E4', 2], ['F4', 'Nos'], ['G4', 300000], ['H4', 0.1], ['I4', 540000, 'G4*E4*(1-H4)'], ['J4', 0.18], ['K4', 97200, 'J4*I4'], ['L4', 637200, 'I4+K4'],
    ['B5', 'Total'], ['I5', 540000, 'SUM(I4:I4)'], ['L5', 637200, 'SUM(L4:L4)'],
  ], 'A1:L5');
  const cost = sheetOf([['A1', 'Description'], ['B1', 'Qty'], ['C1', 'Rate'], ['D1', 'Amount'], ['A2', 'Busbar'], ['B2', 1], ['C2', 5000], ['D2', 5000, 'B2*C2']], 'A1:D2');
  const both = readCostWorkbook(book([['PI', pi], ['Costing', cost]]), 'x.xlsx');
  assert.deepEqual(both.panels.map((p) => p.sheetName), ['Costing']);
  assert.match(both.skipped.find((s) => s.sheet === 'PI').reason, /price list or invoice/);
  const alone = readCostWorkbook(book([['PI', pi]]), 'x.xlsx');
  assert.equal(alone.priceSheetsOnly, true);
  const p = alone.panels[0];
  assert.equal(p.recalculated.rmCost, 540000, 'the taxable value, not the total with GST');
  assert.match(p.notes[0], /HSN \/ GST columns/);
});

test('the summary sheet is told apart by what it points at, whatever its columns are called', () => {
  const panel = sheetOf([['A1', 'Description'], ['B1', 'Qty'], ['C1', 'LP'], ['D1', 'Amount'], ['A2', 'ACB'], ['B2', 1], ['C2', 100000], ['D2', 100000, 'B2*C2'], ['C3', 'Total'], ['D3', 100000, 'SUM(D2:D2)']], 'A1:D3');
  const summary = sheetOf([
    ['B2', 'Description'], ['C2', 'Qty'], ['D2', 'Rate Each'], ['E2', 'RM Cost'], ['F2', 'Days'], ['G2', 'Per Day Labour'], ['H2', 'Margin'],
    ['B3', 'PANEL ONE'], ['C3', 1], ['D3', 115500, 'ROUNDUP((E3+F3*G3)*(1+H3),-2)'], ['E3', 100000, "'P1'!D3"], ['F3', 1], ['G3', 5000], ['H3', 0.1],
  ], 'A1:H3');
  const out = readCostWorkbook(book([['Summary', summary], ['P1', panel]]), 'x.xlsx');
  assert.deepEqual(out.panels.map((p) => p.sheetName), ['P1']);
  const p = out.panels[0];
  assert.equal(p.title, 'PANEL ONE');
  assert.deepEqual(p.sheet.labour, { days: 1, ratePerDay: 5000 });
  assert.deepEqual(p.pricing, { quantity: 1, markupPct: 10, roundTo: 100 });
  assert.equal(p.recalculated.unitPrice, 115500);
  assert.match(out.skipped[0].reason, /summary/);
});

test('a workbook with no costing table is refused, and the message says what each sheet has', () => {
  const buf = book([['Notes', XLSX.utils.aoa_to_sheet([['Prices valid 30 days']])], ['Items', XLSX.utils.aoa_to_sheet([['Name', 'Qty'], ['x', 1]])]]);
  assert.throws(() => readCostWorkbook(buf, 'x.xlsx'), (err) => {
    assert.match(err.message, /No panel costing sheet was found/);
    assert.match(err.message, /“Notes”: no row in the first 40/);
    assert.match(err.message, /“Items”: row 1 has Qty \(B1\) but no description column/);
    return true;
  });
});

test('formulas are re-pointed the way Excel does it; other sheets, text and function names untouched', () => {
  const col = (c) => (c >= 6 ? c + 1 : c); // a column inserted before G
  assert.equal(translateFormula('J3*I3*(1-K3)', col, 2), 'K1*J1*(1-L1)');
  assert.equal(translateFormula('SUM($AC$5:XFD5)+5*V5', col, 3), 'SUM($AD$2:XFD2)+5*W2');
  assert.equal(translateFormula("'MAIN LT PANEL '!L155+Summary!A1", col, 3), "'MAIN LT PANEL '!L155+Summary!A1");
  assert.equal(translateFormula('IF(M6="Aluminium A1",LOG10(H6),0)', col, 3), 'IF(N3="Aluminium A1",LOG10(I3),0)');
  const ws = XLSX.utils.aoa_to_sheet([['Quotation'], [], ['Sl. No.', 'Item', 'Particulars', 'Nos.', 'List Rate', 'Less %', 'Net Amount']]);
  const a = analyseSheet({ ...ws, A4: { t: 'n', v: 1 }, C4: { t: 's', v: 'x' }, D4: { t: 'n', v: 1 }, E4: { t: 'n', v: 2 }, G4: { t: 'n', v: 2 }, '!ref': 'A1:G4' });
  assert.equal(a.headerRow, 3);
  assert.deepEqual(Object.fromEntries(a.columns.map((c) => [c.field, c.column])), { description: 'C', amount: 'G', listPrice: 'E', qty: 'D', discount: 'F', sno: 'A', itemKey: 'B' });
});
