// Private offline PDF processor. Child process only: never imports ERP, DB, or cloud credentials.
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { createWorker, PSM, OEM } from 'tesseract.js';
import language from '@tesseract.js-data/eng';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const require=createRequire(import.meta.url);
const root=dirname(require.resolve('pdfjs-dist/package.json'));
const MAX_PAGES=12, MAX_EDGE=1800, MAX_TEXT=1024*1024;
function layout(items){
 const lines=[];
 for(const item of items){
  if(typeof item.str!=='string'||!item.str.trim())continue;
  const [,,,h,x,y]=item.transform;
  const size=Math.abs(h)||10;
  let row=lines.find(r=>Math.abs(r.y-y)<=Math.max(1.5,Math.min(size,r.size)*0.35));
  if(!row){row={y,size,items:[]};lines.push(row);}
  row.items.push({x,w:item.width,size,text:item.str});
 }
 return lines.sort((a,b)=>b.y-a.y).map(r=>{
  const cells=r.items.sort((a,b)=>a.x-b.x);let previous=null, text='';
  for(const c of cells){
   if(previous){const gap=c.x-(previous.x+previous.w);if(gap>Math.max(6,c.size*.9))text+='   ';else if(gap>c.size*.12&&!text.endsWith(' ')&&!c.text.startsWith(' '))text+=' ';}
   text+=c.text;previous=c;
  }
  return text;
 }).join('\n');
}
let doc,worker;
try{
 const input=await fs.readFile(process.argv[2]);
 if(input.length>5*1024*1024)throw Error('PDF size exceeds limit');
 const task=getDocument({data:new Uint8Array(input),cMapUrl:join(root,'cmaps')+'/',cMapPacked:true,standardFontDataUrl:join(root,'standard_fonts')+'/',useSystemFonts:false,isEvalSupported:false,stopAtErrors:true,maxImageSize:20000000,disableFontFace:true});
 doc=await task.promise;
 if(doc.numPages<1||doc.numPages>MAX_PAGES)throw Error('PDF page limit');
 const pages=[];let total=0;
 for(let i=1;i<=doc.numPages;i++){
  const page=await doc.getPage(i);
  const text=await page.getTextContent();
  let content=layout(text.items),ocr=false;
  // A small selectable header does not prove that the scanned schedule is selectable.
  // For a mixed image/text page the reviewer must compare the full printed page.
  if(content.replace(/\s/g,'').length<40){
   const view=page.getViewport({scale:1});
   if(!Number.isFinite(view.width)||!Number.isFinite(view.height)||Math.min(view.width,view.height)<=0)throw Error('Invalid page dimensions');
   const viewport=page.getViewport({scale:MAX_EDGE/Math.max(view.width,view.height)});
   const canvas=createCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height)),ctx=canvas.getContext('2d');
   await page.render({canvasContext:ctx,viewport,canvas}).promise;
   if(!worker){
    worker=await createWorker('eng',OEM.LSTM_ONLY,{langPath:language.langPath,gzip:language.gzip,cacheMethod:'none',logger:()=>{}});
    await worker.setParameters({tessedit_pageseg_mode:PSM.SINGLE_BLOCK,preserve_interword_spaces:'1'});
   }
   const result=await worker.recognize(canvas.toBuffer('image/png'));
   content=result.data.text;ocr=true;
   canvas.width=1;canvas.height=1;
  }
  if(!content.trim())throw Error('Unreadable PDF page');
  total+=Buffer.byteLength(content);if(total>MAX_TEXT)throw Error('PDF text limit');
  pages.push({content,ocr});page.cleanup();
 }
 process.stdout.write(JSON.stringify({pages}));
}catch{
 process.stderr.write('Offline PDF processing failed or exceeded a review limit.\n');process.exitCode=1;
}finally{
 if(worker)await worker.terminate().catch(()=>{});
 if(doc)await doc.destroy().catch(()=>{});
}
