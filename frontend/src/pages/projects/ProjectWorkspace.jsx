import { useProjectCards } from '../../api/projectCards.js';
import { isNationalCode } from "../../lib/plantCodes.js";
import { lazy,Suspense,useEffect,useMemo,useRef,useState } from 'react';
import { Link,useNavigate,useParams,useSearchParams } from 'react-router-dom';
import { ArrowUpRight,FolderKanban,Plus,FileText,CheckCircle2,AlertTriangle,Search,Download,ChevronLeft,ChevronRight,Package,Wallet,CalendarDays,TrendingUp,Sparkles,Scale,Layers } from 'lucide-react';
import { api,get,post,upload,getWorkingPlant } from '../../api/client.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { usePlantAccess } from '../../components/PlantSwitcher.jsx';
import { tenderProblem, progressFigures, pendingDocuments, mergeHeader, linePaise, awardBasisLabel, boqTotalPaise, unattachedScopePaise, nextPointCode, renumberDuplicatePoints, autoResolveDuplicatePoints, duplicateRowAt, SCOPE_PART_LABELS, summarizeProjectScopeParts, resolvePointAnnexure, buildAnnexureSummary } from './annexure.js';
import { autoCoverageReview, autoPrepareDraftRows, autoTotalsNote, prepareRates, roundingPreview } from './tenderReview.js';
import { TenderChoice } from './TenderChecks.jsx';
import './projects.css';
import ProjectPreview,{TenderUpload} from './ProjectPreview.jsx';
import TermsAndConditionsPanel from './TermsAndConditionsPanel.jsx';
import PreviewMaterialPlan from './PreviewMaterialPlan.jsx';
import ProjectBillingPanel from './ProjectBillingPanel.jsx';
import AiMaterialTakeoff from './AiMaterialTakeoff.jsx';
import AutomationTrail from './AutomationTrail.jsx';

const BoqRequisitions=lazy(()=>import('./BoqRequisitions.jsx'));
const TenderReader=lazy(()=>import("./TenderReader.jsx"));
const inr = new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:2});
const money=v=>inr.format(Number(v||0)/100);
const qty=v=>Number(v||0).toLocaleString('en-IN',{maximumFractionDigits:6});
const err=e=>e?.response?.data?.error?.message||e?.message||'Request failed. Refresh and retry.';
const date=v=>v?String(v).slice(0,10):'—';
const statuses=['TENDERING','AWARDED','IN_PROGRESS','TESTING','COMPLETED','CLOSED'];
const display=v=>String(v||'').replaceAll('_',' ');
const modeLabel=m=>m==='SUBCONTRACT'?'Subcontract PO':m==='MIXED'?'Mixed (Own + PO)':'In-House';
const blank=()=>({point:'',description:'',kind:'WORK',scopePart:'',annexure:'',executionMode:'IN_HOUSE',sku:'',hsnSac:'',uom:'',quantity:'',rate:'',amount:'',gst:'',parent:'',source:''});
function draftChecks(rows){const key=v=>String(v??'').trim().replace(/\s+/g,' ').toUpperCase();const counts=new Map(),points=new Set(rows.filter(r=>!r.parent).map(r=>key(r.point)));const ref=r=>JSON.stringify([key(r.parent),key(r.point)]);
 for(const [i,r] of rows.entries()){
   if(!key(r.point))continue;
   const k=ref(r);
   if(!counts.has(k))counts.set(k,[]);
   counts.get(k).push(i+1);
 }
 const numeric=v=>/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/.test(String(v??'').trim())&&Number.isFinite(Number(String(v).replace(/,/g,'')));return rows.map((r,index)=>{const errors=[];if(!key(r.point))errors.push('Enter point no.');if(!String(r.description||'').trim())errors.push('Enter description');if(!String(r.uom||'').trim())errors.push('Enter unit');if(!numeric(r.quantity)||Number(String(r.quantity).replace(/,/g,''))<=0)errors.push('Enter positive quantity');const matches=counts.get(ref(r));
 if(matches?.length>1){
   const examples=matches.slice(0,4).filter(n=>n!==index+1).slice(0,3);
   errors.push('Duplicate point · also on row '+examples.join(', ')+(matches.length>4?' and others':''));
 }
 if(r.parent&&(!points.has(key(r.parent))||r.kind!=='MATERIAL'))errors.push('Check material parent and kind');if(!r.parent){if(!numeric(r.rate)||Number(String(r.rate).replace(/,/g,''))<0)errors.push('Enter valid rate');if(r.amount&&!numeric(r.amount))errors.push('Enter valid amount');if(r.amount&&numeric(r.quantity)&&numeric(r.rate)&&numeric(r.amount)){const n=v=>Number(String(v).replace(/,/g,'')),diff=Math.abs(linePaise(n(r.quantity),n(r.rate))-Math.round(n(r.amount)*100));if(diff>0&&!r.roundedRate)errors.push('Qty × Rate differs from printed amount');}}return errors;});}
function editDraft(r,key,value){const next={...r,[key]:value,scanVerified:true,pointVerified:true};
 if(['quantity','rate','amount'].includes(key))delete next.scanSuggestion;
 if(key==='point')delete next.otherPoint;
 if(['quantity','rate','amount'].includes(key)){next.rateBasis=undefined;next.roundedRate=roundingPreview(next);}return next;}
const columns=[['point','Point no.'],['description','Description'],['kind','Kind'],['sku','Existing SKU'],['hsnSac','HSN / SAC'],['uom','UOM'],['quantity','Quantity'],['rate','Rate ₹'],['amount','Printed amount ₹'],['gst','GST % (optional)'],['parent','Material parent'],['source','Source']];
const aliases={point:['point','point no','sr no','s no','sl no','item no','boq no','line no','serial no','serial','ref','reference','ss no'],description:['description','item description','work description','particulars','activity','name of work','item','work item','sub head item of work','activity supply'],sku:['product code','material code','item code','sku'],uom:['unit','uom','unit of measure'],quantity:['qty','quantity','boq quantity','estimated quantity','count','aty'],rate:['rate','rate each','unit rate','rate rs','rate inr','price','unit rates rs','unit rate rs','unit rates'],amount:['amount','total amount','total value','value','extended amount','total amount rs','total'],gst:['gst','gst percentage','gst rate','tax rate','tax percentage'],parent:['parent point','work point','parent'],kind:['kind','type','line type']};
const norm=v=>String(v??'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
function suggest(row){const out=Object.fromEntries(Object.entries(aliases).map(([k,arr])=>[k,row.findIndex(x=>arr.includes(norm(x)))]));if(out.point<0&&out.sku>=0)out.point=out.sku;return out;}
function Field({label,children}){return <label className="np-field"><span>{label}</span>{children}</label>;}
function Input({label,value,onChange,type='text',required=false,...rest}){return <Field label={label}><input type={type} value={value??''} onChange={e=>onChange(e.target.value)} required={required} {...rest}/></Field>;}
function Button({children,onClick,disabled=false,secondary=false,type='button'}){return <button type={type} className={'np-btn '+(secondary?'np-btn-secondary':'np-btn-primary')} onClick={onClick} disabled={disabled}>{children}</button>;}
function Notice({children,error=false}){return <div role={error?'alert':'status'} className={'np-notice '+(error?'np-error':'')}><AlertTriangle size={17}/><span>{children}</span></div>;}
function Status({status}){return <span className={'np-status np-'+String(status).toLowerCase()}>{display(status)}</span>;}
function Metric({label,value,detail}){return <div className="np-metric"><span>{label}</span><strong>{value}</strong>{detail&&<small>{detail}</small>}</div>;}
async function download(url,name){const response=await api.get(url,{responseType:'blob'});const href=URL.createObjectURL(response.data);const link=document.createElement('a');link.href=href;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(href),1000);}
function useList(path,params){
  const key=JSON.stringify(params||{});
  const [answer,setAnswer]=useState(null);
  const [tick,setTick]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    const query=JSON.parse(key);
    const load=async()=>{
      try {
        const result=await get(path,query,{silent:true,signal:controller.signal});
        if(!controller.signal.aborted)setAnswer({path,key,data:result.data});
      } catch(e) {
        if(!controller.signal.aborted)setAnswer({path,key,error:err(e)});
      }
    };
    // Only delay typed queries. A page open, cleared search or post-save refresh is immediate.
    const timer=query.q ? setTimeout(load,300) : undefined;
    if(!query.q)void load();
    return ()=>{clearTimeout(timer);controller.abort();};
  },[path,key,tick]);
  const current=answer?.path===path&&answer.key===key?answer:null;
  return {data:current?.data,error:current?.error,loading:!current,refresh:()=>setTick(t=>t+1)};
}

function LineDetails({children}){
  const [open,setOpen]=useState(false);
  return <details className="tp-row-details" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>Line details</summary>
    {open&&children()}
  </details>;
}
function Lookup({kind,label,value,onChange}){const [q,setQ]=useState(''),{data,error}=useList('/projects/lookup/'+kind,{q});return <Field label={label}><input value={q} onChange={e=>setQ(e.target.value)} placeholder={'Search '+label.toLowerCase()}/><select value={value||''} onChange={e=>onChange(e.target.value)}><option value="">Select…</option>{(data||[]).map(x=>{const roleTag=kind==='users'&&Array.isArray(x.roles)&&x.roles.length?` (${x.roles.map(r=>r.name||r.code).join(', ')})`:'';return <option key={x._id} value={x._id}>{x.sku||x.number||x.code||''} {x.name||x.supplierBillNo||''}{roleTag} {x.uom?.code||''}</option>;})}</select>{error&&<small>{error}</small>}</Field>;}
function ProjectList(){const [q,setQ]=useState(''),[page,setPage]=useState(1),{can,user}=useAuth(),{data,error,loading}=useProjectCards(user?.id||user?._id,q,page);const rows=data?.rows||[];const viewer=!can('projects.create')&&!can('projects.update')&&!can('projects.approve')&&!can('projects.post')&&!can('projects.export')&&!can('admin.read');const canCreateProject=can('projects.create')||can('projects.import');
 const effectiveValue=p=>Number.isSafeInteger(p.awardValue)?p.awardValue:(boqTotalPaise(p)??p.contractValue);
 const pageBilled=rows.reduce((s,p)=>s+(p.totalBilled||0),0);
 const pageCost=rows.reduce((s,p)=>s+(p.totalExpense||0)+(p.totalMaterial||0)+(p.completedPurchaseExpense||0),0);
 return <>
  <div className="np-head"><div><div className="np-kicker">National Enterprises</div><h1>Projects</h1><p>Govt & private tender contracts, AI material takeoffs, vendor POs, and real-time profit tracking.</p></div><div className="np-row">{canCreateProject&&<Link to="/projects/new?reader=pdf" className="np-btn np-btn-secondary"><FileText size={17}/> Tender reader</Link>}{canCreateProject&&<Link to="/projects/new" className="np-btn np-btn-primary"><Plus size={17}/> New project</Link>}</div></div>
  <div className="np-metrics"><Metric label="Registered projects" value={data?.count??'—'}/><Metric label="Active on this page" value={rows.filter(p=>['IN_PROGRESS','TESTING'].includes(p.status)).length}/><Metric label="Contract value on this page" value={money(rows.reduce((s,p)=>s+effectiveValue(p),0))} detail={'BOQ basic '+money(rows.reduce((s,p)=>s+p.contractValue,0))}/>{!viewer&&<Metric label="Cost & profit on this page" value={money(pageCost)} detail={pageBilled>0?`Net billed ${money(pageBilled)} · Margin ${((pageBilled-pageCost)*100/pageBilled).toFixed(1)}%`:'Materials + completed POs + expenses'}/>}</div>
  <div className="np-search"><Search size={18}/><input placeholder="Search project, client, award, or annexure" value={q} onChange={e=>{setQ(e.target.value);setPage(1)}}/></div>
  {error&&<Notice error>{error}</Notice>}
  {loading&&!rows.length&&<div className="np-project-grid" role="status" aria-label={q?'Searching projects':'Loading projects'}><span className="sr-only">{q?'Searching projects…':'Loading projects…'}</span>{[0,1,2].map(i=><div key={i} className="np-skel np-skel-panel"/>)}</div>}
  {loading&&rows.length>0&&<p role="status" className="np-muted">{q?'Searching projects…':'Refreshing projects…'}</p>}
  <div className="np-project-grid">{rows.map(p=>{const boqGrand=boqTotalPaise(p);const hasAward=Number.isSafeInteger(p.awardValue);const primaryVal=hasAward?p.awardValue:(boqGrand??p.contractValue);const primaryLabel=hasAward?('Award / PO value'+(awardBasisLabel(p.awardTaxBasis)?' ('+awardBasisLabel(p.awardTaxBasis)+')':'')):boqGrand!==null?'Contract value (incl. GST)':'Contract BOQ value';const cost=(p.totalExpense||0)+(p.totalMaterial||0)+(p.completedPurchaseExpense||0);const profit=(p.totalBilled||0)-cost;return <Link className="np-project-card" key={p._id} to={'/projects/'+p._id}><div className="np-card-top"><span className="np-icon"><FolderKanban size={21}/></span><Status status={p.status}/></div><h2>{p.name}</h2><p>{p.clientName} · {p.awardNo||p.poNo||p.tenderNo}</p><div className="np-card-money">{money(primaryVal)}<span>{primaryLabel}</span></div>{(hasAward||boqGrand!==null)&&<small>BOQ {money(boqGrand??p.contractValue)}{boqGrand!==null?' incl. GST':' excl. GST'}</small>}<div className="np-progress"><span style={{width:Math.min(100,p.contractValue?100*p.totalBilled/p.contractValue:0)+'%'}}/></div><div className="np-card-bottom"><span>Billed {money(p.totalBilled)}{!viewer&&cost>0?` · Cost ${money(cost)}`:''}</span><ArrowUpRight size={17}/></div>{!viewer&&p.totalBilled>0&&<small className={profit>=0?'np-good':'np-danger'}>Profit {money(profit)} ({((profit*100)/p.totalBilled).toFixed(1)}%)</small>}<p><CalendarDays size={13}/> Completion {date(p.completionDate)}</p>{p.bgAlerts?.length>0&&<span className="np-warning">BG expiry: review contract</span>}</Link>;})}</div>
  {data&&!rows.length&&<div className="np-empty"><FolderKanban size={34}/><h2>No projects found</h2><p>Import a tender annexure to create your first project.</p></div>}
  <div className="np-pager"><Button secondary disabled={page===1} onClick={()=>setPage(p=>p-1)}><ChevronLeft size={16}/> Previous</Button><span>Page {page}</span><Button secondary disabled={!data||page*data.limit>=data.count} onClick={()=>setPage(p=>p+1)}>Next <ChevronRight size={16}/></Button></div>
</>;}

