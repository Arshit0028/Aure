import { useProjectCards } from '../../api/projectCards.js';
import { isNationalCode } from "../../lib/plantCodes.js";
import { lazy,Suspense,useEffect,useMemo,useRef,useState } from 'react';
import { Link,useNavigate,useParams,useSearchParams } from 'react-router-dom';
import { ArrowUpRight,FolderKanban,Plus,FileText,CheckCircle2,AlertTriangle,Search,Download,ChevronLeft,ChevronRight,Package,Wallet,CalendarDays,TrendingUp } from 'lucide-react';
import { api,get,post,upload,getWorkingPlant } from '../../api/client.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { usePlantAccess } from '../../components/PlantSwitcher.jsx';
import { tenderProblem, progressFigures, pendingDocuments, mergeHeader, linePaise, awardBasisLabel, boqTotalPaise, unattachedScopePaise, nextPointCode, renumberDuplicatePoints, autoResolveDuplicatePoints, duplicateRowAt, SCOPE_PART_LABELS, summarizeProjectScopeParts, resolvePointAnnexure, buildAnnexureSummary } from './annexure.js';
import { applySubItemFixes, confirmedCoverage, coveragePlan, matchedScans, prepareRates, reconcileRowToPrintedAmount, reconcileRowToQtyTimesRate, roundingPreview, suggestedSubItemPoint } from './tenderReview.js';
import { CoverageSummary, TenderChoice } from './TenderChecks.jsx';
import './projects.css';
import ProjectPreview,{TenderUpload} from './ProjectPreview.jsx';
import AiMaterialTakeoff from './AiMaterialTakeoff.jsx';
import AutomationTrail from './AutomationTrail.jsx';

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
 const numeric=v=>/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/.test(String(v??'').trim())&&Number.isFinite(Number(String(v).replace(/,/g,'')));return rows.map((r,index)=>{const errors=[];if(!key(r.point))errors.push('Enter printed point');if(!String(r.description||'').trim())errors.push('Enter description');if(!String(r.uom||'').trim())errors.push('Enter unit');if(!numeric(r.quantity)||Number(String(r.quantity).replace(/,/g,''))<=0)errors.push('Verify positive quantity');const matches=counts.get(ref(r));
 if(r.scanConflict&&!r.scanVerified)errors.push('Verify OCR readings');
 if(r.referenceCheck&&!r.pointVerified)errors.push('Check sub-item reference');
 if(matches?.length>1){
   const examples=matches.slice(0,4).filter(n=>n!==index+1).slice(0,3);
   errors.push('Duplicate point · also on row '+examples.join(', ')+(matches.length>4?' and others':''));
 }
 if(r.parent&&(!points.has(key(r.parent))||r.kind!=='MATERIAL'))errors.push('Verify material parent and kind');if(!r.parent){if(!numeric(r.rate)||Number(String(r.rate).replace(/,/g,''))<0)errors.push('Verify printed rate');if(r.amount&&!numeric(r.amount))errors.push('Verify printed amount');if(r.amount&&numeric(r.quantity)&&numeric(r.rate)&&numeric(r.amount)){const n=v=>Number(String(v).replace(/,/g,'')),diff=Math.abs(linePaise(n(r.quantity),n(r.rate))-Math.round(n(r.amount)*100));if(diff>0&&!r.roundedRate)errors.push('Reconcile quantity, rate and amount');}}return errors;});}
