import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPanelPricing, panelFigures, cleanCover, redactPanelsFor, FORMATS } from '../../src/services/quotationPanels.js';
import { resolveSelection, REQUIRED } from '../../src/services/quotationPages.js';
import { bomSections } from '../../src/services/pdf/panelQuotation.js';
import { normalizeSheet, computeSheet } from '../../src/services/costSheet/engine.js';
import { copyCommercials } from '../../src/services/salesTotals.js';
import { hasSalesPermission } from '../../src/config/salesPermissions.js';

/*
 * Round 100: an HT / LT panel line is priced with the costing workbook's formulas.
 *
 *   Summary row of the workbook   F = ROUNDUP((J + K × L) × (1 + N), −2)
 *                                 J raw material (the panel sheet's total), K labour days,
 *                                 L ₹ per day, N margin
 */
const ROUNDUP100 = (x) => Math.ceil(Math.round((x / 100) * 1e6) / 1e6) * 100;

/* A small panel: two sections, one busbar, two item groups (one not counted). */
const SHEET = {
  title: 'TEST LT PANEL',
  enclosure: { include: true, description: 'IP42 panel board, 415 V\nPowder coated RAL 7035', make: 'NEMR', height: 2100, depth: 800, sections: [{ width: 600, modules: 3, glandDepth: 300 }, { width: 400, modules: 2, glandDepth: 300 }] },
  busbars: { include: true, lines: [{ label: 'Main busbar (phase)', material: 'AL', phases: 3, runs: 1, width: 50, thickness: 10, spanAll: true, qty: 1, make: 'Reputed' }, { label: 'Spare', material: 'AL', phases: 3, runs: 1, width: 20, thickness: 5, spanAll: true, qty: 0 }] },
  groups: [
    { code: 'C', title: 'Incomer', count: 1, lines: [{ description: '800A 4P ACB, EDO\nwith LSIG release', qtyPer: 1, uom: 'Nos', make: 'L&T', listPrice: 180000, discountPct: 40 }, { description: 'Digital meter', qtyPer: 1, perSection: true, uom: 'Nos', make: 'Secure', listPrice: 5000 }] },
    { code: 'D', title: '100A feeders', count: 6, lines: [{ description: '100A TP MCCB', qtyPer: 1, uom: 'Nos', make: 'L&T', listPrice: 9000, discountPct: 40 }, { description: 'Not needed', qtyPer: 0, uom: 'Nos', listPrice: 100 }] },
    { code: 'E', title: 'Option not offered', count: 1, include: false, lines: [{ description: 'Spare feeder', qtyPer: 1, uom: 'Nos', listPrice: 9000 }] },
  ],
  labour: { days: 5, ratePerDay: 5000 },
};

const line = (extra = {}) => ({ item: '6b066ccfdb2dc1b64a99643b', quantity: 2, description: 'LT panel', productName: 'LT Panel', ...extra });

test('a followed panel line is quoted at the workbook formula’s price, worked out on the server', () => {
  const res = computeSheet(normalizeSheet(SHEET), { quantity: 1 });
  const expected = ROUNDUP100((res.rmCost + 5 * 5000) * 1.1);
  const [out] = applyPanelPricing([line({ rate: 1, panel: { sheet: SHEET, markupPct: 10, roundTo: 100, calculatedRate: 1, rmCost: 1, unitCost: 1 } })]);
  assert.equal(out.panel.calculatedRate, expected);
  assert.equal(out.rate, expected, 'the typed 1 is replaced: the line follows the sheet');
  assert.equal(out.panel.rmCost, res.rmCost, 'the screen’s rmCost is ignored');
  assert.equal(out.panel.labour, 25000);
  assert.equal(out.panel.rateSource, 'CALCULATED');
  assert.equal(out.panel.deviation, 0);
  assert.equal(out.panel.title, 'LT Panel', 'title defaults to the product name');
});

test('an overridden rate stands, with the calculated price and the difference beside it', () => {
  const { result } = panelFigures({ sheet: SHEET });
  const calc = result.unitPrice;
  const [out] = applyPanelPricing([line({ rate: calc + 5000, panel: { sheet: SHEET, followCalculated: false } })]);
  assert.equal(out.rate, calc + 5000);
  assert.equal(out.panel.calculatedRate, calc);
  assert.equal(out.panel.rateSource, 'OVERRIDE');
  assert.equal(out.panel.deviation, 5000);
  assert.equal(out.panel.deviationPct, Math.round((5000 / calc) * 10000) / 100);
  assert.equal(out.panel.marginOnCostPct, Math.round(((calc + 5000) / result.unitCost - 1) * 10000) / 100);
});

test('an override with no rate is refused; a broken sheet is refused with the reason', () => {
  assert.throws(() => applyPanelPricing([line({ rate: '', panel: { sheet: SHEET, followCalculated: false } })]), (e) => e.status === 400 || e.statusCode === 400);
  const big = { ...SHEET, enclosure: { ...SHEET.enclosure, sections: Array.from({ length: 61 }, () => ({ width: 600 })) } };
  assert.throws(() => applyPanelPricing([line({ panel: { sheet: big } })]), (e) => /sections/.test(e.message));
});

test('margin and rounding: defaults 10 % and ₹100; other steps and margins as given', () => {
  const r0 = panelFigures({ sheet: SHEET }).result;
  const r1 = panelFigures({ sheet: SHEET, markupPct: 15, roundTo: 1000 }).result;
  assert.equal(r0.markupPct, 10);
  assert.equal(r0.unitPrice % 100, 0);
  assert.equal(r1.unitPrice, Math.ceil(Math.round(((r1.unitCost * 1.15) / 1000) * 1e6) / 1e6) * 1000);
  const odd = panelFigures({ sheet: SHEET, roundTo: 7 });
  assert.equal(odd.roundTo, 100, 'a step the workbook does not use falls back to ₹100');
});

