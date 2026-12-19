import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWorkbook, parseGrid, computeTotals, num, percentOf, dateOf } from '../../src/services/comparisons/parseSheet.js';
import { comparativeWorkbook, EXPECTED } from './fixtures/comparativeSheets.js';

test('cell values as written on the sheets: rupees, commas, percentages, dates', () => {
  assert.equal(num('₹ 1,40,582.4'), 140582.4);
  assert.equal(num('₹1,22,560.0'), 122560);
  assert.equal(num(32255.8), 32255.8);
  assert.equal(num('EXTRA'), null);
  assert.equal(num('-'), null);
  assert.equal(percentOf(0.18), 18);
  assert.equal(percentOf('18%'), 18);
  assert.equal(percentOf(18), 18);
  assert.equal(dateOf('Date :  29-10-2026').toISOString().slice(0, 10), '2026-10-29');
  assert.equal(dateOf('10/11/2026').toISOString().slice(0, 10), '2026-11-10');
});

test('the switchgear sheet: three suppliers with LP, quoted price and total; footer totals and GST', async () => {
  const { sheets, skipped } = parseWorkbook(await comparativeWorkbook());
  assert.equal(sheets.length, 2);
  assert.deepEqual(skipped.map((s) => s.sheetName), ['Sheet10'], 'a sheet with no comparison is said, not guessed');
  const s = sheets[0];
  assert.equal(s.title, 'SWITCHGEAR');
  assert.equal(s.date.toISOString().slice(0, 10), '2026-10-29');
  assert.deepEqual(s.vendors.map((v) => v.name), ['ABB HIMALAYA', 'MAGNA METAL ABB', 'EATON']);
  assert.equal(s.lines.length, EXPECTED.SWITCHGEAR.length);
  assert.equal(s.lines[0].description.startsWith('1000Amp, 800V'), true);
  assert.equal(s.lines[1].quantity, 7);
  assert.equal(s.lines[1].uom, 'NOS');
  const acb = s.lines[0].quotes;
  assert.deepEqual(acb.map((q) => q.rate), [140582.4, 122000, 122560]);
  assert.equal(acb[0].listPrice, 140582.4, 'LP read');
  assert.equal(s.gstPct, 18);
  assert.equal(s.warnings.length, 0, s.warnings.join(' | '));
  const t = computeTotals(s);
  const basic = (j) => Math.round(EXPECTED.SWITCHGEAR.reduce((a, l) => a + l[2 + j] * l[1], 0) * 100) / 100;
  assert.equal(t.vendors.V1.basic, basic(0));
  assert.equal(t.vendors.V3.basic, basic(2));
  assert.equal(t.vendors.V1.gst, Math.round(basic(0) * 18) / 100);
  assert.equal(t.l1, 'V3', 'EATON is the lowest on the whole sheet');
  assert.equal(s.vendors[0].sheetBasicTotal, basic(0), 'the sheet\'s own total kept for reconciling');
});

test('the auxiliary transformer sheet: quoted price and total only, an empty fourth supplier, terms per supplier', async () => {
  const { sheets } = parseWorkbook(await comparativeWorkbook());
  const s = sheets[1];
  assert.equal(s.title, 'Auxiliary Transformer');
  assert.equal(s.date.toISOString().slice(0, 10), '2026-11-10');
  assert.deepEqual(s.vendors.map((v) => v.name), ['Unikon Transformer', 'Grid components', 'Alliance Engineering'], 'the blank fourth column is left out');
  assert.ok(s.warnings.some((w) => /no rates/.test(w)));
  assert.deepEqual(s.lines.map((l) => l.quantity), [3, 3, 1]);
  assert.deepEqual(s.lines[0].quotes.map((q) => q.rate), [18000, 12900, 20000], 'rates written as "₹ 18,000" read as numbers');
  assert.deepEqual(s.lines[0].quotes.map((q) => q.total), [54000, 38700, 60000]);
  assert.equal(s.gstPct, 18);
  assert.deepEqual(s.vendors.map((v) => v.paymentTerms), ['ADVANCE', 'One month PDC', '100% ADVANCE']);
  assert.deepEqual(s.vendors.map((v) => v.freight), ['EXTRA', 'EXTRA', 'EXTRA']);
  assert.deepEqual(s.vendors.map((v) => v.sheetBasicTotal), [204000, 169700, 218000]);
  assert.deepEqual(s.vendors.map((v) => v.sheetGrandTotal), [240720, 200246, 257240]);
  assert.equal(s.preparedBy, 'MANOJ KUMAR');
  assert.equal(s.approvedBy, 'MR. AMARDEEP SINGH');
  const t = computeTotals(s);
  assert.equal(t.l1, 'V2', 'Grid components is L1 (₹1,69,700)');
  assert.deepEqual([t.vendors.V1.total, t.vendors.V2.total, t.vendors.V3.total], [240720, 200246, 257240]);
  assert.equal(t.lineL1[2], 'V2');
});

