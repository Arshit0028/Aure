import { allowedPoints } from './boqRequisitions.js';
import mongoose from 'mongoose';
import { NationalProject as Project,NationalProjectEvent as Event,NationalProjectDocument as Doc } from '../../models/nationalProject.js';
import { requireNationalPlant } from '../../services/civilBoq.js';
import { postOutbound, UNUSABLE_STORE_TYPES } from '../../services/stockService.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { recordAudit } from '../../services/audit.js';
import { afterCommit } from '../../services/realtime.js';
import { digest, identity, text, number, paise, extendedPaise, qtyAdd, checkExcess, raValue, canTransition, allocateTax, INLINE_DOCUMENT_BYTES, MAX_PROJECT_FILE_BYTES } from './policy.js';
import { sourceManifest } from './tenderPackage.js';
import { reviewMasters, ensureMasters } from './import.js';
import { verifySourceReview } from './sourceReview.js';
import { emitProjectHandoverAsync } from './automation.js';
import { sanitizeTerms } from './termsExtractor.js';
import { applyInitialMaterialPlans } from './aiMaterials.js';
const M=n=>mongoose.model(n),same=(a,b)=>String(a?._id||a)===String(b?._id||b);
const inr=v=>'₹'+(Number(v||0)/100).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2});
let projectBucket=null,projectBucketDb=null;
function getProjectBucket(){
  const db=mongoose.connection?.db;
  if(!db)throw conflict('Project document storage is not ready.');
  if(!projectBucket||projectBucketDb!==db){
    projectBucket=new mongoose.mongo.GridFSBucket(db,{bucketName:'national_project_files'});
    projectBucketDb=db;
  }
  return projectBucket;
}
export async function stageLargeAttachments(files,plant){
  const staged=new Map();
  if(!Array.isArray(files)||!files.length)return staged;
  try{
    for(const [i,file] of files.entries()){
      if(!file?.buffer?.length||file.buffer.length<=INLINE_DOCUMENT_BYTES||file.buffer.length>MAX_PROJECT_FILE_BYTES)continue;
      const bucket=getProjectBucket();
      const id=await new Promise((resolve,reject)=>{
        const up=bucket.openUploadStream(String(file.originalname||'attachment').slice(0,200),{
          metadata:{plant:String(plant),sha256:digest(file.buffer),bytes:file.buffer.length}
        });
        up.once('error',reject);
        up.once('finish',()=>resolve(up.id));
        up.end(file.buffer);
      });
      staged.set(i,id);
    }
    return staged;
  }catch(error){
    await dropLargeAttachments(staged);
    throw error;
  }
}
export async function dropLargeAttachments(staged){
  if(!staged?.size)return;
  for(const id of staged.values()){
    try{await getProjectBucket().delete(id);}catch{}
  }
}
async function readLargeAttachment(id){
  const chunks=[];
  for await(const chunk of getProjectBucket().openDownloadStream(id))chunks.push(chunk);
  return Buffer.concat(chunks);
}
const permit=(actor,key)=>actor.permissionSet?.has(key)||actor.permissionSet?.has('*');
const hasRole=(actor,...codes)=>Array.isArray(actor?.roleCodes)&&actor.roleCodes.some(c=>codes.includes(c));
const admin=actor=>permit(actor,'admin.update');
const internal=actor=>['projects.update','projects.create','projects.approve','projects.post','projects.export','admin.read'].some(k=>permit(actor,k));
const assertViewer=(p,actor)=>{if(!internal(actor)&&!p.viewers.some(id=>same(id,actor._id)))throw notFound('Project not found in the working plant.');};
const isProjectLead=a=>admin(a)||hasRole(a,'PROJECT_MANAGER','PLANT_HEAD','MANAGEMENT');
const isSupervisor=a=>hasRole(a,'PROJECT_SUPERVISOR');
const canWriteProject=a=>permit(a,'projects.update')||permit(a,'projects.create');
const isManager=(p,a)=>isProjectLead(a)||same(p.manager,a._id)||(p.createdBy&&same(p.createdBy,a._id));
const canDraftProject=(p,a)=>isManager(p,a)||(canWriteProject(a)&&(permit(a,'projects.create')||isSupervisor(a)));
const requireManager=(p,a)=>{if(!isManager(p,a))throw forbidden('Only the project manager or administrator can take this action.');};
const requireDrafter=(p,a)=>{if(!canDraftProject(p,a))throw forbidden('Project manager, supervisor, or project creation permission is required for this action.');};
const requirePoint=(p,point,a)=>{
  if(isManager(p,a)||same(point.manager,a._id))return;
  const hasPointAssignment=(p.points||[]).some(x=>same(x.manager,a._id));
  if(!hasPointAssignment&&(permit(a,'projects.create')||isSupervisor(a)))return;
  throw forbidden('This BOQ point is not assigned to you.');
};
const validId=(value,label='Record')=>{if(!mongoose.isValidObjectId(value))throw badRequest(label+' is invalid.');return value;};
function date(value,label,required=false){if(!value&&!required)return undefined;if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw badRequest(label+' must be a date.');const d=new Date(value+'T00:00:00.000Z');if(!Number.isFinite(+d)||d.toISOString().slice(0,10)!==value)throw badRequest(label+' is invalid.');return d;}
function work(p){if(!['IN_PROGRESS','TESTING'].includes(p.status))throw conflict('Project execution is not open.');}
const getPoint=(p,id)=>{validId(id,'BOQ point');const x=p.points.id(id);if(!x)throw notFound('BOQ point not found.');return x;};
const material=(p,item)=>p.materials.find(m=>same(m.item,item));
async function owned(model,id,plant,session,select=''){
  validId(id);const d=await M(model).findOne({_id:id,plant}).select(select).session(session).lean();if(!d)throw notFound(model+' not found in National plant.');return d;
}
async function assignedUser(id,plant,session){
  validId(id,'Employee');const u=await M('User').findOne({_id:id,isActive:{$ne:false}}).select('_id').session(session).lean();
  const access=await M('UserPlantAccess').findOne({user:id,$or:[{plants:plant},{allPlants:true}]}).select('_id').session(session).lean();
  if(!u||!access)throw badRequest('Choose an active employee explicitly assigned to National.');return u._id;
}
async function project(id,plant,session=null){validId(id,'Project');const p=await Project.findOne({_id:id,plant}).session(session);if(!p)throw notFound('Project not found in the working plant.');return p;}
async function audit(p,actor,action,description,session){await recordAudit({action,module:'projects',entityType:'NationalProject',entityId:p._id,entityNumber:p.number,actor,message:description},session);}
async function event(p,actor,requestKey,kind,data,session,extra={}){
  const [e]=await Event.create([{plant:p.plant,project:p._id,createdBy:actor._id,requestKey,kind,status:'POSTED',data,...extra}],{session});return e;
}
function dateOrNow(value){return date(value,'Date')||new Date();}
async function currentDocs(p,session){const list=await Doc.find({plant:p.plant,project:p._id}).sort({kind:1,revision:-1}).session(session).lean();const map=new Map();for(const d of list){const key=d.kind+'|'+d.documentKey;if(!map.has(key))map.set(key,d);}return map;}
function assertApprover(p,a,e){
  if(!permit(a,'projects.approve'))throw forbidden('Project approval permission is required.');
  const assignee=({REVISION:'revisionApprover',EXCESS:'excessApprover',EXPENSE:'expenseApprover',RA_BILL:e?.data?.final?'finalApprover':null})[e?.kind];
  const designated=assignee&&p.approvalMatrix?.[assignee];
  if(designated&&!same(designated,a._id)&&!admin(a))throw forbidden('This decision is assigned to another project approver.');
  if(!designated&&p.approvalMatrix?.approvers?.length&&!p.approvalMatrix.approvers.some(id=>same(id,a._id))&&!admin(a))throw forbidden('You are not an assigned project approver.');
  if(e&&same(e.createdBy,a._id))throw forbidden('The requester cannot approve their own request.');
}

