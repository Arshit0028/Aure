import {useEffect,useState,useRef} from 'react';
import {api} from '../../api/client.js';
import {useAuth} from '../../context/AuthContext.jsx';
import {FileText, Calculator, Library} from 'lucide-react';
import Catalogue from './Catalogue.jsx';
import PriceLists from './PriceLists.jsx';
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

function Builder({run,activeTab,addRef}){
 const [voltage,setV]=useState('LT'),[panel,setPanel]=useState('Panel 1'),[feeder,setF]=useState('Incomer');
 const [q,search]=useState(''),[items,set]=useState([]),[lines,update]=useState([]),[target,compare]=useState(null);
 const [make,filter]=useState(''),[offset,skip]=useState(0),[discount,rate]=useState({}),[single,select]=useState(''),[url,link]=useState('');
 const anchor=lines[target]?.cells[0];
 const input=useRef();
 useEffect(()=>{function key(e){if(input.current?.offsetParent&&(e.metaKey||e.ctrlKey)&&e.key==='k'){e.preventDefault();input.current.focus()}}window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key)},[]);
 useEffect(()=>{
   if(!activeTab)return;
   let live=true;
   const timer=setTimeout(()=>run(async()=>{const data=await get('/items?'+new URLSearchParams({q,make,offset,anchor:!q&&anchor?.id||''}));if(live)set(data)}),180);
   return()=>{live=false;clearTimeout(timer)};
 },[q,make,offset,anchor?.id,activeTab]);

 const identical=r=>anchor?.equivalence_key && anchor.equivalence_key===r.equivalence_key;
 function add(r){
   const cell={...r,id:r._id,bps:discount[r.make]||0,override:!!anchor&&!identical(r)};
   if(cell.override&&!window.confirm('NOT identical. Override specification mismatch?'))return;
   if(anchor){
    if(lines[target].cells.some(c=>c.make===r.make))throw Error('Make already selected');
    patch(target,{cells:[...lines[target].cells,cell]});compare(null);
   }else update([...lines,{panel,feeder,qty:1,cells:[cell]}]);
 }
 useEffect(()=>{addRef.current=add});
 function patch(i,data){update(lines.map((l,k)=>i===k?{...l,...data}:l))}
 useEffect(()=>{link('');if(single&&!lines.some(l=>l.cells.some(c=>c.make===single)))select('')},[lines,voltage,single]);
 const active=[...new Set(lines.flatMap(l=>l.cells.map(c=>c.make)))];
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
 const [tab,view]=useState('quotes'),[error,warn]=useState(''),[busy,setBusy]=useState(0);
 async function run(fn){setBusy(v=>v+1);try{await fn()}catch(e){warn(e.response?.data?.error?.message||e.message)}finally{setBusy(v=>v-1)}}
 const addRef=useRef();
 const admin=tab==='books';
 const [visited,show]=useState(false);
 return <div className="priceDesk">
  <nav aria-label="Panel quotations">
    {can('costing.import')&&<button aria-pressed={admin} onClick={()=>{show(true);view('books')}}><FileText size={17}/> Price lists</button>}
    <button aria-pressed={tab==='catalogue'} onClick={()=>view('catalogue')}><Library size={17}/> Catalogue</button>
    <button aria-pressed={tab==='quotes'} onClick={()=>view('quotes')}><Calculator size={17}/> Builder</button>
    {busy>0&&<small role="status">Working…</small>}
  </nav>
  <div className="plContent">
    {error&&<p role="alert" onClick={()=>warn('')}>{error} ×</p>}
    <div hidden={tab!=='quotes'}><Builder run={run} activeTab={tab==='quotes'} addRef={addRef}/></div>
    {tab==='catalogue'&&<Catalogue get={get} price={price} amount={amount} onAdd={r=>run(()=>{addRef.current(r);view('quotes')})}/>}
    {visited&&can('costing.import')&&<div hidden={!admin}><PriceLists makes={makes} Virtual={Virtual}/></div>}
  </div>
 </div>
}
