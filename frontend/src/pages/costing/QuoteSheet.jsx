import {useState} from 'react';
import {ArrowUpRight,Trash2} from 'lucide-react';
import {hundredths} from './offer.js';

export const sections=['Incomer','Outgoing','Busbar','Enclosure','Wiring','Accessories','Labour'];
export const variants=r=>Object.entries(r.attributes||{}).map(([k,v])=>k+' '+v).join(' · ');

function Discount({value,change}){
  const [typing,set]=useState(null);
  return <input type="number" aria-label="Discount %" min="0" max="100" step=".01"
    value={typing??(Number.isFinite(value)?value/100:'')} onBlur={()=>set(null)}
    onChange={e=>{set(e.target.value);change(hundredths(e.target.value))}}/>;
}

export function QuoteSheet({lines,patch,remove,compare,source,net,amount,price}){
  function next(e){
    if(e.key!=='Enter'||e.target.tagName!=='INPUT'||e.target.type==='radio')return;
    const fields=[...e.currentTarget.querySelectorAll('input:not([type=radio])')];
    fields[fields.indexOf(e.target)+(e.shiftKey?-1:1)]?.select();
  }
  return <div className="quoteScroll" onKeyDown={next}>
    <table className="quoteSheet"><thead><tr>
      {['Panel / Section','Component','Qty','List price','Disc. %','Net total',''].map(t=><th key={t}>{t}</th>)}
    </tr></thead>
    {lines.map((l,i)=><tbody key={i}>
      {l.cells.map((c,j)=>{
        const selected=c.make===l.selected;
        const change=update=>patch(i,{cells:l.cells.map((x,k)=>k===j?{...x,...update}:x)});
        return <tr key={c.make} className={selected?'chosen':''}>
          {!j&&<td rowSpan={l.cells.length}>
            <input aria-label="Line panel" maxLength={80} value={l.panel} onChange={e=>patch(i,{panel:e.target.value})}/>
            <select aria-label="Line section" value={l.feeder} onChange={e=>patch(i,{feeder:e.target.value})}>
              {[...new Set([...sections,l.feeder])].map(v=><option key={v}>{v}</option>)}
            </select>
          </td>}
          <td>
            <label className="pickMake">
              <input type="radio" checked={selected} name={'choice'+i} onChange={()=>patch(i,{selected:c.make})}/>
              <b>{c.make} · {c.display}</b>
            </label>
            <small>{c.category} · {variants(c)}</small>
            {c.override&&<small className="plWarn">NOT identical · override confirmed</small>}
            {c.manual?<small>Manual · {c.source.note}</small>:<button className="plain" onClick={()=>source(c)}>p.{c.source.page} · line {c.source.line||'—'} <ArrowUpRight size={12}/></button>}
            {!j&&<button className="plain" onClick={()=>compare(i)}>+ Compare make</button>}
          </td>
          {!j&&<td rowSpan={l.cells.length}><input aria-label="Qty" type="number" min="1" max="100000" step="1" value={l.qty||''} onChange={e=>patch(i,{qty:Number(e.target.value)})}/></td>}
          <td>{price(c)}</td>
          <td><Discount value={c.bps} change={bps=>change({bps})}/></td>
          <td><strong>{net(c)==null?'Excluded':amount(net(c)*l.qty)}</strong></td>
          <td><button title={j?'Remove alternative':'Remove line'} aria-label={j?'Remove alternative':'Remove line'} onClick={()=>remove(i,j)}><Trash2 size={15}/></button></td>
        </tr>;
      })}
    </tbody>)}
    </table>
  </div>;
}
