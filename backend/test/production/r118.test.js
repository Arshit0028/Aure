import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readPanelBoq, rangeQty } from '../../src/services/panelBoq.js';
import { readPriceList, readPriceSheet, matchPrices, lineValue, discountOf, checkPriceList } from '../../src/services/panelPrices.js';
import { boqPricing, repriceMode } from '../../src/services/panelOrders.js';
import { lineValueOf, computeSalesTotals } from '../../src/services/salesTotals.js';

/* Round 118 — panel orders punched and re-priced from the customer's price schedule, and the
   sub-panel range ("12.1 TO 12.7") counted. Synthetic workbooks in the layout of the JST Nagpur
   order (64 panel sheets, no panel schedule, the customer's price schedule as its own file). */
const XLSX = createRequire(import.meta.url)('xlsx');
const book = (sheets) => {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const HEAD = ['Sr.NO.', 'Item Description', 'Make', 'CAT NO', 'QTY', 'UNIT'];
const panel = (title, mccb = 1) => [
  [`BOQ : ${title}`], HEAD,
  ['A', 'INCOMER FEEDERS:', '', '', 1, 'SET'],
  [1, '250Amp, 50kA 4P MCCB with (OL/SC,EF) Protection LSI', 'SIEMENS/SCHNEIDER', '', mccb, 'Nos'],
  [2, '6A, 10kA 1P MCB - Control', 'SIEMENS/SCHNEIDER', '', 4, 'NO'],
];
const PRICE_HEAD = ['Sr. No.', 'DESCRIPTION', 'RATE EACH', 'QTY.', 'AMOUNT'];
/* The customer's schedule as printed: Sr 64 twice, a total quantity one short of its lines (87
   against 88 on the real one), the discount printed as 14.54% but its amount 14.5461% of the total. */
const PO = [
  ['The supply of MAIN PCC PANEL WITH SUB PANELS'], [], PRICE_HEAD,
  [1, 'MAIN PCC PANEL-1.', 10617148.60, 1, 10617148.60],
  [12, 'MAIN PCC PANEL-12.', 7801746.75, 1, 7801746.75],
  [13, 'APFC PANEL 250kVAR', 856036.90, 12, 10272442.80],
  [29, 'UPS SDB-4', 111783.75, 1, 111783.75],
  [30, 'UPS SDB-4-RAW', 105757.35, 1, 105757.35],
  [54, 'UPS SDB-11.2', 749151.20, 1, 749151.20],
  [57, 'UPS SDB-12.1 TO 12.7', 492210.20, 7, 3445471.40],
  [60, 'UPS SDB-12.10', 749151.20, 1, 749151.20],
  [63, 'LDB-1 TO 3', 660890.65, 3, 1982671.95],
  [64, 'UPS PDB- 1 TO 5', 2634015.20, 5, 13170076.00],
  [64, 'SPARE SWITCHGEARS', 3362193.10, 1, 3362193.10],
  ['', 'Grand Total Amount(INR)', '', 33, 52367594.10],
  ['', 'LESS DISCOUNT- 14.54%', '', '', 7617421.17],
  ['', 'NET TOTAL AMOUNT (INR)', '', '', 44750172.93],
];
const BOQ = [
  ['PCC-1', panel('PCC PANEL-1.')], ['PCC-12', panel('PCC PANEL-12.')], ['APFC', panel('250kvar APFC PANEL (QTY-12NOS).')],
  ['UPS SDB-4', panel('UPS SDB-4. ')], ['UPS SDB-4-RAW', panel('UPS SDB-4-RAW. ')], ['UPS SDB-11.2', panel('UPS SDB PANEL-11.2.')],
  ['UPS SDB-12-1-7', panel('UPS SDB PANEL-12.1 TO 12.7.')], ['UPS SDB-12.10', panel('UPS SDB PANEL-12.10.')],
  ['LDB', panel('LDB- 1 TO 3.')], ['UPS PDB-1TO5', panel('UPS PDB PANEL-1 TO 5.')],
];

test('a range of sub-panels is counted: "12.1 TO 12.7" is 7 panels, not 1', () => {
  assert.equal(rangeQty('UPS SDB PANEL-12.1 TO 12.7'), 7);
  assert.equal(rangeQty('UPS SDB PANEL-12.1 TO 12.7.'), 7);
  assert.equal(rangeQty('LDB- 1 TO 3'), 3);
  assert.equal(rangeQty('UPS PDB PANEL-1 TO 5'), 5);
  assert.equal(rangeQty('UPS DB 1-2'), 2);
  assert.equal(rangeQty('UPS SDB PANEL-12.10'), null);
  assert.equal(rangeQty('UPS SDB PANEL-5.2'), null);
  assert.equal(rangeQty('UPS SDB-4-RAW'), null);
  assert.equal(rangeQty('PCC PANEL-1'), null);
  assert.equal(rangeQty('UPS SDB-12.1 TO 13'), null, 'across parents: no count it can be sure of');
  assert.equal(rangeQty('PLANT 2024-2026'), null, 'a year range is not a count of panels');
});

test('the BOQ reads 7 for "UPS SDB PANEL-12.1 TO 12.7" with no schedule', () => {
  const boq = readPanelBoq(book(BOQ), 'boq.xlsx');
  const by = Object.fromEntries(boq.panels.map((p) => [p.sheet, p]));
  assert.equal(by['UPS SDB-12-1-7'].quantity, 7);
  assert.equal(by['UPS SDB-12-1-7'].quantitySource, 'RANGE');
  assert.equal(by.APFC.quantity, 12);
  assert.equal(by.LDB.quantity, 3);
  assert.equal(by['UPS PDB-1TO5'].quantity, 5);
  assert.equal(by['PCC-1'].quantitySource, 'DEFAULT');
  assert.equal(boq.summary.units, 1 + 1 + 12 + 1 + 1 + 1 + 7 + 1 + 3 + 5);
});

test('the price schedule is read with its totals; the checks a buyer would do are done', () => {
  const pl = readPriceList(book([['PRICE', PO]]), 'po.xlsx', { required: true });
  assert.equal(pl.entries.length, 11);
  assert.equal(pl.headerRow, 3);
  assert.equal(pl.totals.grand.amount, 52367594.10);
  assert.equal(pl.totals.grand.qty, 33);
  assert.equal(pl.check.lineTotal, 52367594.10, 'the lines add up to the grand total');
  assert.equal(pl.check.qtyTotal, 34);
  const kinds = pl.check.warnings.map((w) => w.kind).sort();
  assert.deepEqual(kinds, ['DISCOUNT', 'QTY'], 'the qty 33 ≠ 34 and the printed-% ≠ amount discounts are named; nothing else');
  /* The printed amount decides: the percentage reproduces it exactly. */
  const d = pl.check.discount;
  assert.equal(d.printedPercent, 14.54);
  assert.ok(Math.abs((52367594.10 * d.percent) / 100 - 7617421.17) < 0.01);
});

test('money as typed: Indian commas, ₹, Rs. and /- all read; a line that does not multiply out is named', () => {
  const rows = [PRICE_HEAD, [1, 'UPS DB-1', '₹ 32,60,580.15', 1, 'Rs. 32,60,580.15/-'], [2, 'UPS DB-2', '3,455,035.35', 2, '6,910,070.80']];
  const list = readPriceSheet(rows, 'S');
  assert.equal(list.entries[0].rate, 3260580.15);
  assert.equal(list.entries[0].amount, 3260580.15);
  const { warnings } = checkPriceList(list);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /34,55,035\.35 × 2 = 69,10,070\.70, but the amount says 69,10,070\.80/);
});

