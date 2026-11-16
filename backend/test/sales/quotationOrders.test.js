import test from 'node:test';
import assert from 'node:assert/strict';
import { positionOf, planOrder, statusFor, resolveDelivery, customerAddress } from '../../src/services/quotationOrders.js';

const id = (n) => `64b0000000000000000000${String(n).padStart(2, '0')}`;
const quote = {
  _id: id(1),
  lines: [
    { _id: id(11), productName: '250 kVA transformer', quantity: 5, rate: 500000, taxRate: 18, discountAmount: 50000 },
    { _id: id(12), productName: 'Marshalling box', quantity: 2, rate: 20000, taxRate: 18, discountPercent: 10 },
  ],
  freightCharges: 50000, packingCharges: 0, otherCharges: 1000,
};
const order = (lines, extra = {}) => ({ _id: id(90 + lines.length), number: 'SO/T', quotationLinesTracked: true, lines, ...extra });

test('nothing ordered: the whole quotation is the balance', () => {
  const p = positionOf(quote, []);
  assert.equal(p.state, 'NONE');
  assert.equal(p.open, true);
  assert.deepEqual(p.lines.map((l) => [l.quoted, l.ordered, l.balance]), [[5, 0, 5], [2, 0, 2]]);
  assert.equal(statusFor(p), 'ACCEPTED');
});

test('two of five transformers ordered: partly ordered, the balance stays open', () => {
  const p = positionOf(quote, [order([{ quotationLine: id(11), quantity: 2, discountAmount: 20000 }], { freightCharges: 20000 })]);
  assert.equal(p.state, 'PARTIAL');
  assert.equal(p.open, true);
  assert.deepEqual(p.lines.map((l) => l.balance), [3, 2]);
  assert.equal(p.charges.freightCharges.remaining, 30000);
  assert.equal(statusFor(p), 'PARTIALLY_ORDERED');
});

test('everything ordered across two orders: converted (closed for orders)', () => {
  const p = positionOf(quote, [
    order([{ quotationLine: id(11), quantity: 2 }]),
    order([{ quotationLine: id(11), quantity: 3 }, { quotationLine: id(12), quantity: 2 }]),
  ]);
  assert.equal(p.state, 'FULL');
  assert.equal(p.open, false);
  assert.equal(statusFor(p), 'CONVERTED');
});

test('an order from before part orders took the whole quotation', () => {
  const p = positionOf(quote, [{ _id: id(99), number: 'SO/OLD', lines: [{ quantity: 5 }, { quantity: 2 }] }]);
  assert.equal(p.state, 'FULL');
  assert.equal(p.charges.freightCharges.remaining, 0);
});

test('a closed balance closes the quotation', () => {
  const p = positionOf({ ...quote, orderBalanceClosed: { at: new Date(), reason: 'customer dropped the rest' } }, [order([{ quotationLine: id(11), quantity: 1 }])]);
  assert.equal(p.state, 'CLOSED');
  assert.equal(p.open, false);
  assert.equal(statusFor(p), 'CONVERTED');
});

test('plan: a part order copies the line at the quantity asked, scales an amount discount and shares the charges', () => {
  const p = positionOf(quote, []);
  const plan = planOrder({ quote, position: p, request: [{ quotationLine: id(11), quantity: 2 }] });
  assert.equal(plan.lines.length, 1);
  assert.equal(plan.lines[0].quantity, 2);
  assert.equal(String(plan.lines[0].quotationLine), id(11));
  assert.equal(plan.lines[0].discountAmount, 20000);
  assert.equal(plan.takesAll, false);
  // value now 2×5,00,000 − 20,000 = 9,80,000 of a balance of 24,50,000 + 36,000 → 40% of the charges
  assert.ok(plan.charges.freightCharges > 19000 && plan.charges.freightCharges < 21000, String(plan.charges.freightCharges));
});

test('plan: the order completing the balance takes exactly the discount and charges left', () => {
  const first = order([{ quotationLine: id(11), quantity: 2, discountAmount: 20000 }], { freightCharges: 19832.4, otherCharges: 396.65 });
  const p = positionOf(quote, [first]);
  const plan = planOrder({ quote, position: p });
  assert.equal(plan.takesAll, true);
  const t = plan.lines.find((l) => String(l.quotationLine) === id(11));
  assert.equal(t.quantity, 3);
  assert.equal(t.discountAmount, 30000);
  assert.equal(plan.charges.freightCharges, 30167.6);
  assert.equal(plan.charges.otherCharges, 603.35);
});

test('plan: more than the balance is refused, with the numbers', () => {
  const p = positionOf(quote, [order([{ quotationLine: id(11), quantity: 4 }])]);
  assert.throws(() => planOrder({ quote, position: p, request: [{ quotationLine: id(11), quantity: 2 }] }), /2 asked, but only 1 of the 5 quoted are left to order \(4 already ordered\)/);
});

test('plan: a line not on the quotation, or nothing chosen, is refused', () => {
  const p = positionOf(quote, []);
  assert.throws(() => planOrder({ quote, position: p, request: [{ quotationLine: id(55), quantity: 1 }] }), /not on this quotation/);
  assert.throws(() => planOrder({ quote, position: p, request: [{ quotationLine: id(11), quantity: 0 }] }), /at least one line/);
});

test('plan: charges set in the order dialog are taken as given', () => {
  const p = positionOf(quote, []);
  const plan = planOrder({ quote, position: p, request: [{ quotationLine: id(12), quantity: 1 }], charges: { freightCharges: 0, otherCharges: '250' } });
  assert.equal(plan.charges.freightCharges, 0);
  assert.equal(plan.charges.otherCharges, 250);
});

test('delivery address: own, then PI, quotation, lead delivery, lead address, customer', () => {
  const lead = { billingAddress: { line1: 'Plot 7', city: 'Baddi' }, shippingAddress: { line1: 'Site 4', city: 'Nalagarh' } };
  assert.equal(resolveDelivery({ lead }).source, 'LEAD');
  assert.equal(resolveDelivery({ lead }).address.line1, 'Site 4');
  assert.equal(resolveDelivery({ lead: { billingAddress: lead.billingAddress } }).address.line1, 'Plot 7');
  assert.equal(resolveDelivery({ proforma: { shippingAddress: { line1: 'Gate 2' } }, lead }).source, 'PROFORMA');
  assert.equal(resolveDelivery({ own: 'Warehouse B, Ludhiana', lead }).source, 'ORDER');
  const c = { billingAddress: 'Plot 9, Phase 2', city: 'Mohali', state: 'Punjab', stateCode: '03', pincode: '160055', country: 'IN' };
  assert.equal(resolveDelivery({ customer: c }).address.city, 'Mohali');
  assert.equal(customerAddress(c).country, 'India');
  assert.equal(resolveDelivery({}), null);
});