function CreateProject(){
 const navigate=useNavigate(),{can}=useAuth();
 const [header,setHeader]=useState({name:'',clientName:'',tenderNo:'',awardNo:'',poNo:'',schedule:'',site:'',awardDate:'',completionDate:'',salesOrder:''});
 const [awardValue,setAwardValue]=useState('');
 const [awardTaxBasis,setAwardTaxBasis]=useState('UNSPECIFIED');
 const [awardBreakdown,setAwardBreakdown]=useState([]);
 const [autoRenumbered,setAutoRenumbered]=useState(0);
 const [file,setFile]=useState(null);
 const [inspection,setInspection]=useState(null);
 const [rows,setRows]=useState([]);
 const [sheet,setSheet]=useState('');
 const [headerRow,setHeaderRow]=useState(1);
 const [lastRow,setLastRow]=useState(0);
 const [mapping,setMapping]=useState({});
 const [kind,setKind]=useState('WORK');
 const [review,setReview]=useState(null);
 const [reviewBusy,setReviewBusy]=useState(false);
 const [total,setTotal]=useState('');
 const [tax,setTax]=useState('');
 const [taxMethod,setTaxMethod]=useState('GROUP');
 const [previewTab,setPreviewTab]=useState('boq');
 const [aiMaterialPlan,setAiMaterialPlan]=useState({status:'idle',model:'',suggestions:[],reason:'',error:''});
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 const [selection,setSelection]=useState(null);
 const [uploadError,setUploadError]=useState('');
 const [progress,setProgress]=useState(null);
 const [replace,setReplace]=useState(false);
 const [sidePage,setSidePage]=useState(null);
 const [filterSource,setFilterSource]=useState('');
 const [filterScope,setFilterScope]=useState('');
 const [filterQuery,setFilterQuery]=useState('');

 const previousMetadata=useRef({});
 const sourcesRef=useRef(null),detailsRef=useRef(null),tabsRef=useRef(null),previewRef=useRef(null);
 const aiReqIdRef=useRef(0);
 const reviewTimerRef=useRef(null);
 const reviewReqIdRef=useRef(0);

 const setH=(k,v)=>setHeader(h=>({...h,[k]:v}));
 const checks=useMemo(()=>draftChecks(rows),[rows]);
 const blocked=checks.filter((errors,i)=>errors.length||review?.rows[i]?.errors?.length).length;
 const headerReady=!!(header.name.trim()&&header.clientName.trim()&&[header.tenderNo,header.awardNo,header.poNo].some(v=>v.trim()));
 const essentialColumns=columns.filter(([k])=>['point','description','uom','quantity','rate','amount'].includes(k));
 const n=v=>Number(String(v??'').replace(/,/g,''));
 const awardRaw=awardValue.trim().replace(/^(?:₹|INR|Rs\.?)\s*/i,'').replace(/\s*\/-$/,'').trim();
 const awardValueInvalid=awardRaw!==''&&!/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d{1,2})?$/.test(awardRaw);
 const termsList=useMemo(()=>Array.isArray(inspection?.termsAndConditions)?inspection.termsAndConditions:[],[inspection]);
 const aiMaterialCount=useMemo(()=>{
  const keys=new Set();
  for(const s of aiMaterialPlan.suggestions||[]){
   for(const m of s.materials||[])keys.add(`${String(m.name||'').toLowerCase()}|${String(m.uom||'').toUpperCase()}`);
  }
  return keys.size;
 },[aiMaterialPlan.suggestions]);
 const canCreate=!!(inspection&&headerReady&&!awardValueInvalid&&rows.length>0&&!blocked&&review?.ready&&!reviewBusy&&!busy&&!selection);
 const selected=inspection?.sheets?.find(s=>s.name===sheet);
 const heading=selected?.rows?.[headerRow-1]||[];

 useEffect(()=>()=>{
  if(sidePage)URL.revokeObjectURL(sidePage.url);
 },[sidePage]);
 useEffect(()=>()=>{
  if(reviewTimerRef.current)clearTimeout(reviewTimerRef.current);
  aiReqIdRef.current++;
  reviewReqIdRef.current++;
 },[]);

 function changeSheet(name,source=inspection){
  const s=source?.sheets?.find(x=>x.name===name);
  setSheet(name);setHeaderRow(1);setLastRow(s?.rows?.length||0);setMapping(suggest(s?.rows?.[0]||[]));
 }
 function reveal(ref){
  if(!ref.current)return;
  if(ref.current.tagName==='DETAILS')ref.current.open=true;
  ref.current.focus({preventScroll:true});
  ref.current.scrollIntoView({block:'start'});
 }
 function selectTabAndReveal(tabKey){
  setPreviewTab(tabKey);
  requestAnimationFrame(()=>reveal(tabsRef));
 }
 function showSource(source){
  const tcCount=inspection?.termsSummary?.bySource?.[source.id]||0;
  if(source.lines){
   setFilterSource(file?.length>1?source.id+' / ':'');
   selectTabAndReveal('boq');
   return;
  }
  if(tcCount>0){
   selectTabAndReveal('terms');
   return;
  }
  const index=inspection.sources.indexOf(source);
  if(file?.[index]?.name.toLowerCase().endsWith('.pdf'))viewSource({source:'S'+(index+1)+' / page 1'});
  else reveal(sourcesRef);
 }
 function selectFiles(files,assisted,vision){
  const next=inspection&&!replace?[...file,...files]:files;
  inspect(next,assisted,false,vision);
 }
 function compare(row){
  const index=Number(row.source?.match(/^S(\d+) \/ /)?.[1]||1)-1;
  const pdf=file?.[index];
  if(!pdf?.name.toLowerCase().endsWith('.pdf'))return;
  const page=row.source?.match(/page\s+(\d+)/i)?.[1]||1;
  setSidePage({url:URL.createObjectURL(pdf),page,name:pdf.name,point:row.point});
 }
 function viewSource(row){
  const page=row.source?.match(/(?:PDF )?page\s+(\d+)/i)?.[1];
  const index=Number(row.source?.match(/^S(\d+) \/ /)?.[1]||1)-1;
  const source=file?.[index];
  if(!source?.name.toLowerCase().endsWith('.pdf'))return;
  const url=URL.createObjectURL(source);
  window.open(url+(page?'#page='+page:''),'_blank','noopener,noreferrer');
  setTimeout(()=>URL.revokeObjectURL(url),60000);
 }

 async function checkMasters(lines,sourceHash,method){
  if(!lines?.length||!sourceHash)return null;
  const reqId=++reviewReqIdRef.current;
  setReviewBusy(true);
  try{
   const {data}=await post('/projects/review',{rows:lines,sourceHash,taxMethod:method,allowDistinctKinds:true},{silent:true});
   if(reqId!==reviewReqIdRef.current)return null;
   setReview(data);
   setTotal((data.total/100).toFixed(2));
   setTax(data.taxComplete?(data.taxTotal/100).toFixed(2):'');
   setError('');
   return data;
  }catch(e){
   if(reqId===reviewReqIdRef.current)setError(err(e));
   return null;
  }finally{
   if(reqId===reviewReqIdRef.current)setReviewBusy(false);
  }
 }

 function scheduleReview(nextRows,nextMethod=taxMethod){
  if(reviewTimerRef.current)clearTimeout(reviewTimerRef.current);
  setReview(null);
  if(!inspection?.sourceHash||!nextRows.length)return;
  const prepared=prepareRates(nextRows);
  if(draftChecks(prepared).some(x=>x.length))return;
  reviewTimerRef.current=setTimeout(()=>{
   void checkMasters(prepared,inspection.sourceHash,nextMethod);
  },350);
 }

 function setR(updated){
  setRows(updated);
  setError('');
  scheduleReview(updated,taxMethod);
 }

 async function fetchAiMaterialPlan(boqRows){
  const priced=(boqRows||[]).filter(r=>!r.parent&&String(r.description||'').trim()&&Number(String(r.quantity??'').replace(/,/g,''))>0);
  if(!priced.length){
   setAiMaterialPlan({status:'idle',model:'',suggestions:[],reason:'',error:''});
   return;
  }
  const reqId=++aiReqIdRef.current;
  setAiMaterialPlan({status:'loading',model:'',suggestions:[],reason:'',error:''});
  try{
   const {data}=await post('/projects/ai-materials',{
    points:priced.slice(0,60).map(r=>({
     code:r.point,
     description:r.description,
     kind:r.kind||'WORK',
     uom:r.uom,
     quantity:Number(String(r.quantity).replace(/,/g,'')),
    }))
   },{silent:true});
   if(reqId!==aiReqIdRef.current)return;
   if(data?.available===false){
    setAiMaterialPlan({status:'unavailable',model:data.model||'',suggestions:[],reason:data.reason||'',error:''});
    return;
   }
   setAiMaterialPlan({
    status:'ready',
    model:data?.model||'',
    suggestions:(data?.suggestions||[]).map(s=>({...s,executionMode:s.recommendedMode||'IN_HOUSE'})),
    reason:'',
    error:'',
   });
  }catch(e){
   if(reqId!==aiReqIdRef.current)return;
   setAiMaterialPlan({status:'error',model:'',suggestions:[],reason:'',error:err(e)});
  }
 }

 async function inspect(input,assisted,chosen=false,vision){
  if(!input?.length)return;
  const problem=tenderProblem(input);
  setUploadError(problem);
  if(problem)return;
  if(!chosen&&inspection&&rows.length&&!window.confirm('Replace or re-read these documents? This will rebuild the preview from the selected files.'))return;
  const hasPdf=input.some(f=>/\.pdf$/i.test(f.name));
  const useAssist=typeof assisted==='boolean'?assisted:hasPdf;
  const useVision=typeof vision==='boolean'?vision:useAssist;
  setBusy(true);setError('');setProgress(0);
  if(reviewTimerRef.current)clearTimeout(reviewTimerRef.current);
  aiReqIdRef.current++;
  try{
   const fd=new FormData();
   input.forEach(source=>fd.append('file',source));
   if(useAssist)fd.append('assistance','groq-v1');
   if(useAssist&&useVision)fd.append('groqReview','yes');
   const {data}=await upload('/projects/inspect',fd,setProgress,{silent:true});
   if(data.tenderChoices){
    setSelection({...data,files:input,assisted:useAssist,vision:useVision});
    return;
   }
   setSelection(null);
   const rawRows=(data.rows||[]).map(r=>({...blank(),...r}));
   const coverageNames=(data.coverage||[]).map(c=>c.name);
   const {rows:draft,autoRenumbered:renumberedCount}=autoPrepareDraftRows(rawRows,{
    autoResolveDuplicatePoints,
    renumberDuplicatePoints,
    defaultSource:coverageNames[0]||'',
    coverageNames,
   });
   if((input===file||!replace)&&rows.length&&!draft.length){
    setUploadError('No BOQ lines were detected in the uploaded files. Your previous draft was kept.');
    return;
   }
   if(sourcesRef.current)sourcesRef.current.open=false;
   if(detailsRef.current)detailsRef.current.open=false;
   const previous=previousMetadata.current;
   previousMetadata.current=data.metadata||{};
   const fallbackName=input[0]?.name?.replace(/\.[^.]+$/,'').replace(/[_-]+/g,' ').trim()||'New Tender Project';
   setHeader(h=>{
    const merged=mergeHeader(h,previous,data.metadata||{});
    if(!merged.name.trim())merged.name=fallbackName;
    if(!merged.clientName.trim())merged.clientName='Client (from tender)';
    if(!merged.tenderNo.trim()&&!merged.awardNo.trim()&&!merged.poNo.trim()){
     merged.tenderNo='TND-'+fallbackName.slice(0,32).replace(/[^A-Za-z0-9-]+/g,'-').toUpperCase();
    }
    return merged;
   });
   const rawAward=String(data.awardBreakdown?.combined||data.awardTotal||'').replace(/^(?:₹|INR|Rs\.?)\s*/i,'').replace(/\s*\/-$/,'').trim();
   setAwardValue(rawAward);
   setAwardTaxBasis(data.awardTaxBasis||'UNSPECIFIED');
   setAwardBreakdown(
    data.awardParts?.length
     ? data.awardParts.map(i=>({label:i.label,source:i.source||'',scopePart:i.scopePart||undefined,annexure:i.annexure||undefined,amount:i.amount}))
     : (data.awardBreakdown?.items||[]).map(i=>({label:i.name.replace(/\.pdf$/i,''),source:i.name,amount:i.amount}))
   );
   setAutoRenumbered(renumberedCount);
   setReplace(false);setSidePage(null);setFile(input);setInspection(data);setRows(draft);setReview(null);
   setFilterSource('');setFilterScope('');setFilterQuery('');setPreviewTab('boq');
   const method=data.taxMethod||(input.length>1?'SCHEDULE':'GROUP');
   setTaxMethod(method);
   setTotal(data.declaredTotal||'');setTax(data.declaredTax||'');
   if(data.sheets?.length)changeSheet(data.sheets[0].name,data);
   requestAnimationFrame(()=>reveal(previewRef));
   if(draft.length){
    setProgress(null);
    await checkMasters(draft,data.sourceHash,method);
    void fetchAiMaterialPlan(draft);
   }
  }catch(e){
   setUploadError(err(e)+(inspection?' Your previous tender preview is still loaded.':''));
   if(!inspection)setFile(input);
  }finally{setBusy(false);setProgress(null);}
 }

 function mapRows(){
  try{
   if(mapping.description<0||mapping.uom<0||mapping.quantity<0)throw Error('Map description, unit and quantity first.');
   const next=[];
   for(let i=headerRow;i<Math.min(lastRow,selected.rows.length);i++){
    const cells=selected.rows[i];
    if(cells.every(c=>c===''))continue;
    const r=blank();r.kind=kind;r.point=String(i+1);r.source=sheet+' / row '+(i+1);
    for(const [key,col] of Object.entries(mapping)){
     if(col<0)continue;
     let value=cells[col];
     if(value?.formula)value=value.value;
     if(value!==undefined&&value!==null&&value!=='')r[key]=String(value);
    }
    if(inspection.sources?.length>1){
     const id=sheet.split(' / ')[0];
     r.point=id+'-'+r.point;if(r.parent)r.parent=id+'-'+r.parent;
    }
    next.push(r);
   }
   if(rows.length+next.length>1000)throw Error('At most 1000 lines per project; choose a smaller schedule.');
   const coverageNames=(inspection.coverage||[]).map(c=>c.name);
   const prepared=autoPrepareDraftRows([...rows,...next],{autoResolveDuplicatePoints,renumberDuplicatePoints,defaultSource:coverageNames[0]||'',coverageNames});
   setFilterSource('');
   setR(prepared.rows);
   setError('');
  }catch(e){setError(err(e));}
 }

 async function create(){
  if(!canCreate)return;
  setBusy(true);setError('');
  try{
   const preparedRows=prepareRates(rows);
   const activeReview=review?.ready?review:await checkMasters(preparedRows,inspection.sourceHash,taxMethod);
   if(!activeReview?.ready)throw new Error('BOQ totals could not be verified. Check highlighted rows.');
   const finalTotal=(activeReview.total/100).toFixed(2);
   const finalTax=activeReview.taxComplete?(activeReview.taxTotal/100).toFixed(2):'';
   const {coverageReview}=autoCoverageReview(inspection,preparedRows,{});
   const computedNote=autoTotalsNote(inspection,activeReview,finalTotal,finalTax,'');
   const materialPlans=(aiMaterialPlan.suggestions||[])
    .map(s=>({
     code:s.code,
     executionMode:s.executionMode||s.recommendedMode||'IN_HOUSE',
     materials:(s.materials||[]).map(m=>({itemId:m.itemId,name:m.name,uom:m.uom,quantity:m.quantity,basis:m.basis})),
    }))
    .filter(p=>p.materials.length>0||p.executionMode!=='IN_HOUSE');
   const fd=new FormData();
   file.forEach(source=>fd.append('file',source));
   fd.append('payload',JSON.stringify({
    ...header,
    receipt:inspection.receipt,
    coverageReview,
    totalsNote:computedNote,
    rows:preparedRows,
    token:activeReview.token,
    declaredTotal:finalTotal,
    declaredTax:finalTax,
    taxMethod,
    allowDistinctKinds:true,
    ...(awardValue.trim()?{awardValue:awardValue.trim(),awardTaxBasis}:{}),
    ...(awardBreakdown.length?{awardBreakdown}:{}),
    termsAndConditions:termsList,
    materialPlans,
    confirmed:true,
   }));
   const {data}=await upload('/projects',fd,undefined,{silent:true});
   navigate('/projects/'+data._id);
  }catch(e){setError(err(e));}
  finally{setBusy(false);}
 }

 if(!can('projects.create')&&!can('projects.import'))return <Notice error>Project creation requires project create or import permission.</Notice>;

 return <div className="tp-create">
  <Link className="np-back" to="/projects"><ChevronLeft size={17}/> Projects</Link>
  {selection&&<TenderChoice key={selection.tenderChoices.map(c=>c.reference).join('|')}
   selection={selection} busy={busy} onCancel={()=>setSelection(null)}
   onSelect={chosen=>inspect(chosen,selection.assisted,true,selection.vision)}/>}
  {selection&&busy&&<p role="status">Reading the selected tender and preparing its AI preview…</p>}
  {!inspection&&!selection&&<>
   <div className="np-head">
    <div>
     <div className="np-kicker">National Enterprises · One-Click AI Import</div>
     <h1>New project</h1>
     <p>Upload tender PDFs or BOQ Excel — AI extracts exact prices, Raw Material Plan, and Terms &amp; Conditions automatically.</p>
    </div>
    <Link className="np-btn np-btn-secondary" to="?reader=pdf"><FileText size={16}/> Read a full tender PDF</Link>
   </div>
   <TenderUpload onSelect={selectFiles} busy={busy} progress={progress}/>
  </>}
  {uploadError&&<Notice error>{uploadError}</Notice>}

  {inspection&&!selection&&<div ref={previewRef} tabIndex={-1}>
   <ProjectPreview
    inspection={inspection}
    header={header}
    review={review}
    awardValue={awardValue}
    awardTaxBasis={awardTaxBasis}
    rows={rows}
    autoRenumbered={autoRenumbered}
    aiMaterialCount={aiMaterialCount}
    aiMaterialLoading={aiMaterialPlan.status==='loading'}
    termsCount={termsList.length}
    busy={busy}
    edit={()=>reveal(detailsRef)}
    openFiles={()=>reveal(sourcesRef)}
    onSelectTab={selectTabAndReveal}
    showSource={showSource}
   />
  </div>}

  {inspection&&!selection&&<details ref={detailsRef} className="np-panel tp-settings" tabIndex={-1} open={!headerReady||awardValueInvalid}>
   <summary>Project &amp; contract details</summary>
   <div className="tp-identity">
    <Input label="Project name" value={header.name} onChange={v=>setH('name',v)} required/>
    <Input label="Client" value={header.clientName} onChange={v=>setH('clientName',v)} required/>
   </div>
   <div className="np-fields">
    {[['tenderNo','Tender no.'],['awardNo','Award no.'],['poNo','PO no.']].map(([k,l])=><Input key={k} label={l} value={header[k]} onChange={v=>setH(k,v)}/>)}
   </div>
   <div className="np-fields">
    <Input label="Award / PO contract value (INR, optional)" value={awardValue} placeholder="Full LOA / PO total across all annexures" onChange={v=>setAwardValue(v)}/>
    <Field label="Award / PO GST basis"><select value={awardTaxBasis} onChange={e=>setAwardTaxBasis(e.target.value)}><option value="UNSPECIFIED">Unspecified</option><option value="INCL_GST">Including GST</option><option value="EXCL_GST">Excluding GST</option></select></Field>
    {[['schedule','Schedule / package'],['site','Site location'],['awardDate','Award date','date'],['completionDate','Contractual completion','date']].map(([k,l,t])=><Input key={k} label={l} type={t} value={header[k]} onChange={v=>setH(k,v)}/>)}
    <Lookup kind="salesOrders" label="Linked sales order (optional)" value={header.salesOrder} onChange={v=>setH('salesOrder',v)}/>
   </div>
   {awardValueInvalid&&<Notice error>Enter a valid Award / PO amount in INR (for example 257158625.00).</Notice>}
  </details>}

  {file&&!selection&&<details ref={sourcesRef} className="np-panel tp-settings" tabIndex={-1} open={!inspection}>
   <summary>Manage uploaded files ({file.length})</summary>
   {inspection&&<>
    <label className="np-check"><input type="checkbox" disabled={busy} checked={replace} onChange={e=>setReplace(e.target.checked)}/> Replace all current documents</label>
    <TenderUpload compact replace={replace} onSelect={selectFiles} busy={busy} progress={progress}/>
   </>}
   {file.map((source,i)=>{
    const info=inspection?.sources?.[i];
    return <div className="np-doc" key={i}>
     <div><strong>{'S'+(i+1)} · {source.name}</strong>
     {info&&<p>{display(info.role)} · {info.pages} pages / sheets · {info.lines} BOQ lines{info.subtotal?' · ₹ '+info.subtotal:''}</p>}</div>
     {source.name.toLowerCase().endsWith('.pdf')&&<Button secondary onClick={()=>{
      const url=URL.createObjectURL(source);window.open(url,'_blank','noopener,noreferrer');setTimeout(()=>URL.revokeObjectURL(url),60000);
     }}>Open PDF</Button>}
    </div>;
   })}
   {selected&&<details className="np-map"><summary>Advanced worksheet column mapping</summary>
    <div className="np-fields">
     <Field label="Worksheet"><select value={sheet} onChange={e=>changeSheet(e.target.value)}>{inspection.sheets.map(s=><option key={s.name}>{s.name}</option>)}</select></Field>
     <Input label="Header row" type="number" min="1" value={headerRow} onChange={v=>{const val=Math.max(1,Number(v)||1);setHeaderRow(val);setMapping(suggest(selected.rows[val-1]||[]));}}/>
     <Input label="Last source row" type="number" min={headerRow+1} max={selected.rows.length} value={lastRow} onChange={v=>setLastRow(Number(v))}/>
     <Field label="Default row kind"><select value={kind} onChange={e=>setKind(e.target.value)}>{['WORK','PRODUCT','MATERIAL'].map(k=><option key={k}>{k}</option>)}</select></Field>
    </div>
    <div className="np-fields">{columns.filter(c=>c[0]!=='source').map(([key,label])=><Field key={key} label={label}><select value={mapping[key]??-1} onChange={e=>setMapping(m=>({...m,[key]:Number(e.target.value)}))}><option value={-1}>Not mapped</option>{heading.map((h,i)=><option key={i} value={i}>Column {i+1}: {String(h?.value??h??'')}</option>)}</select></Field>)}</div>
    <Button secondary onClick={mapRows}>Add mapped rows</Button>
   </details>}
  </details>}

  <fieldset disabled={busy||!!selection} hidden={!!selection} style={{border:0,padding:0,margin:0,minWidth:0,display:selection?'none':undefined}}>
   {inspection&&<div className="np-panel tp-workspace-panel" tabIndex={-1} ref={tabsRef}>
    <div className="tp-preview-tabs" role="tablist" aria-label="Project import preview sections">
     <button type="button" role="tab" aria-selected={previewTab==='boq'} className={'tp-ptab'+(previewTab==='boq'?' is-active':'')} onClick={()=>setPreviewTab('boq')}>
      <Layers size={15}/> BOQ &amp; Pricing <span className="tp-ptab-count">{rows.length}</span>
     </button>
     <button type="button" role="tab" aria-selected={previewTab==='materials'} className={'tp-ptab'+(previewTab==='materials'?' is-active':'')} onClick={()=>setPreviewTab('materials')}>
      <Sparkles size={15}/> AI Raw Material Plan <span className="tp-ptab-count">{aiMaterialPlan.status==='loading'?'…':aiMaterialCount}</span>
     </button>
     <button type="button" role="tab" aria-selected={previewTab==='terms'} className={'tp-ptab'+(previewTab==='terms'?' is-active':'')} onClick={()=>setPreviewTab('terms')}>
      <Scale size={15}/> Terms &amp; Conditions <span className="tp-ptab-count">{termsList.length}</span>
     </button>
    </div>

    {previewTab==='boq'&&<>
     <div className="np-head-small">
      <div><h2>BOQ &amp; Pricing · {rows.length} {rows.length===1?'line':'lines'}</h2><p>Exact printed amounts and units are pre-reconciled automatically. You can optionally edit any cell before creating.</p></div>
      <Button secondary onClick={()=>{const prefix=filterSource?filterSource.split(' / ')[0]+'-':'';setR([...rows,{...blank(),point:nextPointCode(rows,prefix),uom:'NOS',quantity:'1',rate:'0',amount:'0.00',source:filterSource?filterSource+'manual':(inspection.coverage?.[0]?.name?inspection.coverage[0].name+' / manual':'')}]);}} disabled={rows.length>=1000}><Plus size={16}/> Row</Button>
     </div>
     {(()=>{
      const docSources=(inspection.sources||[]).filter(s=>s.lines>0||rows.some(r=>r.source?.startsWith(s.id+' / ')));
      const presentScopes=Object.keys(SCOPE_PART_LABELS).filter(k=>rows.some(r=>r.scopePart===k));
      const q=filterQuery.trim().toLowerCase();
      const matchDraft=r=>{
       if(filterSource&&!r.source?.startsWith(filterSource))return false;
       if(filterScope&&r.scopePart!==filterScope)return false;
       if(q&&!`${r.point||''} ${r.description||''} ${r.annexure||''} ${r.source||''}`.toLowerCase().includes(q))return false;
       return true;
      };
      const matchedRows=rows.filter(matchDraft);
      const filteredPaise=matchedRows.filter(r=>!r.parent).reduce((s,r)=>s+(r.amount&&Number.isFinite(n(r.amount))?Math.round(n(r.amount)*100):0),0);
      const hasFilter=Boolean(filterSource||filterScope||q);
      return (docSources.length>1||presentScopes.length>0||rows.length>6)&&<div className="tp-filter-bar" aria-label="Filter BOQ preview">
       {docSources.length>1&&<div className="tp-filter-row">
        <div className="tp-filter-pills">
         <button type="button" className={'tp-filter-pill'+(!filterSource?' is-active':'')} onClick={()=>setFilterSource('')}>All annexures / files <small>({rows.length})</small></button>
         {docSources.map(src=>{
          const pref=src.id+' / ';
          const cnt=rows.filter(r=>r.source?.startsWith(pref)).length;
          const sub=rows.filter(r=>!r.parent&&r.source?.startsWith(pref)).reduce((s,r)=>s+(r.amount&&Number.isFinite(n(r.amount))?Math.round(n(r.amount)*100):0),0);
          return <button type="button" key={src.id} className={'tp-filter-pill'+(filterSource===pref?' is-active':'')} onClick={()=>setFilterSource(filterSource===pref?'':pref)}>
           {src.name.replace(/\.[^.]+$/,'')} <small>({cnt} · {money(sub)})</small>
          </button>;
         })}
        </div>
       </div>}
       <div className="tp-filter-row">
        {presentScopes.length>0&&<div className="tp-filter-pills">
         <button type="button" className={'tp-filter-pill'+(!filterScope?' is-active':'')} onClick={()=>setFilterScope('')}>All scopes</button>
         {presentScopes.map(k=><button type="button" key={k} className={'tp-filter-pill'+(filterScope===k?' is-active':'')} onClick={()=>setFilterScope(filterScope===k?'':k)}>
          {SCOPE_PART_LABELS[k]} <small>({rows.filter(r=>r.scopePart===k).length})</small>
         </button>)}
        </div>}
        <input className="tp-filter-search" aria-label="Search BOQ rows" placeholder="Search point, description, annexure…" value={filterQuery} onChange={e=>setFilterQuery(e.target.value)}/>
       </div>
       {hasFilter&&<div className="tp-filter-summary">
        <span>Showing <b>{matchedRows.length}</b> of {rows.length} rows · Filtered subtotal <b>{money(filteredPaise)}</b></span>
        <button type="button" className="tp-source-link" onClick={()=>{setFilterSource('');setFilterScope('');setFilterQuery('');}}>Clear filters</button>
       </div>}
      </div>;
     })()}
     {!rows.length?<Notice>No priced BOQ rows were found in the uploaded file. Add the priced BOQ schedule via Manage files.</Notice>:
     <div className={sidePage?'tp-compare':undefined}>
      {sidePage&&<aside aria-label="Source comparison">
       <header><strong>{sidePage.name} · Page {sidePage.page} · Point {sidePage.point||'?'}</strong>
        <Button secondary onClick={()=>setSidePage(null)}>Close PDF</Button></header>
       <iframe key={sidePage.url} title="Original tender page" src={sidePage.url+'#page='+sidePage.page+'&view=FitH'}/>
      </aside>}
      <div className="np-table-scroll"><table className="tp-essential-table"><thead><tr>{essentialColumns.map(([k,l])=><th key={k}>{l}</th>)}<th>Details</th></tr></thead><tbody>{rows.map((r,i)=>{
       const errors=[...checks[i],...(review?.rows[i]?.errors||[])];
       const q=filterQuery.trim().toLowerCase();
       if(filterSource&&!r.source?.startsWith(filterSource)||filterScope&&r.scopePart!==filterScope||(q&&!`${r.point||''} ${r.description||''} ${r.annexure||''} ${r.source||''}`.toLowerCase().includes(q)))return null;
       const update=(key,value)=>setR(rows.map((x,j)=>j===i?editDraft(x,key,value):x));
       return <tr key={i}>{essentialColumns.map(([k])=><td key={k}>
        {k==='point'&&<small className="tp-row-no">Row {i+1}</small>}{k==='description'?<textarea rows={2} aria-label={k+' row '+(i+1)} value={r[k]??''} onChange={e=>update(k,e.target.value)}/>:<input aria-label={k+' row '+(i+1)} value={r[k]??''} onChange={e=>update(k,e.target.value)}/>}</td>)}
        <td>
         <small className="tp-row-no">{r.annexure?`${r.annexure} · `:''}{r.source}</small>
         {errors.length>0?<span className="np-warning">{errors.join(' · ')}</span>:review?.rows[i]?.item?<span className="np-good">Reuse {review.rows[i].item.sku}</span>:review?.rows[i]?.create?<span className="np-good">Auto-create {review.rows[i].create?.type}</span>:<span className="np-good">Ready</span>}
         {/page\s+\d+/i.test(r.source)&&<button type="button" className="tp-source-link" onClick={()=>compare(r)}>View PDF page</button>}
         <LineDetails>{()=><>
          {errors.length>0&&<p className="np-warning">{errors.join(' · ')}</p>}
          <Field label="Kind"><select aria-label={'kind row '+(i+1)} value={r.kind} onChange={e=>update('kind',e.target.value)}>{['WORK','PRODUCT','MATERIAL'].map(v=><option key={v}>{v}</option>)}</select></Field>
          {!r.parent&&<Input label="Annexure (optional)" aria-label={'annexure row '+(i+1)} value={r.annexure} placeholder="e.g. Annexure-IV" onChange={v=>update('annexure',v)}/>}
          {!r.parent&&<Field label="Scope part (optional)"><select aria-label={'scope part row '+(i+1)} value={r.scopePart||''} onChange={e=>update('scopePart',e.target.value)}><option value="">Not tagged</option>{Object.entries(SCOPE_PART_LABELS).map(([k,l])=><option key={k} value={k}>{l}</option>)}</select></Field>}
          {!r.parent&&<Field label="Execution mode"><select aria-label={'execution mode row '+(i+1)} value={r.executionMode||'IN_HOUSE'} onChange={e=>update('executionMode',e.target.value)}><option value="IN_HOUSE">In-House (Own raw materials)</option><option value="SUBCONTRACT">Subcontract (Vendor PO)</option><option value="MIXED">Mixed (Own + Vendor PO)</option></select></Field>}
          {columns.filter(([k])=>['sku','hsnSac','gst','parent','source'].includes(k)).map(([k,l])=><Input key={k} label={l} aria-label={k+' row '+(i+1)} value={r[k]} onChange={v=>update(k,v)}/>)}
          {r.roundedRate&&<p>Exact printed amount preserved (effective rate {r.roundedRate})</p>}
          <div className="np-row">
           <Button secondary disabled={rows.length>=1000} onClick={()=>setR(duplicateRowAt(rows,i))}>Duplicate row</Button>
           <Button secondary onClick={()=>setR(rows.filter((_,j)=>i!==j))}>Remove</Button>
          </div>
         </>}</LineDetails>
        </td></tr>;
      })}</tbody></table></div>
     </div>}
     <details className="np-map"><summary>GST rounding settings</summary>
      <Field label="GST rounding basis"><select value={taxMethod} onChange={e=>{const nextM=e.target.value;setTaxMethod(nextM);scheduleReview(rows,nextM);}}><option value="GROUP">Contract total by GST rate</option><option value="LINE">Round each line separately</option><option value="SCHEDULE">Round by source file and GST rate</option></select></Field>
     </details>
    </>}

    {previewTab==='materials'&&<PreviewMaterialPlan
     state={aiMaterialPlan}
     busy={busy}
     onRegenerate={()=>void fetchAiMaterialPlan(rows)}
     onChangeMode={(code,mode)=>setAiMaterialPlan(prev=>({...prev,suggestions:prev.suggestions.map(s=>s.code===code?{...s,executionMode:mode}:s)}))}
     onRemoveMaterial={(code,matIdx)=>setAiMaterialPlan(prev=>({...prev,suggestions:prev.suggestions.map(s=>s.code===code?{...s,materials:(s.materials||[]).filter((_,idx)=>idx!==matIdx)}:s)}))}
    />}

    {previewTab==='terms'&&<>
     <div className="np-head-small">
      <div><h2>Terms &amp; Conditions Filter</h2><p>Commercial, Payment, LD, BG/PBG, Delivery, Warranty, and GST clauses extracted separately from each uploaded PDF.</p></div>
     </div>
     <TermsAndConditionsPanel terms={termsList} sources={inspection.sources||[]} onOpenPage={viewSource}/>
    </>}
   </div>}

   {inspection&&<section className="np-panel tp-final-bar" aria-label="Create project action">
    <div className="tp-final-summary">
     <strong>{header.name||'New Tender Project'}</strong>
     <div className="tp-final-meta">
      {review&&<span>BOQ Subtotal <b>{money(review.total)}</b></span>}
      {review?.taxComplete&&<span>GST <b>{money(review.taxTotal)}</b></span>}
      {review?.taxComplete&&<span>Grand Total <b>{money(review.total+review.taxTotal)}</b></span>}
      <span><b>{rows.length}</b> BOQ lines</span>
      {aiMaterialPlan.status==='loading'?<span className="tp-final-ai">Generating AI raw materials…</span>:aiMaterialCount>0?<span className="tp-final-ai"><b>{aiMaterialCount}</b> AI raw materials included</span>:null}
      {termsList.length>0&&<span><b>{termsList.length}</b> T&amp;C clauses saved</span>}
     </div>
     {review&&(review.newCount>0||review.newUoms?.length>0||review.newTaxes?.length>0)&&<small>
      Auto-creates {[
       review.newCount>0&&review.newCount+' BOQ item master'+(review.newCount===1?'':'s'),
       review.newUoms?.length&&review.newUoms.length+' UOM'+(review.newUoms.length===1?'':'s'),
       review.newTaxes?.length&&review.newTaxes.length+' GST rate'+(review.newTaxes.length===1?'':'s'),
      ].filter(Boolean).join(', ')} on creation.
     </small>}
     {error&&<Notice error>{error}</Notice>}
     {blocked>0&&<Notice error>{blocked} BOQ {blocked===1?'row needs':'rows need'} attention. Click Auto-fix rows or edit the highlighted line.</Notice>}
    </div>
    <div className="flex flex-wrap items-center gap-2">
     {blocked>0&&<Button secondary disabled={busy||reviewBusy} onClick={()=>{
      const coverageNames=(inspection.coverage||[]).map(c=>c.name);
      const {rows:fixed}=autoPrepareDraftRows(rows,{autoResolveDuplicatePoints,renumberDuplicatePoints,defaultSource:coverageNames[0]||'',coverageNames});
      setRows(fixed);setError('');void checkMasters(fixed,inspection.sourceHash,taxMethod);
     }}><Sparkles size={16}/> Auto-fix rows</Button>}
     {!review&&!reviewBusy&&!blocked&&rows.length>0?<Button disabled={busy} onClick={()=>{
      const prepared=prepareRates(rows);
      void checkMasters(prepared,inspection.sourceHash,taxMethod);
     }}><CheckCircle2 size={18}/> Retry verification</Button>:<Button disabled={!canCreate} onClick={create}>
      <CheckCircle2 size={18}/>
      {reviewBusy?'Verifying totals…':busy?'Creating project…':blocked>0?'Fix highlighted rows':'Create project'}
     </Button>}
    </div>
   </section>}
  </fieldset>
  {!inspection&&error&&<Notice error>{error}</Notice>}
  {busy&&progress===null&&!inspection&&<p role="status">Processing…</p>}
 </div>;
}