test('sheets that do not read are refused with a reason, rows without a quantity are reported', () => {
  assert.match(parseGrid([['Hello'], ['World']]).skipped, /No header row/);
  const g = [
    ['S.No', 'Description', 'Qty', 'UOM', 'Remarks'],
    [1, 'Cable', 10, 'MTR', 'x'],
  ];
  assert.match(parseGrid(g).skipped, /No supplier price columns/);
  const ok = parseGrid([
    [null, null, null, null, 'ACME'],
    ['S.No', 'Description', 'Qty', 'UOM', 'Rate', 'Total'],
    [1, 'Cable 4C x 16', 10, 'MTR', 100, 1000],
    [2, 'Lugs', null, 'NOS', 5, null],
    [null, 'Total of Basic Price'],
  ]);
  assert.equal(ok.lines.length, 1);
  assert.deepEqual(ok.vendors.map((v) => v.name), ['ACME']);
  assert.ok(ok.warnings.some((w) => /no quantity/.test(w)));
});

test('L1 is only a supplier who quoted every line; per-line L1 regardless', () => {
  const t = computeTotals({
    gstPct: 18,
    vendors: [{ key: 'A' }, { key: 'B' }],
    lines: [{ quantity: 2, quotes: [{ vendor: 'A', rate: 10 }, { vendor: 'B', rate: 8 }] }, { quantity: 1, quotes: [{ vendor: 'A', rate: 5 }] }],
  });
  assert.equal(t.l1, 'A', 'B did not quote the second line');
  assert.equal(t.vendors.B.complete, false);
  assert.equal(t.lineL1[0], 'B');
  assert.equal(t.vendors.A.total, 29.5);
});

import { normName, matchName, uomFor, taxFor, describeChanges, awardProblems, poLinesOf } from '../../src/services/comparisons/comparisons.js';

test('suppliers and items found on the masters by name: case, punctuation and "Pvt Ltd" ignored', () => {
  assert.equal(normName('M/s. Grid Components Pvt. Ltd.'), 'grid components');
  const suppliers = [{ _id: 1, name: 'GRID COMPONENTS PRIVATE LIMITED' }, { _id: 2, name: 'Eaton Power Quality' }, { _id: 3, name: 'ABB India Limited' }];
  assert.equal(matchName('Grid components', suppliers).best._id, 1);
  assert.equal(matchName('Grid components', suppliers).how, 'EXACT');
  assert.equal(matchName('EATON', suppliers).best, null, 'one word of three is a suggestion, not a match');
  assert.ok(matchName('EATON', suppliers).suggestions.some((s) => s.c._id === 2));
  const items = [{ _id: 'a', sku: 'RM-ELE-0042', name: 'MCB 6A 1P 10kA' }];
  assert.equal(matchName('6A, 10kA 1P MCB - Control (RM-ELE-0042)', items, { extra: (c, n) => n.includes(c.sku) }).best._id, 'a', 'a code in the description finds the item');
});

test('units and GST from the sheet: NOS ≈ NO ≈ PCS; 18 % → the 18 % tax', () => {
  const uoms = [{ _id: 'u1', code: 'NO' }, { _id: 'u2', code: 'MTR' }];
  assert.equal(uomFor('NOS', uoms)._id, 'u1');
  assert.equal(uomFor('Meter', uoms)._id, 'u2');
  assert.equal(uomFor('KG', uoms), null);
  assert.equal(taxFor(18, [{ _id: 't0', rate: 0, type: 'NONE' }, { _id: 't18', rate: 18, type: 'GST' }])._id, 't18');
});

const cmpOf = (extra = {}) => ({
  vendors: [{ key: 'V1', name: 'ABB', supplier: 's1', supplierName: 'ABB' }, { key: 'V2', name: 'EATON', supplier: null }],
  lines: [
    { _id: 'l1', description: 'ACB 1000A', quantity: 1, item: 'i1', quotes: [{ vendor: 'V1', rate: 100 }, { vendor: 'V2', rate: 90 }] },
    { _id: 'l2', description: 'MCB 6A', quantity: 40, item: 'i2', quotes: [{ vendor: 'V1', rate: 2 }] },
  ],
  ...extra,
});

