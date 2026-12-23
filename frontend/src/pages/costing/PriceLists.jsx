import {useEffect, useRef, useState} from 'react';
import {
  ArrowLeft, ArrowRight, Check, ChevronRight, FileText, Plus, RefreshCw,
  ScanLine, Undo2, UploadCloud, X, ZoomIn, ZoomOut,
} from 'lucide-react';
import {api, getWorkingPlant} from '../../api/client.js';

const base='/costing/pricing';
const get=async path=>(await api.get(base+path)).data.data;
const post=async (path,data)=>(await api.post(base+path,data,{silent:true})).data.data;
const message=e=>e.response?.data?.error?.message || e.message;
const statuses={pending:'Waiting for PDF',queued:'Queued',processing:'Reading',review:'Review',published:'Published',failed:'Failed',superseded:'Replaced'};
const variants={rating:'Rating (A)',poles:'Poles',kA:'Breaking (kA)',voltage:'Voltage (V)',type:'Type',curve:'Curve'};
const kinds={LIST:'List price',NOT_PRICED:'No printed price',PRICE_ON_REQUEST:'On request',REFER_OTHER_PRICELIST:'See other list'};
const format=n=>n==null?'—':(n/100).toLocaleString('en-IN',{style:'currency',currency:'INR'});
const failIfMoved=plant=>{if(plant!==getWorkingPlant())throw Error('Plant changed. Reopen the intended plant before uploading.')};

function toPaise(value){
  if(!/^\d+(?:\.\d{1,2})?$/.test(value))return null;
  const [whole,fraction='']=value.split('.');
  const n=Number(whole+fraction.padEnd(2,'0'));
  return Number.isSafeInteger(n)&&n>0?n:null;
}

function put(url,file,progress){
  return new Promise((resolve,reject)=>{
    const xhr=new window.XMLHttpRequest();
    xhr.open('PUT',url);
    xhr.timeout=600000;
    xhr.setRequestHeader('Content-Type','application/pdf');
    xhr.upload.onprogress=e=>progress(Math.round(e.loaded*100/file.size));
    xhr.onload=()=>xhr.status>=200&&xhr.status<300?resolve():reject(Error('Upload failed. Retry this PDF.'));
    xhr.onerror=xhr.ontimeout=()=>reject(Error('Storage unavailable. Check your connection and retry.'));
    xhr.send(file);
  });
}