const docKinds=['ANNEXURE','AWARD','FREE_SUPPLY','PO','BG','AGREEMENT','GTP','DRAWING','TESTING','COMMISSIONING','COMPLETION_CERTIFICATE','EXPENSE_EVIDENCE','PAYMENT_EVIDENCE'];
const docFilters=[
  ['ALL','All documents',()=>true],
  ['ANNEXURES','Annexures & Tender PDFs',d=>['ANNEXURE','TENDER_SOURCE','FREE_SUPPLY'].includes(d.kind)],
  ['CONTRACT','Award, PO, BG & Agreement',d=>['AWARD','PO','BG','AGREEMENT'].includes(d.kind)],
  ['TECH','GTP & Drawings',d=>['GTP','DRAWING'].includes(d.kind)],
  ['TESTING','Testing & Completion',d=>['TESTING','COMMISSIONING','COMPLETION_CERTIFICATE'].includes(d.kind)],
  ['EVIDENCE','Expense & Payment Evidence',d=>['EXPENSE_EVIDENCE','PAYMENT_EVIDENCE'].includes(d.kind)],
];
function Documents({id,docs,canManage,canOperate=false,closed,run}){const {can}=useAuth();const canWrite=can('projects.update')||can('projects.create');const canDraft=canManage||canOperate;const [kind,setKind]=useState(canDraft?'ANNEXURE':'EXPENSE_EVIDENCE'),[docFilter,setDocFilter]=useState('ALL'),[docSearch,setDocSearch]=useState(''),[file,setFile]=useState(null),[d,setD]=useState({}),[error,setError]=useState(''),[busy,setBusy]=useState(false);const change=(k,v)=>setD(x=>({...x,[k]:v}));async function send(){setBusy(true);setError('');try{const fd=new FormData();fd.append('file',file);fd.append('payload',JSON.stringify({...d,kind}));await upload('/projects/'+id+'/documents',fd,undefined,{silent:true});setFile(null);setD({});await run();}catch(e){setError(err(e));}finally{setBusy(false);}}
 const activeFilter=docFilters.find(([k])=>k===docFilter)||docFilters[0];
 const q=docSearch.trim().toLowerCase();
 const visibleDocs=(docs||[]).filter(doc=>activeFilter[2](doc)&&(!q||`${doc.name||''} ${doc.kind||''} ${doc.documentKey||''} ${doc.clientReference||''}`.toLowerCase().includes(q)));
 return <div className="np-panel"><h2>Contract, annexure and technical documents</h2><p>Upload additional Annexure PDFs, Awards, POs, Bank Guarantees (ABG/PBG), Agreements, GTPs, Drawings, and payment evidence. Every original revision stays versioned, searchable, and auto-organises into Finance Portal folders.</p>
 {!closed&&canWrite&&<div className="np-fields"><Field label="Document type"><select value={kind} onChange={e=>setKind(e.target.value)}>{docKinds.filter(k=>canDraft||k.endsWith('_EVIDENCE')).map(k=><option key={k} value={k}>{display(k)}</option>)}</select></Field><Field label="File"><input type="file" accept=".pdf,.xlsx,.xls,.csv,.png,.jpg,.jpeg" onChange={e=>setFile(e.target.files[0])}/></Field><Input label="Annexure / document identity (e.g. Annexure-I, Annexure-III)" value={d.clientReference} onChange={v=>change('clientReference',v)}/>{kind==='BG'&&[['bgNumber','BG no.'],['bank','Bank'],['bgValue','BG value (INR)'],['validityDate','Validity date','date']].map(([k,l,t])=><Input key={k} label={l} type={t} value={d[k]} onChange={v=>change(k,v)}/>)}<Button disabled={!file||busy} onClick={send}>Upload revision</Button></div>}
 {error&&<Notice error>{error}</Notice>}
 {(docs||[]).length>0&&<div className="tp-filter-bar" aria-label="Filter project documents">
  <div className="tp-filter-row">
   <div className="tp-filter-pills">
    {docFilters.map(([key,label,fn])=>{
      const cnt=(docs||[]).filter(fn).length;
      if(key!=='ALL'&&!cnt)return null;
      return <button type="button" key={key} className={'tp-filter-pill'+(docFilter===key?' is-active':'')} onClick={()=>setDocFilter(key)}>{label} <small>({cnt})</small></button>;
    })}
   </div>
   <input className="tp-filter-search" aria-label="Search documents" placeholder="Search annexure or file name…" value={docSearch} onChange={e=>setDocSearch(e.target.value)}/>
  </div>
 </div>}
 <div className="np-docs">{visibleDocs.map(d=><div className="np-doc" key={d._id}><div className="np-icon"><FileText size={19}/></div><div><strong>{display(d.kind)} · {d.documentKey&&d.documentKey!=="DEFAULT"?d.documentKey+" · ":""}Rev {d.revision}</strong><p>{d.name}</p>{d.kind==='BG'&&<small>{d.bank} · {money(d.bgValue)} · expiry {date(d.validityDate)}</small>}</div><Status status={d.status}/><Button secondary onClick={()=>download('/projects/'+id+'/documents/'+d._id+'/download',d.name).catch(e=>setError(err(e)))}><Download size={16}/></Button>{!closed&&canDraft&&canWrite&&['DRAFT','REVISE'].includes(d.status)&&<Button secondary onClick={()=>run('/documents/'+d._id+'/submit',{})}>Submit</Button>}{!closed&&can('projects.approve')&&d.status==='SUBMITTED'&&<><Button onClick={()=>run('/documents/'+d._id+'/decision',{action:'APPROVE'})}>Approve</Button><Button secondary onClick={()=>run('/documents/'+d._id+'/decision',{action:'REVISE'})}>Revise</Button></>}</div>)}</div>{!visibleDocs.length&&(docs||[]).length>0&&<p style={{color:'var(--np-muted)'}}>No documents match this filter.</p>}</div>;
}
const actionLabels={HEADER:'Update contract award details',VIEWER:'Assign or remove client viewer',STATUS:'Advance project stage',ASSIGN:'Assign BOQ supervisor / point lead',BUDGET:'Set point cost budget',EXECUTION_MODE:'Set line execution mode (In-House / Subcontract)',POLICY:'Approval policy',MATERIAL_PLAN:'Request material takeoff',EXCESS:'Request excess approval',ISSUE:'Issue material (MIS)',EXECUTION:'Record executed quantity',EXPENSE:'Record project expense',PAYMENT:'Record money flow',RA_BILL:'Prepare RA / final bill',REVISION:'Request BOQ revision',CLOSE:'Request final closure'};
function ActionForm({p,docs,canManage,canOperate=false,canAdminProject,run,busy}){
 const {can}=useAuth();const canWrite=can('projects.update')||can('projects.create');const canDraft=canManage||canOperate;const [a,setA]=useState(''),[f,setF]=useState({}),[lines,setLines]=useState({}),[requestKey,setRequestKey]=useState(()=>crypto.randomUUID());const pt=p.points.find(x=>x._id===f.point);const set=(k,v)=>setF(x=>({...x,[k]:v}));const choose=v=>{setA(v);setF(v==='POLICY'?{...p.approvalMatrix,expenseLimit:(p.approvalMatrix?.expenseLimit||0)/100}:v==='HEADER'?{awardNo:p.awardNo||'',poNo:p.poNo||'',awardDate:p.awardDate?String(p.awardDate).slice(0,10):'',completionDate:p.completionDate?String(p.completionDate).slice(0,10):'',awardValue:Number.isSafeInteger(p.awardValue)?(p.awardValue/100).toFixed(2):'',awardTaxBasis:p.awardTaxBasis||'UNSPECIFIED'}:v==='EXECUTION_MODE'?{executionMode:'SUBCONTRACT'}:{});setLines({});setRequestKey(crypto.randomUUID());};
 const enabled=Object.keys(actionLabels).filter(k=>k!=='HEADER'||canAdminProject).filter(k=>k==='POLICY'?can('projects.approve')&&can('admin.update'):k==='ISSUE'?can('projects.post')&&can('inventory.post'):k==='PAYMENT'?can('projects.post')&&can('accounts.post'):canWrite&&(k==='RA_BILL'?canDraft:(!['HEADER','VIEWER','STATUS','ASSIGN','BUDGET','EXECUTION_MODE','REVISION','CLOSE'].includes(k)||canManage)));
 const missing=pendingDocuments(p.status,docs);
 const needsPoint=['ASSIGN','BUDGET','EXECUTION_MODE','MATERIAL_PLAN','EXCESS','ISSUE','EXECUTION','EXPENSE'].includes(a);
 const selectedMaterial=a==='ISSUE'?pt?.materials?.find(m=>String(m.item)===f.item):null;
 const limit=a==='EXECUTION'&&pt?Math.max(pt.quantity,pt.executedLimit||0)-pt.executed:
   selectedMaterial?Math.max(selectedMaterial.planned,selectedMaterial.approvedLimit||0)-selectedMaterial.issued:null;
 const over=limit!==null&&Number(String(f.quantity||'').replace(/,/g,''))>Number(limit.toFixed(6));
 const requestExcess=over&&canWrite&&(canDraft||a==='EXECUTION');
 const evidenceKind=a==='PAYMENT'?'PAYMENT_EVIDENCE':'EXPENSE_EVIDENCE';
 async function submit(e){e.preventDefault();const data={...f,action:requestExcess?'EXCESS':a,requestKey};if(a==='RA_BILL')data.lines=Object.entries(lines).filter(([,v])=>v.quantity).map(([point,v])=>({point,quantity:v.quantity}));if(a==='REVISION')data.changes=Object.entries(lines).filter(([,v])=>v.quantity!==undefined||v.rate!==undefined).map(([point,v])=>{const old=p.points.find(x=>x._id===point);return {point,quantity:v.quantity??old.quantity,rate:v.rate??old.rate}});if(a==='POLICY')data.approvers=f.approvers||[];if(await run('/actions',data)){setA('');setF({});setLines({});setRequestKey(crypto.randomUUID());}}
 return <div className="np-panel"><h2>Project actions</h2><form onSubmit={submit}><Field label="Action"><select value={a} onChange={e=>choose(e.target.value)}><option value="">Select an action…</option>{enabled.map(k=><option key={k} value={k}>{actionLabels[k]}</option>)}</select></Field>
 {a&&<div className="np-fields">{needsPoint&&<Field label="BOQ point"><select required value={f.point||''} onChange={e=>{const chosen=p.points.find(x=>x._id===e.target.value);setF(x=>({...x,point:e.target.value,item:'',...(a==='EXECUTION_MODE'&&chosen?{executionMode:chosen.executionMode||'IN_HOUSE',preferredVendor:chosen.preferredVendor||'',subcontractBudget:chosen.subcontractBudget?(chosen.subcontractBudget/100).toFixed(2):''}:{})}));}}><option value="">Choose point…</option>{p.points.map(x=><option key={x._id} value={x._id}>{x.code} · {x.description.slice(0,100)}</option>)}</select></Field>}
 {a==='HEADER'&&<>{[['awardNo','Award no.'],['poNo','PO no.'],['awardValue','Award / PO contract value (INR, optional)'],['awardDate','Award date','date'],['completionDate','Completion date','date']].map(([k,l,t])=><Input key={k} label={l} type={t} value={f[k]} onChange={v=>set(k,v)}/>)}<Field label="Award / PO GST basis"><select value={f.awardTaxBasis||'UNSPECIFIED'} onChange={e=>set('awardTaxBasis',e.target.value)}><option value="UNSPECIFIED">Unspecified</option><option value="INCL_GST">Including GST</option><option value="EXCL_GST">Excluding GST</option></select></Field><Lookup kind="salesOrders" label="Verified sales order" value={f.salesOrder} onChange={v=>set('salesOrder',v)}/></>}
 {a==='VIEWER'&&<><Lookup kind="users" label="National viewer" value={f.viewer} onChange={v=>set('viewer',v)}/><label className="np-check"><input type="checkbox" checked={!!f.remove} onChange={e=>set('remove',e.target.checked)}/> Remove viewer access</label></>}
 {a==='STATUS'&&<Field label="Next stage"><select required value={f.target||''} onChange={e=>set('target',e.target.value)}><option value="">Select…</option>{statuses.slice(statuses.indexOf(p.status)+1,statuses.indexOf(p.status)+2).filter(s=>s!=='CLOSED').map(s=><option key={s} value={s}>{display(s)}</option>)}</select></Field>}
 {a==='ASSIGN'&&<Lookup kind="users" label="National employee" value={f.manager} onChange={v=>set('manager',v)}/>}
 {a==='BUDGET'&&<Input label="Cost budget (INR)" value={f.amount} onChange={v=>set('amount',v)} required/>}
 {a==='EXECUTION_MODE'&&<><Field label="Execution mode"><select required value={f.executionMode||'IN_HOUSE'} onChange={e=>set('executionMode',e.target.value)}><option value="IN_HOUSE">In-House (Own raw materials & labour)</option><option value="SUBCONTRACT">Subcontract (Give on PO to vendor)</option><option value="MIXED">Mixed (Own material + vendor PO)</option></select></Field><Input label="Preferred vendor / subcontractor (optional)" value={f.preferredVendor} onChange={v=>set('preferredVendor',v)}/><Input label="Target subcontract budget INR (optional)" value={f.subcontractBudget} onChange={v=>set('subcontractBudget',v)}/></>}
 {a==='POLICY'&&<>
 {Object.entries({revisionApprover:'BOQ revision',excessApprover:'Excess quantity',expenseApprover:'Expense',finalApprover:'Final bill'}).map(([key,label])=>
 <Lookup key={key} kind="users" label={label+' approver (optional)'} value={f[key]} onChange={v=>set(key,v)}/>)}
 <p>Leave a decision blank to use the general approvers. Each approver needs project approval permission. Requesters cannot approve their own requests.</p><Input label="Expense amount requiring approval above (INR)" value={f.expenseLimit} onChange={v=>set('expenseLimit',v)} required/><Lookup kind="users" label="Authorized approver (optional)" value={f.approver} onChange={v=>setF(x=>({...x,approver:v,approvers:[...new Set([...(x.approvers||[]),v].filter(Boolean))]}))}/><div>{(f.approvers||[]).map(v=><Button key={v} secondary onClick={()=>setF(x=>({...x,approvers:x.approvers.filter(i=>i!==v),approver:""}))}>Remove {v.slice(-6)}</Button>)}</div><p>Approval permissions and independent approver checks apply to every project. Empty list permits any holder of project approval permission.</p></>}
 {a==='MATERIAL_PLAN'&&<Lookup kind="items" label="National stock item" value={f.item} onChange={v=>set('item',v)}/>}
 {['EXCESS','ISSUE'].includes(a)&&<Field label={a==='ISSUE'?'Approved material':'Excess against'}><select value={f.item||''} onChange={e=>set('item',e.target.value)} required={a==='ISSUE'}><option value="">{a==='EXCESS'?'Execution quantity':'Choose material…'}</option>{(pt?.materials||[]).map(m=><option key={m.item} value={m.item}>{m.sku} · {m.name} · {qty(m.issued)} / {qty(Math.max(m.planned,m.approvedLimit))} {m.uom}</option>)}</select></Field>}
 {a==='ISSUE'&&<Lookup kind="warehouses" label="National warehouse" value={f.warehouse} onChange={v=>set('warehouse',v)}/>}
 {['MATERIAL_PLAN','EXCESS','ISSUE','EXECUTION'].includes(a)&&<Input label="Additional quantity" value={f.quantity} onChange={v=>set('quantity',v)} required/>}
 {over&&<Notice>{'Remaining approved quantity '+qty(limit)+'. '+(requestExcess?'Submitting requests excess approval only. Record the issue or execution after approval.':'Ask the point manager to request excess approval. No stock or execution will be posted.')}</Notice>}
 {(requestExcess||['CLOSE','MATERIAL_PLAN','EXCESS','REVISION'].includes(a))&&<Input label="Reason / evidence basis" value={f.reason} onChange={v=>set('reason',v)} required/>}
 {a==='EXECUTION'&&<><Input label="Measurement reference" value={f.reference} onChange={v=>set('reference',v)}/><Input label="Execution date" type="date" value={f.date} onChange={v=>set('date',v)}/></>}
 {a==='EXPENSE'&&<><Field label="Expense source"><select value={f.source||'MANUAL'} onChange={e=>setF(x=>({...x,source:e.target.value,vendorBill:'',expenseId:''}))}><option value="MANUAL">Manual project cost</option>{can('accounts.read')&&<><option value="VENDOR">Posted ERP vendor bill</option><option value="FINANCE">Posted ERP expense</option></>}</select></Field><Input label="Category" value={f.category} onChange={v=>set('category',v)} required/><Input label="Description" value={f.description} onChange={v=>set('description',v)} required/>{f.source==='VENDOR'?<><Lookup kind="vendorBills" label="Posted vendor bill" value={f.vendorBill} onChange={v=>set('vendorBill',v)}/><label className="np-check"><input type="checkbox" checked={!!f.stockProcurement} onChange={e=>set('stockProcurement',e.target.checked)}/> Stock procurement (cash flow only; stock issue supplies actual cost).</label></>:f.source==='FINANCE'?<Lookup kind="expenses" label="Posted finance expense" value={f.expenseId} onChange={v=>set('expenseId',v)}/>:<><Input label="Amount INR" value={f.amount} onChange={v=>set('amount',v)} required/><Input label="Vendor / payee" value={f.vendor} onChange={v=>set('vendor',v)}/><Input label="Invoice / expense reference" value={f.reference} onChange={v=>set('reference',v)} required/></>}</>}
 {a==='PAYMENT'&&<><Field label="Direction"><select required value={f.direction||''} onChange={e=>set('direction',e.target.value)}><option value="">Choose…</option><option value="IN">Client receipt</option><option value="OUT">Vendor / expense payment</option></select></Field>{f.direction==='OUT'&&<Input label="Approved manual expense record ID (from Activity)" value={f.expense} onChange={v=>set('expense',v)} required/>}<Input label="Payment amount INR" value={f.amount} onChange={v=>set('amount',v)} required/><Input label="Bank / payment reference" value={f.reference} onChange={v=>set('reference',v)} required/><p>Tracks cash evidence only; does not post a finance journal.</p></>}
 {['EXPENSE','PAYMENT'].includes(a)&&<><Field label="Evidence (upload in Documents first)"><select required value={f.evidence||''} onChange={e=>set('evidence',e.target.value)}><option value="">Choose evidence…</option>{docs.filter(d=>d.kind===evidenceKind).map(d=><option key={d._id} value={d._id}>{d.name}</option>)}</select></Field><Input label="Date" type="date" value={f.date} onChange={v=>set('date',v)}/></>}
 {a==='RA_BILL'&&<><Field label="Discount type"><select value={f.discountKind||'FLAT'} onChange={e=>set('discountKind',e.target.value)}><option value="FLAT">Flat INR</option><option value="PERCENT">Percentage</option></select></Field><Input label="Discount" value={f.discountValue??'0'} onChange={v=>set('discountValue',v)}/><Input label="Bill date" type="date" value={f.date} onChange={v=>set('date',v)}/><label className="np-check"><input type="checkbox" checked={!!f.final} onChange={e=>set('final',e.target.checked)}/> Final bill</label></>}
 </div>}
 {['RA_BILL','REVISION'].includes(a)&&<div className="np-table-scroll"><table><thead><tr><th>Point</th><th>BOQ qty</th><th>Executed</th><th>Billed</th><th>Rate · INR</th><th>Actual cost</th><th>{a==='RA_BILL'?'This bill qty':'Revised quantity'}</th>{a==='REVISION'&&<th>Revised rate INR</th>}</tr></thead><tbody>{p.points.map(x=><tr key={x._id}><td>{x.code} · {x.description.slice(0,90)}</td><td>{qty(x.quantity)}</td><td>{qty(x.executed)}</td><td>{qty(x.billed)}</td><td>{money(x.rate*100)}</td><td>{money(x.expenses+x.materialCost)}</td><td><input aria-label={'Quantity '+x.code} value={lines[x._id]?.quantity??''} placeholder={a==='RA_BILL'?String(x.executed-x.billed):String(x.quantity)} onChange={e=>setLines(v=>({...v,[x._id]:{...v[x._id],quantity:e.target.value}}))}/></td>{a==='REVISION'&&<td><input aria-label={'Rate '+x.code} value={lines[x._id]?.rate??''} placeholder={String(x.rate)} onChange={e=>setLines(v=>({...v,[x._id]:{...v[x._id],rate:e.target.value}}))}/></td>}</tr>)}</tbody></table></div>}
 {a==='STATUS'&&missing.length>0&&<Notice>Approve the latest {missing.map(display).join(', ')} documents before advancing.</Notice>}
 {a&&<Button type="submit" disabled={busy||(over&&!requestExcess)||(a==='STATUS'&&missing.length>0)}>{requestExcess?'Request excess approval':'Submit '+actionLabels[a].toLowerCase()}</Button>}</form></div>;
}

