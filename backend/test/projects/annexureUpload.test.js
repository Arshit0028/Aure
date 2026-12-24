import test from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import PDFDocument from 'pdfkit';
import { PDFDocument as PdfLibDoc, degrees, StandardFonts } from 'pdf-lib';
import mongoose from 'mongoose';
import { inspectAnnexure, validateFile } from '../../src/modules/projects/import.js';
import { sourceManifest } from '../../src/modules/projects/tenderPackage.js';
import { normalizeRows, allocateTax, summary, MAX_PROJECT_FILE_BYTES, MAX_PROJECT_PACKAGE_BYTES, INLINE_DOCUMENT_BYTES } from '../../src/modules/projects/policy.js';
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

test('reads 2-line wrapped headers, headerless continuation, carry-forward, split CGST/SGST, Rs. /- and blank divider pages',async()=>{
  const buffer=await new Promise((resolve,reject)=>{
    const d=new PDFDocument({autoFirstPage:false}),parts=[];
    d.on('data',x=>parts.push(x)).on('end',()=>resolve(Buffer.concat(parts))).on('error',reject);
    const xs=[35,85,290,345,405,490];
    d.addPage({size:'A4'}).fontSize(9);
    d.text('STATE POWER TRANSMISSION CORPORATION LIMITED',35,30);
    ['Sl.','Item','Order','Unit of','Basic Rate','Taxable'].forEach((t,j)=>d.text(t,xs[j],60,{lineBreak:false}));
    ['No.','Description','Qty','Measure','(Rs.)','Value (Rs.)'].forEach((t,j)=>d.text(t,xs[j],72,{lineBreak:false}));
    [['1','11kV VCB Panel Outdoor','2','NOS','Rs. 1,25,000.00/-','Rs. 2,50,000.00/-'],
     ['2','33kV Current Transformer','3','NOS','50,000.00','1,50,000.00']].forEach((r,i)=>r.forEach((v,j)=>d.text(v,xs[j],96+i*20,{lineBreak:false})));
    d.text('Carried Forward to Page 2',xs[1],160,{lineBreak:false});d.text('4,00,000.00',xs[5],160,{lineBreak:false});
    d.addPage({size:'A4'}).fontSize(9);
    d.text('Brought Forward from Page 1',xs[1],40,{lineBreak:false});d.text('4,00,000.00',xs[5],40,{lineBreak:false});
    [['3','Earthing Copper Strip 50x6mm','100','MTR','1,000.00','1,00,000.00'],
     ['4','Control Cable 12C x 2.5 sqmm','500','MTR','200.00','1,00,000.00']].forEach((r,i)=>r.forEach((v,j)=>d.text(v,xs[j],70+i*20,{lineBreak:false})));
    d.text('Total Basic Value',xs[1],130,{lineBreak:false});d.text('6,00,000.00',xs[5],130,{lineBreak:false});
    d.text('CGST @ 9%',xs[1],150,{lineBreak:false});d.text('54,000.00',xs[5],150,{lineBreak:false});
    d.text('SGST @ 9%',xs[1],170,{lineBreak:false});d.text('54,000.00',xs[5],170,{lineBreak:false});
    d.text('Grand Total',xs[1],190,{lineBreak:false});d.text('7,08,000.00',xs[5],190,{lineBreak:false});
    d.addPage({size:'A4'});
    d.end();
  });
  const draft=await inspectAnnexure({originalname:'multi-feature.pdf',buffer});
  assert.equal(draft.rows.length,4);
  assert.deepEqual(draft.rows.map(r=>r.point),['1','2','3','4']);
  assert.equal(draft.declaredTotal,'6,00,000.00');
  assert.equal(draft.declaredTax,'108000.00');
  assert.deepEqual(draft.rows.map(r=>r.gst),['18','18','18','18']);
  assert.equal(draft.coverage.length,3);
  assert.equal(draft.coverage[2].tableDetected,false);
  const norm=normalizeRows(draft.rows);
  assert.equal(summary(norm),60000000);
  assert.equal(allocateTax(norm,'GROUP').total,10800000);
});

test('reads 90-degree rotated landscape digital BOQ PDF cleanly',async()=>{
  const doc=await PdfLibDoc.create();
  const font=await doc.embedFont(StandardFonts.Helvetica);
  const page=doc.addPage([595,842]);
  page.setRotation(degrees(90));
  const row=(visY,vals)=>[40,100,340,420,500,620].forEach((visX,j)=>page.drawText(vals[j],{x:visY,y:visX,size:10,font,rotate:degrees(90)}));
  row(80,['Sl.No.','Description','Unit','Qty','Rate','Amount']);
  row(110,['1','Landscape Switchgear','NOS','2','15000.00','30000.00']);
  row(140,['2','Landscape Busbar','MTR','10','500.00','5000.00']);
  row(170,['','Sub Total','','','','35000.00']);
  const draft=await inspectAnnexure({originalname:'rotated.pdf',buffer:Buffer.from(await doc.save())});
  assert.equal(draft.rows.length,2);
  assert.equal(draft.declaredTotal,'35000.00');
  assert.equal(summary(normalizeRows(draft.rows)),3500000);
});

test('reads 35-page BOM-prefixed digital BOQ PDF beyond the legacy 24-page limit',async()=>{
  const raw=await new Promise((resolve,reject)=>{
    const d=new PDFDocument({autoFirstPage:false}),parts=[];
    d.on('data',x=>parts.push(x)).on('end',()=>resolve(Buffer.concat(parts))).on('error',reject);
    const xs=[35,95,290,350,420,500];
    for(let p=1;p<=35;p++){
      d.addPage({size:'A4'}).fontSize(9);
      ['Sl.No.','Description','Unit','Qty','Rate','Amount'].forEach((t,j)=>d.text(t,xs[j],50,{lineBreak:false}));
      [String(p),'Item on page '+p,'NOS','1','1000.00','1000.00'].forEach((v,j)=>d.text(v,xs[j],75,{lineBreak:false}));
      if(p===35){d.text('Sub Total',xs[1],110,{lineBreak:false});d.text('35,000.00',xs[5],110,{lineBreak:false});}
    }
    d.end();
  });
  const bom=Buffer.concat([Buffer.from([0xef,0xbb,0xbf,0x0a]),raw]);
  const draft=await inspectAnnexure({originalname:'long-35.pdf',buffer:bom});
  assert.equal(draft.rows.length,35);
  assert.equal(draft.declaredTotal,'35,000.00');
  assert.equal(summary(normalizeRows(draft.rows)),3500000);
});