async function evidence(p,id,kind,session){validId(id,'Evidence');const d=await Doc.findOne({_id:id,plant:p.plant,project:p._id,kind}).select('_id').session(session).lean();if(!d)throw badRequest('Attach the required evidence in this project first.');return d._id;}
export async function createProject({body,file,files=[file],large,actor,session}){
  const plant=await requireNationalPlant();
  const {hashes,sourceHash}=sourceManifest(files);
  if(body.confirmed!==true)throw badRequest('Explicitly verify the annexure rows and master identities.');
  const name=text(body.name,'Project name'),clientName=text(body.clientName,'Client'),tenderNo=text(body.tenderNo||'','Tender number',120,false),awardNo=text(body.awardNo||'','Award number',120,false),poNo=text(body.poNo||'','PO number',120,false),schedule=text(body.schedule||'','Schedule / package',100,false);
  if(!tenderNo&&!awardNo&&!poNo)throw badRequest('Enter tender, award or PO reference.');
  const contractKey=digest([identity(clientName),identity(awardNo||poNo||tenderNo),identity(schedule)]);
  await Promise.all([Project.init(),Event.init(),Doc.init()]);
  const idx=await M('Item').collection.indexes();if(!idx.some(i=>i.unique&&i.key?.sku===1&&Object.keys(i.key).length===1))throw conflict('Global item SKU uniqueness index must be ready before import.');
  const sourceReview=verifySourceReview({body,plant:plant._id,sourceHash});
  const review=await reviewMasters({plant:plant._id,rows:body.rows,sourceHash,taxMethod:body.taxMethod||"GROUP",allowDistinctKinds:Boolean(body.allowDistinctKinds),session});
  if(!review.ready||review.token!==body.token)throw conflict('The annexure or master identities changed. Review again.');
  if(paise(body.declaredTotal,'Independently verified base contract subtotal',true)!==review.total)throw conflict('Independent contract subtotal does not match reviewed BOQ.');
  if(sourceReview.detectedTax&&Number(String(sourceReview.detectedTax).replace(/,/g,''))>0&&!review.taxComplete&&!sourceReview.totalsNote)throw conflict('The source has GST. Verify GST for every priced row before locking the project.');
  if(review.taxComplete&&paise(body.declaredTax,'Independently verified GST amount',true)!==review.taxTotal)throw conflict('Independent tax subtotal does not match reviewed BOQ.');
  const hasAwardValue=body.awardValue!==undefined&&body.awardValue!==null&&String(body.awardValue).trim()!=='';
  const awardValue=hasAwardValue?paise(body.awardValue,'Award / PO contract value',true):undefined;
  const rawBasis=String(body.awardTaxBasis||'UNSPECIFIED').trim().toUpperCase();
  const awardTaxBasis=['INCL_GST','EXCL_GST','UNSPECIFIED'].includes(rawBasis)?rawBasis:'UNSPECIFIED';
  let awardBreakdown;
  if(Array.isArray(body.awardBreakdown)&&body.awardBreakdown.length){
    if(body.awardBreakdown.length>20)throw badRequest('At most 20 award breakdown entries.');
    awardBreakdown=body.awardBreakdown
      .filter(item=>item&&item.amount!==undefined&&item.amount!==null&&String(item.amount).trim()!=='')
      .map((item,idx)=>{
        const rawPart=String(item.scopePart||'').trim().toUpperCase();
        const scopePart=['CIVIL','SUPPLY','ERECTION','SITC','OM'].includes(rawPart)?rawPart:undefined;
        const annexure=text(item.annexure||'','Award annexure',40,false)||undefined;
        return {
          label:text(item.label||item.name||('Award '+(idx+1)),'Award breakdown label',200),
          source:text(item.source||item.name||'','Award breakdown source',200,false),
          ...(scopePart?{scopePart}:{}),
          ...(annexure?{annexure}:{}),
          amount:paise(item.amount,'Award breakdown amount',true)
        };
      });
    if(!awardBreakdown.length)awardBreakdown=undefined;
  }
  if(await Project.exists({plant:plant._id,contractKey}).session(session))throw conflict('A project already exists for this contract and schedule.');
  // Prevent accidental duplication even if the operator enters a different award number.
  const sourceSelectionKey=digest([sourceHash,review.rows.map(r=>[identity(r.point),identity(r.parent),identity(r.source)]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))]);
  if(await Project.exists({plant:plant._id,sourceSelectionKey}).session(session))throw conflict('These exact source lines are already registered under a National project.');
  const awardDate=date(body.awardDate,'Award date'),completionDate=date(body.completionDate,'Completion date');
  if(awardDate&&completionDate&&completionDate<awardDate)throw badRequest('Completion cannot precede award.');
  if(body.salesOrder)await owned('SalesOrder',body.salesOrder,plant._id,session,'_id');
  const rows=await ensureMasters(review,plant._id,actor,session);
  const id=new mongoose.Types.ObjectId();
  const points=rows.filter(r=>!r.parent).map((r,i)=>{
    const related=rows.filter(m=>m.parent&&identity(m.parent)===identity(r.point));
    if(new Set(related.map(m=>m.id)).size!==related.length)throw badRequest('Repeated material identity under point '+r.point+'. Consolidate quantities explicitly.');
    const materials=related.map(m=>({item:m.id,sku:m.sku,name:m.description,uom:m.uom,planned:m.quantity,source:m.source}));
    if(r.kind==='MATERIAL'&&!materials.some(m=>same(m.item,r.id)))materials.push({item:r.id,sku:r.sku,name:r.description,uom:r.uom,planned:r.quantity,source:r.source});
    return {code:r.point,description:r.description,kind:r.kind,...(r.scopePart?{scopePart:r.scopePart}:{}),...(r.annexure?{annexure:r.annexure}:{}),executionMode:r.executionMode||'IN_HOUSE',item:r.id,sku:r.sku,uom:r.uom,...(r.hsnSac?{hsnSac:r.hsnSac}:{}),quantity:r.quantity,rate:r.rate,amount:r.amount,printedRate:r.printedRate,rateBasis:r.rateBasis,gst:r.gst??undefined,tax:r.tax??undefined,source:r.source,manager:actor._id,materials};
  });
  const termsAndConditions=sanitizeTerms(body.termsAndConditions);
  const [p]=await Project.create([{_id:id,plant:plant._id,number:'NIL-PRJ-'+id.toHexString().toUpperCase(),contractKey,name,clientName,tenderNo,awardNo,poNo,schedule,site:text(body.site||'','Site',300,false),awardDate,completionDate,salesOrder:body.salesOrder||undefined,manager:actor._id,sourceHash,sourceSelectionKey,sourceName:files.map(f=>f.originalname).join(", ").slice(0,200),sourceReview,termsAndConditions,points,contractValue:review.total,contractTax:review.taxTotal??undefined,taxComplete:review.taxComplete,taxMethod:review.taxMethod,...(awardValue!==undefined?{awardValue,awardTaxBasis}:{}),...(awardBreakdown?{awardBreakdown}:{}),createdBy:actor._id}],{session});
  const aiPlanSummary=Array.isArray(body.materialPlans)&&body.materialPlans.length
    ? await applyInitialMaterialPlans({plant:plant._id,project:p,plans:body.materialPlans,actor,session})
    : {updatedPoints:0,addedMaterials:0,createdUoms:[],createdItems:[]};
  const createdSourceDocs=[];
  for(const [i,original] of files.entries()){
    const multi=files.length>1;
    const gridfsId=large?.get(i);
    if(original.buffer.length>INLINE_DOCUMENT_BYTES&&!gridfsId)throw conflict('Large attachment was not staged.');
    const [createdDoc]=await Doc.create([{plant:p.plant,project:p._id,kind:multi?'TENDER_SOURCE':'ANNEXURE',
      documentKey:multi?'S'+(i+1):'DEFAULT',revision:1,status:'APPROVED',
      name:String(original.originalname).slice(0,200),mime:original.mimetype||'application/octet-stream',
      checksum:hashes[i],bytes:original.buffer.length,
      ...(gridfsId?{gridfsId}:{content:original.buffer}),
      createdBy:actor._id,approvedBy:actor._id,approvedAt:new Date()}],{session});
    const meta=createdDoc.toObject();delete meta.content;createdSourceDocs.push(meta);
  }
  const createdNotes=[];
  if(review.newCount)createdNotes.push(review.newCount+' item master'+(review.newCount===1?'':'s'));
  if(review.newUoms?.length)createdNotes.push(review.newUoms.length+' UOM'+(review.newUoms.length===1?'':'s')+' ('+review.newUoms.map(u=>u.code).join(', ')+')');
  if(review.newTaxes?.length)createdNotes.push(review.newTaxes.length+' GST rate'+(review.newTaxes.length===1?'':'s'));
  if(aiPlanSummary.addedMaterials)createdNotes.push(aiPlanSummary.addedMaterials+' AI raw material'+(aiPlanSummary.addedMaterials===1?'':'s')+' across '+aiPlanSummary.updatedPoints+' BOQ line'+(aiPlanSummary.updatedPoints===1?'':'s'));
  if(termsAndConditions.length)createdNotes.push(termsAndConditions.length+' T&C clause'+(termsAndConditions.length===1?'':'s'));
  const masterSuffix=createdNotes.length?' Auto-created '+createdNotes.join(', ')+'.':'';
  await audit(p,actor,'CREATE','Created project and locked BOQ revision 1.'+masterSuffix,session);
  const createdObj=p.toObject();
  afterCommit(session,()=>{
    if(createdSourceDocs.length){
      import('../finance/syncService.js')
        .then(async(m)=>{for(const d of createdSourceDocs)await m.syncProjectDocumentToFinance(createdObj,d,{actor});})
        .catch((err)=>console.warn('[finance-sync] Project source doc sync skipped:',err?.message));
    }
    return emitProjectHandoverAsync({
    plant:plant._id,
    project:createdObj,
    actor,
    type:'PROJECT_CREATED',
    kicker:'New Tender Project',
    title:`New project created: ${createdObj.name}`,
    body:`Locked BOQ revision 1 with ${createdObj.points.length} BOQ line(s) for ${createdObj.clientName}.${masterSuffix}`,
    facts:[
      ['BOQ Value (excl. GST)',inr(createdObj.contractValue)],
      ...(Number.isSafeInteger(createdObj.awardValue)?[['Award / PO Value',inr(createdObj.awardValue)]]:[]),
      ['BOQ Lines',String(createdObj.points.length)],
      ...(aiPlanSummary.addedMaterials?[['AI Raw Materials Planned',String(aiPlanSummary.addedMaterials)]]:[]),
      ...(termsAndConditions.length?[['T&C Clauses Extracted',String(termsAndConditions.length)]]:[]),
    ],
    nextStep:aiPlanSummary.addedMaterials
      ?'Raw material takeoff & T&C clauses are saved. Review procurement plan, raise Vendor POs for Subcontract / raw materials, and attach signed Award / Agreement documents.'
      :'Review raw material takeoffs (Groq AI), classify In-House vs Subcontract lines, and attach signed Award / PO & Agreement documents.',
    toPermissions:['projects.approve','purchase.read','inventory.read'],
    dedupeKey:'PRJ_CREATE:'+String(createdObj._id),
  });
  });
  return createdObj;
}
function lineBasicPaise(line, qtyValue) {
  const q = Number(qtyValue || 0);
  if (!(q > 0)) return 0;
  const lineQty = Number(line?.quantity || 0);
  if (Number.isFinite(Number(line?.taxableValue)) && Number(line.taxableValue) > 0 && lineQty > 0) {
    return Math.round((Number(line.taxableValue) * (q / lineQty)) * 100);
  }
  const rate = Number(line?.rate || 0);
  const disc = Math.min(100, Math.max(0, Number(line?.discountPct || 0)));
  return Math.round(q * rate * (1 - disc / 100) * 100);
}

/**
 * Computes how much of a single PurchaseOrder (ordered basic, grand, received basic,
 * billed basic/grand, paid, and completed purchase value) belongs to each BOQ point.
 * Handles BOTH single-point manual POs (`po.projectPoint`) AND multi-point BOQ
 * requisition POs (`po.lines[].allocations[].projectPoint`). Pure & deterministic.
 */
export function allocatePoToPoints(po, points = [], billStats = null) {
  const poBasic = Math.round(Number(po.subTotal ?? po.grandTotal ?? 0) * 100);
  const poGrand = Math.round(Number(po.grandTotal ?? po.subTotal ?? 0) * 100);
  const st = billStats || { basic: 0, grand: 0, paid: 0, recordedBasic: 0, billCount: 0 };
  const pointById = new Map((points || []).map(x => [String(x._id), x]));
  const pointByCode = new Map((points || []).map(x => [identity(x.code), x]));

  const resolvePoint = (ptId, ptCode) => {
    if (ptId && pointById.has(String(ptId))) return String(ptId);
    if (ptCode && pointByCode.has(identity(ptCode))) return String(pointByCode.get(identity(ptCode))._id);
    return null;
  };

  /* Compute exact received basic value from PO lines (or full poBasic when receiptStatus === 'RECEIVED' without lines). */
  const lines = Array.isArray(po.lines) ? po.lines : [];
  let totalLineBasic = 0;
  let totalReceivedBasic = 0;
  const pointLineBuckets = new Map();
  let hasLinePointAllocs = false;

  for (const line of lines) {
    const qtyVal = Number(line?.quantity || 0);
    const activeQty = Math.max(0, qtyVal - Number(line?.cancelledQty || 0));
    const recQty = Math.min(activeQty, Math.max(0, Number(line?.receivedQty || 0)));
    const lBasic = lineBasicPaise(line, activeQty);
    const lRecBasic = lineBasicPaise(line, recQty);
    totalLineBasic += lBasic;
    totalReceivedBasic += lRecBasic;

    const allocs = (line?.allocations || []).filter(a => a && (a.projectPoint || a.projectPointCode));
    if (allocs.length) {
      hasLinePointAllocs = true;
      let leftRec = recQty;
      const allocActiveTotal = allocs.reduce((s, a) => s + Math.max(0, Number(a.quantity || 0) - Number(a.releasedQty || 0)), 0);
      for (const a of allocs) {
        const pid = resolvePoint(a.projectPoint, a.projectPointCode);
        const aActive = Math.max(0, Number(a.quantity || 0) - Number(a.releasedQty || 0));
        const aRec = Math.min(leftRec, aActive);
        leftRec = Math.max(0, leftRec - aRec);
        if (!pid) continue;
        const share = allocActiveTotal > 0 ? aActive / allocActiveTotal : 0;
        const aBasic = Math.round(lBasic * share);
        const aRecBasic = lineBasicPaise(line, aRec);
        const cur = pointLineBuckets.get(pid) || { basic: 0, receivedBasic: 0 };
        cur.basic += aBasic;
        cur.receivedBasic += aRecBasic;
        pointLineBuckets.set(pid, cur);
      }
    }
  }

  const receivedBasicPaise = lines.length
    ? (po.receiptStatus === 'RECEIVED' && totalReceivedBasic === 0 ? poBasic : Math.min(poBasic, totalReceivedBasic))
    : (po.receiptStatus === 'RECEIVED' ? poBasic : 0);
  const recognizedPaise = Math.max(st.basic, receivedBasicPaise);
  const unrecordedExpensePaise = Math.max(0, recognizedPaise - (st.recordedBasic || 0));

  const singlePid = resolvePoint(po.projectPoint, po.projectPointCode);
  const perPoint = new Map();
  if (hasLinePointAllocs && pointLineBuckets.size > 0) {
    const bucketSum = [...pointLineBuckets.values()].reduce((s, b) => s + b.basic, 0) || totalLineBasic || 1;
    const recSum = [...pointLineBuckets.values()].reduce((s, b) => s + b.receivedBasic, 0);
    for (const [pid, b] of pointLineBuckets.entries()) {
      const weight = b.basic / bucketSum;
      const recWeight = recSum > 0 ? b.receivedBasic / recSum : weight;
      const pBasic = Math.round(poBasic * weight);
      const pGrand = Math.round(poGrand * weight);
      const pBilledBasic = Math.round(st.basic * recWeight);
      const pBilledGrand = Math.round(st.grand * recWeight);
      const pPaid = Math.round(st.paid * recWeight);
      const pRecBasic = Math.min(pBasic, b.receivedBasic);
      const pRecognized = Math.max(pBilledBasic, pRecBasic);
      const pRecorded = Math.round((st.recordedBasic || 0) * recWeight);
      perPoint.set(pid, {
        poBasicPaise: pBasic,
        poGrandPaise: pGrand,
        billedBasicPaise: pBilledBasic,
        billedGrandPaise: pBilledGrand,
        paidPaise: pPaid,
        receivedBasicPaise: pRecBasic,
        recognizedPaise: pRecognized,
        unrecordedExpensePaise: Math.max(0, pRecognized - pRecorded),
        billCount: st.billCount,
      });
    }
  } else if (singlePid) {
    perPoint.set(singlePid, {
      poBasicPaise: poBasic,
      poGrandPaise: poGrand,
      billedBasicPaise: st.basic,
      billedGrandPaise: st.grand,
      paidPaise: st.paid,
      receivedBasicPaise,
      recognizedPaise,
      unrecordedExpensePaise,
      billCount: st.billCount,
    });
  }

  return {
    poBasicPaise: poBasic,
    poGrandPaise: poGrand,
    billedBasicPaise: st.basic,
    billedGrandPaise: st.grand,
    paidPaise: st.paid,
    recordedBasicPaise: st.recordedBasic || 0,
    receivedBasicPaise,
    recognizedPaise,
    unrecordedExpensePaise,
    billCount: st.billCount,
    perPoint,
  };
}

