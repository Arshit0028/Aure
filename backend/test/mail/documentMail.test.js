import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  textToHtml, factsHtml, orderDetailsHtml, orderAckState, floorPeople, invoiceState, shipmentState,
  shipmentDetailsHtml, rfqState, rfqDetailsHtml,
} from '../../src/services/mail/documentMail.js';

/*
 * Round 122 — the documents the ERP mails (sales order to the customer and to the shop floor, tax
 * invoice, dispatch / delivery, RFQ): what the person types, the details the ERP adds, when each can
 * go, and who on the shop floor gets an order.
 */

const id = (n) => `64b0000000000000000000${String(n).padStart(2, '0')}`;
const role = (code, permissions = []) => ({ code, permissions });

test('what the person types is text: escaped, paragraphs and line breaks kept', () => {
  assert.equal(textToHtml(''), '');
  assert.equal(textToHtml('   \n  '), '');
  const h = textToHtml('Dear Sir,\r\n\r\nPlease find <b>attached</b> & check.\nRegards,\nRiya');
  assert.equal((h.match(/<p /g) || []).length, 2);
  assert.match(h, /Please find &lt;b&gt;attached&lt;\/b&gt; &amp; check\.<br>Regards,<br>Riya/);
  assert.doesNotMatch(h, /<b>/);
  assert.doesNotMatch(textToHtml('<script>alert(1)</script>'), /<script>/);
});

test('fact blocks leave out empty rows and escape values', () => {
  assert.equal(factsHtml('Order', [['A', ''], ['B', null], ['C', '  ']]), '');
  const h = factsHtml('Order', [['Customer', 'A & B <Ltd>'], ['Empty', '']]);
  assert.match(h, /A &amp; B &lt;Ltd&gt;/);
  assert.doesNotMatch(h, /Empty/);
});

const order = {
  number: 'SO-26-0042', status: 'APPROVED', date: new Date('2026-12-01T06:00:00Z'), promisedDate: new Date('2026-12-20T06:00:00Z'),
  customer: { name: 'Acme Power', code: 'C-01' }, customerPoNumber: 'PO-77', currency: 'INR',
  owner: { name: 'Riya Sales', phone: '98100 00000' },
  lines: [
    { _id: id(1), productName: '630 kVA transformer', productCode: 'TR-630', voltageRatio: '11/0.433 kV', quantity: 2, uom: { code: 'NOS' }, rate: 1250000, lineTotal: 2500000 },
    { _id: id(2), productName: 'LT panel', quantity: 1, uom: { code: 'SET' }, rate: 480000, lineTotal: 480000, specSheet: [{ label: 'Feeders', value: '12' }] },
  ],
  taxableValue: 2980000, taxTotal: 536400, grandTotal: 3516400,
};

test('order details: the customer copy carries prices, the shop floor copy never does', () => {
  const customer = orderDetailsHtml(order, { confirmed: true, prices: true });
  assert.match(customer, /SO-26-0042/);
  assert.match(customer, /Rate/);
  assert.match(customer, /Order total/);
  assert.match(customer, /25,00,000/);
  assert.match(customer, /Voltage ratio: 11\/0\.433 kV/);
  assert.match(customer, /Feeders: 12/);

  const floor = orderDetailsHtml(order, { confirmed: false, prices: false, floors: (l) => (l._id === id(1) ? 'Transformer' : 'LT Panel') });
  assert.match(floor, /630 kVA transformer/);
  assert.match(floor, /Shop floor/);
  assert.match(floor, /Transformer/);
  assert.match(floor, /LT Panel/);
  assert.match(floor, /not confirmed yet/);
  for (const money of ['Rate', 'Amount', 'Order total', 'Taxable value', '₹', '12,50,000', '25,00,000', '4,80,000', '35,16,400']) {
    assert.ok(!floor.includes(money), `the shop floor mail must not carry "${money}"`);
  }
});

test('the customer acknowledgement goes only for an approved or confirmed order', () => {
  assert.deepEqual(orderAckState({ number: 'SO-1', status: 'APPROVED' }, false), { sendable: true });
  assert.deepEqual(orderAckState({ number: 'SO-1', status: 'IN_PRODUCTION' }, true), { sendable: true });
  const draft = orderAckState({ number: 'SO-1', status: 'PENDING_APPROVAL' }, false);
  assert.equal(draft.sendable, false);
  assert.match(draft.reason, /pending approval — the acknowledgement goes to the customer once the order is approved or confirmed/);
  assert.equal(orderAckState({ number: 'SO-1', status: 'CANCELLED' }, true).sendable, false);
  assert.equal(orderAckState({ number: 'SO-1', status: 'REJECTED' }, false).sendable, false);
});

