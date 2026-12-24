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

export default function ProjectPreview({inspection,header,rows,blocked,pendingRounding,openFiles,edit,review,showSource,busy}){
  const sources=inspection.sources||[];
  const scanned=inspection.coverage?.filter(page=>page.ocr).length||0;
  const inferred=inspection.coverage?.reduce((n,page)=>n+(page.learned?.length||0),0)||0;
  const pending=rows.filter(row=>row.scanConflict&&!row.scanVerified||row.referenceCheck&&!row.pointVerified).length;
  const missing=inspection.missingAnnexures||[];
  const total=inspection.awardTotal;
  const breakdown=inspection.awardBreakdown;
  const printed=inspection.declaredTotal;
  const title=header.name||header.tenderNo||header.awardNo||header.poNo||'Project name required';
  return <section className="tp-preview" aria-label="Project preview" data-testid="project-preview">
    <header className="tp-heading">
      <div className="tp-meta"><span className="tp-tag">Draft preview</span>{header.tenderNo&&<span>{header.tenderNo}</span>}</div>
      <button type="button" onClick={edit} disabled={busy}><Pencil size={14}/> Edit details</button>
    </header>
    <h1>{title}</h1>
    <p className="tp-client">{[header.clientName,header.site].filter(Boolean).join(' · ')||'Add the client and site in project details.'}</p>
    <div className="tp-stats">
      {total?<div><span>Award value</span><strong>{format.format(total)}</strong><small>From award letter</small></div>
        :breakdown?.items?.length?<div><span>Combined award value</span><strong>{format.format(breakdown.combined)}</strong><small>{breakdown.items.map(i=>i.name.replace(/\.pdf$/i,'').slice(0,28)+' '+format.format(i.amount)).join(' · ')}</small></div>:null}
      <div><span>Printed BOQ subtotal</span><strong>{printed?format.format(String(printed).replace(/,/g,'')):'Check source'}</strong><small>Excluding GST</small></div>
      <div><span>Work and material lines</span><strong>{rows.length}</strong><small>{blocked?blocked+' need correction':'Verify against originals'}{pendingRounding?' · '+pendingRounding+' rounded rates':''}</small></div>
    </div>
    <AssistantResult assistant={inspection.assistant}/>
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

