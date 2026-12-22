import test from 'node:test';
import assert from 'node:assert/strict';
import PDF from 'pdfkit';
import { PDFDocument,degrees } from 'pdf-lib';
import XLSX from 'xlsx';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDocument } from '../../src/modules/projects/reader/document.js';
import { extractPage, schema } from '../../src/modules/projects/reader/extraction.js';
import { decimal, multiply, normalizeDate } from '../../src/modules/projects/reader/figures.js';
import { readTender } from '../../src/modules/projects/reader/run.js';
import { buildReport,workbookSheets } from '../../src/modules/projects/reader/report.js';
import { encodeWorkbook } from '../../src/modules/projects/workbook.js';
import { badRequest } from '../../src/utils/errors.js';
import { z } from 'zod';

async function pdf(paint,options={}) {
  const doc=new PDF({autoFirstPage:false,...options});
  paint(doc);
  doc.end();
  const chunks=[];
  for await (const chunk of doc) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function fixture(t,bytes,password) {
  const dir=await mkdtemp(join(tmpdir(),'reader-test-'));
  const file=join(dir,'test.pdf');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await writeFile(file,bytes);
  const doc=await openDocument(file,password);
  t.after(doc.close);
  return doc;
}
const field=(name,quote,first,last=first)=>({name,quote,first,last});
const record=(kind,fields,continuationOf='')=>({kind,fields,continuationOf});
const line=(page,n,text)=>({page,line:n,text,bbox:[0,.1,1,.2]});
const page=(page,lines,records)=>({page,lines:lines.map((s,i)=>line(page,i+1,s)),records});
const store=()=>{const saved=new Map();return {get:p=>saved.get(p),set:(p,d)=>saved.set(p,d)};};
const mock=records=>({complete:true,records});

test('real 105-page digital PDF, all pages delivered, middle failure resumes with exact page and line evidence',async t=>{
  const doc=await fixture(t,await pdf(d=>{
    for (let i=1;i<=105;i++) {
      d.addPage().text('Reference '+i,45,25);
      if (i===105) d.text('1,20,000.00',260,90).text('Estimated tender value',45,90.5);
    }
  }));
  const cache=store(),events=[],calls=[];
  let fail=true;
  const client={extract:async(_,input)=>{
    const current=input.split('CURRENT\n')[1];
    calls.push(current);
    if (current.includes('[P50-L1]') && fail) throw badRequest('test interruption');
    return mock(current.includes('P105-L2')?[record('summary',[field('estimatedTenderValue','1,20,000.00','P105-L2')])]:[]);
  }};
  const run=()=>readTender({doc,client,store:cache,progress:e=>events.push(e)});
  const partial=await run();
  assert.equal(partial.processed,104);
  assert.equal(partial.failures[0].page,50);
  assert.equal(calls.length,105);
  fail=false;
  const done=await run();
  assert.deepEqual(events.at(-1),{processed:105,total:105,failed:0,resumed:103});
  assert.equal(calls.length,107); // page 51 now has different preceding context
  const amount=done.report.summary.find(c=>c.name==='estimatedTenderValue');
  assert.equal(amount.normalized,'120000');
  assert.equal(amount.page,105);
  assert.equal(amount.line,2);
  assert.match(amount.source,/^Estimated tender value +1,20,000.00$/);
  assert.ok(cache.get(105).lines[1].bbox[2]>.4);
});

test('real password, malformed PDF and rotation. 90 degree display transform restores line order',async t=>{
  const locked=await pdf(d=>d.addPage().text('Private tender'),{userPassword:'fixture',ownerPassword:'owner'});
  await assert.rejects(fixture(t,locked),/Password/);
  await assert.rejects(fixture(t,locked,'wrong'),/Password/);
  const unlocked=await fixture(t,locked,'fixture');
  assert.equal((await unlocked.read(1)).lines[0].text,'Private tender');
  await assert.rejects(fixture(t,Buffer.from('%PDF-1.7 damaged')),/Cannot open/);
  const src=await PDFDocument.create();
  const sheet=src.addPage([500,600]);
  sheet.setRotation(degrees(90));
  sheet.drawText('Second row',{x:120,y:40,rotate:degrees(90)});
  sheet.drawText('First row',{x:60,y:40,rotate:degrees(90)});
  const doc=await fixture(t,await src.save());
  const {lines}=await doc.read(1);
  assert.deepEqual(lines.map(l=>l.text),['First row','Second row']);
  assert.ok(lines[0].bbox[1]<lines[1].bbox[1]);
});

test('real scan-only, mixed pages and collapsed columns trigger image review. OCR response is a fixture',async t=>{
  const { createCanvas }=await import('../../ocr/node_modules/@napi-rs/canvas/index.js');
  const image=createCanvas(900,1100),ctx=image.getContext('2d');
  ctx.fillStyle='white';ctx.fillRect(0,0,900,1100);
  ctx.fillStyle='black';ctx.font='48px sans-serif';ctx.fillText('EMD 4000',70,150);
  const bytes=image.toBuffer('image/png');
  const scan=await fixture(t,await pdf(d=>d.addPage().image(bytes,0,0,{width:510})));
  const mixed=await fixture(t,await pdf(d=>{
    d.addPage().text('Tender details');
    d.addPage().text('Text header').image(bytes,0,140,{width:510});
    d.addPage().text('Item Description Qty Unit Rate Amount').text('1 Cable 2 M 50 100');
    d.addPage();
  }));
  const first=await scan.read(1);
  assert.equal(first.image.readUInt16BE(0),0xffd8);
  assert.ok((await mixed.read(1)).lines);
  assert.ok((await mixed.read(2)).image);
  assert.ok((await mixed.read(3)).image);
  const result=await readTender({doc:mixed,store:store(),progress:()=>{},client:{
    async scan(_,n) {
      if (n===4) throw badRequest('Unreadable page');
      return [{...line(n,1,n===2?'EMD 4000':'Item Description Qty Unit Rate Amount'),ocr:true}];
    },
    extract:async(_,s)=>mock(s.split('CURRENT\n')[1].includes('EMD')?[record('summary',[field('emd','4000','P2-L1')])]:[])
  }});
  assert.equal(result.report.summary.find(c=>c.name==='emd').confidence,'OCR, approximate');
  assert.equal(result.processed,3);
  assert.equal(result.failures[0].page,4);
});

test('Indian decimals, dates, Hindi, wrapped items, latest and old values, mismatches, and five-sheet export',async()=>{
  assert.equal(decimal('₹ 1.25 crore'),'12500000');
  assert.equal(decimal('२.५ लाख'),'250000');
  assert.equal(decimal('23,4,222'),null);
  assert.equal(multiply('0.1','0.2'),'0.02');
  assert.equal(normalizeDate('9 Aug 2026 10:00 IST'),'09-08-2026 10:00 IST');
  assert.equal(normalizeDate('31/02/2026'),null);
  const items=[page(1,['Estimated value 1 lakh','Published 19/09/2026 11:15','07 Earthwork','in hard soil'],[
    record('summary',[field('estimatedTenderValue','1 lakh','P1-L1')]),
    record('dates',[field('publish','19/09/2026 11:15','P1-L2')]),
    record('boq',[field('itemNumber','07','P1-L3'),field('description','Earthwork in hard soil','P1-L3','P1-L4')])
  ]),page(2,['m3  5  75  380','Deadline 19/12/2026 replaced by 21/12/2026'],[
    record('boq',[field('unit','m3','P2-L1'),field('quantity','5','P2-L1'),field('rate','75','P2-L1'),field('amount','380','P2-L1')],'P1-L3'),
    record('corrigendum',[field('change','Deadline','P2-L2'),field('oldValue','19/12/2026','P2-L2'),field('latestValue','21/12/2026','P2-L2')])
  ])];
  const report=buildReport(items);
  assert.equal(report.total,'380');
  assert.deepEqual(report.rows.map(r=>[r.kind,r.start,r.end]),[['boq','P1-L3','P2-L1'],['corrigendum','P2-L2','P2-L2']]);
  assert.equal(report.rows[0].cells[1].value,'Earthwork\nin hard soil');
  assert.match(report.issues[0].label,/375/);
  assert.match(report.issues[1].label,/BOQ sum 380/);
  assert.equal(report.summary.find(c=>c.name==='emd').value,null);
  const book=XLSX.read(await encodeWorkbook(workbookSheets(report)));
  assert.deepEqual(book.SheetNames,['Summary','Works','BOQ','Dates','Issues']);
  assert.equal(book.Sheets.BOQ.C2.v,'07');
  assert.equal(book.Sheets.Dates.D2.v,'19-09-2026 11:15');
});

test('flags unsupported values, partial digits and conflicts without overwriting',async()=>{
  const report=buildReport([page(1,['EMD 2000','EMD 3000'],[
    record('summary',[field('emd','2000','P1-L1'),field('emd','3000','P1-L2'),
      field('tenderFee','200','P1-L1'),field('title','Fabricated','P55-L1')])
  ])]);
  assert.equal(report.issues.length,4);
  assert.equal(report.summary.find(c=>c.name==='tenderFee').value,null);
  assert.equal(report.summary.filter(c=>c.status==='Conflict').length,2);
  const prompts=[];
  await extractPage(Array.from({length:65},(_,i)=>line(2,i+1,'टेंडर विवरण')),[],{extract:async(_,text)=>{
    prompts.push(text);return mock([]);
  }});
  assert.equal(prompts.length,3);
  assert.match(prompts[2],/\[P2-L65\]/);
  assert.equal(z.toJSONSchema(schema).additionalProperties,false);
});
