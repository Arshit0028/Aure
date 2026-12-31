import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronLeft, Download, FileText, X } from 'lucide-react';
import { api, upload } from '../../api/client.js';
import { useAuth } from '../../context/AuthContext.jsx';
import './tenderReader.css';

const path='/projects/reader';
const get=async (url,signal)=>(await api.get(url,{direct:true,silent:true,signal})).data.data;
const message=error=>error.message || 'Request failed. Please retry.';
const lineRange=c=>c.endLine && c.endLine!==c.line ? c.line+'–'+c.endLine : c.line || '—';
const tabs=['Summary','Works','BOQ','Dates','Issues'];
const labels={work:'Work',boq:'BOQ row',otherDate:'Other date',corrigendum:'Corrigendum',annexure:'Annexure'};
const pageSize=56;

function Source({url,cell,total,onClose}) {
  const modal=useRef(null), first=useRef(null);
  const [number,setNumber]=useState(cell.page), [data,setData]=useState(null), [error,setError]=useState('');
  useEffect(()=>{modal.current.showModal();},[]);
  useEffect(()=>{
    const controller=new AbortController();
    setData(null);
    setError('');
    get(url+'/page/'+number,controller.signal).then(setData).catch(e=>{
      if (!controller.signal.aborted) setError(message(e));
    });
    return ()=>controller.abort();
  },[url,number]);
  const selected=number===cell.page;
  const highlight=l=>selected && !!cell.line && l.line>=cell.line && l.line<=(cell.endLine||cell.line);
  return <dialog className="tr-source" ref={modal} aria-label="Tender source" onClose={onClose}>
    <header>
      <button disabled={number===1 || !data && !error} onClick={()=>setNumber(n=>n-1)}>Previous</button>
      <strong>{data?.documentName ? data.documentName+' · ' : ''}Page <select aria-label="Source page" value={number} disabled={!data && !error} onChange={e=>setNumber(Number(e.target.value))}>
        {Array.from({length:total},(_,i)=><option key={i} value={i+1}>{i+1}</option>)}
      </select> of {total}{data?.documentName && data.localPage ? ' (Doc p.'+data.localPage+'/'+(data.documentPages||total)+')' : ''}{selected && cell.line?' · Line '+lineRange(cell):''}</strong>
      <button disabled={number===total || !data && !error} onClick={()=>setNumber(n=>n+1)}>Next</button>
      <button aria-label="Close source" onClick={()=>modal.current.close()}><X size={18}/></button>
    </header>
    {error && <p role="alert">{error}</p>}
    {selected && cell.label && <p>{cell.label} · {cell.value || cell.source || 'Check original page'} {cell.confidence && ' · '+cell.confidence}</p>}
    {data ? <div key={number} className="tr-scroll">
      <div className="tr-page">
        <img alt={'Original tender page '+number} src={'data:image/jpeg;base64,'+data.image}
          onLoad={()=>first.current?.scrollIntoView({block:'center'})}/>
        {data.lines.filter(highlight).map(({line,bbox:[x,y,right,bottom]})=>
          <span key={line} ref={line===cell.line?first:null} data-line={line} style={{
            left:x*100+'%',top:y*100+'%',width:(right-x)*100+'%',height:(bottom-y)*100+'%'
          }}/>)}
      </div>
      <details><summary>Numbered text · {data.lines.length} lines</summary>
        {data.lines.map(l=><p key={l.line}><b>{l.line} </b>{highlight(l)?<mark>{l.text}</mark>:l.text}</p>)}
      </details>
    </div> : !error && <p role="status">Rendering page…</p>}
  </dialog>;
}

function entries(report,tab) {
  const rows=kind=>(report.rows||[]).filter(r=>r.kind===kind).flatMap(row=>row.cells.map(cell=>({...cell,
    group:labels[kind]+' '+row.number,range:row.start===row.end?row.start:row.start+' – '+row.end
  })));
  switch (tab) {
    case 'Summary': return [...(report.summary||[]),...rows('corrigendum'),...rows('annexure')];
    case 'Works': return rows('work');
    case 'BOQ': return rows('boq');
    case 'Dates': return [...(report.dates||[]),...rows('otherDate')];
    default: return report.issues||[];
  }
}

