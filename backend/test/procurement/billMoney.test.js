import test from 'node:test';
import assert from 'node:assert/strict';
import { computePosition, billMoney, billsAsMatches } from '../../src/services/procurement/poPosition.js';

const L1 = 'a1'; const L2 = 'a2';
const po = { _id: 'po', number: 'PO-1', lines: [{ _id: L1, quantity: 10, rate: 650, taxRate: 18 }, { _id: L2, quantity: 10, rate: 650, taxRate: 18 }] };
const grns = [{ _id: 'g', status: 'POSTED', lines: [{ _id: 'gl1', purchaseOrderLine: L1, receivedQty: 10, acceptedQty: 10 }, { _id: 'gl2', purchaseOrderLine: L2, receivedQty: 10, acceptedQty: 10 }] }];
const bill = (o) => ({
  _id: 'b1', number: 'VB-1', status: 'POSTED', grandTotal: 15340, amountPaid: 10000, outstanding: 5340, freight: 1200,
  match: { status: 'OVERRIDDEN', acceptedValue: 'INVOICE', adjustment: -1200 },
  lines: [{ _id: 'bl1', rate: 650 }, { _id: 'bl2', rate: 650 }],
  grnLinks: [{ billLine: 'bl1', poLine: L1, quantity: 10 }, { billLine: 'bl2', poLine: L2, quantity: 10 }], ...o,
});

test('a posted vendor bill is what the PO shows as invoiced, paid and payable', () => {
  const p = computePosition({ po, grns, bills: [bill()] });
  assert.equal(p.totals.billedValue, 13000);
  assert.equal(p.totals.grni, 0);
  assert.equal(p.billingState, 'BILLED');
  assert.equal(p.totals.finance.billedTotal, 15340);
  assert.equal(p.totals.finance.paid, 10000);
  assert.equal(p.totals.finance.payable, 5340);
  assert.equal(p.totals.finance.acceptedDifference, -1200);
  assert.equal(p.totals.finance.charges, 1200);
});

test('a bill not yet posted is shown apart and does not count as invoiced', () => {
  const p = computePosition({ po, grns, bills: [bill({ status: 'APPROVED', amountPaid: 0, outstanding: 15340 })] });
  assert.equal(p.totals.billedValue, 0);
  assert.equal(p.totals.grni, 13000);
  assert.equal(p.totals.finance.billedTotal, 0);
  assert.equal(p.totals.finance.notPosted, 15340);
});

test('an invoice booked both as a match and as a vendor bill counts once', () => {
  const match = { number: 'SIM-1', status: 'BOOKED', vendorBill: 'b1', lines: [{ purchaseOrderLine: L1, qty: 10, value: 6500 }] };
  const p = computePosition({ po, grns, matches: [match], bills: [bill()] });
  assert.equal(p.lines.find((l) => l._id === L1).billed, 10);
});

test('cancelled bills are left out', () => {
  assert.equal(billsAsMatches([bill({ status: 'CANCELLED' })]).length, 0);
  assert.equal(billMoney([bill({ status: 'CANCELLED' })]).bills.length, 0);
});
