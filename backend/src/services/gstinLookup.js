import {gstinValid} from './supplierIngest.js';
import {GST_STATES} from './workOrderBilling.js';
import {badRequest} from '../utils/errors.js';

const clean=x=>typeof x==='string' ? x.trim() : '';
const root='https://api.sandbox.co.in';
export function gstClient({key,secret,request=fetch}){
  let auth,expires=0;
  const cache=new Map(),pending=new Map();
  function token(){
    if(!auth || Date.now()>=expires){
      expires=Date.now()+3600000;
      auth=request(root+'/authenticate',{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
        headers:{'x-api-key':key,'x-api-secret':secret,'x-api-version':'1.0.0'}}).then(async r=>{
          const value=r.ok && (await r.json()).data?.access_token;
          if(!value) throw Error('GST authentication failed');
          return value;
        }).catch(e=>{auth=null;throw e});
    }
    return auth;
  }
  async function search(base,retry=true){
    const authorization=await token();
    const r=await request(root+'/gst/compliance/public/gstin/search',{method:'POST',redirect:'error',signal:AbortSignal.timeout(6000),
      headers:{'x-api-key':key,'x-api-version':'1.0',authorization,'Content-Type':'application/json'},body:JSON.stringify({gstin:base.gstin})});
    if(r.status===401&&retry){auth=null;return search(base,false)}
    if(!r.ok)throw Error('GST search failed');
    const payload=await r.json();
    const data=payload.data?.data??payload.data;
    if((payload.code && payload.code!==200) || !data || data.gstin!==base.gstin || !clean(data.lgnm))throw Error('Unconfirmed GSTIN');
    const status=clean(data.sts);
    if(status.toLowerCase()!=='active')return {...base,notice:'Registration status '+(status||'unknown')+'. Check before proceeding.'};
    const a=data.pradr?.addr||{};
    const address=[a.bno,a.bnm,a.flno,a.st,a.loc].map(clean).filter(Boolean).join(', ');
    const result={...base,status,name:clean(data.lgnm),tradeName:clean(data.tradeNam),address,city:clean(a.city),
      district:clean(a.dst),pincode:/^[1-9]\d{5}$/.test(String(a.pncd))?String(a.pncd):''};
    if(cache.size>=256)cache.delete(cache.keys().next().value);
    cache.set(base.gstin,{until:Date.now()+300000,result});
    return result;
  }
  return async value=>{
    const gstin=clean(value).toUpperCase(),stateCode=gstin.slice(0,2);
    if(!gstinValid(gstin)||!GST_STATES[stateCode])throw badRequest('Check the GSTIN, state code and check digit.');
    const base={gstin,pan:gstin.slice(2,12),stateCode,state:GST_STATES[stateCode]};
    if(!key||!secret)return {...base,notice:'GST lookup is not configured. Only PAN and state can be derived.'};
    const cached=cache.get(gstin);
    if(cached?.until>Date.now())return cached.result;
    if(!pending.has(gstin))pending.set(gstin,search(base)
      .catch(()=>({...base,notice:'GST details could not be verified. Retry or enter details manually.'}))
      .finally(()=>pending.delete(gstin)));
    return pending.get(gstin);
  };
}
export const lookupGstin=gstClient({key:process.env.GST_API_KEY,secret:process.env.GST_API_SECRET});
