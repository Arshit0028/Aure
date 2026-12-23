import {useEffect,useState} from 'react';
import {History, Plus, Search} from 'lucide-react';

function HistoryList({item,get,amount}){
  const [rows,set]=useState([]),[offset,skip]=useState(0),[error,warn]=useState('');
  useEffect(()=>{
    let live=true;
    get('/items/history?'+new URLSearchParams({id:item._id,offset})).then(data=>{
      if(live)set(data);
    }).catch(e=>{if(live)warn(e.message)});
    return ()=>{live=false};
  },[item._id,offset,get]);
  return <div className="catHistory">
    <strong>{item.display} · Price history</strong>
    {error&&<p role="alert">{error}</p>}
    {rows.map(r=><p key={r._id}>{r.list} · {r.effective} · {amount(r.before)} → {amount(r.after)} · {
      r.decision==='keep'||r.action==='retain'?'Previous price kept':r.decision==='replace'?'Replaced':r.action}</p>)}
    {!rows.length&&<small>No changes recorded on this page</small>}
    {!!offset&&<button onClick={()=>skip(offset-50)}>Newer</button>}
    {rows.length===50&&<button onClick={()=>skip(offset+50)}>Older</button>}
  </div>;
}

export default function Catalogue({get,price,amount,onAdd}){
  const [filters,set]=useState({}),[items,show]=useState(null),[error,warn]=useState('');
  const [facets,options]=useState({makes:[],categories:[]}),[opened,open]=useState('');
  const offset=filters.offset||0;
  function change(k,v){set({...filters,offset:0,[k]:v})}
  useEffect(()=>{
    get('/items/filters').then(options).catch(e=>warn(e.message));
  },[get]);
  useEffect(()=>{
    let live=true;
    show(null);open('');warn('');
    const timer=setTimeout(()=>get('/items?'+new URLSearchParams(filters))
      .then(rows=>{if(live)show(rows)}).catch(e=>{if(live)warn(e.message)}),filters.q?300:100);
    return ()=>{live=false;clearTimeout(timer)};
  },[get,filters]);
  return <section className="pl">
    <div className="plBar"><h3>Catalogue</h3><small>Approved items · INR</small>
      <button onClick={()=>set({})}>Clear filters</button></div>
    <label className="catSearch"><Search size={18}/><input aria-label="Find a component" placeholder="Find a part number, series or description"
      value={filters.q||''} onChange={e=>change('q',e.target.value)}/></label>
    <div className="catFilters">
      {['make','category'].map(k=><label key={k}>{k==='make'?'Make':'Category'}
        <select value={filters[k]||''} onChange={e=>change(k,e.target.value)}>
          <option value="">All</option>{facets[k==='make'?'makes':'categories'].map(v=><option key={v}>{v}</option>)}
        </select></label>)}
      {['rating','poles','kA'].map((k,i)=><label key={k}>{['Rating (A)','Poles','kA'][i]}
        <input value={filters[k]||''} placeholder="Any" onChange={e=>change(k,e.target.value)}/></label>)}
    </div>
    {error?<p role="alert">{error}</p>:!items?<p role="status">Finding parts…</p>:!items.length?
      <p>No approved items found. Clear the filters or publish a reviewed list.</p>:items.map(r=>
      <div className="catItem" key={r._id}>
        <div className="plBar">
          <div className="catIdentity"><strong>{r.make} · {r.display}</strong>
            <small>{[r.category,r.series,r.description].filter(Boolean).join(' · ')}</small>
            <small>{Object.entries(r.attributes).map(([k,v])=>k+' '+v).join(' · ')}</small>
          </div>
          <div><strong>{price(r)}</strong><small>{r.unit&&r.unit+" · "}{r.effective}</small></div>
          <button aria-label={'History for '+r.display} aria-expanded={opened===r._id} onClick={()=>open(opened===r._id?'':r._id)}><History size={16}/></button>
          <button onClick={()=>onAdd(r)}><Plus size={15}/> Add</button>
        </div>
        {opened===r._id&&<>
          <small>{r.source.file} · Page {r.source.page} · Line {r.source.line} · {r.gstNote} {r.footnote}</small>
          <HistoryList item={r} get={get} amount={amount}/>
        </>}
      </div>)}
    <div className="plBar"><small>Page {offset/100+1}</small>
      <button disabled={!offset} onClick={()=>change('offset',offset-100)}>Previous</button>
      <button disabled={items?.length!==100} onClick={()=>change('offset',offset+100)}>Next</button></div>
  </section>;
}