function Review({result,url,canExport}) {
  const {report,total,failures}=result;
  const [tab,setTab]=useState('Summary'), [offset,setOffset]=useState(0);
  const [selected,setSelected]=useState(null), [download,setDownload]=useState(false), [error,setError]=useState('');
  const rows=useMemo(()=>entries(report,tab),[report,tab]);
  function show(key) { setTab(key); setOffset(0); }
  async function exportExcel() {
    setDownload(true); setError('');
    try {
      const {data}=await api.get(url+'/excel',{direct:true,responseType:'blob',silent:true});
      const a=document.createElement('a');
      a.href=URL.createObjectURL(data); a.download='tender-review.xlsx'; a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),30000);
    } catch(e) {
      setError(message(e));
    } finally { setDownload(false); }
  }
  const estimate=report.summary.filter(c=>c.name==='estimatedTenderValue' && c.value);
  const award=report.summary.filter(c=>c.name==='awardPrice' && c.value);
  const docs=report.documents||result.documents||[];
  const annex=report.annexures;
  return <section className="tr-results" aria-label="Tender results">
    {failures.length>0 && <p role="alert">Incomplete review · {failures.length} failed. {failures[0].message} <button onClick={()=>show('Issues')}>See failed pages</button></p>}
    <div className="tr-stats">
      {award.length>0 && <div><span>Award price</span><strong>{award.some(c=>c.status==='Conflict')?'Conflicting values':award[0].value}</strong></div>}
      <div><span>Estimated tender value</span><strong>{estimate.length ? estimate.some(c=>c.status==='Conflict')?'Conflicting values':estimate[0].value : 'Not found'}</strong></div>
      <div><span>Calculated BOQ sum</span><strong>{report.total??'Unavailable'}</strong></div>
      <div><span>BOQ rows</span><strong>{report.boqCount}</strong></div>
      <button className="np-btn np-btn-secondary" onClick={()=>setSelected({page:1})}>Browse pages</button>
      {canExport && <button className="np-btn np-btn-secondary" disabled={download} onClick={exportExcel}><Download size={16}/> {download?'Preparing…':'Export to Excel'}</button>}
    </div>
    {(docs.length>1 || annex?.referenced?.length>0 || annex?.missing?.length>0) && <div className="tr-package">
      {docs.length>0 && <div className="tr-doc-pills">{docs.map(d=><button key={d.index} type="button" onClick={()=>setSelected({page:d.startPage||1})}>
        <strong>{d.name}</strong>
        <small>{d.pages}p · {d.boqCount||0} BOQ{d.subtotal?' · ₹ '+d.subtotal:''}{d.annexures?.length?' · Annex '+d.annexures.join(', '):''}</small>
      </button>)}</div>}
      {annex?.missing?.length>0 && <p role="alert">Missing annexure PDFs: {annex.missing.map(a=>'Annexure '+a).join(', ')}. Upload them in the same package to verify all prices.</p>}
    </div>}
    {error && <p role="alert">{error}</p>}
    <nav aria-label="Tender sections">{tabs.map(t=><button key={t} aria-pressed={tab===t} onClick={()=>show(t)}>
      {t}{t==='Issues'?' ('+report.issues.length+')':''}</button>)}</nav>
    <p>Choose a cited row to check the original. Text matches confirm wording only. Verify OCR and any changes before use.</p>
    {!rows.length ? <p>{tab==='Issues'?'No issues flagged.':'Not found'}</p> :
      <div className="tr-table" key={tab+offset}><table>
        <thead><tr>{['Field','Value','Page','Line','Source text','Normalized','Evidence'].map(k=><th key={k}>{k}</th>)}</tr></thead>
        <tbody>{rows.slice(offset,offset+pageSize).map((c,i)=>
          <tr key={i} className={c.page?'tr-link':''} onClick={()=>c.page && setSelected(c)}>
            <td>{c.group && <small>{c.group} · {c.range}</small>}{c.page?<button >{c.label}</button>:c.label}</td>
            <td><strong>{c.value ?? (c.status==='Not found'?'Not found':'—')}</strong></td>
            <td>{docs.length>1 && c.docName ? `${c.docName} p.${c.localPage||c.page}` : c.page??'—'}</td><td>{lineRange(c)}</td><td>{c.source||'—'}</td>
            <td>{c.normalized??'—'}</td>
            <td>{c.confidence||'—'}{['Conflict','Review'].includes(c.status) && <small>{c.status}</small>}</td>
          </tr>)}</tbody>
      </table></div>}
    {rows.length>pageSize && <div className="np-pager">
      <button disabled={!offset} onClick={()=>setOffset(n=>n-pageSize)}>Previous</button>
      <span>{offset+1}–{Math.min(rows.length,offset+pageSize)} of {rows.length} fields</span>
      <button disabled={offset+pageSize>=rows.length} onClick={()=>setOffset(n=>n+pageSize)}>Next</button>
    </div>}
    {selected && <Source cell={selected} url={url} total={total} onClose={()=>setSelected(null)}/>}
  </section>;
}

