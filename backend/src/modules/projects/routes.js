import { projectRequisitions, submissionOptions } from './boqRequisitions.js';
import tenderReader from './reader/routes.js';
import { Router } from 'express';
import { annexureUpload } from '../../middleware/annexureUpload.js';
import mongoose from 'mongoose';
import { encodeWorkbook } from './workbook.js';
import PDFDocument from 'pdfkit';
import { officialHeader } from '../../services/pdf/officialBrand.js';
import { NATIONAL_NAME,NATIONAL_WEBSITE } from '../../services/nationalIdentity.js';
import { authenticate, requirePermission } from '../../middleware/auth.js';
import { withTransaction } from '../../config/db.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { badRequest, conflict } from '../../utils/errors.js';
import { requireNationalPlant } from '../../services/civilBoq.js';
import { NationalProject,NationalProjectEvent } from '../../models/nationalProject.js';
import { inspectPackage } from './tenderPackage.js';
import { reviewMasters } from './import.js';
import { digest, extendedPaise, MAX_PROJECT_FILE_BYTES } from './policy.js';
import { accountingHandoff } from './accounting.js';
import { manageProject,createProject,listProjects,detail,uploadDocument,documentAction,downloadDocument,actionProject,decideEvent,stageLargeAttachments,dropLargeAttachments } from './service.js';
import { sourceManifest } from './tenderPackage.js';
import { suggestRawMaterials, applyProjectMaterialPlans } from './aiMaterials.js';
import { emitProjectHandoverAsync, sendProjectStatusEmail, getNationalTrail } from './automation.js';
import { getNationalPortalSummary, createEquipmentProduct } from './portalSummary.js';
import { listNationalSops, getOrderSop, updateOrderSop, addSheetWastageReceipt, addDailyProductionReport } from './orderSopService.js';

