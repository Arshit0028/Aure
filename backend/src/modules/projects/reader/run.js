import { carry, extractPage } from './extraction.js';
import { buildReport } from './report.js';
import { AppError, badRequest } from '../../../utils/errors.js';
import { digest } from '../policy.js';

export const safeMessage = e => e instanceof AppError ? e.message : 'Reader interrupted. Resume to retry this page.';

export async function readTender({doc,client,store,progress,signal}) {
  const pages=[], failures=[];
  let context=[], stopped, bytes=0, currentDoc=null;
  const total=doc.total;
  let resumed=0;
  const update=()=>progress({total,processed:pages.length,failed:failures.length,resumed});
  update();
  for (let page=1;page<=total;page++) {
    signal?.throwIfAborted();
    const loc=doc.locate?.(page) || {docIndex:1,docName:null,localPage:page};
    if (currentDoc!==null && loc.docIndex!==currentDoc) context=[];
    currentDoc=loc.docIndex;
    try {
      // Results using a different preceding header must be extracted again,
      // for example when a missing page succeeds on the second pass.
      const signature=digest(context);
      const saved=await store.get(page);
      let lines=saved?.lines;
      if (!lines) {
        const source=await doc.read(page);
        if (!source.lines && stopped) throw stopped;
        lines=source.lines || await client.scan(source.image,page);
        if (!lines.length) throw badRequest('No readable lines found.');
        await store.set(page,{lines});
      }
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