test('headings by meaning: "Description (as in PO)", "BOQ sheet", "Rate each", "Status: Removed"', () => {
  const rows = [['Order'], [], ['PO Sr', 'Description (as in PO)', 'BOQ sheet', 'Unit', 'Qty', 'Rate each', 'Amount', 'Status'],
    [49, 'UPS SDB-10.4', 'UPS SDB-10.4', 'NOS', 1, 2345526.2, 2345526.2, 'Removed'],
    [46, 'UPS SDB-10', 'UPS SDB-10', 'NOS', 1, 779400, 779400, 'Included']];
  const list = readPriceSheet(rows, 'Order');
  assert.equal(list.entries.length, 2);
  assert.equal(list.entries[0].boqSheet, 'UPS SDB-10.4');
  assert.equal(list.entries[0].excluded, true);
  assert.equal(list.entries[1].excluded, false);
});

test('price lines ↔ panels: exact names taken, PANEL-1 is not PANEL-12, 12.1 is not 12.10, 4 is not 4-RAW', () => {
  const t = (key, name) => ({ key, sheet: key, name });
  const targets = [t('A', 'PCC PANEL-1'), t('B', 'PCC PANEL-12'), t('C', 'UPS SDB PANEL-12.10'), t('D', 'UPS SDB-4'), t('E', 'UPS SDB-4-RAW'), t('F', 'UPS SDB PANEL-12.1 TO 12.7')];
  const e = (name, rate) => ({ row: rate, name, rate, sheet: 'P' });
  const m = matchPrices(targets, [e('MAIN PCC PANEL-12.', 12), e('MAIN PCC PANEL-1.', 1), e('UPS SDB-4-RAW', 44), e('UPS SDB-4', 4), e('UPS SDB-12.1', 121), e('UPS SDB-12.1 TO 12.7', 17)]);
  assert.equal(m.byKey.get('A').rate, 1);
  assert.equal(m.byKey.get('B').rate, 12);
  assert.equal(m.byKey.get('D').rate, 4);
  assert.equal(m.byKey.get('E').rate, 44);
  assert.equal(m.byKey.get('F').rate, 17);
  assert.equal(m.byKey.has('C'), false, '"UPS SDB-12.1" is not priced onto 12.10');
  assert.deepEqual(m.unmatchedEntries.map((x) => x.name), ['UPS SDB-12.1']);
  for (const k of ['A', 'B', 'D', 'E', 'F']) assert.equal(m.byKey.get(k).how, 'EXACT');
});