function AccountingHandoff({event,project,run,busy}){
 const {can}=useAuth(),[mode,setMode]=useState(event.kind==='RA_BILL'?'invoice':'journal'),[form,setForm]=useState({confirmed:false});
 const set=(k,v)=>setForm(x=>({...x,[k]:v, ...(k==='confirmed'?{}:{confirmed:false})}));
 if(!['RA_BILL','PAYMENT'].includes(event.kind)||event.status!=='POSTED'||!can('accounts.read'))return null;
 if(event.accountingRef)return <div className="np-notice"><span>Accounts: {event.accountingKind==='SalesInvoice'?'statutory invoice':'journal'} · {event.accounting?.number||event.accountingRef} · {event.accounting?.status||'Verify in Accounts'}{event.accounting?.issue?' · '+event.accounting.issue:''}</span><Link to={event.accountingKind==='SalesInvoice'?'/accounts/sales-invoices':'/accounts/journals'}>Open Accounts</Link></div>;
 if(!can('accounts.create')||!can('projects.post'))return null;
 return <details><summary>Accounts handoff</summary>
 {event.kind==='RA_BILL'?<><p>Reconcile a posted invoice exactly matching this approved pre-tax RA value. Tax invoicing follows Accounts, not the project register.</p>{project.salesOrder?<Lookup kind="invoices" label="Posted invoice" value={form.invoice} onChange={v=>set('invoice',v)}/>:<Notice>Link the verified sales order to this project first. No statutory invoice will be fabricated.</Notice>}<Link to="/accounts/sales-invoices">Open sales invoices</Link></>:<><p>Reconcile the existing cash journal, or create a balanced draft for Accounts review. No ledger is posted by this action.</p><Field label="Accounting action"><select value={mode} onChange={e=>{setMode(e.target.value);setForm({confirmed:false});}}><option value="journal">Link posted journal</option><option value="draft">Prepare draft journal</option></select></Field>{mode==='journal'?<Lookup kind="journals" label="Posted journal" value={form.journal} onChange={v=>set('journal',v)}/>:<><Lookup kind="accounts" label="Cash / bank ledger" value={form.cashAccount} onChange={v=>set('cashAccount',v)}/><Lookup kind="accounts" label="Counterpart ledger" value={form.counterAccount} onChange={v=>set('counterAccount',v)}/></>}<Link to="/accounts/journals">Open journals</Link></>}
 <label className="np-check"><input type="checkbox" checked={form.confirmed} onChange={e=>set('confirmed',e.target.checked)}/> I verified the reference, amount, and accounting classification and checked for duplicate postings.</label>
 <Button disabled={busy||!form.confirmed||(mode==='invoice'?!form.invoice:mode==='journal'?!form.journal:!form.cashAccount||!form.counterAccount)} onClick={()=>run('/events/'+event._id+'/accounting',form)}>{mode==='draft'?'Create accounting draft':'Reconcile accounting record'}</Button></details>;
}

