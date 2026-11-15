import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STANDARD_TEMPLATE, STANDARD_TEMPLATES, normaliseTemplate, resolveValues, renderTemplate, reconcile, fillTerms } from '../../src/services/quotationTerms.js';

/* The extended template (20 clauses, legal ones included) carries the deviation tests; NEMR's own is checked below. */
const tpl = { ...normaliseTemplate(STANDARD_TEMPLATES.EXTENDED), version: 1 };
const nemr = { ...normaliseTemplate(STANDARD_TEMPLATE), version: 1 };

test('NEMR standard terms: the ten clauses in order, with the standard values', () => {
  assert.equal(nemr.code, 'TC-STD');
  assert.deepEqual(nemr.clauses.map((c) => c.key), ['PAYMENT', 'FREIGHT', 'PACKAGING', 'DELIVERY', 'WARRANTY', 'VALIDITY', 'INSTALLATION', 'PURCHASE_ORDER', 'INSURANCE', 'BANK_DETAILS']);
  for (const k of ['PAYMENT', 'FREIGHT', 'DELIVERY', 'WARRANTY', 'VALIDITY', 'PURCHASE_ORDER', 'BANK_DETAILS']) assert.ok(nemr.clauses.find((c) => c.key === k).mandatory, `${k} is mandatory`);
  for (const k of ['PURCHASE_ORDER', 'BANK_DETAILS']) assert.equal(nemr.clauses.find((c) => c.key === k).editable, false, `${k} is fixed`);
  const r = renderTemplate(nemr, resolveValues(nemr, {}));
  const body = (k) => r.clauses.find((c) => c.key === k).body;
  assert.equal(body('PAYMENT'), '50% advance along with order & the balance 50% against Proforma Invoice before dispatch of the Material.');
  assert.equal(body('FREIGHT'), 'Ex-Works, Solan, Freight Extra as Actual.');
  assert.equal(body('DELIVERY'), '12-15 days from the date of Order/advance payment.');
  assert.match(body('WARRANTY'), /^12 Month from date of delivery against any Manufacturing assembly defect only\. Consumables like HRC Fuses/);
  assert.equal(body('VALIDITY'), 'This offer is valid for 7 days or till the switchgear price revision.');
  assert.match(body('PURCHASE_ORDER'), /\{\{plant\.legalName\}\}[\s\S]*\{\{plant\.gstin\}\}[\s\S]*\{\{plant\.tan\}\}/);
  assert.match(body('BANK_DETAILS'), /\{\{bank\.name\}\}[\s\S]*\{\{bank\.accountNumber\}\}[\s\S]*\{\{bank\.ifsc\}\}/);
});

test('NEMR standard terms: the balance follows the advance', () => {
  const v = resolveValues(nemr, { advancePct: 40 });
  assert.equal(v.balancePct, 60);
  assert.match(renderTemplate(nemr, v).paymentTerms, /^40% advance along with order & the balance 60%/);
  assert.equal(resolveValues(nemr, { advancePct: 100 }).balancePct, 0);
  const out = reconcile(nemr, v, undefined);
  assert.deepEqual(out.deviations.map((d) => `${d.kind}:${d.key}`), ['VALUE:advancePct'], 'only the advance is a deviation, not the balance worked out from it');
  assert.throws(() => reconcile(nemr, v, renderTemplate(nemr, v).clauses.map((c) => (c.key === 'BANK_DETAILS' ? { ...c, body: 'Pay into any account.' } : c))), /fixed clause/);
});

test('the extended template is valid: every {{terms.x}} has a variable, every clause has text', () => {
  assert.equal(tpl.code, 'TC-EXT');
  assert.ok(tpl.clauses.length >= 15);
  assert.ok(tpl.clauses.filter((c) => c.mandatory).every((c) => c.body));
  for (const k of ['PAYMENT', 'DELIVERY', 'WARRANTY', 'LD', 'JURISDICTION', 'VALIDITY', 'LIABILITY']) {
    assert.ok(tpl.clauses.find((c) => c.key === k)?.mandatory, `${k} is mandatory`);
  }
  assert.equal(tpl.clauses.find((c) => c.key === 'TAXES').editable, false, 'tax clause is fixed');
});

