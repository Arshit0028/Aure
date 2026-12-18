import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMParser } from '@xmldom/xmldom';
import { zipSync, strToU8 } from 'fflate';
import { readTerms } from '../src/lib/termsImport.js';

test('Word payment table stays under its clause and acceptance is retained', async () => {
  const p = t => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
  const xml = `<w:document xmlns:w="urn:word"><w:body>
    ${p('Terms &amp; Conditions')}${p('1. Payment')}
    <w:tbl>${['20%', '70%', '10%'].map((v,i) =>
      `<w:tr><w:tc>${p('Stage '+i)}</w:tc><w:tc>${p(v)}</w:tc></w:tr>`).join('')}</w:tbl>
    ${p('2. Testing</w:t><w:br/><w:t>Supply reports.')}${p('Confirm acceptance.')}
    </w:body></w:document>`;
  const doc = new File([zipSync({'word/document.xml':strToU8(xml)})], 'example.docx');
  assert.deepEqual(await readTerms(doc,DOMParser), {title:'Terms & Conditions',clauses:[
    {heading:'Payment',text:'Stage 0 — 20%\nStage 1 — 70%\nStage 2 — 10%'},
    {heading:'Testing',text:'Supply reports.'}, {heading:'',text:'Confirm acceptance.'}
  ]});
});

test('text import preserves decimals and refuses invalid or oversized clauses', async () => {
  const file = s => new File([s], 'Delivery.txt');
  assert.equal((await readTerms(file('20.5% advance'))).clauses[0].text,'20.5% advance');
  await assert.rejects(readTerms(file('a'.repeat(2001))), /2,000/);
  await assert.rejects(readTerms(new File(['invalid'],'a.docx')), /Unable/);
});
