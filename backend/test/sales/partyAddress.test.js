import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseAddress, formatAddress, customerFieldsFromLead } from '../../src/services/partyAddress.js';

test('an address from the lead form is trimmed and the state code is filled from the state', () => {
  const a = normaliseAddress({ line1: '  Plot 12, Sector 5 ', city: 'Baddi', state: 'Himachal Pradesh', pincode: '173 205', country: '' });
  assert.deepEqual(a, { line1: 'Plot 12, Sector 5', city: 'Baddi', state: 'Himachal Pradesh', stateCode: '02', pincode: '173205', country: 'India' });
});

test('a state code fills the state name', () => {
  assert.equal(normaliseAddress({ line1: 'X', stateCode: '7' }).state, 'Delhi');
});

test('nothing filled in is no address, not an empty object', () => {
  assert.equal(normaliseAddress({ line1: ' ', city: '', country: 'India' }), null);
  assert.equal(normaliseAddress(null), null);
});

test('a bad PIN, an unknown state code or a missing street is refused', () => {
  assert.throws(() => normaliseAddress({ line1: 'X', pincode: '12345' }), /PIN code should be 6 digits/);
  assert.throws(() => normaliseAddress({ line1: 'X', stateCode: '99' }), /not a GST state code/);
  assert.throws(() => normaliseAddress({ city: 'Nalagarh' }), /building \/ street/);
  assert.equal(normaliseAddress({ line1: 'X', pincode: 'SW1A 1AA', country: 'United Kingdom' }).pincode, 'SW1A1AA');
});

test('printed address: street lines, then city, state and PIN; country only outside India', () => {
  assert.equal(formatAddress({ line1: 'Plot 12', line2: 'Phase 2', city: 'Baddi', state: 'Himachal Pradesh', pincode: '173205', country: 'India' }), 'Plot 12\nPhase 2\nBaddi, Himachal Pradesh 173205');
  assert.equal(formatAddress({ line1: '1 Main St', city: 'Dubai', country: 'UAE' }), '1 Main St\nDubai\nUAE');
});

test("the customer master gets the street as text and city / state / PIN in its own fields", () => {
  const f = customerFieldsFromLead({ billingAddress: { line1: 'Plot 12', line2: 'Phase 2', city: 'Baddi', state: 'Himachal Pradesh', stateCode: '02', pincode: '173205', country: 'India' } });
  assert.deepEqual(f, { billingAddress: 'Plot 12\nPhase 2', city: 'Baddi', state: 'Himachal Pradesh', stateCode: '02', pincode: '173205', country: 'IN', shippingAddress: 'Plot 12\nPhase 2\nBaddi, Himachal Pradesh 173205' });
});

test('a separate delivery address becomes the customer delivery address', () => {
  const f = customerFieldsFromLead({ billingAddress: { line1: 'Office', city: 'Delhi', country: 'India' }, shippingAddress: { line1: 'Site', city: 'Nalagarh', pincode: '174101', country: 'India' } });
  assert.equal(f.shippingAddress, 'Site\nNalagarh 174101');
  assert.equal(f.billingAddress, 'Office');
});

test('a lead with no address gives the customer nothing', () => {
  assert.deepEqual(customerFieldsFromLead({}), {});
});
