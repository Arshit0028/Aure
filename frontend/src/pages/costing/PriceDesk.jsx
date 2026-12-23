import {useEffect,useState,useRef} from 'react';
import {api} from '../../api/client.js';
import {useAuth} from '../../context/AuthContext.jsx';
import {FileText, Calculator, Library} from 'lucide-react';
import {QuoteSheet,sections,variants} from './QuoteSheet.jsx';
import {offer,hundredths,toRequest,asLine} from './offer.js';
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
const net=c=>c.price.paise==null||!Number.isInteger(c.bps)||c.bps<0||c.bps>10000?null:Number((globalThis.BigInt(c.price.paise)*globalThis.BigInt(10000-c.bps)+5000n)/10000n);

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
 const [brands,setBrands]=useState(makes),[undo,remember]=useState([]),[saved,history]=useState(null);
 const [project,name]=useState(''),[client,customer]=useState(''),[baseQuote,load]=useState(null);
 const [rates,charge]=useState({overhead:'0',margin:'0',gst:'0'}),[working,lock]=useState(false);
 const [historyOffset,move]=useState(0);
 const anchor=lines[target]?.cells[0];
 const input=useRef();
 const active=[...new Set(lines.flatMap(l=>l.cells.map(c=>c.make)))];
 const totals=offer(lines,rates,net);
 const panels=[...new Set(lines.map(l=>l.panel))];
 useEffect(()=>{function key(e){if(input.current?.offsetParent&&(e.metaKey||e.ctrlKey)&&e.key==='k'){e.preventDefault();input.current.focus()}}window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key)},[]);
 useEffect(()=>{
   if(!activeTab)return;
   let live=true;
   run(async()=>{const {makes:values}=await get('/items/filters');if(live)setBrands([...new Set([...makes,...values])])});
   return()=>{live=false};
 },[activeTab]);
 useEffect(()=>{
   if(!activeTab)return;
   let live=true;
   set([]);
   const timer=setTimeout(()=>run(async()=>{
     const data=await get('/items?'+new URLSearchParams({q,make,offset,anchor:!q&&anchor?.id||''}));
     if(live)set(data);
   }),300);
   return()=>{live=false;clearTimeout(timer)};
 },[q,make,offset,anchor?.id,activeTab]);

 const identical=r=>anchor?.equivalence_key && anchor.equivalence_key===r.equivalence_key;
 function edit(next){
   remember(old=>[...old.slice(-24),lines]);update(next);
 }
 function add(r){
   const cell={...r,id:r._id,bps:hundredths(discount[r.make]??'0'),override:!!anchor&&!identical(r)};
   if(anchor){
    if(lines[target].cells.some(c=>c.make===r.make))throw Error('Make already selected');
    if(!window.confirm((cell.override?'NOT identical. Override specification mismatch?':'Confirm equivalent variant?')+'\n'+anchor.display+' ↔ '+r.display))return;
    patch(target,{cells:[...lines[target].cells,cell]});compare(null);
   }else {
     if(!panel.trim())throw Error('Enter a panel name.');
     edit([...lines,{panel:panel.trim(),feeder,qty:1,selected:r.make,cells:[cell]}]);
   }
 }
 useEffect(()=>{addRef.current=add});
 function patch(i,data){edit(lines.map((l,k)=>i===k?{...l,...data}:l))}
 function remove(i,j){
   compare(null);
   if(!j)edit(lines.filter((_,k)=>k!==i));
   else {
     const l=lines[i],cells=l.cells.filter((_,k)=>k!==j);
     patch(i,{cells,selected:l.cells[j].make===l.selected?cells[0].make:l.selected});
   }
 }
 const payload=()=>({voltage,project,client,sourceId:baseQuote?.id,lines:toRequest(lines),
   rates:Object.fromEntries(Object.entries(rates).map(([k,v])=>{
     const n=hundredths(v);
     if(!(n>=0&&n<=(k==='margin'?9999:10000)))throw Error('Check percentages. Margin must be under 100%.');
     return [k,n];
   }))});
 async function save(revise=false){
   const result=await post('/quotes',{...payload(),revise});
   load(result);history(null);return result;
 }
 function task(fn){if(working)return;lock(true);run(async()=>{try{await fn()}finally{lock(false)}})}
 function list(n){task(async()=>{const data=await get('/quotes?offset='+n);history(data);move(n)})}
 function open(doc){
   if(lines.length&&!window.confirm('Replace the current draft? Save changes first if needed.'))return;
   update(doc?.lines.map(asLine)||[]);name(doc?.project||'');customer(doc?.client||'');
   charge(Object.fromEntries(['overhead','margin','gst'].map(k=>[k,String((doc?.rates?.[k]||0)/100)])));
   load(doc?{id:doc._id,sequence:doc.sequence||0}:null);history(null);compare(null);select('');
   setPanel(doc?.lines[0]?.panel||'Panel 1');setF('Incomer');setV(doc?.voltage||'LT');remember([]);rate({});
 }
 useEffect(()=>{link('');if(single&&!lines.some(l=>l.cells.some(c=>c.make===single)))select('')},[lines,voltage,single,project,client,rates]);
 function generate(format){task(async()=>{
   link('');
   const quote=await post('/quotes',payload());
   const job=await post('/export/'+quote.id,{format,make:single});
   for(let i=0;i<90;i++){
    await new Promise(r=>setTimeout(r,1500));
    const result=await get('/export/'+job.id);
    if(result.url){link(result.url);return}
    if(result.status==='failed')throw Error('Export failed');
   }
   throw Error('Export still pending');
 })}
 return <div className="pl quote">
 <section>
   <div className="plBar"><h3>{baseQuote?'Quotation · R'+baseQuote.sequence:'New quotation'}</h3>
    <button onClick={()=>open(null)}>New</button>
    <button onClick={()=>saved?history(null):list(0)}>Saved quotes</button>
    <button disabled={!lines.length||working} onClick={()=>task(()=>save())}>{baseQuote?'Duplicate':'Save'}</button>
    {baseQuote&&<button className="primary" disabled={!lines.length||working} onClick={()=>task(()=>save(true))}>Save R{baseQuote.sequence+1}</button>}
   </div>
   {saved&&<div className="savedQuotes">
     {!saved.length&&<p>No saved quotations on this page.</p>}
     {saved.map(v=><button key={v._id} onClick={()=>task(async()=>open(await get('/quotes/'+v._id)))}>
       {v.project||'Untitled'} · {v.client||v.voltage} · R{v.sequence||0} · {new Date(v.at).toLocaleString()} · {amount(v.totals?.total)}
     </button>)}
     {!!historyOffset&&<button onClick={()=>list(historyOffset-50)}>Newer</button>}
     {saved.length===50&&<button onClick={()=>list(historyOffset+50)}>Older</button>}
   </div>}
   <div className="quoteFields">
    <label>Project<input maxLength={180} value={project} placeholder="Project name or number" onChange={e=>name(e.target.value)}/></label>
    <label>Client<input maxLength={180} value={client} placeholder="Client name" onChange={e=>customer(e.target.value)}/></label>
    <label>Voltage<select value={voltage} onChange={e=>setV(e.target.value)}>{options(['LT','HT'])}</select></label>
   </div>
   <details><summary>Default discounts by make (%)</summary><small>Defaults apply to new items. Apply to lines to replace individual discounts.</small>
     <div className="quoteFields">{brands.map(m=><label key={m}>{m}<input type="number" min="0" max="100" step=".01" value={discount[m]??'0'} onChange={e=>rate({...discount,[m]:e.target.value})}/></label>)}</div>
     <button onClick={()=>edit(lines.map(l=>({...l,cells:l.cells.map(c=>discount[c.make]==null?c:{...c,bps:hundredths(discount[c.make])})})))}>Apply to lines</button>
   </details>
 </section>
 <section>
   <div className="plBar"><h3>{anchor?'Compare with '+anchor.display:'Add a component'}</h3>
    {anchor?<button onClick={()=>compare(null)}>Cancel comparison</button>:<button onClick={()=>{let n=1;while(panels.includes('Panel '+n))n++;setPanel('Panel '+n);setF('Incomer')}}>+ New panel</button>}
   </div>
   {!anchor&&<div className="quoteFields">
     <label>Panel<input list="quote-panels" maxLength={80} value={panel} onChange={e=>setPanel(e.target.value)}/></label>
     <datalist id="quote-panels">{options(panels)}</datalist>
     <label>Section<select value={feeder} onChange={e=>setF(e.target.value)}>{options(sections)}</select></label>
   </div>}
   <div className="quoteSearch">
    <input ref={input} placeholder="Search catalogue   ⌘K" value={q} onChange={e=>{search(e.target.value);skip(0)}}/>
    <select aria-label="Filter make" value={make} onChange={e=>{filter(e.target.value);skip(0)}}><option value="">All makes</option>{options(brands)}</select>
    <button disabled={!offset} onClick={()=>skip(offset-100)}>Previous</button><button disabled={items.length<100} onClick={()=>skip(offset+100)}>Next</button>
   </div>
   <Virtual key={q+make+offset} items={items} render={r=><label className="entry" key={r._id}><input type="checkbox" checked={false} onChange={()=>run(()=>add(r))}/>
     <span><strong>{r.make} · {r.display}</strong> {anchor&&(identical(r)?'Equivalent candidate':r.matchScore>0?'Closest match · NOT identical':'NOT identical')}
     <small>{r.category} · {variants(r)}</small></span><b>{price(r)}</b></label>}/>
   {!items.length&&<p>No matching parts. Try a different search or add a manual item.</p>}
   <details><summary>Manual component</summary>
    <form onSubmit={e=>{e.preventDefault();const data=Object.fromEntries(new FormData(e.currentTarget));const manual={...data,price:{type:'LIST',basis:data.basis,paise:hundredths(data.rupees)}};
     run(()=>{if(!Number.isSafeInteger(manual.price.paise)||manual.price.paise<=0)throw Error('Enter a positive price in rupees.');add({...manual,manual,source:{note:data.note}})})}}>
      <div className="quoteFields">
        <label>Make<input required name="make" list="quote-makes" maxLength={80}/></label><datalist id="quote-makes">{options(brands)}</datalist>
        <label>Category<input required name="category" maxLength={160}/></label>
        <label>Part or description<input required name="display" maxLength={160}/></label>
        <label>Source note<input required name="note" maxLength={1000}/></label>
        <label>Price (₹)<input required type="number" name="rupees" min=".01" step=".01"/></label>
        <label>Basis<select name="basis">{options(['LP','MRP'])}</select></label>
      </div><button>Add manual</button>
    </form>
   </details>
 </section>
 <section>
   <div className="plBar"><h3>Bill of materials</h3><small>{panels.length} panels · {lines.length} lines</small>
   <button disabled={!undo.length} onClick={()=>{compare(null);update(undo.at(-1));remember(undo.slice(0,-1))}}>Undo</button></div>
   {!lines.length?<p>Add a component to start your quotation.</p>:<>
    <small>Choose one make per line. Enter advances to the next field.</small>
    <QuoteSheet {...{lines,patch,remove,net,amount,price}} source={c=>run(async()=>window.open((await get('/source/'+c.source.book+'/'+c.source.page)).url,'_blank','noopener'))}
      compare={i=>{compare(i);search('');skip(0);filter('');input.current.focus()}}/>
    <div className="quoteFields">{Object.keys(rates).map(k=><label key={k}>{{overhead:'Overhead %',margin:'Gross margin %',gst:'GST %'}[k]}
      <input type="number" min="0" max={k==='margin'?99.99:100} step=".01" value={rates[k]} onChange={e=>charge({...rates,[k]:e.target.value})}/></label>)}</div>
    <small>Overhead on discounted cost, then gross margin on selling price, then GST. Unit discounts round to paise.</small>
   </>}
 </section>
 {!!lines.length&&<footer>
  <div className="quoteTotals">{totals?<><strong>Grand total {amount(totals.total)}</strong>
   <small>Cost {amount(totals.cost)} · Selling price {amount(totals.sale)} · GST {amount(totals.tax)}</small></>:<strong>Check missing prices, quantities and percentages</strong>}
   <small>Comparison before charges · {active.map(m=>{
    const sums=lines.flatMap(l=>l.cells.filter(c=>c.make===m&&net(c)!=null).map(c=>net(c)*l.qty));
    return m+' '+(sums.length?amount(sums.reduce((a,b)=>a+b)):'—')+(sums.length<lines.length?' (incomplete)':'');
   }).join(' · ')}</small>
  </div>
  <select aria-label="Export makes" value={single} onChange={e=>select(e.target.value)}><option value="">Comparative</option>{options(active)}</select>
  <button disabled={working} className="primary" onClick={()=>generate('pdf')}>PDF</button><button disabled={working} onClick={()=>generate('xlsx')}>Excel</button>
  {url&&<a href={url} target="_blank" rel="noreferrer">Open export</a>}</footer>}
 </div>;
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
    <button aria-pressed={tab==='quotes'} onClick={()=>view('quotes')}><Calculator size={17}/> Quotations</button>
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
