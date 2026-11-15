import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import XLSX from 'xlsx';
import { normalizeSheet, computeSheet, sectionSheetKg, sectionBaseKg, roundUp, amountInWordsIN, busbarLength } from '../../src/services/costSheet/engine.js';
import { readCostWorkbook, parseLengthFormula, parseSectionFormula } from '../../src/services/costSheet/importWorkbook.js';
import { computeSheetVersion, computeManual } from '../../src/services/costingRequests.js';
import { amountInWords } from '../../src/services/pdf/documentPdf.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('the screen and the server compute with the same engine, byte for byte', () => {
  const server = fs.readFileSync(path.join(here, '../../src/services/costSheet/engine.js'), 'utf8');
  const screen = fs.readFileSync(path.join(here, '../../../frontend/src/lib/costSheetEngine.js'), 'utf8');
  assert.equal(screen, server, 'frontend/src/lib/costSheetEngine.js must be a copy of backend/src/services/costSheet/engine.js');
});

/* The costing workbook's MAIN LT PANEL geometry, with the kg Excel calculated (cached values). */
const MAIN_LT = {
  height: 2100, depth: 1200,
  sections: [
    [700, 3, 300, 2, false, 255, 5], [700, 3, 300, 1, true, 247, 5], [550, 6, 300, 0.35, true, 250, 5], [300, 2, 0, 0.35, true, 156, 4],
    [550, 6, 300, 0.35, true, 250, 5], [450, 7, 300, 0.35, true, 241, 5], [300, 2, 0, 0.35, true, 156, 4], [450, 7, 300, 0.35, true, 241, 5],
    [450, 7, 300, 0.35, true, 241, 5], [300, 2, 0, 0.35, true, 156, 4], [450, 7, 300, 1.35, false, 249, 5], [700, 3, 300, 0.35, true, 221, 5],
    [300, 2, 0, 0.35, true, 156, 4], [900, 2, 300, 1.35, false, 230, 6],
  ],
};
const ATS = { height: 1800, depth: 650, sections: [[550, 3, 300, 2, false, 122, 3], [300, 1, 300, 1, true, 86, 3], [500, 6, 300, 0.35, true, 127, 3]] };
const enclosureOf = (p) => normalizeSheet({
  enclosure: { height: p.height, depth: p.depth, baseWidth: 155, sections: p.sections.map(([width, modules, glandDepth, sideFactor, sectionPartition]) => ({ width, modules, glandDepth, sideFactor, sectionPartition })) },
}).enclosure;

test('enclosure sheet steel and base frame per section: exactly the kg the costing workbook gives (17 sections, two panels)', () => {
  for (const p of [MAIN_LT, ATS]) {
    const enc = enclosureOf(p);
    enc.sections.forEach((s, i) => {
      assert.equal(sectionSheetKg(enc, s), p.sections[i][5], `sheet kg, section ${i + 1}`);
      assert.equal(sectionBaseKg(enc, s), p.sections[i][6], `base kg, section ${i + 1}`);
    });
  }
  const total = computeSheet(normalizeSheet({ enclosure: { ...enclosureOf(MAIN_LT) } }), {});
  assert.equal(total.enclosure.sheetKg, 3049);
  assert.equal(total.enclosure.baseKg, 67);
  assert.equal(total.enclosure.amount, (3049 + 67) * 160, '₹160/kg sheet and base frame');
});