function Uploads({refresh,makes}){
  const [files,set]=useState([]),[sending,busy]=useState(false);
  const picker=useRef(null);
  const [notice,report]=useState("");
  function add(list){
    if(sending)return;
    const additions=Array.from(list,file=>({
      key:crypto.randomUUID(),file,plant:getWorkingPlant(),make:'',listName:file.name.replace(/\.pdf$/i,''),
      effective:'',status:'',error:''
    }));
    set(old=>[...old,...additions]);
  }
  function patch(key,values){
    set(old=>old.map(f=>f.key===key?{...f,...values}:f));
  }
  async function upload(e){
    e.preventDefault();
    busy(true);report("Checking the price service…");
    try{
      failIfMoved(files[0].plant);
      const {data}=await api.post(base+'/readiness',{},{silent:true});
      if(!data.data?.ready)throw Error('Price service is not ready. Retry before uploading.');
      report(data.data.vision?'':'Independent OCR is not configured. Check each row manually before publishing.');
      // One file at a time bounds hashing memory and isolates failures within the batch.
      for(const {key,file,plant,make,listName,effective} of files){
        const update=status=>patch(key,{status,error:''});
        try{
          failIfMoved(plant);
          update('Checking file…');
          if(!/\.pdf$/i.test(file.name)||!file.size||file.size>250*1024*1024)
            throw Error('Select a non-empty PDF up to 250 MB.');
          if(!(await file.slice(0,1024).text()).includes('%PDF-'))throw Error('No PDF header. Check the file.');
          const hash=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
          const sha256=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
          failIfMoved(plant);
          const result=await post('/upload',{make,listName,effective,name:file.name,size:file.size,sha256});
          if(result.url){
            update('Uploading…');
            await put(result.url,file,n=>update('Uploading '+n+'%'));
            failIfMoved(plant);
            update('Queueing…');
            await post('/queue',{id:result.id});
          }
          set(old=>old.filter(f=>f.key!==key));
          await refresh(result.duplicate?'This PDF is already in your lists.':'');
        }catch(err){patch(key,{status:'',error:message(err)})}
      }
    }catch(err){report(message(err))}finally{busy(false)}
  }
  return <section className="plUpload">
    <div className="plDrop" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();add(e.dataTransfer.files)}}>
      <span className="plIcon"><UploadCloud size={24}/></span>
      <div><h3>Drop price lists here</h3><small>One or more PDFs · up to 250 MB each</small></div>
      <input ref={picker} type="file" multiple accept=".pdf,application/pdf" hidden
        onChange={e=>{add(e.target.files);e.target.value=''}}/>
      <button type="button" className="primary" disabled={sending} onClick={()=>picker.current.click()}><Plus size={16}/> Choose PDFs</button>
    </div>
    {notice&&<p role="status" className="plWarn">{notice}</p>}
    {!!files.length&&<form onSubmit={upload}>
      <datalist id="plMakes">{makes.map(m=><option key={m} value={m}/>)}</datalist>
      {files.map(({key,file,make,listName,effective,error,status})=><div className="plFile" key={key}>
        <div><strong>{file.name}</strong><small role="status">{status}</small>{error&&<p role="alert">{error}</p>}</div>
        <label>Make<input required list="plMakes" value={make} maxLength={80} disabled={sending} placeholder="Manufacturer" onChange={e=>patch(key,{make:e.target.value})}/></label>
        <label>Price-list name<input required maxLength={160} value={listName} disabled={sending} onChange={e=>patch(key,{listName:e.target.value})}/></label>
        <label>Effective date<input type="date" required value={effective} disabled={sending} onChange={e=>patch(key,{effective:e.target.value})}/></label>
        <button type="button" disabled={sending} aria-label={'Remove '+file.name} onClick={()=>set(old=>old.filter(f=>f.key!==key))}><X size={15}/></button>
      </div>)}
      <div className="plBar"><small>Use the same list name for replacement editions. Use the printed effective date. Price pages may go to the configured OCR provider.</small>
        <button disabled={sending} className="primary">{sending?'Uploading…':'Upload and read ('+files.length+')'}</button>
      </div>
    </form>}
  </section>;
}

function Publication({plan,book,back,finish,run,busy,Virtual}){
  const [effective,setDate]=useState(book.effective||''),[decisions,decide]=useState({});
  const duplicates=plan.diff.filter(d=>d.action==='duplicate');
  const blocked=!effective||!plan.diff.length||duplicates.length||plan.diff.some(d=>d.action==='conflict'&&!decisions[d.code]);
  return <section>
    <div className="plBar"><button onClick={back}><ArrowLeft size={16}/> Review</button>
      <h3>Confirm publication</h3><span>{plan.diff.length} changes</span></div>
    {!!duplicates.length&&<p role="alert">Resolve duplicate parts before publishing. {duplicates.map(d=>d.code).join(', ')}</p>}
    <Virtual items={plan.diff} render={(d,i)=><div className="entry" key={d.code+i}><b>{d.code}</b> {d.action} · {format(d.before)} → {format(d.after)}
      {d.percent!=null && d.percent.toFixed(2)+'%'}
      {d.action==='conflict'&&<label>Action<select value={decisions[d.code]||''} onChange={e=>decide({...decisions,[d.code]:e.target.value})}>
        <option value="">Choose</option><option value="keep">Keep existing</option><option value="replace">Replace</option>
      </select></label>}</div>}/>
    <div className="plBar"><label>Effective date<input type="date" value={effective} disabled={!!book.effective} onChange={e=>setDate(e.target.value)}/></label>
      <button className="primary" disabled={!!blocked||busy} onClick={()=>run(async()=>{
        await post('/publish/'+book._id,{token:plan.token,effective,decisions});await finish();
      })}>Publish approved items</button></div>
  </section>;
}