export function computeProjectFinancials(p,purchaseOrders,vendorCash,{linkedBills=[],paidByBill=new Map(),recordedBills}={}){
  const includeCompletedPurchases = recordedBills !== undefined;
  const recordedSet = recordedBills instanceof Set ? recordedBills : new Set(Array.isArray(recordedBills) ? recordedBills.map(String) : []);
  const activePos=(purchaseOrders||[]).filter(o=>!['CANCELLED','REJECTED'].includes(o.status));
  const poBasic=o=>Math.round(Number(o.subTotal??o.grandTotal??0)*100);
  const poGrand=o=>Math.round(Number(o.grandTotal??o.subTotal??0)*100);
  const poBillStats=new Map();
  for(const b of linkedBills||[]){
    const poKey=b.purchaseOrder?String(b.purchaseOrder):'';
    if(!poKey)continue;
    if(!poBillStats.has(poKey))poBillStats.set(poKey,{basic:0,grand:0,paid:0,recordedBasic:0,billCount:0});
    const st=poBillStats.get(poKey);
    const grand=Math.round(Number(b.grandTotal||0)*100);
    const tax=Math.round(Number(b.taxTotal||0)*100);
    const basic=Number.isFinite(Number(b.subTotal))?Math.round(Number(b.subTotal)*100):Math.max(0,grand-tax);
    st.basic+=basic;
    st.grand+=grand;
    st.paid+=paidByBill.get(String(b._id))||0;
    if(recordedSet.has(String(b._id)))st.recordedBasic+=basic;
    st.billCount+=1;
  }

  const poAllocById = new Map();
  const splitsByPoint = new Map();
  const pointCodeById = new Map((p.points||[]).map(x=>[String(x._id),x.code]));
  const completedPurchases = [];
  let poCompletedTotal = 0;
  let totalServiceUnrecorded = 0;
  let totalMaterialUnrecorded = 0;

  for(const o of activePos){
    const st = poBillStats.get(String(o._id)) || {basic:0,grand:0,paid:0,recordedBasic:0,billCount:0};
    const alloc = allocatePoToPoints(o, p.points||[], st);
    poAllocById.set(String(o._id), alloc);
    poCompletedTotal += alloc.recognizedPaise;
    if(o.poType==='SERVICE') totalServiceUnrecorded += alloc.unrecordedExpensePaise;
    else totalMaterialUnrecorded += alloc.unrecordedExpensePaise;

    const pointCodes = [...alloc.perPoint.keys()].map(pid => pointCodeById.get(pid)).filter(Boolean);
    if(!pointCodes.length && o.projectPointCode) pointCodes.push(o.projectPointCode);
    if(alloc.recognizedPaise > 0){
      completedPurchases.push({
        poId: String(o._id),
        poNumber: o.number,
        poType: o.poType || 'MATERIAL',
        supplierId: o.supplier?._id ? String(o.supplier._id) : String(o.supplier || ''),
        supplierName: o.supplier?.name || 'Vendor',
        status: o.status,
        receiptStatus: o.receiptStatus || 'PENDING',
        billingStatus: o.billingStatus || 'UNBILLED',
        poBasicPaise: alloc.poBasicPaise,
        poGrandPaise: alloc.poGrandPaise,
        billedBasicPaise: alloc.billedBasicPaise,
        receivedBasicPaise: alloc.receivedBasicPaise,
        recognizedPaise: alloc.recognizedPaise,
        unrecordedExpensePaise: alloc.unrecordedExpensePaise,
        paidPaise: alloc.paidPaise,
        pointCodes,
        fromRequisition: Boolean(o.materialRequest),
        isFullyCompleted: o.receiptStatus === 'RECEIVED' || o.billingStatus === 'BILLED',
      });
    }

    for(const [pid, slice] of alloc.perPoint.entries()){
      if(!splitsByPoint.has(pid)) splitsByPoint.set(pid, []);
      splitsByPoint.get(pid).push({
        poId: String(o._id),
        poNumber: o.number,
        poType: o.poType || 'MATERIAL',
        supplierId: o.supplier?._id ? String(o.supplier._id) : String(o.supplier || ''),
        supplierName: o.supplier?.name || 'Vendor',
        status: o.status,
        receiptStatus: o.receiptStatus,
        billingStatus: o.billingStatus,
        poBasicPaise: slice.poBasicPaise,
        poGrandPaise: slice.poGrandPaise,
        billedBasicPaise: slice.billedBasicPaise,
        billedGrandPaise: slice.billedGrandPaise,
        receivedBasicPaise: slice.receivedBasicPaise,
        recognizedPaise: slice.recognizedPaise,
        unrecordedExpensePaise: slice.unrecordedExpensePaise,
        paidPaise: slice.paidPaise,
        billCount: slice.billCount,
        fromRequisition: Boolean(o.materialRequest),
      });
    }
  }

  const poCommittedTotal=activePos.reduce((s,o)=>s+poBasic(o),0);
  const poCommittedInclGst=activePos.reduce((s,o)=>s+poGrand(o),0);
  const poMaterialTotal=activePos.filter(o=>o.poType!=='SERVICE').reduce((s,o)=>s+poBasic(o),0);
  const poServiceTotal=activePos.filter(o=>o.poType==='SERVICE').reduce((s,o)=>s+poBasic(o),0);
  const legacyPoOpenCommitment=activePos.filter(o=>o.billingStatus!=='BILLED').reduce((s,o)=>s+poBasic(o),0);
  const remainingOpenPoCommitment=activePos.reduce((s,o)=>{
    const alloc = poAllocById.get(String(o._id));
    return s + Math.max(0, (alloc?.poBasicPaise || 0) - (alloc?.recognizedPaise || 0));
  },0);
  let totalPoBilledBasicPaise=0,totalPoBilledGrandPaise=0,totalPoPaidPaise=0;
  for(const st of poBillStats.values()){
    totalPoBilledBasicPaise+=st.basic;
    totalPoBilledGrandPaise+=st.grand;
    totalPoPaidPaise+=st.paid;
  }

  const modeCounts={IN_HOUSE:0,SUBCONTRACT:0,MIXED:0};
  const pointFinancials=(p.points||[]).map(x=>{
    const mode=['IN_HOUSE','SUBCONTRACT','MIXED'].includes(x.executionMode)?x.executionMode:'IN_HOUSE';
    modeCounts[mode]++;
    const executedValue=extendedPaise(x.executed||0,x.rate||0);
    const billedValue=extendedPaise(x.billed||0,x.rate||0);
    const unbilledExecutedValue=Math.max(0,executedValue-billedValue);
    const vendorSplits=splitsByPoint.get(String(x._id))||[];
    const vendorCount=new Set(vendorSplits.map(v=>v.supplierId||v.supplierName).filter(Boolean)).size;
    const poCommitted=vendorSplits.reduce((s,v)=>s+v.poBasicPaise,0);
    const poCommittedInclGstLine=vendorSplits.reduce((s,v)=>s+v.poGrandPaise,0);
    const poBilledBasicPaise=vendorSplits.reduce((s,v)=>s+v.billedBasicPaise,0);
    const poBilledGrandPaise=vendorSplits.reduce((s,v)=>s+v.billedGrandPaise,0);
    const poPaidPaise=vendorSplits.reduce((s,v)=>s+v.paidPaise,0);
    const serviceUnrec=vendorSplits.filter(v=>v.poType==='SERVICE').reduce((s,v)=>s+v.unrecordedExpensePaise,0);
    const matUnrec=vendorSplits.filter(v=>v.poType!=='SERVICE').reduce((s,v)=>s+v.unrecordedExpensePaise,0);
    const pointMaterialCost=x.materialCost||0;
    const pointManualExpenses=x.expenses||0;
    // Never double-count Material POs against Store MIS issues already charged to this BOQ point.
    const completedPurchaseExpense=serviceUnrec + Math.max(0, matUnrec - pointMaterialCost);
    const expenses=includeCompletedPurchases ? (pointManualExpenses + completedPurchaseExpense) : pointManualExpenses;
    const actualCost=pointMaterialCost + expenses;
    const remainingBoqBudget=(x.amount||0)-poCommitted;
    const overAllocated=poCommitted>(x.amount||0);
    const servicePoCount=vendorSplits.filter(v=>v.poType==='SERVICE').length;
    const materialPoCount=vendorSplits.length-servicePoCount;
    const profitOnExecuted=executedValue-actualCost;
    const marginPct=executedValue>0?Number(((profitOnExecuted/executedValue)*100).toFixed(1)):null;
    return {
      pointId:String(x._id),
      code:x.code,
      description:x.description,
      uom:x.uom||'',
      boqQty:x.quantity||0,
      executedQty:x.executed||0,
      billedQty:x.billed||0,
      rate:x.rate||0,
      annexure:x.annexure||'',
      scopePart:x.scopePart||'',
      source:x.source||'',
      executionMode:mode,
      preferredVendor:x.preferredVendor||'',
      subcontractBudget:x.subcontractBudget||0,
      boqValue:x.amount||0,
      executedValue,
      billedValue,
      unbilledExecutedValue,
      materialCost:pointMaterialCost,
      manualExpenses:pointManualExpenses,
      completedPurchaseExpense,
      expenses,
      actualCost,
      poCommitted,
      poCommittedInclGst:poCommittedInclGstLine,
      poBilledBasicPaise,
      poBilledGrandPaise,
      poPaidPaise,
      remainingBoqBudget,
      overAllocated,
      vendorCount,
      vendorSplits,
      poCount:vendorSplits.length,
      servicePoCount,
      materialPoCount,
      profitOnExecuted,
      marginPct,
    };
  });
  const boqBasic=p.contractValue||0;
  const boqTax=p.taxComplete&&Number.isSafeInteger(p.contractTax)?p.contractTax:null;
  const boqTotal=boqTax!==null?boqBasic+boqTax:boqBasic;
  const comparableBoq=p.awardTaxBasis==='EXCL_GST'?boqBasic:boqTotal;
  const unattachedScope=Number.isSafeInteger(p.awardValue)&&p.awardValue>comparableBoq?p.awardValue-comparableBoq:null;
  const executedValue=pointFinancials.reduce((s,x)=>s+x.executedValue,0);
  const unbilledExecutedValue=pointFinancials.reduce((s,x)=>s+x.unbilledExecutedValue,0);
  const materialCost=p.totalMaterial||0;
  const manualExpenses=p.totalExpense||0;
  // Project-wide completed purchase expense: all unrecorded Service POs + Material POs net of Store MIS issues.
  const completedPurchaseExpense=totalServiceUnrecorded + Math.max(0, totalMaterialUnrecorded - materialCost);
  const totalExpenseWithPurchases=manualExpenses + completedPurchaseExpense;
  const totalCostWithPurchases=materialCost + totalExpenseWithPurchases;

  const expenses=includeCompletedPurchases ? totalExpenseWithPurchases : manualExpenses;
  const actualCost=materialCost + expenses;
  const poOpenCommitment=includeCompletedPurchases ? remainingOpenPoCommitment : legacyPoOpenCommitment;
  const netBilled=p.totalBilled||0;
  const clientReceivable=Math.max(0,netBilled-(p.cashIn||0));
  const grossProfitOnBilled=netBilled-actualCost;
  const grossMarginPct=netBilled>0?Number(((grossProfitOnBilled/netBilled)*100).toFixed(1)):null;
  const executedProfit=executedValue-actualCost;
  const executedMarginPct=executedValue>0?Number(((executedProfit/executedValue)*100).toFixed(1)):null;
  const projectedCost=actualCost+poOpenCommitment;
  const projectedProfitOnBoq=boqBasic-projectedCost;
  const projectedMarginPct=boqBasic>0?Number(((projectedProfitOnBoq/boqBasic)*100).toFixed(1)):null;
  const netCashPosition=(p.cashIn||0)-((p.cashOut||0)+(vendorCash||0));
  return {
    boqBasic,boqTax,boqTotal,
    awardValue:Number.isSafeInteger(p.awardValue)?p.awardValue:null,
    awardTaxBasis:p.awardTaxBasis||'UNSPECIFIED',
    unattachedScope,
    executedValue,unbilledExecutedValue,netBilled,clientReceivable,totalDiscount:p.totalDiscount||0,
    materialCost,manualExpenses,completedPurchaseExpense,expenses,actualCost,
    totalExpenseWithPurchases,totalCostWithPurchases,
    poCommittedTotal,poCommittedInclGst,poMaterialTotal,poServiceTotal,poOpenCommitment,
    remainingOpenPoCommitment,poCompletedTotal,completedPurchaseCount:completedPurchases.length,completedPurchases,
    totalPoBilledBasicPaise,totalPoBilledGrandPaise,totalPoPaidPaise,
    grossProfitOnBilled,grossMarginPct,
    executedProfit,executedMarginPct,
    projectedCost,projectedProfitOnBoq,projectedMarginPct,
    cashIn:p.cashIn||0,cashOut:(p.cashOut||0)+(vendorCash||0),directCashOut:p.cashOut||0,vendorCashOut:vendorCash||0,netCashPosition,
    modeCounts,pointFinancials,
  };
}
const isProjectAdmin = actor => actor?.roles?.some(role =>
  role?.code === 'ADMIN' && role.isActive !== false) === true;