test('a price line naming the BOQ sheet is matched by the sheet, whatever its description says', () => {
  const m = matchPrices([{ key: 'k', sheet: 'UPS SDB-12-1-7', name: 'UPS SDB PANEL-12.1 TO 12.7' }], [{ row: 9, name: 'Sub panels', boqSheet: 'UPS SDB-12-1-7', rate: 5 }]);
  assert.equal(m.byKey.get('k').how, 'SHEET');
});

test('the BOQ priced from the PO: every panel matched, the spare left over, quantities agree', () => {
  const boq = readPanelBoq(book(BOQ), 'boq.xlsx');
  const pricing = boqPricing(boq, { priceBuffer: book([['PRICE', PO]]), priceFilename: 'po.xlsx' });
  assert.equal(pricing.match.byKey.size, boq.panels.length);
  assert.deepEqual(pricing.match.unmatchedEntries.map((e) => e.name), ['SPARE SWITCHGEARS']);
  const by = Object.fromEntries(boq.panels.map((p) => [p.sheet, pricing.match.byKey.get(p.sheet)]));
  assert.equal(by['UPS SDB-12-1-7'].rate, 492210.20);
  assert.equal(by['UPS SDB-12.10'].rate, 749151.20);
  assert.equal(by['UPS SDB-11.2'].rate, 749151.20);
  assert.equal(by.LDB.rate, 660890.65);
  assert.equal(pricing.warnings.filter((w) => w.kind === 'QTY' && /the price list orders/.test(w.message)).length, 0, 'no quantity differs once 12.1 TO 12.7 counts 7');
});

test('a price sheet inside the BOQ workbook is found without a second file; an assumed quantity takes the price list\'s', () => {
  const sheets = [['PCC-1', panel('PCC PANEL-1.')], ['UPS DB-3', panel('UPS DB PANEL-3.')],
    ['PRICES', [PRICE_HEAD, [1, 'MAIN PCC PANEL-1.', 100, 2, 200], [2, 'UPS DB-3', 50, 1, 50]]]];
  const boq = readPanelBoq(book(sheets), 'boq.xlsx');
  const pricing = boqPricing(boq, { buffer: book(sheets), filename: 'boq.xlsx' });
  const p1 = boq.panels.find((p) => p.sheet === 'PCC-1');
  assert.equal(pricing.match.byKey.get('PCC-1').rate, 100);
  /* The prices sheet is also a schedule (description + qty), so the quantity is the schedule's. */
  assert.equal(p1.quantity, 2);
});

