import { verifySourceReview } from '../../src/modules/projects/sourceReview.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectPackage,sourceManifest,combineTender,classify} from '../../src/modules/projects/tenderPackage.js';
import {prepareTender} from '../../src/modules/projects/tenderTables.js';
import {normalizeRows,allocateTax,digest} from '../../src/modules/projects/policy.js';

const file=(name,data)=>({originalname:name,buffer:Buffer.from(data)});
const csv=title=>'Point,Description,Unit,Qty,Rate,Amount,GST\n1,'+title+',NOS,1,0.03,0.03,18\n,Subtotal,,,,0.03,';
test('single file compatibility and separate point numbers for multi-schedule imports',async()=>{
 const a=file('a.csv',csv('Installation')),b=file('b.csv',csv('Testing'));
 const single=await inspectPackage([a],false);
 assert.equal(single.rows[0].point,'1');
 assert.equal(single.sourceHash,digest(a.buffer));
 const d=await inspectPackage([a,b],'NILS002');
 const body={...d,coverageReview:d.coverage.map(c=>({name:c.name,count:c.extracted}))};
 assert.equal(verifySourceReview({body,plant:'NILS002',sourceHash:d.sourceHash}).coverage.length,2);
 assert.throws(()=>verifySourceReview({body,plant:'NILS002',sourceHash:single.sourceHash}),/does not match/);
 assert.equal(d.declaredTotal,'0.06');
 assert.deepEqual(d.rows.map(r=>r.point),['S1-1','S2-1']);
 assert.equal(allocateTax(normalizeRows(d.rows),'SCHEDULE').total,2);
 assert.equal(allocateTax(normalizeRows(d.rows),'GROUP').total,1);
 assert.notEqual(d.sourceHash,sourceManifest([b,a]).sourceHash);
 assert.throws(()=>sourceManifest([a,a]),/twice/);
 assert.throws(()=>sourceManifest([]),/one to eight/);
});
test('a parent and its scheduled materials receive the same file prefix',async()=>{
 const a=file('schedule.csv','Point,Description,Unit,Qty,Rate,Amount,Parent\n01,Wiring,NOS,1,200,200,\n02,Wire,M,2,,,01');
 const b=file('other.csv',csv('Testing'));
 const d=await inspectPackage([a,b],false);
 assert.equal(normalizeRows(d.rows)[1].parent,'S1-01');
});
test('award and unpriced supplies stay separate, missing annexures are called out',()=>{
 const part=(name,rawText)=>{
   const sheets=[{name:'Page 1',rows:[],rawText,page:1}];
   const result={...prepareTender(sheets),sheets};
   return {name,result,role:classify(name,result)};
 };
 const parts=[part('Award.pdf','Letter of Award\nAnnexure II, III & IV\nTotal contract 12,345.67'),part('Annexure-III.pdf','Supplied free of cost'),part('Annexure-IV.pdf','Description of the items\nAs required')];
 const d=combineTender(parts,'test');
 assert.deepEqual(d.sources.map(x=>x.role),['AWARD','FREE_SUPPLY','QUANTITY_LIST']);
 assert.equal(d.rows.length,0);
 assert.equal(d.declaredTotal,'');
 assert.equal(d.warnings.filter(w=>w.includes('No matching filename')).length,1);
 assert.ok(d.warnings.some(w=>w.includes('Annexure II.')));
});
test('monthly headings and split scan amounts preserve explicit printed rate confirmation',()=>{
 const rows=[['S.No.','DESCRIPTION','Qty.',': Unit','Total Rate per Month (Rs.)','Amount for 12 Months (Rs.)'],['1','Operations','12','Months','123:45','1 481.41'],['','','','','GST @18%','266.65']];
 const d=prepareTender([{name:'Scan',page:1,ocr:true,rows}]);
 assert.equal(d.rows.length,1);
 assert.equal(d.rows[0].amount,'1481.41');
 assert.throws(()=>normalizeRows(d.rows),/differs/);
 assert.equal(normalizeRows([{...d.rows[0],rateBasis:'PRINTED_AMOUNT'}])[0].amount,148141);
 assert.equal(d.declaredTax,'266.65');
});
test('intact matching headers restore damaged first-page column names',()=>{
 const first=[['S No','Description','x Unit','Qty','x Rate','Amount'],['1','Cable','M','20','2','40']];
 const next=[['S No','Description','Unit','Qty','Rate','Amount'],['2','Tray','M','3','5','15']];
 const d=prepareTender([first,next].map((rows,i)=>({name:'Page '+(i+1),page:i+1,ocr:true,rows})));
 assert.deepEqual(d.rows.map(x=>x.amount),['40','15']);
});

