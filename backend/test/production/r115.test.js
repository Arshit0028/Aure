import test from 'node:test';
import assert from 'node:assert/strict';
import { itemNameFor, legacyItemName, withMakes, isNamedMake, makeKey } from '../../src/services/panelOrders.js';
import { splitMake, makesIn } from '../../src/services/itemMakeTidy.js';

/* Round 115 — the make is not part of an item's name: "6A MCB (SIEMENS/SCHNEIDER)" is "6A MCB",
   its makes listed on it. */

test('the name is the description; the round-114 "description (make)" name is still recognised', () => {
  assert.equal(itemNameFor('  6A, 10kA 1P MCB - Control ', 'SIEMENS/SCHNEIDER'), '6A, 10kA 1P MCB - Control');
  assert.equal(legacyItemName('6A, 10kA 1P MCB - Control', ' SIEMENS/SCHNEIDER '), '6A, 10kA 1P MCB - Control (SIEMENS/SCHNEIDER)');
  assert.equal(legacyItemName('Brass Neutral Link', 'Reputed'), 'Brass Neutral Link', 'a make that names no maker was never in the name');
  assert.equal(legacyItemName('VACANT SPACE FOR GOVT APPROVED ENERGY METER', 'GOVT APPROVED'), 'VACANT SPACE FOR GOVT APPROVED ENERGY METER');
});

test('a make that names a maker, compared without spacing or case', () => {
  for (const m of ['Reputed', 'GOVT APPROVED', 'Govt. approved', 'As approved', '', '  ']) assert.equal(isNamedMake(m), false, m);
  for (const m of ['SIEMENS/SCHNEIDER', 'L&T', 'Salzer / SIEMENS']) assert.equal(isNamedMake(m), true, m);
  assert.equal(makeKey('Salzer / SIEMENS'), makeKey('SALZER/Siemens'));
});

test('makes listed once on the item, the rest of the text kept', () => {
  assert.equal(withMakes('', ['SIEMENS/SCHNEIDER']), 'Make: SIEMENS/SCHNEIDER');
  assert.equal(withMakes('Make: SIEMENS/SCHNEIDER', ['ELEMX/CONNECTWELL']), 'Makes: SIEMENS/SCHNEIDER; ELEMX/CONNECTWELL');
  assert.equal(withMakes('Make: SIEMENS/SCHNEIDER · Cat. no.: 3RV2', ['siemens / schneider']), 'Make: SIEMENS/SCHNEIDER · Cat. no.: 3RV2', 'the same make is not listed twice');
  assert.equal(withMakes('Make: A · Cat. no.: X', ['B']), 'Makes: A; B · Cat. no.: X');
  assert.equal(withMakes('Cat. no.: X', ['Reputed']), 'Cat. no.: X', 'no maker, nothing added');
  assert.equal(withMakes('Cat. no.: X', ['L&T']), 'Cat. no.: X · Make: L&T');
  assert.deepEqual(makesIn('Makes: A; B · Cat. no.: X'), ['A', 'B']);
  assert.deepEqual(makesIn('Make: SIEMENS/SCHNEIDER'), ['SIEMENS/SCHNEIDER']);
  assert.deepEqual(makesIn('Copper, 99.9%'), []);
});

test('a bracket is taken out of a name only when it is a known make', () => {
  const known = new Set(['SIEMENS/SCHNEIDER', 'ESBEE/TEKNIC', 'L&T/SCH/HAVELLS'].map(makeKey));
  assert.deepEqual(splitMake('Auxilary Contractor 2NO+2NC (ESBEE/Teknic)', known), { base: 'Auxilary Contractor 2NO+2NC', make: 'ESBEE/Teknic' });
  assert.deepEqual(splitMake('6A, 10kA 1P MCB - Control (SIEMENS / SCHNEIDER)', known), { base: '6A, 10kA 1P MCB - Control', make: 'SIEMENS / SCHNEIDER' });
  assert.equal(splitMake('1250A ACB with MP Release (LSI)', known), null, '(LSI) is not a make');
  assert.equal(splitMake('Copper strip (50 mm)', known), null);
  assert.equal(splitMake('6A MCB', known), null);
  assert.equal(splitMake('(SIEMENS/SCHNEIDER)', known), null, 'nothing would be left of the name');
});