test('a quantity the BOQ only assumed takes the price list\'s; a counted one that differs is named', () => {
  const boq = readPanelBoq(book([['PCC-1', panel('PCC PANEL-1.')], ['LDB', panel('LDB- 1 TO 3.')]]), 'boq.xlsx');
  const pricing = boqPricing(boq, { priceBuffer: book([['P', [PRICE_HEAD, [1, 'MAIN PCC PANEL-1.', 100, 2, 200], [2, 'LDB-1 TO 3', 10, 4, 40]]]]), priceFilename: 'p.xlsx' });
  const by = Object.fromEntries(boq.panels.map((p) => [p.sheet, p]));
  assert.equal(by['PCC-1'].quantity, 2);
  assert.equal(by['PCC-1'].quantitySource, 'PRICE_LIST');
  assert.equal(by.LDB.quantity, 3, 'the range is kept');
  assert.ok(pricing.warnings.some((w) => w.kind === 'QTY' && /LDB- 1 TO 3: the price list orders 4, the BOQ 3/.test(w.message)));
});

test('a line\'s value is the one the order will total — discount at the PO\'s exact percentage reproduces its net', () => {
  for (const [rate, qty, pct] of [[492210.2, 7, 14.5460590587], [10617148.6, 1, 0], [856036.9, 12, 14.5460590587]]) {
    assert.equal(lineValue(rate, qty, pct), lineValueOf({ rate, quantity: qty, discountPercent: pct }));
  }
  /* The whole PO at the derived percentage: the order's taxable value equals the printed net within rounding. */
  const pl = readPriceList(book([['PRICE', PO]]), 'po.xlsx', { required: true });
  const doc = { lines: pl.entries.map((e) => ({ rate: e.rate, quantity: e.qty, discountPercent: pl.check.discount.percent, taxRate: 0 })) };
  computeSalesTotals(doc, { companyStateCode: '02', roundOff: false });
  const taxable = doc.lines.reduce((t, l) => t + lineValueOf(l), 0);
  /* Per-line rounding of the discount moves it by paise, never more than half a paisa a line. */
  assert.ok(Math.abs(taxable - 44750172.93) <= 0.005 * doc.lines.length + 1e-6, `taxable ${taxable}`);
});

test('re-pricing: a draft is edited, a confirmed order amended, an invoiced or cancelled one refused', () => {
  assert.deepEqual(repriceMode({ number: 'SO-1', status: 'DRAFT' }), { mode: 'EDIT', blocker: null });
  assert.deepEqual(repriceMode({ number: 'SO-1', status: 'DRAFT', confirmedAt: new Date() }), { mode: 'AMEND', blocker: null });
  assert.equal(repriceMode({ number: 'SO-1', status: 'DRAFT', confirmedAt: new Date(), invoiceStatus: 'PARTIAL' }).mode, null);
  assert.match(repriceMode({ number: 'SO-1', status: 'CANCELLED' }).blocker, /cancelled/);
  assert.equal(repriceMode({ number: 'SO-1', status: 'DRAFT', invoiceStatus: 'NOT_INVOICED' }).mode, 'EDIT');
});

test('discounts are percentages from 0 to 100', () => {
  assert.equal(discountOf(''), null);
  assert.equal(discountOf(null), null);
  assert.equal(discountOf('14.54'), 14.54);
  assert.throws(() => discountOf(101), /from 0 to 100/);
  assert.throws(() => discountOf('abc'), /from 0 to 100/);
});

test('a workbook with no price list: an error when one was asked for, nothing when it was only looked for', () => {
  const buf = book([['PCC-1', panel('PCC PANEL-1.')]]);
  assert.equal(readPriceList(buf, 'boq.xlsx'), null);
  assert.throws(() => readPriceList(buf, 'boq.xlsx', { required: true }), /No price list/);
});

/* ---------------------------------------------------------------------------------------------- *
 * The actions, end to end without a database: the models' reads stubbed, the services they hand
 * over to (order punch / edit / amendment, the store's requisition raise) replaced by stand-ins
 * that record what they were given.
 * ---------------------------------------------------------------------------------------------- */
import mongoose from 'mongoose';
import '../../src/models/index.js';
import { applySalesUpgrade } from '../../src/models/salesUpgrade.js';
import po, { seams, applyOrderPrices, raiseOrderRequisitions, createOrderFromBoq, previewOrderPrices } from '../../src/services/panelOrders.js';