const r=Router();
const upload=annexureUpload('Project files',MAX_PROJECT_FILE_BYTES,{fields:3,fieldSize:3*1024*1024});
const tenderUpload=annexureUpload('Each tender file',MAX_PROJECT_FILE_BYTES,{fields:3,fieldSize:3*1024*1024},8);
const read=requirePermission('projects.read');
const M=n=>mongoose.model(n);
const isInternalProjectUser=u=>['projects.update','projects.create','projects.approve','projects.post','projects.export','admin.read'].some(k=>u?.permissionSet?.has(k)||u?.permissionSet?.has('*'));
const body=req=>{try{return JSON.parse(req.body?.payload||'{}');}catch{throw badRequest('Invalid project review payload.');}};
const tx=fn=>withTransaction(fn).catch(e=>{if(e?.code===11000)throw conflict('A matching project, document, master or transaction already exists. Refresh and review.');throw e;});
r.use(authenticate);
r.use(asyncHandler(async(req,res,next)=>{req.nationalPlant=await requireNationalPlant();next();}));
r.get('/',read,asyncHandler(async(req,res)=>ok(res,await listProjects(req.nationalPlant._id,req.query,req.user))));
r.get('/portal-summary',requirePermission('projects.read','sales.read','production.read'),asyncHandler(async(req,res)=>ok(res,await getNationalPortalSummary({plant:req.nationalPlant._id,actor:req.user}))));
r.get('/trail',requirePermission('projects.read','projects.update','admin.read'),asyncHandler(async(req,res)=>{
  if(!isInternalProjectUser(req.user))throw badRequest('Operational project permission is required.');
  ok(res,await getNationalTrail({plant:req.nationalPlant._id,actor:req.user,moduleFilter:String(req.query.module||''),limit:req.query.limit}));
}));
r.post('/ai-materials',requirePermission('projects.create','projects.import'),asyncHandler(async(req,res)=>ok(res,await suggestRawMaterials({plant:req.nationalPlant._id,points:req.body?.points}))));
r.post('/equipment-products',requirePermission('sales.create'),asyncHandler(async(req,res)=>created(res,await tx(session=>createEquipmentProduct({plant:req.nationalPlant._id,body:req.body,actor:req.user,session})))));
const sopRead=requirePermission('projects.read','production.read','sales.read','accounts.read','inventory.read','quality.read','dispatch.read');
const sopWrite=requirePermission('projects.create','projects.update','projects.approve','production.update','production.create','sales.update','accounts.update','inventory.update','quality.update','dispatch.update');
r.get('/sops',sopRead,asyncHandler(async(req,res)=>ok(res,await listNationalSops({plant:req.nationalPlant._id}))));
r.get('/sops/:salesOrderId',sopRead,asyncHandler(async(req,res)=>ok(res,await getOrderSop({plant:req.nationalPlant._id,salesOrderId:req.params.salesOrderId,actor:req.user}))));
r.put('/sops/:salesOrderId',sopWrite,asyncHandler(async(req,res)=>ok(res,await updateOrderSop({plant:req.nationalPlant._id,salesOrderId:req.params.salesOrderId,body:req.body,actor:req.user}))));
r.post('/sops/:salesOrderId/wastage',sopWrite,asyncHandler(async(req,res)=>created(res,await addSheetWastageReceipt({plant:req.nationalPlant._id,salesOrderId:req.params.salesOrderId,body:req.body,actor:req.user}))));
r.post('/sops/:salesOrderId/dpr',sopWrite,asyncHandler(async(req,res)=>created(res,await addDailyProductionReport({plant:req.nationalPlant._id,salesOrderId:req.params.salesOrderId,body:req.body,actor:req.user}))));
r.use('/reader',tenderReader);
r.post('/inspect',requirePermission('projects.create','projects.import'),tenderUpload,asyncHandler(async(req,res)=>ok(res,await inspectPackage(req.files,req.nationalPlant._id,{assistance:req.body?.assistance,vision:req.body?.groqReview==='yes'}))));
r.post('/review',requirePermission('projects.create','projects.import'),asyncHandler(async(req,res)=>ok(res,await reviewMasters({plant:req.nationalPlant._id,rows:req.body.rows,sourceHash:req.body.sourceHash,taxMethod:req.body.taxMethod||"GROUP",allowDistinctKinds:Boolean(req.body.allowDistinctKinds)}))));
r.post('/',requirePermission('projects.create','projects.import'),tenderUpload,asyncHandler(async(req,res)=>{
  sourceManifest(req.files);
  const large=await stageLargeAttachments(req.files,req.nationalPlant._id);
  try{
    created(res,await tx(session=>createProject({body:body(req),files:req.files,large,actor:req.user,session})));
  }catch(error){
    await dropLargeAttachments(large);
    throw error;
  }
}));
r.get('/lookup/:kind',read,asyncHandler(async(req,res)=>{
 if(!['projects.update','projects.create','projects.post','projects.approve'].some(k=>req.user.permissionSet?.has(k)))throw badRequest('Project lookup requires an operational project permission.');
 const plant=req.nationalPlant._id,q=String(req.query.q||'').trim().slice(0,100),regex=new RegExp(q.replace(/[.*+?^$${}()|[\]\\]/g,'\\$&'),'i');
 const kind=req.params.kind;let rows=[];
 if(kind==='items')rows=await M('Item').find({plant,isActive:true,type:{$ne:'SERVICE'},$or:[{sku:regex},{name:regex}]}).select('sku name type uom').populate('uom','code').sort({sku:1}).limit(40).lean();
 else if(kind==='warehouses')rows=await M('Warehouse').find({plant,isActive:{$ne:false},name:regex}).select('code name type').sort({name:1}).limit(40).lean();
 else if(kind==='users'){const ids=await M('UserPlantAccess').find({$or:[{plants:plant},{allPlants:true}]}).distinct('user');rows=await M('User').find({_id:{$in:ids},isActive:{$ne:false},name:regex}).select('name email roles').populate('roles','code name').limit(40).lean();}
 else if(kind==='salesOrders')rows=await M('SalesOrder').find({plant,number:regex}).select('number customerPoNumber').limit(40).lean();
 else if(['invoices','journals','accounts'].includes(kind)){
   if(!req.user.permissionSet?.has('accounts.read'))throw badRequest('Accounts view permission required.');
   if(kind==='accounts')rows=await M('Account').find({isActive:{$ne:false},isGroup:{$ne:true},$or:[{code:regex},{name:regex}]}).select('code name type isBank subType').sort({code:1}).limit(40).lean();
   else rows=await M(kind==='invoices'?'SalesInvoice':'JournalEntry').find({plant,status:'POSTED',number:regex}).select('number grandTotal taxTotal totalDebit type referenceNumber').limit(40).lean();
 }else if(kind==='vendorBills'||kind==='expenses'){
   if(!req.user.permissionSet?.has('accounts.read'))throw badRequest('Accounts view permission required.');
   rows=await M(kind==='vendorBills'?'VendorBill':'Expense').find({plant,status:'POSTED',number:regex}).select('number supplierBillNo amount grandTotal taxTotal').sort({date:-1}).limit(40).lean();
 }else throw badRequest('Unknown lookup.');
 ok(res,rows);
}));
const manage = remove => asyncHandler(async (req,res) => {
  const result = await tx(session => manageProject({plant:req.nationalPlant._id,id:req.params.id,
    body:req.body,actor:req.user,session,remove}));
  ok(res,result);
});
r.patch('/:id',read,manage(false));
r.delete('/:id',read,manage(true));
r.get('/:id',read,asyncHandler(async(req,res)=>ok(res,await detail(req.nationalPlant._id,req.params.id,req.user,{page:Math.max(1,Math.min(10000,Math.floor(Number(req.query.page)||1)))}))));
r.get('/:id/trail',read,asyncHandler(async(req,res)=>{
  if(!isInternalProjectUser(req.user))throw badRequest('Operational project permission is required.');
  ok(res,await getNationalTrail({plant:req.nationalPlant._id,projectId:req.params.id,actor:req.user,limit:req.query.limit}));
}));
const raiseRequest = requirePermission('projects.create','projects.update','inventory.create','inventory.update');
r.get('/:id/requisitions', read, raiseRequest, asyncHandler(async (req,res) => {
  ok(res, await projectRequisitions({ plant:req.nationalPlant._id, projectId:req.params.id, actor:req.user }));
}));
r.post('/:id/requisitions', read, raiseRequest, asyncHandler(async (req,res) => {
  const opts = submissionOptions(req.body || {});
  const out = await tx(session => projectRequisitions({
    plant:req.nationalPlant._id, projectId:req.params.id, actor:req.user, body:req.body ?? {}, session
  }));
  let status = out.status || 'DRAFT';
  let submitted = false;
  let submitWarning = null;
  if (opts.submitToPurchase && (!out.replayed || status === 'DRAFT')) {
    try {
      const { submitRequisition } = await import('../../services/procurementWorkflow.js');
      const sub = await submitRequisition({
        id: out._id,
        actor: req.user,
        assignTo: opts.assignTo,
        note: typeof req.body?.remarks === 'string' ? req.body.remarks.trim().slice(0, 300) : undefined,
      });
      status = sub?.requisition?.status || 'PENDING_APPROVAL';
      submitted = true;
      emitProjectHandoverAsync({
        plant: req.nationalPlant._id,
        project: { _id: req.params.id, number: out.projectNumber, name: out.projectName || out.projectNumber },
        actor: req.user,
        type: 'PROJECT_BOQ_REQUISITION',
        kicker: 'Purchase Requisition Handover',
        title: `BOQ Requisition ${out.number} submitted to Purchase`,
        body: `${out.lineCount || 0} BOQ line(s) from ${out.projectNumber || 'project'} submitted to the Purchase desk for direct PO raising.`,
        facts: [
          ['Requisition', out.number],
          ['Project', out.projectNumber || String(req.params.id)],
          ['Lines', String(out.lineCount || 0)],
          ...(req.body?.requiredBy ? [['Required By', String(req.body.requiredBy)]] : []),
        ],
        nextStep: 'Purchase desk can review, accept, and raise Material or Service Purchase Orders directly from this requisition.',
        toPermissions: ['purchase.read', 'purchase.create', 'purchase.approve'],
        toUsers: opts.assignTo ? [opts.assignTo] : [],
        priority: req.body?.priority === 'URGENT' ? 'HIGH' : 'NORMAL',
        dedupeKey: `BOQ_PR_SUBMIT:${out._id}`,
      });
    } catch (e) {
      submitWarning = e?.message || 'Requisition created as draft; send it to Purchase from the requisition screen.';
    }
  }
  created(res, {
    _id: out._id,
    number: out.number,
    ...(opts.submitToPurchase ? { status, submitted, ...(submitWarning ? { submitWarning } : {}) } : {}),
  });
}));

