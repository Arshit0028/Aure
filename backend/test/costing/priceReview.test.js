import test from 'node:test';
import assert from 'node:assert/strict';
import { metadata, reviewedRow, selection } from '../../src/modules/costing/priceReview.js';

const book = { _id:'A', make:'Example Electric', name:'Upload.pdf', listName:'Main', effective:'2026-12-10' };
const page = { page:1, size:[500,800], words:[[10,10,30,20,'P42',1],[40,10,70,20,'1,01,000.05',1],[10,40,55,60,'X25',2]] };
const row = { source:selection(book,page,[0,0,80,30]), display:'P42', category:'MCB',
  attributes:{rating:'6'}, stock:null, price:{type:'LIST',basis:'LP',paise:10100005} };

test('upload metadata keeps file and list distinct and rejects impossible dates',()=>{
  assert.equal(metadata(book).make,'Example Electric');
  assert.equal(metadata({...book,make:' abb '}).make,'ABB');
  assert.equal(metadata(book).series,'Main');
  for(const effective of [undefined,'2027-02-29','10/12/2026'])assert.throws(()=>metadata({...book,effective}));
  assert.throws(()=>metadata({...book,make:'__proto__'}));
});

test('review preserves server evidence, blocks invented prices and fabricated part numbers',()=>{
  const edit={...row,source:{raw:'X25 999'},reason:'Check'};
  assert.deepEqual(reviewedRow(row,edit).source,row.source);
  assert.throws(()=>reviewedRow(row,{...edit,display:'X25'}));
  assert.throws(()=>reviewedRow(row,{...edit,price:{...row.price,paise:99900}}));
  const missed={...row,price:{type:'NOT_PRICED',paise:null,basis:null}};
  assert.throws(()=>reviewedRow(missed,row));
  assert.equal(reviewedRow(missed,edit).price.paise,10100005);
  assert.deepEqual(reviewedRow(missed,{reject:true}),{status:'rejected'});
  assert.throws(()=>selection(book,page,[0,0,90,90]));
  assert.throws(()=>selection(book,page,[-1,0,80,25]));
});

test('scan rows require an image check and a marked transcription when recovered',()=>{
  const source=selection(book,page,[0,90,210,108]);
  const scan={...row,source,display:'',price:{type:'NOT_PRICED',paise:null,basis:null}};
  const edit={...row,reason:'Marked original',transcript:'P42 1,01,000.05',line:6};
  assert.throws(()=>reviewedRow(scan,edit));
  assert.throws(()=>reviewedRow(scan,{...edit,imageChecked:true,line:null}));
  assert.equal(reviewedRow(scan,{...edit,imageChecked:true}).source.line,6);
  assert.throws(()=>reviewedRow({...row,source:{...row.source,method:'ocr'}},row));
});