function requireProjectAdmin(actor) {
  if (!isProjectAdmin(actor)) throw forbidden('Only an administrator can edit or delete a project.');
}

export async function manageProject({plant,id,actor,body,session,remove=false}) {
  requireProjectAdmin(actor);
  const p = await project(id,plant,session);
  if (p.status === 'CLOSED') throw conflict('Closed projects are locked.');
  if (body?.version !== p.version) throw conflict('Project changed. Refresh and review before continuing.');
  const contractOpen = ['TENDERING','AWARDED'].includes(p.status);
  let message;
  if (remove) {
    if (body.confirmNumber !== p.number) throw badRequest('Confirm the exact project number.');
    if (p.salesOrder || [p.cashIn,p.cashOut,p.totalExpense,p.totalMaterial,p.totalBilled].some(Boolean)
        || p.points.some(x=>x.executed || x.billed || x.materials.some(m=>m.issued))
        || await M('PurchaseOrder').exists({plant,nationalProject:p._id}).session(session)
        || await M('MaterialRequest').collection.findOne({plant:p.plant,nationalProject:p._id,source:'PROJECT_BOQ',status:{$ne:'CANCELLED'}},{session,projection:{_id:1}})
        || await Event.exists({plant,project:p._id,$or:[
          {status:'PENDING'}, {accountingRef:{$ne:null}},
          {kind:{$in:['ISSUE','EXECUTION','RA_BILL','EXPENSE','PAYMENT']},status:'POSTED'}
        ]}).session(session)) {
      throw conflict('This project has linked orders, pending approvals or recorded transactions. Keep it for reconciliation.');
    }
    p.deletedAt = new Date();
    p.deletedBy = actor._id;
    p.isActive = false;
    // Release both unique keys for a corrected re-import without losing the originals.
    p.archivedKeys = {contractKey:p.contractKey,sourceSelectionKey:p.sourceSelectionKey};
    p.contractKey = p.sourceSelectionKey = 'deleted:'+p._id;
    message = 'Deleted project '+p.name+' from the National portal. Source files retained.';
  } else {
    const limits = {name:200,site:300};
    if (contractOpen) Object.assign(limits,{clientName:200,tenderNo:120,awardNo:120,poNo:120,schedule:100,awardDate:10,completionDate:10});
    const fields = Object.keys(body).filter(k=>k!=='version');
    if (!fields.length || fields.some(k=>!Object.hasOwn(limits,k) || typeof body[k]!=='string'))
      throw badRequest('Choose only editable project fields.');
    for (const key of fields) {
      p[key] = key.endsWith('Date') ? date(body[key],key)
        : text(body[key],key,limits[key],['name','clientName'].includes(key));
    }
    if (!p.tenderNo && !p.awardNo && !p.poNo) throw badRequest('Enter a tender, award or PO reference.');
    if (p.awardDate && p.completionDate < p.awardDate) throw badRequest('Completion cannot precede award.');
    if (contractOpen) p.contractKey = digest([identity(p.clientName),identity(p.awardNo||p.poNo||p.tenderNo),identity(p.schedule)]);
    message = 'Edited project fields: '+fields.join(', ');
  }
  p.updatedBy = actor._id;
  p.version++;
  await p.save({session});
  await audit(p,actor,remove?'DELETE':'UPDATE',message,session);
  return {_id:p._id,number:p.number,version:p.version,deleted:remove};
}

