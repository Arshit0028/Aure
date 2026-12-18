import test from 'node:test';
import assert from 'node:assert/strict';
import {fileProblem,mergeHeader,linePaise} from '../src/pages/projects/annexure.js';

test('project preflight accepts the exact limit and rejects empty, large and unsupported files',()=>{
  for(const ext of ['CSV','xls','xlsx','PDF'])assert.equal(fileProblem({name:'a.'+ext,size:5242880}),'');
  assert.match(fileProblem({name:'a.pdf',size:5242881}),/5 MB/);
  assert.match(fileProblem({name:'a.xls',size:0}),/empty/);
  assert.ok(fileProblem({name:'a.doc',size:12}));
});

test('switching annexures drops stale detected references and keeps operator edits',()=>{
  const old={name:'Project A',clientName:'First',poNo:'PO1'};
  const header={...old,clientName:'Edited',site:'Site'};
  assert.deepEqual(mergeHeader(header,old,{name:'Project B',clientName:'New'}),{name:'Project B',clientName:'Edited',site:'Site',poNo:''});
});

test('paise calculations agree with contract rounding at half a paise',()=>{
  assert.equal(linePaise(1,1.005),101);
  assert.equal(linePaise(1000,70.73395),7073395);
  assert.equal(linePaise(0.1,0.05),1);
  assert.ok(Number.isNaN(linePaise(1,Infinity)));
});
