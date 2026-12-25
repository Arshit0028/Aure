import { useRef, useState } from 'react';
import { ArrowDown, ArrowUpFromLine, ChevronRight, FileText, FolderOpen, Info, ListChecks, Pencil, UploadCloud } from 'lucide-react';
import { AssistantResult } from './TenderChecks.jsx';
import './preview.css';

const format = new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'});
const roleNames = {SCHEDULE:'Priced schedule',AWARD:'Award letter',FREE_SUPPLY:'Free supply',QUANTITY_LIST:'Quantity list',REVIEW:'Manual review'};

export function TenderUpload({onSelect,busy,progress,compact=false,replace=false}) {
  const input=useRef(null);
  const useGroq=useRef(false);
  const [vision,setVision]=useState(true);
  function choose(assisted) {
    useGroq.current=assisted;
    input.current.click();
  }
  const [over,setOver]=useState(false);
  const select=(files,assisted=false)=>{
    setOver(false);
    if(!busy&&files.length){
      onSelect(Array.from(files),assisted,assisted && vision);
    }
  };
  return <div className={'tp-upload'+(compact?' compact':'')+(over?' over':'')}
    onDragOver={e=>{e.preventDefault();if(!busy)setOver(true);}}
    onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget))setOver(false);}}
    onDrop={e=>{e.preventDefault();select(e.dataTransfer.files);}}>
    <input hidden ref={input} type="file" aria-label="Tender documents" multiple accept=".pdf,.xlsx,.xls,.csv" disabled={busy}
      onChange={e=>{select(e.target.files,useGroq.current);useGroq.current=false;e.target.value='';}}/>
    {busy&&progress!==null?<div role="status" className="tp-progress">
      <progress aria-label="Preparing preview" max="100" value={progress<100?progress:undefined}/>
      <strong>{progress<100?'Uploading files · '+progress+'%':'Preparing your project preview'}</strong>
      <span>Reading schedules, BOQ tables and matching award references…</span>
    </div>:<>
      {!compact&&<><span className="tp-icon"><UploadCloud size={34}/></span>
        <h2>Drop your tender files here</h2>
        <p>Upload the priced schedule and any award letters for one tender.</p></>}
      <div className="tp-read-options">
      <button type="button" className="np-btn np-btn-primary" disabled={busy} onClick={()=>choose(true)}>
        <ArrowUpFromLine size={16}/>{compact?'Choose package with Groq':'Read with Groq'}</button>
      <button type="button" className="np-btn np-btn-secondary" disabled={busy} onClick={()=>choose(false)}>
        <ArrowUpFromLine size={16}/>{compact?(replace?'Replace files':'Add files'):'Choose local files'}</button>
      </div>
      <small>Groq receives selected PDF text and table headings from the {compact?'whole draft, including retained files':'chosen files'} for project and BOQ suggestions. Drag and drop uses local OCR only.</small>
      <label className="np-check">
        <input type="checkbox" disabled={busy} checked={vision} onChange={e=>setVision(e.target.checked)}/>
        Also read scanned PDF pages with Groq Vision (fast AI reading for up to 60 pages per file{compact?' including retained PDFs':''}; uncheck for local scan OCR only). Use only for documents approved for external review.
      </label>
      <small>PDF, Excel or CSV · Up to 8 files · 32 MB each · 64 MB total</small>
    </>}
  </div>;
}

