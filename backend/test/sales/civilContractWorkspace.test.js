import test from 'node:test';
import assert from 'node:assert/strict';
import { HEADERS, MATERIAL_HEADERS, parseCivilRows, parseCivilMaterialRows, civilSummary, civilWorkSku } from '../../src/services/civilBoqPolicy.js';

const works=parseCivilRows([HEADERS,['CIV-1','Concrete work',150,'CUM',6182.8235333333,927423.53,18]]);
const row=['CIV-1','NG-CIV-M001',350,'KG','Approved takeoff drawing A-1'];

test('explicit material takeoff scales separately from the commercial BOQ',()=>{
  const before=civilSummary(works), rows=parseCivilMaterialRows([MATERIAL_HEADERS,row],works);
  assert.equal(rows[0].quantityPerUnit,350);assert.equal(rows[0].totalQuantity,52500);assert.equal(rows[0].material,'NG-CIV-M001');
  assert.deepEqual(civilSummary(works),before);
});
test('missing material tab never invents components or quantities',()=>{
  assert.deepEqual(parseCivilMaterialRows(null,works),[]);
  assert.deepEqual(parseCivilMaterialRows([MATERIAL_HEADERS],works),[]);
});
test('reject unknown work code, duplicate pairing, formula/text, negative qty and missing source',()=>{
  for(const invalid of [[MATERIAL_HEADERS,['FOR-OTHER-ORDER',...row.slice(1)]],[MATERIAL_HEADERS,row,row],[MATERIAL_HEADERS,[...row.slice(0,2),'=350',...row.slice(3)]],[MATERIAL_HEADERS,[...row.slice(0,2),-1,...row.slice(3)]],[MATERIAL_HEADERS,[...row.slice(0,4),'']],[MATERIAL_HEADERS,[...row,'extra']]])assert.throws(()=>parseCivilMaterialRows(invalid,works),{code:'CIVIL_BOQ_INVALID'});
});
test('National replacement code is deterministic, distinct, and bounded: never reuses an occupied original code',()=>{
  const x=civilWorkSku('NG-SSD584-CIV-1');assert.ok(x.startsWith('NILS002-CIV-'));assert.notEqual(x,'NG-SSD584-CIV-1');assert.equal(x,civilWorkSku('NG-SSD584-CIV-1'));assert.notEqual(x,civilWorkSku('NG-SSD584-CIV-2'));assert.ok(civilWorkSku('A'.repeat(100)).length<=100);
});