export default function TenderReader() {
  const {can}=useAuth();
  const [files,setFiles]=useState([]), [provider,setProvider]=useState('openai'), [consent,setConsent]=useState(false);
  const [caps,setCaps]=useState(null);
  const [percent,setPercent]=useState(null), [job,setJob]=useState(null), [result,setResult]=useState(null);
  const [error,setError]=useState(''), [watch,setWatch]=useState(false);
  const password=useRef(null), chosenByUser=useRef(false);
  const url=job && path+'/'+job.id;
  const busy=percent!==null || watch;
  useEffect(()=>{
    const ctl=new AbortController();
    get(path+'/capabilities',ctl.signal).then(data=>{
      if (!ctl.signal.aborted && data && !Array.isArray(data) && typeof data.groq==='boolean') {
        setCaps(data);
        if (!chosenByUser.current && !data.openai && data.groq) setProvider('groq');
      }
    }).catch(()=>{});
    return ()=>ctl.abort();
  },[]);
  useEffect(()=>{
    if (!url || !watch) return;
    const ctl=new AbortController();
    let timer;
    async function poll() {
      try {
        const status=await get(url,ctl.signal);
        if (ctl.signal.aborted) return;
        setJob(status);
        if (status.state==='reading') { timer=setTimeout(poll,1750); return; }
        if (status.state==='error') setError(status.error);
        else setResult(await get(url+'/report',ctl.signal));
        setWatch(false);
      } catch (e) {
        if (!ctl.signal.aborted) { setError(message(e)); setWatch(false); }
      }
    }
    poll();
    return ()=>{ctl.abort();clearTimeout(timer);};
  },[url,watch]);
  function reset() { setConsent(false); setResult(null); setJob(null); setError(''); }
  async function read(event) {
    event.preventDefault();
    if (!files.length || !consent || busy) return;
    if (files.length>8) { setError('Choose one to eight PDFs.'); return; }
    if (files.some(f=>f.size>32*1024*1024)) { setError('Each PDF must be no larger than 32 MB.'); return; }
    if (files.reduce((s,f)=>s+f.size,0)>64*1024*1024) { setError('Combined PDFs must be no larger than 64 MB.'); return; }
    const body=new FormData();
    files.forEach(f=>body.append('file',f));
    body.append('provider',provider); body.append('consent','yes');
    if (password.current.value) body.append('password',password.current.value);
    password.current.value='';
    reset(); setPercent(0);
    try {
      const {data}=await upload(path,body,setPercent,{silent:true});
      setJob(data); setWatch(true);
    } catch (e) { setError(message(e)); }
    finally { setPercent(null); }
  }
  async function stop() {
    setWatch(false);
    try { await api.delete(url,{silent:true}); reset(); }
    catch (e) { setError(message(e)); }
  }
  if (!can('projects.create') && !can('projects.import')) return <p role="alert">Tender reading requires project create or import access.</p>;
  const name=provider==='openai'?'OpenAI':'Groq';
  const configured=caps ? caps[provider] : null;
  return <div className="tr-reader">
    <Link className="np-back" to="/projects"><ChevronLeft size={16}/> Projects</Link>
    <div className="np-head"><div><h1>Tender reader</h1><p>Read one or more tender, award, and annexure PDFs before creating a project. Your project and BOQ remain unchanged.</p></div>
      {can('projects.create') && <Link className="np-btn np-btn-secondary" to="/projects/new">Project import</Link>}
    </div>
    <form className="tr-form" onSubmit={read}>
      <div className="tr-controls">
        <label>Tender, award &amp; annexure PDFs (1–8 files · 32 MB each · 64 MB total)<input type="file" multiple accept=".pdf,application/pdf" disabled={busy} required
          onChange={e=>{setFiles(Array.from(e.target.files||[]));password.current.value='';reset();}}/></label>
        <label>Provider<select value={provider} disabled={busy} onChange={e=>{chosenByUser.current=true;setProvider(e.target.value);reset();}}>
          <option value="openai">OpenAI</option><option value="groq">Groq</option></select></label>
        <label>PDF password, if needed<input ref={password} type="password" autoComplete="off" disabled={busy}/></label>
        <button className="np-btn np-btn-primary" disabled={busy || !files.length || !consent}><FileText size={16}/>{job?.failed?'Resume PDFs':files.length>1?'Read full package':'Read full PDF'}</button>
      </div>
      {files.length>1 && <small>Selected ({files.length} PDFs): {files.map(f=>f.name).join(' · ')}</small>}
      {configured===false && <p role="alert">{name} is not configured on the backend server. Set {provider==='groq'?'GROQ_API_KEY':'OPENAI_API_KEY'} or choose another provider.</p>}
      <label className="tr-consent"><input type="checkbox" required checked={consent} disabled={busy}
        onChange={e=>setConsent(e.target.checked)}/>I can share all text and full scanned or unclear pages with {name} for extraction. API usage may incur charges.</label>
      <p>Page results are saved for 24 hours. The original preview expires after 30 minutes of inactivity. Choose the same PDFs and provider to resume. Re-enter the password for protected files.</p>
    </form>
    {percent!==null && <div role="status">Uploading · {percent}%<progress value={percent} max={100}/></div>}
    {job && <div role="status" className="tr-progress">
      <span>{job.total?job.total+' total · '+job.processed+' processed · '+job.failed+' failed · '+job.resumed+' reused':job.state==='error'?'Could not open PDF':'Opening PDF…'}</span>
      {job.state==='reading' && <progress max={job.total||1} value={job.total?job.processed+job.failed:undefined}/>}
      {job.state==='reading' && <button onClick={stop}>Stop</button>}
      {result && <button onClick={stop}>Close review</button>}
    </div>}
    {error && <p role="alert">{error} {job && !busy && job.state!=='error' && <button onClick={()=>{setWatch(true);setError('');}}>Retry status</button>}</p>}
    {result && <Review result={result} url={url} canExport={can('projects.export')}/>}
  </div>;
}