test('an award needs the supplier on the master, an item and its rate on every line', () => {
  assert.deepEqual(awardProblems(cmpOf(), 'V1'), []);
  assert.match(awardProblems(cmpOf(), 'V2').join(' '), /not on the Supplier master/);
  assert.match(awardProblems(cmpOf(), 'V2').join(' '), /no rate for 1 line/);
  const noItem = cmpOf(); noItem.lines[1].item = null;
  assert.match(awardProblems(noItem, 'V1').join(' '), /no Item Master item/);
  assert.match(awardProblems(cmpOf(), 'V9')[0], /Choose the supplier/);
});

test('repeated master item keeps both awarded prices and descriptions', () => {
  const c = cmpOf({ award: { vendor: 'V1' } });
  c.lines.push({ ...c.lines[1], _id: 'l3', description: 'MCB variant', quantity: 10, quotes: [{vendor:'V1',rate:3}] });
  assert.deepEqual(awardProblems(c,'V1'), []);
  const lines = poLinesOf(c);
  assert.deepEqual(lines.slice(1), [
    {item:'i2',description:'MCB 6A',quantity:40,rate:2},
    {item:'i2',description:'MCB variant',quantity:10,rate:3},
  ]);
  assert.equal(lines.reduce((s,l)=>s+l.quantity*l.rate,0),210);
  c.lines[2].uom='KG';
  assert.match(awardProblems(c,'V1').join(' '), /different units/);
  assert.throws(()=>poLinesOf(c), /different units/);
});

test('edits are described for the history', () => {
  const before = cmpOf({ title: 'Switchgear' });
  const after = JSON.parse(JSON.stringify(before));
  after.lines[0].quotes[1].rate = 85;
  after.lines[1].quantity = 50;
  after.lines.push({ description: 'New', quantity: 1, quotes: [] });
  after.vendors[1].paymentTerms = '100% advance';
  const d = describeChanges(before, after);
  assert.ok(d.includes('rates changed on 1 line(s)'), d.join('; '));
  assert.ok(d.includes('quantity changed on 1 line(s)'));
  assert.ok(d.includes('1 line(s) added'));
  assert.ok(d.some((x) => /terms changed for EATON/.test(x)));
  assert.deepEqual(describeChanges(before, JSON.parse(JSON.stringify(before))), []);
});

import { readItemDetails } from '../../src/services/comparisons/comparisons.js';

test('the details a buyer completes on an imported item: HSN / SAC digits and a GST rate from the master', () => {
  const taxes = [{ _id: 't18', code: 'GST18', rate: 18 }];
  assert.deepEqual(readItemDetails({ hsnSac: ' 8536 10 ', tax: 't18' }, taxes), { hsnSac: '853610', tax: 't18' });
  assert.deepEqual(readItemDetails({ hsnSac: '85044010' }, taxes), { hsnSac: '85044010' });
  assert.throws(() => readItemDetails({ hsnSac: '85A' }, taxes), /4 to 8 digits/);
  assert.throws(() => readItemDetails({ tax: 'nope' }, taxes), /tax master/);
  assert.throws(() => readItemDetails({}, taxes), /HSN \/ SAC or the GST/);
});

import { contentKeyOf } from '../../src/services/comparisons/comparisons.js';

test('a re-saved copy of the same sheet is the same comparison; a changed rate is a new one', async () => {
  const a = parseWorkbook(await comparativeWorkbook()).sheets[1];
  const b = parseWorkbook(await comparativeWorkbook()).sheets[1];
  assert.equal(contentKeyOf(a), contentKeyOf(b));
  const renamed = { ...b, vendors: b.vendors.map((v) => (v.key === 'V2' ? { ...v, name: 'M/s. GRID COMPONENTS Pvt. Ltd.' } : v)) };
  assert.equal(contentKeyOf(renamed), contentKeyOf(a), 'case, "M/s" and "Pvt Ltd" do not make it different');
  const changed = { ...b, lines: b.lines.map((l, i) => (i === 0 ? { ...l, quotes: l.quotes.map((q) => (q.vendor === 'V1' ? { ...q, rate: 17500 } : q)) } : l)) };
  assert.notEqual(contentKeyOf(changed), contentKeyOf(a));
  const more = { ...b, lines: b.lines.map((l, i) => (i === 1 ? { ...l, quantity: 4 } : l)) };
  assert.notEqual(contentKeyOf(more), contentKeyOf(a));
  assert.notEqual(contentKeyOf(parseWorkbook(await comparativeWorkbook()).sheets[0]), contentKeyOf(a), 'another sheet, another key');
});

