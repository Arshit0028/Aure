import test from 'node:test';
import assert from 'node:assert/strict';
import { assistTender } from '../../src/modules/projects/tenderAssistant.js';
import { splitTenders } from '../../src/modules/projects/tenderSelection.js';
import { combineTender, inspectPackage } from '../../src/modules/projects/tenderPackage.js';
import { prepareTender } from '../../src/modules/projects/tenderTables.js';

const layout = { header:'S1p1r1',point:0,description:1,uom:2,quantity:3,rate:4,amount:5 };
function parts(total='166.00') {
  const sheets = [{
    name:'PDF page 1',page:1,rawText:'Scheme: Canal works\nTender ID: T-0081\nMobile 9999999999\nmail@example.com',
    rows:[['Job index','Task narrative','Billing unit','Volume','Item cost','Extended amount'],
      ['A1','Excavate','CUM','5','33.20','166.00'],['','Subtotal','','','',total]]
  }];
  return [{name:'internal.pdf',role:'REVIEW',result:{sheets,...prepareTender(sheets)}}];
}
const reply = (layouts, fields=[]) => Response.json({choices:[{finish_reason:'stop',
  message:{content:JSON.stringify({fields,layouts})}}]});
const run = (docs, layouts) => assistTender(docs,{key:'fake',request:async()=>reply(layouts)});

test('separate different contracts before PDF decoding and never issue a mixed receipt', async()=>{
  const docs=['Annexure-IV.pdf','Award---A---SSD-584 Erection.pdf','Award---A---SSD-584 Supply.pdf',
    'Award--Erection--B--SSD-586.pdf','Award--Supply--B--SSD-586.pdf'];
  const result=await inspectPackage(docs.map((originalname,i)=>({originalname,buffer:Buffer.from('%PDF-'+i)})),'test',{assistance:'groq-v1'});
  assert.deepEqual(result,{tenderChoices:[{reference:'SSD-584',indices:[1,2]},{reference:'SSD-586',indices:[3,4]}],unassigned:[0]});
  const ref=tenderNo=>({name:'BOQ.pdf',result:{metadata:{tenderNo}}});
  assert.equal(splitTenders([ref('SSD-584/2026'),{name:docs[1]}]),null);
  assert.equal(splitTenders([ref('T-2026'),ref('T-2027')]).tenderChoices.length,2);
  assert.equal(splitTenders([ref('SSD-584/2026'),ref('SSD-584/2025')]).tenderChoices.length,2);
});

test('AI uses redacted excerpts, bounded column proposals and only verbatim fields',async()=>{
  const docs=parts();
  let sent;
  const result=await assistTender(docs,{key:'fake',request:async(url,options)=>{
    sent={url,options};
    return reply([layout],[
      {field:'name',page:'S1p1',quote:'Canal works'},
      {field:'tenderNo',page:'S1p1',quote:'T-0081'},
      {field:'clientName',page:'S1p1',quote:'Invented'},
      {field:'poNo',page:'S1p2',quote:'T-0081'},
      {field:'poNo',page:'S1p1',quote:'T-0081'},
      {field:'tenderNo',page:'S1p1',quote:'0081'},
      {field:'amount',page:'S1p1',quote:'166.00'}
    ]);
  }});
  assert.equal(sent.url,'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(sent.options.redirect,'error');
  assert.doesNotMatch(sent.options.body,/fake|internal\.pdf|9999999999|mail@example.com|Excavate/);
  assert.equal(JSON.parse(sent.options.body).response_format.json_schema.strict,true);
  assert.deepEqual(Object.keys(result.suggestions),['name','tenderNo']);
  assert.equal(result.recovered,1);
  assert.equal(docs[0].role,'SCHEDULE');
  assert.equal(docs[0].result.rows[0].amount,'166.00');
  assert.equal(docs[0].result.coverage[0].uncertainSections,1);
  assert.equal(docs[0].result.sheets[0].rows[0][1],'Task narrative');
});

test('ambiguous columns, changed subtotal, tax columns and unsupported role cannot create a priced line',async()=>{
  for(const layouts of [[{...layout,point:1}],[{...layout,rate:5,amount:4}],[{...layout,quantity:33}],[layout,layout]]){
    assert.equal((await run(parts(),layouts)).recovered,0);
  }
  assert.equal((await run(parts('167.00'),[layout])).recovered,0);
  const tax=parts();tax[0].result.sheets[0].rows[0][5]='Amount including GST';
  assert.equal((await run(tax,[layout])).recovered,0);
  for(const role of ['AWARD','FREE_SUPPLY','QUANTITY_LIST','SCHEDULE']){
    const docs=parts();docs[0].role=role;
    assert.equal((await run(docs,[layout])).recovered,0);
  }
});

test('legacy consent and ordinary uploads never request assistance, provider failures keep local results',async()=>{
  const result=await inspectPackage([{originalname:'table.csv',buffer:Buffer.from('Point,Description,Unit,Qty,Rate,Amount\n1,Cable,NOS,2,2,4')}],'test',{consent:true});
  assert.equal(result.assistant,undefined);
  assert.equal(result.rows.length,1);
  const docs=parts(), original=structuredClone(docs);
  assert.deepEqual(await assistTender(docs,{key:'  '}),{status:'unconfigured'});
  for(const [code,status] of [[401,'credentials'],[429,'busy'],[500,'offline']]){
    assert.deepEqual(await assistTender(docs,{key:'fake',request:async()=>new Response('private',{status:code})}),{status});
  }
  assert.deepEqual(await assistTender(docs,{key:'fake',request:async()=>{throw Error('private')}}),{status:'offline'});
  assert.deepEqual(docs,original);
});

test('unclear OCR Roman labels are flagged without manufacturing missing annexures',()=>{
  const doc=parts()[0];
  doc.role='AWARD';
  doc.result.sheets[0].rawText='Annexures V, I, IL, VI, LLL, L';
  const d=combineTender([doc],'hash');
  assert.deepEqual(d.missingAnnexures,['V','I','VI']);
  assert.equal(d.warnings.filter(w=>w.includes('Unclear annexure')).length,3);
});