function ProjectProfitPanel({id,fin,docs,sourceName,closed,canCreatePo}){
 const [profitAnnex,setProfitAnnex]=useState('');
 const [profitScope,setProfitScope]=useState('');
 const [profitQ,setProfitQ]=useState('');
 const allPts=useMemo(()=>fin?.pointFinancials||[],[fin]);
 const annexGroups=useMemo(()=>buildAnnexureSummary(allPts,docs,sourceName),[allPts,docs,sourceName]);
 const presentScopes=useMemo(()=>Object.keys(SCOPE_PART_LABELS).filter(k=>allPts.some(pt=>pt.scopePart===k)),[allPts]);
 const filteredPts=useMemo(()=>{
  const q=profitQ.trim().toLowerCase();
  return allPts.filter(pt=>{
   if(profitAnnex&&resolvePointAnnexure(pt,docs,sourceName).key!==profitAnnex)return false;
   if(profitScope&&pt.scopePart!==profitScope)return false;
   const vendorText=(pt.vendorSplits||[]).map(v=>`${v.supplierName||''} ${v.poNumber||''}`).join(' ');
   if(q&&!`${pt.code||''} ${pt.description||''} ${pt.annexure||''} ${pt.preferredVendor||''} ${vendorText}`.toLowerCase().includes(q))return false;
   return true;
  });
 },[allPts,docs,sourceName,profitAnnex,profitScope,profitQ]);
 if(!fin)return null;
 const base=Math.max(1,fin.boqBasic,fin.actualCost+fin.poOpenCommitment);
 const pct=v=>Math.max(0,Math.min(100,(v/base)*100)).toFixed(1)+'%';
 const manualExp=fin.manualExpenses??fin.expenses??0;
 const purchaseExp=fin.completedPurchaseExpense||0;
 const marginSeg=Math.max(0,fin.boqBasic-fin.materialCost-manualExp-purchaseExp-fin.poOpenCommitment);
 const hasFilter=Boolean(profitAnnex||profitScope||profitQ.trim());
 const filtBoq=filteredPts.reduce((s,pt)=>s+(pt.boqValue||0),0);
 const filtExec=filteredPts.reduce((s,pt)=>s+(pt.executedValue||0),0);
 const filtCost=filteredPts.reduce((s,pt)=>s+(pt.actualCost||0),0);
 const filtPo=filteredPts.reduce((s,pt)=>s+(pt.poCommitted||0),0);
 return <div className="np-panel">
  <div className="np-head-small">
   <div>
    <h2><TrendingUp size={20}/> Project profitability & cost control</h2>
    <p>Live margin across self-executed raw materials, direct site expenses, and completed vendor purchases (POs received / billed).</p>
   </div>
   <div className="np-row" style={{gap:8}}>
    <span className="np-status np-in_house">{fin.modeCounts?.IN_HOUSE||0} In-House</span>
    <span className="np-status np-subcontract">{fin.modeCounts?.SUBCONTRACT||0} Subcontract</span>
    <span className="np-status np-mixed">{fin.modeCounts?.MIXED||0} Mixed</span>
   </div>
  </div>
  <div className="np-metrics">
   <Metric label="BOQ Basic Value" value={money(fin.boqBasic)} detail={fin.awardValue?`Award / PO ${money(fin.awardValue)}`:'Contract BOQ'}/>
   <Metric label="Work Done (Executed)" value={money(fin.executedValue)} detail={`Billed ${money(fin.netBilled)} · Unbilled ${money(fin.unbilledExecutedValue||0)}`}/>
   <Metric label="Total Actual Project Cost" value={money(fin.actualCost)} detail={`Materials ${money(fin.materialCost)} + Direct Exp ${money(manualExp)}${purchaseExp>0?` + Completed POs ${money(purchaseExp)}`:''}`}/>
   <Metric label="Completed Purchases (Expense)" value={money(fin.poCompletedTotal||0)} detail={`${fin.completedPurchaseCount||0} completed/billed PO(s) · Open POs ${money(fin.poOpenCommitment)}`}/>
   <Metric label="Active Vendor POs (Excl. GST)" value={money(fin.poCommittedTotal)} detail={`Service ${money(fin.poServiceTotal)} · Material ${money(fin.poMaterialTotal)} · Paid ${money(fin.totalPoPaidPaise||0)}`}/>
   <Metric label="Gross Profit on Net Billed" value={money(fin.grossProfitOnBilled)} detail={fin.grossMarginPct!==null?`Margin ${fin.grossMarginPct}% on ${money(fin.netBilled)} billed`:'No RA bills approved yet'}/>
   <Metric label="Projected Margin on BOQ" value={money(fin.projectedProfitOnBoq)} detail={fin.projectedMarginPct!==null?`${fin.projectedMarginPct}% after actual + open POs`:'—'}/>
   <Metric label="Net Cash Position" value={money(fin.netCashPosition)} detail={`In ${money(fin.cashIn)} · Out ${money(fin.cashOut)}`}/>
  </div>
  <div>
   <small style={{color:'var(--np-muted)',display:'block',marginBottom:6}}>Contract value composition (BOQ basic)</small>
   <div className="np-cost-bar" aria-label="Contract cost breakdown">
    {fin.materialCost>0&&<div className="np-cost-seg-mat" style={{width:pct(fin.materialCost)}} title={'Materials issued '+money(fin.materialCost)}/>}
    {manualExp>0&&<div className="np-cost-seg-exp" style={{width:pct(manualExp)}} title={'Direct project expenses '+money(manualExp)}/>}
    {purchaseExp>0&&<div className="np-cost-seg-purchase" style={{width:pct(purchaseExp)}} title={'Completed PO purchases '+money(purchaseExp)}/>}
    {fin.poOpenCommitment>0&&<div className="np-cost-seg-po" style={{width:pct(fin.poOpenCommitment)}} title={'Open PO commitment '+money(fin.poOpenCommitment)}/>}
    {marginSeg>0&&<div className="np-cost-seg-margin" style={{width:pct(marginSeg)}} title={'Projected remaining margin '+money(marginSeg)}/>}
   </div>
   <div className="np-legend" style={{marginTop:8}}>
    <span><i className="np-dot np-cost-seg-mat"/> Materials issued ({money(fin.materialCost)})</span>
    <span><i className="np-dot np-cost-seg-exp"/> Direct expenses ({money(manualExp)})</span>
    <span><i className="np-dot np-cost-seg-purchase"/> Completed purchases ({money(purchaseExp)})</span>
    <span><i className="np-dot np-cost-seg-po"/> Open PO commitments ({money(fin.poOpenCommitment)})</span>
    <span><i className="np-dot np-cost-seg-margin"/> Remaining / Margin ({money(marginSeg)})</span>
   </div>
  </div>
  {fin.completedPurchases?.length>0&&<div style={{marginTop:16,marginBottom:16}}>
   <h3 style={{marginBottom:6}}>Completed purchases flowing into project expense ({fin.completedPurchases.length})</h3>
   <p style={{color:'var(--np-muted)',fontSize:13,marginTop:0}}>Purchase orders with completed GRN receipts or posted vendor bills automatically count in project expenses and profit (deduplicated against manually booked bills and Store MIS issues).</p>
   <div className="np-table-scroll">
    <table>
     <thead><tr><th>Purchase Order</th><th>Supplier</th><th>Type</th><th>BOQ Points</th><th>Receipt / Billing</th><th>PO Basic</th><th>Completed Expense</th><th>Paid</th></tr></thead>
     <tbody>{fin.completedPurchases.map(cp=><tr key={cp.poId}>
      <td><Link to={`/purchase/orders/${cp.poId}`}><strong>{cp.poNumber}</strong></Link>{cp.fromRequisition&&<small className="tp-row-no">From BOQ Requisition</small>}</td>
      <td>{cp.supplierName}</td>
      <td><span className="np-status">{cp.poType}</span></td>
      <td>{cp.pointCodes?.length?cp.pointCodes.map(c=><span key={c} className="tp-annex-badge" style={{marginRight:4}}>BOQ {c}</span>):'Project-wide'}</td>
      <td>{display(cp.receiptStatus)} · {display(cp.billingStatus)}</td>
      <td>{money(cp.poBasicPaise)}</td>
      <td><strong>{money(cp.recognizedPaise)}</strong><small className="tp-row-no">{cp.unrecordedExpensePaise>0?'Auto-counted in Project Expense':'Booked in Expense Ledger'}</small></td>
      <td>{cp.paidPaise>0?money(cp.paidPaise):'—'}</td>
     </tr>)}</tbody>
    </table>
   </div>
  </div>}
  <h3>Line-by-line profitability & multi-vendor PO splits</h3>
  {(annexGroups.length>1||presentScopes.length>0||allPts.length>10)&&<div className="tp-filter-bar" aria-label="Filter profitability by annexure">
   {annexGroups.length>1&&<div className="tp-filter-row">
    <div className="tp-filter-pills">
     <button type="button" className={'tp-filter-pill'+(!profitAnnex?' is-active':'')} onClick={()=>setProfitAnnex('')}>All annexures <small>({allPts.length})</small></button>
     {annexGroups.map(g=><button type="button" key={g.key} className={'tp-filter-pill'+(profitAnnex===g.key?' is-active':'')} onClick={()=>setProfitAnnex(profitAnnex===g.key?'':g.key)}>
      {g.label} <small>({g.count} · {money(g.boqBasicPaise)})</small>
     </button>)}
    </div>
   </div>}
   <div className="tp-filter-row">
    {presentScopes.length>0&&<div className="tp-filter-pills">
     <button type="button" className={'tp-filter-pill'+(!profitScope?' is-active':'')} onClick={()=>setProfitScope('')}>All scopes</button>
     {presentScopes.map(k=><button type="button" key={k} className={'tp-filter-pill'+(profitScope===k?' is-active':'')} onClick={()=>setProfitScope(profitScope===k?'':k)}>
      {SCOPE_PART_LABELS[k]} <small>({allPts.filter(pt=>pt.scopePart===k).length})</small>
     </button>)}
    </div>}
    <input className="tp-filter-search" aria-label="Search profitability points" placeholder="Search point, description, vendor, PO…" value={profitQ} onChange={e=>setProfitQ(e.target.value)}/>
   </div>
   {hasFilter&&<div className="tp-filter-summary">
    <span>Filtered ({filteredPts.length} of {allPts.length}): BOQ <b>{money(filtBoq)}</b> · Executed <b>{money(filtExec)}</b> · Cost <b>{money(filtCost)}</b> · Vendor POs <b>{money(filtPo)}</b></span>
    <button type="button" className="tp-source-link" onClick={()=>{setProfitAnnex('');setProfitScope('');setProfitQ('');}}>Clear filters</button>
   </div>}
  </div>}
  <div className="np-table-scroll">
   <table>
    <thead><tr><th>BOQ Point</th><th>Execution Mode</th><th>BOQ Value</th><th>Executed / Billed</th><th>Actual Cost</th><th>Vendor PO Splits</th><th>Profit on Executed</th><th>Margin</th>{!closed&&canCreatePo&&<th>Procurement</th>}</tr></thead>
    <tbody>{filteredPts.map(pt=>{const ax=resolvePointAnnexure(pt,docs,sourceName);return <tr key={pt.pointId}>
     <td><div className="np-row" style={{justifyContent:'flex-start',gap:6}}><strong>{pt.code}</strong>{annexGroups.length>1&&<span className="tp-annex-badge">{ax.label}</span>}{pt.scopePart&&<span className={'tp-scope-badge tp-scope-'+pt.scopePart.toLowerCase()}>{SCOPE_PART_LABELS[pt.scopePart]||pt.scopePart}</span>}</div><p>{pt.description.slice(0,110)}</p>{pt.preferredVendor&&<small>Vendor: {pt.preferredVendor}</small>}</td>
     <td><span className={'np-status np-'+String(pt.executionMode).toLowerCase()}>{modeLabel(pt.executionMode)}</span></td>
     <td>{money(pt.boqValue)}</td>
     <td>{money(pt.executedValue)}<small className="tp-row-no">Billed {money(pt.billedValue||0)}{pt.unbilledExecutedValue>0?` · Ready ${money(pt.unbilledExecutedValue)}`:''}</small></td>
     <td>{money(pt.actualCost)}<small className="tp-row-no">Mat {money(pt.materialCost)} · Exp {money(pt.manualExpenses??pt.expenses)}{pt.completedPurchaseExpense>0?` · PO Done ${money(pt.completedPurchaseExpense)}`:''}</small></td>
     <td>{pt.poCount>0?<><div><b>{money(pt.poCommitted)}</b> <small className={pt.overAllocated?'np-danger':'np-good'}>({pt.overAllocated?'Over '+money(-pt.remainingBoqBudget):'Rem. '+money(pt.remainingBoqBudget)})</small></div><small className="tp-row-no">{pt.vendorCount||1} {(pt.vendorCount||1)===1?'vendor':'vendors'} · {pt.servicePoCount} Service · {pt.materialPoCount} Material{pt.poPaidPaise>0?` · Paid ${money(pt.poPaidPaise)}`:''}</small>{pt.vendorSplits?.length>0&&<div className="np-split-chips" style={{marginTop:5}}>{pt.vendorSplits.map(v=><Link key={v.poId} className="np-split-chip" to={`/purchase/orders/${v.poId}`}>{v.supplierName} <b>{money(v.poBasicPaise)}</b> <small>{v.poNumber}</small></Link>)}</div>}</>:'—'}</td>
     <td className={pt.profitOnExecuted>=0?'np-good':'np-danger'}>{money(pt.profitOnExecuted)}</td>
     <td>{pt.marginPct!==null?<span className={pt.marginPct>=0?'np-good':'np-danger'}>{pt.marginPct}%</span>:'—'}</td>
     {!closed&&canCreatePo&&<td><div className="np-point-actions"><Link className="np-btn np-btn-secondary np-btn-sm" to={`/purchase/service-orders/new?project=${id}&point=${pt.pointId}`}>+ Service PO</Link><Link className="np-btn np-btn-secondary np-btn-sm" to={`/purchase/orders/new?project=${id}&point=${pt.pointId}`}>+ Material PO</Link></div></td>}
    </tr>;})}</tbody>
   </table>
  </div>
 </div>;
}

