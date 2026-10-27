import test from 'node:test';
import assert from 'node:assert/strict';
import { planAmendment, committedOf, splitAllocations, excessAllocated } from '../../src/services/procurement/poAmendment.js';
import { computePosition } from '../../src/services/procurement/poPosition.js';

/*
 * PO with two lines, intra-state (CGST + SGST):
 *   L1  10 × 100, GST 18%    — 6 received on a posted GRN, 4 billed
 *   L2   5 × 200, GST 18%    — nothing received
 */
const L1 = 'aaaaaaaaaaaaaaaaaaaaaaa1';
const L2 = 'aaaaaaaaaaaaaaaaaaaaaaa2';
const MR = 'bbbbbbbbbbbbbbbbbbbbbbb1';
const line = (o) => ({ discountPct: 0, receivedQty: 0, cancelledQty: 0, billedQty: 0, ...o });
const basePo = () => ({
  _id: 'po1', number: 'PO/2026/00001', status: 'PARTIAL', supplyType: 'INTRA', revision: 0, freight: 0, otherCharges: 0,
  lines: [
    line({ _id: L1, item: { _id: 'i1', sku: 'CU-01', name: 'Copper strip' }, quantity: 10, rate: 100, taxRate: 18, taxableValue: 1000, taxAmount: 180, cgstAmount: 90, sgstAmount: 90, igstAmount: 0, lineTotal: 1180, receivedQty: 6,
      allocations: [{ materialRequest: MR, materialRequestNumber: 'MR/1', materialRequestLine: 'ml1', quantity: 10, releasedQty: 0 }] }),
    line({ _id: L2, item: { _id: 'i2', sku: 'BB-02', name: 'Busbar' }, quantity: 5, rate: 200, taxRate: 18, taxableValue: 1000, taxAmount: 180, cgstAmount: 90, sgstAmount: 90, igstAmount: 0, lineTotal: 1180 }),
  ],
  subTotal: 2000, discountTotal: 0, taxTotal: 360, cgstTotal: 180, sgstTotal: 180, igstTotal: 0, roundOff: 0, grandTotal: 2360,
});
const facts = {
  grns: [{ _id: 'g1', status: 'POSTED', lines: [{ purchaseOrderLine: L1, item: 'i1', receivedQty: 6, acceptedQty: 6 }] }],
  bills: [{ _id: 'b1', number: 'VB-1', status: 'POSTED', grandTotal: 472, amountPaid: 0, outstanding: 472, lines: [{ _id: 'bl1', rate: 100 }], grnLinks: [{ billLine: 'bl1', poLine: L1, quantity: 4 }] }],
};
const positionOf = (po) => computePosition({ po, ...facts });
const reason = 'Supplier revised price for the remaining quantity';

test('the floor: received, in process, closed and billed quantity', () => {
  const po = basePo();
  const p = positionOf(po).lines.find((l) => l._id === L1);
  const c = committedOf(po.lines[0], p);
  assert.equal(c.accepted, 6);
  assert.equal(c.billed, 4);
  assert.equal(c.floor, 6);
});

test('authority-independent checks: reason, status, unknown line, nothing changed', () => {
  const po = basePo();
  assert.match(planAmendment({ po, position: positionOf(po), changes: [{ line: L2, quantity: 6 }], reason: 'short' }).problems.join(' '), /at least 10 characters/);
  assert.match(planAmendment({ po: { ...po, status: 'CANCELLED' }, position: positionOf(po), changes: [{ line: L2, quantity: 6 }], reason }).problems.join(' '), /only an approved purchase order/);
  assert.match(planAmendment({ po: { ...po, status: 'DRAFT' }, position: positionOf(po), changes: [{ line: L2, quantity: 6 }], reason }).problems.join(' '), /only an approved/);
  assert.match(planAmendment({ po, position: positionOf(po), changes: [{ line: 'cccccccccccccccccccccccc', quantity: 6 }], reason }).problems.join(' '), /not on this purchase order/);
  assert.match(planAmendment({ po, position: positionOf(po), changes: [{ line: L2, quantity: 5 }], reason }).problems.join(' '), /Nothing is different/);
  assert.match(planAmendment({ po, position: positionOf(po), changes: [{ line: L2, quantity: 6 }, { line: L2, rate: 1 }], reason }).problems.join(' '), /appears twice/);
});

test('quantity cannot go below what is received / billed; invalid numbers are refused', () => {
  const po = basePo();
  const out = planAmendment({ po, position: positionOf(po), changes: [{ line: L1, quantity: 5 }], reason });
  assert.match(out.problems.join(' '), /cannot go below 6 \(6 received, 4 billed\)/);
  assert.match(planAmendment({ po, position: positionOf(po), changes: [{ line: L2, quantity: -1 }], reason }).problems.join(' '), /quantity: at least 0/);
  assert.match(planAmendment({ po, position: positionOf(po), changes: [{ line: L2, rate: 0 }], reason }).problems.join(' '), /rate: at least/);
  assert.match(planAmendment({ po, position: positionOf(po), changes: [{ line: L2, taxRate: 50 }], reason }).problems.join(' '), /GST rate: at most 40/);
  assert.match(planAmendment({ po, position: positionOf(po), changes: [{ line: L2, quantity: 'ten' }], reason }).problems.join(' '), /give a number/);
  assert.equal(planAmendment({ po, position: positionOf(po), changes: [{ line: L1, quantity: 6 }, { line: L2, quantity: 0 }], reason }).problems.length, 0);
});