export default function ProjectPreview({inspection,header,awardValue='',awardTaxBasis='UNSPECIFIED',rows,blocked,pendingRounding,autoRenumbered=0,openFiles,edit,review,showSource,busy}){
  const sources=inspection.sources||[];
  const scanned=inspection.coverage?.filter(page=>page.ocr).length||0;
  const inferred=inspection.coverage?.reduce((n,page)=>n+(page.learned?.length||0),0)||0;
  const pending=rows.filter(row=>row.scanConflict&&!row.scanVerified||row.referenceCheck&&!row.pointVerified).length;
  const missing=inspection.missingAnnexures||[];
  const total=inspection.awardTotal;
  const breakdown=inspection.awardBreakdown;
  const awardParts=inspection.awardParts||[];
  const scopeSummary=inspection.scopeSummary||[];
  const printed=inspection.declaredTotal;
  const parseNum=v=>{const s=String(v??'').replace(/,/g,'').trim();return s!==''&&Number.isFinite(Number(s))?Number(s):NaN;};
  const awardNum=parseNum(awardValue||breakdown?.combined||total);
  const effectiveBasis=awardTaxBasis&&awardTaxBasis!=='UNSPECIFIED'?awardTaxBasis:(inspection.awardTaxBasis||'UNSPECIFIED');
  const basisLabel=effectiveBasis==='INCL_GST'?'Incl. GST':effectiveBasis==='EXCL_GST'?'Excl. GST':'From award / PO';
  const boqBasic=parseNum(printed);
  const boqTax=parseNum(inspection.declaredTax);
  const boqTotalIncl=Number.isFinite(boqBasic)&&Number.isFinite(boqTax)?boqBasic+boqTax:NaN;
  const comparableBoq=effectiveBasis==='EXCL_GST'?boqBasic:(Number.isFinite(boqTotalIncl)?boqTotalIncl:boqBasic);
  const unattachedScope=Number.isFinite(awardNum)&&Number.isFinite(comparableBoq)&&awardNum-comparableBoq>0.01?awardNum-comparableBoq:NaN;
  const title=header.name||header.tenderNo||header.awardNo||header.poNo||'Project name required';
  return <section className="tp-preview" aria-label="Project preview" data-testid="project-preview">
    <header className="tp-heading">
      <div className="tp-meta"><span className="tp-tag">Draft preview</span>{header.tenderNo&&<span>{header.tenderNo}</span>}</div>
      <button type="button" onClick={edit} disabled={busy}><Pencil size={14}/> Edit details</button>
    </header>
    <h1>{title}</h1>
    <p className="tp-client">{[header.clientName,header.site].filter(Boolean).join(' · ')||'Add the client and site in project details.'}</p>
    <div className="tp-stats">
      {Number.isFinite(awardNum)&&<div>
        <span>{breakdown?.items?.length?'Combined award / PO value':'Award / PO value'}</span>
        <strong>{format.format(awardNum)}</strong>
        <small>{basisLabel}{breakdown?.items?.length?' · '+breakdown.items.map(i=>i.name.replace(/\.pdf$/i,'').slice(0,26)+' '+format.format(i.amount)).join(' + '):''}</small>
      </div>}
      <div>
        <span>Printed BOQ subtotal</span>
        <strong>{Number.isFinite(boqBasic)?format.format(boqBasic):'Check source'}</strong>
        <small>Excluding GST{Number.isFinite(boqTax)?' · GST '+format.format(boqTax):''}</small>
      </div>
      {Number.isFinite(boqTotalIncl)&&<div>
        <span>Imported BOQ total</span>
        <strong>{format.format(boqTotalIncl)}</strong>
        <small>Including GST{Number.isFinite(unattachedScope)?' · Remaining scope '+format.format(unattachedScope):''}</small>
      </div>}
      <div><span>Work and material lines</span><strong>{rows.length}</strong><small>{blocked?blocked+' need correction':'Verify against originals'}{pendingRounding?' · '+pendingRounding+' rounded rates':''}</small></div>
    </div>
    {scopeSummary.length>0&&<div className="tp-scope-panel" aria-label="Detected contract scope breakdown">
      <div className="tp-scope-head">
        <strong>Detected contract scope parts</strong>
        <small>Auto-traced from this tender&apos;s documents only</small>
      </div>
      <div className="tp-scope-grid">
        {scopeSummary.map(s=><div key={s.part} className={'tp-scope-card tp-scope-'+s.part.toLowerCase()}>
          <span className="tp-scope-badge">{s.label}</span>
          {s.awardPaise>0&&<strong>{format.format(s.awardPaise/100)}</strong>}
          {s.boqCount>0&&<div className="tp-scope-sub">
            {s.awardPaise>0?'BOQ attached: ':''}<b>{format.format(s.boqBasicPaise/100)}</b> · {s.boqCount} {s.boqCount===1?'line':'lines'}
          </div>}
          {!s.boqCount&&s.awardPaise>0&&<div className="tp-scope-sub">Awarded schedule · BOQ not attached yet</div>}
          {s.annexures?.length>0&&<small>{s.annexures.join(', ')}</small>}
        </div>)}
      </div>
      {awardParts.length>1&&<div className="tp-award-parts">
        {awardParts.map((ap,i)=><span key={i} className="tp-award-chip">{ap.label}: <b>{format.format(Number(ap.amount))}</b></span>)}
      </div>}
    </div>}
    {autoRenumbered>0&&<div className="tp-scan-summary" role="status">
      <Info size={18} aria-hidden="true"/>
      <div><strong>Preserved {autoRenumbered} repeated tender {autoRenumbered===1?'line':'lines'} with unique point codes</strong>
        <p>Government and multi-section tenders often reuse serial numbers across sections. All {rows.length} BOQ lines were kept without data loss.</p>
      </div>
    </div>}
    <AssistantResult assistant={inspection.assistant}/>
    {Number.isFinite(unattachedScope)&&<div className="tp-note" role="status"><Info size={19}/><div><strong>Award / PO value includes additional annexure scope ({format.format(unattachedScope)})</strong>
      <p>Full Award / PO value ({format.format(awardNum)}, {basisLabel}) will be saved on the project alongside the attached BOQ schedule ({format.format(comparableBoq)}).</p></div></div>}
    {(scanned>0||inferred>0)&&<div className="tp-scan-summary">
      <ListChecks size={18} aria-hidden="true"/>
      <div><strong>PDF and table checks</strong>
        <p>{[scanned>0&&scanned+' scanned page'+(scanned===1?'':'s'),inferred>0&&inferred+' suggested table layout'+(inferred===1?'':'s'),pending>0&&pending+' lines with conflicting readings'].filter(Boolean).join(' · ')}</p>
        <small>Compare the draft with each original. OCR can misread item numbers, descriptions and amounts.</small>
      </div>
      <button type="button" onClick={review} disabled={busy}>Review lines</button>
    </div>}
    {missing.length>0&&<div className="tp-note" role="status"><Info size={19}/><div><strong>{missing.length===1?'Annexure ':'Annexures '}{missing.join(', ')} not matched</strong>
      <p>You can continue with the available files. No amount was added for missing work.</p></div></div>}
    <div className="tp-doc-head"><h2>Source documents</h2><button type="button" onClick={openFiles} disabled={busy}><FolderOpen size={15}/> Manage files</button></div>
    <div className="tp-doc-list">{sources.map(s=>{
      const count=sources.length===1?rows.length:rows.filter(r=>r.source?.startsWith(s.id+' / ')).length;
      return <button type="button" key={s.id} disabled={busy} onClick={()=>showSource(s)} className="tp-source">
        <span className="tp-file"><FileText size={19}/></span>
        <span className="tp-label"><b>{s.name}</b><small>{roleNames[s.role]||'Review'} · {s.pages} {s.pages===1?'page / sheet':'pages / sheets'}</small></span>
        <span>{count?count+(count===1?' line':' lines'):['AWARD','QUANTITY_LIST','FREE_SUPPLY'].includes(s.role)?'Reference':'Check file'}</span><ChevronRight size={16}/>
      </button>;
    })}</div>
    <footer><span><ListChecks size={17}/> Preview only. Nothing has been posted.</span>
      <button type="button" className="np-btn np-btn-primary" onClick={review} disabled={busy}>Review BOQ <ArrowDown size={15}/></button></footer>
  </section>;
}

