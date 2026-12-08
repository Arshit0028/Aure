import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sentByLine, appendToHtml, appendToText, whoSent } from '../../src/services/mail/sentBy.js';

/*
 * Round 120 — the "Sent by" line at the foot of every mail. It names the ERP login that pressed
 * Send and the mail's number in Mail history; automatic mail says it was automatic. It is plain
 * text inside the HTML (escaped), and goes inside <body> so mail clients show it.
 */

const tarun = { name: 'Tarun Kumar', email: 'tarun@nemrgroup.com' };

test('a person: name, address, company ERP and the Ref', () => {
  const l = sentByLine({ who: tarun, number: 'EMA/2026/00123', company: 'NEMR Industries' });
  assert.equal(l.text, 'Sent by Tarun Kumar (tarun@nemrgroup.com) from the NEMR Industries ERP · Ref EMA/2026/00123');
  assert.match(l.html, /class="erp-sent-by"/);
  assert.ok(l.html.includes('Sent by Tarun Kumar (tarun@nemrgroup.com)'));
});

test('no company name: "the ERP"; no number: no Ref', () => {
  assert.equal(sentByLine({ who: tarun }).text, 'Sent by Tarun Kumar (tarun@nemrgroup.com) from the ERP');
  assert.equal(sentByLine({ who: { name: '', email: 'a@b.in' }, number: 'EMA/2026/1' }).text, 'Sent by a@b.in from the ERP · Ref EMA/2026/1');
});

test('automatic mail says so, with the person whose action set it off', () => {
  assert.equal(
    sentByLine({ who: tarun, number: 'EMA/2026/00007', company: 'NEMR Industries', automatic: true }).text,
    'Sent automatically by the NEMR Industries ERP · after an action by Tarun Kumar (tarun@nemrgroup.com) · Ref EMA/2026/00007',
  );
  assert.equal(sentByLine({ who: null, number: 'EMA/2026/00008', company: 'NEMR' }).text, 'Sent automatically by the NEMR ERP · Ref EMA/2026/00008');
});

test('names cannot inject markup or extra lines', () => {
  const l = sentByLine({ who: { name: 'Eve <script>alert(1)</script>\r\nBcc: x@y.z', email: 'eve@nemrgroup.com' }, number: 'EMA/1', company: 'A & B "Co"' });
  assert.ok(!l.html.includes('<script>'));
  assert.ok(l.html.includes('&lt;script&gt;'));
  assert.ok(l.html.includes('A &amp; B &quot;Co&quot;'));
  assert.ok(!/[\r\n]/.test(l.text));
});

test('appendToHtml: inside <body> of a full page, at the end of a fragment', () => {
  const l = sentByLine({ who: tarun, number: 'EMA/1' });
  const page = appendToHtml('<html><body><p>Hi</p><img src="x.gif"></BODY></html>', l);
  assert.match(page, /<img src="x.gif">.*erp-sent-by.*<\/BODY><\/html>$/s);
  const frag = appendToHtml('<div>Please find attached</div>', l);
  assert.ok(frag.startsWith('<div>Please find attached</div><div class="erp-sent-by"'));
});

test('appendToText: after a separator, once', () => {
  const t = appendToText('Dear Sir,\n\nRegards\n\n', sentByLine({ who: tarun, number: 'EMA/9' }));
  assert.equal(t, 'Dear Sir,\n\nRegards\n\n--\nSent by Tarun Kumar (tarun@nemrgroup.com) from the ERP · Ref EMA/9\n');
});

test('whoSent without a stored user falls back to what the caller carried', async () => {
  assert.deepEqual(await whoSent({ name: ' Tarun  Kumar ', email: 'Tarun@NemrGroup.com' }), { name: 'Tarun Kumar', email: 'tarun@nemrgroup.com' });
  assert.equal(await whoSent(null), null);
  assert.equal(await whoSent({}), null);
});