export async function listProjects(plant,query,actor){
  const page=Math.max(1,Math.min(10000,Math.floor(Number(query.page)||1))),limit=Math.min(100,Math.max(1,Math.floor(Number(query.limit)||30)));
  const condition={plant,...(!internal(actor)?{viewers:actor._id}:{})};
  if(typeof query.q==='string'&&query.q.trim()){const rx=new RegExp(query.q.trim().slice(0,100).replace(/[.*+?^$${}()|[\]\\]/g,'\\$&'),'i');condition.$or=[{name:rx},{number:rx},{clientName:rx},{awardNo:rx},{poNo:rx},{tenderNo:rx},{schedule:rx},{sourceName:rx}];}
  const publicFields='number name clientName tenderNo awardNo poNo schedule sourceName site status completionDate contractValue contractTax taxComplete awardValue awardTaxBasis totalBilled';
  const fields=!internal(actor) ? publicFields : query.view==='cards'
    ? publicFields+' totalMaterial totalExpense' : '-points -approvalMatrix -viewers -termsAndConditions';
  const [rows,count]=await Promise.all([Project.find(condition).select(fields).sort({updatedAt:-1,_id:-1}).skip((page-1)*limit).limit(limit).lean(),Project.countDocuments(condition)]);
  const projectIds=rows.map(r=>r._id);
  const [expiry,pagePos,pageVendorLinks]=internal(actor)&&rows.length
    ? await Promise.all([
        Doc.find({plant,project:{$in:projectIds},kind:'BG',status:'APPROVED'}).select('project revision validityDate bgNumber').sort({revision:-1}).lean(),
        M('PurchaseOrder').find({plant,nationalProject:{$in:projectIds},status:{$nin:['CANCELLED','REJECTED']}}).select('nationalProject poType status receiptStatus billingStatus subTotal grandTotal lines.quantity lines.cancelledQty lines.receivedQty lines.rate lines.discountPct lines.taxableValue').lean(),
        Event.find({plant,project:{$in:projectIds},kind:'EXPENSE',status:'POSTED','data.vendorBill':{$exists:true}}).select('project data.vendorBill').lean(),
      ])
    : [[],[],[]];
  const pagePoIds=pagePos.map(o=>o._id);
  const pageBills=pagePoIds.length?await M('VendorBill').find({plant,purchaseOrder:{$in:pagePoIds},status:'POSTED'}).select('purchaseOrder subTotal taxTotal grandTotal').lean():[];
  const recordedByProject=new Map();
  for(const ev of pageVendorLinks){
    const k=String(ev.project);
    if(!recordedByProject.has(k))recordedByProject.set(k,new Set());
    recordedByProject.get(k).add(String(ev.data.vendorBill));
  }
  const billsByPo=new Map();
  for(const b of pageBills){
    const k=String(b.purchaseOrder);
    if(!billsByPo.has(k))billsByPo.set(k,[]);
    billsByPo.get(k).push(b);
  }
  const purchaseExpByProject=new Map();
  for(const r of rows){
    const pk=String(r._id);
    const pos=pagePos.filter(o=>String(o.nationalProject)===pk);
    if(!pos.length)continue;
    const recSet=recordedByProject.get(pk)||new Set();
    let svcUnrec=0,matUnrec=0;
    for(const o of pos){
      const poBills=billsByPo.get(String(o._id))||[];
      let basic=0,recordedBasic=0;
      for(const b of poBills){
        const grand=Math.round(Number(b.grandTotal||0)*100);
        const tax=Math.round(Number(b.taxTotal||0)*100);
        const bBasic=Number.isFinite(Number(b.subTotal))?Math.round(Number(b.subTotal)*100):Math.max(0,grand-tax);
        basic+=bBasic;
        if(recSet.has(String(b._id)))recordedBasic+=bBasic;
      }
      const alloc=allocatePoToPoints(o,[],{basic,grand:0,paid:0,recordedBasic,billCount:poBills.length});
      if(o.poType==='SERVICE')svcUnrec+=alloc.unrecordedExpensePaise;
      else matUnrec+=alloc.unrecordedExpensePaise;
    }
    purchaseExpByProject.set(pk,svcUnrec+Math.max(0,matUnrec-(r.totalMaterial||0)));
  }
  const byProject=new Map();
  for(const d of expiry){
    const key=String(d.project);
    if(!byProject.has(key))byProject.set(key,new Map());
    const latest=byProject.get(key);
    if(!latest.has(d.bgNumber))latest.set(d.bgNumber,d);
  }
  const deadline=new Date(Date.now()+30*864e5);
  return {rows:rows.map(r=>({...r,
    ...(internal(actor)?{completedPurchaseExpense:purchaseExpByProject.get(String(r._id))||0}:{}),
    bgAlerts:[...(byProject.get(String(r._id))?.values()||[])]
    .filter(d=>d.validityDate&&d.validityDate<=deadline)})),page,count,limit};
}
export async function detail(plant,id,actor,{page=1}={}){
  const p=await project(id,plant);assertViewer(p,actor);const pId=p._id;
  if(!internal(actor)){const obj=p.toObject();for(const k of ['totalExpense','totalMaterial','cashOut','cashIn','approvalMatrix','viewers','manager','sourceReview'])delete obj[k];obj.points=obj.points.map(x=>({code:x.code,description:x.description,scopePart:x.scopePart,annexure:x.annexure,sku:x.sku,uom:x.uom,quantity:x.quantity,rate:x.rate,amount:x.amount,source:x.source,executed:x.executed,billed:x.billed,_id:x._id}));const approved=await Doc.find({plant,project:pId,status:'APPROVED',kind:{$in:['ANNEXURE','GTP','DRAWING','TESTING','COMMISSIONING','COMPLETION_CERTIFICATE']}}).sort({revision:-1}).select('-content').lean();const latest=new Map();for(const d of approved)if(!latest.has(d.kind+'|'+d.documentKey))latest.set(d.kind+'|'+d.documentKey,d);return {project:obj,events:[],raBills:[],paymentEvents:[],docs:[...latest.values()],moneyFlow:[],vendorCash:0,hasMore:false,canManage:false,viewer:true};}
  // Authorisation and the restricted viewer return must precede all reads.
  const canReadPurchase=permit(actor,'purchase.read');
  const poSelect='number poType status receiptStatus billingStatus projectPoint projectPointCode materialRequest grandTotal subTotal taxTotal supplier date expectedDate lines.item lines.quantity lines.cancelledQty lines.receivedQty lines.rate lines.discountPct lines.taxableValue lines.allocations.projectPoint lines.allocations.projectPointCode lines.allocations.quantity lines.allocations.releasedQty';
  const [events,raBills,paymentEvents,allDocs,vendorLinks,allPurchaseOrders,requisitionCount]=await Promise.all([
    Event.find({plant,project:pId}).sort({createdAt:-1,_id:-1}).skip((page-1)*50).limit(50).lean(),
    Event.find({plant,project:pId,kind:'RA_BILL'}).sort({createdAt:-1,_id:-1}).limit(200).lean(),
    Event.find({plant,project:pId,kind:'PAYMENT'}).sort({createdAt:-1,_id:-1}).limit(200).lean(),
    Doc.find({plant,project:pId}).sort({kind:1,revision:-1}).select('-content').lean(),
    Event.find({plant,project:pId,kind:'EXPENSE',status:'POSTED','data.vendorBill':{$exists:true}}).select('data.vendorBill point').lean(),
    M('PurchaseOrder').find({plant,nationalProject:pId}).select(poSelect).populate('supplier','name code').sort({date:-1,_id:-1}).limit(501).lean(),
    M('MaterialRequest').countDocuments({plant,nationalProject:pId,source:'PROJECT_BOQ',status:{$ne:'CANCELLED'}}),
  ]);
  const purchaseOrders=canReadPurchase?allPurchaseOrders:[];
  const allRefEvents=[...events,...raBills,...paymentEvents];
  const refs=allRefEvents.filter(e=>e.accountingRef);
  if(refs.length&&permit(actor,'accounts.read')){
    const [journals,invoices]=await Promise.all([M('JournalEntry').find({plant,_id:{$in:refs.filter(e=>e.accountingKind==='JournalEntry').map(e=>e.accountingRef)}}).select('number status reversedBy').lean(),M('SalesInvoice').find({plant,_id:{$in:refs.filter(e=>e.accountingKind==='SalesInvoice').map(e=>e.accountingRef)}}).select('number status journalEntry').lean()]);
    const invoiceJournals=await M('JournalEntry').find({plant,_id:{$in:invoices.map(i=>i.journalEntry).filter(Boolean)}}).select('status reversedBy referenceId').lean();
    for(const e of refs){
      const item=(e.accountingKind==='JournalEntry'?journals:invoices).find(x=>same(x._id,e.accountingRef));
      if(!item){e.accounting={status:'REVIEW_REQUIRED',issue:'Accounting reference missing in this plant.'};continue;}
      const invoiceJournal=e.accountingKind==='SalesInvoice'?invoiceJournals.find(j=>same(j._id,item.journalEntry)&&same(j.referenceId,item._id)):null;
      const issue=item.reversedBy||invoiceJournal?.reversedBy?'Accounting posting reversed. Review in Accounts.':e.accountingKind==='SalesInvoice'&&invoiceJournal?.status!=='POSTED'?'Invoice journal missing or not posted. Review in Accounts.':['CANCELLED','REJECTED'].includes(item.status)?'Accounting document cancelled or rejected. Review in Accounts.':null;
      e.accounting={number:item.number,status:item.status,...(issue?{issue}:{})};
    }
  }

  const manager=isManager(p,actor)||permit(actor,'projects.approve');
  const approvedLatest=new Map();for(const d of allDocs)if(d.status==='APPROVED'&&!approvedLatest.has(d.kind+'|'+d.documentKey))approvedLatest.set(d.kind+'|'+d.documentKey,d);
  const docs=allDocs.filter(d=>!['GTP','DRAWING'].includes(d.kind)||manager||same(approvedLatest.get(d.kind+'|'+d.documentKey)?._id,d._id));

  // No unbounded register or hidden partial aggregate. Active commitments are shown separately.
  const purchaseTruncated=allPurchaseOrders.length>500;
  const finPos=allPurchaseOrders.slice(0,500);
  const visiblePos=purchaseOrders.slice(0,500);
  const poIds=!purchaseTruncated
    ? finPos.map(order=>order._id)
    : await M('PurchaseOrder').find({plant,nationalProject:pId}).distinct('_id');
  const linkedBills=poIds.length?await M('VendorBill').find({plant,purchaseOrder:{$in:poIds},status:'POSTED'}).select('number supplierBillNo purchaseOrder supplier grandTotal subTotal taxTotal paidAmount date').populate('supplier','name code').lean():[];
  const billIds=[...new Set([...vendorLinks.map(e=>String(e.data.vendorBill)),...linkedBills.map(b=>String(b._id))])];
  const recordedBills=new Set(vendorLinks.map(e=>String(e.data.vendorBill)));
  const billSet=new Set(billIds);
  const pendingPurchaseBills=permit(actor,'accounts.read')?linkedBills.filter(b=>!recordedBills.has(String(b._id))):[];
  const payments=billIds.length?await M('SupplierPayment').find({plant,status:'POSTED','allocations.bill':{$in:billIds}}).select('number date supplier allocations referenceNo').populate('supplier','name code').lean():[];
  const poById=new Map(visiblePos.map(o=>[String(o._id),o]));
  const billById=new Map(linkedBills.map(b=>[String(b._id),b]));
  const paidByBill=new Map();
  let vendorCash=0;const moneyFlow=[];
  for(const pay of payments)for(const a of pay.allocations||[])if(billSet.has(String(a.bill))){
    const amount=Math.round(Number(a.amount||0)*100);
    vendorCash+=amount;
    const bKey=String(a.bill);
    paidByBill.set(bKey,(paidByBill.get(bKey)||0)+amount);
    const billDoc=billById.get(bKey);
    const poDoc=billDoc?.purchaseOrder?poById.get(String(billDoc.purchaseOrder)):null;
    moneyFlow.push({
      payment:pay.number,
      date:pay.date,
      amount,
      bill:bKey,
      billNumber:billDoc?.number||'',
      supplierName:pay.supplier?.name||billDoc?.supplier?.name||poDoc?.supplier?.name||'',
      poId:poDoc?String(poDoc._id):(billDoc?.purchaseOrder?String(billDoc.purchaseOrder):''),
      poNumber:poDoc?.number||'',
      pointCode:poDoc?.projectPointCode||'',
      reference:pay.referenceNo,
    });
  }
  const projectObj=p.toObject();
  const rawFinancials=computeProjectFinancials(projectObj,finPos,vendorCash,{linkedBills,paidByBill,recordedBills});
  const financials=canReadPurchase
    ? rawFinancials
    : {
        ...rawFinancials,
        completedPurchases:[],
        pointFinancials:rawFinancials.pointFinancials.map(pf=>({...pf,vendorSplits:[]})),
      };
  const poBillingMap=new Map();
  for(const b of linkedBills){
    const k=b.purchaseOrder?String(b.purchaseOrder):'';
    if(!k)continue;
    if(!poBillingMap.has(k))poBillingMap.set(k,{billedGrandPaise:0,paidPaise:0,billCount:0});
    const entry=poBillingMap.get(k);
    entry.billedGrandPaise+=Math.round(Number(b.grandTotal||0)*100);
    entry.paidPaise+=paidByBill.get(String(b._id))||0;
    entry.billCount+=1;
  }
  const enrichedPos=visiblePos.map(({lines:_lines,...o})=>{
    const st=poBillingMap.get(String(o._id))||{billedGrandPaise:0,paidPaise:0,billCount:0};
    return {...o,billedGrandPaise:st.billedGrandPaise,paidPaise:st.paidPaise,billCount:st.billCount};
  });
  return {canRequestBoq:allowedPoints(projectObj,actor).length>0,canAdminProject:isProjectAdmin(actor),canOperate:canDraftProject(p,actor),projectRole:isProjectLead(actor)?'PROJECT_MANAGER':isSupervisor(actor)?'PROJECT_SUPERVISOR':(same(p.manager,actor._id)?'PROJECT_MANAGER':'MEMBER'),requisitionCount,project:projectObj,events,raBills,paymentEvents,docs,moneyFlow,vendorCash,purchaseOrders:enrichedPos,purchaseTruncated:canReadPurchase&&purchaseTruncated,pendingPurchaseBills,financials,hasMore:events.length===50,canManage:isManager(p,actor)};
}
export async function uploadDocument({plant,id,actor,body,file,large,session}){
  const p=await project(id,plant,session);if(p.status==='CLOSED')throw conflict('Closed project is locked.');
  const kind=String(body.kind);
  if(!['ANNEXURE','AWARD','FREE_SUPPLY','PO','BG','AGREEMENT','GTP','DRAWING','TESTING','COMMISSIONING','COMPLETION_CERTIFICATE','EXPENSE_EVIDENCE','PAYMENT_EVIDENCE'].includes(kind))throw badRequest('Choose a valid project document type.');
  if(!['EXPENSE_EVIDENCE','PAYMENT_EVIDENCE'].includes(kind))requireDrafter(p,actor);
  else if(!canDraftProject(p,actor)&&!p.points.some(x=>same(x.manager,actor._id)))throw forbidden('You are not assigned to a BOQ point.');
  if(!file?.buffer?.length||file.buffer.length>MAX_PROJECT_FILE_BYTES||!/\.(pdf|xlsx|xls|csv|png|jpe?g)$/i.test(file.originalname))throw badRequest('Attach a PDF, Excel, CSV or image up to 32 MB.');
  const gridfsId=large?.get(0);
  if(file.buffer.length>INLINE_DOCUMENT_BYTES&&!gridfsId)throw conflict('Large attachment was not staged.');
  const defaultKey=kind==='ANNEXURE'?String(file.originalname||'ANNEXURE').replace(/\.[^.]+$/,''):'DEFAULT';
  const documentKey=identity(kind==='BG'?text(body.bgNumber,'BG number'):['DRAWING','GTP'].includes(kind)?text(body.clientReference,'Stable drawing or GTP identity'):text(body.clientReference||defaultKey,'Document identity',200,false));
  const latest=await Doc.findOne({plant,project:p._id,kind,documentKey}).sort({revision:-1}).session(session).lean();const checksum=digest(file.buffer);
  if(await Doc.exists({plant,project:p._id,kind,checksum}).session(session))throw conflict('This exact evidence already exists for this document type.');
  const fields=kind==='BG'?{bgNumber:text(body.bgNumber,'BG number'),bank:text(body.bank,'Bank'),bgValue:paise(body.bgValue,'BG value'),validityDate:date(body.validityDate,'BG expiry',true)}:{};
  const [doc]=await Doc.create([{plant,project:p._id,kind,documentKey,revision:(latest?.revision||0)+1,status:'DRAFT',name:String(file.originalname).slice(0,200),mime:file.mimetype||'application/octet-stream',checksum,bytes:file.buffer.length,...(gridfsId?{gridfsId}:{content:file.buffer}),clientReference:text(body.clientReference||'','Reference',200,false),createdBy:actor._id,...fields}],{session});
  p.version++;await p.save({session});await audit(p,actor,'UPDATE','Attached project document '+kind,session);
  const obj=doc.toObject();delete obj.content;
  const pSnap={_id:p._id,plant:p.plant,number:p.number,name:p.name,clientName:p.clientName,tenderNo:p.tenderNo,salesOrder:p.salesOrder};
  const dSnap={...obj};
  afterCommit(session,()=>import('../finance/syncService.js')
    .then((m)=>m.syncProjectDocumentToFinance(pSnap,dSnap,{actor}))
    .catch((err)=>console.warn('[finance-sync] Project upload doc sync skipped:',err?.message)));
  delete obj.gridfsId;return obj;
}
export async function documentAction({plant,id,docId,actor,action,session}){
  const p=await project(id,plant,session);if(p.status==='CLOSED')throw conflict('Closed project is locked.');
  const d=await Doc.findOne({plant,project:p._id,_id:validId(docId)}).session(session);if(!d)throw notFound('Document not found.');
  if(action==='SUBMIT'){requireDrafter(p,actor);if(!['DRAFT','REVISE'].includes(d.status))throw conflict('Document is not a draft.');d.status='SUBMITTED';}
  else{assertApprover(p,actor,d);if(d.status!=='SUBMITTED'||!['APPROVE','REVISE'].includes(action))throw conflict('Submit the document before deciding.');d.status=action==='APPROVE'?'APPROVED':'REVISE';d.approvedBy=actor._id;d.approvedAt=new Date();}
  p.version++;await p.save({session});await d.save({session});await audit(p,actor,'UPDATE','Document '+action+' '+d.kind+' revision '+d.revision,session);
  const snap={_id:p._id,number:p.number,name:p.name,clientName:p.clientName};
  afterCommit(session,()=>emitProjectHandoverAsync({
    plant,
    project:snap,
    actor,
    type:action==='SUBMIT'?'PROJECT_DOC_SUBMITTED':'PROJECT_DOC_DECIDED',
    kicker:'Document Control',
    title:action==='SUBMIT'?`Document submitted for approval: ${d.kind} Rev ${d.revision}`:`Document ${d.status.toLowerCase()}: ${d.kind} Rev ${d.revision}`,
    body:`${d.name} (${d.kind}, Revision ${d.revision}) is now ${d.status}.`,
    facts:[['Document',d.name],['Type',d.kind],['Revision',String(d.revision)],['Status',d.status]],
    nextStep:action==='SUBMIT'?'Review and approve or send back for revision in the Documents tab.':'Document status updated in the project record.',
    toPermissions:action==='SUBMIT'?['projects.approve']:[],
    toUsers:action==='SUBMIT'?[]:[d.createdBy].filter(Boolean),
    severity:action==='REVISE'?'WARNING':'INFO',
    dedupeKey:`DOC:${d._id}:${d.status}:${p.version}`,
  }));
  return d;
}
export async function downloadDocument({plant,id,docId,actor}){
  const p=await project(id,plant);assertViewer(p,actor);const d=await Doc.findOne({plant,project:p._id,_id:validId(docId)}).select('+content +gridfsId').lean();
  if(!d)throw notFound('Document not found.');
  if(!internal(actor)){if(d.status!=='APPROVED'||!['ANNEXURE','GTP','DRAWING','TESTING','COMMISSIONING','COMPLETION_CERTIFICATE'].includes(d.kind))throw notFound('Document not found.');const latest=await Doc.findOne({plant,project:p._id,kind:d.kind,documentKey:d.documentKey,status:'APPROVED'}).sort({revision:-1}).select('_id').lean();if(!same(latest?._id,d._id))throw notFound('Document not found.');}
  if(['GTP','DRAWING'].includes(d.kind)&&!isManager(p,actor)&&!permit(actor,'projects.approve')){
    const latest=await Doc.findOne({plant,project:p._id,kind:d.kind,documentKey:d.documentKey,status:'APPROVED'}).sort({revision:-1}).select('_id').lean();if(!same(latest?._id,d._id))throw notFound('Approved document not found.');
  }
  if(d.gridfsId&&!d.content)d.content=await readLargeAttachment(d.gridfsId);
  return d;
}