test('automatic preview keeps the award separate and accepts missing annexures',()=>{
 const sheets=[{name:'Page 1',page:1,rows:[],rawText:'EXAMPLE STATE ENERGY BOARD LIMITED\nSubject: Letter of Award for Construction of Sample Station by Main Road, District Sample against tender No. ABC-001\nAnnexure III, IV & V\nTotal contract 1,23,456.78'}];
 const award={name:'Award.pdf',role:'AWARD',result:{...prepareTender(sheets),sheets}};
 const schedule={name:'Annexure-4.pdf',role:'REVIEW',result:{...prepareTender([]),sheets:[]}};
 const d=combineTender([award,schedule],'test');
 assert.deepEqual(d.missingAnnexures,['III','V']);
 assert.equal(d.metadata.clientName,'EXAMPLE STATE ENERGY BOARD LIMITED');
 assert.equal(d.metadata.name,'Construction of Sample Station');
 assert.equal(d.metadata.site,'District Sample');
 assert.equal(d.awardTotal,'123456.78');
 assert.equal(d.declaredTotal,'');
 assert.equal(d.rows.length,0);
});

test('conflicting award totals leave preview value unconfirmed',()=>{
 const sheets=[{name:'Page 1',page:1,rows:[],rawText:'Total contract 123.00\nTotal contract 456.00'}];
 const d=combineTender([{name:'Award.pdf',role:'AWARD',result:{...prepareTender(sheets),sheets}}],'test');
 assert.equal(d.awardTotal,null);
});

test('damaged Roman reference is flagged without claiming a missing schedule',()=>{
 const award={role:'AWARD',name:'award.pdf',result:{metadata:{},warnings:[],coverage:[],rows:[],sheets:[
   {name:'PDF page 2',rawText:'Annexures LIL, V',rows:[]}
 ]}};
 const d=combineTender([award],'test');
 assert.deepEqual(d.missingAnnexures,['V']);
 assert.match(d.warnings.join(' '),/Unclear annexure reference/);
});

test('combineTender propagates LINE tax method when all schedules reconcile per-line GST',()=>{
 const makeOrder=val=>prepareTender([{
  name:'PDF page 1',
  page:1,
  rows:[
   ['Sl.No.','Description','Qty','UOM','Unit Price','Amount'],
   ['1','Transformer','1','NO','100.03','100.03'],
   ['','','','IGST@','18%','18.01'],
   ['2','Cable','1','M',val,val],
   ['','','','IGST@','18%','18.01'],
   ['','','','','Total Order Value','236.08']
  ]
 }]);
 const a=makeOrder('100.03');
 const b=makeOrder('100.03');
 assert.equal(a.taxMethod,'LINE');
 const combined=combineTender([
  {name:'WO_1.pdf',role:'SCHEDULE',result:a},
  {name:'WO_2.pdf',role:'SCHEDULE',result:b},
 ],'multi-line-tax');
 assert.equal(combined.rows.length,4);
 assert.equal(combined.declaredTotal,'400.12');
 assert.equal(combined.declaredTax,'72.04');
 assert.equal(combined.taxMethod,'LINE');
});