test('busbars: length from the sections the bar runs through + a multiple of the height; price per set rounded up to the rupee', () => {
  const sheet = normalizeSheet({
    enclosure: enclosureOf(MAIN_LT),
    busbars: { lines: [
      /* =SUM(AC2:AN2)+5*V2 — the first 12 of 14 sections */
      { label: 'Main busbar (phase)', material: 'AL', phases: 3, runs: 2, width: 100, thickness: 10, span: ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11', 'S12'], heightMultiple: 5, qty: 1 },
      { label: 'Earth', material: 'AL', phases: 1, runs: 1, width: 50, thickness: 10, spanAll: true, extraMm: 200, qty: 1 },
      { label: '200A feeder', material: 'AL', phases: 4, runs: 1, width: 20, thickness: 10, extraMm: 1000, qty: 21 },
      { label: '1000A feeder', material: 'AL', phases: 3, runs: 2, width: 60, thickness: 10, heightMultiple: 2, qty: 1 },
      { label: 'Copper bar', material: 'CU', phases: 3, runs: 1, width: 25, thickness: 5, extraMm: 1000, qty: 2, discountPct: 10 },
    ] },
  });
  const r = computeSheet(sheet, {});
  assert.deepEqual(r.busbars.lines.map((b) => b.lengthMm), [16400, 7300, 1000, 4200, 1000]);
  assert.deepEqual(r.busbars.lines.map((b) => b.unitPrice), [137760, 5110, 1120, 21168, Math.ceil(8.9 * 1500 * 3 * 25 * 5 * 1000 / 1e6)], 'the workbook J column');
  assert.equal(r.busbars.lines[2].amount, 23520, '21 sets × ₹1,120');
  assert.equal(r.busbars.lines[4].amount, Math.round(5007 * 2 * 0.9 * 100) / 100, 'discount applies to the sets');
  assert.equal(r.busbars.lines[0].spanned, 12, 'the screen says "12 of 14 sections"');
  assert.equal(busbarLength(sheet.busbars.lines[1], sheet.enclosure), 7300);
});

test('item lines: quantity per unit × the group count (× sections when per section) — never another row\'s quantity', () => {
  const sheet = normalizeSheet({
    enclosure: enclosureOf(ATS),
    groups: [
      { title: '18 × 100 A feeders', count: 18, lines: [
        { description: 'MCCB 100A', catalogueNo: 'CM92005', qtyPer: 1, listPrice: 36900, discountPct: 40 },
        { description: 'Phase barriers', qtyPer: 2, listPrice: 0 },
      ] },
      { title: 'Incomer', count: 1, lines: [{ description: 'MCCB 100A', catalogueNo: 'cm92005', qtyPer: 1, listPrice: 36900, discountPct: 0 }] },
      { title: 'Accessories', count: 1, lines: [
        { description: 'General accessories', qtyPer: 1, perSection: true, listPrice: 2000 },
        { description: 'LED lamp', qtyPer: 1, perSection: true, listPrice: 150 },
        { description: 'Power socket', qtyPer: 1, listPrice: 300 },
      ] },
      { title: 'Reference list', count: 1, include: false, lines: [{ description: 'Wire', qtyPer: 50, listPrice: 25 }] },
    ],
  });
  const r = computeSheet(sheet, {});
  assert.deepEqual(r.groups[0].lines.map((l) => [l.qty, l.amount]), [[18, 398520], [36, 0]]);
  assert.deepEqual(r.groups[2].lines.map((l) => [l.qty, l.amount]), [[3, 6000], [3, 450], [1, 300]], 'per section: 3 sections');
  assert.equal(r.groups[3].amount, 1250, 'computed …');
  assert.equal(r.rmCost, r2(r.enclosure.amount + 398520 + 36900 + 6750), '… but a left-out group is not in the cost');
  const codes = r.warnings.map((w) => w.code);
  assert.ok(codes.includes('NO_PRICE'), 'a quantity without a price is reported, not silently dropped');
  const mismatch = r.warnings.find((w) => w.code === 'PRICE_MISMATCH');
  assert.match(mismatch.message, /CM92005 is priced differently/, 'same catalogue number at another net rate (case-insensitive)');
});
const r2 = (n) => Math.round(n * 100) / 100;

test('summary: RM + labour → ROUNDUP(cost × (1 + margin), -2); gain as a share of the price; total in words', () => {
  const sheet = normalizeSheet({ groups: [{ title: 'Panel', count: 1, lines: [{ description: 'Material', qtyPer: 1, listPrice: 3006926.2 }] }], labour: { days: 5, ratePerDay: 5000 } });
  const r = computeSheet(sheet, { quantity: 1, markupPct: 10, roundTo: 100 });
  assert.equal(r.unitCost, 3031926.2);
  assert.equal(r.unitPrice, 3335200, 'the workbook Summary F4');
  assert.equal(r.gain, 303273.8, 'the workbook Summary P4');
  assert.equal(r.gainPctOnPrice, 9.09, '10 % on cost is 9.09 % of the price — the workbook typed 10 %');
  assert.equal(roundUp(459888.22, 100), 459900);
  assert.equal(roundUp(459900, 100), 459900, 'an exact hundred stays');
  assert.equal(roundUp(1234.561, 0), 1234.56);
  const two = computeSheet(sheet, { quantity: 2, markupPct: 10, roundTo: 100 });
  assert.equal(two.total, 6670400);
  assert.equal(two.totalInWords, 'Indian Rupees Sixty Six Lakh Seventy Thousand Four Hundred Only');
});

test('amount in words: the same wording as the quotation PDF, crore and paise included (the workbook formula broke on both)', () => {
  for (const n of [0, 7, 19, 100, 3795100, 24479100, 1000000000, 100.5, 1919119.99, 12345678.9, 99999, 100000, 10000000]) {
    assert.equal(amountInWordsIN(n), amountInWords(n), String(n));
  }
});

test('a SHEET costing version: material and labour from the sheet, the other heads typed; one price', () => {
  const sheet = { groups: [{ title: 'A', count: 1, lines: [{ description: 'x', qtyPer: 2, listPrice: 1000 }] }], labour: { days: 1, ratePerDay: 500 } };
  const v = computeSheetVersion({ sheet, heads: [{ key: 'transport', amount: 250 }, { key: 'material', amount: 999999 }], markupPct: 10, roundTo: 100, quantity: 3 });
  assert.equal(v.heads.find((h) => h.key === 'material').amount, 2000, 'material comes from the sheet, not from what was typed');
  assert.equal(v.heads.find((h) => h.key === 'labour').amount, 500);
  assert.equal(v.unitCost, 2750);
  assert.equal(v.unitPrice, 3100, '2,750 × 1.10 = 3,025 → rounded up to 3,100');
  assert.equal(v.minimumPrice, 2750, 'the floor defaults to cost');
  assert.equal(v.sheetSummary.total, 9300, '3 units');
  assert.throws(() => computeSheetVersion({ sheet: { groups: [] }, markupPct: 10 }), /comes to zero/);
  assert.throws(() => computeSheetVersion({ sheet, markupPct: -5 }), /Markup must be between 0 and 1000/, 'a price below cost is not sent');
  assert.equal(computeManual({ heads: [{ key: 'material', amount: 1001 }], markupPct: 10 }).unitPrice, 1101.1, 'by hand: no rounding unless asked');
  assert.equal(computeManual({ heads: [{ key: 'material', amount: 1001 }], markupPct: 10, roundTo: 10 }).unitPrice, 1110);
  assert.throws(() => computeManual({ heads: [{ key: 'material', amount: 1 }], roundTo: 7 }), /Round the price/);
});

test('reading formulas: busbar lengths and section shapes', () => {
  assert.deepEqual(parseLengthFormula('SUM(AC2:AE2)+5*V2'), { cols: ['AC', 'AD', 'AE'], heightMultiple: 5, extraMm: 0, ref: null, ok: true });
  assert.deepEqual(parseLengthFormula('SUM(AD2)+5*$V$2').cols, ['AD']);
  assert.equal(parseLengthFormula('2*V2').heightMultiple, 2);
  assert.equal(parseLengthFormula('V6').ref, 'V6');
  assert.equal(parseLengthFormula('SUM(AC2:AP2)+200').extraMm, 200);
  assert.equal(parseLengthFormula('MAX(A1,B1)').ok, false);
  const f = 'ROUNDUP((((2*AM2+1.35*$V$2)*$W$2*$V$3)+((2+$Z$2)*$V$2*$W$2*$W$3)+(AM2*$V$2*$AB$3*$X$3)+(AM2*$W$2*(AM1-1)*($AB$3+1)/$AB$3*$Y$3)+((AM2-100)*AM5*$Z$3))*0.00000786,0)';
  assert.deepEqual(parseSectionFormula(f, 5), { sideFactor: 1.35, sectionPartition: false, parsed: true });
  const g = 'ROUNDUP((((2*AE2+0.35*$V$2)*$W$2*$V$3)+((2+$Z$2)*$V$2*$W$2*$W$3)+(AE2*$V$2*$AB$3*$X$3)+((AE2*$W$2*(AE1-1)*($AB$3+1)/$AB$3+$V$2*$W$2)*$Y$3)+((AE2-100)*AE5*$Z$3))*0.00000786,0)';
  assert.deepEqual(parseSectionFormula(g, 2), { sideFactor: 0.35, sectionPartition: true, parsed: true });
});

/* A small workbook in the costing department's layout (synthetic — no customer data). */
function fixtureWorkbook() {
  const ws = {};
  const put = (a, v, f) => { ws[a] = typeof v === 'number' ? { t: 'n', v } : v && typeof v === 'object' ? v : { t: 's', v: String(v ?? '') }; if (f) ws[a].f = f; };
  ['S. No.', 'Item', 'Item Description', 'Qty', 'UOM', 'Make'].forEach((h, i) => put(`${'ABCDEF'[i]}1`, h));
  put('H1', 'Catalogue No.'); put('I1', 'Total'); put('J1', 'LP'); put('K1', 'Dis%'); put('L1', 'Amount');
  put('V1', 'H'); put('W1', 'W'); put('X1', 'B'); put('AC1', 3); put('AD1', 1);
  put('A2', 'A'); put('B2', 'Enclosure'); put('V2', 1800); put('W2', 650); put('X2', 155, '75+40+40'); put('Y2', 0); put('Z2', 0); put('AC2', 550); put('AD2', 300);
  const sec1 = 'ROUNDUP((((2*AC2+2*$V$2)*$W$2*$V$3)+((2+$Z$2)*$V$2*$W$2*$W$3)+(AC2*$V$2*$AB$3*$X$3)+(AC2*$W$2*(AC1-1)*($AB$3+1)/$AB$3*$Y$3)+((AC2-100)*AC5*$Z$3))*0.00000786,0)';
  const sec2 = 'ROUNDUP((((2*AD2+1*$V$2)*$W$2*$V$3)+((2+$Z$2)*$V$2*$W$2*$W$3)+(AD2*$V$2*$AB$3*$X$3)+((AD2*$W$2*(AD1-1)*($AB$3+1)/$AB$3+$V$2*$W$2)*$Y$3)+((AD2-100)*AD5*$Z$3))*0.00000786,0)';
  put('A3', 1); put('B3', 'Enclosure'); put('C3', 'IP42 modular panel'); put('D3', 1); put('F3', 'NEMR'); put('I3', 208, 'SUM(AC3:XFD3)'); put('J3', 160); put('K3', 0); put('L3', 33280, 'J3*I3*(1-K3)');
  put('V3', 2); put('W3', 2); put('X3', 2); put('Y3', 1.6); put('Z3', 3); put('AB3', 1); put('AC3', 122, sec1); put('AD3', 86, sec2);
  put('I4', 6, 'SUM(AC4:XFD4)'); put('J4', 160); put('K4', 0); put('L4', 960, 'J4*I4*(1-K4)'); put('AC4', 3, 'ROUNDUP((2*(AC2+$W$2+$Y$2)*$X$2)*0.00000787,0)'); put('AD4', 3, 'ROUNDUP((2*(AD2+$W$2+$Y$2)*$X$2)*0.00000787,0)');
  put('A5', 'B'); put('C5', 'Busbar'); put('AC5', 300); put('AD5', 300);
  const bar = (r) => `ROUNDUP(IF(M${r}="Aluminium",2.8*$Y$6,8.9*$Y$7)*N${r}*P${r}*R${r}*T${r}*V${r}/1000000,0)`;
  put('A6', 1); put('B6', 'Busbar'); put('C6', 'Main Busbar (Phase): 1Run of 40x10 Aluminium Busbar.', '"Main Busbar (Phase): "&P6&"Run of "&R6&"x"&T6&" "&M6&" Busbar."'); put('D6', 1); put('I6', 1, 'SUM(D6:D6)');
  put('J6', 15624, bar(6)); put('K6', 0); put('L6', 15624, 'J6*I6*(1-K6)'); put('M6', 'Aluminium'); put('N6', 3); put('P6', 1); put('R6', 40); put('T6', 10); put('V6', 9300, 'SUM(AD2)+5*V2'); put('Y6', 500); put('Y7', 1500);
  put('A7', 2); put('B7', 'Busbar'); put('C7', 'Main Busbar (Neutral)'); put('D7', 1); put('I7', 1, 'SUM(D7:D7)'); put('J7', 3125, bar(7)); put('K7', 0); put('L7', 3125, 'J7*I7*(1-K7)');
  put('M7', 'Aluminium'); put('N7', 1); put('P7', 1); put('R7', 40); put('T7', 6); put('V7', 9300, 'V6');
  put('A9', 'C'); put('B9', 'TRF'); put('C9', 'Incomer'); put('D9', 2);
  put('A10', 1); put('B10', 'ACB'); put('C10', 'ACB 2000A'); put('D10', 2, '1*D9'); put('E10', 'Nos'); put('H10', 'SL96076'); put('I10', 2, 'SUM(D10:D10)'); put('J10', 100000); put('K10', 0.5); put('L10', 100000, 'J10*I10*(1-K10)');
  put('A11', 2); put('B11', 'Meter'); put('C11', 'PM meter'); put('D11', 2); put('H11', 'PM8000'); put('I11', 2, 'SUM(D11:D11)'); put('J11', 108000); put('K11', 0.4); put('L11', 129600, 'J11*I11*(1-K11)');
  put('A12', 3); put('B12', 'Meter'); put('C12', 'PM meter (DG)'); put('D12', 1); put('H12', 'PM8000'); put('I12', 1, 'SUM(D12:D12)'); put('J12', 108000); put('K12', 0); put('L12', 108000, 'J12*I12*(1-K12)');
  put('A13', 'S'); put('C13', 'Accessories'); put('D13', 1);
  put('A14', 1); put('C14', 'General accessories'); put('D14', 1); put('I14', 2, 'COUNT(AC2:AD2)'); put('J14', 2000); put('K14', 0); put('L14', 4000, 'J14*I14*(1-K14)');
  put('A15', 2); put('C15', 'LED lamp'); put('D15', 2); put('I15', 1, 'SUM(D16:D16)'); put('J15', 150); put('K15', 0); put('L15', 150, 'J15*I15*(1-K15)');
  put('A16', 3); put('C16', 'Power socket'); put('D16', 1); put('I16', 5, 'SUM(D17:D17)'); put('J16', 300); put('K16', 0); put('L16', 1500, 'J16*I16*(1-K16)');
  put('A17', 4); put('B17', 'NL'); put('C17', 'Brass neutral link'); put('D17', 5); put('E17', 'Nos');
  const total = 33280 + 960 + 15624 + 3125 + 100000 + 129600 + 108000 + 4000 + 150 + 1500;
  put('K18', 'Total'); put('L18', total, 'SUM(L3:L17)');
  put('C20', 'CRCA sheet'); put('D20', { t: 'e', v: 0x17, w: '#REF!' }, '9*#REF!'); put('I20', 50, 'SUM(D21:D21)'); put('J20', 700); put('K20', 0); put('L20', 35000, 'J20*I20*(1-K20)');
  put('C21', 'Wire'); put('D21', 50); put('I21', 50, 'SUM(D21:D21)'); put('J21', 25); put('K21', 0); put('L21', 1250, 'J21*I21*(1-K21)');
  ws['!ref'] = 'A1:AD21';
  const sum = {};
  const sput = (a, v, f) => { sum[a] = typeof v === 'number' ? { t: 'n', v } : { t: 's', v }; if (f) sum[a].f = f; };
  sput('C3', 'Description'); sput('C4', 'PANEL ONE'); sput('D4', 1); sput('E4', 'Unit'); sput('K4', 2); sput('L4', 5000); sput('M4', 10000, 'K4*L4'); sput('N4', 0.1); sput('O4', 0.1);
  const unit = Math.ceil(((total + 10000) * 1.1) / 100) * 100;
  sput('F4', unit, 'ROUNDUP((J4+M4)*(1+N4),-2)'); sput('G4', unit, 'D4*F4'); sput('J4', total, "'PANEL 1 '!L18"); sput('P4', unit - (total + 10000), 'G4-(J4+M4)*D4');
  sum['!ref'] = 'A1:P4';
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sum, 'Summary');
  XLSX.utils.book_append_sheet(wb, ws, 'PANEL 1 ');
  return { buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), total, unit };
}

