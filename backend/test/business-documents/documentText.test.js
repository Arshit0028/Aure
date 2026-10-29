import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanNarrative, narrativeFor, quotationContent, printsOn, DEFAULT_QUOTATION_CONTENT,
  NARRATIVE_DOCUMENTS, NARRATIVE_SECTIONS,
} from '../../src/services/pdf/quotationContent.js';
import { NARRATIVE_DOCUMENTS as MODEL_DOCS, NARRATIVE_SECTIONS as MODEL_SECTIONS } from '../../src/models/plantDocuments.js';

test('the printer and the model agree on which documents may carry the text', () => {
  assert.deepEqual(NARRATIVE_DOCUMENTS, MODEL_DOCS);
  assert.deepEqual(NARRATIVE_SECTIONS, MODEL_SECTIONS);
});

test('a save keeps what was written, drops blanks, and refuses an unknown document', () => {
  const c = cleanNarrative({
    greetingTitle: '  Hello  ', greeting: ['One', '  ', 'Two'], summary: '', about: 'single paragraph',
    capabilities: ['A', ''], closing: [], printOn: { opening: ['quotation', 'SALES_INVOICE', 'SALES_INVOICE'], closing: [] },
  });
  assert.deepEqual(c, {
    greetingTitle: 'Hello', greeting: ['One', 'Two'], about: ['single paragraph'], capabilities: ['A'],
    printOn: { opening: ['QUOTATION', 'SALES_INVOICE'], closing: [] },
  });
  assert.throws(() => cleanNarrative({ printOn: { about: ['GATE_PASS'] } }), /GATE_PASS/);
  assert.equal(cleanNarrative(undefined), undefined);
});

test('never chosen means the quotation only — what a profile printed before the choice existed', () => {
  assert.equal(printsOn({}, 'about', 'QUOTATION'), true);
  assert.equal(printsOn({}, 'about', 'SALES_INVOICE'), false);
  assert.equal(printsOn({ printOn: { about: [] } }, 'about', 'QUOTATION'), false);
});

test('the quotation keeps the standard wording for a blank field, and drops a block taken off it', () => {
  const q = quotationContent({ greeting: ['Ours'] });
  assert.deepEqual(q.greeting, ['Ours']);
  assert.deepEqual(q.about, DEFAULT_QUOTATION_CONTENT.about);
  const off = quotationContent({ greeting: ['Ours'], printOn: { opening: ['PROFORMA_INVOICE'], about: [] } });
  assert.deepEqual(off.greeting, []);
  assert.equal(off.summary, '');
  assert.equal(off.greetingTitle, '');
  assert.deepEqual(off.about, []);
  assert.deepEqual(off.capabilities, []);
  assert.deepEqual(off.closing, DEFAULT_QUOTATION_CONTENT.closing);
  assert.equal(off.printOn, undefined);
});

test('another document prints only the plant\'s own text, only the blocks ticked for it, placeholders filled', () => {
  const content = {
    greetingTitle: 'Hello {{x}}', greeting: ['G1'], summary: 'S1', about: ['A1'], capabilitiesTitle: 'Caps:', capabilities: ['C1'],
    closing: ['Z1'], printOn: { opening: ['SALES_INVOICE'], about: ['PURCHASE_ORDER'], closing: ['SALES_INVOICE', 'PURCHASE_ORDER'] },
  };
  const fill = (t) => t.replace('{{x}}', 'Plant');
  const inv = narrativeFor(content, 'SALES_INVOICE', fill);
  assert.deepEqual(inv.opening, { title: 'Hello Plant', paras: ['G1', 'S1'] });
  assert.equal(inv.about, null);
  assert.deepEqual(inv.closing.paras, ['Z1']);
  const po = narrativeFor(content, 'PURCHASE_ORDER', fill);
  assert.equal(po.opening, null);
  assert.deepEqual(po.about, { title: '', paras: ['A1'], listTitle: 'Caps', list: ['C1'] });
  /* Ticked but blank: nothing — the quotation's standard wording never reaches an invoice. */
  assert.deepEqual(narrativeFor({ printOn: { opening: ['SALES_INVOICE'] } }, 'SALES_INVOICE'), { opening: null, about: null, closing: null });
  assert.deepEqual(narrativeFor(undefined, 'SALES_INVOICE'), { opening: null, about: null, closing: null });
});