export async function actionProject({plant,id,body,actor,session}){
  const p=await project(id,plant,session);
  const action=text(body.action,'Action',30),key=text(body.requestKey,'Request key',100);
  if(action==='HEADER') requireProjectAdmin(actor);
  const fingerprint=digest(body),prior=await Event.findOne({plant,project:p._id,requestKey:key}).session(session).lean();
  if(prior){if(prior.data?.fingerprint!==fingerprint)throw conflict('Request key was already used for different data.');return prior;}
  if(p.status==='CLOSED')throw conflict('Closed project is locked.');
  const pt=body.point?getPoint(p,body.point):null;
  let e;
  const add=(kind,data,extra={})=>event(p,actor,key,kind,{...data,fingerprint},session,{point:pt?._id,...extra});
  const need=permission=>{if(!permit(actor,permission))throw forbidden('Missing '+permission+'.');};
  const needWrite=()=>{if(!canWriteProject(actor))throw forbidden('Missing projects.update or projects.create.');};
  if(action==='HEADER'){
    need('projects.update');requireManager(p,actor);if(!['TENDERING','AWARDED'].includes(p.status))throw conflict('Contract header is locked after execution starts.');
    const award=text(body.awardNo||p.awardNo||'','Award no.',120,false),po=text(body.poNo||p.poNo||'','PO no.',120,false);
    if(body.salesOrder){await owned('SalesOrder',body.salesOrder,plant,session,'_id');if(p.salesOrder&&!same(p.salesOrder,body.salesOrder))throw conflict('Existing sales order link is locked.');p.salesOrder=body.salesOrder;}
    const aDate=date(body.awardDate,'Award date')||p.awardDate,cDate=date(body.completionDate,'Completion date')||p.completionDate;if(aDate&&cDate&&cDate<aDate)throw badRequest('Completion cannot precede award.');
    if(body.awardValue!==undefined){
      if(String(body.awardValue).trim()===''){
        p.awardValue=undefined;p.awardTaxBasis='UNSPECIFIED';
      }else{
        p.awardValue=paise(body.awardValue,'Award / PO contract value',true);
      }
    }
    if(body.awardTaxBasis!==undefined&&p.awardValue!==undefined){
      const basis=String(body.awardTaxBasis||'UNSPECIFIED').trim().toUpperCase();
      if(!['INCL_GST','EXCL_GST','UNSPECIFIED'].includes(basis))throw badRequest('Choose a valid award GST basis.');
      p.awardTaxBasis=basis;
    }
    p.contractKey=digest([identity(p.clientName),identity(award||po||p.tenderNo),identity(p.schedule)]);p.awardNo=award;p.poNo=po;p.awardDate=aDate;p.completionDate=cDate;e=await add('STATUS',{header:true,awardNo:award,poNo:po,...(p.awardValue!==undefined?{awardValue:p.awardValue,awardTaxBasis:p.awardTaxBasis}:{})});
  }else if(action==='VIEWER'){
    needWrite();requireManager(p,actor);const viewer=await assignedUser(body.viewer,plant,session);if(body.remove===true)p.viewers=p.viewers.filter(id=>!same(id,viewer));else if(!p.viewers.some(id=>same(id,viewer))){if(p.viewers.length>=100)throw badRequest('Maximum 100 assigned viewers.');p.viewers.push(viewer);}e=await add('ASSIGNMENT',{viewer,remove:body.remove===true});
  }else if(action==='STATUS'){
    needWrite();requireManager(p,actor);const target=text(body.target,'Status',30);
    if(target==='CLOSED')throw forbidden('Request final closure from the approval tab.');
    const docs=await currentDocs(p,session),approved=new Set([...docs.values()].filter(d=>d.status==='APPROVED').map(d=>d.kind));
    if(!canTransition(p.status,target,approved))throw conflict('Status transition is not allowed, or required documents have not been approved.');
    if(target==='AWARDED'&&!p.awardNo&&!p.poNo)throw conflict('Recognise an award or PO before marking awarded.');
    const from=p.status;p.status=target;e=await add('STATUS',{from,target});
  }else if(action==='ASSIGN'){
    needWrite();requireManager(p,actor);if(!pt)throw badRequest('Choose a point.');
    const manager=await assignedUser(body.manager,plant,session);pt.manager=manager;e=await add('ASSIGNMENT',{manager});
  }else if(action==='BUDGET'){
    needWrite();requireManager(p,actor);if(!pt)throw badRequest('Choose a point.');
    pt.budget=paise(body.amount,'Point budget',true);e=await add('BUDGET',{budget:pt.budget});
  }else if(action==='EXECUTION_MODE'){
    needWrite();requireManager(p,actor);if(!pt)throw badRequest('Choose a point.');
    const mode=identity(body.executionMode);
    if(!['IN_HOUSE','SUBCONTRACT','MIXED'].includes(mode))throw badRequest('Choose In-House, Subcontract, or Mixed execution mode.');
    pt.executionMode=mode;
    if(body.preferredVendor!==undefined)pt.preferredVendor=text(body.preferredVendor||'','Preferred vendor',180,false);
    if(body.subcontractBudget!==undefined&&String(body.subcontractBudget).trim()!=='')pt.subcontractBudget=paise(body.subcontractBudget,'Subcontract budget',true);
    else if(body.subcontractBudget==='')pt.subcontractBudget=0;
    e=await add('ASSIGNMENT',{executionMode:mode,preferredVendor:pt.preferredVendor||'',subcontractBudget:pt.subcontractBudget||0});
  }else if(action==='POLICY'){
    need('projects.approve');assertApprover(p,actor);if(!admin(actor))throw forbidden('Only an administrator can configure project approval policy.');
    const ids=Array.isArray(body.approvers)?body.approvers:[];if(ids.length>20)throw badRequest('At most 20 project approvers.');
    p.approvalMatrix={expenseLimit:paise(body.expenseLimit,'Expense approval limit',true),approvers:[]};
    for(const user of [...new Set(ids)])p.approvalMatrix.approvers.push(await assignedUser(user,plant,session));
    for(const key of ['revisionApprover','excessApprover','expenseApprover','finalApprover']){
      if(body[key])p.approvalMatrix[key]=await assignedUser(body[key],plant,session);
    }
    e=await add('ASSIGNMENT',{policy:true,...p.toObject().approvalMatrix});
  }else if(action==='MATERIAL_PLAN'){
    needWrite();work(p);if(!pt)throw badRequest('Choose a point.');requirePoint(p,pt,actor);
    const item=await owned('Item',body.item,plant,session,'sku name type uom isActive isSerialTracked');
    if(!item.isActive||item.type==='SERVICE'||item.isSerialTracked)throw badRequest('Choose an active, non-serialized stock item.');
    if(material(pt,item._id))throw conflict('Material plan already exists. Request an excess limit instead.');
    const unit=await M('Uom').findById(item.uom).select('code isActive').session(session).lean();if(!unit?.isActive)throw badRequest('Material unit is not active.');
    const planned=number(body.quantity,'Material plan quantity');
    e=await add('MATERIAL_PLAN',{item:item._id,sku:item.sku,name:item.name,uom:unit.code,planned,source:text(body.reason,'Takeoff basis / reason',500)},{status:'PENDING'});
  }else if(action==='EXCESS'){
    needWrite();work(p);if(!pt)throw badRequest('Choose a point.');requirePoint(p,pt,actor);
    const m=body.item?material(pt,body.item):null;if(body.item&&!m)throw badRequest('Approve a material plan first.');
    const planned=m?m.planned:pt.quantity,used=m?m.issued:pt.executed,allowed=m?m.approvedLimit:pt.executedLimit,requested=number(body.quantity,'Requested additional quantity');
    const check=checkExcess({planned,used,requested,approvedLimit:allowed});
    if(!check.requiresApproval)throw badRequest('Requested quantity is within the existing authorized quantity.');
    e=await add('EXCESS',{item:m?.item,planned,used,requested,limit:check.next,excess:check.excess,reason:text(body.reason,'Excess reason',500)},{status:'PENDING'});
  }else if(action==='ISSUE'){
    need('projects.post');need('inventory.post');work(p);if(!pt)throw badRequest('Choose a point.');
    const m=material(pt,body.item);if(!m)throw conflict('No approved material takeoff for this item. Have the point manager request a material plan.');
    const qty=number(body.quantity,'Issue quantity'),check=checkExcess({planned:m.planned,used:m.issued,requested:qty,approvedLimit:m.approvedLimit});
    if(check.requiresApproval)throw conflict('Quantity exceeds the approved takeoff. Raise an excess request before issuing.',check);
    const item=await owned('Item',m.item,plant,session,'isActive type isSerialTracked uom');
    if(!item.isActive||item.type==='SERVICE'||item.isSerialTracked)throw conflict('Item is no longer eligible for this issue.');
    const unit=await M('Uom').findById(item.uom).select('code isActive').session(session).lean();if(!unit?.isActive||unit.code!==m.uom)throw conflict('Material unit changed. Review approved takeoff.');
    const wh=await owned('Warehouse',body.warehouse,plant,session,'type isActive name');
    if(wh.isActive===false||UNUSABLE_STORE_TYPES.includes(wh.type))throw badRequest('Select an active usable National warehouse.');
    const slip=new mongoose.Types.ObjectId(),slipNo='NIL-MIS-'+slip.toHexString().toUpperCase();
    // The ledger's plant guard verifies its polymorphic source exists in the
    // same transaction. Insert the issue identity first, then complete its
    // actual valuation. No provisional record is visible until commit and
    // a failed stock issue rolls back the source and all movements together.
    const [created]=await Event.create([{_id:slip,plant,project:p._id,point:pt._id,kind:'ISSUE',status:'POSTED',requestKey:key,amount:0,date:new Date(),description:slipNo,createdBy:actor._id,data:{fingerprint,slipNo,item:m.item,sku:m.sku,name:m.name,uom:m.uom,warehouse:wh._id,warehouseName:wh.name,quantity:qty,ledger:[]}}],{session});
    const entries=await postOutbound({item:m.item,warehouse:wh._id,quantity:qty,movementType:'ISSUE',referenceType:'NationalProjectEvent',referenceId:slip,referenceNumber:slipNo,user:actor,allowNegative:false,remarks:p.number+' / '+pt.code},session);
    const value=entries.reduce((sum,x)=>sum+Math.round(Number(x.value)*100),0);
    if(!Number.isSafeInteger(value)||value<0)throw conflict('Issue valuation could not be reconciled.');
    created.amount=value;created.data={...created.data,ledger:entries.map(l=>({id:l._id,quantity:l.quantity,unitCost:l.unitCost,value:l.value,batch:l.batchNo}))};await created.save({session});e=created;
    m.issued=check.next;pt.materialCost+=value;p.totalMaterial+=value;
  }else if(action==='EXECUTION'){
    needWrite();work(p);if(!pt)throw badRequest('Choose a point.');requirePoint(p,pt,actor);
    const qty=number(body.quantity,'Executed quantity'),check=checkExcess({planned:pt.quantity,used:pt.executed,requested:qty,approvedLimit:pt.executedLimit});if(check.requiresApproval)throw conflict('Executed quantity exceeds approved BOQ. Raise an excess request.',check);
    pt.executed=check.next;e=await add('EXECUTION',{quantity:qty,rate:pt.rate,cumulative:pt.executed,reference:text(body.reference||'','Measurement reference',200,false)},{date:dateOrNow(body.date)});
  }else if(action==='EXPENSE'){
    needWrite();if(!pt)throw badRequest('Choose a point.');requirePoint(p,pt,actor);
    if(!['IN_PROGRESS','TESTING','COMPLETED'].includes(p.status))throw conflict('Expenses require an executing or completed project.');
    const description=text(body.description,'Expense description',500),category=text(body.category,'Expense category',100);
    const evidenceId=await evidence(p,body.evidence,'EXPENSE_EVIDENCE',session);
    let amount,sourceKey,data={description,category,evidence:evidenceId,afterExpense:p.status==='COMPLETED'},cash=0;
    if(body.vendorBill){
      need('accounts.read');const bill=await owned('VendorBill',body.vendorBill,plant,session,'number supplier status grandTotal taxTotal supplierBillNo lines.item purchaseOrder');
      if(bill.status!=='POSTED')throw conflict('Only a posted vendor bill can be linked.');
      if(bill.purchaseOrder){const po=await owned('PurchaseOrder',bill.purchaseOrder,plant,session,'nationalProject projectPoint');if(po.nationalProject&&!same(po.nationalProject,p._id))throw conflict('The purchase order belongs to another National project.');if(po.projectPoint&&!same(po.projectPoint,pt._id))throw conflict('The purchase order belongs to another BOQ point.');}
      sourceKey='VENDOR_BILL:'+bill._id;const ids=[...new Set((bill.lines||[]).map(l=>String(l.item)))];const billItems=await M('Item').find({plant,_id:{$in:ids}}).select('type').session(session).lean();if(!ids.length||billItems.length!==ids.length)throw conflict('Verify all bill item identities in the National catalogue.');
      const kinds=new Set(billItems.map(i=>i.type==='SERVICE'?'SERVICE':'STOCK'));if(kinds.size!==1)throw conflict('Mixed stock and service vendor bills require a separately reviewed cost allocation; link separate bills or finance expense records.');
      const stockProcurement=kinds.has('STOCK');if(stockProcurement!==Boolean(body.stockProcurement))throw conflict('Bill item types differ from selected classification. Confirm whether the bill is stock procurement.');
      amount=stockProcurement?0:Math.round((Number(bill.grandTotal)-Number(bill.taxTotal||0))*100);
      if(!Number.isSafeInteger(amount)||amount<0)throw badRequest('Vendor bill total is invalid.');
      data={...data,vendorBill:String(bill._id),billNumber:bill.number,supplier:bill.supplier,stockProcurement,billTotal:Math.round(Number(bill.grandTotal)*100)};
    }else if(body.expenseId){
      need('accounts.read');const expense=await owned('Expense',body.expenseId,plant,session,'status amount taxAmount number vendor paidThrough');
      if(expense.status!=='POSTED')throw conflict('Only a posted finance expense can be linked.');
      sourceKey='FINANCE_EXPENSE:'+expense._id;amount=Math.round(Number(expense.amount)*100);cash=expense.paidThrough?Math.round((Number(expense.amount)+Number(expense.taxAmount||0))*100):0;
      if(!Number.isSafeInteger(amount)||amount<=0||!Number.isSafeInteger(cash)||cash<0)throw badRequest('Posted expense amounts are invalid.');
      data={...data,financeExpense:String(expense._id),expenseNumber:expense.number,supplier:expense.vendor};
    }else{
      amount=paise(body.amount,'Expense amount');const vendor=text(body.vendor||'','Vendor / payee',150,false),reference=text(body.reference,'Invoice / expense reference',120);
      sourceKey='MANUAL:'+digest([identity(vendor),identity(reference)]);data={...data,vendor,reference,trackingOnly:true};
    }
    if(await Event.exists({plant,sourceKey}).session(session))throw conflict('This expense or vendor invoice is already assigned to a National project.');
    const pending=amount>Number(p.approvalMatrix.expenseLimit||0)||Boolean(data.vendorBill);
    e=await add('EXPENSE',data,{sourceKey,amount,cash,description,date:dateOrNow(body.date),status:pending?'PENDING':'POSTED'});
    if(!pending){pt.expenses+=amount;p.totalExpense+=amount;p.cashOut+=cash;}
  }else if(action==='PAYMENT'){
    need('projects.post');need('accounts.post');if(!['IN_PROGRESS','TESTING','COMPLETED'].includes(p.status))throw conflict('Money flow cannot be recorded before execution.');
    const amount=paise(body.amount,'Payment amount'),ref=text(body.reference,'Payment reference',120),proof=await evidence(p,body.evidence,'PAYMENT_EVIDENCE',session);
    const direction=identity(body.direction);if(!['IN','OUT'].includes(direction))throw badRequest('Choose money in or out.');
    let linked;
    if(direction==='OUT'){
      linked=await Event.findOne({plant,project:p._id,_id:validId(body.expense,'Expense'),kind:'EXPENSE',status:'POSTED'}).session(session).lean();
      if(!linked?.data?.trackingOnly)throw conflict('Only a manually tracked expense can receive a manual payment. Linked vendor payments are pulled from Accounts.');
      const paid=await Event.find({plant,project:p._id,kind:'PAYMENT',status:'POSTED','data.expense':String(linked._id)}).select('cash').session(session).lean();
      if(paid.reduce((s,x)=>s+x.cash,0)+amount>linked.amount)throw conflict('Payment exceeds the approved expense amount.');
      p.cashOut+=amount;
    }else{if(p.cashIn+amount>p.totalBilled)throw conflict('Receipt exceeds approved RA bill value. Advances must remain in Accounts.');p.cashIn+=amount;}
    const sourceKey='PAYMENT:'+digest([direction,identity(ref)]);
    e=await add('PAYMENT',{direction,reference:ref,evidence:proof,expense:linked?String(linked._id):undefined,trackingOnly:true},{cash:amount,sourceKey,date:dateOrNow(body.date)});
  }else if(action==='RA_BILL'){
    needWrite();requireDrafter(p,actor);if(!['IN_PROGRESS','TESTING','COMPLETED'].includes(p.status))throw conflict('Project is not available for billing.');
    if(!Array.isArray(body.lines)||!body.lines.length||body.lines.length>p.points.length)throw badRequest('Choose measured bill quantities.');
    const seen=new Set();const lines=body.lines.map(l=>{const x=getPoint(p,l.point),q=number(l.quantity,'Bill quantity');if(seen.has(String(x._id)))throw badRequest('Duplicate bill point.');seen.add(String(x._id));if(qtyAdd(x.billed,q)>x.executed)throw conflict('Bill exceeds executed quantity at '+x.code+'.');return {point:String(x._id),code:x.code,quantity:q,rate:x.rate,amount:extendedPaise(q,x.rate),cumulativeBefore:x.billed,expenses:x.expenses+x.materialCost};});
    if(body.final===true&&p.status!=='COMPLETED')throw conflict('Final bill requires project completion.');
    const values=raValue(lines,body.discountKind,body.discountValue);
    e=await add('RA_BILL',{lines,...values,final:body.final===true,number:'RA-'+p.number+'-'+p.version,revision:p.revision},{status:'PENDING',amount:values.net,date:dateOrNow(body.date)});
  }else if(action==='REVISION'){
    needWrite();requireManager(p,actor);if(!Array.isArray(body.changes)||!body.changes.length||body.changes.length>p.points.length)throw badRequest('Provide revised quantities or rates.');
    const seen=new Set();const changes=body.changes.map(l=>{const x=getPoint(p,l.point);if(seen.has(String(x._id)))throw badRequest('Duplicate revised point.');seen.add(String(x._id));const quantity=number(l.quantity,'Revised quantity'),rate=number(l.rate,'Revised rate',{zero:true,decimals:12});if(quantity<Math.max(x.executed,x.billed))throw conflict('Revised quantity cannot be below actual execution or billing.');return {point:String(x._id),code:x.code,oldQuantity:x.quantity,oldRate:x.rate,oldAmount:x.amount,quantity,rate,amount:extendedPaise(quantity,rate)};});
    e=await add('REVISION',{changes,revision:p.revision,reason:text(body.reason,'Revision reason',500)},{status:'PENDING'});
  }else if(action==='CLOSE'){
    needWrite();requireManager(p,actor);if(p.status!=='COMPLETED')throw conflict('Complete project testing and commissioning before closure.');
    e=await add('STATUS',{target:'CLOSED',reason:text(body.reason,'Closure note',500)},{status:'PENDING'});
  }else throw badRequest('Unknown project action.');
  p.version++;await p.save({session});await audit(p,actor,'UPDATE',action+' against '+(pt?.code||p.number),session);
  const snap={_id:p._id,number:p.number,name:p.name,clientName:p.clientName};
  const evId=String(e._id);
  if(action==='EXECUTION_MODE'&&['SUBCONTRACT','MIXED'].includes(pt.executionMode)){
    afterCommit(session,()=>emitProjectHandoverAsync({
      plant,project:snap,actor,
      type:'PROJECT_SUBCONTRACT_HANDOVER',kicker:'Procurement Handover',
      title:`BOQ point ${pt.code} marked ${pt.executionMode.replace('_',' ')}`,
      body:`${pt.description} has been marked ${pt.executionMode} for vendor procurement.${pt.preferredVendor?' Preferred vendor: '+pt.preferredVendor+'.':''}`,
      facts:[['BOQ Point',pt.code],['Mode',pt.executionMode],...(pt.preferredVendor?[['Preferred Vendor',pt.preferredVendor]]:[]),...(pt.subcontractBudget?[['Target Budget',inr(pt.subcontractBudget)]]:[])],
      nextStep:'Raise a linked Vendor Service PO or Material PO against this BOQ point from the Purchase orders tab.',
      toPermissions:['purchase.read'],
      dedupeKey:`EXEC_MODE:${evId}`,
    }));
  }else if(action==='STATUS'){
    const target=p.status;
    afterCommit(session,()=>emitProjectHandoverAsync({
      plant,project:snap,actor,
      type:'PROJECT_STAGE_CHANGE',kicker:'Stage Handover',
      title:`Project moved to ${target.replace('_',' ')}`,
      body:`${snap.name} (${snap.number}) advanced to ${target}.`,
      facts:[['New Stage',target],['BOQ Value',inr(p.contractValue)]],
      nextStep:target==='IN_PROGRESS'?'Store and Purchase can now issue planned raw materials and raise linked vendor POs.':target==='COMPLETED'?'Prepare final RA bill and submit project closure request.':'Proceed with next stage deliverables in National Portal.',
      toPermissions:target==='IN_PROGRESS'?['inventory.read','purchase.read','projects.approve']:['projects.approve','accounts.read'],
      dedupeKey:`STAGE:${evId}`,
    }));
  }else if(action==='ISSUE'){
    afterCommit(session,()=>emitProjectHandoverAsync({
      plant,project:snap,actor,
      type:'PROJECT_MATERIAL_ISSUED',kicker:'Store Issue Slip',
      title:`Material issued to ${pt.code}: ${e.data.quantity} ${e.data.uom} ${e.data.name}`,
      body:`Slip ${e.data.slipNo} issued from ${e.data.warehouseName} at actual FIFO cost ${inr(e.amount)}.`,
      facts:[['Slip',e.data.slipNo],['BOQ Point',pt.code],['Material',`${e.data.sku} · ${e.data.name}`],['Issued Qty',`${e.data.quantity} ${e.data.uom}`],['FIFO Cost',inr(e.amount)]],
      nextStep:'Track site execution against this issued material on the project page.',
      toUsers:[p.manager,pt.manager].filter(Boolean),
      dedupeKey:`ISSUE:${evId}`,
    }));
  }else if(e.status==='PENDING'){
    const approverIds=(p.approvalMatrix?.approvers||[]).filter(Boolean);
    afterCommit(session,()=>emitProjectHandoverAsync({
      plant,project:snap,actor,
      type:'PROJECT_APPROVAL_REQUEST',kicker:'Approval Handover',
      title:`Approval needed: ${e.kind.replaceAll('_',' ')} (${pt?.code||snap.number})`,
      body:e.description||`${e.kind.replaceAll('_',' ')} request raised on ${snap.name} awaiting review.`,
      facts:[['Request Type',e.kind.replaceAll('_',' ')],...(pt?[['BOQ Point',`${pt.code} · ${pt.description.slice(0,90)}`]]:[]),...(e.amount?[['Amount',inr(e.amount)]]:[])],
      nextStep:'Open the Approvals tab to review evidence and approve or reject this request.',
      toPermissions:['projects.approve'],
      toUsers:approverIds,
      priority:e.kind==='RA_BILL'||e.kind==='CLOSE'?'HIGH':'NORMAL',
      dedupeKey:`PENDING:${evId}`,
    }));
  }
  return e;
}