test('shop floor people: chosen by the rules that decide who sees the work orders', () => {
  const plantA = id(90); const plantB = id(91);
  const users = [
    { _id: id(10), name: 'Tara Transformer', email: 'tara@nemrgroup.com', roles: [role('PRODUCTION_PLANNER')], shopfloors: ['TRANSFORMER'] },
    { _id: id(11), name: 'Lalit LT', email: 'lalit@nemrgroup.com', roles: [role('PRODUCTION_OPERATOR')], shopfloors: ['LT_PANEL'] },
    { _id: id(12), name: 'Omar Other', email: 'omar@nemrgroup.com', roles: [role('PRODUCTION_OPERATOR')], shopfloors: ['OTHER'] },
    { _id: id(13), name: 'Manu No Floor', email: 'MANU@nemrgroup.com', roles: [role('PRODUCTION_MANAGER')], shopfloors: [] },
    { _id: id(14), name: 'Sam Sales', email: 'sam@nemrgroup.com', roles: [role('SALES', ['sales.update'])], shopfloors: ['TRANSFORMER'] },
    { _id: id(15), name: 'Ada Admin', email: 'ada@nemrgroup.com', roles: [role('ADMIN', ['*'])], shopfloors: [] },
    { _id: id(16), name: 'Gone Planner', email: 'gone@nemrgroup.com', isActive: false, roles: [role('PRODUCTION_PLANNER')], shopfloors: ['TRANSFORMER'] },
    { _id: id(17), name: 'No Mail', email: '', roles: [role('PRODUCTION_PLANNER')], shopfloors: ['TRANSFORMER'] },
    { _id: id(18), name: 'Invalid Mail', email: 'x@factory.invalid', roles: [role('PRODUCTION_PLANNER')], shopfloors: ['TRANSFORMER'] },
    { _id: id(19), name: 'Other Plant', email: 'op@nemrgroup.com', roles: [role('PRODUCTION_PLANNER')], shopfloors: ['TRANSFORMER'] },
    { _id: id(20), name: 'Same Plant', email: 'sp@nemrgroup.com', roles: [role('PRODUCTION_PLANNER')], shopfloors: ['TRANSFORMER'] },
    { _id: id(21), name: 'No Plant Record', email: 'npr@nemrgroup.com', roles: [role('PRODUCTION_PLANNER')], shopfloors: ['TRANSFORMER'] },
    { _id: id(22), name: 'Perm Only', email: 'perm@nemrgroup.com', roles: [role('CUSTOM', [])], extraPermissions: ['production.update'] },
    { _id: id(23), name: 'Denied', email: 'denied@nemrgroup.com', roles: [role('CUSTOM', ['production.update'])], deniedPermissions: ['production.update'], shopfloors: ['TRANSFORMER'] },
    { _id: id(24), name: 'Me Sender', email: 'me@nemrgroup.com', roles: [role('PRODUCTION_PLANNER')], shopfloors: ['TRANSFORMER'] },
    { _id: id(25), name: 'Mgmt On Floor', email: 'mg@nemrgroup.com', roles: [role('MANAGEMENT', ['production.approve'])], shopfloors: ['TRANSFORMER'] },
    { _id: id(26), name: 'Every Plant Role', email: 'epr@nemrgroup.com', roles: [role('PRODUCTION_PLANNER'), role('AUDITOR')], shopfloors: ['TRANSFORMER'] },
  ];
  const all = { allPlants: true };
  const access = new Map([
    [id(10), all], [id(11), all], [id(12), all], [id(13), all], [id(14), all], [id(16), all], [id(17), all], [id(18), all],
    [id(19), { plants: [plantB] }], [id(20), { plants: [plantA] }], [id(22), all], [id(23), all], [id(24), all], [id(25), all],
  ]);
  const { people, noFloor } = floorPeople(users, { floors: ['TRANSFORMER', 'CSS'], plant: plantA, excludeId: id(24), access, unrestricted: ['AUDITOR'] });
  assert.deepEqual(people.map((p) => p.email).sort(), ['epr@nemrgroup.com', 'mg@nemrgroup.com', 'perm@nemrgroup.com', 'sp@nemrgroup.com', 'tara@nemrgroup.com'].sort());
  /* People on a named floor first; someone who sees every floor (no floor role, no floors) after them. */
  assert.equal(people[people.length - 1].email, 'perm@nemrgroup.com');
  assert.equal(people[people.length - 1].everyFloor, true);
  assert.deepEqual(people.find((p) => p.email === 'tara@nemrgroup.com').floors, ['TRANSFORMER']);
  /* A production manager with no floor set sees no floor's work: not mailed, but named. Admins are not. */
  assert.deepEqual(noFloor.map((p) => p.email), ['manu@nemrgroup.com']);

  /* Without a plant on the order, plant access does not narrow. */
  const lt = floorPeople(users, { floors: ['LT_PANEL'] });
  assert.deepEqual(lt.people.map((p) => p.email).sort(), ['lalit@nemrgroup.com', 'perm@nemrgroup.com']);
  /* "Other" is its own floor, as in the access rules. */
  assert.deepEqual(floorPeople(users, { floors: ['CSS'] }).people.map((p) => p.email), ['perm@nemrgroup.com']);
  assert.deepEqual(floorPeople(users, { floors: ['OTHER'] }).people.map((p) => p.email).sort(), ['omar@nemrgroup.com', 'perm@nemrgroup.com']);
  assert.deepEqual(floorPeople([], { floors: ['LT_PANEL'] }), { people: [], noFloor: [] });
});

