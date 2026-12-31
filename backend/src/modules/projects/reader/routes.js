import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { annexureUpload } from '../../../middleware/annexureUpload.js';
import { requirePermission } from '../../../middleware/auth.js';
import { asyncHandler, ok } from '../../../utils/http.js';
import { badRequest, conflict, notFound } from '../../../utils/errors.js';
import { digest } from '../policy.js';
import { encodeWorkbook } from '../workbook.js';
import { openDocument, openDocuments } from './document.js';
import { models, providerClient, providerStatus } from './provider.js';
import { readTender, safeMessage } from './run.js';
import { checkpoints } from './checkpoints.js';
import { workbookSheets } from './report.js';

const router=Router();
const jobs=new Map();
const owner=req=>String(req.nationalPlant._id)+'/'+String(req.user._id);
const upload=annexureUpload('Tender PDF',32*1024*1024,{fields:3,fieldSize:512},8);
const snapshot=job=>({id:job.id,state:job.state,...job.progress,error:job.error,documents:job.documents||[]});
const active=job=>job.state==='reading';

async function dispose(job) {
  jobs.delete(job.id);
  clearTimeout(job.timer);
  job.controller.abort();
  job.password=undefined;
  if (job.directory) await rm(job.directory,{recursive:true,force:true});
}
function expire(job) {
  clearTimeout(job.timer);
  job.timer=setTimeout(()=>{ void dispose(job).catch(()=>{}); },30*60*1000);
  job.timer.unref();
}

async function run(job,client,source) {
  const signal=job.controller.signal;
  let doc;
  try {
    doc=await openDocuments(job.files,job.password,signal);
    job.progress.total=doc.total;
    job.documents=doc.documents;
    const store=job.store=await checkpoints(job.plant,[job.owner,source,job.provider,models(job.provider)]);
    job.result=await readTender({doc,client,store,signal,progress:p=>{job.progress=p;}});
    job.state='finished';
  } catch (error) {
    job.state='error';
    job.password=undefined;
    job.error=safeMessage(error);
  } finally {
    doc?.close();
    if (!signal.aborted) expire(job);
  }
}

// Mounted inside the authenticated National plant router. Never allow selecting
// an arbitrary user, file path, provider URL, prompt or pricing model via HTTP.
router.use(requirePermission('projects.create','projects.import'),(req,res,next)=>{
  res.set('Cache-Control','private, no-store');
  next();
});
router.get('/capabilities',(req,res)=>ok(res,providerStatus()));
router.post('/',upload,asyncHandler(async(req,res)=>{
  const {provider,password,consent}=req.body;
  if (consent!=='yes') throw badRequest('Confirm that the selected provider may read all text and scanned pages.');
  if (password!=null && typeof password!=='string') throw badRequest('Invalid PDF password field.');
  const files = req.files?.length ? req.files : req.file ? [req.file] : [];
  if (!files.length || files.length>8) throw badRequest('Select one to eight PDF files.');
  if (files.reduce((sum,f)=>sum+(f.buffer?.length||0),0)>64*1024*1024) throw badRequest('Select up to 64 MB of PDFs in total.');
  for (const f of files) {
    if (!f?.buffer?.subarray(0,1024).includes('%PDF-')) throw badRequest('Select valid PDF files. A PDF header is missing in '+(f?.originalname||'a selected file')+'.');
  }
  const hashes=files.map(f=>digest(f.buffer));
  if (new Set(hashes).size!==files.length) throw badRequest('The same PDF was selected twice. Remove the duplicate.');
  const concurrency = provider==='groq' ? Math.max(1, Math.min(8, Number(process.env.GROQ_READER_CONCURRENCY) || 4)) : 1;
  const controller=new AbortController(), client=providerClient(provider,{signal:controller.signal,concurrency});
  const account=owner(req);
  const running=[...jobs.values()].filter(active);
  const source=hashes.length===1?hashes[0]:digest(hashes);
  const same=running.find(j=>j.owner===account);
  if (same && same.source===source && same.provider===provider && same.password===password) return ok(res,snapshot(same));
  if (same) throw conflict('A tender is already running. Wait for it to finish or stop the current read.');
  if (running.length>=2) throw conflict('Both PDF readers are busy. Retry shortly.');
  const job={id:randomUUID(),source,plant:req.nationalPlant._id,owner:account,provider,password,controller,state:'reading',progress:{total:null,processed:0,failed:0,resumed:0},documents:files.map((f,i)=>({index:i+1,name:f.originalname}))};
  jobs.set(job.id,job);
  try {
    const old=[...jobs.values()].filter(j=>!active(j));
    for (const previous of old.filter(j=>j.owner===account)) await dispose(previous);
    if (jobs.size>5) {
      const oldest=old.find(j=>jobs.has(j.id));
      if (oldest) await dispose(oldest);
    }
    job.directory=await mkdtemp(join(tmpdir(),'aure-reader-'));
    job.files=[];
    for (const [i,f] of files.entries()) {
      const filePath=join(job.directory,`source-${i+1}.pdf`);
      await writeFile(filePath,f.buffer,{mode:0o600});
      job.files.push({name:String(f.originalname||`document-${i+1}.pdf`).slice(0,200),path:filePath});
    }
    void run(job,client,source);
    ok(res,snapshot(job));
  } catch (error) { await dispose(job); throw error; }
}));

router.param('job',(req,res,next,id)=>{
  const job=jobs.get(id);
  if (!job || job.owner!==owner(req)) return next(notFound('Review expired. Select the same PDFs to resume.'));
  if (!active(job)) expire(job);
  req.reader=job;
  next();
});
router.get('/:job', (req,res)=>ok(res,snapshot(req.reader)));
router.delete('/:job',asyncHandler(async(req,res)=>{
  await dispose(req.reader);
  ok(res,{closed:true});
}));
router.get('/:job/report',asyncHandler(async(req,res)=>{
  if (!req.reader.result) throw conflict('Reading is still in progress.');
  ok(res,req.reader.result);
}));
router.get('/:job/excel',requirePermission('projects.export'),asyncHandler(async(req,res)=>{
  if (!req.reader.result) throw conflict('Reading is still in progress.');
  const bytes=await encodeWorkbook(workbookSheets(req.reader.result.report),res);
  res.attachment('tender-review.xlsx').send(bytes);
}));
router.get('/:job/page/:number',asyncHandler(async(req,res)=>{
  const job=req.reader, page=Number(req.params.number);
  if (!job.result || !Number.isInteger(page) || page<1 || page>job.result.total) throw badRequest('Invalid review page.');
  if (job.rendering) throw conflict('Page preview busy. Retry shortly.');
  job.rendering=true;
  let doc;
  try {
    const entry=job.documents?.find(d=>page>=d.startPage && page<=d.endPage);
    const localPage=entry ? page-entry.startPage+1 : page;
    const targetPath=entry ? job.files[entry.index-1]?.path : job.files[0]?.path;
    doc=await openDocument(targetPath,job.password,job.controller.signal);
    const {image}=await doc.read(localPage,true);
    const lines=(await job.store.get(page))?.lines || [];
    ok(res,{lines,image:image.toString('base64'),documentName:entry?.name||job.files[0]?.name||'',localPage,documentPages:entry?.pages||job.result.total});
  } finally { doc?.close(); job.rendering=false; }
}));
export default router;