function editDraft(r,key,value){const next={...r,[key]:value};
 if(['quantity','rate','amount'].includes(key))delete next.scanSuggestion;
 if(key==='point'){delete next.otherPoint;next.pointVerified=false;}
 if(key==='source')next.pointVerified=false;
 if(['quantity','rate','amount','point','description','uom','source'].includes(key))next.scanVerified=false;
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
function Lookup({kind,label,value,onChange}){const [q,setQ]=useState(''),{data,error}=useList('/projects/lookup/'+kind,{q});return <Field label={label}><input value={q} onChange={e=>setQ(e.target.value)} placeholder={'Search '+label.toLowerCase()}/><select value={value||''} onChange={e=>onChange(e.target.value)}><option value="">Select…</option>{(data||[]).map(x=><option key={x._id} value={x._id}>{x.sku||x.number||x.code||''} {x.name||x.supplierBillNo||''} {x.uom?.code||''}</option>)}</select>{error&&<small>{error}</small>}</Field>;}
function ProjectList(){const [q,setQ]=useState(''),[page,setPage]=useState(1),{can,user}=useAuth(),{data,error,loading}=useProjectCards(user?.id||user?._id,q,page);const rows=data?.rows||[];const viewer=!can('projects.update')&&!can('projects.approve')&&!can('projects.post')&&!can('projects.export')&&!can('admin.read');
 const effectiveValue=p=>Number.isSafeInteger(p.awardValue)?p.awardValue:(boqTotalPaise(p)??p.contractValue);
 const pageBilled=rows.reduce((s,p)=>s+(p.totalBilled||0),0);
 const pageCost=rows.reduce((s,p)=>s+(p.totalExpense||0)+(p.totalMaterial||0),0);
 return <>
  <div className="np-head"><div><div className="np-kicker">National Enterprises</div><h1>Projects</h1><p>Govt & private tender contracts, AI material takeoffs, vendor POs, and real-time profit tracking.</p></div><div className="np-row">{can('projects.import')&&<Link to="/projects/new?reader=pdf" className="np-btn np-btn-secondary"><FileText size={17}/> Tender reader</Link>}{can('projects.create')&&can('projects.import')&&<Link to="/projects/new" className="np-btn np-btn-primary"><Plus size={17}/> New project</Link>}</div></div>
  <div className="np-metrics"><Metric label="Registered projects" value={data?.count??'—'}/><Metric label="Active on this page" value={rows.filter(p=>['IN_PROGRESS','TESTING'].includes(p.status)).length}/><Metric label="Contract value on this page" value={money(rows.reduce((s,p)=>s+effectiveValue(p),0))} detail={'BOQ basic '+money(rows.reduce((s,p)=>s+p.contractValue,0))}/>{!viewer&&<Metric label="Cost & profit on this page" value={money(pageCost)} detail={pageBilled>0?`Net billed ${money(pageBilled)} · Margin ${((pageBilled-pageCost)*100/pageBilled).toFixed(1)}%`:'Materials + approved expenses'}/>}</div>
  <div className="np-search"><Search size={18}/><input placeholder="Search project, client, award, or annexure" value={q} onChange={e=>{setQ(e.target.value);setPage(1)}}/></div>
  {error&&<Notice error>{error}</Notice>}
  {loading&&<p role="status">{q?'Searching projects…':'Loading projects…'}</p>}
  <div className="np-project-grid">{rows.map(p=>{const boqGrand=boqTotalPaise(p);const hasAward=Number.isSafeInteger(p.awardValue);const primaryVal=hasAward?p.awardValue:(boqGrand??p.contractValue);const primaryLabel=hasAward?('Award / PO value'+(awardBasisLabel(p.awardTaxBasis)?' ('+awardBasisLabel(p.awardTaxBasis)+')':'')):boqGrand!==null?'Contract value (incl. GST)':'Contract BOQ value';const cost=(p.totalExpense||0)+(p.totalMaterial||0);const profit=(p.totalBilled||0)-cost;return <Link className="np-project-card" key={p._id} to={'/projects/'+p._id}><div className="np-card-top"><span className="np-icon"><FolderKanban size={21}/></span><Status status={p.status}/></div><h2>{p.name}</h2><p>{p.clientName} · {p.awardNo||p.poNo||p.tenderNo}</p><div className="np-card-money">{money(primaryVal)}<span>{primaryLabel}</span></div>{(hasAward||boqGrand!==null)&&<small>BOQ {money(boqGrand??p.contractValue)}{boqGrand!==null?' incl. GST':' excl. GST'}</small>}<div className="np-progress"><span style={{width:Math.min(100,p.contractValue?100*p.totalBilled/p.contractValue:0)+'%'}}/></div><div className="np-card-bottom"><span>Billed {money(p.totalBilled)}{!viewer&&cost>0?` · Cost ${money(cost)}`:''}</span><ArrowUpRight size={17}/></div>{!viewer&&p.totalBilled>0&&<small className={profit>=0?'np-good':'np-danger'}>Profit {money(profit)} ({((profit*100)/p.totalBilled).toFixed(1)}%)</small>}<p><CalendarDays size={13}/> Completion {date(p.completionDate)}</p>{p.bgAlerts?.length>0&&<span className="np-warning">BG expiry: review contract</span>}</Link>;})}</div>
  {data&&!rows.length&&<div className="np-empty"><FolderKanban size={34}/><h2>No projects found</h2><p>Import a tender annexure to create your first project.</p></div>}
  <div className="np-pager"><Button secondary disabled={page===1} onClick={()=>setPage(p=>p-1)}><ChevronLeft size={16}/> Previous</Button><span>Page {page}</span><Button secondary disabled={!data||page*data.limit>=data.count} onClick={()=>setPage(p=>p+1)}>Next <ChevronRight size={16}/></Button></div>
</>;}

function CreateProject(){const navigate=useNavigate(),{can}=useAuth();const [header,setHeader]=useState({name:'',clientName:'',tenderNo:'',awardNo:'',poNo:'',schedule:'',site:'',awardDate:'',completionDate:'',salesOrder:''}),[awardValue,setAwardValue]=useState(''),[awardTaxBasis,setAwardTaxBasis]=useState('UNSPECIFIED'),[awardBreakdown,setAwardBreakdown]=useState([]),[allowDistinctKinds,setAllowDistinctKinds]=useState(true),[autoRenumbered,setAutoRenumbered]=useState(0),[file,setFile]=useState(null),[inspection,setInspection]=useState(null),[rows,setRows]=useState([]),[sheet,setSheet]=useState(''),[headerRow,setHeaderRow]=useState(1),[lastRow,setLastRow]=useState(0),[mapping,setMapping]=useState({}),[kind,setKind]=useState('WORK'),[allowCached,setAllowCached]=useState(false),[review,setReview]=useState(null),[total,setTotal]=useState(''),[tax,setTax]=useState(''),[taxMethod,setTaxMethod]=useState('GROUP'),[confirmed,setConfirmed]=useState(false),[onlyBlocked,setOnlyBlocked]=useState(false),[sourceReasons,setSourceReasons]=useState({}),[totalsNote,setTotalsNote]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const setH=(k,v)=>{setHeader(h=>({...h,[k]:v}));setConfirmed(false);};const invalidate=()=>{setReview(null);setConfirmed(false)};const setR=(updated)=>{setRows(updated);setError('');invalidate();};
 const [selection,setSelection]=useState(null);
 const decisionRef=useRef(null),coverageRef=useRef(null);
 const checks=useMemo(()=>draftChecks(rows),[rows]);const blocked=checks.filter((errors,i)=>errors.length||review?.rows[i]?.errors?.length).length;
 const duplicatePointCount=checks.filter(errors=>errors.some(e=>e.startsWith('Duplicate point'))).length;
 const subItemCount=rows.filter(r=>r.referenceCheck&&!r.pointVerified).length;
 const ocrConflictCount=rows.filter(r=>r.scanConflict&&!r.scanVerified).length;
 const missingUomCount=rows.filter(r=>!String(r.uom||'').trim()).length;
 const priceMismatchCount=checks.filter(errors=>errors.includes('Reconcile quantity, rate and amount')).length;
 const hasKindConflict=Boolean(review&&!review.ready&&review.rows?.some(r=>r.errors?.some(e=>/conflicting unit or classification|different item type or status/i.test(e))));
 const pendingRounding=rows.filter(r=>r.roundedRate&&r.rateBasis!=='PRINTED_AMOUNT').length;
 const headerReady=!!(header.name.trim()&&header.clientName.trim()&&[header.tenderNo,header.awardNo,header.poNo].some(v=>v.trim()));
 const essentialColumns=columns.filter(([k])=>['point','description','uom','quantity','rate','amount'].includes(k));
 const n=v=>Number(String(v??'').replace(/,/g,''));
 const awardRaw=awardValue.trim().replace(/^(?:₹|INR|Rs\.?)\s*/i,'').replace(/\s*\/-$/,'').trim();
 const awardValueInvalid=awardRaw!==''&&!/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d{1,2})?$/.test(awardRaw);
 const draftAmount=rows.filter(r=>!r.parent).reduce((s,r)=>s+(r.amount&&Number.isFinite(n(r.amount))?Math.round(n(r.amount)*100):0),0);
 const verifiedTotalsMatch=!!review&&total.trim()!==''&&Math.round(n(total)*100)===review.total&&(!review.taxComplete||tax.trim()!==''&&Math.round(n(tax)*100)===review.taxTotal);
 const totalsChanged=!!(inspection?.declaredTotal&&n(total)!==n(inspection.declaredTotal)||inspection?.declaredTax&&n(tax)!==n(inspection.declaredTax));
 const sourcePlan=useMemo(()=>coveragePlan(inspection, rows, sourceReasons,
   verifiedTotalsMatch && !totalsChanged && !!inspection?.declaredTotal),
   [inspection,rows,sourceReasons,verifiedTotalsMatch,totalsChanged]);
 const coverageReview=sourcePlan.coverage;
 const alignedScans=useMemo(()=>matchedScans(inspection,rows),[inspection,rows]);
 const taxMissing=!!(inspection?.declaredTax&&n(inspection.declaredTax)>0&&review&&!review.taxComplete);
 const noteRequired=totalsChanged||taxMissing;
 const roundedCount=rows.filter(r=>r.rateBasis==='PRINTED_AMOUNT').length;
 const formulasPending=rows.some(r=>r.needsFormulaReview)&&!allowCached;
 const canLock=!!(headerReady&&!awardValueInvalid&&review?.ready&&!blocked&&verifiedTotalsMatch&&sourcePlan.ready&&
   (!noteRequired||totalsNote.trim().length>=5)&&!formulasPending&&!selection);
 const selected=inspection?.sheets?.find(s=>s.name===sheet);const heading=selected?.rows?.[headerRow-1]||[];
 function changeSheet(name,source=inspection){const s=source?.sheets?.find(x=>x.name===name);setSheet(name);setHeaderRow(1);setLastRow(s?.rows?.length||0);setMapping(suggest(s?.rows[0]||[]));}
 const [uploadError,setUploadError]=useState('');
 const [progress,setProgress]=useState(null);
 const previousMetadata=useRef({});
 const sourcesRef=useRef(null),detailsRef=useRef(null),boqRef=useRef(null),previewRef=useRef(null);
 function reveal(ref){
   if(!ref.current)return;
   if(ref.current.tagName==='DETAILS')ref.current.open=true;
   ref.current.focus({preventScroll:true});
   ref.current.scrollIntoView({block:'start'});
 }
 function openRows(source){
   setOnlyBlocked(false);
   setFilterSource(source&&file.length>1?source.id+' / ':'');
   reveal(boqRef);
 }
 function showSource(source){
   if(source.lines)return openRows(source);
   const index=inspection.sources.indexOf(source);
   if(file[index]?.name.toLowerCase().endsWith('.pdf'))viewSource({source:'S'+(index+1)+' / page 1'});
   else reveal(sourcesRef);
 }
 const [replace,setReplace]=useState(false);
 function selectFiles(files,assisted,vision){
   const next=inspection&&!replace?[...file,...files]:files;
   inspect(next,assisted,false,vision);
 }

 const [sidePage,setSidePage]=useState(null);
 useEffect(()=>()=>{
   if(sidePage)URL.revokeObjectURL(sidePage.url);
 },[sidePage]);
 function compare(row){
   const index=Number(row.source?.match(/^S(\d+) \/ /)?.[1]||1)-1;
   const pdf=file?.[index];
   if(!pdf?.name.toLowerCase().endsWith('.pdf'))return;
   const page=row.source?.match(/page\s+(\d+)/i)?.[1]||1;
   setSidePage({url:URL.createObjectURL(pdf),page,name:pdf.name,point:row.point});
 }
 const [filterSource,setFilterSource]=useState('');
 const [filterScope,setFilterScope]=useState('');
 const [filterQuery,setFilterQuery]=useState('');
 function viewSource(row){
   const page=row.source?.match(/(?:PDF )?page\s+(\d+)/i)?.[1];
   const index=Number(row.source?.match(/^S(\d+) \/ /)?.[1]||1)-1;
   const source=file?.[index];
   if(!source?.name.toLowerCase().endsWith('.pdf'))return;
   const url=URL.createObjectURL(source);
   window.open(url+(page?'#page='+page:''),'_blank','noopener,noreferrer');
   setTimeout(()=>URL.revokeObjectURL(url),60000);
 }

 async function inspect(input,assisted=false,chosen=false,vision=false){
   if(!input)return;
   const problem=tenderProblem(input);
   setUploadError(problem);
   if(problem)return;
   if(!chosen && inspection && (rows.length || review || Object.keys(sourceReasons).length) &&
     !window.confirm('Re-read these documents? This will rebuild the BOQ and clear manual line edits and review decisions.'))return;
   setBusy(true);setError('');setProgress(0);
   try{
     const fd=new FormData();
     input.forEach(source=>fd.append('file',source));
     if(assisted)fd.append('assistance','groq-v1');
     if(assisted && vision)fd.append('groqReview','yes');
     const {data}=await upload('/projects/inspect',fd,setProgress,{silent:true});
     if(data.tenderChoices){
       setSelection({...data,files:input,assisted,vision});
       setConfirmed(false);
       return;
     }
     setSelection(null);
     const rawDraft=prepareRates((data.rows||[]).map(r=>({...blank(),...r})));
     const {rows:draft,fixed:renumberedCount}=autoResolveDuplicatePoints(rawDraft);
     if((input===file||!replace)&&rows.length&&!draft.length){
       setUploadError('No rows were detected on retry. Your current draft was kept. '+(data.warnings?.[0]||''));
       return;
     }
     if(sourcesRef.current)sourcesRef.current.open=false;
     const previous=previousMetadata.current;
     previousMetadata.current=data.metadata||{};
     setHeader(h=>mergeHeader(h,previous,data.metadata||{}));
     setAwardValue(data.awardBreakdown?.combined||data.awardTotal||'');
     setAwardTaxBasis(data.awardTaxBasis||'UNSPECIFIED');
     setAwardBreakdown(
       data.awardParts?.length
         ? data.awardParts.map(i=>({label:i.label,source:i.source||'',scopePart:i.scopePart||undefined,annexure:i.annexure||undefined,amount:i.amount}))
         : (data.awardBreakdown?.items||[]).map(i=>({label:i.name.replace(/\.pdf$/i,''),source:i.name,amount:i.amount}))
     );
     setAllowDistinctKinds(true);
     setAutoRenumbered(renumberedCount);
     setReplace(false);setSourceReasons({});setTotalsNote('');setSidePage(null);setFile(input);setInspection(data);setR(draft);setFilterSource('');setFilterScope('');setFilterQuery('');
     const method=data.taxMethod||(input.length>1?'SCHEDULE':'GROUP');
     setTaxMethod(method);
     const needsCorrection=draftChecks(draft).some(x=>x.length);
     setOnlyBlocked(needsCorrection);setAllowCached(false);
     setTotal(data.declaredTotal||'');setTax(data.declaredTax||'');
     if(data.sheets?.length)changeSheet(data.sheets[0].name,data);
     requestAnimationFrame(()=>reveal(previewRef));
     if(draft.length&&!needsCorrection&&!draft.some(r=>r.needsFormulaReview)){
       setProgress(null);
       await checkMasters(draft,data.sourceHash,method,true);
     }
   }catch(e){
     setUploadError(err(e)+(inspection?' The previous annexure and draft are still selected.':''));
     if(!inspection)setFile(input);
   }finally{setBusy(false);setProgress(null);}
 }
 function mapRows(){try{if(mapping.description<0||mapping.uom<0||mapping.quantity<0)throw Error('Map description, unit and quantity first.');const next=[];for(let i=headerRow;i<Math.min(lastRow,selected.rows.length);i++){const cells=selected.rows[i];if(cells.every(c=>c===''))continue;const r=blank();r.kind=kind;r.point=String(i+1);r.source=sheet+' / row '+(i+1);for(const [key,col] of Object.entries(mapping)){if(col<0)continue;let value=cells[col];if(value?.error||value?.formula&&(!allowCached||value.value===null))throw Error('Row '+(i+1)+' has an error or unverified formula in '+key+'. Exclude the row or explicitly use verified cached values.');if(value?.formula)value=value.value;if(value!==undefined&&value!==null&&value!=='')r[key]=String(value);}if(inspection.sources?.length>1){
   const id=sheet.split(' / ')[0];
   r.point=id+'-'+r.point;if(r.parent)r.parent=id+'-'+r.parent;
 }next.push(r);}if(rows.length+next.length>1000)throw Error('At most 1000 lines per project; choose a smaller schedule.');setFilterSource('');setOnlyBlocked(false);setR([...rows,...next]);setError('');}catch(e){setError(err(e));}}
 async function checkMasters(lines,sourceHash,method,distinctKinds=allowDistinctKinds){
   try{
     const {data}=await post('/projects/review',{rows:lines,sourceHash,taxMethod:method,allowDistinctKinds:distinctKinds},{silent:true});
     setReview(data);
     if(!data.ready){setFilterSource('');setOnlyBlocked(true);}
   }catch(e){setError(err(e));}
 }
 async function validate(distinctKindsOverride){
   if(!rows.length||busy)return;
   if(formulasPending){setError('Verify the workbook formula values before validation.');reveal(boqRef);return;}
   if(checks.some(x=>x.length)){
     setFilterSource('');setOnlyBlocked(true);reveal(boqRef);return;
   }
   const nextDistinct=typeof distinctKindsOverride==='boolean'?distinctKindsOverride:allowDistinctKinds;
   if(typeof distinctKindsOverride==='boolean')setAllowDistinctKinds(distinctKindsOverride);
   const lines=prepareRates(rows);
   setBusy(true);setR(lines);
   try{await checkMasters(lines,inspection.sourceHash,taxMethod,nextDistinct);}
   finally{setBusy(false);requestAnimationFrame(()=>reveal(decisionRef));}
 }
 async function applyQuickFix(nextRows){
   const prepared=prepareRates(nextRows);
   setR(prepared);
   const remaining=draftChecks(prepared).some(x=>x.length);
   if(!remaining){
     setOnlyBlocked(false);
     if(inspection?.sourceHash&&!prepared.some(r=>r.needsFormulaReview)&&!busy){
       setBusy(true);
       try{await checkMasters(prepared,inspection.sourceHash,taxMethod,allowDistinctKinds);}
       finally{setBusy(false);}
     }
   }
 }
 function confirmManualPages(pages){
   setSourceReasons(prev=>{
     const next={...prev};
     for(const pg of pages||[]){
       if(!String(next[pg.name]||'').trim()||String(next[pg.name]).trim().length<5){
         next[pg.name]=pg.tableDetected
           ? 'Verified headings, columns and printed BOQ values against original PDF.'
           : 'Verified against original PDF — cover, terms or non-BOQ reference page.';
       }
     }
     return next;
   });
   setConfirmed(false);
 }
 async function create(){
   if(!canLock||!confirmed||busy)return;
   setBusy(true);setError('');
   try{
     const fd=new FormData();
     file.forEach(source=>fd.append('file',source));
     fd.append('payload',JSON.stringify({...header,receipt:inspection.receipt,
       coverageReview:confirmedCoverage(sourcePlan,confirmed),totalsNote,rows,
       token:review.token,declaredTotal:total,declaredTax:tax,taxMethod,allowDistinctKinds,
       ...(awardValue.trim()?{awardValue:awardValue.trim(),awardTaxBasis}:{}),
       ...(awardBreakdown.length?{awardBreakdown}:{}),
       confirmed:true}));
     const {data}=await upload('/projects',fd,undefined,{silent:true});
     navigate('/projects/'+data._id);
   }catch(e){setError(err(e));setConfirmed(false);}
   finally{setBusy(false);}
 }
 if(!can('projects.create')||!can('projects.import'))return <Notice error>Project creation requires project create and import permissions.</Notice>;
 return <div className="tp-create">
 <Link className="np-back" to="/projects"><ChevronLeft size={17}/> Projects</Link>
 {selection&&<TenderChoice key={selection.tenderChoices.map(c=>c.reference).join('|')}
   selection={selection} busy={busy} onCancel={()=>setSelection(null)}
   onSelect={chosen=>inspect(chosen,selection.assisted,true,selection.vision)}/>}
 {selection&&busy&&<p role="status">Reading the selected tender and preparing its BOQ…</p>}
 {!inspection&&!selection&&<><div className="np-head"><div><h1>New project</h1><p>Upload a tender to prepare an editable project preview.</p></div><Link className="np-btn np-btn-secondary" to="?reader=pdf"><FileText size={16}/> Read a full tender PDF</Link></div>
 <TenderUpload onSelect={selectFiles} busy={busy} progress={progress}/></>}
 {uploadError&&<Notice error>{uploadError}</Notice>}
 {inspection&&!selection&&<div ref={previewRef} tabIndex={-1}>
   <ProjectPreview inspection={inspection} header={header} awardValue={awardValue} awardTaxBasis={awardTaxBasis} rows={rows} blocked={blocked} pendingRounding={pendingRounding} autoRenumbered={autoRenumbered} busy={busy}
     edit={()=>reveal(detailsRef)} openFiles={()=>reveal(sourcesRef)} review={()=>openRows()} showSource={showSource}/>
   {inspection.vision&&<section className="np-panel" role="status">
     <strong>{inspection.vision.mode==='vision'?'Groq Vision read ':'Groq checked '}{inspection.vision.checked} of {inspection.vision.eligible} scanned pages · {inspection.vision.flagged} flagged draft lines</strong>
     {inspection.vision.checkedPages?.length>0&&<p>Checked pages · {inspection.vision.checkedPages.join(', ')}</p>}
     <p>{inspection.vision.mode==='vision'?'Check flagged rows and printed subtotals against the original PDF before confirming.':'Check flagged readings against the original. All draft values were retained.'}</p>
     {inspection.vision.notes.length>0&&<details open><summary>Page checks</summary>
       {inspection.vision.notes.map((note,i)=><p key={i}>{note}</p>)}
       <Button secondary onClick={()=>{reveal(sourcesRef);reveal(coverageRef);}}>Review source coverage</Button>
     </details>}
   </section>}
 </div>}
 {file&&!selection&&<details ref={sourcesRef} className="np-panel tp-settings" tabIndex={-1} open={!inspection}>
 <summary>Files, extraction notes and column mapping</summary>
 {inspection&&<>
 <label className="np-check"><input type="checkbox" disabled={busy} checked={replace} onChange={e=>setReplace(e.target.checked)}/> Replace all current documents</label>
 <TenderUpload compact replace={replace} onSelect={selectFiles} busy={busy} progress={progress}/>
 </>}
 {file?.map((source,i)=>{
   const info=inspection?.sources?.[i];
   return <div className="np-doc" key={i}><div><strong>{'S'+(i+1)} · {source.name}</strong>
   {info&&<p>{display(info.role)} · {info.pages} pages / sheets · {info.lines} draft lines {info.subtotal?' · ₹ '+info.subtotal:''}</p>}</div>
   {source.name.toLowerCase().endsWith('.pdf')&&<Button secondary onClick={()=>{
     const url=URL.createObjectURL(source);window.open(url,'_blank','noopener,noreferrer');setTimeout(()=>URL.revokeObjectURL(url),60000);
   }}>View original PDF</Button>}</div>;
 })}
 <p>Re-reading uses local OCR. To use Groq again, choose the files with Groq.</p>
 <Button disabled={!file||busy} onClick={()=>inspect(file,false)}>{busy?'Reading complete tender…':inspection?'Re-read complete tender':'Read complete tender'}</Button>
 {inspection?.warnings?.map((w,i)=><Notice key={i}>{w}</Notice>)}
 {inspection?.coverage?.length>0&&<details ref={coverageRef} tabIndex={-1} className="np-map" open={sourcePlan.manual.length>0}><summary>Source coverage · {inspection.coverage.filter(c=>c.tableDetected).length} recognized tables/pages</summary><div className="np-table-scroll"><table><thead><tr><th>Page / worksheet</th><th>Rows found</th><th>Draft lines</th><th>Unmapped source rows</th><th>Reviewed count / explanation</th></tr></thead><tbody>{[...coverageReview].sort((a,b)=>Number(sourcePlan.manual.includes(b))-Number(sourcePlan.manual.includes(a))).map(c=><tr key={c.name}><td>{c.name}</td><td>{c.rows}</td><td>{c.extracted}</td><td>{c.unmapped}</td><td>{c.count} · {c.visionReview?'Check Groq readings · ':c.proposed?'Included in final review':c.learned?.length?'Verify suggested columns · ':c.uncertainSections>0?'Review uncertain unpriced sections · ':''}{c.inherited?'Recovered continuation':c.tableDetected?'Detected':'Review needed'}{(!c.tableDetected||c.count!==c.extracted||c.uncertainSections>0||c.visionReview)&&<Input label={'Explain '+c.name} value={sourceReasons[c.name]||''} placeholder={c.proposed?'Optional correction note':'What did you check?'} onChange={v=>{setSourceReasons(x=>({...x,[c.name]:v}));setConfirmed(false)}}/>}{c.sectionEvidence?.length>0&&<details><summary>Check printed headings and columns</summary>{c.sectionEvidence.map(e=><p key={e.source}>{e.source} · {e.point} · {e.description} · rate {e.rate||'blank'} · amount {e.amount||'blank'}</p>)}</details>}</td></tr>)}</tbody></table></div></details>}{inspection?.declaredTotal&&draftAmount!==Math.round(n(inspection.declaredTotal)*100)&&<Notice error>Draft printed amounts differ from the detected subtotal by {money(Math.abs(draftAmount-Math.round(n(inspection.declaredTotal)*100)))}. Review all pages, including missing lines and unreadable amounts.</Notice>}{selected&&<details className="np-map"><summary>Advanced source mapping / add missing rows</summary><Notice>Use this only when a source table was not recognized. Adding the same rows again causes duplicate references.</Notice><div className="np-map"><div className="np-fields"><Field label="Worksheet"><select value={sheet} onChange={e=>changeSheet(e.target.value)}>{inspection.sheets.map(s=><option key={s.name}>{s.name}</option>)}</select></Field><Input label="Header row" type="number" min="1" value={headerRow} onChange={v=>{const n=Math.max(1,Number(v)||1);setHeaderRow(n);setMapping(suggest(selected.rows[n-1]||[]));}}/><Input label="Last source row" type="number" min={headerRow+1} max={selected.rows.length} value={lastRow} onChange={v=>setLastRow(Number(v))}/><Field label="Default row kind"><select value={kind} onChange={e=>setKind(e.target.value)}>{['WORK','PRODUCT','MATERIAL'].map(k=><option key={k}>{k}</option>)}</select></Field></div><div className="np-fields">{columns.filter(c=>c[0]!=='source').map(([key,label])=><Field key={key} label={label}><select value={mapping[key]??-1} onChange={e=>setMapping(m=>({...m,[key]:Number(e.target.value)}))}><option value={-1}>Not mapped</option>{heading.map((h,i)=><option key={i} value={i}>Column {i+1}: {String(h?.value??h??'')}</option>)}</select></Field>)}</div><label className="np-check"><input type="checkbox" checked={allowCached} onChange={e=>{setAllowCached(e.target.checked);invalidate();}}/> Use formula cached values only after checking the source Excel.</label><Button secondary onClick={mapRows}>Add mapped source rows</Button><details><summary>Preview source worksheet</summary><div className="np-table-scroll"><table><tbody>{selected.rows.slice(0,1000).map((r,i)=><tr key={i}>{r.map((c,j)=><td key={j}>{String(c?.value??c??'')}</td>)}</tr>)}</tbody></table></div></details></div></details>}
 </details>}
 <fieldset disabled={busy||!!selection} hidden={!!selection} style={{border:0,padding:0,margin:0,minWidth:0,display:selection?'none':undefined}}>
 {inspection&&<section ref={decisionRef} tabIndex={-1} className="np-panel tp-decision" aria-label="Project checks">
   <div className="np-head-small">
    <h2>{canLock?'Ready for final review':busy?'Checking your draft…':'Project checks'}</h2>
    {review?.ready&&<span className="np-good">BOQ and master identities checked</span>}
   </div>
   {error&&<Notice error>{error}</Notice>}
   {!headerReady&&<div className="tp-rounding"><strong>Complete the project name, client and one contract reference.</strong>
     <Button secondary onClick={()=>reveal(detailsRef)}>Complete details</Button></div>}
   {awardValueInvalid&&<div className="tp-rounding"><strong>Enter a valid Award / PO contract value in INR (or leave blank).</strong>
     <Button secondary onClick={()=>reveal(detailsRef)}>Edit award value</Button></div>}
   {!rows.length&&<Notice>Add a priced schedule or map the source rows. Award totals alone cannot create a BOQ.</Notice>}
   {alignedScans.length>1&&<div className="tp-check-pages">
     <strong>{alignedScans.length} OCR amounts match the printed subtotal together</strong>
     <p>Compare these amounts with the original. Edit any incorrect reading in the BOQ.</p>
     {alignedScans.map(row=><p key={row.source}>
       <button type="button" className="tp-source-link" onClick={()=>viewSource(row)}>{row.source}</button>
       {' · Point '+row.point+' · ₹'+row.amount+' (other scan '+row.scanChoices.amount.filter(v=>v!==row.amount).join(', ')+')'}
     </p>)}
     <Button secondary onClick={()=>applyQuickFix(rows.map(row=>alignedScans.includes(row)?{...row,scanVerified:true}:row))}>
       I checked these {alignedScans.length} amounts against the PDF
     </Button>
   </div>}
   {ocrConflictCount>0&&ocrConflictCount>alignedScans.length&&<div className="tp-rounding">
     <strong>{ocrConflictCount} {ocrConflictCount===1?'line has':'lines have'} OCR scan readings to confirm</strong>
     <Button secondary onClick={()=>applyQuickFix(rows.map(r=>r.scanConflict&&!r.scanVerified?{...r,scanVerified:true}:r))}>Confirm all {ocrConflictCount} OCR readings</Button>
   </div>}
   {subItemCount>0&&<div className="tp-rounding">
     <strong>{subItemCount} scanned sub-item {subItemCount===1?'reference needs':'references need'} prefix confirmation</strong>
     <div className="np-row">
       <Button secondary onClick={()=>applyQuickFix(applySubItemFixes(rows,true))}>Fix prefixes &amp; verify ({subItemCount})</Button>
       <Button secondary onClick={()=>applyQuickFix(applySubItemFixes(rows,false))}>Keep printed &amp; verify</Button>
     </div>
   </div>}
   {missingUomCount>0&&<div className="tp-rounding">
     <strong>{missingUomCount} {missingUomCount===1?'line is':'lines are'} missing a unit (UOM)</strong>
     <Button secondary onClick={()=>applyQuickFix(rows.map(r=>!String(r.uom||'').trim()?{...r,uom:'JOB'}:r))}>Set missing units to JOB</Button>
   </div>}
   {priceMismatchCount>0&&<div className="tp-rounding">
     <strong>{priceMismatchCount} {priceMismatchCount===1?'line has':'lines have'} Qty × Rate ≠ Printed Amount</strong>
     <div className="np-row">
       <Button secondary onClick={()=>applyQuickFix(rows.map((r,idx)=>checks[idx].includes('Reconcile quantity, rate and amount')?reconcileRowToPrintedAmount(r):r))}>Match printed amounts (exact PDF total)</Button>
       <Button secondary onClick={()=>applyQuickFix(rows.map((r,idx)=>checks[idx].includes('Reconcile quantity, rate and amount')?reconcileRowToQtyTimesRate(r):r))}>Recalculate from Qty × Rate</Button>
     </div>
   </div>}
   {duplicatePointCount>0&&<div className="tp-rounding">
     <strong>{duplicatePointCount} lines share a duplicate point number</strong>
     <Button secondary onClick={()=>applyQuickFix(renumberDuplicatePoints(rows))}>Auto-number duplicate points (keep all lines)</Button>
   </div>}
   {hasKindConflict&&!allowDistinctKinds&&<div className="tp-rounding">
     <strong>Some repeated BOQ descriptions use different item types (WORK / PRODUCT / MATERIAL)</strong>
     <Button secondary onClick={()=>validate(true)}>Allow separate masters per item type & re-check</Button>
   </div>}
   {(blocked>0||formulasPending)&&<div className="tp-rounding">
     <strong>{blocked?blocked+' lines need attention':'Check spreadsheet formula values'}</strong>
     <Button secondary onClick={()=>{setFilterSource('');setOnlyBlocked(!!blocked);reveal(boqRef);}}>Check lines</Button>
   </div>}
   {!review&&!busy&&!!rows.length&&!blocked&&!formulasPending&&<Button onClick={()=>validate()}>Check BOQ and masters</Button>}
   {review&&<>
     <div className="np-metrics">
       {awardRaw&&!awardValueInvalid&&<Metric label="Award / PO contract value" value={money(Math.round(n(awardRaw)*100))} detail={awardBasisLabel(awardTaxBasis)||'From award / PO'}/>}
       <Metric label="BOQ subtotal" value={money(review.total)} detail="Excluding GST"/>
       {review.taxComplete&&<Metric label="Contract GST" value={money(review.taxTotal)} detail={'BOQ total '+money(review.total+review.taxTotal)}/>}
       <Metric label="Auto-create masters" value={review.newCount+(review.newCount===1?' item':' items')} detail={[review.newUoms?.length&&review.newUoms.length+' UOM'+(review.newUoms.length===1?'':'s')+' ('+review.newUoms.map(u=>u.code).join(', ')+')',review.newTaxes?.length&&review.newTaxes.length+' GST rate'+(review.newTaxes.length===1?'':'s')].filter(Boolean).join(' · ')||'All UOMs & GST active'}/>
       <Metric label="Rounded rates" value={roundedCount}/>
     </div>
     {(review.newUoms?.length>0||review.newTaxes?.length>0||review.newCount>0)&&<p>
       On project creation, the ERP will atomically {[
         review.newUoms?.length&&'add '+review.newUoms.map(u=>u.code).join(', ')+' to Unit Master',
         review.newTaxes?.length&&'add '+review.newTaxes.map(t=>t.name).join(', ')+' to Tax Master',
         review.newCount>0&&'create '+review.newCount+' BOQ item master'+(review.newCount===1?'':'s')+' in Item Master'
       ].filter(Boolean).join(', ')}.
     </p>}
     {roundedCount>0&&<p>Using printed amounts on {roundedCount} {roundedCount===1?'line with a rounded unit rate':'lines with rounded unit rates'}. The ERP keeps the original rates for audit.</p>}
     <details className="np-map" open={!verifiedTotalsMatch||noteRequired}>
       <summary>{verifiedTotalsMatch?'Contract totals match · Review amounts':'Check the printed contract totals'}</summary>
       <div className="np-fields">
        <Input label="Printed subtotal from contract (verify INR, excluding GST)" value={total} onChange={v=>{setTotal(v);setConfirmed(false)}}/>
        {review.taxComplete&&<Input label="Printed GST amount from contract (verify INR)" value={tax} onChange={v=>{setTax(v);setConfirmed(false)}}/>}
       </div>
       {taxMissing&&<Notice error>The source shows GST. Check GST on each priced line or explain the discrepancy.</Notice>}
       {noteRequired&&<Input label="Why the detected source totals need correction" value={totalsNote} onChange={v=>{setTotalsNote(v);setConfirmed(false)}}/>}
       {!verifiedTotalsMatch&&<Notice error>Printed totals must match the reviewed BOQ exactly.</Notice>}
     </details>
     <CoverageSummary plan={sourcePlan} viewSource={viewSource} openFiles={()=>{reveal(sourcesRef);reveal(coverageRef);}} onConfirmManual={confirmManualPages}/>
     <div className="tp-decision-actions">
       <label className="np-check"><input type="checkbox" disabled={!canLock} checked={confirmed&&canLock} onChange={e=>setConfirmed(e.target.checked)}/>
        I verified the project details, original pages, line types, quantities, units, printed rates and amounts, totals, material takeoffs and proposed masters.
        {sourcePlan.groups.length>0&&' I checked the indicated layouts and confirm no priced work was omitted from headings or award references.'}
       </label>
       <Button disabled={!canLock||!confirmed||busy} onClick={create}><CheckCircle2 size={17}/> Create project & lock BOQ</Button>
     </div>
   </>}
 </section>}
 <div className="np-panel" tabIndex={-1} ref={detailsRef}>
   <h2>Project information</h2>
   <div className="tp-identity">
    <Input label="Project name" value={header.name} onChange={v=>setH('name',v)} required/>
    <Input label="Client" value={header.clientName} onChange={v=>setH('clientName',v)} required/>
   </div>
   <div className="np-fields">
    {[['tenderNo','Tender no.'],['awardNo','Award no.'],['poNo','PO no.']].map(([k,l])=><Input key={k} label={l} value={header[k]} onChange={v=>setH(k,v)}/>)}
   </div>
   <small>Project name, client and at least one contract reference are required.</small>
   <details className="np-map" open={!!awardValue}><summary>Site, award value, schedule and optional contract details</summary>
    <div className="np-fields">
     <Input label="Award / PO contract value (INR, optional)" value={awardValue} placeholder="Full LOA / PO total across all annexures" onChange={v=>{setAwardValue(v);setConfirmed(false)}}/>
     <Field label="Award / PO GST basis"><select value={awardTaxBasis} onChange={e=>{setAwardTaxBasis(e.target.value);setConfirmed(false)}}><option value="UNSPECIFIED">Unspecified</option><option value="INCL_GST">Including GST</option><option value="EXCL_GST">Excluding GST</option></select></Field>
     {[['schedule','Schedule / package'],['site','Site location'],['awardDate','Award date','date'],['completionDate','Contractual completion','date']].map(([k,l,t])=><Input key={k} label={l} type={t} value={header[k]} onChange={v=>setH(k,v)}/>)}
     <Lookup kind="salesOrders" label="Linked sales order (optional)" value={header.salesOrder} onChange={v=>setH('salesOrder',v)}/>
    </div>
    {awardValueInvalid&&<Notice error>Enter a valid Award / PO amount in INR (for example 257158625.00).</Notice>}
   </details>
 </div>
 {inspection&&<div className="np-panel" tabIndex={-1} ref={boqRef}>
  <div className="np-head-small"><div><h2>Review {rows.length} rows</h2><p>Check the priced work and explicit material quantities against the original.</p></div><Button secondary onClick={()=>{setOnlyBlocked(false);const prefix=filterSource?filterSource.split(' / ')[0]+'-':'';setR([...rows,{...blank(),point:nextPointCode(rows,prefix),source:filterSource?filterSource+'manual':(inspection.coverage?.[0]?.name?inspection.coverage[0].name+' / manual':'')}]);}} disabled={rows.length>=1000}><Plus size={16}/> Row</Button></div>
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
    return (docSources.length>1||presentScopes.length>0||rows.length>10)&&<div className="tp-filter-bar" aria-label="Filter draft BOQ">
      {docSources.length>1&&<div className="tp-filter-row">
        <div className="tp-filter-pills">
          <button type="button" className={'tp-filter-pill'+(!filterSource?' is-active':'')} onClick={()=>setFilterSource('')}>All documents <small>({rows.length})</small></button>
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
  {rows.some(r=>r.needsFormulaReview)&&<label className="np-check"><input type="checkbox" checked={allowCached} onChange={e=>{setAllowCached(e.target.checked);invalidate()}}/> I verified spreadsheet formula caches and error cells against the original.</label>}
  <div className="np-metrics"><Metric label="Lines needing correction" value={blocked}/><Metric label="Rounded rates to verify" value={pendingRounding}/><Metric label="Explicit material takeoffs" value={rows.filter(r=>r.parent).length}/></div>
  {duplicatePointCount>0&&<div className="tp-rounding">
    <strong>{duplicatePointCount} rows share duplicate point numbers (common in multi-section government tenders). Keep all lines with distinct point numbers?</strong>
    <Button secondary onClick={()=>setR(renumberDuplicatePoints(rows))}>Auto-number duplicate points (keep all lines)</Button>
  </div>}
  {pendingRounding>0&&<p>Checking the BOQ will reconcile {pendingRounding} rounded rates against the printed amounts.</p>}
  {inspection.declaredTotal&&draftAmount!==Math.round(n(inspection.declaredTotal)*100)&&<Notice error>Current BOQ amount differs from the printed subtotal by {money(Math.abs(draftAmount-Math.round(n(inspection.declaredTotal)*100)))}. Check the highlighted rows and source coverage.</Notice>}
  <div className="tp-review-strip">
    <span>Readable amounts <b>{money(draftAmount)}</b></span>
    <span>Printed subtotal <b>{inspection.declaredTotal?money(Math.round(n(inspection.declaredTotal)*100)):'Check source'}</b></span>
    <span>Missing or unreadable <b>{rows.filter(r=>!r.parent&&(!String(r.amount??'').trim()||!Number.isFinite(n(r.amount)))).length}</b></span>
  </div>
  <label className="np-check"><input type="checkbox" checked={onlyBlocked} onChange={e=>setOnlyBlocked(e.target.checked)}/> Show only lines needing correction</label>
  {onlyBlocked&&!blocked&&<p role="status">No corrections outstanding. <Button secondary onClick={()=>setOnlyBlocked(false)}>Show all rows</Button></p>}
  {onlyBlocked&&!blocked?null:!rows.length?<Notice>For an award letter, add the priced BOQ to the same draft. For an unreadable table, check column mapping. <Button secondary onClick={()=>reveal(sourcesRef)}>Manage files</Button></Notice>:
  <div className={sidePage?"tp-compare":undefined}>
  {sidePage&&<aside aria-label="Source comparison">
    <header><strong>{sidePage.name} · Page {sidePage.page} · Point {sidePage.point || "?"}</strong>
      <Button secondary onClick={()=>setSidePage(null)}>Close PDF</Button></header>
    <iframe key={sidePage.url} title="Original tender page" src={sidePage.url+'#page='+sidePage.page+'&view=FitH'}/>
  </aside>}
  <div className="np-table-scroll"><table className="tp-essential-table"><thead><tr>{essentialColumns.map(([k,l])=><th key={k}>{l}</th>)}<th>Review</th></tr></thead><tbody>{rows.map((r,i)=>{
   const errors=[...checks[i],...(review?.rows[i]?.errors||[])];
   const q=filterQuery.trim().toLowerCase();
   if(onlyBlocked&&!errors.length||filterSource&&!r.source?.startsWith(filterSource)||filterScope&&r.scopePart!==filterScope||(q&&!`${r.point||''} ${r.description||''} ${r.annexure||''} ${r.source||''}`.toLowerCase().includes(q)))return null;
   const update=(key,value)=>setR(rows.map((x,j)=>j===i?editDraft(x,key,value):x));
   return <tr key={i}>{essentialColumns.map(([k])=><td key={k}>
      {k==='point'&&<small className="tp-row-no">Row {i+1}</small>}{k==='description'?<textarea rows={3} aria-label={k+' row '+(i+1)} value={r[k]??''} onChange={e=>update(k,e.target.value)}/>:<input aria-label={k+' row '+(i+1)} value={r[k]??''} onChange={e=>update(k,e.target.value)}/>}</td>)}
    <td>
     <small className="tp-row-no">{r.annexure?`${r.annexure} · `:''}{r.source}</small>
     {errors.length>0?<span className="np-warning">{errors.join(' · ')}</span>:r.roundedRate&&r.rateBasis!=='PRINTED_AMOUNT'?<span className="np-warning">Rounded rate</span>:review?.rows[i]?.item?<span className="np-good">Reuse {review.rows[i].item.sku}</span>:review?.rows[i]?.create?<span className="np-good">New {review.rows[i].create?.type}</span>:r.rateBasis==='PRINTED_AMOUNT'?<span className="np-good">Exact printed total</span>:<span className="np-good">Verified</span>}
     {!String(r.uom||'').trim()&&<div className="tp-evidence"><small>Quick UOM</small><div>{['NOS','SQM','CUM','MTR','KG','JOB','LOT','SET'].map(u=><button type="button" key={u} onClick={()=>update('uom',u)}>{u}</button>)}</div></div>}
     {checks[i].includes('Reconcile quantity, rate and amount')&&(()=>{const qn=n(r.quantity),rn=n(r.rate),an=n(r.amount);const qr=Number.isFinite(qn)&&Number.isFinite(rn)?linePaise(qn,rn):NaN;return <div className="tp-evidence"><small>1-click price match</small><div>{Number.isFinite(an)&&<button type="button" onClick={()=>setR(rows.map((x,j)=>j===i?reconcileRowToPrintedAmount(x):x))}>Keep printed ₹{r.amount}</button>}{Number.isFinite(qr)&&<button type="button" onClick={()=>setR(rows.map((x,j)=>j===i?reconcileRowToQtyTimesRate(x):x))}>Use Qty×Rate {money(qr)}</button>}</div></div>;})()}
     {/page\s+\d+/i.test(r.source)&&<button type="button" className="tp-source-link" onClick={()=>viewSource(r)}>Open source page</button>}
     {r.scanConflict&&<div className="tp-evidence">
       {r.visionNote&&<p>Groq reading · {r.visionNote}</p>}
       {Object.entries(r.scanChoices||{}).map(([field,values])=><div key={field}>
         <small>Scanned {field}</small>
         {values.map(v=><button type="button" key={v} aria-pressed={r[field]===v} onClick={()=>update(field,v)}>{v}</button>)}
       </div>)}
       <label><input type="checkbox" checked={!!r.scanVerified} onChange={e=>update('scanVerified',e.target.checked)}/> Values checked against PDF</label>
     </div>}
     {r.referenceCheck&&r.referenceHint&&<p className="np-warning">{r.referenceHint}</p>}
     {r.referenceCheck&&!r.pointVerified&&suggestedSubItemPoint(r)&&<button type="button" className="tp-source-link" onClick={()=>setR(rows.map((x,j)=>j===i?{...x,point:suggestedSubItemPoint(x),pointVerified:true}:x))}>Use {suggestedSubItemPoint(r)} &amp; verify</button>}
     {r.referenceCheck&&<label className="tp-evidence"><input type="checkbox" checked={!!r.pointVerified} onChange={e=>update('pointVerified',e.target.checked)}/> Sub-item checked against PDF</label>}
     {/page\s+\d+/i.test(r.source)&&<button type="button" className="tp-source-link" onClick={()=>compare(r)}>Compare here</button>}
     {r.otherPoint&&checks[i].some(x=>x.startsWith('Duplicate point'))&&<small className="tp-row-no">Other scan reading · {r.otherPoint}</small>}
     {r.scanSuggestion&&<button type="button" className="tp-source-link" onClick={()=>update(r.scanSuggestion.field,r.scanSuggestion.value)}>Use {r.scanSuggestion.field} {r.scanSuggestion.value} after checking PDF</button>}
     {errors.length>0&&!r.amount&&!r.rate&&<button type="button" className="tp-source-link" onClick={()=>setR(rows.filter((_,j)=>i!==j))}>Remove non-BOQ heading row</button>}
     <LineDetails>{()=><>
      {errors.length>0&&<p className="np-warning">{errors.join(' · ')}</p>}
      <Field label="Kind"><select aria-label={'kind row '+(i+1)} value={r.kind} onChange={e=>update('kind',e.target.value)}>{['WORK','PRODUCT','MATERIAL'].map(v=><option key={v}>{v}</option>)}</select></Field>
      {!r.parent&&<Input label="Annexure (optional)" aria-label={'annexure row '+(i+1)} value={r.annexure} placeholder="e.g. Annexure-IV" onChange={v=>update('annexure',v)}/>}
      {!r.parent&&<Field label="Scope part (optional)"><select aria-label={'scope part row '+(i+1)} value={r.scopePart||''} onChange={e=>update('scopePart',e.target.value)}><option value="">Not tagged</option>{Object.entries(SCOPE_PART_LABELS).map(([k,l])=><option key={k} value={k}>{l}</option>)}</select></Field>}
      {!r.parent&&<Field label="Execution mode"><select aria-label={'execution mode row '+(i+1)} value={r.executionMode||'IN_HOUSE'} onChange={e=>update('executionMode',e.target.value)}><option value="IN_HOUSE">In-House (Own raw materials)</option><option value="SUBCONTRACT">Subcontract (Vendor PO)</option><option value="MIXED">Mixed (Own + Vendor PO)</option></select></Field>}
      {columns.filter(([k])=>['sku','hsnSac','gst','parent','source'].includes(k)).map(([k,l])=><Input key={k} label={l} aria-label={k+' row '+(i+1)} value={r[k]} onChange={v=>update(k,v)}/>)}
      {r.issues?.length>0&&<details><summary>Source checks</summary><p>{r.issues.join(' ')}</p>{r.ocrAlternatives&&<p>Other OCR reading: {r.ocrAlternatives.filter(Boolean).join(' | ')}</p>}</details>}
      {r.roundedRate&&<p>Effective rate from printed amount · {r.roundedRate}</p>}
      <div className="np-row">
       <Button secondary disabled={rows.length>=1000} onClick={()=>setR(duplicateRowAt(rows,i))}>Duplicate row</Button>
       <Button secondary onClick={()=>setR(rows.filter((_,j)=>i!==j))}>Remove</Button>
      </div>
     </>}</LineDetails>
    </td></tr>;
  })}</tbody></table></div></div>}
  <details className="np-map"><summary>Tax and rounding settings</summary><Field label="GST rounding basis (if GST supplied)"><select value={taxMethod} onChange={e=>{setTaxMethod(e.target.value);invalidate()}}><option value="GROUP">Contract total by GST rate</option><option value="LINE">Round each line separately</option><option value="SCHEDULE">Round by source file and GST rate</option></select></Field></details>
  {review?.ready?<Button onClick={()=>reveal(decisionRef)}>Go to final review</Button>:
    <Button disabled={busy||!rows.length} onClick={()=>validate()}>Validate BOQ and master identities</Button>}
 </div>}
 </fieldset>{!inspection&&error&&<Notice error>{error}</Notice>}{busy&&progress===null&&<p role="status">Processing…</p>}</div>;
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
function Documents({id,docs,canManage,closed,run}){const {can}=useAuth();const [kind,setKind]=useState(canManage?'ANNEXURE':'EXPENSE_EVIDENCE'),[docFilter,setDocFilter]=useState('ALL'),[docSearch,setDocSearch]=useState(''),[file,setFile]=useState(null),[d,setD]=useState({}),[error,setError]=useState(''),[busy,setBusy]=useState(false);const change=(k,v)=>setD(x=>({...x,[k]:v}));async function send(){setBusy(true);setError('');try{const fd=new FormData();fd.append('file',file);fd.append('payload',JSON.stringify({...d,kind}));await upload('/projects/'+id+'/documents',fd,undefined,{silent:true});setFile(null);setD({});await run();}catch(e){setError(err(e));}finally{setBusy(false);}}
 const activeFilter=docFilters.find(([k])=>k===docFilter)||docFilters[0];
 const q=docSearch.trim().toLowerCase();
 const visibleDocs=(docs||[]).filter(doc=>activeFilter[2](doc)&&(!q||`${doc.name||''} ${doc.kind||''} ${doc.documentKey||''} ${doc.clientReference||''}`.toLowerCase().includes(q)));
 return <div className="np-panel"><h2>Contract, annexure and technical documents</h2><p>Upload additional Annexure PDFs, Awards, POs, GTPs, Drawings, and evidence. Every original annexure and revision stays versioned and searchable.</p>
 {!closed&&can('projects.update')&&<div className="np-fields"><Field label="Document type"><select value={kind} onChange={e=>setKind(e.target.value)}>{docKinds.filter(k=>canManage||k.endsWith('_EVIDENCE')).map(k=><option key={k} value={k}>{display(k)}</option>)}</select></Field><Field label="File"><input type="file" accept=".pdf,.xlsx,.xls,.csv,.png,.jpg,.jpeg" onChange={e=>setFile(e.target.files[0])}/></Field><Input label="Annexure / document identity (e.g. Annexure-I, Annexure-III)" value={d.clientReference} onChange={v=>change('clientReference',v)}/>{kind==='BG'&&[['bgNumber','BG no.'],['bank','Bank'],['bgValue','BG value (INR)'],['validityDate','Validity date','date']].map(([k,l,t])=><Input key={k} label={l} type={t} value={d[k]} onChange={v=>change(k,v)}/>)}<Button disabled={!file||busy} onClick={send}>Upload revision</Button></div>}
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
 <div className="np-docs">{visibleDocs.map(d=><div className="np-doc" key={d._id}><div className="np-icon"><FileText size={19}/></div><div><strong>{display(d.kind)} · {d.documentKey&&d.documentKey!=="DEFAULT"?d.documentKey+" · ":""}Rev {d.revision}</strong><p>{d.name}</p>{d.kind==='BG'&&<small>{d.bank} · {money(d.bgValue)} · expiry {date(d.validityDate)}</small>}</div><Status status={d.status}/><Button secondary onClick={()=>download('/projects/'+id+'/documents/'+d._id+'/download',d.name).catch(e=>setError(err(e)))}><Download size={16}/></Button>{!closed&&canManage&&can('projects.update')&&['DRAFT','REVISE'].includes(d.status)&&<Button secondary onClick={()=>run('/documents/'+d._id+'/submit',{})}>Submit</Button>}{!closed&&can('projects.approve')&&d.status==='SUBMITTED'&&<><Button onClick={()=>run('/documents/'+d._id+'/decision',{action:'APPROVE'})}>Approve</Button><Button secondary onClick={()=>run('/documents/'+d._id+'/decision',{action:'REVISE'})}>Revise</Button></>}</div>)}</div>{!visibleDocs.length&&(docs||[]).length>0&&<p style={{color:'var(--np-muted)'}}>No documents match this filter.</p>}</div>;
}
const actionLabels={HEADER:'Update contract award details',VIEWER:'Assign or remove client viewer',STATUS:'Advance project stage',ASSIGN:'Assign point manager',BUDGET:'Set point cost budget',EXECUTION_MODE:'Set line execution mode (In-House / Subcontract)',POLICY:'Approval policy',MATERIAL_PLAN:'Request material takeoff',EXCESS:'Request excess approval',ISSUE:'Issue material (MIS)',EXECUTION:'Record executed quantity',EXPENSE:'Record project expense',PAYMENT:'Record money flow',RA_BILL:'Prepare RA / final bill',REVISION:'Request BOQ revision',CLOSE:'Request final closure'};
function ActionForm({p,docs,canManage,run,busy}){
 const {can}=useAuth();const [a,setA]=useState(''),[f,setF]=useState({}),[lines,setLines]=useState({}),[requestKey,setRequestKey]=useState(()=>crypto.randomUUID());const pt=p.points.find(x=>x._id===f.point);const set=(k,v)=>setF(x=>({...x,[k]:v}));const choose=v=>{setA(v);setF(v==='POLICY'?{...p.approvalMatrix,expenseLimit:(p.approvalMatrix?.expenseLimit||0)/100}:v==='HEADER'?{awardNo:p.awardNo||'',poNo:p.poNo||'',awardDate:p.awardDate?String(p.awardDate).slice(0,10):'',completionDate:p.completionDate?String(p.completionDate).slice(0,10):'',awardValue:Number.isSafeInteger(p.awardValue)?(p.awardValue/100).toFixed(2):'',awardTaxBasis:p.awardTaxBasis||'UNSPECIFIED'}:v==='EXECUTION_MODE'?{executionMode:'SUBCONTRACT'}:{});setLines({});setRequestKey(crypto.randomUUID());};
 const enabled=Object.keys(actionLabels).filter(k=>k==='POLICY'?can('projects.approve')&&can('admin.update'):k==='ISSUE'?can('projects.post')&&can('inventory.post'):k==='PAYMENT'?can('projects.post')&&can('accounts.post'):can('projects.update')&&(!['HEADER','VIEWER','STATUS','ASSIGN','BUDGET','EXECUTION_MODE','RA_BILL','REVISION','CLOSE'].includes(k)||canManage));
 const missing=pendingDocuments(p.status,docs);
 const needsPoint=['ASSIGN','BUDGET','EXECUTION_MODE','MATERIAL_PLAN','EXCESS','ISSUE','EXECUTION','EXPENSE'].includes(a);
 const selectedMaterial=a==='ISSUE'?pt?.materials?.find(m=>String(m.item)===f.item):null;
 const limit=a==='EXECUTION'&&pt?Math.max(pt.quantity,pt.executedLimit||0)-pt.executed:
   selectedMaterial?Math.max(selectedMaterial.planned,selectedMaterial.approvedLimit||0)-selectedMaterial.issued:null;
 const over=limit!==null&&Number(String(f.quantity||'').replace(/,/g,''))>Number(limit.toFixed(6));
 const requestExcess=over&&can('projects.update')&&(canManage||a==='EXECUTION');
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
   if(q&&!`${pt.code||''} ${pt.description||''} ${pt.annexure||''} ${pt.preferredVendor||''}`.toLowerCase().includes(q))return false;
   return true;
  });
 },[allPts,docs,sourceName,profitAnnex,profitScope,profitQ]);
 if(!fin)return null;
 const base=Math.max(1,fin.boqBasic,fin.actualCost+fin.poOpenCommitment);
 const pct=v=>Math.max(0,Math.min(100,(v/base)*100)).toFixed(1)+'%';
 const marginSeg=Math.max(0,fin.boqBasic-fin.materialCost-fin.expenses-fin.poOpenCommitment);
 const hasFilter=Boolean(profitAnnex||profitScope||profitQ.trim());
 const filtBoq=filteredPts.reduce((s,pt)=>s+(pt.boqValue||0),0);
 const filtExec=filteredPts.reduce((s,pt)=>s+(pt.executedValue||0),0);
 const filtCost=filteredPts.reduce((s,pt)=>s+(pt.actualCost||0),0);
 const filtPo=filteredPts.reduce((s,pt)=>s+(pt.poCommitted||0),0);
 return <div className="np-panel">
  <div className="np-head-small">
   <div>
    <h2><TrendingUp size={20}/> Project profitability & cost control</h2>
    <p>Live margin across self-executed raw materials, site expenses, and vendor subcontract / material PO commitments.</p>
   </div>
   <div className="np-row" style={{gap:8}}>
    <span className="np-status np-in_house">{fin.modeCounts?.IN_HOUSE||0} In-House</span>
    <span className="np-status np-subcontract">{fin.modeCounts?.SUBCONTRACT||0} Subcontract</span>
    <span className="np-status np-mixed">{fin.modeCounts?.MIXED||0} Mixed</span>
   </div>
  </div>
  <div className="np-metrics">
   <Metric label="BOQ Basic Value" value={money(fin.boqBasic)} detail={fin.awardValue?`Award / PO ${money(fin.awardValue)}`:'Contract BOQ'}/>
   <Metric label="Actual Cost Booked" value={money(fin.actualCost)} detail={`Materials ${money(fin.materialCost)} + Expenses ${money(fin.expenses)}`}/>
   <Metric label="Active Vendor POs (Excl. GST)" value={money(fin.poCommittedTotal)} detail={`Service ${money(fin.poServiceTotal)} · Material ${money(fin.poMaterialTotal)} · Open ${money(fin.poOpenCommitment)}`}/>
   <Metric label="Gross Profit on Net Billed" value={money(fin.grossProfitOnBilled)} detail={fin.grossMarginPct!==null?`Margin ${fin.grossMarginPct}% on ${money(fin.netBilled)} billed`:'No RA bills approved yet'}/>
   <Metric label="Projected Margin on BOQ" value={money(fin.projectedProfitOnBoq)} detail={fin.projectedMarginPct!==null?`${fin.projectedMarginPct}% after actual + open POs`:'—'}/>
   <Metric label="Net Cash Position" value={money(fin.netCashPosition)} detail={`In ${money(fin.cashIn)} · Out ${money(fin.cashOut)}`}/>
  </div>
  <div>
   <small style={{color:'var(--np-muted)',display:'block',marginBottom:6}}>Contract value composition (BOQ basic)</small>
   <div className="np-cost-bar" aria-label="Contract cost breakdown">
    {fin.materialCost>0&&<div className="np-cost-seg-mat" style={{width:pct(fin.materialCost)}} title={'Materials issued '+money(fin.materialCost)}/>}
    {fin.expenses>0&&<div className="np-cost-seg-exp" style={{width:pct(fin.expenses)}} title={'Site/Vendor expenses '+money(fin.expenses)}/>}
    {fin.poOpenCommitment>0&&<div className="np-cost-seg-po" style={{width:pct(fin.poOpenCommitment)}} title={'Open PO commitment '+money(fin.poOpenCommitment)}/>}
    {marginSeg>0&&<div className="np-cost-seg-margin" style={{width:pct(marginSeg)}} title={'Projected remaining margin '+money(marginSeg)}/>}
   </div>
   <div className="np-legend" style={{marginTop:8}}>
    <span><i className="np-dot np-cost-seg-mat"/> Materials issued ({money(fin.materialCost)})</span>
    <span><i className="np-dot np-cost-seg-exp"/> Expenses ({money(fin.expenses)})</span>
    <span><i className="np-dot np-cost-seg-po"/> Open PO commitments ({money(fin.poOpenCommitment)})</span>
    <span><i className="np-dot np-cost-seg-margin"/> Remaining / Margin ({money(marginSeg)})</span>
   </div>
  </div>
  <h3>Line-by-line profitability & outsourcing</h3>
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
    <input className="tp-filter-search" aria-label="Search profitability points" placeholder="Search point, description, vendor…" value={profitQ} onChange={e=>setProfitQ(e.target.value)}/>
   </div>
   {hasFilter&&<div className="tp-filter-summary">
    <span>Filtered ({filteredPts.length} of {allPts.length}): BOQ <b>{money(filtBoq)}</b> · Executed <b>{money(filtExec)}</b> · Cost <b>{money(filtCost)}</b> · Vendor POs <b>{money(filtPo)}</b></span>
    <button type="button" className="tp-source-link" onClick={()=>{setProfitAnnex('');setProfitScope('');setProfitQ('');}}>Clear filters</button>
   </div>}
  </div>}
  <div className="np-table-scroll">
   <table>
    <thead><tr><th>BOQ Point</th><th>Execution Mode</th><th>BOQ Value</th><th>Executed Value</th><th>Actual Cost</th><th>Vendor POs</th><th>Profit on Executed</th><th>Margin</th>{!closed&&canCreatePo&&<th>Procurement</th>}</tr></thead>
    <tbody>{filteredPts.map(pt=>{const ax=resolvePointAnnexure(pt,docs,sourceName);return <tr key={pt.pointId}>
     <td><div className="np-row" style={{justifyContent:'flex-start',gap:6}}><strong>{pt.code}</strong>{annexGroups.length>1&&<span className="tp-annex-badge">{ax.label}</span>}{pt.scopePart&&<span className={'tp-scope-badge tp-scope-'+pt.scopePart.toLowerCase()}>{SCOPE_PART_LABELS[pt.scopePart]||pt.scopePart}</span>}</div><p>{pt.description.slice(0,110)}</p>{pt.preferredVendor&&<small>Vendor: {pt.preferredVendor}</small>}</td>
     <td><span className={'np-status np-'+String(pt.executionMode).toLowerCase()}>{modeLabel(pt.executionMode)}</span></td>
     <td>{money(pt.boqValue)}</td>
     <td>{money(pt.executedValue)}</td>
     <td>{money(pt.actualCost)}<small className="tp-row-no">Mat {money(pt.materialCost)} · Exp {money(pt.expenses)}</small></td>
     <td>{pt.poCount>0?<>{money(pt.poCommitted)}<small className="tp-row-no">{pt.servicePoCount} Service · {pt.materialPoCount} Material</small></>:'—'}</td>
     <td className={pt.profitOnExecuted>=0?'np-good':'np-danger'}>{money(pt.profitOnExecuted)}</td>
     <td>{pt.marginPct!==null?<span className={pt.marginPct>=0?'np-good':'np-danger'}>{pt.marginPct}%</span>:'—'}</td>
     {!closed&&canCreatePo&&<td><div className="np-point-actions"><Link className="np-btn np-btn-secondary np-btn-sm" to={`/purchase/service-orders/new?project=${id}&point=${pt.pointId}`}>Service PO</Link><Link className="np-btn np-btn-secondary np-btn-sm" to={`/purchase/orders/new?project=${id}&point=${pt.pointId}`}>Material PO</Link></div></td>}
    </tr>;})}</tbody>
   </table>
  </div>
 </div>;
}

