import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanInvoiceShipTo, invoiceShipToSnapshot } from '../../src/services/invoiceShipTo.js';

const states = { '02': 'Himachal Pradesh', '06': 'Haryana' };
const buyer = { name: 'Buyer Ltd', gstin: '06BUYER12345678', billingAddress: 'Permanent office', shippingAddress: 'Default warehouse' };
const a = { shipToAddress: 'Site A, Solan', shipToStateCode: '02', shipToPincode: '173212' };
const b = { shipToAddress: 'Site B, Panchkula', shipToStateCode: '06', shipToPincode: '134109' };

test('different invoices keep separate delivery sites and buyer is untouched', () => {
  const before = { ...buyer };
  const one = invoiceShipToSnapshot(a, buyer, states);
  const two = invoiceShipToSnapshot(b, buyer, states);
  assert.deepEqual(one.addressLines, ['Site A, Solan', 'Himachal Pradesh 173212']);
  assert.deepEqual(two.addressLines, ['Site B, Panchkula', 'Haryana 134109']);
  assert.equal(one.stateCode, '02');
  assert.equal(one.name, 'Buyer Ltd');
  assert.equal(one.gstin, undefined);
  assert.deepEqual(buyer, before);
  buyer.shippingAddress = 'Changed warehouse';
  assert.equal(one.addressLines[0], 'Site A, Solan');
  assert.equal(invoiceShipToSnapshot({}, buyer, states), null);
});

test('site validation rejects malformed, incomplete and oversized inputs', () => {
  assert.throws(() => cleanInvoiceShipTo({ ...a, shipToPincode: '012345' }, {}, states), /PIN/);
  assert.throws(() => cleanInvoiceShipTo({ ...a, shipToStateCode: 'constructor' }, {}, states), /GST state/);
  assert.throws(() => cleanInvoiceShipTo({ ...a, shipToAddress: 'x'.repeat(301) }, {}, states), /300/);
  assert.throws(() => cleanInvoiceShipTo({ ...a, shipToAddress: 'A\nB\nC\nD\nE' }, {}, states), /four/);
  assert.throws(() => cleanInvoiceShipTo({ ...a, shipToAddress: '' }, {}, states), /site/);
  assert.equal(cleanInvoiceShipTo({ shipToPincode: '173211' }, a, states).shipToPincode, '173211');
});