test('a template using a placeholder without a variable is refused', () => {
  assert.throws(() => normaliseTemplate({ name: 'X', code: 'x', clauses: [{ heading: 'A', body: 'Pay {{terms.nope}} days' }], variables: [] }), /no variable/);
  assert.throws(() => normaliseTemplate({ name: 'X', code: 'x', clauses: [], variables: [] }), /at least one clause/);
  assert.throws(() => normaliseTemplate({ name: 'X', code: 'x', clauses: [{ body: 'a' }], variables: [{ key: 'a', default: 5, min: 6 }] }), /outside its range/);
  assert.throws(() => normaliseTemplate({ name: 'X', code: 'x', clauses: [{ body: 'a' }], variables: [{ key: '1bad', default: 1 }] }), /key must start/);
});

test('values: the standard unless given; outside the range is refused', () => {
  const v = resolveValues(tpl, {});
  assert.equal(v.advancePct, 30);
  assert.equal(v.deliveryWeeks, 8);
  assert.equal(resolveValues(tpl, { advancePct: '50' }).advancePct, 50);
  assert.throws(() => resolveValues(tpl, { advancePct: 120 }), /above the 100/);
  assert.throws(() => resolveValues(tpl, { ldCapPct: 15 }), /above the 10/);
  assert.throws(() => resolveValues(tpl, { deliveryWeeks: 'soon' }), /give a number/);
});

test('rendering fills terms placeholders and leaves plant / document ones for the print', () => {
  const r = renderTemplate(tpl, resolveValues(tpl, { advancePct: 40 }));
  assert.match(r.paymentTerms, /^40% advance/);
  const pay = r.clauses.find((c) => c.key === 'PAYMENT');
  assert.match(pay.body, /40% advance/);
  assert.match(pay.body, /\{\{plant\.legalName\}\}/);
  assert.match(r.clauses.find((c) => c.key === 'VALIDITY').body, /\{\{doc\.validUntil\}\}/);
  assert.equal(fillTerms('{{terms.x}} and {{terms.y}}', { x: 1 }), '1 and {{terms.y}}');
});

test('taking the template as is records no deviation', () => {
  const out = reconcile(tpl, resolveValues(tpl, {}), undefined);
  assert.equal(out.deviations.length, 0);
  assert.equal(out.clauses.length, tpl.clauses.length);
});

test('deviations: a value, an edited clause, an added clause, a removed optional clause', () => {
  const values = resolveValues(tpl, { advancePct: 20 });
  const std = renderTemplate(tpl, values).clauses;
  const offered = std
    .filter((c) => c.key !== 'PACKING')
    .map((c) => (c.key === 'ERECTION' ? { ...c, body: 'Erection and commissioning are included in the price.' } : c));
  offered.push({ heading: 'Site visit', body: 'One site visit before dispatch is included.' });
  const out = reconcile(tpl, values, offered);
  const kinds = out.deviations.map((d) => `${d.kind}:${d.key || d.label}`);
  assert.ok(kinds.includes('VALUE:advancePct'));
  assert.ok(kinds.includes('CLAUSE_EDITED:ERECTION'));
  assert.ok(kinds.includes('CLAUSE_ADDED:Site visit'));
  assert.ok(kinds.includes('CLAUSE_REMOVED:PACKING'));
  assert.equal(out.clauses.find((c) => c.key === 'ERECTION').source, 'EDITED');
  assert.equal(out.clauses.at(-1).source, 'ADDED');
  assert.deepEqual(out.clauses.map((c) => c.sortOrder), out.clauses.map((_, i) => i + 1));
});

test('a mandatory clause cannot be dropped and a fixed clause cannot be reworded', () => {
  const values = resolveValues(tpl, {});
  const std = renderTemplate(tpl, values).clauses;
  assert.throws(() => reconcile(tpl, values, std.filter((c) => c.key !== 'LD')), /mandatory clause/);
  assert.throws(() => reconcile(tpl, values, std.map((c) => (c.key === 'TAXES' ? { ...c, body: 'GST included.' } : c))), /fixed clause/);
});

test('a headline term worded differently is a deviation', () => {
  const out = reconcile(tpl, resolveValues(tpl, {}), undefined, { paymentTerms: '100% against delivery' });
  assert.equal(out.paymentTerms, '100% against delivery');
  assert.ok(out.deviations.some((d) => d.kind === 'HEADLINE' && d.key === 'paymentTerms'));
});