function ProjectAdmin({project,refresh}) {
  const navigate=useNavigate();
  const [mode,setMode]=useState('');
  const [draft,setDraft]=useState({});
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState('');
  const [saved,setSaved]=useState(false);
  const fields=[['name','Project name',200],['site','Site',300]];
  const unlocked=['TENDERING','AWARDED'].includes(project.status);
  if(unlocked) fields.push(['clientName','Client name',200],['tenderNo','Tender number',120],
    ['awardNo','Award number',120],['poNo','PO number',120],['schedule','Schedule / package',100],
    ['awardDate','Award date',10],['completionDate','Completion date',10]);
  function start(next){
    setProblem('');setSaved(false);setMode(next);
    setDraft(Object.fromEntries(fields.map(([key])=>[key,key.endsWith('Date')
      ? String(project[key]||'').slice(0,10) : project[key]||''])));
  }
  const removing=mode==='delete';
  async function submit(e){
    e.preventDefault();
    if(busy)return;
    setBusy(true);setProblem('');
    try {
      const url='/projects/'+project._id;
      if(removing){
        await api.delete(url,{data:{version:project.version,confirmNumber:draft.confirmNumber},silent:true});
        navigate('/projects',{replace:true});
      }else{
        await api.patch(url,{...draft,version:project.version},{silent:true});
        setMode('');setSaved(true);refresh();
      }
    }catch(error){setProblem(err(error));}finally{setBusy(false);}
  }
  if(!mode)return <div className="np-row" style={{marginBottom:16}}>
    <Button secondary onClick={()=>start('edit')}>Edit project</Button>
    <button className="np-btn np-btn-secondary" style={{color:'#b42318'}} onClick={()=>start('delete')}>Delete project</button>
    {saved&&<span role="status">Project saved</span>}
  </div>;
  return <form className="np-panel" onSubmit={submit}>
    <h2>{removing?'Delete project':'Edit project'}</h2>
    {removing?<div>
      <p>Remove <strong>{project.name}</strong> from the National portal? Files and audit history will be retained. Linked orders and transactions cannot be deleted here.</p>
      <p>Enter <strong>{project.number}</strong> to confirm.</p>
      <Input required label="Confirm project number" value={draft.confirmNumber} onChange={v=>setDraft({...draft,confirmNumber:v})}/>
    </div>:<>
      {!unlocked&&<p>Contract details are locked after execution starts.</p>}
      <div className="np-fields">{fields.map(([key,label,max])=>
        <Input key={key} label={label} value={draft[key]} maxLength={max} required={['name','clientName'].includes(key)}
          type={key.endsWith('Date')?'date':'text'} onChange={v=>setDraft({...draft,[key]:v})}/>)}</div>
    </>}
    {problem&&<Notice error>{problem}</Notice>}
    <div className="np-row" style={{marginTop:14}}>
      <Button secondary disabled={busy} onClick={()=>setMode('')}>Cancel</Button>
      <Button type="submit" disabled={busy||(removing&&draft.confirmNumber!==project.number)}>
        {busy?'Saving…':removing?'Confirm deletion':'Save project'}
      </Button>
    </div>
  </form>;
}