mongoose.set('bufferCommands', false);
applySalesUpgrade(); // the order's v2 paths (confirmedAt, workflowStatus …), as at boot
const oid = () => new mongoose.Types.ObjectId();
const chain = (value) => {
  const q = { select: () => q, populate: () => q, sort: () => q, lean: async () => value, session: () => q, then: (r, j) => Promise.resolve(value).then(r, j) };
  return q;
};
const stubbed = [];
const stub = (obj, key, fn) => { stubbed.push([obj, key, obj[key]]); obj[key] = fn; };
const restore = () => { while (stubbed.length) { const [o, k, v] = stubbed.pop(); o[k] = v; } };
const keepSeams = { ...seams };
const resetSeams = () => Object.assign(seams, keepSeams, { audit: async () => {} });
const actor = { _id: oid(), name: 'Sales One' };

function draftOrder({ confirmed = false, invoiceStatus = 'NOT_INVOICED' } = {}) {
  const SalesOrder = mongoose.model('SalesOrder');
  return new SalesOrder({
    number: 'SO-118', customer: oid(), status: 'DRAFT', invoiceStatus, ...(confirmed ? { confirmedAt: new Date() } : {}),
    lines: [
      { item: oid(), description: 'UPS SDB PANEL-12.1 TO 12.7', quantity: 7, rate: 0, panel: { title: 'UPS SDB PANEL-12.1 TO 12.7', sheetKey: 'k1', boq: { file: 'boq.xlsx', sheet: 'UPS SDB-12-1-7', name: 'UPS SDB PANEL-12.1 TO 12.7', quantity: 7 } } },
      { item: oid(), description: 'LDB- 1 TO 3', quantity: 3, rate: 650000, panel: { title: 'LDB- 1 TO 3', sheetKey: 'k2', boq: { file: 'boq.xlsx', sheet: 'LDB', name: 'LDB- 1 TO 3', quantity: 3 } } },
      { item: oid(), description: 'Erection & commissioning', quantity: 1, rate: 50000 },
    ],
  });
}

test('re-pricing a draft from the price list: the order edit is used, each rate cites its row, the discount is the PO\'s', async (t) => {
  t.after(() => { restore(); resetSeams(); });
  resetSeams();
  const so = draftOrder();
  stub(mongoose.model('SalesOrder'), 'findById', () => chain(so));
  const sent = {};
  seams.updateOrder = async ({ order, payload }) => { sent.lines = payload.lines; return { ...order.toObject(), subTotal: 1, grandTotal: 2 }; };
  const prices = book([['PRICE', PO]]);
  const preview = await previewOrderPrices({ soId: String(so._id), buffer: prices, filename: 'po.xlsx' });
  assert.equal(preview.mode, 'EDIT');
  assert.equal(preview.summary.priced, 2, 'the two panel lines are on the price list; the service line is not');
  assert.equal(preview.rows[0].listed.rate, 492210.20);
  assert.equal(preview.rows[2].listed, null);
  const disc = preview.priceList.discount.percent;
  const out = await applyOrderPrices({
    soId: String(so._id), actor, updatedAt: so.updatedAt, discountPercent: disc, priceBuffer: prices, priceFilename: 'po.xlsx',
    lines: preview.rows.filter((r) => r.listed).map((r) => ({ lineId: r.lineId, rate: r.listed.rate })),
  });
  assert.equal(out.mode, 'EDIT');
  assert.equal(out.changed, 2);
  const [a, b, c] = sent.lines;
  assert.equal(a.rate, 492210.20);
  assert.equal(a.discountPercent, disc);
  assert.deepEqual({ source: a.panel.price.source, row: a.panel.price.row, how: a.panel.price.how, listRate: a.panel.price.listRate }, { source: 'PRICE_LIST', row: 10, how: 'EXACT', listRate: 492210.20 });
  assert.equal(b.rate, 660890.65);
  assert.equal(c.rate, 50000, 'a line not sent is left as it was');
  assert.equal(c.discountPercent ?? 0, 0);
  assert.equal(String(a._id), String(so.lines[0]._id), 'lines keep their ids (work orders point at them)');
  assert.equal(a.panel.sheetKey, 'k1', 'the BOQ sheet travels with the line');
});

