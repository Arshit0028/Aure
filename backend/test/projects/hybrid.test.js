import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareTender,roundedRateCandidate} from '../../src/modules/projects/tenderTables.js';
import {headerRole,inferLayout} from '../../src/modules/projects/layoutModel.js';
import {reconcileScans} from '../../src/modules/projects/cellEvidence.js';
import {cellReader,expandCells} from '../../ocr/cellReader.mjs';

const header=['Item No','Description','UOM','Quantity','Rate','Amount'];
const pdf=(rows,cellReads=[])=>prepareTender([{name:'PDF page 1 (OCR)',page:1,grid:true,ocr:true,rows,cellReads}]);
test('layout model recognises unseen captions, reordered bilingual columns and genuine PDF text',()=>{
  assert.equal(headerRole('Tendered quantty'),'quantity');
  const examples=[
    ['Line value','Unit of issue','Nomenclature of item','Sequence No','Tendered quantty','Basic rate in figures'],
    ['कुल राशि','इकाई','कार्य का विवरण','क्रम संख्या','मात्रा','इकाई दर']
  ];
  for(const labels of examples){
    const result=prepareTender([{name:'PDF page 1',page:1,rows:[labels,['123.00','MTR','Pipe laying','17','3','41.00']]}]);
    assert.equal(result.rows.length,1);
    const {point,description,uom,quantity,rate,amount}=result.rows[0];
    assert.deepEqual([point,description,uom,quantity,rate,amount],['17','Pipe laying','MTR','3','41.00','123.00']);
    assert.equal(result.coverage[0].learned.length,1);
  }
});

test('abstain on unknown, competing, unpriced and tax columns',()=>{
  const cells=['Nomenclature of item','Unit of issue','Tendered quantity','Line value'];
  for(const other of [[],['GST rate'],['Rate in words'],['Basic rate','Price per unit'],['Unknown']]){
    assert.equal(inferLayout([...cells,...other],{}),null);
  }
  assert.equal(pdf([['Site','Code','Tax','Other','Notes'],['P','2','3','4','5']]).rows.length,0);
});

test('independent OCR fixes a digit only from printed evidence and leaves the original intact',()=>{
  const raw=[header,['1','Work','NOS','200','3.00','6.00'],['2','More work','NOS','4','3.00','?']];
  const alt=[header,['1','','NOS','2','3.00','6.00'],['2','','NOS','4','3.00','']];
  const result=pdf(raw,[alt,alt]);
  assert.equal(result.rows[0].quantity,'2');
  assert.equal(raw[1][3],'200');
  assert.ok(result.rows[0].issues.some(s=>s.includes('200')));
  assert.notEqual(result.rows[1].amount,'12.00');
});

test('only a unique subtotal boundary suggests amounts, and conflicts stay visible',()=>{
  const rows=[1,2].map(()=>({quantity:'100',rate:'1.00',amount:'?',scanConflict:true,scanChoices:{amount:['99.99','100.01']},issues:[]}));
  reconcileScans(rows,'200.00',roundedRateCandidate);
  assert.ok(rows.every(r=>r.amount==='?'));
  reconcileScans(rows,'199.98',roundedRateCandidate);
  assert.ok(rows.every(r=>r.amount==='99.99'&&r.scanConflict&&r.roundedRate));
});

test('a section with conflicting measurements requires coverage review and never hides a clear amount',()=>{
  const section=['1','Roof work','','x','0.00','0.00'];
  const data=['1(a)','Sheet','MTR','10','50','500'];
  const second=[header,['1','','','','0.00','0.00'],data];
  const result=pdf([header,section,data],[second,second]);
  assert.equal(result.rows.length,1);
  assert.equal(result.coverage[0].uncertainSections,1);
  assert.match(result.rows[0].description,/Roof work/);
  assert.equal(pdf([header,[...section.slice(0,5),'100'],data],[second,second]).rows.length,2);
});

test('never invent or drop conflicting sub-references',()=>{
  const result=pdf([header,['2(a)','Cable','NOS','1','3','3'],['7(b)','Plug','NOS','1','4','4']]);
  assert.deepEqual(result.rows.map(r=>r.point),['2(a)','7(b)']);
  assert.equal(result.rows[1].referenceCheck,true);
});

test('bounded cell OCR preserves original coordinates and declines oversize grids',()=>{
  const xs=[0,50,400,500,600,700];
  const pass=cellReader({xs,ys:[0,50,100]},()=>255);
  assert.deepEqual(expandCells([['A','B','C','D']],pass.cols,5),[['A','','B','C','D']]);
  assert.equal(cellReader({xs,ys:Array.from({length:301},(_,i)=>i*40)},()=>255),null);
});

import {serialColumn} from '../../ocr/cellReader.mjs';
test('two-line serial cells retain both bands and never merge split amounts',()=>{
  const printed=[['S. No.','Description','Unit','Qty','Rate','Amount']];
  assert.equal(serialColumn(printed),0);
  assert.equal(serialColumn([['Quantity','Unit','Price','Amount']]),-1);
  const grid={xs:[0,40,360,440,520,600,680],ys:[0,60,120]};
  // Two lines of unbroken ink in a narrow serial and a narrow amount cell.
  const pixel=(x,y)=>((x>=12&&x<25)||(x>=620&&x<634))&&
    ((y>=68&&y<78)||(y>=86&&y<96))?0:255;
  const original=cellReader(grid,pixel);
  const compact=cellReader(grid,pixel,2,serialColumn(printed));
  const pass=compact.references;
  assert.deepEqual(compact.data,original.data);
  assert.ok(original.data.every(x=>x===255));
  const ink=Array.from(pass.data.keys()).filter(i=>pass.data[i]===0);
  assert.ok(ink.some(i=>i%pass.width<210)&&ink.some(i=>i%pass.width>210));
  assert.ok(ink.every(i=>i%pass.width<420&&i>=84*pass.width));
});
