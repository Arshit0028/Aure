import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import PDFDocument from 'pdfkit';
import mongoose from 'mongoose';
import { inspectAnnexure, validateFile } from '../../src/modules/projects/import.js';
import { sourceManifest } from '../../src/modules/projects/tenderPackage.js';
import { normalizeRows, summary, MAX_PROJECT_FILE_BYTES, MAX_PROJECT_PACKAGE_BYTES, INLINE_DOCUMENT_BYTES } from '../../src/modules/projects/policy.js';
import { NationalProjectDocument } from '../../src/models/nationalProject.js';
import express from 'express';
import {once} from 'node:events';
import {annexureUpload} from '../../src/middleware/annexureUpload.js';
import {ANNEXURE_MAX_BYTES} from '../../src/models/quotationAnnexure.js';
import {errorHandler} from '../../src/middleware/error.js';

const headings=['Sl.No.', 'Description of Work', 'Unit', 'Qty', 'Rate per unit', 'Amount (in Rs.)'];
const line=['001','Café wiring','Nos','2','₹125','₹250'];

test('UTF-8 CSV keeps printed references, Unicode and currency through review',async()=>{
  const buffer=Buffer.from([headings,line,['','Subtotal','','','','₹250']].map(r=>r.join(',')).join('\r\n'));
  const draft=await inspectAnnexure({originalname:'contract.CSV',buffer});
  const bom=await inspectAnnexure({originalname:'contract.csv',buffer:Buffer.concat([Buffer.from([239,187,191]),buffer])});
  assert.equal(bom.rows[0].point,'001');
  assert.equal(draft.rows[0].description,'Café wiring');
  assert.equal(draft.rows[0].point,'001');
  assert.equal(summary(normalizeRows(draft.rows)),25000);
  assert.equal(draft.declaredTotal,'250');
});

test('wide Excel formatting is harmless but actual out-of-range cells still block import',async()=>{
  const sheet=XLSX.utils.aoa_to_sheet([headings,line]);
  sheet['!ref']='A1:BA2';
  const book=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book,sheet,'Schedule');
  const read=()=>inspectAnnexure({originalname:'a.xlsx',buffer:XLSX.write(book,{type:'buffer',bookType:'xlsx'})});
  assert.equal((await read()).rows[0].amount,'250');
  sheet.BA2={t:'n',v:0};
  await assert.rejects(read,/50 columns/);
});

test('project file size boundary and empty files',()=>{
  const file={originalname:'contract.csv',buffer:Buffer.alloc(32*1024*1024)};
  assert.equal(validateFile(file),file);
  for(const size of [0,file.buffer.length+1])assert.throws(()=>validateFile({...file,buffer:Buffer.alloc(size)}),/32 MB/);
});

test('read a complete selectable PDF schedule without a provider',async()=>{
  const buffer=await new Promise((resolve,reject)=>{
    const doc=new PDFDocument(),parts=[];
    doc.on('data',x=>parts.push(x)).on('end',()=>resolve(Buffer.concat(parts))).on('error',reject);
    doc.fontSize(10);
    [['Point','Description','Unit','Quantity','Rate','Amount'],['A1','Install wiring','NOS','2','125','250']].forEach((row,i)=>
      row.forEach((value,j)=>doc.text(value,[40,110,260,320,410,490][j],60+i*24,{lineBreak:false})));
    doc.end();
  });
  const draft=await inspectAnnexure({originalname:'schedule.pdf',buffer});
  assert.equal(draft.rows.length,1,JSON.stringify(draft.warnings));
  assert.equal(summary(normalizeRows(draft.rows)),25000);
});


test('multipart accepts the inclusive boundary and reports the correct per-module limit',async t=>{
  const app=express();
  const limits={projects:MAX_PROJECT_FILE_BYTES,quotations:ANNEXURE_MAX_BYTES};
  for(const [name,bytes] of Object.entries(limits)){
    app.post('/'+name,annexureUpload(name,bytes),(req,res)=>res.json({size:req.file.size}));
  }
  app.use(errorHandler);
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await once(server,'listening');
  for(const [name,bytes] of Object.entries(limits)){
    for(const extra of [0,1]){
      const body=new FormData();
      body.append('file',new Blob([Buffer.alloc(bytes+extra)]),'schedule.pdf');
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/'+name,{method:'POST',body});
      const data=await response.json();
      assert.equal(response.status,extra?413:200);
      if(extra)assert.ok(data.error.message.includes(bytes/1048576+' MB'));
      else assert.equal(data.size,bytes);
    }
  }
});

test('sourceManifest enforces 32 MB per-file and 64 MB aggregate package limits',()=>{
  assert.equal(MAX_PROJECT_FILE_BYTES,32*1024*1024);
  assert.equal(MAX_PROJECT_PACKAGE_BYTES,64*1024*1024);
  assert.equal(INLINE_DOCUMENT_BYTES,15*1024*1024);
  const pdf=(size,tag)=>{const b=Buffer.alloc(size);Buffer.from('%PDF-1.4\n').copy(b);b[b.length-1]=tag;return b;};
  const full={originalname:'a.pdf',buffer:pdf(MAX_PROJECT_FILE_BYTES,1)};
  const second={originalname:'b.pdf',buffer:pdf(MAX_PROJECT_FILE_BYTES,2)};
  const exact=sourceManifest([full,second]);
  assert.equal(exact.hashes.length,2);
  assert.throws(()=>sourceManifest([full,second,{originalname:'c.pdf',buffer:pdf(10,3)}]),/64 MB/);
});

test('NationalProjectDocument accepts GridFS reference without inline buffer and requires a payload',async()=>{
  const oid=()=>new mongoose.Types.ObjectId();
  const base={plant:oid(),project:oid(),kind:'ANNEXURE',documentKey:'DEFAULT',revision:1,name:'schedule.pdf',mime:'application/pdf',checksum:'abc',bytes:16*1024*1024};
  await new NationalProjectDocument({...base,content:Buffer.from('pdf')}).validate();
  await new NationalProjectDocument({...base,gridfsId:oid()}).validate();
  await assert.rejects(()=>new NationalProjectDocument(base).validate(),err=>Boolean(err?.errors?.content));
});

test('read a selectable PDF larger than 5 MB without a provider',async()=>{
  const buffer=await new Promise((resolve,reject)=>{
    const doc=new PDFDocument({compress:false}),parts=[];
    doc.on('data',x=>parts.push(x)).on('end',()=>resolve(Buffer.concat(parts))).on('error',reject);
    doc.fontSize(10);
    [['Point','Description','Unit','Quantity','Rate','Amount'],['A1','Install wiring','NOS','2','125','250']].forEach((row,i)=>
      row.forEach((value,j)=>doc.text(value,[40,110,260,320,410,490][j],60+i*24,{lineBreak:false})));
    doc.addContent('% '+'A'.repeat(5*1024*1024+4096));
    doc.end();
  });
  assert.ok(buffer.length>5*1024*1024);
  const draft=await inspectAnnexure({originalname:'large.pdf',buffer});
  assert.equal(draft.rows.length,1,JSON.stringify(draft.warnings));
  assert.equal(summary(normalizeRows(draft.rows)),25000);
});