test('a rate typed over the listed one is kept as MANUAL, with the listed rate beside it', async (t) => {
  t.after(() => { restore(); resetSeams(); });
  resetSeams();
  const so = draftOrder();
  stub(mongoose.model('SalesOrder'), 'findById', () => chain(so));
  let lines;
  seams.updateOrder = async ({ order, payload }) => { lines = payload.lines; return order; };
  await applyOrderPrices({ soId: String(so._id), actor, priceBuffer: book([['PRICE', PO]]), priceFilename: 'po.xlsx', lines: [{ lineId: String(so.lines[0]._id), rate: 480000 }] });
  assert.equal(lines[0].panel.price.source, 'MANUAL');
  assert.equal(lines[0].panel.price.listRate, 492210.20);
});

test('a confirmed order is amended — with its reason — and never edited', async (t) => {
  t.after(() => { restore(); resetSeams(); });
  resetSeams();
  const so = draftOrder({ confirmed: true });
  stub(mongoose.model('SalesOrder'), 'findById', () => chain(so));
  let edited = false; let amended; let provenance;
  seams.updateOrder = async () => { edited = true; };
  seams.amendOrder = async (args) => { amended = args; return { order: so, amendment: { number: 'SOA-1', orderValueBefore: 1, orderValueAfter: 2 } }; };
  stub(mongoose.model('SalesOrder'), 'bulkWrite', async (ops) => { provenance = ops; });
  const line = String(so.lines[0]._id);
  await assert.rejects(applyOrderPrices({ soId: String(so._id), actor, lines: [{ lineId: line, rate: 1 }], reason: 'short' }), /amendment — say why/);
  const out = await applyOrderPrices({ soId: String(so._id), actor, lines: [{ lineId: line, rate: 492210.20, discountPercent: 14.5 }], reason: 'Customer PO price schedule received', priceBuffer: book([['PRICE', PO]]), priceFilename: 'po.xlsx' });
  assert.equal(edited, false);
  assert.equal(out.mode, 'AMEND');
  assert.equal(out.amendment.number, 'SOA-1');
  assert.deepEqual(amended.changes.lines, [{ lineId: line, rate: 492210.20, discountPercent: 14.5 }]);
  assert.equal(provenance[0].updateOne.update.$set['lines.$.panel.price'].source, 'PRICE_LIST');
});

test('re-pricing refuses: an order changed since the preview, an invoiced order, a line not on it, nothing to change', async (t) => {
  t.after(() => { restore(); resetSeams(); });
  resetSeams();
  const so = draftOrder();
  so.updatedAt = new Date('2026-12-14T10:00:00Z');
  stub(mongoose.model('SalesOrder'), 'findById', () => chain(so));
  const line = String(so.lines[1]._id);
  await assert.rejects(applyOrderPrices({ soId: String(so._id), actor, updatedAt: '2026-12-14T09:00:00Z', lines: [{ lineId: line, rate: 1 }] }), /changed after the prices were read/);
  await assert.rejects(applyOrderPrices({ soId: String(so._id), actor, lines: [{ lineId: String(oid()), rate: 1 }] }), /is not on SO-118/);
  await assert.rejects(applyOrderPrices({ soId: String(so._id), actor, lines: [{ lineId: line, rate: 650000 }] }), /nothing to change/);
  await assert.rejects(applyOrderPrices({ soId: String(so._id), actor, lines: [{ lineId: line, rate: -5 }] }), /cannot be negative/);
  const billed = draftOrder({ confirmed: true, invoiceStatus: 'PARTIAL' });
  stub(mongoose.model('SalesOrder'), 'findById', () => chain(billed));
  await assert.rejects(applyOrderPrices({ soId: String(billed._id), actor, lines: [{ lineId: String(billed.lines[0]._id), rate: 1 }] }), /has been invoiced/);
});

