import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computePosition, lineRate } from '../../src/services/procurement/poPosition.js';
import { evaluateMatch, grnAvailability, postingPreview, financialYear, invoiceKey } from '../../src/services/procurement/invoiceMatch.js';
import { needsInspection } from '../../src/services/procurement/receiving.js';

/* Pure rules: no database. cd backend && node --test test/procurement/*.test.js */

const L1 = 'a'.repeat(24);
const po = { _id: 'p', number: 'PO/2026/00031', status: 'APPROVED', lines: [{ _id: L1, item: { _id: 'i1', sku: 'CRGO-0.27' }, quantity: 10, rate: 100, taxRate: 18 }] };
const grn = (number, status, qcStatus, lines, postedAt) => ({ _id: number, number, status, qcStatus, postedAt, lines: lines.map((l, i) => ({ _id: `${number}-${i}`, purchaseOrderLine: L1, ...l })) });

test('order 10, supplier sends 5 now and 5 later: every stage is counted once', () => {
  let p = computePosition({ po, gateEntries: [{ gateStatus: 'OPEN', lines: [{ purchaseOrderLine: L1, documentQty: 5, receivedQty: 0 }] }] });
  assert.deepEqual([p.lines[0].atGate, p.lines[0].pending, p.lines[0].receivable], [5, 10, 5], 'the 5 at the gate are reserved');

  p = computePosition({ po, grns: [grn('GRN1', 'DRAFT', 'PENDING', [{ receivedQty: 5, acceptedQty: 0, inspectionRequired: true }])] });
  assert.deepEqual([p.lines[0].inQc, p.lines[0].receivable, p.receiptState], [5, 5, 'PARTIAL']);

  p = computePosition({ po, grns: [grn('GRN1', 'POSTED', 'PARTIAL', [{ receivedQty: 5, acceptedQty: 4, rejectedQty: 1, inspectionRequired: true }])] });
  assert.deepEqual([p.lines[0].accepted, p.lines[0].rejected, p.lines[0].pending, p.lines[0].receivable], [4, 1, 6, 6], 'a rejected unit is still owed');
  assert.equal(p.totals.accepted, 400);
  assert.equal(p.totals.pending, 600);
});

test('supplier refuses the rest: short-close brings the PO to zero pending and the money balances', () => {
  const grns = [grn('GRN1', 'POSTED', 'PASSED', [{ receivedQty: 5, acceptedQty: 5 }])];
  const closures = [{ purchaseOrderLine: L1, type: 'SHORT_CLOSE', qty: 5 }];
  const p = computePosition({ po, grns, closures });
  assert.equal(p.lines[0].pending, 0);
  assert.equal(p.lines[0].status, 'SHORT_CLOSED');
  assert.equal(p.receiptState, 'SHORT_CLOSED');
  assert.deepEqual([p.totals.ordered, p.totals.accepted, p.totals.shortClosed, p.totals.pending], [1000, 500, 500, 0]);
  assert.equal(p.totals.balanced, true, 'ordered = received + pending + short-closed');
  const reopened = computePosition({ po, grns, closures: [...closures, { purchaseOrderLine: L1, type: 'REOPEN', qty: 2 }] });
  assert.deepEqual([reopened.lines[0].pending, reopened.receiptState], [2, 'PARTIAL']);
});

test('turned-away and closed gate entries reserve nothing; a short count is not left at the gate', () => {
  const p = computePosition({ po, gateEntries: [
    { gateStatus: 'TURNED_AWAY', lines: [{ purchaseOrderLine: L1, documentQty: 10 }] },
    { gateStatus: 'RECEIVED', lines: [{ purchaseOrderLine: L1, documentQty: 5, receivedQty: 4, discrepancyQty: 1 }] },
  ] });
  assert.equal(p.lines[0].atGate, 0);
});

test('net rate includes the line discount', () => {
  assert.equal(lineRate({ rate: 200, discountPct: 10 }), 180);
  assert.equal(lineRate({ rate: 200, discountPct: 10, netRate: 175 }), 175);
});

