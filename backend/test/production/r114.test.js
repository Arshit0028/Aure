import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readPanelBoq, readPanelSheet, panelTitle, panelType, nameScore, materialKey, numOf, panelToSheet } from '../../src/services/panelBoq.js';
import { sheetComponents, unitCode, isConfirmed, itemNameFor } from '../../src/services/panelOrders.js';
import { normalizeSheet } from '../../src/services/costSheet/engine.js';

/* Round 114 — reading an HT / LT panel BOQ workbook (a sheet per panel + a panel schedule) and
   turning a panel's sheet into the components of one panel. Synthetic workbooks, the same layout
   as the orders received. */
const XLSX = createRequire(import.meta.url)('xlsx');
const book = (sheets) => {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const HEAD = ['Sr.NO.', 'Item Description', 'Make', 'CAT NO', 'QTY', 'UNIT'];
const pcc = (n) => [
  [`BOQ : PCC PANEL-${n}.`], HEAD,
  ['A', 'INCOMER FEEDER: X-MER-1', '', '', 1, 'SET'],
  [1, '4000A, 65kA FP EDO ACB', 'SIEMENS/SCHNEIDER', '', 1, 'NO'],
  [2, '6A, 10kA 1P MCB - Control', 'SIEMENS/SCHNEIDER', '', 4, 'NO'],
  [],
  ['D', 'OUTGOING FEEDERS :', '', '', '', ''],
  ['D1-D3', '630A TP MCCB = 3NOS', '', '', 3, 'SET'],
  [1, '630Amp, 50kA 3P MCCB', 'SIEMENS/SCHNEIDER', '', 3, 'NO'],
  [2, '6A, 10kA 1P MCB - Control', 'SIEMENS/SCHNEIDER', '', 6, 'Nos'],
  [3, 'General accessories', 'REPUTED', '', 'AS REQ', ''],
];
const apfc = [
  ['BOQ : 250kvar APFC PANEL (QTY-12NOS).'], ['S.no', 'Description', 'Make', 'CAT NO', 'Qty', 'UNIT'],
  ['A', 'Incomer Feeder :', '', '', '', ''],
  [1, '630Amp, 50kA 3P MCCB', 'SIEMENS/SCHNEIDER', '', 1, 'NO'],
  ['B', '50kVAr Capacitor Bank Feeder :', "QTY=04 NO'S", '200KVAR', '', ''],
  [1, 'LV Capacitor 33.1 kVar 525V', 'LK/SCH', '', 8, 'NO'],
];
const schedule = [['PANELS QTY'], ['Sr. No.', 'DESCRIPTION', 'QTY.'], [1, 'MAIN PCC PANEL-1.', 1], [2, 'MAIN PCC PANEL-12.', 1], [3, 'APFC PANEL 250kVAR', 12], [4, 'SPARE SWITCHGEARS', 1], ['', 'TOTAL QTY', 15]];
const spares = [['Mandatory Spares LIST'], ['Sl.', 'Item', 'Unit', 'Quantity'], [1, 'ACB of the largest frame used', 'No.', 1]];

test('panel title and type: "(QTY-12NOS)" taken out, the type from the name', () => {
  assert.deepEqual(panelTitle('BOQ : 250kvar APFC PANEL (QTY-12NOS).'), { name: '250kvar APFC PANEL', qty: 12 });
  assert.deepEqual(panelTitle('BOQ : PCC PANEL-1.'), { name: 'PCC PANEL-1', qty: null });
  assert.equal(panelType('PCC PANEL-1'), 'PCC panel');
  assert.equal(panelType('750kvar CAPACITOR PANEL'), 'APFC panel');
  assert.equal(panelType('UPS SDB PANEL-12.1 TO 12.7'), 'UPS SDB');
  assert.equal(panelType('UPS PSDB-2'), 'UPS SDB');
  assert.equal(panelType('UPS DB PANEL-3'), 'UPS DB');
  assert.equal(panelType('UPS PDB-1'), 'UPS PDB');
  assert.equal(panelType('LDB- 1 TO 3'), 'LDB');
  assert.equal(panelType('UTILITY PDB'), 'PDB');
});

test('schedule names ↔ sheets: exact first, ratings count, PANEL-1 is not PANEL-12', () => {
  assert.equal(nameScore('MAIN PCC PANEL-1.', 'PCC PANEL-1'), 1);
  assert.ok(nameScore('MAIN PCC PANEL-12.', 'PCC PANEL-1') < 0.6);
  assert.ok(nameScore('APFC PANEL 750kVAR', '750kvar CAPACITOR PANEL') > nameScore('APFC PANEL 750kVAR', '350kvar APFC PANEL (FOR UTILITY PDB PANEL)'));
  assert.equal(nameScore('UPS SDB-12.1 TO 12.7', 'UPS SDB PANEL-12.1 TO 12.7'), 1);
  assert.equal(nameScore('UTILITY-LDB', 'UTILITY LDB'), 1);
});

test('a panel sheet: feeders with their sets, components for one panel, notes set aside', () => {
  const p = readPanelSheet(XLSX.read(book([['PCC-1', pcc(1)]])).Sheets['PCC-1'], 'PCC-1');
  assert.equal(p.name, 'PCC PANEL-1');
  assert.deepEqual(p.sections.map((s) => [s.code, s.sets]), [['A', 1], ['D', null], ['D1-D3', 3]]);
  assert.equal(p.lines.length, 4);
  assert.deepEqual(p.lines.map((l) => l.section), ['A', 'A', 'D1-D3', 'D1-D3']);
  assert.equal(p.skipped.length, 1);
  assert.match(p.skipped[0].reason, /AS REQ/);
  const a = readPanelSheet(XLSX.read(book([['APFC', apfc]])).Sheets.APFC, 'APFC');
  assert.equal(a.titleQty, 12);
  assert.equal(a.sections[1].sets, 4, 'QTY=04 NO\'S in the make column');
  assert.equal(a.sections[1].note, '200KVAR');
});

test('the workbook: schedule quantities, the spares list kept apart, a sheet off the schedule named', () => {
  const out = readPanelBoq(book([['PCC-1', pcc(1)], ['PCC-12', pcc(12)], ['APFC', apfc], ['PCC-99', pcc(99)], ['SPARE', spares], ['Tech', schedule]]), 'order.xlsx');
  assert.equal(out.panels.length, 4);
  const q = Object.fromEntries(out.panels.map((p) => [p.sheet, [p.quantity, p.quantitySource]]));
  assert.deepEqual(q['PCC-1'], [1, 'SCHEDULE']);
  assert.deepEqual(q['PCC-12'], [1, 'SCHEDULE']);
  assert.deepEqual(q.APFC, [12, 'SCHEDULE']);
  assert.deepEqual(q['PCC-99'], [1, 'DEFAULT']);
  assert.equal(out.spares.length, 1);
  assert.equal(out.summary.units, 15);
  assert.ok(out.warnings.some((w) => /PCC PANEL-99.*not on the panel schedule/.test(w.message)));
  assert.ok(out.warnings.some((w) => /SPARE SWITCHGEARS.*spares list/.test(w.message)));
  assert.equal(out.summary.materials, 4);
});

test('no panel sheet: a plain message', () => {
  assert.throws(() => readPanelBoq(book([['Tech', schedule]]), 'x.xlsx'), /No panel BOQ sheet/);
});

test('a panel as its cost sheet, and back to the components of one panel', () => {
  const p = readPanelSheet(XLSX.read(book([['PCC-1', pcc(1)]])).Sheets['PCC-1'], 'PCC-1');
  const sheet = normalizeSheet(panelToSheet(p));
  assert.equal(sheet.groups.length, 2);
  assert.equal(sheet.groups[1].note, '3 set(s)');
  const comps = sheetComponents(sheet);
  const mcb = comps.filter((c) => c.key === materialKey('6A, 10kA 1P MCB - Control', 'SIEMENS/SCHNEIDER'));
  assert.equal(mcb.reduce((t, c) => t + c.qty, 0), 10, '4 + 6 over the two feeders');
  /* A quotation sheet with a per-set quantity: × the group's count. */
  const q = sheetComponents({ groups: [{ code: 'B', count: 3, lines: [{ description: 'MCB', make: 'X', qtyPer: 2 }] }] });
  assert.equal(q[0].qty, 6);
});

test('units and numbers as BOQs write them', () => {
  assert.equal(unitCode('NO'), 'NOS'); assert.equal(unitCode('Nos'), 'NOS'); assert.equal(unitCode('Set'), 'SET');
  assert.equal(unitCode('Mtr'), 'MTR'); assert.equal(unitCode('???'), null);
  assert.equal(numOf('1,250'), 1250); assert.equal(numOf('2 nos'), 2); assert.equal(numOf('AS REQ'), null);
  assert.equal(materialKey('6A, 10kA 1P MCB - Control ', 'SIEMENS/SCHNEIDER'), materialKey('6a 10ka 1p mcb control', 'siemens schneider'));
});

test('confirmed: the same signals as the floor gate', () => {
  assert.equal(isConfirmed({ status: 'DRAFT' }), false);
  assert.equal(isConfirmed({ status: 'DRAFT', confirmedAt: new Date() }), true);
  assert.equal(isConfirmed({ status: 'CANCELLED', confirmedAt: new Date() }), false);
});

test('a feeder heading that contradicts its own set count is named; its components are taken as written', () => {
  const sheet = [['BOQ : UPS SDB-3.'], ['Sr.NO.', 'Item Description', 'Make', 'CAT NO', 'QTY', 'UNIT'],
    ['A', 'INCOMER FEEDER:', '', '', 1, 'SET'], [1, '250Amp 4P MCCB', 'SIEMENS', '', 1, 'Nos'],
    ['B1-B14', 'MCCB-32A TP = 10 NOS FOR LOADS', '', '', 14, 'SET'], [1, '32Amp 3P MCCB', 'SIEMENS', '', 14, 'Nos'], [2, 'Extended Rotary Handle', 'SIEMENS', '', 14, 'Nos'],
    ['B15-B17', '16A TP MCB = 3NOS', '', '', 3, 'SET'], [1, '16A TP MCB', 'SIEMENS', '', 3, 'Nos']];
  const out = readPanelBoq(book([['UPS SDB-3', sheet]]), 'x.xlsx');
  const feeder = out.warnings.filter((w) => w.kind === 'FEEDER');
  assert.equal(feeder.length, 1, 'only B1-B14 (B15-B17 agrees)');
  assert.match(feeder[0].message, /B1-B14.*says 10 NOS.*14 set\(s\).*components are for 14/);
  const p = out.panels[0];
  assert.equal(p.lines.find((l) => l.description === '32Amp 3P MCCB').qty, 14, 'the component row is taken as written');
});

test('the Store Master name of a panel component: description and make, the same whether created or imported', () => {
  assert.equal(itemNameFor('6A, 10kA 1P MCB - Control ', 'SIEMENS/SCHNEIDER'), '6A, 10kA 1P MCB - Control (SIEMENS/SCHNEIDER)');
  assert.equal(itemNameFor('1250A, 50kA FP EDO ACB with MP Release (LSI)  Protection', ' SIEMENS/SCHNEIDER '), '1250A, 50kA FP EDO ACB with MP Release (LSI) Protection (SIEMENS/SCHNEIDER)');
  assert.equal(itemNameFor('Brass Neutral Link', 'Reputed'), 'Brass Neutral Link', 'a make that names no maker is left out');
  assert.equal(itemNameFor('VACANT SPACE FOR GOVT APPROVED ENERGY METER', 'GOVT APPROVED'), 'VACANT SPACE FOR GOVT APPROVED ENERGY METER');
  assert.equal(itemNameFor('Fan', ''), 'Fan');
});