test('the order\'s purchase requisitions: every open work order, 50 a call, outcomes named', async (t) => {
  t.after(() => { restore(); resetSeams(); });
  resetSeams();
  const so = draftOrder({ confirmed: true }).toObject();
  const wos = Array.from({ length: 64 }, (_, i) => ({ _id: oid(), number: `WO-${i + 1}`, salesOrderLine: so.lines[i % 3]._id, status: 'RELEASED' }));
  stub(mongoose.model('SalesOrder'), 'findById', () => chain(so));
  let filter;
  stub(mongoose.model('WorkOrder'), 'find', (f) => { filter = f; return chain(wos); });
  const calls = [];
  seams.raisePrsFromShortages = async ({ workOrderIds, send }) => {
    calls.push({ n: workOrderIds.length, send });
    return { results: workOrderIds.map((id, i) => (i % 5 === 4
      ? { workOrder: id, ok: false, reason: 'There is no shortfall to purchase — every component is covered by free stock or an open request.' }
      : i % 7 === 6 ? { workOrder: id, ok: false, reason: 'The order is not released.' }
        : { workOrder: id, ok: true, sent: send, requisition: { number: `PR-${id}`, status: send ? 'PENDING_APPROVAL' : 'DRAFT' } })) };
  };
  const out = await raiseOrderRequisitions({ soId: String(so._id), send: true, actor });
  assert.deepEqual(calls.map((c) => c.n), [50, 14], 'more than 50 work orders: none left out');
  assert.equal(calls[0].send, true);
  assert.equal(out.summary.workOrders, 64);
  assert.equal(out.results.length, 64);
  assert.equal(out.summary.raised + out.summary.nothingShort + out.summary.notRaised, 64);
  assert.ok(out.summary.nothingShort > 0 && out.summary.notRaised > 0);
  assert.equal(out.results[0].lineNo, 1);
  assert.equal(out.results[0].workOrder.number, 'WO-1');
  assert.deepEqual(filter.status, { $nin: ['CANCELLED', 'CLOSED', 'COMPLETED'] });
});

test('requisitions are refused for an unconfirmed order and for one with no open work order', async (t) => {
  t.after(() => { restore(); resetSeams(); });
  resetSeams();
  const draft = draftOrder().toObject();
  stub(mongoose.model('SalesOrder'), 'findById', () => chain(draft));
  await assert.rejects(raiseOrderRequisitions({ soId: String(draft._id), actor }), /not confirmed yet/);
  const so = draftOrder({ confirmed: true }).toObject();
  stub(mongoose.model('SalesOrder'), 'findById', () => chain(so));
  stub(mongoose.model('WorkOrder'), 'find', () => chain([]));
  await assert.rejects(raiseOrderRequisitions({ soId: String(so._id), actor }), /no open work order yet/);
});

test('punching from the BOQ with its price list: listed rates cited, a typed one MANUAL, the discount on every line, 7 sub-panels', async (t) => {
  t.after(() => { restore(); resetSeams(); });
  resetSeams();
  let payload; let saved;
  seams.punchManual = async (args) => { payload = args.payload; return { order: { _id: oid(), number: 'SO-NEW', lines: payload.lines } }; };
  seams.saveSheets = async (order, entries) => { saved = entries; };
  const product = String(oid());
  const types = { 'PCC panel': product, 'APFC panel': product, 'UPS SDB': product, LDB: product, 'UPS PDB': product };
  const disc = 14.5460590587;
  await createOrderFromBoq({
    buffer: book(BOQ), filename: 'boq.xlsx', priceBuffer: book([['PRICE', PO]]), priceFilename: 'po.xlsx', actor,
    body: { customer: String(oid()), products: types, discountPercent: disc, lines: [{ sheet: 'LDB', rate: 650000 }, { sheet: 'UPS SDB-11.2', include: false }] },
  });
  const by = Object.fromEntries(payload.lines.map((l) => [l.panel.boq.sheet, l]));
  assert.equal(payload.lines.length, BOQ.length - 1, 'a panel left off is not ordered');
  assert.equal(by['UPS SDB-11.2'], undefined);
  assert.equal(by['UPS SDB-12-1-7'].quantity, 7);
  assert.equal(by['UPS SDB-12-1-7'].rate, 492210.20, 'no rate sent: the listed rate is used');
  assert.equal(by['UPS SDB-12-1-7'].panel.price.source, 'PRICE_LIST');
  assert.equal(by['UPS SDB-12-1-7'].panel.price.row, 10);
  assert.equal(by.LDB.rate, 650000);
  assert.equal(by.LDB.panel.price.source, 'MANUAL');
  assert.equal(by.LDB.panel.price.listRate, 660890.65);
  assert.ok(payload.lines.every((l) => l.discountPercent === disc));
  assert.match(payload.remarks, /Prices from po\.xlsx \("PRICE"\): 8 line\(s\) at the listed rate, 1 typed; discount 14\.5460590587%/);
  assert.equal(saved.length, payload.lines.length);
});

test('the default export carries the new actions', () => {
  for (const k of ['previewOrderPrices', 'applyOrderPrices', 'raiseOrderRequisitions', 'repriceMode', 'boqPricing']) assert.equal(typeof po[k], 'function');
});
