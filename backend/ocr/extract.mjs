// Private offline PDF processor. Child process only: never imports ERP, DB, or cloud credentials.
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { createWorker, PSM, OEM } from 'tesseract.js';
import language from '@tesseract.js-data/eng';
import { cellReader,expandCells,serialColumn,mergePointReads } from './cellReader.mjs';
import { tableMontage,tsvCells,numericMontage,referenceMontage,headerMontage,gridBounds,textGrid,textColumns } from './grid.mjs';
import { getDocument, OPS, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';

const require=createRequire(import.meta.url);
const root=dirname(require.resolve('pdfjs-dist/package.json'));
const MAX_PAGES=60, MAX_OCR_PAGES=24, MAX_EDGE=2300, MAX_TEXT=4*1024*1024;
function layout(items, viewport = null, util = null){
 const lines=[];
 for(const item of items){
  if(typeof item.str!=='string'||!item.str.trim())continue;
  let x, y, size, w;
  if(viewport&&util){
   const [,,c,d,vx,vy]=util.transform(viewport.transform,item.transform);
   x=vx; y=vy; size=Math.hypot(c,d)||10; w=Math.abs(item.width||0)*viewport.scale;
  }else{
   const [,,,h,tx,ty]=item.transform;
   x=tx; y=ty; size=Math.abs(h)||10; w=Math.abs(item.width||0);
  }
  let row=lines.find(r=>Math.abs(r.y-y)<=Math.max(1.5,Math.min(size,r.size)*0.35));
  if(!row){row={y,size,items:[]};lines.push(row);}
  row.items.push({x,w,size,text:item.str});
 }
 return lines.sort((a,b)=>viewport?a.y-b.y:b.y-a.y).map(r=>{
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
 if(input.length>32*1024*1024)throw Error('PDF size exceeds limit');
 const task=getDocument({verbosity:0,data:new Uint8Array(input),cMapUrl:join(root,'cmaps')+'/',cMapPacked:true,standardFontDataUrl:join(root,'standard_fonts')+'/',useSystemFonts:false,isEvalSupported:false,stopAtErrors:true,maxImageSize:40000000,disableFontFace:true});
 doc=await task.promise;
 if(doc.numPages<1||doc.numPages>MAX_PAGES)throw Error('PDF page limit');
 const pages=[];let total=0,ocrCount=0,prevColumns=null;
 for(let i=1;i<=doc.numPages;i++){
  const page=await doc.getPage(i);
  const view=page.getViewport({scale:1});
  if(!Number.isFinite(view.width)||!Number.isFinite(view.height)||Math.min(view.width,view.height)<=0)throw Error('Invalid page dimensions');
  const text=await page.getTextContent();
  const cellReads=[];
  let content=layout(text.items,view,Util),ocr=false,empty=false,gridRows,alternatives,topMatter;
  const ops=await page.getOperatorList();
  const largeImage=ops.fnArray.some((fn,j)=>fn===OPS.paintImageXObject&&Number(ops.argsArray[j]?.[1])*Number(ops.argsArray[j]?.[2])>180000||fn===OPS.paintInlineImageXObject&&Number(ops.argsArray[j]?.[0]?.width)*Number(ops.argsArray[j]?.[0]?.height)>180000);
  // A small selectable header does not prove that the scanned schedule is selectable.
  // For a mixed image/text page the reviewer must compare the full printed page.
  if(content.replace(/\s/g,'').length<40||largeImage){
   ocrCount++;
   if(ocrCount>MAX_OCR_PAGES)throw Error('Offline OCR page limit');
   const viewport=page.getViewport({scale:MAX_EDGE/Math.max(view.width,view.height)});
   const canvas=createCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height)),ctx=canvas.getContext('2d');
   await page.render({canvasContext:ctx,viewport,canvas}).promise;
   if(!worker){
    worker=await createWorker('eng',OEM.LSTM_ONLY,{langPath:language.langPath,gzip:language.gzip,cacheMethod:'none',logger:()=>{}});
    await worker.setParameters({tessedit_pageseg_mode:PSM.SINGLE_BLOCK,preserve_interword_spaces:'1'});
   }
   const table=tableMontage(canvas,createCanvas);
   const result=await worker.recognize((table?.canvas||canvas).toBuffer('image/png'),{}, {text:true,tsv:!!table});
   content=result.data.text;ocr=true;
   if(table){
     // The grid montage deliberately separates columns. Read the uncut
     // heading independently so a full-width scope is not split into prices.
     // Bound the extra OCR to a small section of each original page.
     if (table.grid.ys[0] >= Math.round(canvas.height * 0.08)) {
       const cap=createCanvas(canvas.width,Math.ceil(canvas.height*.28));
       cap.getContext('2d').drawImage(canvas,0,0);
       try{const heading=await worker.recognize(cap.toBuffer('image/png'),{}, {text:true});topMatter=heading.data.text;}
       catch{/* Source review remains available when header OCR fails. */}
       finally{cap.width=1;cap.height=1;}
     }
     gridRows=tsvCells(result.data.tsv,table.rects);
     // Recover only the header caption candidates, not numeric or description
     // contents of actual work lines. Independently recognized captions must
     // match position and at least three named column roles.
     const roles=v=>{const n=String(v||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();return /^(?:s no|sr no|sl no|point|ref|serial no|item no)$/.test(n)?'point':/^(?:description|sub head item of work|activity|particulars|item description)$/.test(n)?'description':/^(?:unit|uom|measure)$/.test(n)?'uom':/^(?:qty|quantity|count)$/.test(n)?'quantity':/^(?:rate|unit rates?(?: rs| inr)?|price)$/.test(n)?'rate':/^(?:total amount(?: rs| inr)?|amount|total)$/.test(n)?'amount':null;};
     const best=rows=>rows.slice(0,5).map((r,i)=>({i,count:r.map(roles).filter(Boolean).length})).sort((a,b)=>b.count-a.count)[0];
     if((best(gridRows)?.count||0)<5){
       const header=headerMontage(table,createCanvas);
       if(header.canvas.width*header.canvas.height<=10000000){
         const pass=await worker.recognize(header.canvas.toBuffer('image/png'),{}, {text:true,tsv:true});
         const values=tsvCells(pass.data.tsv,header.rects),candidate=best(values);
         if(candidate&&candidate.count>=3&&candidate.count>best(gridRows).count){
           const i=candidate.i;const row=gridRows[i];const newer=values[i];
           if(!row.some((v,j)=>roles(v)&&roles(newer[j])&&roles(v)!==roles(newer[j])))gridRows[i]=row.map((v,j)=>roles(newer[j])?newer[j]:v);
         }
       }
     }
     const numbers=numericMontage(table,gridRows,createCanvas);
     if(numbers&&numbers.canvas.width*numbers.canvas.height<=12000000){
       try{
         await worker.setParameters({tessedit_char_whitelist:'0123456789.,',tessedit_pageseg_mode:PSM.SINGLE_BLOCK});
         const pass=await worker.recognize(numbers.canvas.toBuffer('image/png'),{}, {text:true,tsv:true});
         const values=tsvCells(pass.data.tsv,numbers.rects);alternatives=gridRows.map(row=>row.map(()=>''));
         for(let row=numbers.headerIndex+1;row<values.length;row++)for(let j=0;j<numbers.cols.length;j++){
           const col=numbers.cols[j],v=values[row][j]?.trim(),old=gridRows[row][col];
           if(v&&/^[0-9][0-9,.]*$/.test(v)&&v!==old){
             // Keep a readable first-pass value; the tender parser compares
             // both readings and may suggest only a unique reconciliation.
             // Never prefer the whitelist blindly (it can drop punctuation).
             const readable=/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/;
             if(readable.test(String(old||'').trim())||!readable.test(v))alternatives[row][col]=v;
             else {alternatives[row][col]=old||'(blank)';gridRows[row][col]=v;}
           }
         }
       }catch{/* Keep first-pass grid cells when the independent numeric read fails. */}finally{await worker.setParameters({tessedit_char_whitelist:'',tessedit_pageseg_mode:PSM.SINGLE_BLOCK});}
     }
     if(numbers?.referenceCols?.length){
       const refs=referenceMontage(table,numbers,createCanvas);
       if(refs&&refs.canvas.width*refs.canvas.height<10000000)try{
         alternatives ||=gridRows.map(r=>r.map(()=>''));
         const result=await worker.recognize(refs.canvas.toBuffer('image/png'),{}, {text:true,tsv:true});
         const values=tsvCells(result.data.tsv,refs.rects);
         for(let i=numbers.headerIndex+1;i<values.length;i++)for(let j=0;j<refs.cols.length;j++){
           const col=refs.cols[j],v=values[i][j]?.trim(),old=gridRows[i][col];
           if(v&&v!==old){
             const valid=col===numbers.pointColumn?s=>/^[A-Za-z]*\d+[A-Za-z0-9./-]*(?:\([A-Za-z0-9]+\))?$/.test(String(s||'').replace(/\s/g,'')):s=>/^[A-Za-z]{2,8}\.?$/.test(String(s||'').trim());
             if(valid(v)&&!valid(old)){alternatives[i][col]=old||'(blank)';gridRows[i][col]=v;}
             else alternatives[i][col]=v;
           }
         }
       }catch{/* Keep primary source cells. */}
     }
     // Re-read the original pixels independently of the compressed grid.
     // No credentials or network access are needed by this worker.
     const {width,height}=table.clean;
     const pixels=table.clean.getContext('2d').getImageData(0,0,width,height).data;
     for(const zoom of [1.55,2]){
       const compact=cellReader(table.grid,(x,y)=>x>=0&&x<width&&y>=0&&y<height?pixels[4*(y*width+x)]:255,zoom,numbers?.pointColumn>=0?numbers.pointColumn:serialColumn(gridRows));
       if(!compact)break;
       for(const pass of [compact,compact.references].filter(Boolean)){
         const sheet=createCanvas(pass.width,pass.height);
         try {
           const ctx=sheet.getContext('2d'),img=ctx.createImageData(pass.width,pass.height);
           for(let i=0;i<pass.data.length;i++){
             img.data[4*i]=img.data[4*i+1]=img.data[4*i+2]=pass.data[i];img.data[4*i+3]=255;
           }
           ctx.putImageData(img,0,0);
           const read=await worker.recognize(sheet.toBuffer('image/png'),{}, {text:true,tsv:true});
           const cells=expandCells(tsvCells(read.data.tsv,pass.rects),pass.cols,table.grid.xs.length-1);
           if(pass===compact)cellReads.push(cells);
           else mergePointReads(cellReads.at(-1),cells,pass.cols[0]);
         }catch{break;}finally{sheet.width=1;sheet.height=1;}
       }
     }
     if(!gridRows.some(r=>r.filter(Boolean).length>=3)){gridRows=undefined;alternatives=undefined;}
   }
   canvas.width=1;canvas.height=1;
  }else if(text.items.length>10){
   const viewport=page.getViewport({scale:1600/Math.max(view.width,view.height)});
   const canvas=createCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height)),ctx=canvas.getContext('2d');await page.render({canvasContext:ctx,viewport,canvas}).promise;
   const bounds=gridBounds(ctx.getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height);
   if(bounds){const candidate=textGrid(text.items,viewport,bounds);if(candidate.some(row=>row.filter(Boolean).length>=4))gridRows=candidate;}
   if(!gridRows){const cols=textColumns(text.items,view,Util,prevColumns);if(cols?.some(row=>row.filter(Boolean).length>=4)){gridRows=cols;if(cols.columns)prevColumns=cols.columns;}}
   canvas.width=1;canvas.height=1;
  }
  if(!content.trim()){content='[No readable text on page]';empty=true;gridRows=undefined;}
  total+=Buffer.byteLength(content)+Buffer.byteLength(topMatter||'');if(total>MAX_TEXT)throw Error('PDF text limit');
  pages.push({content,ocr,...(empty?{empty:true}:{}),...(topMatter?{topMatter}:{}),...(gridRows?{gridRows,alternatives,cellReads}: {})});page.cleanup();
 }
 if(pages.every(p=>p.empty))throw Error('Unreadable PDF');
 process.stdout.write(JSON.stringify({pages}));
}catch{
 process.stderr.write('Offline PDF processing failed or exceeded a review limit.\n');process.exitCode=1;
}finally{
 if(worker)await worker.terminate().catch(()=>{});
 if(doc)await doc.destroy().catch(()=>{});
}


