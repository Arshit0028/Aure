import test from 'node:test';
import assert from 'node:assert/strict';
import { comparePage, readImage, reviewScans } from '../src/modules/projects/groqReview.js';

const row={point:'1',description:'Cable',uom:'M',quantity:'12',rate:'30.00',amount:'360.00'};
const name='PDF page 1 (OCR)';
const draft=()=>({sheets:[{name,ocr:true,page:1}],coverage:[{name}],rows:[{...row,source:name+' / table row 3'}]});
test('no silent price edits or positional matching after missing and duplicate lines',()=>{
  const local=[{...row},{...row,point:'2'},{...row,point:'3'}];
  const result=comparePage(local,[{...row,point:'3',rate:'30'},{...row,rate:'300'}, {...row,point:'4'}]);
  assert.equal(result.flagged,2);
  assert.equal(result.extras.length,1);
  assert.equal(local[0].rate,'30.00');
  assert.equal(local[0].scanVerified,false);
  assert.match(local[0].visionNote,/300/);
  assert.equal(local[1].scanConflict,true);
  assert.equal(local[2].scanConflict,undefined);
  assert.equal(comparePage([{...row}],[row,row]).flagged,1);
});
test('missing key and provider failure keep the local draft and redact errors',async()=>{
  for(const key of ['', 'fake']){
    const d=draft();
    let renders=0;
    await reviewScans(d,[{}],{key,render:async()=>{renders++;},read:async()=>{throw Error('PRIVATE');}});
    assert.equal(renders,key?1:0);
    assert.equal(d.vision.checked,0);
    assert.deepEqual(d.rows,draft().rows);
    assert.doesNotMatch(JSON.stringify(d),/PRIVATE/);
  }
});
test('multi-file page uses correct original and marks coverage when amount differs',async()=>{
  const d=draft();
  d.sheets[0].name=d.coverage[0].name='S2 / '+name;
  d.rows[0].point='S2-1';
  d.rows[0].source='S2 / '+d.rows[0].source;
  await reviewScans(d,[{buffer:'first'},{buffer:'second'}],{key:'fake',render:async b=>b,read:async b=>{
    assert.equal(b,'second');return [{...row,amount:'36'}];
  }});
  assert.equal(d.vision.checked,1);
  assert.equal(d.coverage[0].visionReview,true);
  assert.match(d.rows[0].visionNote,/amount/);
});
test('provider receives only the supplied image and rejects truncated or malformed output',async()=>{
  const send=(finish_reason,rows)=>readImage(Buffer.from('image'),'fake',undefined,async(url,options)=>{
    assert.equal(new URL(url).hostname,'api.groq.com');
    assert.equal(options.redirect,'error');
    assert.match(JSON.parse(options.body).messages[0].content[1].image_url.url,/^data:image\/jpeg;base64,/);
    return {ok:true,json:async()=>({choices:[{finish_reason,message:{content:JSON.stringify({rows})}}]})};
  });
  await assert.rejects(send('length',[row]));
  await assert.rejects(send('stop',[{...row,rate:0}]));
  assert.deepEqual(await send('stop',[row]),[row]);
});
test('render an actual PDF in the offline subprocess without sending it',async()=>{
  const {default:PDF}=await import('pdfkit');
  const {reviewImage}=await import('../src/modules/projects/pdfLocal.js');
  const doc=new PDF();
  doc.text('BOQ test').end();
  const parts=[];
  for await(const chunk of doc)parts.push(chunk);
  const jpeg=await reviewImage(Buffer.concat(parts),1,AbortSignal.timeout(15000));
  assert.deepEqual([...jpeg.subarray(0,2)],[255,216]);
});

test('the signed source review keeps vision flags even when all row counts match',async()=>{
  const {signInspection,verifySourceReview}=await import('../src/modules/projects/sourceReview.js');
  const sourceHash='test-hash',plant='test-plant';
  const coverage=[{name,extracted:1,tableDetected:true,visionReview:true}];
  const receipt=signInspection({sourceHash,coverage},plant);
  const body={receipt,rows:draft().rows,coverageReview:[{name,count:1,visionReview:false}]};
  assert.throws(()=>verifySourceReview({body,plant,sourceHash}),/Explain/);
  body.coverageReview[0].reason='Confirmed original printed amount';
  assert.equal(verifySourceReview({body,plant,sourceHash}).coverage[0].visionReview,true);
});

test('check disputed BOQ pages before references, stop on quota, never expose provider text', async()=>{
  const d=draft();
  d.sheets=Array.from({length:8},(_,i)=>({name:'Page '+(i+1),page:i+1,ocr:true}));
  d.coverage=d.sheets.map(({name})=>({name}));
  d.rows=[{...row,source:'Page 2 / row 1'}, {...row,source:'Page 8 / row 1',referenceCheck:true}];
  const order=[];
  await reviewScans(d,[{}],{key:'fake',render:async(_,n)=>{order.push(n);return Buffer.from('image');},
    read:async(...args)=>order.length===1?[row]:readImage(...args,async()=>({ok:false,status:429,statusText:'PRIVATE'}))});
  assert.deepEqual(order,[8,2]);
  assert.deepEqual(d.vision.checkedPages,['Page 8']);
  assert.match(d.vision.notes[0],/rate or usage limit/);
  assert.doesNotMatch(JSON.stringify(d.vision),/PRIVATE/);
  assert.equal(d.rows[1].referenceCheck,true);
});

test('truncated page keeps local readings and allows the next page inside the same budget',async()=>{
  const d=draft();
  d.sheets.push({name:'next',ocr:true,page:2});
  d.coverage.push({name:'next'});
  d.rows.push({...row,source:'next / row 1'});
  await reviewScans(d,[{}],{key:'fake',render:async(_,p)=>Buffer.from(String(p)),
    read:(bytes,key,signal)=>bytes.toString()==='2'?[row]:readImage(bytes,key,signal,async()=>({
      ok:true,json:async()=>({choices:[{finish_reason:'length'}]})
    }))});
  assert.deepEqual(d.vision.checkedPages,['next']);
  assert.match(d.vision.notes[0],/incomplete page/);
  assert.equal(d.rows[0].amount,row.amount);
});

test('equivalent UOM spellings and comma-formatted numbers do not trigger false scan conflicts',()=>{
  const local=[{point:'1',description:'Plastering - 12mm thick',uom:'SQM',quantity:'1,200.00',rate:'150.00',amount:'1,80,000.00'}];
  const vision=[{point:'1',description:'Plastering 12mm thick.',uom:'Sq.m.',quantity:'1200',rate:'150',amount:'180000'}];
  const res=comparePage(local,vision);
  assert.equal(res.flagged,0);
  assert.equal(local[0].scanConflict,undefined);
  assert.equal(local[0].visionNote,undefined);
});