test('invoice: only a posted tax invoice is mailed', () => {
  assert.deepEqual(invoiceState({ number: 'SI-1', status: 'POSTED' }), { sendable: true });
  assert.match(invoiceState({ number: 'SI-1', status: 'DRAFT' }).reason, /only a posted tax invoice is mailed/);
  assert.equal(invoiceState({ number: 'SI-1', status: 'CANCELLED' }).sendable, false);
  assert.equal(invoiceState(null).sendable, false);
});

test('shipment: dispatch mail once the goods leave, delivery mail once delivered', () => {
  for (const status of ['DRAFT', 'PLANNED', 'PACKED', 'CLEARED']) {
    assert.equal(shipmentState({ number: 'SH-1', status }, 'SHIPMENT_DISPATCHED').sendable, false, status);
    assert.equal(shipmentState({ number: 'SH-1', status }, 'SHIPMENT_DELIVERED').sendable, false, status);
  }
  assert.equal(shipmentState({ number: 'SH-1', status: 'POSTED' }, 'SHIPMENT_DISPATCHED').sendable, true);
  assert.equal(shipmentState({ number: 'SH-1', status: 'POSTED' }, 'SHIPMENT_DELIVERED').sendable, false);
  assert.equal(shipmentState({ number: 'SH-1', status: 'COMPLETED' }, 'SHIPMENT_DISPATCHED').sendable, true);
  assert.equal(shipmentState({ number: 'SH-1', status: 'COMPLETED' }, 'SHIPMENT_DELIVERED').sendable, true);
});

test('shipment details: transport for dispatch, receipt for delivery, the invoice only once posted', () => {
  const sh = {
    number: 'SH-26-0007', salesOrderNumber: 'SO-26-0042', challanNumber: 'DC-26-0003', mode: 'TRANSPORTER', transporter: 'Fast Freight',
    vehicleNumber: 'HR55 AB 1234', lrNumber: 'LR-9', driverName: 'Ram', driverPhone: '99999 00000', dispatchedAt: new Date('2026-12-05T05:00:00Z'),
    deliveredAt: new Date('2026-12-07T09:30:00Z'), acknowledgement: { name: 'Store keeper Mohan', remarks: 'All OK' },
    lines: [{ name: '630 kVA transformer', sku: 'TR-630', quantity: 2, uom: 'NOS' }],
  };
  const d = shipmentDetailsHtml(sh, { so: { customerPoNumber: 'PO-77' }, inv: { number: 'SI-26-0001', status: 'DRAFT' } });
  assert.match(d, /HR55 AB 1234/);
  assert.match(d, /Fast Freight/);
  assert.match(d, /DC-26-0003/);
  assert.match(d, /PO-77/);
  assert.doesNotMatch(d, /SI-26-0001/);
  assert.doesNotMatch(d, /Received by/);
  const posted = shipmentDetailsHtml(sh, { inv: { number: 'SI-26-0001', status: 'POSTED' }, delivered: true });
  assert.match(posted, /SI-26-0001/);
  assert.match(posted, /Received by/);
  assert.match(posted, /Store keeper Mohan/);
  assert.match(posted, /All OK/);
});

test('RFQ: no prices, one supplier per mail, not when closed', () => {
  const rfq = { number: 'RFQ-26-0011', status: 'SENT', dueDate: new Date('2026-12-15T06:00:00Z'), lines: [{ item: { name: 'Copper strip', sku: 'CU-25x3' }, quantity: 150, uom: { code: 'KG' }, specification: 'EC grade' }] };
  assert.deepEqual(rfqState(rfq), { sendable: true });
  assert.equal(rfqState({ ...rfq, status: 'CLOSED' }).sendable, false);
  assert.equal(rfqState({ ...rfq, status: 'CANCELLED' }).sendable, false);
  assert.match(rfqState({ ...rfq, lines: [] }).reason, /has no lines/);
  const h = rfqDetailsHtml(rfq);
  assert.match(h, /Copper strip/);
  assert.match(h, /Specification: EC grade/);
  assert.match(h, /150/);
  assert.doesNotMatch(h, /Rate|₹|Amount/);
});