import { quotedPairs } from '../../src/services/comparisons/comparisons.js';

test('the suppliers a comparison approves for its items: each one that quoted a rate, on the masters, once per item', () => {
  const c = {
    vendors: [{ key: 'V1', supplier: 's1' }, { key: 'V2', supplier: 's2' }, { key: 'V3', supplier: null }],
    lines: [
      { item: 'i1', quotes: [{ vendor: 'V1', rate: 100 }, { vendor: 'V2', rate: 90 }, { vendor: 'V3', rate: 80 }] },
      { item: 'i2', quotes: [{ vendor: 'V1', rate: 5 }, { vendor: 'V2', rate: 0 }] },
      { item: null, quotes: [{ vendor: 'V1', rate: 7 }] },
      { item: 'i1', quotes: [{ vendor: 'V1', rate: 95 }] },
    ],
  };
  const pairs = quotedPairs(c).map((p) => `${p.item}:${p.supplier}:${p.rate}`).sort();
  assert.deepEqual(pairs, ['i1:s1:95', 'i1:s2:90', 'i2:s1:5'], 'not the supplier off the master, not a zero rate, not a line without an item; the same item twice keeps the lower quote');
  assert.deepEqual(quotedPairs({}), []);
});


test('lots with headings, a subtotal, extra blank rows and multiple printed names do not become priced items', () => {
  const result = parseGrid([
    [null, null, null, null, 'ACME'],
    ['S.No', 'Description', 'Qty', 'UOM', 'Rate', 'Total'],
    [null, 'Lot 1 — Switchgear'],
    [1, 'Breaker', 2, 'NOS', 100, 200],
    [null, 'Lot 1 subtotal', null, null, null, 200],
    [], [], [],
    [null, 'Lot 2 — Cable'],
    [2, 'Cable', 3, 'MTR', 50, 150],
    [null, 'Total of Basic Price', null, null, null, 350],
    [null, 'GST', null, null, '18%', 63],
    [null, 'Total amount with tax', null, null, null, 413],
    ['Prepared by: Buyer', null, 'Approved by: Alice', null, 'Approved by: Bob; Alice'],
  ]);
  assert.deepEqual(result.lines.map(l => [l.lotHeading, l.description, l.quantity]), [['Lot 1 — Switchgear', 'Breaker', 2], ['Lot 2 — Cable', 'Cable', 3]]);
  assert.equal(computeTotals(result).vendors.V1.basic, 350);
  assert.equal(computeTotals(result).vendors.V1.total, 413);
  assert.deepEqual(result.approvedByNames, ['Alice', 'Bob']);
});

test('a dedicated lot column carries a group until the next explicit lot', () => {
  const result = parseGrid([
    [null, null, null, null, null, 'ACME'],
    ['Lot', 'S.No', 'Description', 'Qty', 'UOM', 'Rate', 'Total'],
    ['Switchgear', 1, 'Breaker', 2, 'NOS', 100, 200],
    [null, 2, 'Lugs', 3, 'NOS', 10, 30],
    ['Cable', 3, 'Cable', 4, 'MTR', 50, 200],
    [null, null, 'Total of Basic Price', null, null, null, 430],
  ]);
  assert.deepEqual(result.lines.map(l => l.lotHeading), ['Switchgear', 'Switchgear', 'Cable']);
  assert.equal(computeTotals(result).vendors.V1.basic, 430);
});

test('PO groups lots by first appearance, retaining each quoted line', () => {
  const c = cmpOf({ award: { vendor: 'V1' }, approvedByNames: ['Buyer', 'Manager'] });
  c.lines[0].lotHeading = 'Lot 1';
  c.lines[1].lotHeading = 'Lot 2';
  c.lines.push({ _id: 'l3', description: 'Another item', quantity: 3, item: 'i3', lotHeading: 'lot 1', quotes: [{ vendor: 'V1', rate: 5 }] });
  c.lines.push({ _id: 'l4', description: 'Another breaker', quantity: 2, item: 'i1', lotHeading: 'Lot 1', quotes: [{ vendor: 'V1', rate: 100 }] });
  assert.deepEqual(poLinesOf(c).map(l=>[l.item,l.quantity,l.rate,l.lotHeading]), [
    ['i1',1,100,'Lot 1'], ['i3',3,5,'Lot 1'], ['i1',2,100,'Lot 1'], ['i2',40,2,'Lot 2']
  ]);
  const after = JSON.parse(JSON.stringify(c));
  after.approvedByNames.push('Director');
  after.lines[3].lotHeading = 'Lot 2';
  assert.ok(describeChanges(c, after).includes('printed approver names changed'));
  assert.ok(describeChanges(c, after).includes('lot heading changed on 1 line(s)'));
  assert.deepEqual(awardProblems(after, 'V1'), []);
  assert.equal(poLinesOf(after).at(-1).lotHeading, 'Lot 2');
});