function ProjectDetail(){const {id}=useParams(),[page,setPage]=useState(1),{data,error,refresh}=useList('/projects/'+id,{page}),[tab,setTab]=useState('boq'),[busy,setBusy]=useState(false),[actionError,setActionError]=useState(''),[boqAnnex,setBoqAnnex]=useState(''),[boqScope,setBoqScope]=useState(''),[boqQuery,setBoqQuery]=useState(''),{can}=useAuth();const p=data?.project;
 const allPoints=useMemo(()=>p?.points||[],[p]);
 const docsList=useMemo(()=>data?.docs||[],[data]);
 const annexSummary=useMemo(()=>buildAnnexureSummary(allPoints,docsList,p?.sourceName||''),[allPoints,docsList,p]);
 const filteredPoints=useMemo(()=>{
  const q=boqQuery.trim().toLowerCase();
  return allPoints.filter(x=>{
   if(boqAnnex&&resolvePointAnnexure(x,docsList,p?.sourceName||'').key!==boqAnnex)return false;
   if(boqScope&&x.scopePart!==boqScope)return false;
   if(q&&!`${x.code||''} ${x.description||''} ${x.sku||''} ${x.annexure||''} ${x.source||''}`.toLowerCase().includes(q))return false;
   return true;
  });
 },[allPoints,docsList,p,boqAnnex,boqScope,boqQuery]);
 async function run(path,body){if(!path){refresh();return true;}setBusy(true);setActionError('');try{await post('/projects/'+id+path,body,{silent:true});refresh();return true;}catch(e){setActionError(err(e));return false;}finally{setBusy(false);}}
 if(error&&!p)return <Notice error>{error}</Notice>;if(!p)return <p>Loading project…</p>;
 const metrics=progressFigures(p);
 const boqGrand=boqTotalPaise(p), unattached=unattachedScopePaise(p);
 const scopeParts=summarizeProjectScopeParts(p.points,p.awardBreakdown);
 const presentScopes=Object.keys(SCOPE_PART_LABELS).filter(k=>allPoints.some(x=>x.scopePart===k));
 const activeAnnexObj=boqAnnex?annexSummary.find(g=>g.key===boqAnnex):null;
 const hasBoqFilter=Boolean(boqAnnex||boqScope||boqQuery.trim());
 const filtBasic=filteredPoints.reduce((s,x)=>s+(x.amount||0),0);
 const filtTax=filteredPoints.reduce((s,x)=>s+(Number.isSafeInteger(x.tax)?x.tax:0),0);
 const filtExec=filteredPoints.reduce((s,x)=>s+linePaise(x.executed,x.rate),0);
 const filtCost=filteredPoints.reduce((s,x)=>s+(x.materialCost||0)+(x.expenses||0),0);
 const viewer=data.viewer===true,closed=p.status==='CLOSED',fin=data.financials,executed=p.points.reduce((s,x)=>s+linePaise(x.executed,x.rate),0),budget=p.points.reduce((s,x)=>s+x.budget,0),actual=p.totalMaterial+p.totalExpense,plannedCount=p.points.filter(x=>(x.materials||[]).length).length,issuedCount=p.points.filter(x=>(x.materials||[]).length&&(x.materials||[]).every(m=>m.issued>=m.planned)).length;
 return <>
 <Link className="np-back" to="/projects"><ChevronLeft size={17}/> All projects</Link>
 <div className="np-head"><div><div className="np-kicker">{p.number}</div><h1>{p.name}</h1><p>{p.clientName} · {p.site||'Site not specified'} · BOQ rev {p.revision}</p><Status status={p.status}/></div>{can('projects.export')&&<div className="flex flex-wrap gap-2"><Button secondary onClick={()=>download('/projects/'+id+'/report',p.number+'.xlsx').catch(e=>setActionError(err(e)))}><Download size={17}/> Export XLSX</Button><Button secondary onClick={()=>download('/projects/'+id+'/report.pdf',p.number+'-summary.pdf').catch(e=>setActionError(err(e)))}><Download size={17}/> PDF summary</Button></div>}</div>
 <div className="np-metrics">{Number.isSafeInteger(p.awardValue)&&<Metric label="Award / PO contract value" value={money(p.awardValue)} detail={[awardBasisLabel(p.awardTaxBasis),unattached?'Unattached annexure scope '+money(unattached):null].filter(Boolean).join(' · ')||'Full awarded contract'}/>}<Metric label="Contract BOQ" value={money(p.contractValue)} detail={p.taxComplete?"GST "+money(p.contractTax)+" · total "+money(p.contractValue+p.contractTax):p.points.length+" points · GST not fully supplied"}/>{boqGrand!==null&&<Metric label="BOQ total (incl. GST)" value={money(boqGrand)} detail={'Basic '+money(p.contractValue)+' + GST '+money(p.contractTax)}/>}<Metric label="Executed value" value={money(executed)} detail={p.contractValue?(executed/p.contractValue*100).toFixed(1)+'% of BOQ':'—'}/>{!viewer&&<Metric label="Actual project cost" value={money(actual)} detail={'Budget '+money(budget)+(budget?' · '+(actual*100/budget).toFixed(1)+'% used':'')}/>}{!viewer&&fin&&<Metric label="Vendor PO commitments" value={money(fin.poCommittedTotal)} detail={`Service ${money(fin.poServiceTotal)} · Material ${money(fin.poMaterialTotal)}`}/>}<Metric label="Completion" value={metrics.completion}/><Metric label="Billing vs BOQ" value={metrics.billing}/><Metric label="Net billed" value={money(p.totalBilled)} detail={'Discount '+money(p.totalDiscount)}/>{!viewer&&<><Metric label="Margin on billed value" value={money(p.totalBilled-actual)} detail={fin?.grossMarginPct!==null&&fin?.grossMarginPct!==undefined?`Gross margin ${fin.grossMarginPct}%`:'Net billed minus actual cost'}/><Metric label="Material issued" value={metrics.materials} detail="Average fulfilment per planned material line"/><Metric label="Materials fulfilled" value={issuedCount+' / '+plannedCount} detail="Points with planned quantities"/><Metric label="Cash paid" value={money(p.cashOut+data.vendorCash)} detail="Tracked + posted vendor allocations"/><Metric label="Cash received (tracked)" value={money(p.cashIn)} detail={p.completionDate?'Completion '+date(p.completionDate):'No completion date'}/></>}</div>
 <div className="np-panel"><h2>Contract details</h2><div className="np-fields"><Metric label="Tender" value={p.tenderNo||"—"}/><Metric label="Award" value={p.awardNo||"—"}/><Metric label="PO" value={p.poNo||"—"}/><Metric label="Schedule" value={p.schedule||"—"}/><Metric label="Award date" value={date(p.awardDate)}/><Metric label="Completion date" value={date(p.completionDate)}/></div>{scopeParts&&<div className="tp-scope-panel" aria-label="Contract scope breakdown"><div className="tp-scope-head"><strong>Contract scope breakdown</strong><small>Traced from this project&apos;s award &amp; BOQ schedules</small></div><div className="tp-scope-grid">{scopeParts.map(s=><div key={s.part} className={'tp-scope-card tp-scope-'+s.part.toLowerCase()}><span className="tp-scope-badge">{s.label}</span>{s.awardPaise>0&&<strong>{money(s.awardPaise)}</strong>}{s.boqCount>0&&<div className="tp-scope-sub">{s.awardPaise>0?'BOQ attached: ':''}<b>{money(s.boqBasicPaise)}</b> · {s.boqCount} {s.boqCount===1?'line':'lines'}</div>}{!s.boqCount&&s.awardPaise>0&&<div className="tp-scope-sub">Awarded scope · BOQ not attached yet</div>}{s.annexures?.length>0&&<small>{s.annexures.join(', ')}</small>}</div>)}</div></div>}{p.awardBreakdown?.length>0&&<div className="np-fields">{p.awardBreakdown.map((item,idx)=><Metric key={idx} label={item.label} value={money(item.amount)} detail={[item.annexure,item.source&&item.source!==item.label?item.source:null,awardBasisLabel(p.awardTaxBasis)].filter(Boolean).join(' · ')}/>)}</div>}</div>
 <div className="np-tabs" role="tablist">{[['boq','BOQ & materials'],...(!viewer?[['profit','Profit & costing']]:[]),['docs','Documents'],['actions','Actions'],...(can('purchase.read')?[['purchases','Purchase orders']]:[]),['activity','Activity & approvals'],['money','Money flow'],...(!viewer?[['trail','Handovers & mail']]:[])].filter(([k])=>!viewer||['boq','docs'].includes(k)).map(([k,l])=><button type="button" role="tab" aria-selected={tab===k} key={k} onClick={()=>setTab(k)}>{l}</button>)}</div>
 {actionError&&<Notice error>{actionError}</Notice>}{closed&&<Notice>Project is closed. All entries and documents are read-only.</Notice>}
 {!viewer&&pendingDocuments(p.status,data.docs).length>0&&<Notice>Awaiting approval before the next stage · {pendingDocuments(p.status,data.docs).map(display).join(' · ')}</Notice>}
 {tab==='boq'&&<div className="np-panel"><div className="np-head-small"><div><h2>BOQ points</h2><p>Filter by uploaded Annexure PDF or scope part, manage raw material takeoffs (Groq AI / Store), and raise vendor POs.</p></div>{!viewer&&!closed&&can('projects.update')&&<Button secondary onClick={()=>setTab('docs')}><FileText size={15}/> Upload / view Annexure PDFs</Button>}</div>{!viewer&&!closed&&can('projects.update')&&<AiMaterialTakeoff projectId={id} points={p.points} status={p.status} onApplied={refresh}/>}<div className="tp-filter-bar" aria-label="Filter BOQ by annexure and scope">{annexSummary.length>0&&<div className="tp-filter-row"><div className="tp-filter-pills"><button type="button" className={'tp-filter-pill'+(!boqAnnex?' is-active':'')} onClick={()=>setBoqAnnex('')}>All annexures <small>({allPoints.length})</small></button>{annexSummary.map(g=><button type="button" key={g.key} className={'tp-filter-pill'+(boqAnnex===g.key?' is-active':'')} onClick={()=>setBoqAnnex(boqAnnex===g.key?'':g.key)}>{g.label} <small>({g.count} · {money(g.boqBasicPaise)})</small></button>)}</div>{activeAnnexObj?.docId&&<Button secondary onClick={()=>download('/projects/'+id+'/documents/'+activeAnnexObj.docId+'/download',activeAnnexObj.docName||activeAnnexObj.label+'.pdf').catch(e=>setActionError(err(e)))}><Download size={14}/> {activeAnnexObj.label} PDF</Button>}</div>}<div className="tp-filter-row">{presentScopes.length>0&&<div className="tp-filter-pills"><button type="button" className={'tp-filter-pill'+(!boqScope?' is-active':'')} onClick={()=>setBoqScope('')}>All scopes</button>{presentScopes.map(k=><button type="button" key={k} className={'tp-filter-pill'+(boqScope===k?' is-active':'')} onClick={()=>setBoqScope(boqScope===k?'':k)}>{SCOPE_PART_LABELS[k]} <small>({allPoints.filter(x=>x.scopePart===k).length})</small></button>)}</div>}<input className="tp-filter-search" aria-label="Search BOQ points" placeholder="Search point, description, SKU, annexure…" value={boqQuery} onChange={e=>setBoqQuery(e.target.value)}/></div>{hasBoqFilter&&<div className="tp-filter-summary"><span>Showing <b>{filteredPoints.length}</b> of {allPoints.length} lines · BOQ basic <b>{money(filtBasic)}</b>{filtTax>0?<> · GST <b>{money(filtTax)}</b> · Total <b>{money(filtBasic+filtTax)}</b></>:null} · Executed <b>{money(filtExec)}</b>{!viewer?<> · Cost <b>{money(filtCost)}</b></>:null}</span><button type="button" className="tp-source-link" onClick={()=>{setBoqAnnex('');setBoqScope('');setBoqQuery('');}}>Clear filters</button></div>}</div><div className="np-table-scroll"><table><thead><tr><th>Point / activity</th><th>Master SKU</th><th>BOQ qty</th><th>Unit</th><th>Rate</th><th>BOQ value</th><th>Executed / billed</th><th>Executed value</th>{!viewer&&<th>Budget / actual</th>}</tr></thead><tbody>{filteredPoints.map(x=>{const ax=resolvePointAnnexure(x,docsList,p.sourceName||'');return <tr key={x._id}><td><div className="np-row" style={{justifyContent:'flex-start',gap:7}}><strong>{x.code}</strong>{(annexSummary.length>1||x.annexure)&&<span className="tp-annex-badge">{ax.label}</span>}{x.scopePart&&<span className={'tp-scope-badge tp-scope-'+x.scopePart.toLowerCase()}>{SCOPE_PART_LABELS[x.scopePart]||x.scopePart}</span>}{!viewer&&<span className={'np-status np-'+String(x.executionMode||'IN_HOUSE').toLowerCase()}>{modeLabel(x.executionMode)}</span>}</div><p>{x.description}</p><small>{x.source}{!viewer&&x.preferredVendor?` · Vendor: ${x.preferredVendor}`:''}</small>{(x.materials||[]).length?<details><summary><Package size={14}/> {(x.materials||[]).length} material lines</summary>{(x.materials||[]).map(m=><p key={m.item}><b>{m.sku}</b> {m.name}: {qty(m.issued)} / {qty(m.planned)} {m.uom}{m.approvedLimit>m.planned?' · approved limit '+qty(m.approvedLimit):''}</p>)}</details>:<small style={{display:'block'}}>No approved material takeoff</small>}{!viewer&&!closed&&can('purchase.create')&&<div className="np-point-actions"><Link className="np-btn np-btn-secondary np-btn-sm" to={`/purchase/service-orders/new?project=${id}&point=${x._id}`}>Service PO</Link><Link className="np-btn np-btn-secondary np-btn-sm" to={`/purchase/orders/new?project=${id}&point=${x._id}`}>Material PO</Link></div>}</td><td>{x.sku}{x.hsnSac&&<small className="tp-row-no">HSN {x.hsnSac}</small>}</td><td>{qty(x.quantity)}</td><td>{x.uom}</td><td>{money(x.rate*100)}</td><td>{money(x.amount)}</td><td>{qty(x.executed)} / {qty(x.billed)}</td><td>{money(linePaise(x.executed,x.rate))}</td>{!viewer&&<td>{money(x.budget)} / {money(x.materialCost+x.expenses)}</td>}</tr>;})}</tbody></table>{!filteredPoints.length&&<p style={{color:'var(--np-muted)',padding:'14px 4px'}}>No BOQ points match the selected annexure/scope filter.</p>}</div></div>}
 {tab==='profit'&&!viewer&&<ProjectProfitPanel id={id} fin={fin} docs={docsList} sourceName={p.sourceName||''} closed={closed} canCreatePo={can('purchase.create')}/>}
 {tab==='purchases'&&<div className="np-panel"><div className="np-head-small"><div><h2>Project purchase orders</h2><p>Vendor commitments, receipts and billing status. Actual costs remain based on stock issues and approved expenses.</p></div>{!closed&&can('purchase.create')&&<div className="flex flex-wrap gap-2"><Link className="np-btn np-btn-primary" to={'/purchase/orders/new?project='+id}>New material PO</Link><Link className="np-btn np-btn-secondary" to={'/purchase/service-orders/new?project='+id}>New service PO</Link></div>}</div>{data.purchaseTruncated&&<Notice>Showing the latest 500 orders. Use the purchase register for older orders.</Notice>}<div className="np-table-scroll"><table><thead><tr><th>PO / supplier</th><th>BOQ point</th><th>Type</th><th>Status</th><th>Receipt</th><th>Billing</th><th>Total incl. tax</th></tr></thead><tbody>{(data.purchaseOrders||[]).map(po=><tr key={po._id}><td><Link to={'/purchase/orders/'+po._id}>{po.number}</Link><p>{po.supplier?.name}</p></td><td>{po.projectPointCode||'Project-wide'}</td><td>{po.poType}</td><td><Status status={po.status}/></td><td>{display(po.receiptStatus)}</td><td>{display(po.billingStatus)}</td><td>{money(Math.round(po.grandTotal*100))}</td></tr>)}</tbody></table></div>{!data.purchaseOrders?.length&&<p>No linked vendor purchase orders yet.</p>}{data.pendingPurchaseBills?.length>0&&<Notice>{data.pendingPurchaseBills.length} posted vendor bill(s) await project expense allocation/approval. Supplier payments are already pulled from Accounts; book the approved expense once using its existing bill.</Notice>}</div>}
 {tab==='docs'&&<Documents id={id} docs={data.docs} canManage={data.canManage} closed={closed} run={run}/>}
 {tab==='actions'&&(!closed?<ActionForm p={p} docs={data.docs} canManage={data.canManage} run={run} busy={busy}/>:<Notice>Closed project cannot be changed.</Notice>)}
 {tab==='activity'&&<div className="np-panel"><h2>Activity and approvals</h2><div className="np-docs">{data.events.map(e=><div className="np-event" key={e._id}><div><Status status={e.status}/><h3>{display(e.kind)} · {date(e.date)}</h3><p>{e.description||e.data?.reason||e.data?.number||e.data?.reference||''}</p>{e.kind==='EXPENSE'&&<small>Expense ID: {e._id}</small>}{e.kind==='EXCESS'&&<p>Planned {qty(e.data.planned)} · already used {qty(e.data.used)} · requested {qty(e.data.requested)} · excess {e.data.excess}% · proposed limit {qty(e.data.limit)}</p>}{e.kind==='ISSUE'&&<><p>{e.data.sku} · {qty(e.data.quantity)} {e.data.uom} · {e.data.ledger?.length} ledger entries</p><Button secondary onClick={()=>download('/projects/'+id+'/events/'+e._id+'/mis',e.data.slipNo+'.pdf').catch(e=>setActionError(err(e)))}><Download size={15}/> Material issue slip</Button></>}{e.kind==='RA_BILL'&&<details><summary>Bill lines · {money(e.data.net)} net</summary>{e.data.lines.map(l=><p key={l.point}>{l.code} · {qty(l.quantity)} × ₹{qty(l.rate)} = {money(l.amount)}</p>)}</details>}{e.kind==='REVISION'&&<details><summary>Revision changes</summary>{e.data.changes.map(l=><p key={l.point}>{l.code} · {qty(l.oldQuantity)} → {qty(l.quantity)} · ₹{qty(l.oldRate)} → ₹{qty(l.rate)}</p>)}</details>}{e.amount>0&&<strong>{money(e.amount)}</strong>}<AccountingHandoff event={e} project={p} run={run} busy={busy}/></div>{!closed&&e.status==='PENDING'&&can('projects.approve')&&<div className="np-row"><Button disabled={busy} onClick={()=>run('/events/'+e._id+'/decision',{decision:'APPROVE'})}>Approve</Button><Button secondary disabled={busy} onClick={()=>run('/events/'+e._id+'/decision',{decision:'REJECT'})}>Reject</Button></div>}</div>)}</div><div className="np-pager"><Button secondary disabled={page===1} onClick={()=>setPage(v=>v-1)}>Previous</Button><span>Page {page}</span><Button secondary disabled={!data.hasMore} onClick={()=>setPage(v=>v+1)}>Next</Button></div></div>}
 {tab==='money'&&<div className="np-panel"><h2><Wallet size={20}/> Cost and cash flow</h2><div className="np-metrics"><Metric label="Materials issued at actual ledger value" value={money(p.totalMaterial)}/><Metric label="Approved / booked expenses" value={money(p.totalExpense)}/><Metric label="Vendor payments linked from Accounts" value={money(data.vendorCash)}/><Metric label="Other direct tracked cash out" value={money(p.cashOut)}/></div><p>Vendor stock procurement is cash flow only; issued stock is charged once at its actual ledger value. RA bills and direct cash entries are project tracking records, not GST invoices or accounting journals.</p><h3>Posted supplier allocations</h3><div className="np-table-scroll"><table><thead><tr><th>Payment</th><th>Date</th><th>Reference</th><th>Amount</th></tr></thead><tbody>{data.moneyFlow.map((m,i)=><tr key={i}><td>{m.payment}</td><td>{date(m.date)}</td><td>{m.reference}</td><td>{money(m.amount)}</td></tr>)}</tbody></table></div>{!data.moneyFlow.length&&<p>No posted supplier payment allocations linked.</p>}</div>}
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



