import { carry, extractPage } from './extraction.js';
import { buildReport } from './report.js';
import { AppError, badRequest } from '../../../utils/errors.js';
import { digest } from '../policy.js';

export const safeMessage = e => e instanceof AppError ? e.message : 'Reader interrupted. Resume to retry this page.';

export async function readTender({doc,client,store,progress,signal,lookahead=4}) {
  const pages=[], failures=[];
  let context=[], stopped, bytes=0, currentDoc=null;
  const total=doc.total;
  let resumed=0;
  const update=()=>progress({total,processed:pages.length,failed:failures.length,resumed});
  update();

  let readChain=Promise.resolve();
  const serialRead=page=>{
    const run=readChain.then(()=>doc.read(page));
    readChain=run.catch(()=>{});
    return run;
  };
  const prefetched=new Map();
  const preparePage=page=>{
    if(prefetched.has(page))return prefetched.get(page);
    const task=(async()=>{
      const saved=await store.get(page);
      if(saved?.lines)return {saved,lines:saved.lines};
      const source=await serialRead(page);
      if(source.lines)return {saved,lines:source.lines};
      if(stopped)throw stopped;
      const lines=await client.scan(source.image,page);
      if(!lines.length)throw badRequest('No readable lines found.');
      await store.set(page,{lines});
      return {saved,lines};
    })();
    task.catch(()=>{});
    prefetched.set(page,task);
    return task;
  };
  const warm=Math.max(1,Math.min(6,Number(lookahead)||1));
  for(let k=1;k<=Math.min(total,warm);k++)preparePage(k);

  for (let page=1;page<=total;page++) {
    signal?.throwIfAborted();
    if(!stopped&&page+warm<=total)preparePage(page+warm);
    const loc=doc.locate?.(page) || {docIndex:1,docName:null,localPage:page};
    if (currentDoc!==null && loc.docIndex!==currentDoc) context=[];
    currentDoc=loc.docIndex;
    try {
      const signature=digest(context);
      const task=preparePage(page);
      prefetched.delete(page);
      const {saved,lines}=await task;
      const reusable=saved?.signature===signature && saved.records;
      if (!reusable && stopped) throw stopped;
      const records=reusable || await extractPage(lines,context,client);
      const result={page,docIndex:loc.docIndex,docName:loc.docName,localPage:loc.localPage,lines,records,signature};
      bytes+=Buffer.byteLength(JSON.stringify(result));
      if (bytes>24*1024*1024) throw badRequest('Review data exceeds 24 MB. Split this tender into volumes.');
      if (reusable) resumed++;
      else await store.set(page,result);
      pages.push(result);
      context=carry(context,lines);
    } catch (error) {
      prefetched.delete(page);
      signal?.throwIfAborted();
      const message=safeMessage(error);
      failures.push({page,docIndex:loc.docIndex,docName:loc.docName,localPage:loc.localPage,message});
      if (/rate limit|credentials|rejected the model|temporarily unavailable|exceeds 24 MB/.test(message)) stopped=error;
      context=[];
    }
    update();
  }
  return {report:buildReport(pages,failures,doc.documents),failures,resumed,processed:pages.length,total,documents:doc.documents||[]};
}
