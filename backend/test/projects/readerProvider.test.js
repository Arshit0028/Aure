import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { providerClient } from '../../src/modules/projects/reader/provider.js';

const keys = {TENDER_OPENAI_API_KEY:'fixture-openai',GROQ_API_KEY:'fixture-groq'};
const result = {complete:true,rows:[
  {text:'मात्रा २०',bbox:[10,260,350,300]},
  {text:'Tender notice',bbox:[10,10,350,50]}
]};
const reply = (value,status='completed') => Response.json({status,output:[
  {type:'reasoning'}, {type:'message',content:[{type:'output_text',text:JSON.stringify(value)}]}
]});

test('Responses uses its own server key, one inline image, explicit model and no stored response',async()=>{
  const calls = [], delays = [];
  const client = providerClient('openai',{keys,sleep:async n=>delays.push(n),request:async(url,options)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    assert.equal(options.headers.Authorization,'Bearer fixture-openai');
    const data = JSON.parse(options.body);
    calls.push(data);
    assert.ok(data.model);
    assert.equal(data.store,false);
    assert.ok(!options.body.includes('fixture-'));
    if (calls.length===1) return new Response(null,{status:429,headers:{'retry-after':'3'}});
    if (calls.length===2) return new Response(null,{status:503});
    return reply(data.instructions==='test'?{items:[]}:result);
  }});
  const lines = await client.scan(Buffer.from('jpeg'),5);
  assert.deepEqual(delays,[3000,2000]);
  assert.deepEqual(lines.map(l=>[l.page,l.line,l.text]),[[5,1,'Tender notice'],[5,2,'मात्रा २०']]);
  assert.equal(calls[0].input[0].content.filter(v=>v.type==='input_image').length,1);
  await client.extract('test','[P5-L2] मात्रा २०',z.strictObject({items:z.array(z.string())}));
  assert.equal(calls[3].text.format.strict,true);
  assert.equal(calls[3].text.format.schema.additionalProperties,false);
});

test('Groq is an explicit separate destination with queued one-image calls',async()=>{
  let active=0;
  const client=providerClient('groq',{keys, request:async(url,options)=>{
    assert.equal(++active,1);
    assert.equal(new URL(url).hostname,'api.groq.com');
    assert.equal(options.headers.Authorization,'Bearer fixture-groq');
    await new Promise(resolve=>setTimeout(resolve,5));
    active--;
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(result)}}]});
  }});
  await Promise.all([1,2].map(page=>client.scan(Buffer.from('jpeg'),page)));
});

test('invalid output, refusal, unreadable pages and provider errors never yield accepted lines or leak raw errors',async()=>{
  assert.throws(()=>providerClient('openai',{keys:{GROQ_API_KEY:'test'}}),/not configured/);
  for (const response of [new Response('private',{status:401}),new Response('invalid JSON'),
    reply(result,'incomplete'),reply({...result,complete:false}),reply({...result,rows:[]}),
    reply({...result,rows:[{text:'Bad',bbox:[0,0,3000,1]}]})]) {
    const client = providerClient('openai',{keys,request:async()=>response});
    await assert.rejects(client.scan(Buffer.alloc(2),1),e=>!e.message.includes('private'));
  }
  await assert.rejects(providerClient('openai',{keys}).scan(Buffer.alloc(4000000),1),/upload limit/);
});