test('importing a costing workbook: inputs read, the panel recalculated, every difference from the workbook explained', () => {
  const { buffer, total, unit } = fixtureWorkbook();
  const out = readCostWorkbook(buffer, 'fixture.xlsx');
  assert.deepEqual(out.sheetsSkipped, ['Summary']);
  assert.equal(out.panels.length, 1);
  const p = out.panels[0];
  assert.equal(p.title, 'PANEL ONE');
  assert.deepEqual(p.pricing, { quantity: 1, markupPct: 10, roundTo: 100 });
  assert.deepEqual(p.sheet.labour, { days: 2, ratePerDay: 5000 });
  assert.deepEqual(p.sheet.enclosure.sections.map((s) => [s.width, s.modules, s.glandDepth, s.sideFactor, s.sectionPartition]), [[550, 3, 300, 2, false], [300, 1, 300, 1, true]]);
  const bars = p.sheet.busbars.lines;
  assert.deepEqual(bars.map((b) => [b.label, b.span, b.heightMultiple, b.spanAll]), [['Main Busbar (Phase)', ['S2'], 5, false], ['Main Busbar (Neutral)', ['S2'], 5, false]], '=V6 copies the phase bar\'s length rule');
  const incomer = p.sheet.groups.find((g) => g.title.startsWith('Incomer'));
  assert.equal(incomer.count, 2);
  assert.deepEqual(incomer.lines.map((l) => l.qtyPer), [1, 1, 0.5], 'per incomer: 2 ACBs for 2 incomers is 1 each');
  const below = p.sheet.groups.find((g) => !g.include);
  assert.ok(below, 'the list below the total is kept, not counted — as in the workbook');

  assert.equal(p.workbook.rmCost, total);
  /* LED lamps: 2 not 1 (+150); socket: 1 not 5 (−1,200). Enclosure and busbars agree to the rupee. */
  assert.equal(p.recalculated.rmCost, total + 150 - 1200);
  const rows = Object.fromEntries(p.differences.map((d) => [d.row, d]));
  assert.equal(rows[15].change, 150);
  assert.match(rows[15].reasons[0], /taken from row 16/);
  assert.equal(rows[16].change, -1200);
  assert.match(rows[17].reasons.join(' '), /no price or amount/, 'the neutral link with a quantity and no price');
  assert.ok(!rows[3] && !rows[4] && !rows[6] && !rows[7], 'the enclosure and busbars match the workbook exactly');
  assert.equal(p.workbook.unitPrice, unit);
  assert.equal(p.recalculated.unitPrice, Math.ceil(((total - 1050 + 10000) * 1.1) / 100) * 100);
  const codes = p.recalculated.warnings.map((w) => w.code);
  assert.ok(codes.includes('PRICE_MISMATCH'), 'PM8000 at 40 % off in one place and 0 % in another');
  assert.ok(codes.includes('NO_PRICE'));
  assert.ok(p.differences.some((d) => d.reasons.some((x) => /#REF!/.test(x))), 'the #REF! below the total is reported');
});

test('a workbook that is not a costing sheet is refused with a reason', () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Name', 'Qty'], ['x', 1]]), 'Sheet1');
  assert.throws(() => readCostWorkbook(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), 'x.xlsx'), /No panel costing sheet/);
  assert.throws(() => readCostWorkbook(Buffer.from('not a workbook'), 'x.xlsx'), /./);
});

test('a sheet is normalised: numbers parsed, keys unique, limits enforced, unknown section keys dropped from a span', () => {
  const s = normalizeSheet({
    enclosure: { height: '2,100', depth: '800', sections: [{ key: 'A', width: '600' }, { key: 'A', width: 400 }] },
    busbars: { lines: [{ label: 'x', span: ['A', 'nope'], material: 'copper' }] },
    groups: [{ title: '  Feeders  ', count: '3', lines: [{ description: 'y', qtyPer: '2', listPrice: '1,000', discountPct: 150, item: 'not-an-id' }] }],
  });
  assert.equal(s.enclosure.height, 2100);
  assert.deepEqual(s.enclosure.sections.map((x) => x.key), ['A', 'A_2']);
  assert.deepEqual(s.busbars.lines[0].span, ['A']);
  assert.equal(s.busbars.lines[0].material, 'CU');
  assert.equal(s.groups[0].title, 'Feeders');
  assert.equal(s.groups[0].lines[0].listPrice, 1000);
  assert.equal(s.groups[0].lines[0].discountPct, 100, 'a discount is at most 100 %');
  assert.equal(s.groups[0].lines[0].item, null);
  assert.throws(() => normalizeSheet({ enclosure: { sections: Array.from({ length: 61 }, () => ({ width: 1 })) } }), /at most 60/);
});