function RowEditor({row:r,edit}){
  const field=(key,label)=><label key={key}>{label}<input value={r[key]??''} onChange={e=>edit({[key]:e.target.value})}/></label>;
  return <div className="plFields">
    <div className="plWide"><small>Source · {r.source.method==='ocr'?'OCR, approximate':r.source.method==='manual'?'Marked image':'PDF text'}</small>
      <p>{r.source.raw}</p>
      {r.flags.length>0&&<p className="plWarn">{r.flags.join(' · ')}</p>}</div>
    {r.source.method==='manual'&&<>
      <label className="plWide">Copy the marked row exactly<input value={r.transcript||''} onChange={e=>edit({transcript:e.target.value})}/></label>
      <label>Printed row position<input type="number" min="1" value={r.line??''} onChange={e=>edit({line:Number(e.target.value)})}/></label>
    </>}
    {field('display','Part number')}
    <label>Price (₹)<input inputMode="decimal" disabled={r.price.type!=='LIST'} value={r.rupees}
      onChange={e=>edit({rupees:e.target.value,price:{...r.price,paise:toPaise(e.target.value)}})}/></label>
    <label>Basis<select value={r.price.basis||''} onChange={e=>edit({price:{...r.price,basis:e.target.value||null}})}>
      <option value="">Check heading</option><option>LP</option><option>MRP</option></select></label>
    <label>Price status<select value={r.price.type} onChange={e=>edit({rupees:'',price:{...r.price,type:e.target.value,paise:null}})}>
      {Object.entries(kinds).map(([key,name])=><option key={key} value={key}>{name}</option>)}</select></label>
    {field('category','Category')}{field('series','Series')}{field('description','Description')}{field('unit','Unit')}
    {Object.entries({...variants,...Object.fromEntries(Object.keys(r.attributes).filter(k=>!variants[k]).map(k=>[k,k]))}).map(([k,label])=>
      <label key={k}>{label}<input value={r.attributes[k]??''} onChange={e=>{
        const attrs={...r.attributes};
        if(e.target.value)attrs[k]=e.target.value;else delete attrs[k];
        edit({attributes:attrs});
      }}/></label>)}
    {field('pack','Pack')}
    <label>Stock<select value={String(r.stock)} onChange={e=>edit({stock:e.target.value==='null'?null:e.target.value==='true'})}>
      <option value="null">Unknown</option><option value="true">Stock</option><option value="false">Non-stock</option></select></label>
    {field('gstNote','GST note')}{field('footnote','Footnote')}{field('reason','Correction reason')}
    {['manual','ocr'].includes(r.source.method)&&<label className="plWide plCheck"><input type="checkbox" checked={!!r.imageChecked}
      onChange={e=>edit({imageChecked:e.target.checked})}/>I checked this row against the original image</label>}
    <label className="plWide plCheck"><input type="checkbox" checked={r.reject} onChange={e=>edit({reject:e.target.checked})}/>Reject this row</label>
  </div>;
}

function reviewRow(r){
  const v=r.price.paise;
  return {...r,reject:r.status==='rejected',line:r.source.line,transcript:r.source.raw,
    rupees:v==null?'':Math.floor(v/100)+'.'+String(v%100).padStart(2,'0')};
}