test('a quantity change on an unreceived line: in place, totals and GST split recomputed', () => {
  const po = basePo();
  const out = planAmendment({ po, position: positionOf(po), changes: [{ line: L2, quantity: 8 }], reason });
  assert.deepEqual(out.problems, []);
  assert.equal(out.lines.length, 2);
  const l2 = out.lines.find((l) => l._id === L2);
  assert.equal(l2.quantity, 8);
  assert.equal(l2.lineTotal, 1888);
  assert.equal(out.totals.grandTotal, 3068);
  assert.equal(out.totals.cgstTotal, 234);
  assert.equal(out.totals.sgstTotal, 234);
  assert.equal(out.impact.grandTotal, 708);
  assert.equal(out.impact.taxTotal, 108);
  assert.equal(out.lineChanges.length, 1);
  assert.deepEqual(out.lineChanges[0].quantity, { from: 5, to: 8 });
  assert.equal(out.lineChanges[0].difference, 708);
  assert.equal(out.before.grandTotal, 2360);
  assert.equal(out.after.grandTotal, 3068);
  assert.equal(out.after.revision, 1);
});

test('a price change on a part-received line splits it: received quantity keeps its price', () => {
  const po = basePo();
  const out = planAmendment({ po, position: positionOf(po), changes: [{ line: L1, rate: 110 }], reason, actorId: 'u1' });
  assert.deepEqual(out.problems, []);
  assert.equal(out.lines.length, 3);
  const kept = out.lines.find((l) => l._id === L1);
  const added = out.lines.find((l) => l._new);
  assert.equal(kept.quantity, 6);
  assert.equal(kept.rate, 100);
  assert.equal(added.quantity, 4);
  assert.equal(added.rate, 110);
  assert.equal(added.receivedQty, 0);
  /* requisition allocation follows: 6 stay on the old line, 4 move to the new one */
  assert.equal(kept.allocations[0].quantity, 6);
  assert.equal(added.allocations[0].quantity, 4);
  assert.equal(added.allocations[0].materialRequestNumber, 'MR/1');
  /* money: 4 × 10 more + 18% */
  assert.equal(out.impact.subTotal, 40);
  assert.equal(out.impact.grandTotal, 47);
  assert.deepEqual(out.lineChanges.map((c) => c.kind), ['SPLIT', 'ADDED_BY_SPLIT']);
  assert.match(out.lineChanges[0].note, /6 stay at the old price/);
});

test('a GST change records an override with the amendment reason', () => {
  const po = basePo();
  const out = planAmendment({ po, position: positionOf(po), changes: [{ line: L2, taxRate: 12 }], reason, actorId: 'u1' });
  const l2 = out.lines.find((l) => l._id === L2);
  assert.equal(l2.taxSource, 'OVERRIDE');
  assert.equal(l2.taxOverrideReason, reason);
  assert.equal(out.impact.taxTotal, -60);
});

test('a price change on a fully received line is refused (settled on the bill)', () => {
  const po = basePo();
  po.lines[0].quantity = 6;
  const out = planAmendment({ po, position: positionOf(po), changes: [{ line: L1, rate: 120 }], reason });
  assert.match(out.problems.join(' '), /a new price would apply to nothing/);
});

test('allocations: split and the excess given back when a quantity drops', () => {
  const { stay, move } = splitAllocations([{ materialRequest: 'm1', quantity: 6, releasedQty: 0 }, { materialRequest: 'm2', quantity: 4, releasedQty: 1 }], 7);
  assert.deepEqual(stay.map((a) => a.quantity), [6, 2]);
  assert.deepEqual(move.map((a) => a.quantity), [2]);
  assert.equal(excessAllocated({ quantity: 7, allocations: [{ quantity: 10, releasedQty: 0 }] }), 3);
  assert.equal(excessAllocated({ quantity: 12, allocations: [{ quantity: 10, releasedQty: 0 }] }), 0);
  const po = basePo();
  const out = planAmendment({ po, position: positionOf(po), changes: [{ line: L1, quantity: 7 }], reason });
  assert.equal(excessAllocated(out.lines.find((l) => l._id === L1)), 3);
});

test('a legacy PO without a supply type keeps no CGST/SGST/IGST', () => {
  const po = { ...basePo(), supplyType: undefined, cgstTotal: 0, sgstTotal: 0 };
  const out = planAmendment({ po, position: positionOf(po), changes: [{ line: L2, quantity: 6 }], reason });
  assert.equal(out.totals.cgstTotal + out.totals.sgstTotal + out.totals.igstTotal, 0);
  assert.equal(out.totals.taxTotal, 396);
});
