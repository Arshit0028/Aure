import test from 'node:test';
import assert from 'node:assert/strict';
import { groupAwardChoices } from '../../src/services/procurementWorkflow.js';

const id = (n) => String(n).padStart(24, '0');
const rfq = {
  number: 'RFQ/1',
  lines: [
    { _id: id(1), item: id(11), description: 'MS plate 10 mm', quantity: 10 },
    { _id: id(2), item: id(12), description: 'Copper strip', quantity: 4 },
    { _id: id(3), item: id(13), description: 'Epoxy paint', quantity: 20 },
  ],
  awards: [],
};
const quoteA = { _id: id(101), number: 'SQ/A', status: 'DRAFT', technicallyQualified: true, lines: [{ item: id(11), rate: 100 }, { item: id(12), rate: 900 }, { item: id(13), rate: 50 }] };
const quoteB = { _id: id(102), number: 'SQ/B', status: 'DRAFT', technicallyQualified: true, lines: [{ item: id(11), rate: 110 }, { item: id(12), rate: 800 }] };
const quotes = [quoteA, quoteB];

test('award by line: lines grouped by the quotation that wins them — two to one supplier, one to another', () => {
  const groups = groupAwardChoices({ rfq, quotes, choices: [{ lineId: id(1), quotationId: id(101) }, { lineId: id(3), quotationId: id(101) }, { lineId: id(2), quotationId: id(102) }] });
  assert.equal(groups.length, 2);
  const a = groups.find((g) => g.quotation.number === 'SQ/A');
  const b = groups.find((g) => g.quotation.number === 'SQ/B');
  assert.deepEqual(a.lines.map((l) => [l.line.description, l.quantity, l.quoteLine.rate]), [['MS plate 10 mm', 10, 100], ['Epoxy paint', 20, 50]]);
  assert.deepEqual(b.lines.map((l) => [l.line.description, l.quantity, l.quoteLine.rate]), [['Copper strip', 4, 800]]);
});

test('award by line: what is refused — a line not on the enquiry, a quotation that did not quote it, a disqualified or cancelled quotation, a line twice, a line already awarded, no choice at all', () => {
  const one = (choices, re, extra = {}) => assert.throws(() => groupAwardChoices({ rfq: { ...rfq, ...extra }, quotes, choices }), re);
  one([{ lineId: id(9), quotationId: id(101) }], /not on this enquiry/);
  one([{ lineId: id(3), quotationId: id(102) }], /did not quote it/, {});
  one([{ lineId: id(1), quotationId: id(103) }], /not on this enquiry/);
  assert.throws(() => groupAwardChoices({ rfq, quotes: [{ ...quoteA, technicallyQualified: false }], choices: [{ lineId: id(1), quotationId: id(101) }] }), /disqualified/);
  assert.throws(() => groupAwardChoices({ rfq, quotes: [{ ...quoteA, status: 'CANCELLED' }], choices: [{ lineId: id(1), quotationId: id(101) }] }), /cancelled/);
  one([{ lineId: id(1), quotationId: id(101) }, { lineId: id(1), quotationId: id(102) }], /chosen twice/);
  one([{ lineId: id(1), quotationId: id(101) }], /already been awarded/, { awards: [{ line: id(1) }] });
  one([], /at least one line/);
  one([{ lineId: id(1), quotationId: id(101), quantity: 0 }], /above zero/);
});

test('award by line: a quantity given overrides the enquiry quantity; a part of the enquiry can be awarded on its own', () => {
  const groups = groupAwardChoices({ rfq, quotes, choices: [{ lineId: id(2), quotationId: id(102), quantity: 2.5 }] });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].lines[0].quantity, 2.5);
});
