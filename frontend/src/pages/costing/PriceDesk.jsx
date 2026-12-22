import {useEffect,useState,useRef} from 'react';
import {api} from '../../api/client.js';
import {useAuth} from '../../context/AuthContext.jsx';
import './priceDesk.css';

const makes=['Siemens','ABB','Schneider','L&K','Havells'];
const base='/costing/pricing';
const get=async url=>(await api.get(base+url)).data.data;
const post=async (url,data)=>(await api.post(base+url,data)).data.data;
const amount=n=>n==null?'—':(n/100).toLocaleString('en-IN',{style:'currency',currency:'INR'});
const labels={NOT_PRICED:'Not priced',PRICE_ON_REQUEST:'Price on request',REFER_OTHER_PRICELIST:'Refer other price list'};
const price=r=>r.price.paise==null?labels[r.price.type]:amount(r.price.paise)+' '+r.price.basis;
const options=list=>list.map(m=><option key={m}>{m}</option>);
const net=c=>c.price.paise==null?null:Number((globalThis.BigInt(c.price.paise)*globalThis.BigInt(10000-c.bps)+5000n)/10000n);

function Virtual({items,render}){
 const [start,set]=useState(0);
 const offset=Math.min(start,Math.max(0,items.length-6));
 return <div className="virtual" onScroll={e=>set(Math.floor(e.currentTarget.scrollTop/68))}>
  <div style={{height:items.length*68}}><div style={{transform:'translateY('+offset*68+'px)'}}>
  {items.slice(offset,offset+8).map(render)}</div></div></div>;
}