test('lines without a sheet pass through; a null panel is removed', () => {
  const plain = { item: 'x', quantity: 1, rate: 100 };
  const [a, b] = applyPanelPricing([plain, { ...plain, panel: null }]);
  assert.equal(a, plain);
  assert.equal('panel' in b, false);
});

test('bill of material: enclosure, busbar, counted groups; quantities from the sheet; zero lines and uncounted groups left out', () => {
  const s = bomSections({ sheet: SHEET });
  assert.deepEqual(s.map((x) => [x.letter, x.title]), [['A', 'Enclosure'], ['B', 'Busbar'], ['C', 'Incomer'], ['D', '100A feeders']]);
  assert.equal(s[0].rows[0].description, 'IP42 panel board, 415 V\nPowder coated RAL 7035', 'multi-line description kept');
  assert.equal(s[1].rows.length, 1, 'a busbar with no sets is not printed');
  assert.equal(s[2].rows[0].description, '800A 4P ACB, EDO\nwith LSIG release');
  assert.equal(s[2].rows[1].qty, 2, 'per-section line × 2 sections');
  assert.equal(s[3].rows.length, 1, 'zero-quantity line left out');
  assert.equal(s[3].rows[0].qty, 6, 'group count 6');
  const noDesc = bomSections({ sheet: { ...SHEET, enclosure: { ...SHEET.enclosure, description: '' } } });
  assert.match(noDesc[0].rows[0].description, /Panel enclosure, 2100 mm high, 800 mm deep, 2 vertical sections/);
});

test('the engine keeps line breaks in descriptions, strips control characters, and still trims', () => {
  const s = normalizeSheet({ groups: [{ lines: [{ description: '  A  \r\n\tB\u0007C \n\n\n\nD' }] }] });
  assert.equal(s.groups[0].lines[0].description, 'A\nB C\n\nD');
});

test('page selection: required pages added, unknown keys ignored, every page chosen = the whole document', () => {
  const pages = [{ key: 'cover' }, { key: 'commercials' }, { key: 'terms' }, { key: 'bom:1' }, { key: 'bom:2' }];
  assert.deepEqual(REQUIRED, ['commercials']);
  assert.equal(resolveSelection(pages, null), null);
  assert.equal(resolveSelection(pages, ''), null);
  assert.deepEqual([...resolveSelection(pages, 'cover')].sort(), ['commercials', 'cover']);
  assert.deepEqual([...resolveSelection(pages, 'nonsense,bom:2')].sort(), ['bom:2', 'commercials']);
  assert.equal(resolveSelection(pages, 'cover,terms,bom:1,bom:2'), null, 'everything but the compulsory page asked → the whole document');
  assert.deepEqual([...resolveSelection(pages, ['terms', ' bom:1 '])].sort(), ['bom:1', 'commercials', 'terms']);
});

test('cover: snapshot rows without a label or value dropped, at most eight; subject keeps its lines', () => {
  const c = cleanCover({ subject: 'Supply of\n\n\n\n1250 kVA transformer', snapshot: [{ label: 'VCB rating', value: '11 kV, 800 A' }, { label: '', value: 'x' }, ...Array.from({ length: 10 }, (_, i) => ({ label: `L${i}`, value: `V${i}` }))] });
  assert.equal(c.subject, 'Supply of\n\n1250 kVA transformer');
  assert.equal(c.snapshot.length, 8);
  assert.equal(c.snapshot[0].label, 'VCB rating');
  assert.equal(cleanCover(null), undefined);
  assert.deepEqual(FORMATS, ['STANDARD', 'PANEL']);
});

test('a cost sheet stays on the quotation: revisions keep it, a proforma or order does not', () => {
  const q = { customer: 'c', lines: [{ _id: 'l1', item: 'i', quantity: 1, rate: 10, panel: { sheet: SHEET, calculatedRate: 10 } }], format: 'PANEL', offerCover: { subject: 's', snapshot: [] } };
  const order = copyCommercials(q, {});
  assert.equal(order.lines[0].panel, undefined);
  assert.equal(order.lines[0]._id, undefined);
  const revision = copyCommercials(q, {}, { keepPanels: true });
  assert.equal(revision.lines[0].panel.calculatedRate, 10);
  assert.equal(revision.format, 'PANEL');
  assert.equal(revision.offerCover.subject, 's');
});

test('a reader who neither writes quotations nor sees cost gets no sheet or cost figures', () => {
  const doc = () => ({ lines: [{ panel: { title: 'T', feederRating: '100A', calculatedRate: 5, sheet: SHEET, rmCost: 1, unitCost: 2, markupPct: 10, deviation: 0 } }, { rate: 3 }] });
  const reader = { permissions: ['reports.read'] };
  const r = redactPanelsFor(reader, doc(), hasSalesPermission);
  assert.equal(r.lines[0].panel.sheet, undefined);
  assert.equal(r.lines[0].panel.rmCost, undefined);
  assert.equal(r.lines[0].panel.unitCost, undefined);
  assert.equal(r.lines[0].panel.title, 'T');
  assert.equal(r.lines[0].panel.calculatedRate, 5);
  assert.equal(r.lines[0].panel.redacted, true);
  for (const perms of [['sales.create'], ['sales.update'], ['costing.update'], ['profit.read'], ['*']]) {
    const e = redactPanelsFor({ permissions: perms }, doc(), hasSalesPermission);
    assert.ok(e.lines[0].panel.sheet, `${perms} keeps the sheet`);
  }
});
