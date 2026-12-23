import {useEffect,useState} from 'react';
import {post} from '../api/client.js';

function apply(record,result,lead,replace){
  if(String(record.gstin||'').trim().toUpperCase()!==result.gstin)return record;
  const {name,address,city,state,stateCode,pincode,pan}=result;
  const merge=(old,fields)=>({...old,...Object.fromEntries(Object.entries(fields).filter(([k,v])=>v&&(replace||!old[k])))});
  if(!lead)return merge(record,{pan,state,name,billingAddress:address,city,pincode});
  const next=merge(record,{companyName:name});
  if(address)next.billingAddress=merge(record.billingAddress,{line1:address,city,state,stateCode,pincode});
  return next;
}

export default function GstinLookup({value,update,lead=false,initial}){
  const gstin=String(value||'').trim().toUpperCase();
  const [response,set]=useState(null),[attempt,retry]=useState(0);
  const unchanged=gstin===initial;
  useEffect(()=>{
    set(null);
    if(gstin.length!==15||(!attempt&&unchanged))return;
    let active=true;
    const timer=setTimeout(async()=>{
      try{
        const {data}=await post('/procurement/gstin',{gstin},{silent:true});
        if(!active||data.gstin!==gstin)return;
        set(data);
        update(old=>{
          if(initial||old.name||old.companyName||old.billingAddress?.line1||(!lead&&old.billingAddress)||old.pan||old.city||old.pincode)return old;
          if(old.billingAddress?.stateCode && old.billingAddress.stateCode!==data.stateCode)return old;
          return data.name ? apply(old,data,lead,false) : old;
        });
      }catch(e){if(active)set({gstin,notice:e.response?.data?.error?.message||'GST lookup failed. Retry or enter manually.'})}
    },450);
    return ()=>{active=false;clearTimeout(timer)};
  },[gstin,attempt,unchanged,initial,update,lead]);
  if(gstin.length!==15)return null;
  const r=response?.gstin===gstin?response:null;
  if(!r && unchanged && !attempt)return <button className="btn" type="button" onClick={()=>retry(n=>n+1)}>Look up GSTIN</button>;
  if(!r)return <p role="status">Checking GSTIN…</p>;
  return <div role="status" style={{gridColumn:'1 / -1'}}>
    <p>{[r.notice||'GST registration · '+r.status,r.name,r.tradeName,r.pan,r.address,r.city,r.district,r.state,r.pincode].filter(Boolean).join(' · ')}</p>
    {r.name && <button type="button" className="btn" onClick={()=>{
      if(window.confirm('Replace corresponding name and address fields with the displayed GST details? Review all fields before saving.'))update(old=>apply(old,r,lead,true));
    }}>Apply GST details</button>}
    {r.notice && <button type="button" className="btn" onClick={()=>retry(n=>n+1)}>Retry lookup</button>}
  </div>;
}