function Review({book,refresh,close,Virtual}){
  const [pages,setPages]=useState([]),[page,choose]=useState(1),[rows,setRows]=useState([]),[focus,select]=useState(0);
  const [url,image]=useState(''),[loaded,ready]=useState(false),[zoom,scale]=useState(1);
  const [recover,mark]=useState(false),[past,history]=useState([]),[checked,confirm]=useState(false);
  const [plan,diff]=useState(null),[busy,saving]=useState(false),[error,warn]=useState(''),[retry,reload]=useState(0);
  const drag=useRef(null), paper=useRef(null), editor=useRef(null);
  const path='/'+book._id;
  const current=pages.find(p=>p.page===page);
  const done=pages.filter(p=>p.checked).length;
  const row=rows[focus],s=row?.source;
  const dirty=past.length>0;
  function canLeave(){return !dirty||window.confirm('Discard unsaved edits to this page?')}
  async function run(fn){
    warn('');saving(true);
    try{await fn()}catch(e){warn(message(e))}finally{saving(false)}
  }
  useEffect(()=>{
    let live=true;
    image('');ready(false);setRows([]);select(0);history([]);confirm(false);mark(false);warn('');
    const suffix=path+'/'+page;
    if(editor.current)editor.current.scrollTop=0;
    Promise.all([get('/pages'+path),get('/page'+suffix),get('/source'+suffix)]).then(([all,items,src])=>{
      if(live){
        setPages(all);setRows(items.map(reviewRow));image(src.url);
        select(Math.max(0,items.findIndex(r=>!r.display)));
      }
    }).catch(e=>{if(live)warn(message(e))});
    return ()=>{live=false};
  },[page,path,book.version,retry]);
  useEffect(()=>{
    if(loaded&&s&&paper.current){
      const el=paper.current;
      el.scrollTop=Math.max(0,el.scrollHeight*s.bbox[1]/s.size[1]-el.clientHeight/3);
    }
  },[loaded,s,zoom]);
  function edit(patch){
    history(old=>[...old.slice(-49),{focus,row}]);
    setRows(old=>old.map((r,i)=>i===focus?{...r,...patch}:r));confirm(false);
  }
  function undo(){
    const last=past[past.length-1];
    history(past.slice(0,-1));select(last.focus);confirm(false);
    setRows(old=>old.map((r,i)=>i===last.focus?last.row:r));
  }
  function point(e){
    const rect=e.currentTarget.getBoundingClientRect();
    return [Math.min(1,Math.max(0,(e.clientX-rect.left)/rect.width))*current.size[0],
      Math.min(1,Math.max(0,(e.clientY-rect.top)/rect.height))*current.size[1]];
  }
  function finish(e){
    if(!recover||!drag.current)return;
    const [x,y]=drag.current,[a,b]=point(e);
    drag.current=null;mark(false);
    run(async()=>{
      await post('/recover'+path+'/'+page,{version:book.version,rect:[Math.min(x,a),Math.min(y,b),Math.max(x,a),Math.max(y,b)]});
      await refresh();
    });
  }
  function approve(){
    run(async()=>{
      const invalid=rows.findIndex(r=>!r.reject&&(!r.display.trim()||!r.category.trim()||
        (r.price.type==='LIST'&&(!r.price.paise||!r.price.basis))||
        (['ocr','manual'].includes(r.source.method)&&!r.imageChecked)));
      if(invalid!==-1){
        select(invalid);
        throw Error('Check row '+(invalid+1)+'. Verify the part, category, price, basis and any image reading, or reject it.');
      }
      await post('/review'+path+'/'+page,{version:book.version,pageChecked:checked,rows});
      await refresh();
      choose(pages.find(p=>!p.checked&&p.page!==page)?.page||page);
    });
  }
  useEffect(()=>{
    const el=editor.current;
    const active=el?.querySelector('[aria-expanded="true"]');
    if(active&&focus>0)el.scrollTop+=active.getBoundingClientRect().top-el.getBoundingClientRect().top;
    else if(el)el.scrollTop=0;
  },[focus,page]);
  const [x,y,right,bottom]=s?.bbox||[];
  const err=error&&<p className="plWarn" role="alert">{error}</p>;
  if(plan)return <>{err}<Publication {...{plan,book,run,busy,Virtual}} back={()=>diff(null)} finish={async()=>{await refresh();close()}}/></>;
  return <section className="plReview">
    <div className="plBar">
      <button disabled={busy} onClick={()=>{if(canLeave())close()}}><ArrowLeft size={15}/> All lists</button>
      <div><h3>{book.make} · {book.series}</h3><small>{book.name} · {book.effective}</small></div>
      <div className="plProgress">{done}/{book.pages} checked<progress value={done} max={book.pages}/></div>
      <button className="primary" disabled={busy||dirty||done!==book.pages} onClick={()=>run(async()=>diff(await get('/diff'+path)))}>View changes</button>
    </div>
    {book.printedEffective&&book.requestedEffective!==book.printedEffective&&
      <p className="plWarn">The PDF shows {book.printedEffective}. This replaces the entered date {book.requestedEffective}. Check the original before publishing.</p>}
    <div className="plBar">
      <button aria-label="Previous page" disabled={busy||page===1} onClick={()=>{if(canLeave())choose(page-1)}}><ArrowLeft size={16}/></button>
      <select aria-label="Page" value={page} disabled={busy} onChange={e=>{if(canLeave())choose(Number(e.target.value))}}>
        {pages.map(p=><option key={p.page} value={p.page}>{p.checked?'✓ ':''}Page {p.page} · {p.count} rows{p.issues?.length?' · check':''}{p.rejected?' · '+p.rejected+' rejected':''}</option>)}
      </select>
      <button aria-label="Next page" disabled={busy||page===book.pages} onClick={()=>{if(canLeave())choose(page+1)}}><ArrowRight size={16}/></button>
      <button onClick={()=>{if(canLeave())reload(n=>n+1)}} aria-label="Refresh preview"><RefreshCw size={15}/></button>
      <button aria-label="Zoom out" disabled={zoom<=1} onClick={()=>scale(zoom-.5)}><ZoomOut size={15}/></button>
      <button aria-label="Zoom in" disabled={zoom>=3} onClick={()=>scale(zoom+.5)}><ZoomIn size={15}/></button>
      <button disabled={!loaded||dirty||busy} aria-pressed={recover} onClick={()=>mark(!recover)}><ScanLine size={15}/>{recover?'Drag over one row':'Mark missed row'}</button>
    </div>
    {err}
    <div className="split">
      <div className="plPage" ref={paper}>
        {!loaded&&<p>{error?'Preview unavailable. Refresh to retry.':'Loading page…'}</p>}
        {url&&<div className="paper" style={{width:zoom*100+'%',cursor:recover?'crosshair':'auto',touchAction:recover?'none':'auto'}}
          onPointerDown={e=>{if(recover){drag.current=point(e);e.currentTarget.setPointerCapture(e.pointerId)}}}
          onPointerCancel={()=>{drag.current=null}} onPointerUp={finish}>
          <img draggable={false} src={url} alt={'Price list page '+page} onLoad={()=>ready(true)}
            onError={()=>{ready(false);warn('Could not load the original image. Refresh the preview.')}}/>
          {s&&<mark style={{left:100*x/s.size[0]+'%',top:100*y/s.size[1]+'%',width:100*(right-x)/s.size[0]+'%',height:100*(bottom-y)/s.size[1]+'%'}}/>}
        </div>}
      </div>
      <div className="plSide">
        <div className="plBar"><h3>Page {page} · {rows.length} {rows.length===1?'row':'rows'}</h3>
          <button onClick={undo} disabled={!dirty||busy}><Undo2 size={14}/> Undo</button></div>
        <div className="reviewRows" ref={editor}>
          {current?.issues?.map((t,i)=><p className="plWarn" key={i}>{t}</p>)}
          {current&&!['text','read','skipped'].includes(current.visionStatus)&&<p className="plWarn">OCR · {current.visionStatus}. Check the image and mark missed rows.</p>}
          {current?.hints?.length>0&&<p className="plWarn">Check these references on the page · {current.hints.join(', ')}</p>}
          {!rows.length&&loaded&&<p>No rows detected. Check the page for items before confirming.</p>}
          {rows.map((r,i)=><div className="plRow" key={r._id}>
            <button className="plSummary" aria-expanded={i===focus} onClick={()=>select(i)}>
              <span><b>{r.display||'Missing part'}</b><small>Line {r.line||'—'} · {r.reject?'Rejected':r.flags.length?'Check row':r.confidence}</small></span>
              <strong>{r.price.type==='LIST'?format(r.price.paise):kinds[r.price.type]}</strong><ChevronRight size={15}/>
            </button>
            {i===focus&&<RowEditor row={r} edit={edit}/>}
          </div>)}
        </div>
        <label className="plCheck"><input type="checkbox" disabled={!loaded||busy} checked={checked} onChange={e=>confirm(e.target.checked)}/>
          {rows.length?'I verified the rows and checked for omissions.':'I checked that this page has no items.'}</label>
        <button className="primary" disabled={!loaded||!checked||busy} onClick={approve}><Check size={16}/>
          {rows.length?'Approve page':'Confirm empty page'}</button>
      </div>
    </div>
  </section>;
}