export async function decideEvent({plant,id,eventId,actor,decision,session}){
  const p=await project(id,plant,session);if(p.status==='CLOSED')throw conflict('Closed project is locked.');
  const e=await Event.findOne({plant,project:p._id,_id:validId(eventId)}).session(session);
  if(!e||e.status!=='PENDING')throw conflict('The request is not pending.');
  assertApprover(p,actor,e);
  if(!['APPROVE','REJECT'].includes(decision))throw badRequest('Choose approve or reject.');
  if(decision==='APPROVE'){
    const d=e.data,pt=e.point?getPoint(p,e.point):null;
    if(e.kind==='EXPENSE'){pt.expenses+=e.amount;p.totalExpense+=e.amount;p.cashOut+=e.cash;}
    else if(e.kind==='MATERIAL_PLAN'){
      work(p);if(material(pt,d.item))throw conflict('Material is already planned.');
      await owned('Item',d.item,plant,session,'_id');pt.materials.push({item:d.item,sku:d.sku,name:d.name,uom:d.uom,planned:d.planned,source:d.source});
    }else if(e.kind==='EXCESS'){
      work(p);const m=d.item?material(pt,d.item):null;if(d.item&&!m)throw conflict('Material plan changed.');
      if(m){if(m.planned!==d.planned)throw conflict('Takeoff changed; request a new approval.');m.approvedLimit=Math.max(m.approvedLimit,d.limit);}
      else{if(pt.quantity!==d.planned)throw conflict('BOQ changed; request fresh approval.');pt.executedLimit=Math.max(pt.executedLimit,d.limit);}
    }else if(e.kind==='RA_BILL'){
      if(d.revision!==p.revision)throw conflict('BOQ revision changed. Resubmit the RA bill.');
      if(d.final&&p.points.some(x=>qtyAdd(x.billed,d.lines.find(l=>same(l.point,x._id))?.quantity||0)!==x.executed))throw conflict('Final RA must reconcile every executed but unbilled quantity.');
      if(d.final&&await Event.exists({plant,project:p._id,kind:'RA_BILL',status:'POSTED','data.final':true}).session(session))throw conflict('A final RA bill has already been approved.');
      if(!d.final&&await Event.exists({plant,project:p._id,kind:'RA_BILL',status:'POSTED','data.final':true}).session(session))throw conflict('Final RA bill already approved.');
      for(const l of d.lines){const x=getPoint(p,l.point);if(qtyAdd(x.billed,l.quantity)>x.executed||x.rate!==l.rate||x.billed!==l.cumulativeBefore)throw conflict('Execution or prior billing changed. Prepare a fresh RA bill.');x.billed=qtyAdd(x.billed,l.quantity);}
      p.totalBilled+=d.net;p.totalDiscount+=d.discount;
    }else if(e.kind==='REVISION'){
      if(d.revision!==p.revision)throw conflict('Another BOQ revision was approved. Prepare a fresh revision.');
      for(const l of d.changes){const x=getPoint(p,l.point);if(l.quantity<Math.max(x.executed,x.billed))throw conflict('Revision is now below actual execution or billing.');x.quantity=l.quantity;x.rate=l.rate;x.amount=l.amount;x.printedRate=undefined;x.rateBasis=undefined;if(x.gst!==null&&x.gst!==undefined)x.tax=Math.round(l.amount*x.gst/100);x.executedLimit=0;}
      p.contractValue=p.points.reduce((s,x)=>s+x.amount,0);if(p.taxComplete)p.contractTax=allocateTax(p.points,p.taxMethod).total;p.revision++;
    }else if(e.kind==='STATUS'&&d.target==='CLOSED'){
      if(!admin(actor))throw forbidden('Final project closure requires administrator sign-off.');
      if(p.status!=='COMPLETED'||!await Event.exists({plant,project:p._id,kind:'RA_BILL',status:'POSTED','data.final':true}).session(session))throw conflict('An approved final bill is required before closure.');
      if(await Event.exists({plant,project:p._id,status:'PENDING',_id:{$ne:e._id}}).session(session))throw conflict('Resolve remaining approvals before closing.');
      if(await M('PurchaseOrder').exists({plant,nationalProject:p._id,status:{$nin:['CANCELLED','REJECTED']},$or:[{billingStatus:{$ne:'BILLED'}},{receiptStatus:{$ne:'RECEIVED'}}]}).session(session))throw conflict('Resolve open linked purchase commitments before final closure.');
      p.status='CLOSED';p.closedAt=new Date();p.closedBy=actor._id;
    }else throw badRequest('Unsupported approval request.');
    e.status=['EXCESS','MATERIAL_PLAN','STATUS'].includes(e.kind)?'APPROVED':'POSTED';
  }else e.status='REJECTED';
  e.decidedBy=actor._id;e.decidedAt=new Date();p.version++;await p.save({session});await e.save({session});
  await audit(p,actor,'UPDATE',decision+' '+e.kind,session);
  const snap={_id:p._id,number:p.number,name:p.name,clientName:p.clientName};
  const downstreamPerms=decision==='APPROVE'
    ?(e.kind==='MATERIAL_PLAN'?['inventory.read','purchase.read']
      :e.kind==='RA_BILL'?['accounts.read']
      :e.kind==='STATUS'&&e.data?.target==='CLOSED'?['accounts.read','projects.read']:[])
    :[];
  const nextStep=decision==='REJECT'
    ?'Review the rejected request and resubmit with updated details if required.'
    :e.kind==='MATERIAL_PLAN'?'Store can issue this approved material and Purchase can procure any shortage.'
    :e.kind==='RA_BILL'?'Accounts can now link the posted Sales Invoice to this approved RA bill.'
    :e.kind==='STATUS'&&e.data?.target==='CLOSED'?'Project is permanently closed and archived.'
    :'Approved change is live on the project record.';
  afterCommit(session,()=>emitProjectHandoverAsync({
    plant,project:snap,actor,
    type:'PROJECT_APPROVAL_DECIDED',kicker:'Approval Decision',
    title:`${e.kind.replaceAll('_',' ')} ${decision==='APPROVE'?'approved':'rejected'}`,
    body:`${e.kind.replaceAll('_',' ')} on ${snap.name} (${snap.number}) was ${decision==='APPROVE'?'approved':'rejected'}.`,
    facts:[['Decision',decision],['Request',e.kind.replaceAll('_',' ')],...(e.amount?[['Amount',inr(e.amount)]]:[])],
    nextStep,
    toPermissions:downstreamPerms,
    toUsers:[e.createdBy,p.manager].filter(Boolean),
    severity:decision==='REJECT'?'WARNING':'INFO',
    dedupeKey:`DECIDE:${e._id}:${decision}`,
  }));
  return e;
}