r.post('/:id/ai-materials',requirePermission('projects.create','projects.update'),asyncHandler(async(req,res)=>{
  if(!mongoose.isValidObjectId(req.params.id))throw badRequest('Invalid project.');
  const p=await NationalProject.findOne({plant:req.nationalPlant._id,_id:req.params.id}).select('points').lean();
  if(!p)throw badRequest('Project not found in the working plant.');
  const filterIds=Array.isArray(req.body?.pointIds)&&req.body.pointIds.length?new Set(req.body.pointIds.map(String)):null;
  const points=filterIds?p.points.filter(x=>filterIds.has(String(x._id))):p.points;
  ok(res,await suggestRawMaterials({plant:req.nationalPlant._id,points}));
}));
r.post('/:id/apply-material-plan',requirePermission('projects.create','projects.update'),asyncHandler(async(req,res)=>{
  const result=await tx(session=>applyProjectMaterialPlans({plant:req.nationalPlant._id,projectId:req.params.id,plans:req.body?.plans,actor:req.user,session}));
  const p=result.project;
  if(result.addedMaterials>0||result.pendingApprovals>0||result.updatedPoints>0){
    emitProjectHandoverAsync({
      plant:req.nationalPlant._id,
      project:p,
      actor:req.user,
      type:'PROJECT_MATERIAL_TAKEOFF',
      kicker:'Material Takeoff Handover',
      title:`Material takeoff updated on ${p.name} (${result.updatedPoints} BOQ point${result.updatedPoints===1?'':'s'})`,
      body:`${result.addedMaterials} raw material line(s) approved for Store & Purchase, ${result.pendingApprovals} pending approval.`+(result.createdItems.length?` Auto-created ${result.createdItems.length} National raw material SKU(s).`:''),
      facts:[
        ['Points Updated',String(result.updatedPoints)],
        ['Materials Approved',String(result.addedMaterials)],
        ['Pending Approvals',String(result.pendingApprovals)],
        ...(result.createdItems.length?[['New Raw Material SKUs',String(result.createdItems.length)]]:[]),
      ],
      nextStep:result.pendingApprovals>0?'Approver should review queued material plan requests; Store & Purchase can review approved materials.':'Store can issue approved raw materials and Purchase can raise linked POs.',
      toPermissions:result.pendingApprovals>0?['projects.approve','inventory.read','purchase.read']:['inventory.read','purchase.read'],
      dedupeKey:`AI_PLAN:${p._id}:v${p.version}`,
    });
  }
  ok(res,result);
}));
r.post('/:id/notify-email',requirePermission('projects.create','projects.update'),asyncHandler(async(req,res)=>ok(res,await sendProjectStatusEmail({plant:req.nationalPlant._id,projectId:req.params.id,actor:req.user,body:req.body}))));
r.post('/:id/documents',requirePermission('projects.create','projects.update'),upload,asyncHandler(async(req,res)=>{
  const large=await stageLargeAttachments(req.file?[req.file]:[],req.nationalPlant._id);
  try{
    created(res,await tx(session=>uploadDocument({plant:req.nationalPlant._id,id:req.params.id,actor:req.user,body:body(req),file:req.file,large,session})));
  }catch(error){
    await dropLargeAttachments(large);
    throw error;
  }
}));
r.post('/:id/documents/:docId/submit',requirePermission('projects.create','projects.update'),asyncHandler(async(req,res)=>ok(res,await tx(session=>documentAction({plant:req.nationalPlant._id,id:req.params.id,docId:req.params.docId,actor:req.user,action:'SUBMIT',session})))));
r.post('/:id/documents/:docId/decision',requirePermission('projects.approve'),asyncHandler(async(req,res)=>ok(res,await tx(session=>documentAction({plant:req.nationalPlant._id,id:req.params.id,docId:req.params.docId,actor:req.user,action:req.body.action,session})))));
r.get('/:id/documents/:docId/download',read,asyncHandler(async(req,res)=>{
 const d=await downloadDocument({plant:req.nationalPlant._id,id:req.params.id,docId:req.params.docId,actor:req.user});
 const content=Buffer.isBuffer(d.content)?d.content:Buffer.from(d.content?.buffer||[]);
 if(content.length!==d.bytes||digest(content)!==d.checksum)throw conflict('Stored document checksum differs. Contact administrator.');
 res.set({'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename*=UTF-8\'\''+encodeURIComponent(d.name),'X-Content-Type-Options':'nosniff','Cache-Control':'private, no-store'}).send(content);
}));
r.post('/:id/actions',requirePermission('projects.create','projects.update','projects.post','projects.approve'),asyncHandler(async(req,res)=>ok(res,await tx(session=>actionProject({plant:req.nationalPlant._id,id:req.params.id,body:req.body,actor:req.user,session})))));
r.post('/:id/events/:eventId/decision',requirePermission('projects.approve'),asyncHandler(async(req,res)=>ok(res,await tx(session=>decideEvent({plant:req.nationalPlant._id,id:req.params.id,eventId:req.params.eventId,actor:req.user,decision:req.body.decision,session})))));
r.post('/:id/events/:eventId/accounting',requirePermission('projects.post'),requirePermission('accounts.create'),asyncHandler(async(req,res)=>ok(res,await tx(session=>accountingHandoff({plant:req.nationalPlant._id,id:req.params.id,eventId:req.params.eventId,body:req.body,actor:req.user,session})))));
r.get('/:id/events/:eventId/mis',read,asyncHandler(async(req,res)=>{
 if(!['projects.update','projects.post','projects.approve','projects.export'].some(k=>req.user.permissionSet?.has(k)))throw badRequest('Operational project permission is required.');
 if(!mongoose.isValidObjectId(req.params.id)||!mongoose.isValidObjectId(req.params.eventId))throw badRequest('Invalid project or slip.');
 const p=await NationalProject.findOne({plant:req.nationalPlant._id,_id:req.params.id}).select('number name clientName points.code').lean();
 const e=await NationalProjectEvent.findOne({plant:req.nationalPlant._id,project:req.params.id,_id:req.params.eventId,kind:'ISSUE',status:'POSTED'}).lean();
 if(!p||!e)throw badRequest('Posted National material issue slip not found.');
 const d=e.data,point=p.points.find(x=>String(x._id)===String(e.point));
 res.set({'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="national-material-issue-slip.pdf"','Cache-Control':'private, no-store'});
 const pdf=new PDFDocument({margin:45});pdf.pipe(res);
 const y=officialHeader(pdf,NATIONAL_NAME,45,45,pdf.page.width-90,82,req.nationalPlant.code);
 if(y!==null){pdf.x=45;pdf.y=y+12;}else pdf.fontSize(20).text(NATIONAL_NAME);
 pdf.fontSize(15).text('Material issue slip');pdf.moveDown().fontSize(11).text('Slip: '+d.slipNo).text('Project: '+p.number+' / '+p.name).text('BOQ point: '+(point?.code||String(e.point))).text('Posted: '+new Date(e.date).toISOString()).text('Warehouse: '+d.warehouseName).text('Material: '+d.sku+' / '+d.name).text('Issued quantity: '+d.quantity+' '+d.uom).text('Actual stock issue value: INR '+(e.amount/100).toFixed(2)).moveDown().text('Stock ledger entries:');
 for(const l of d.ledger||[])pdf.text(String(l.id)+' | Batch '+(l.batch||'unbatched')+' | '+l.quantity+' '+d.uom+' | INR '+Number(l.value).toFixed(2));
 pdf.moveDown().text('Generated from immutable posted stock ledger records.');pdf.end();
}));
r.get('/:id/report.pdf',requirePermission('projects.export'),asyncHandler(async(req,res)=>{
 const {project:p,vendorCash,financials:fin}=await detail(req.nationalPlant._id,req.params.id,req.user);
 const doc=new PDFDocument({margin:45,info:{Title:'Project summary '+p.number,Author:NATIONAL_NAME}});
 const chunks=[];const output=new Promise((resolve,reject)=>{doc.on('data',b=>chunks.push(b));doc.on('end',()=>resolve(Buffer.concat(chunks)));doc.on('error',reject);});
 const y=officialHeader(doc,NATIONAL_NAME,45,45,doc.page.width-90,82,req.nationalPlant.code);
 if(y!==null){doc.x=45;doc.y=y+12;}else doc.fontSize(20).text(NATIONAL_NAME);
 doc.fontSize(19).fillColor('#172033').text('Project summary').moveDown(.5);
 doc.fontSize(11).text(p.number+' / '+p.name).text('Client: '+p.clientName).text('Status: '+p.status).text('BOQ revision: '+p.revision).moveDown();
 const fmt=v=>Number.isSafeInteger(v)?'INR '+(v/100).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2}):'Not available';
 const boqGrand=p.taxComplete&&Number.isSafeInteger(p.contractTax)?p.contractValue+p.contractTax:null;
 const basisLabel=p.awardTaxBasis==='INCL_GST'?'incl. GST':p.awardTaxBasis==='EXCL_GST'?'excl. GST':'tax basis unspecified';
 const comparableBoq=p.awardTaxBasis==='EXCL_GST'?p.contractValue:(boqGrand??p.contractValue);
 const unattachedScope=Number.isSafeInteger(p.awardValue)&&p.awardValue>comparableBoq?p.awardValue-comparableBoq:null;
 const totalExp=fin?.expenses??p.totalExpense;
 const totalCost=fin?.actualCost??(p.totalExpense+p.totalMaterial);
 const amounts=[
  ...(Number.isSafeInteger(p.awardValue)?[['Award / PO contract value ('+basisLabel+')',p.awardValue]]:[]),
  ['BOQ value (excl. GST)',p.contractValue],
  ['Contract GST',p.taxComplete?p.contractTax:null],
  ...(boqGrand!==null?[['BOQ total (incl. GST)',boqGrand]]:[]),
  ...(unattachedScope!==null?[['Unattached annexure / remaining award scope',unattachedScope]]:[]),
  ['Executed value',p.points.reduce((sum,x)=>sum+extendedPaise(x.executed,x.rate),0)],
  ['RA billed gross',p.totalBilled+p.totalDiscount],['RA billed net',p.totalBilled],
  ['Margin on net billed',p.totalBilled-totalCost],['Discount',p.totalDiscount],
  ['Material issued (MIS)',p.totalMaterial],
  ['Direct project expenses',p.totalExpense],
  ...(fin?.completedPurchaseExpense?[['Completed PO purchase expenses',fin.completedPurchaseExpense]]:[]),
  ['Total project expenses',totalExp],
  ['Total actual project cost',totalCost],
  ['Cash received (tracked)',p.cashIn],['Cash paid (direct tracked)',p.cashOut],
  ['Vendor payments linked from Accounts',vendorCash]
 ];
 for(const [label,value] of amounts)doc.fontSize(11).text(label+': '+fmt(value),{lineGap:4});
 if(p.awardBreakdown?.length){
  doc.moveDown(.4).fontSize(10).fillColor('#334155').text('Award / PO breakdown:');
  for(const item of p.awardBreakdown)doc.fontSize(10).text('  - '+item.label+': '+fmt(item.amount));
 }
 doc.moveDown().fontSize(9).fillColor('#475569').text('Internal project summary. Refer to the complete XLSX register for BOQ lines, material issues, expenses, bills and money flow. Not a statutory invoice.').moveDown().text(NATIONAL_WEBSITE+' | '+req.nationalPlant.code);
 doc.end();const bytes=await output;
 res.set({'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="national-project-summary.pdf"','Cache-Control':'private, no-store'}).send(bytes);
}));
r.get('/:id/report',requirePermission('projects.export'),asyncHandler(async(req,res)=>{
 const {project:p,moneyFlow,vendorCash,financials:fin}=await detail(req.nationalPlant._id,req.params.id,req.user);
 const events=await NationalProjectEvent.find({plant:req.nationalPlant._id,project:p._id}).sort({createdAt:1}).limit(10001).lean();if(events.length>10000)throw badRequest('Report exceeds 10,000 entries; ask the administrator for a date-bounded export.');
 const sheets=[],sheet=(name,rows)=>sheets.push([name,rows]);
 const hasScopeParts=p.points.some(x=>Boolean(x.scopePart));
 const hasAnnexures=p.points.some(x=>Boolean(x.annexure));
 const pfById=new Map((fin?.pointFinancials||[]).map(x=>[String(x.pointId),x]));
 sheet('BOQ status',[
  ['Point','Description',...(hasAnnexures?['Annexure']:[]),...(hasScopeParts?['Scope part']:[]),'SKU','UOM','HSN/SAC','BOQ qty','Rate INR','Value INR','Contract GST %','GST INR','Executed qty','Billed qty','Budget INR','Material cost INR','Expense INR','Completed PO expense INR','Total cost INR','Source','Printed rounded rate INR','Rate basis','Executed INR','Budget remaining INR','Execution mode','Preferred vendor'],
  ...p.points.map(x=>{const pf=pfById.get(String(x._id));const cpe=pf?.completedPurchaseExpense||0;const totC=(x.materialCost||0)+(x.expenses||0)+cpe;return [x.code,x.description,...(hasAnnexures?[x.annexure||'']:[]),...(hasScopeParts?[x.scopePart||'']:[]),x.sku,x.uom,x.hsnSac||'',x.quantity,x.rate,x.amount/100,x.gst??null,x.tax==null?null:x.tax/100,x.executed,x.billed,x.budget/100,x.materialCost/100,x.expenses/100,cpe/100,totC/100,x.source,x.printedRate??null,x.rateBasis||'CONTRACT_RATE',extendedPaise(x.executed,x.rate)/100,(x.budget-totC)/100,x.executionMode||'IN_HOUSE',x.preferredVendor||''];})
 ]);
 sheet('Material plan',[['Point','Material','UOM','Planned','Issued','Approved limit','Remaining within limit'],...p.points.flatMap(x=>x.materials.map(m=>[x.code,m.sku,m.uom,m.planned,m.issued,Math.max(m.planned,m.approvedLimit||0),Number((Math.max(m.planned,m.approvedLimit||0)-m.issued).toFixed(6))]))]);
 sheet('Store issue register',[['Slip','Date','Point ID','Material','Qty','UOM','Actual cost INR','Ledger references'],...events.filter(e=>e.kind==='ISSUE').map(e=>[e.description,e.date,String(e.point),e.data.sku,e.data.quantity,e.data.uom,e.amount/100,(e.data.ledger||[]).map(l=>String(l.id)).join(', ')])]);
 sheet('Expense register',[['Date','Point ID','Status','Category','Description','Cost INR','Reference','After expense'],...events.filter(e=>e.kind==='EXPENSE').map(e=>[e.date,String(e.point),e.status,e.data.category,e.description,e.amount/100,e.data.billNumber||e.data.expenseNumber||e.data.reference,e.data.afterExpense])]);
 sheet('RA bills',[['Bill','Date','Status','Point','Qty','Rate INR','Line amount INR','Bill gross INR','Bill discount INR','Bill net INR','Final','Previously billed qty','Cumulative qty if posted','Cost at preparation INR'],...events.filter(e=>e.kind==='RA_BILL').flatMap(e=>e.data.lines.map((l,i)=>[e.data.number,e.date,e.status,l.code,l.quantity,l.rate,l.amount/100,i===0?e.data.gross/100:null,i===0?e.data.discount/100:null,i===0?e.data.net/100:null,e.data.final,l.cumulativeBefore,Number((l.cumulativeBefore+l.quantity).toFixed(6)),l.expenses/100]))]);
 if(req.user.permissionSet?.has('purchase.read')||req.user.permissionSet?.has('*')){
  const orders=await M('PurchaseOrder').find({plant:req.nationalPlant._id,nationalProject:p._id}).select('number projectPointCode poType status receiptStatus billingStatus supplier grandTotal date').populate('supplier','code name').sort({date:1,_id:1}).limit(10001).lean();
  if(orders.length>10000)throw badRequest('Project purchase order register exceeds the report limit.');
  sheet('Purchase orders',[['PO','Date','Supplier','BOQ point','Type','Status','Receipt','Billing','Value incl GST INR'],...orders.map(o=>[o.number,o.date,o.supplier?.name,o.projectPointCode||'Project-wide',o.poType,o.status,o.receiptStatus,o.billingStatus,o.grandTotal])]);
 }
 sheet('Money flow',[['Date','Reference','Direction','Amount INR','Source'],...events.filter(e=>e.kind==='PAYMENT').map(e=>[e.date,e.data.reference,e.data.direction,e.cash/100,'Tracked evidence']),...moneyFlow.map(m=>[m.date,m.payment,'OUT',m.amount/100,'Posted ERP supplier allocation'])]);
 const boqGrandXlsx=p.taxComplete&&Number.isSafeInteger(p.contractTax)?p.contractValue+p.contractTax:null;
 const comparableXlsx=p.awardTaxBasis==='EXCL_GST'?p.contractValue:(boqGrandXlsx??p.contractValue);
 const unattachedXlsx=Number.isSafeInteger(p.awardValue)&&p.awardValue>comparableXlsx?p.awardValue-comparableXlsx:null;
 const totalExpXlsx=fin?.expenses??p.totalExpense;
 const totalCostXlsx=fin?.actualCost??(p.totalMaterial+p.totalExpense);
 sheet('Project summary',[
  ['Company',NATIONAL_NAME],['Website',NATIONAL_WEBSITE],['Plant',req.nationalPlant.code],['Project',p.number],
  ...(Number.isSafeInteger(p.awardValue)?[['Award / PO contract value INR',p.awardValue/100],['Award GST basis',p.awardTaxBasis||'UNSPECIFIED']]:[]),
  ...(p.awardBreakdown||[]).map(item=>['Award portion — '+item.label+' INR',item.amount/100]),
  ['BOQ basic (excl. GST) INR',p.contractValue/100],
  ['Contract GST INR',p.taxComplete?p.contractTax/100:'Not fully provided'],
  ['BOQ total (incl. GST) INR',boqGrandXlsx!==null?boqGrandXlsx/100:'Not fully provided'],
  ...(unattachedXlsx!==null?[['Unattached annexure scope INR',unattachedXlsx/100]]:[]),
  ['Billed gross INR',(p.totalBilled+p.totalDiscount)/100],['Billed net INR',p.totalBilled/100],['Discount INR',p.totalDiscount/100],['Material issued (MIS) INR',p.totalMaterial/100],['Direct expenses INR',p.totalExpense/100],['Completed PO purchase expenses INR',(fin?.completedPurchaseExpense||0)/100],['Total expenses INR',totalExpXlsx/100],['Total actual cost INR',totalCostXlsx/100],['Margin INR',(p.totalBilled-totalCostXlsx)/100],['Cash received (tracked) INR',p.cashIn/100],['Cash paid (direct tracked) INR',p.cashOut/100],['Vendor payments from Accounts INR',vendorCash/100],['Total tracked cash out INR',(p.cashOut+vendorCash)/100]
 ]);
 const buf=await encodeWorkbook(sheets,res);res.set({'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':'attachment; filename="national-project-report.xlsx"','Cache-Control':'private, no-store'}).send(buf);
}));
export default r;