export default function PriceLists({makes,Virtual}){
  const [books,set]=useState([]),[id,open]=useState(''),[offset,skip]=useState(0);
  const [error,warn]=useState(''),[notice,note]=useState(''),[loaded,ready]=useState(false);
  const generation=useRef(0);
  async function refresh(info=''){
    const version=++generation.current;
    try{
      const data=await get('/books?offset='+offset);
      if(version===generation.current){set(data);warn('');note(info);ready(true)}
    }catch(e){if(version===generation.current)warn(message(e))}
  }
  useEffect(()=>{refresh();return ()=>{generation.current++}},[offset]);
  const reading=books.some(b=>['queued','processing'].includes(b.status));
  useEffect(()=>{
    if(!reading)return;
    const poll=setInterval(()=>refresh(),4000);
    return ()=>clearInterval(poll);
  },[reading,offset]);
  const book=books.find(b=>b._id===id);
  return <div className="pl">
    {error&&<p role="alert">{error} <button onClick={()=>refresh()}>Retry</button></p>}
    {notice&&<p role="status">{notice}</p>}
    <div hidden={!!book&&book.status==='review'}><Uploads {...{refresh,makes}}/></div>
    {book?.status==='review'?<Review key={id} {...{book,refresh,Virtual}} close={()=>open('')}/>:<section>
      <div className="plBar"><h3>Price lists</h3><button onClick={()=>refresh()} aria-label="Refresh lists"><RefreshCw size={15}/></button></div>
      {!books.length&&<p>{loaded?'No price lists here yet. Upload PDFs to check their rows before publishing.':'Loading lists…'}</p>}
      {books.map(b=><div className="plBook" key={b._id}>
        <span className="plIcon"><FileText size={20}/></span>
        <div><strong>{b.make} · {b.series}</strong><small>{b.name} · {b.effective||'Check date'}</small></div>
        <div><b>{statuses[b.status]}</b>
          {b.pages&&<small>{b.processed??b.pages}/{b.pages} pages · {b.rowCount??'—'} rows · {b.failedPages||0} failed · {b.issues||0} issues</small>}
          {b.error&&<small className="plWarn">{b.error}</small>}</div>
        {b.status==='review'&&(b.failedPages?<button onClick={async()=>{
          try{await post('/retry/'+b._id,{});await refresh()}catch(e){warn(message(e))}
        }}>Retry import</button>:<button aria-label={'Review '+b.make+' '+b.series} onClick={()=>open(b._id)}>Review <ChevronRight size={15}/></button>)}
      </div>)}
      {(offset>0||books.length===100)&&<div className="plBar">
        <button disabled={!offset} onClick={()=>skip(offset-100)}>Previous</button>
        <button disabled={books.length<100} onClick={()=>skip(offset+100)}>Next</button></div>}
    </section>}
  </div>;
}