test('comparison imports common catalogue columns without changing quoted prices or lots', async () => {
  const XLSX = (await import('xlsx')).default;
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Comparative sheet catalogue test'],
    ['', '', '', '', '', '', 'Supplier A', '', 'Supplier B', ''],
    ['S.No', 'Description', 'Cat. No.', 'Make', 'Qty', 'UOM', 'Rate', 'Total', 'Rate', 'Total'],
    ['', 'Lot 1 - Switchgear'],
    ['1', 'Breaker', '000125-A/7', 'ABB', 2, 'NOS', 100, 200, 110, 220],
    ['2', 'Relay', 123, 'Siemens', 1, 'NOS', 50, 50, 55, 55],
    ['3', 'Fuse', 1234567890123456, 'ABB', 1, 'NOS', 10, 10, 12, 12],
  ]);
  ws.C6.z = '000000';
  XLSX.utils.book_append_sheet(wb, ws, 'Catalogues');
  const { sheets } = parseWorkbook(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  const s = sheets[0];
  assert.equal(s.lines.length, 3);
  assert.equal(s.lines[0].catalogueNo, '000125-A/7');
  assert.equal(s.lines[0].catalogueMake, 'ABB');
  assert.equal(s.lines[0].lotHeading, 'Lot 1 - Switchgear');
  assert.equal(s.lines[1].catalogueNo, '000123');
  assert.equal(s.lines[2].catalogueNo, undefined);
  assert.ok(s.lines[2].catalogueReview);
  assert.equal(computeTotals(s).vendors.V1.basic, 260);
  assert.equal(computeTotals(s).vendors.V2.basic, 287);
});

test('supplier-specific catalogue numbers are not silently treated as a master identity', () => {
  const s = parseGrid([
    ['S.No', 'Description', 'Qty', 'UOM', 'Rate', 'Cat. No.', 'Rate', 'Cat. No.'],
    ['1', 'Breaker', 2, 'NOS', 100, 'A001', 110, 'B002'],
  ]);
  assert.equal(s.lines[0].catalogueNo, undefined);
  assert.ok(s.lines[0].catalogueReview);
  assert.equal(s.lines[0].quotes[0].rate, 100);
  assert.equal(s.lines[0].quotes[1].rate, 110);
});

import {awardScope} from '../../src/services/comparisons/comparisons.js';
test('supplier model and catalogue stay local to each offer, included accessories print separately',()=>{
  const s=parseGrid([
    ['S.No','Description','Qty','UOM','Rate','Total','LP','Model','CAT NUMBER','DISCOUNT','Quoted price (INR)','Total'],
    ['1','Breaker',2,'NOS',44,88,20,'Contact','AC001',0,20,40],
    ['2','Breaker',1,'NOS',31,31,33,'Handle','RH001',0,33,33],
    ['3','Breaker',3,'NOS',20,60,0,'Link INCLUDED','',0,0,0]
  ]);
  s.award={vendor:'V2'};
  s.vendors.forEach(v=>v.supplier=v.key);
  s.lines.forEach(l=>l.item='same');
  assert.deepEqual(awardProblems(s,'V2'),[]);
  const {lines,includedScope}=awardScope(s);
  assert.deepEqual(lines.map(l=>l.rate),[20,33]);
  assert.deepEqual(lines.map(l=>l.catalogueNo),['AC001','RH001']);
  assert.ok(awardScope({...s,award:{vendor:'V1'}}).lines.every(l=>!l.catalogueNo));
  assert.match(lines[1].description,/Handle.*RH001/);
  assert.equal(includedScope.length,1);
  assert.match(includedScope[0],/Link INCLUDED.*3 NOS/);
  assert.equal(s.lines[0].catalogueNo,undefined);
  assert.equal(s.lines[0].quotes[0].offer,undefined);
  s.lines[2].quotes[1].included=false;
  assert.match(awardProblems(s,'V2').join(' '),/no rate/);
});