function ProjectDetail(){const {id}=useParams(),[page,setPage]=useState(1),{data,error,refresh}=useList('/projects/'+id,{page}),[tab,setTab]=useState('boq'),[reqModalOpen,setReqModalOpen]=useState(false),[busy,setBusy]=useState(false),[actionError,setActionError]=useState(''),[boqAnnex,setBoqAnnex]=useState(''),[boqScope,setBoqScope]=useState(''),[boqQuery,setBoqQuery]=useState(''),{can}=useAuth();const p=data?.project;
 const allPoints=useMemo(()=>p?.points||[],[p]);
 const docsList=useMemo(()=>data?.docs||[],[data]);
 const pointFinMap=useMemo(()=>new Map((data?.financials?.pointFinancials||[]).map(pf=>[String(pf.pointId),pf])),[data]);
 const annexSummary=useMemo(()=>buildAnnexureSummary(allPoints,docsList,p?.sourceName||''),[allPoints,docsList,p]);
 const filteredPoints=useMemo(()=>{
  const q=boqQuery.trim().toLowerCase();
  return allPoints.filter(x=>{
   if(boqAnnex&&resolvePointAnnexure(x,docsList,p?.sourceName||'').key!==boqAnnex)return false;
   if(boqScope&&x.scopePart!==boqScope)return false;
   const pf=pointFinMap.get(String(x._id));
   const vendorText=(pf?.vendorSplits||[]).map(v=>`${v.supplierName||''} ${v.poNumber||''}`).join(' ');
   if(q&&!`${x.code||''} ${x.description||''} ${x.sku||''} ${x.annexure||''} ${x.source||''} ${vendorText}`.toLowerCase().includes(q))return false;
   return true;
  });
 },[allPoints,docsList,p,boqAnnex,boqScope,boqQuery,pointFinMap]);
 async function run(path,body){if(!path){refresh();return true;}setBusy(true);setActionError('');try{await post('/projects/'+id+path,body,{silent:true});refresh();return true;}catch(e){setActionError(err(e));return false;}finally{setBusy(false);}}
 if(error&&!p)return <Notice error>{error}</Notice>;
 if(!p)return <div className="np-skel-wrap" role="status" aria-label="Loading project">
  <span className="sr-only">Loading project…</span>
  <div className="np-skel np-skel-head" />
  <div className="np-metrics">{[0,1,2,3].map(i=><div key={i} className="np-skel np-skel-metric" />)}</div>
  <div className="np-skel np-skel-panel" />
 </div>;
 const metrics=progressFigures(p);
 const boqGrand=boqTotalPaise(p), unattached=unattachedScopePaise(p);
 const scopeParts=summarizeProjectScopeParts(p.points,p.awardBreakdown);
 const presentScopes=Object.keys(SCOPE_PART_LABELS).filter(k=>allPoints.some(x=>x.scopePart===k));
 const activeAnnexObj=boqAnnex?annexSummary.find(g=>g.key===boqAnnex):null;
 const hasBoqFilter=Boolean(boqAnnex||boqScope||boqQuery.trim());
 const filtBasic=filteredPoints.reduce((s,x)=>s+(x.amount||0),0);
 const filtTax=filteredPoints.reduce((s,x)=>s+(Number.isSafeInteger(x.tax)?x.tax:0),0);
 const filtExec=filteredPoints.reduce((s,x)=>s+linePaise(x.executed,x.rate),0);
 const filtCost=filteredPoints.reduce((s,x)=>{const pf=pointFinMap.get(String(x._id));return s+(pf?.actualCost??((x.materialCost||0)+(x.expenses||0)));},0);
 const viewer=data.viewer===true,closed=p.status==='CLOSED',fin=data.financials,raBills=data.raBills||[],paymentEvents=data.paymentEvents||[],splitPoints=(fin?.pointFinancials||[]).filter(pf=>pf.vendorSplits?.length>0),executed=p.points.reduce((s,x)=>s+linePaise(x.executed,x.rate),0),budget=p.points.reduce((s,x)=>s+x.budget,0),actual=fin?.actualCost??(p.totalMaterial+p.totalExpense),purchaseExp=fin?.completedPurchaseExpense||0,plannedCount=p.points.filter(x=>(x.materials||[]).length).length,issuedCount=p.points.filter(x=>(x.materials||[]).length&&(x.materials||[]).every(m=>m.issued>=m.planned)).length;
 const canOpenRequisition=Boolean(data.canRequestBoq&&!viewer&&!closed);
 const canWriteProject=can('projects.update')||can('projects.create');
 const canOperate=Boolean(data.canOperate??data.canManage);
 return <>
 <Link className="np-back" to="/projects"><ChevronLeft size={17}/> All projects</Link>
 <div className="np-head"><div><div className="np-kicker">{p.number}{data.projectRole&&data.projectRole!=='MEMBER'?` · ${display(data.projectRole)}`:''}</div><h1>{p.name}</h1><p>{p.clientName} · {p.site||'Site not specified'} · BOQ rev {p.revision}</p><Status status={p.status}/></div>{(canOpenRequisition||can('projects.export'))&&<div className="flex flex-wrap gap-2">{canOpenRequisition&&<Button onClick={()=>setReqModalOpen(true)}><Plus size={16}/> Raise requisition</Button>}{can('projects.export')&&<><Button secondary onClick={()=>download('/projects/'+id+'/report',p.number+'.xlsx').catch(e=>setActionError(err(e)))}><Download size={17}/> Export XLSX</Button><Button secondary onClick={()=>download('/projects/'+id+'/report.pdf',p.number+'-summary.pdf').catch(e=>setActionError(err(e)))}><Download size={17}/> PDF summary</Button></>}</div>}</div>
 {data.canAdminProject&&!closed&&<ProjectAdmin key={p._id+':'+p.version} project={p} refresh={refresh}/>}
 <div className="np-metrics">{Number.isSafeInteger(p.awardValue)&&<Metric label="Award / PO contract value" value={money(p.awardValue)} detail={[awardBasisLabel(p.awardTaxBasis),unattached?'Unattached annexure scope '+money(unattached):null].filter(Boolean).join(' · ')||'Full awarded contract'}/>}<Metric label="Contract BOQ" value={money(p.contractValue)} detail={p.taxComplete?"GST "+money(p.contractTax)+" · total "+money(p.contractValue+p.contractTax):p.points.length+" points · GST not fully supplied"}/>{boqGrand!==null&&<Metric label="BOQ total (incl. GST)" value={money(boqGrand)} detail={'Basic '+money(p.contractValue)+' + GST '+money(p.contractTax)}/>}<Metric label="Executed value" value={money(executed)} detail={p.contractValue?(executed/p.contractValue*100).toFixed(1)+'% of BOQ':'—'}/>{!viewer&&<Metric label="Actual project cost" value={money(actual)} detail={[purchaseExp>0?`Completed POs ${money(purchaseExp)}`:null,'Budget '+money(budget)+(budget?' · '+(actual*100/budget).toFixed(1)+'% used':'')].filter(Boolean).join(' · ')}/>}{!viewer&&fin&&<Metric label="Vendor PO commitments" value={money(fin.poCommittedTotal)} detail={`Service ${money(fin.poServiceTotal)} · Material ${money(fin.poMaterialTotal)} · Paid ${money(fin.totalPoPaidPaise||0)}`}/>}<Metric label="Completion" value={metrics.completion}/><Metric label="Billing vs BOQ" value={metrics.billing}/><Metric label="Net billed" value={money(p.totalBilled)} detail={'Discount '+money(p.totalDiscount)+(fin?.unbilledExecutedValue>0?' · Ready '+money(fin.unbilledExecutedValue):'')}/>{!viewer&&<><Metric label="Margin on billed value" value={money(fin?.grossProfitOnBilled??(p.totalBilled-actual))} detail={fin?.grossMarginPct!==null&&fin?.grossMarginPct!==undefined?`Gross margin ${fin.grossMarginPct}%`:'Net billed minus actual cost'}/><Metric label="Material issued" value={metrics.materials} detail="Average fulfilment per planned material line"/><Metric label="Materials fulfilled" value={issuedCount+' / '+plannedCount} detail="Points with planned quantities"/><Metric label="Cash paid" value={money(p.cashOut+data.vendorCash)} detail="Tracked + posted vendor allocations"/><Metric label="Cash received (tracked)" value={money(p.cashIn)} detail={fin?.clientReceivable>0?'Receivable '+money(fin.clientReceivable):(p.completionDate?'Completion '+date(p.completionDate):'No completion date')}/></>}</div>
 <div className="np-panel"><h2>Contract details</h2><div className="np-fields"><Metric label="Tender" value={p.tenderNo||"—"}/><Metric label="Award" value={p.awardNo||"—"}/><Metric label="PO" value={p.poNo||"—"}/><Metric label="Schedule" value={p.schedule||"—"}/><Metric label="Award date" value={date(p.awardDate)}/><Metric label="Completion date" value={date(p.completionDate)}/></div>{scopeParts&&<div className="tp-scope-panel" aria-label="Contract scope breakdown"><div className="tp-scope-head"><strong>Contract scope breakdown</strong><small>Traced from this project&apos;s award &amp; BOQ schedules</small></div><div className="tp-scope-grid">{scopeParts.map(s=><div key={s.part} className={'tp-scope-card tp-scope-'+s.part.toLowerCase()}><span className="tp-scope-badge">{s.label}</span>{s.awardPaise>0&&<strong>{money(s.awardPaise)}</strong>}{s.boqCount>0&&<div className="tp-scope-sub">{s.awardPaise>0?'BOQ attached: ':''}<b>{money(s.boqBasicPaise)}</b> · {s.boqCount} {s.boqCount===1?'line':'lines'}</div>}{!s.boqCount&&s.awardPaise>0&&<div className="tp-scope-sub">Awarded scope · BOQ not attached yet</div>}{s.annexures?.length>0&&<small>{s.annexures.join(', ')}</small>}</div>)}</div></div>}{p.awardBreakdown?.length>0&&<div className="np-fields">{p.awardBreakdown.map((item,idx)=><Metric key={idx} label={item.label} value={money(item.amount)} detail={[item.annexure,item.source&&item.source!==item.label?item.source:null,awardBasisLabel(p.awardTaxBasis)].filter(Boolean).join(' · ')}/>)}</div>}</div>
 <div className="np-tabs" role="tablist">{[['boq','BOQ & materials'],...(data.canRequestBoq&&!viewer?[['requisitions','Requisitions'+(data.requisitionCount?` (${data.requisitionCount})`:'')]]:[]),...(!viewer?[['billing','RA & Final Billing'+(raBills.length?` (${raBills.length})`:'')]]:[]),...(p.termsAndConditions?.length||!viewer?[['terms','Terms & Conditions'+(p.termsAndConditions?.length?` (${p.termsAndConditions.length})`:'')]]:[]),...(!viewer?[['profit','Profit & costing']]:[]),['docs','Documents'],['actions','Actions'],...(can('purchase.read')?[['purchases','Purchase orders']]:[]),['activity','Activity & approvals'],['money','Money flow'],...(!viewer?[['trail','Handovers & mail']]:[])].filter(([k])=>!viewer||['boq','terms','docs'].includes(k)).map(([k,l])=><button type="button" role="tab" aria-selected={tab===k} key={k} onClick={()=>setTab(k)}>{l}</button>)}</div>
 {actionError&&<Notice error>{actionError}</Notice>}{closed&&<Notice>Project is closed. All entries and documents are read-only.</Notice>}
 {!viewer&&pendingDocuments(p.status,data.docs).length>0&&<Notice>Awaiting approval before the next stage · {pendingDocuments(p.status,data.docs).map(display).join(' · ')}</Notice>}
 {reqModalOpen&&canOpenRequisition&&<Suspense fallback={<div className="bqr-backdrop" role="status"><div className="bqr-modal" style={{padding:28}}>Loading BOQ lines…</div></div>}>
   <BoqRequisitions key={id+':modal'} mode="modal" project={p} onClose={()=>setReqModalOpen(false)} onSubmitted={()=>refresh()}/>
 </Suspense>}
 {tab==='requisitions'&&data.canRequestBoq&&!viewer&&<Suspense fallback={<p role="status">Opening requisitions…</p>}>
   <BoqRequisitions key={id+':panel'} mode="panel" project={p} onOpenPopup={canOpenRequisition?()=>setReqModalOpen(true):undefined}/>
 </Suspense>}
 {tab==='boq'&&<div className="np-panel"><div className="np-head-small"><div><h2>BOQ points</h2><p>Filter by uploaded Annexure PDF or scope part, tick multiple BOQ lines to submit a Purchase Requisition, and track vendor PO splits.</p></div>
 {canOpenRequisition&&<Button secondary onClick={()=>setReqModalOpen(true)}><Plus size={15}/> Requisition BOQ lines</Button>}
 {!viewer&&!closed&&canWriteProject&&<div className="flex flex-wrap gap-2"><Button secondary onClick={()=>setTab('billing')}>Work done &amp; RA Bills</Button><Button secondary onClick={()=>setTab('docs')}><FileText size={15}/> Upload / view Annexure PDFs</Button></div>}</div>{!viewer&&!closed&&canWriteProject&&<AiMaterialTakeoff projectId={id} points={p.points} status={p.status} onApplied={refresh}/>}<div className="tp-filter-bar" aria-label="Filter BOQ by annexure and scope">{annexSummary.length>0&&<div className="tp-filter-row"><div className="tp-filter-pills"><button type="button" className={'tp-filter-pill'+(!boqAnnex?' is-active':'')} onClick={()=>setBoqAnnex('')}>All annexures <small>({allPoints.length})</small></button>{annexSummary.map(g=><button type="button" key={g.key} className={'tp-filter-pill'+(boqAnnex===g.key?' is-active':'')} onClick={()=>setBoqAnnex(boqAnnex===g.key?'':g.key)}>{g.label} <small>({g.count} · {money(g.boqBasicPaise)})</small></button>)}</div>{activeAnnexObj?.docId&&<Button secondary onClick={()=>download('/projects/'+id+'/documents/'+activeAnnexObj.docId+'/download',activeAnnexObj.docName||activeAnnexObj.label+'.pdf').catch(e=>setActionError(err(e)))}><Download size={14}/> {activeAnnexObj.label} PDF</Button>}</div>}<div className="tp-filter-row">{presentScopes.length>0&&<div className="tp-filter-pills"><button type="button" className={'tp-filter-pill'+(!boqScope?' is-active':'')} onClick={()=>setBoqScope('')}>All scopes</button>{presentScopes.map(k=><button type="button" key={k} className={'tp-filter-pill'+(boqScope===k?' is-active':'')} onClick={()=>setBoqScope(boqScope===k?'':k)}>{SCOPE_PART_LABELS[k]} <small>({allPoints.filter(x=>x.scopePart===k).length})</small></button>)}</div>}<input className="tp-filter-search" aria-label="Search BOQ points" placeholder="Search point, description, SKU, vendor, PO…" value={boqQuery} onChange={e=>setBoqQuery(e.target.value)}/></div>{hasBoqFilter&&<div className="tp-filter-summary"><span>Showing <b>{filteredPoints.length}</b> of {allPoints.length} lines · BOQ basic <b>{money(filtBasic)}</b>{filtTax>0?<> · GST <b>{money(filtTax)}</b> · Total <b>{money(filtBasic+filtTax)}</b></>:null} · Executed <b>{money(filtExec)}</b>{!viewer?<> · Cost <b>{money(filtCost)}</b></>:null}</span><button type="button" className="tp-source-link" onClick={()=>{setBoqAnnex('');setBoqScope('');setBoqQuery('');}}>Clear filters</button></div>}</div><div className="np-table-scroll"><table><thead><tr><th>Point / activity</th><th>Master SKU</th><th>BOQ qty</th><th>Unit</th><th>Rate</th><th>BOQ value</th><th>Executed / billed</th><th>Executed value</th>{!viewer&&<th>Budget / actual</th>}</tr></thead><tbody>{filteredPoints.map(x=>{const ax=resolvePointAnnexure(x,docsList,p.sourceName||'');const pf=pointFinMap.get(String(x._id));const lineActual=pf?.actualCost??((x.materialCost||0)+(x.expenses||0));return <tr key={x._id}><td><div className="np-row" style={{justifyContent:'flex-start',gap:7}}><strong>{x.code}</strong>{(annexSummary.length>1||x.annexure)&&<span className="tp-annex-badge">{ax.label}</span>}{x.scopePart&&<span className={'tp-scope-badge tp-scope-'+x.scopePart.toLowerCase()}>{SCOPE_PART_LABELS[x.scopePart]||x.scopePart}</span>}{!viewer&&<span className={'np-status np-'+String(x.executionMode||'IN_HOUSE').toLowerCase()}>{modeLabel(x.executionMode)}</span>}</div><p>{x.description}</p><small>{x.source}{!viewer&&x.preferredVendor?` · Vendor: ${x.preferredVendor}`:''}</small>{!viewer&&pf?.vendorSplits?.length>0&&<div className="np-split-box"><div className="np-split-head"><span>Split across <b>{pf.vendorCount} {pf.vendorCount===1?'vendor':'vendors'}</b> · {pf.poCount} {pf.poCount===1?'PO':'POs'}</span><span>Awarded <b>{money(pf.poCommitted)}</b> / {money(pf.boqValue)} · <b className={pf.overAllocated?'np-danger':'np-good'}>{pf.overAllocated?'Over by '+money(-pf.remainingBoqBudget):'Remaining '+money(pf.remainingBoqBudget)}</b></span></div><div className="np-split-chips">{pf.vendorSplits.map(v=><Link key={v.poId} className="np-split-chip" to={`/purchase/orders/${v.poId}`}>{v.supplierName} <b>{money(v.poBasicPaise)}</b> <small>{v.poNumber}{v.paidPaise>0?` · Paid ${money(v.paidPaise)}`:''}</small></Link>)}</div></div>}{(x.materials||[]).length?<details><summary><Package size={14}/> {(x.materials||[]).length} material lines</summary>{(x.materials||[]).map(m=><p key={m.item}><b>{m.sku}</b> {m.name}: {qty(m.issued)} / {qty(m.planned)} {m.uom}{m.approvedLimit>m.planned?' · approved limit '+qty(m.approvedLimit):''}</p>)}</details>:<small style={{display:'block'}}>No approved material takeoff</small>}{!viewer&&!closed&&(can('purchase.create')||canWriteProject)&&<div className="np-point-actions">{can('purchase.create')&&<><Link className="np-btn np-btn-secondary np-btn-sm" title="Award full or partial BOQ line to a service vendor" to={`/purchase/service-orders/new?project=${id}&point=${x._id}`}>+ Service PO</Link><Link className="np-btn np-btn-secondary np-btn-sm" title="Award full or partial BOQ line to a material supplier" to={`/purchase/orders/new?project=${id}&point=${x._id}`}>+ Material PO</Link></>}{canWriteProject&&<button type="button" className="np-btn np-btn-secondary np-btn-sm" onClick={()=>setTab('billing')}>Work done / RA Bill</button>}</div>}</td><td>{x.sku}{x.hsnSac&&<small className="tp-row-no">HSN {x.hsnSac}</small>}</td><td>{qty(x.quantity)}</td><td>{x.uom}</td><td>{money(x.rate*100)}</td><td>{money(x.amount)}</td><td>{qty(x.executed)} / {qty(x.billed)}</td><td>{money(linePaise(x.executed,x.rate))}</td>{!viewer&&<td>{money(x.budget)} / {money(lineActual)}{pf?.completedPurchaseExpense>0&&<small className="tp-row-no">Incl. PO {money(pf.completedPurchaseExpense)}</small>}</td>}</tr>;})}</tbody></table>{!filteredPoints.length&&<p style={{color:'var(--np-muted)',padding:'14px 4px'}}>No BOQ points match the selected annexure/scope filter.</p>}</div></div>}
 {tab==='billing'&&!viewer&&<ProjectBillingPanel project={p} financials={fin} raBills={raBills} canManage={data.canManage} canOperate={canOperate} closed={closed} busy={busy} run={run} AccountingHandoff={AccountingHandoff}/>}
 {tab==='terms'&&<div className="np-panel"><div className="np-head-small"><div><h2><Scale size={19}/> Terms &amp; Conditions</h2><p>Filter extracted commercial, Payment, LD, BG/PBG, Delivery, Warranty, and GST clauses by uploaded PDF and topic.</p></div></div><TermsAndConditionsPanel terms={p.termsAndConditions||[]}/></div>}
 {tab==='profit'&&!viewer&&<ProjectProfitPanel id={id} fin={fin} docs={docsList} sourceName={p.sourceName||''} closed={closed} canCreatePo={can('purchase.create')}/>}
 {tab==='purchases'&&<div className="np-panel"><div className="np-head-small"><div><h2>Project purchase orders</h2><p>Split any BOQ line across multiple vendors or raise project-wide POs. Track PO value, vendor bills, and Accounts payments per line.</p></div>{!closed&&can('purchase.create')&&<div className="flex flex-wrap gap-2"><Link className="np-btn np-btn-primary" to={'/purchase/orders/new?project='+id}>New material PO</Link><Link className="np-btn np-btn-secondary" to={'/purchase/service-orders/new?project='+id}>New service PO</Link></div>}</div>{splitPoints.length>0&&<div style={{marginBottom:16}}><h3 style={{marginBottom:8}}>BOQ line multi-vendor split summary</h3><div className="np-table-scroll"><table><thead><tr><th>BOQ Point</th><th>BOQ Value</th><th>Vendors &amp; split allocation</th><th>Awarded (excl. GST)</th><th>Remaining BOQ</th><th>Vendor billed</th><th>Paid</th></tr></thead><tbody>{splitPoints.map(pf=><tr key={pf.pointId}><td><strong>{pf.code}</strong><p>{pf.description.slice(0,95)}</p></td><td>{money(pf.boqValue)}</td><td><div className="np-split-chips">{pf.vendorSplits.map(v=><span key={v.poId} className="np-split-chip">{v.supplierName} <b>{money(v.poBasicPaise)}</b> <small>{v.poType==='SERVICE'?'Service':'Material'}{v.paidPaise>0?` · Paid ${money(v.paidPaise)}`:''}</small></span>)}</div></td><td><b>{money(pf.poCommitted)}</b><small className="tp-row-no">{pf.vendorCount} {pf.vendorCount===1?'vendor':'vendors'} · {pf.poCount} {pf.poCount===1?'PO':'POs'}</small></td><td className={pf.overAllocated?'np-danger':'np-good'}>{pf.overAllocated?'Over '+money(-pf.remainingBoqBudget):money(pf.remainingBoqBudget)}</td><td>{money(pf.poBilledGrandPaise||0)}</td><td>{money(pf.poPaidPaise||0)}</td></tr>)}</tbody></table></div></div>}{data.purchaseTruncated&&<Notice>Showing the latest 500 orders. Use the purchase register for older orders.</Notice>}<h3>All project purchase orders ({(data.purchaseOrders||[]).length})</h3><div className="np-table-scroll"><table><thead><tr><th>PO / supplier</th><th>BOQ point</th><th>Type</th><th>Status</th><th>Receipt</th><th>Billing</th><th>PO basic</th><th>Total incl. tax</th><th>Vendor billed</th><th>Paid</th></tr></thead><tbody>{(data.purchaseOrders||[]).map(po=><tr key={po._id}><td><Link to={'/purchase/orders/'+po._id}>{po.number}</Link><p>{po.supplier?.name}</p></td><td>{po.projectPointCode||'Project-wide'}</td><td>{po.poType}</td><td><Status status={po.status}/></td><td>{display(po.receiptStatus)}</td><td>{display(po.billingStatus)}</td><td>{money(Math.round(Number(po.subTotal||0)*100))}</td><td>{money(Math.round(Number(po.grandTotal||0)*100))}</td><td>{po.billedGrandPaise>0?money(po.billedGrandPaise):'—'}</td><td>{po.paidPaise>0?money(po.paidPaise):'—'}</td></tr>)}</tbody></table></div>{!data.purchaseOrders?.length&&<p>No linked vendor purchase orders yet.</p>}{data.pendingPurchaseBills?.length>0&&<Notice>{data.pendingPurchaseBills.length} posted vendor bill(s) await project expense allocation/approval ({data.pendingPurchaseBills.slice(0,5).map(b=>`${b.number}${b.supplier?.name?' · '+b.supplier.name:''} (${money(Math.round(Number(b.grandTotal||0)*100))})`).join(', ')}). Supplier payments are already pulled from Accounts; completed purchase values are already counted in Project Expense &amp; Profit.</Notice>}</div>}
 {tab==='docs'&&<Documents id={id} docs={data.docs} canManage={data.canManage} canOperate={canOperate} closed={closed} run={run}/>}
 {tab==='actions'&&(!closed?<ActionForm canAdminProject={data.canAdminProject} p={p} docs={data.docs} canManage={data.canManage} canOperate={canOperate} run={run} busy={busy}/>:<Notice>Closed project cannot be changed.</Notice>)}
 {tab==='activity'&&<div className="np-panel"><h2>Activity and approvals</h2><div className="np-docs">{data.events.map(e=><div className="np-event" key={e._id}><div><Status status={e.status}/><h3>{display(e.kind)} · {date(e.date)}</h3><p>{e.description||e.data?.reason||e.data?.number||e.data?.reference||''}</p>{e.kind==='EXPENSE'&&<small>Expense ID: {e._id}</small>}{e.kind==='EXCESS'&&<p>Planned {qty(e.data.planned)} · already used {qty(e.data.used)} · requested {qty(e.data.requested)} · excess {e.data.excess}% · proposed limit {qty(e.data.limit)}</p>}{e.kind==='ISSUE'&&<><p>{e.data.sku} · {qty(e.data.quantity)} {e.data.uom} · {e.data.ledger?.length} ledger entries</p><Button secondary onClick={()=>download('/projects/'+id+'/events/'+e._id+'/mis',e.data.slipNo+'.pdf').catch(e=>setActionError(err(e)))}><Download size={15}/> Material issue slip</Button></>}{e.kind==='RA_BILL'&&<details><summary>Bill lines · {money(e.data.net)} net</summary>{e.data.lines.map(l=><p key={l.point}>{l.code} · {qty(l.quantity)} × ₹{qty(l.rate)} = {money(l.amount)}</p>)}</details>}{e.kind==='REVISION'&&<details><summary>Revision changes</summary>{e.data.changes.map(l=><p key={l.point}>{l.code} · {qty(l.oldQuantity)} → {qty(l.quantity)} · ₹{qty(l.oldRate)} → ₹{qty(l.rate)}</p>)}</details>}{e.amount>0&&<strong>{money(e.amount)}</strong>}<AccountingHandoff event={e} project={p} run={run} busy={busy}/></div>{!closed&&e.status==='PENDING'&&can('projects.approve')&&<div className="np-row"><Button disabled={busy} onClick={()=>run('/events/'+e._id+'/decision',{decision:'APPROVE'})}>Approve</Button><Button secondary disabled={busy} onClick={()=>run('/events/'+e._id+'/decision',{decision:'REJECT'})}>Reject</Button></div>}</div>)}</div><div className="np-pager"><Button secondary disabled={page===1} onClick={()=>setPage(v=>v-1)}>Previous</Button><span>Page {page}</span><Button secondary disabled={!data.hasMore} onClick={()=>setPage(v=>v+1)}>Next</Button></div></div>}
 {tab==='money'&&<div className="np-panel"><div className="np-head-small"><div><h2><Wallet size={20}/> Cost &amp; cash flow</h2><p>Track client receipts (IN), vendor payments from Accounts (OUT), completed PO expenses, direct site payments, and net cash position.</p></div>{!closed&&!viewer&&<div className="flex flex-wrap gap-2"><Button secondary onClick={()=>setTab('billing')}>RA &amp; Final Billing</Button><Button secondary onClick={()=>setTab('actions')}>Record receipt / payment</Button></div>}</div><div className="np-metrics"><Metric label="Client receipts (IN)" value={money(p.cashIn)} detail={`Receivable ${money(fin?.clientReceivable||0)} on ${money(p.totalBilled)} billed`}/><Metric label="Vendor payments via Accounts (OUT)" value={money(data.vendorCash)} detail={`${data.moneyFlow.length} posted allocation(s)`}/><Metric label="Direct cash expenses (OUT)" value={money(p.cashOut)} detail="Tracked direct payments"/><Metric label="Net cash position" value={money(fin?.netCashPosition??(p.cashIn-(p.cashOut+data.vendorCash)))} detail={`In ${money(p.cashIn)} − Out ${money(p.cashOut+data.vendorCash)}`}/><Metric label="Materials issued (ledger cost)" value={money(p.totalMaterial)} detail="Actual FIFO stock issue cost"/><Metric label="Direct / booked expenses" value={money(p.totalExpense)} detail="Manual + linked vendor bills"/><Metric label="Completed PO purchase expenses" value={money(purchaseExp)} detail={`${fin?.completedPurchaseCount||0} received/billed PO(s) · Total cost ${money(actual)}`}/></div><p>Completed vendor purchase orders (received via GRN or billed in Accounts) automatically feed into Project Expense &amp; Profit without double-counting Store MIS issues or manually booked bills.</p><h3>Client receipts &amp; direct cash entries ({paymentEvents.length})</h3>{paymentEvents.length>0?<div className="np-table-scroll"><table><thead><tr><th>Direction</th><th>Date</th><th>Reference</th><th>Status</th><th>Amount</th><th>Accounts reconciliation</th></tr></thead><tbody>{paymentEvents.map(ev=><tr key={ev._id}><td><span className={'np-status '+(ev.data?.direction==='IN'?'np-completed':'np-subcontract')}>{ev.data?.direction==='IN'?'Client receipt (IN)':'Direct cash (OUT)'}</span></td><td>{date(ev.date||ev.createdAt)}</td><td>{ev.data?.reference||'—'}</td><td><Status status={ev.status}/></td><td className={ev.data?.direction==='IN'?'np-good':'np-danger'}>{ev.data?.direction==='IN'?'+':'−'}{money(ev.amount)}</td><td><AccountingHandoff event={ev} project={p} run={run} busy={busy}/></td></tr>)}</tbody></table></div>:<p>No client receipts or direct cash entries recorded yet.</p>}<h3>Vendor payments linked from Accounts ({data.moneyFlow.length})</h3><div className="np-table-scroll"><table><thead><tr><th>Payment</th><th>Date</th><th>Supplier</th><th>PO / BOQ point</th><th>Vendor bill</th><th>Reference</th><th>Amount paid</th></tr></thead><tbody>{data.moneyFlow.map((m,i)=><tr key={i}><td>{m.payment}</td><td>{date(m.date)}</td><td>{m.supplierName||'—'}</td><td>{m.poId?<Link to={'/purchase/orders/'+m.poId}>{m.poNumber||'PO'}</Link>:'—'}{m.pointCode&&<small className="tp-row-no">BOQ {m.pointCode}</small>}</td><td>{m.billNumber||'—'}</td><td>{m.reference||'—'}</td><td className="np-danger">−{money(m.amount)}</td></tr>)}</tbody></table></div>{!data.moneyFlow.length&&<p>No posted supplier payment allocations linked.</p>}</div>}
 {tab==='trail'&&!viewer&&<AutomationTrail projectId={id} project={p} closed={closed} embedded onSent={refresh}/>}
 </>;
}
export default function ProjectWorkspace({mode='list'}){
 const [params]=useSearchParams();
 const access=usePlantAccess(),current=access?.plants?.find(p=>String(p._id)===getWorkingPlant());
 if(!access)return <p>Checking working plant…</p>;
 if(!isNationalCode(current?.code))return <Notice error>Projects belongs to National Enterprises. Switch to your authorized National workspace.</Notice>;
 return <div className="np-workspace">
  {mode==='new'&&params.get('reader')==='pdf'?<Suspense fallback={<p>Opening tender reader…</p>}><TenderReader key={current._id}/></Suspense>
   :mode==='new'?<CreateProject/>
   :mode==='detail'?<ProjectDetail/>
   :<ProjectList/>}
 </div>;
}



