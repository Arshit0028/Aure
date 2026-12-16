// Build/release gate: real offline PDF text and image-only OCR, no DB or network.
import assert from 'node:assert/strict';
import PDFDocument from 'pdfkit';
import {createCanvas} from '@napi-rs/canvas';
import {extractPdfLocal} from '../src/modules/projects/pdfLocal.js';
process.env.PROJECT_PDF_ENGINE='portable';
export function scannedFixture(){
 const c=createCanvas(1200,380),ctx=c.getContext('2d');
 ctx.fillStyle='#ffffff';ctx.fillRect(0,0,c.width,c.height);
 ctx.fillStyle='#000000';ctx.font='bold 50px sans-serif';
 ctx.fillText('CONTRACT SCHEDULE',40,75);
 ctx.font='44px sans-serif';
 ctx.fillText('A1 INSTALL PIPE NOS 2 125 250',40,180);
 ctx.fillText('TOTAL INR 250',40,280);
 return c.toBuffer('image/png');
}
function pdf(render){return new Promise((resolve,reject)=>{const d=new PDFDocument({size:'A4'}),chunks=[];d.on('data',x=>chunks.push(x));d.on('end',()=>resolve(Buffer.concat(chunks)));d.on('error',reject);render(d);d.end();});}
const text=await pdf(d=>{d.fontSize(16).text('Contract schedule with priced installation quantities');d.text('A1     Install pipe     NOS     2     125     250');});
const scan=await pdf(d=>d.image(scannedFixture(),35,50,{width:525}));
for(const [input,ocr] of [[text,false],[scan,true]]){
 const result=await extractPdfLocal(input),sheet=result.sheets?.[0];
 assert.ok(sheet,JSON.stringify(result.warnings));
 const printed=sheet.rows.map(r=>r.join(' ')).join(' ').toUpperCase().replace(/\s+/g,' ');
 assert.match(printed,/INSTALL PIPE/);assert.match(printed,/\b125\b.*\b250\b/);
 assert.equal(sheet.name.includes('(OCR)'),ocr);
}
console.log('Project OCR release gate: selectable text and image-only PDF verified, entirely offline.');
