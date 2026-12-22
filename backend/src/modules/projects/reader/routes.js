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
import { openDocument } from './document.js';
import { models, providerClient } from './provider.js';
import { readTender, safeMessage } from './run.js';
import { checkpoints } from './checkpoints.js';
import { workbookSheets } from './report.js';

const router=Router();
const jobs=new Map();
const owner=req=>String(req.nationalPlant._id)+'/'+String(req.user._id);
const upload=annexureUpload('Tender PDF',32*1024*1024,{fields:3,fieldSize:512});
const snapshot=job=>({id:job.id,state:job.state,...job.progress,error:job.error});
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
    doc=await openDocument(job.file,job.password,signal);
    job.progress.total=doc.total;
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
router.use(requirePermission('projects.import'),(req,res,next)=>{
  res.set('Cache-Control','private, no-store');
  next();
});
router.post('/',upload,asyncHandler(async(req,res)=>{
  const {provider,password,consent}=req.body;
  if (consent!=='yes') throw badRequest('Confirm that the selected provider may read all text and scanned pages.');
  if (password!=null && typeof password!=='string') throw badRequest('Invalid PDF password field.');
  const bytes=req.file?.buffer;
  if (!bytes?.subarray(0,1024).includes('%PDF-')) throw badRequest('Select a valid PDF file. The PDF header is missing.');
  const controller=new AbortController(), client=providerClient(provider,{signal:controller.signal});
  const account=owner(req);
  const running=[...jobs.values()].filter(active);
  const source=digest(bytes);
  const same=running.find(j=>j.owner===account);
  if (same && same.source===source && same.provider===provider && same.password===password) return ok(res,snapshot(same));
  if (same) throw conflict('A tender is already running. Wait for it to finish or stop the current read.');
  if (running.length>=2) throw conflict('Both PDF readers are busy. Retry shortly.');
  const job={id:randomUUID(),source,plant:req.nationalPlant._id,owner:account,provider,password,controller,state:'reading',progress:{total:null,processed:0,failed:0,resumed:0}};
  jobs.set(job.id,job);
  try {
    const old=[...jobs.values()].filter(j=>!active(j));
    for (const previous of old.filter(j=>j.owner===account)) await dispose(previous);
    if (jobs.size>5) {
      const oldest=old.find(j=>jobs.has(j.id));
      if (oldest) await dispose(oldest);
    }
    job.directory=await mkdtemp(join(tmpdir(),'aure-reader-'));
    job.file=join(job.directory,'source.pdf');
    await writeFile(job.file,bytes,{mode:0o600});
    void run(job,client,source);
    ok(res,snapshot(job));
  } catch (error) { await dispose(job); throw error; }
}));

router.param('job',(req,res,next,id)=>{
  const job=jobs.get(id);
  if (!job || job.owner!==owner(req)) return next(notFound('Review expired. Select the same PDF to resume.'));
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
    doc=await openDocument(job.file,job.password,job.controller.signal);
    const {image}=await doc.read(page,true);
    const lines=(await job.store.get(page))?.lines || [];
    ok(res,{lines,image:image.toString('base64')});
  } finally { doc?.close(); job.rendering=false; }
}));
export default router;
