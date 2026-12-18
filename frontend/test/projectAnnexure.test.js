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

import {progressFigures,tenderProblem} from '../src/pages/projects/annexure.js';
test('multi-file selection checks per-file and aggregate limits',()=>{
 const f={name:'a.pdf',size:5*1024*1024};
 assert.equal(tenderProblem([f,f]),'');
 assert.match(tenderProblem([f,f,f,f]),/16 MB/);
 assert.match(tenderProblem(Array(9).fill(f)),/eight/);
});
test('mixed-unit progress, net billing and India-date deadline',()=>{
 const p={points:[{materials:[{planned:2000,issued:1000},{planned:1,issued:3}]}],totalBilled:30,contractValue:200,completionDate:'2026-03-10'};
 assert.deepEqual(progressFigures(p,new Date('2026-03-09T20:00Z')),{materials:'75.0%',billing:'15.0%',completion:'Due today'});
});

import {pendingDocuments} from '../src/pages/projects/annexure.js';
test('execution and completion gates require the latest document revision',()=>{
 const approved=kind=>({kind,status:'APPROVED',revision:1});
 const docs=['PO','AGREEMENT','TESTING','COMMISSIONING'].map(approved);
 assert.deepEqual(pendingDocuments('AWARDED',docs),[]);
 assert.deepEqual(pendingDocuments('TESTING',docs),['COMPLETION_CERTIFICATE']);
 assert.deepEqual(pendingDocuments('AWARDED',[...docs,{kind:'PO',revision:2,status:'DRAFT'}]),['PO']);
});

import {matchesPrintedRate} from '../src/pages/projects/annexure.js';
test('currency rate ties round up at the printed precision',()=>{
  assert.equal(matchesPrintedRate(50,1509775,301.96,2),true);
  assert.equal(matchesPrintedRate(50,1509775,301.95,2),false);
  assert.equal(matchesPrintedRate(50,1509774,301.96,2),false);
});