function Review({book,refresh,run}){
 const [pages,setPages]=useState([]),[page,select]=useState(1),[rows,setRows]=useState([]);
 const [url,image]=useState(''),[focus,highlight]=useState(0),[plan,diff]=useState(null);
 const [effective,date]=useState(book.effective||''),[decisions,decide]=useState({});
 const path='/'+book._id;
 useEffect(()=>{
  let live=true;
  image('');setRows([]);highlight(0);
  run(async()=>{
   const [all,items,src]=await Promise.all([get('/pages'+path),get('/page'+path+'/'+page),get('/source'+path+'/'+page)]);
   if(live){setPages(all);highlight(Math.max(0,items.findIndex(r=>!r.display)));setRows(items.map(r=>({...r,reject:r.status==='rejected',specs:JSON.stringify(r.attributes)})));image(src.url)}
  });
  return ()=>{live=false};
 },[page,book.version]);
 const drag=useRef(null);
 const [recover,toggle]=useState(false);
 function point(e){
   const rect=e.currentTarget.getBoundingClientRect(),size=pages.find(p=>p.page===page).size;
   return [(e.clientX-rect.left)*size[0]/rect.width,(e.clientY-rect.top)*size[1]/rect.height];
 }
 function finish(e){
   if(!recover||!drag.current)return;
   const [x,y]=drag.current,[a,b]=point(e);
   drag.current=null;
   toggle(false);
   run(async()=>{
     await post('/recover'+path+'/'+page,{version:book.version,rect:[Math.min(x,a),Math.min(y,b),Math.max(x,a),Math.max(y,b)]});
     await refresh();
   });
 }
 const s=rows[focus]?.source;
 const [x,y,w,h]=s?.bbox||[];
 function edit(i,data){setRows(old=>old.map((r,k)=>k===i?{...r,...data}:r))}
 if(plan)return <section><button onClick={()=>diff(null)}>← Review</button><h3>Publication changes · {plan.diff.length}</h3>
  <Virtual items={plan.diff} render={d=><div className="entry" key={d.code}>{d.code} · {d.action} · {amount(d.before)} → {amount(d.after)} {d.percent!=null && d.percent.toFixed(2)+'%'}
   {d.action==='conflict'&&<select value={decisions[d.code]||''} onChange={e=>decide({...decisions,[d.code]:e.target.value})}><option value="">Resolve</option>{options(['keep','replace'])}</select>}</div>}/>
  Effective from <input type="date" value={effective} onChange={e=>date(e.target.value)}/>
  <button className="primary" onClick={()=>run(async()=>{await post('/publish'+path,{token:plan.token,effective,decisions});await refresh()})}>Publish</button></section>;
 return <section><h3>{book.name} · {pages.filter(p=>p.checked).length}/{pages.length} checked</h3>
 <div className="triage">{pages.map(p=><button key={p.page} aria-pressed={p.page===page} onClick={()=>select(p.page)}>{p.checked?'✓ ':''}{p.page} {p.kind} · {p.count}/{p.visionCount}</button>)}</div>
 <div className="split"><div>{url&&<div className="paper" style={{cursor:recover?'crosshair':'auto',touchAction:recover?'none':'auto'}} onPointerDown={e=>{if(recover){drag.current=point(e);e.currentTarget.setPointerCapture(e.pointerId)}}} onPointerUp={finish}><img draggable={false} src={url} alt={'Price list page '+page}/>{s&&<mark style={{left:100*x/s.size[0]+'%',top:100*y/s.size[1]+'%',width:100*(w-x)/s.size[0]+'%',height:100*(h-y)/s.size[1]+'%'}}/>}</div>}</div>
 <div><h3>Page {page} · {rows.length} candidates</h3>
 {!!pages[page-1]?.hints?.length&&<p role="alert">Unmatched vision readings · verify on page before recovering any missing rows — {pages[page-1].hints.join(', ')}</p>}
 <p>Independent vision check · {pages[page-1]?.visionStatus} · {pages[page-1]?.visionCount} rows</p>
 <p>Check every row against the page. Leave incomplete pages open. Prices in paise.</p>
 <button onClick={()=>toggle(!recover)}>{recover?'Drag over code and price on the page':'Recover missed row'}</button>
 <div className="reviewRows">{rows.map((r,i)=><fieldset key={r._id} onFocus={()=>highlight(i)} onClick={()=>highlight(i)}>
 <legend>{r.display} · {r.flags.join(', ')||r.confidence}</legend><small>{r.source.raw}</small><br/>
 {['display','category','specs','pack','reason'].map(k=><label key={k}>{k} <input value={r[k]??''} onChange={e=>edit(i,{[k]:e.target.value})}/></label>)}
 <select aria-label="Stock" value={String(r.stock)} onChange={e=>edit(i,{stock:e.target.value==='null'?null:e.target.value==='true'})}><option value="null">Stock unknown</option><option value="true">Stock</option><option value="false">Non-stock</option></select>
 <select value={r.price.type} onChange={e=>edit(i,{price:{...r.price,type:e.target.value,paise:null}})}>{options(['LIST',...Object.keys(labels)])}</select>
 <select value={r.price.basis||''} onChange={e=>edit(i,{price:{...r.price,basis:e.target.value}})}><option value="">Basis</option>{options(['LP','MRP'])}</select>
 {r.price.type==='LIST'&&<input aria-label="Paise" type="number" value={r.price.paise??''} onChange={e=>edit(i,{price:{...r.price,paise:e.target.value?Number(e.target.value):null}})}/>}
 <label><input type="checkbox" checked={r.reject} onChange={e=>edit(i,{reject:e.target.checked})}/>Reject</label>
 </fieldset>)}</div>
 <button disabled={!url} onClick={()=>run(async()=>{await post('/review'+path+'/'+page,{version:book.version,rows:rows.map(r=>({...r,attributes:JSON.parse(r.specs)}))});await refresh();select(Math.min(page+1,pages.length))})}>Confirm page</button>
 <button onClick={()=>run(async()=>diff(await get('/diff'+path)))}>View diff</button></div></div></section>
}

function Imports({run}){
 const [books,set]=useState([]),[id,open]=useState(''),[make,choose]=useState('Siemens'),[series,name]=useState('');
 const refresh=async()=>set(await get('/books'));
 useEffect(()=>{run(refresh);const timer=setInterval(()=>run(refresh),8000);return ()=>clearInterval(timer)},[]);
 const book=books.find(b=>b._id===id);
 function upload(file){run(async()=>{
   if(!file||!series.trim())throw Error('Choose a series and PDF');
   const hash=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
   const sha256=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
   const result=await post('/upload',{make,series,name:file.name,sha256,size:file.size});
   if(result.url){
    const res=await fetch(result.url,{method:'PUT',body:file,headers:{'Content-Type':'application/pdf'}});
    if(!res.ok)throw Error('Storage upload failed');
    await post('/queue',{id:result.id});
   }
   open(result.id);await refresh();
 })}
 return <><section><select value={make} onChange={e=>choose(e.target.value)}>{options(makes)}</select>
 <input placeholder="Series, e.g. Installation" value={series} onChange={e=>name(e.target.value)}/>
 <label className="drop" onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();upload(e.dataTransfer.files[0])}}>Drop a PDF here or <input type="file" accept="application/pdf" onChange={e=>upload(e.target.files[0])}/></label>
 {books.map(b=><button key={b._id} onClick={()=>open(b._id)}>{b.make} · {b.series} · {b.status}</button>)}</section>
 {book?.status==='review'&&<Review key={id} book={book} refresh={refresh} run={run}/>}</>
}

