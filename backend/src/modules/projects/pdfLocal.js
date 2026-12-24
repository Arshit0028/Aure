import { mergePointReads } from '../../../ocr/cellReader.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { unrule } from './nativeGrid.js';
const run=promisify(execFile);
const options={timeout:15000,maxBuffer:1024*1024,encoding:'utf8',windowsHide:true};
const MAX_PAGES=60;
const portableScript=fileURLToPath(new URL('../../../ocr/extract.mjs',import.meta.url));
// Never expose ERP credentials to an untrusted document processor.
const isolatedEnv=()=>({PATH:process.env.PATH||'',HOME:tmpdir(),TMPDIR:tmpdir(),LANG:'C.UTF-8',OMP_THREAD_LIMIT:'2',...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{})});
const portable=async(file)=>{
 const {stdout}=await run(process.execPath,['--max-old-space-size=512',portableScript,file],{...options,timeout:240000,maxBuffer:12*1024*1024,env:isolatedEnv(),killSignal:'SIGKILL'});
 const {pages}=JSON.parse(stdout);
 if(!Array.isArray(pages)||!pages.length||pages.length>MAX_PAGES||pages.some(p=>typeof p.content!=='string'||!p.content.trim()))throw Error('Incomplete local PDF read');
 const ocrPages=pages.filter(p=>p.ocr&&!p.empty).length;
 return {sheets:pages.map((p,i)=>pageSheet(p.content,i+1,p.ocr,p.empty?null:p.gridRows,p.alternatives,p.topMatter,p.cellReads,p.empty)),warnings:[ocrPages?'Offline OCR read '+ocrPages+' scanned page(s). Verify every digit, unit, description and printed amount.':'Offline text extraction completed. Verify column alignment and every printed value.','All PDF pages were read; detected grid cells and numeric OCR are provisional. Check the original values and any unrecognized pages. Never infer material quantities from descriptions.']};
};
function pageSheet(page,index,ocr=false,gridRows,alternatives,topMatter,cellReads,empty=false){
  // Preserve the printed ordering. Wrapped rows, blanks and merged cells are
  // intentionally NOT inferred, so the operator can compare with the source.
  const lines=empty?[]:page.replace(/\r/g,'').split('\n');
  const rows=empty?[]:Array.isArray(gridRows)&&gridRows.length?gridRows:lines.map(line=>line.trim().split(/\s{2,}|\t+/).map(v=>v.trim()));
  if(rows.length>1000||rows.some(r=>r.length>50))throw Error('Page exceeds review limits');
  return {name:'PDF page '+index+(ocr?' (OCR)':''),rows,ocr,page:index,grid:Array.isArray(gridRows)&&gridRows.length>0,rawText:page,...(cellReads?.length?{cellReads}:{}),...(topMatter?{topMatter}:{}),...(alternatives?{alternatives}:{})};
}
let running=0;
const waiters=[];
/** Local-only, bounded and optional. No network, shell, or user-derived paths. */
export async function extractPdfLocal(buffer){
  if(running>=1){
    if(waiters.length>=12)return {busy:true,rows:[],warnings:['Local PDF extraction is busy. Retry shortly or enter reviewed rows.']};
    await new Promise(resolve=>waiters.push(resolve));
  }
  running++;
  let dir;
  try{
    dir=await mkdtemp(join(tmpdir(),'aure-pdf-'));
    const file=join(dir,'source.pdf');await writeFile(file,buffer,{mode:0o600});
    // The packaged production engine is the default, not a system-binary dependency.
    if(process.env.PROJECT_PDF_ENGINE!=='native'){
      try{return await portable(file);}
      catch(error){
        // Only fall back for a missing runtime. Keep document and time limits.
        if(!/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find native binding/.test(error.stderr||''))throw error;
      }
    }
    const info=await run('pdfinfo',[file],{...options,env:isolatedEnv()});
    const count=Number(info.stdout.match(/^Pages:\s+(\d+)/m)?.[1]);
    if(!Number.isInteger(count)||count<1||count>MAX_PAGES)return {rows:[],warnings:['Local PDF extraction supports up to '+MAX_PAGES+' pages per document. Split the review.']};
    const {stdout}=await run('pdftotext',['-layout','-enc','UTF-8',file,'-'],{...options,env:isolatedEnv()});
    const pages=stdout.split('\f').slice(0,count);
    while(pages.length<count)pages.push('');
    const sheets=[];let ocrPages=0;
    for(let i=0;i<count;i++){
      let content=pages[i],ocr=false,gridRows;const cellReads=[];
      if(content.replace(/\s/g,'').length<40){
        // Do not output partial OCR or invent columns. The render is capped
        // to 2300 pixels on the longest edge to bound memory and CPU.
        const prefix=join(dir,'page-'+(i+1));
        await run('pdftoppm',['-f',String(i+1),'-l',String(i+1),'-singlefile','-scale-to','2300','-gray',file,prefix],{...options,env:isolatedEnv()});
        const image=prefix+'.pgm',grid=unrule(await readFile(image));
        if(grid)await writeFile(image,grid.image);
        const args=[image,prefix,'--psm','6','-c','preserve_interword_spaces=1','txt'];
        if(grid)args.push('tsv');
        await run('tesseract',args,{...options,timeout:45000,env:isolatedEnv()});
        content=await readFile(prefix+'.txt','utf8');
        if(grid)gridRows=grid.rows(await readFile(prefix+'.tsv','utf8'));
        if(grid)for(const zoom of [1.55,2])for(const pass of grid.compact(zoom,gridRows)){
          const compact=prefix+'-cells';
          try {
            await writeFile(compact+'.pgm',pass.image);
            await run('tesseract',[compact+'.pgm',compact,'--psm','6','tsv'],{...options,timeout:15000,env:isolatedEnv()});
            const cells=pass.rows(await readFile(compact+'.tsv','utf8'));
            if(!pass.references)cellReads.push(cells);
            else mergePointReads(cellReads.at(-1),cells,0);
          } catch { break; } // retain the primary OCR and its review requirements
        }
        ocr=true;ocrPages++;
      }
      if(!content.trim())return {rows:[],warnings:['At least one PDF page could not be read. Use an original schedule or manual review; partial extraction was discarded.']};
      sheets.push(pageSheet(content,i+1,ocr,gridRows,undefined,undefined,cellReads));
    }
    return {sheets,warnings:[ocrPages?'Local OCR read '+ocrPages+' scanned page(s). OCR can misread digits, UOMs and wrapped rows. Verify every value against the printed contract.':'Local text extraction completed. Verify source-column alignment, wrapped descriptions and every printed value.','PDF text columns are provisional, not an approved BOQ. Never infer material quantities from descriptions.']};
  }catch{return {rows:[],warnings:['Local PDF extraction unavailable or incomplete. Check the server extraction readiness, or upload a readable original schedule. No data was posted.']};}
  finally{if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>{});running--;if(waiters.length)waiters.shift()();}
}



// Deliberately separate from the cached offline read. Never cache page images.
export async function reviewImage(buffer,page,signal){
  const dir=await mkdtemp(join(tmpdir(),'aure-review-'));
  try {
    const file=join(dir,'source.pdf');
    await writeFile(file,buffer,{mode:0o600});
    const script=fileURLToPath(new URL('../../../ocr/renderPage.mjs',import.meta.url));
    const {stdout}=await run(process.execPath,['--max-old-space-size=384',script,file,String(page)],
      {...options,signal,encoding:'buffer',maxBuffer:2800000,env:isolatedEnv(),killSignal:'SIGKILL'});
    if(stdout[0]!==255||stdout[1]!==216)throw Error('Invalid render');
    return stdout;
  } finally { await rm(dir,{recursive:true,force:true}); }
}