test('three-way match: clean, quantity, price, tax, total and charges', () => {
  const grns = [grn('GRN1', 'POSTED', 'PASSED', [{ receivedQty: 4, acceptedQty: 4 }], '2026-10-01'), grn('GRN2', 'POSTED', 'PASSED', [{ receivedQty: 5, acceptedQty: 5 }], '2026-10-04')];
  const position = computePosition({ po, grns });
  const base = { invoiceNo: 'INV-77', lines: [{ purchaseOrderLine: L1, qty: 9, rate: 100, taxRate: 18 }], invoiceTotal: 1062 };

  let m = evaluateMatch({ position, grns, input: base });
  assert.equal(m.status, 'MATCHED');
  assert.deepEqual(m.lines[0].allocations.map((a) => [a.grnNumber, a.qty]), [['GRN1', 4], ['GRN2', 5]], 'oldest receipt first');
  const posting = postingPreview(m);
  assert.equal(posting.balanced, true);
  assert.equal(posting.rows[0].debit, 900);

  m = evaluateMatch({ position, grns, input: { ...base, lines: [{ purchaseOrderLine: L1, qty: 10, rate: 100, taxRate: 18 }], invoiceTotal: 1180 } });
  assert.deepEqual(m.exceptions.map((e) => e.code), ['QTY'], 'billed for 10, only 9 accepted');

  m = evaluateMatch({ position, grns, input: { ...base, lines: [{ purchaseOrderLine: L1, qty: 9, rate: 102, taxRate: 18 }], invoiceTotal: 1083.24 } });
  assert.deepEqual(m.exceptions.map((e) => e.code), ['PRICE']);
  assert.equal(m.priceVarianceTotal, 18);
  assert.equal(postingPreview(m).balanced, true, 'variance carried to its own account');

  m = evaluateMatch({ position, grns, input: { ...base, lines: [{ purchaseOrderLine: L1, qty: 9, rate: 100.3, taxRate: 18 }], invoiceTotal: 1065.19 } });
  assert.equal(m.status, 'MATCHED', '0.3% is within the 0.5% tolerance');

  m = evaluateMatch({ position, grns, input: { ...base, lines: [{ purchaseOrderLine: L1, qty: 9, rate: 100, taxRate: 12 }], invoiceTotal: 1008 } });
  assert.deepEqual(m.exceptions.map((e) => e.code), ['TAX']);

  m = evaluateMatch({ position, grns, input: { ...base, invoiceTotal: 1100 } });
  assert.deepEqual(m.exceptions.map((e) => e.code), ['TOTAL']);

  m = evaluateMatch({ position, grns, input: { ...base, freight: 500, invoiceTotal: 1562 } });
  assert.deepEqual(m.exceptions.map((e) => e.code), ['CHARGES']);
});

test('already invoiced receipts are not allocated twice', () => {
  const grns = [grn('GRN1', 'POSTED', 'PASSED', [{ receivedQty: 4, acceptedQty: 4 }], '2026-10-01'), grn('GRN2', 'POSTED', 'PASSED', [{ receivedQty: 5, acceptedQty: 5 }], '2026-10-04')];
  const earlier = { status: 'MATCHED', lines: [{ purchaseOrderLine: L1, qty: 4, value: 400, poValue: 400, allocations: [{ grnLine: 'GRN1-0', qty: 4 }] }] };
  assert.deepEqual(grnAvailability({ grns, matches: [earlier] }).map((a) => [a.grnNumber, a.free]), [['GRN2', 5]]);
  const position = computePosition({ po, grns, matches: [earlier] });
  assert.equal(position.lines[0].billable, 5);
  assert.equal(position.totals.grni, 500, 'received 900, invoiced 400 at PO rate');
});

test('who goes to incoming QC, and the financial year', () => {
  assert.equal(needsInspection({ type: 'RAW_MATERIAL' }), true);
  assert.equal(needsInspection({ type: 'CONSUMABLE' }), false);
  assert.equal(needsInspection({ type: 'CONSUMABLE', inspectionRequired: true }), true);
  assert.equal(needsInspection({ type: 'RAW_MATERIAL', qcRequired: false }), false, 'the item master can opt out');
  assert.equal(needsInspection({ category: 'Bought-out', type: 'COMPONENT' }, { IQC_ITEM_TYPES: 'RAW,COMPONENT' }), true);
  assert.equal(financialYear('2026-10-06'), '2026-27');
  assert.equal(financialYear('2027-03-31'), '2026-27');
  assert.equal(financialYear('2027-04-01'), '2027-28');
  assert.equal(invoiceKey('inv/26-27/0077'), 'INV26270077');
});