function Builder({run}){
 const [voltage,setV]=useState('LT'),[panel,setPanel]=useState('Panel 1'),[feeder,setF]=useState('Incomer');
 const [q,search]=useState(''),[items,set]=useState([]),[lines,update]=useState([]),[target,compare]=useState(null);
 const [make,filter]=useState(''),[offset,skip]=useState(0),[discount,rate]=useState({}),[single,select]=useState(''),[url,link]=useState('');
 const anchor=lines[target]?.cells[0];
 const input=useRef();
 useEffect(()=>{function key(e){if((e.metaKey||e.ctrlKey)&&e.key==='k'){e.preventDefault();input.current.focus()}}window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key)},[]);
 useEffect(()=>{
   let live=true;
   const timer=setTimeout(()=>run(async()=>{const data=await get('/items?'+new URLSearchParams({q,make,offset,anchor:!q&&anchor?.id||''}));if(live)set(data)}),180);
   return()=>{live=false;clearTimeout(timer)};
 },[q,make,offset,anchor?.id]);

 const identical=r=>anchor?.equivalence_key && anchor.equivalence_key===r.equivalence_key;
 function add(r){
   const cell={...r,id:r._id,bps:discount[r.make]||0,override:!!anchor&&!identical(r)};
   if(cell.override&&!window.confirm('NOT identical. Override specification mismatch?'))return;
   if(anchor){
    if(lines[target].cells.some(c=>c.make===r.make))throw Error('Make already selected');
    patch(target,{cells:[...lines[target].cells,cell]});compare(null);
   }else update([...lines,{panel,feeder,qty:1,cells:[cell]}]);
 }
 function patch(i,data){update(lines.map((l,k)=>i===k?{...l,...data}:l))}
 useEffect(()=>{link('');if(single&&!lines.some(l=>l.cells.some(c=>c.make===single)))select('')},[lines,voltage,single]);
 const active=makes.filter(m=>lines.some(l=>l.cells.some(c=>c.make===m)));
 function generate(format){run(async()=>{
   link('');
   const quote=await post('/quotes',{voltage,lines:lines.map(l=>({...l,cells:l.cells.map(({id,bps,override,manual,revision})=>({id,bps,override,manual,revision}))}))});
   const job=await post('/export/'+quote.id,{format,make:single});
   for(let i=0;i<90;i++){
    await new Promise(r=>setTimeout(r,1500));
    const result=await get('/export/'+job.id);
    if(result.url){link(result.url);return}
    if(result.status==='failed')throw Error('Export failed');
   }
   throw Error('Export still pending');
 })}
 return <><section className="controls"><select value={voltage} onChange={e=>setV(e.target.value)}>{options(['LT','HT'])}</select>
 <label>Panel <input value={panel} onChange={e=>setPanel(e.target.value)}/></label>
 <label>Feeder <input value={feeder} onChange={e=>setF(e.target.value)}/></label>
 <details><summary>Default discounts by make (%)</summary>{makes.map(m=><label key={m}>{m} <input type="number" min="0" max="100" step=".01" value={(discount[m]||0)/100} onChange={e=>rate({...discount,[m]:Math.round(Number(e.target.value)*100)})}/></label>)}</details>
 </section>
 <section><h3>{anchor?'Compare with '+anchor.display:'Add to '+panel+' / '+feeder}</h3>
 {anchor&&<button onClick={()=>compare(null)}>Cancel comparison</button>}
 <input ref={input} placeholder="Search catalogue   ⌘K" value={q} onChange={e=>{search(e.target.value);skip(0)}}/>
 <select value={make} onChange={e=>{filter(e.target.value);skip(0)}}><option value="">All makes</option>{options(makes)}</select>
 <button disabled={!offset} onClick={()=>skip(offset-100)}>Previous</button><button disabled={items.length<100} onClick={()=>skip(offset+100)}>Next</button>
 <Virtual items={items} render={r=><label className="entry" key={r._id}><input type="checkbox" checked={false} onChange={()=>run(()=>add(r))}/>
 <strong>{r.make} · {r.display}</strong> {r.category} · {Object.entries(r.attributes).map(([k,v])=>k+' '+v).join(' · ')} {anchor&&(identical(r)?'Identical':r.matchScore>0?'Closest match · NOT identical':'NOT identical')} <b>{price(r)}</b></label>}/>
 <details><summary>Manual component</summary><form onSubmit={e=>{e.preventDefault();const form=e.currentTarget;const data=Object.fromEntries(new FormData(form));const manual={...data,price:{type:'LIST',basis:data.basis,paise:Number(data.paise)}};run(()=>add({...manual,manual,source:{note:data.note}}))}}>
 <select name="make">{options(makes)}</select>{['category','display','note','paise'].map(k=><input required name={k} key={k} placeholder={k} type={k==='paise'?'number':'text'}/>)}<select name="basis">{options(['LP','MRP'])}</select><button>Add manual</button></form></details>
 </section>
 {lines.map((l,i)=><section key={i}><strong>{l.panel} / {l.feeder} · {l.cells[0].category}</strong>
 <label> Qty <input type="number" min="1" value={l.qty} onChange={e=>patch(i,{qty:Number(e.target.value)})}/></label>
 <button onClick={()=>{compare(i);search('');skip(0);filter('');input.current.focus()}}>+ Compare make</button>
 <button onClick={()=>{compare(null);update(lines.filter((_,k)=>k!==i))}}>Remove</button>
 {l.cells.map((c,j)=><div className="entry" key={c.make}>{c.make} · {c.display} {c.override&&'NOT identical'} {price(c)}
 <label>Discount % <input type="number" min="0" max="100" step=".01" value={c.bps/100} onChange={e=>patch(i,{cells:l.cells.map((v,k)=>j===k?{...v,bps:Math.round(Number(e.target.value)*100)}:v)})}/></label>
 <b>{net(c)==null?'Excluded':amount(net(c)*l.qty)}</b>
 {c.source.book?<button onClick={()=>run(async()=>window.open((await get('/source/'+c.source.book+'/'+c.source.page)).url,'_blank','noopener'))}>View in price list · p.{c.source.page}</button>:c.source.note}</div>)}</section>)}
 {!!lines.length&&<footer>{active.map(m=>{
  const sums=lines.flatMap(l=>l.cells.filter(c=>c.make===m&&net(c)!=null).map(c=>net(c)*l.qty));
  return <strong key={m}>{m} {sums.length?amount(sums.reduce((a,b)=>a+b)):'—'} {sums.length<lines.length&&'⚠ Incomplete · missing prices or lines excluded'}</strong>
 })} · Excl GST
 <select value={single} onChange={e=>select(e.target.value)}><option value="">Comparative</option>{options(active)}</select>
 <button className="primary" onClick={()=>generate('pdf')}>PDF</button><button onClick={()=>generate('xlsx')}>Excel</button>
 {url&&<a href={url} target="_blank" rel="noreferrer">Open export</a>}</footer>}</>
}

export default function PriceDesk(){
 const {can}=useAuth();
 const [admin,view]=useState(false),[error,warn]=useState(''),[busy,setBusy]=useState(0);
 async function run(fn){setBusy(v=>v+1);try{await fn()}catch(e){warn(e.response?.data?.error?.message||e.message)}finally{setBusy(v=>v-1)}}
 return <div className="priceDesk"><header><h2>Panel quotations</h2>
 <button aria-pressed={!admin} onClick={()=>view(false)}>Builder</button>{can('costing.import')&&<button aria-pressed={admin} onClick={()=>view(true)}>Price lists</button>}{busy>0&&' Working…'}</header>
 {error&&<p role="alert" onClick={()=>warn('')}>{error} ×</p>}
 <div hidden={admin}><Builder run={run}/></div>{admin&&<Imports run={run}/>}</div>
}
