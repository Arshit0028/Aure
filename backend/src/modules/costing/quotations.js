import mongoose from 'mongoose';
import {randomUUID} from 'node:crypto';
import {check,snapshot} from './pricing.js';
import {pageOffset} from './catalogue.js';

const field=(value='',size=180)=>{
  check(typeof value==='string' && value.length<=size,'Check project and client details');
  return value.trim();
};
const validBps=(value,max=10000)=>{
  check(Number.isInteger(value)&&value>=0&&value<=max,'Check percentages. Gross margin must be under 100%.');
  return value;
};
function rounded(n,d){
  const value=Number((n+d/2n)/d);
  check(Number.isSafeInteger(value),'Total too large');
  return value;
}

// Comparison options do not increase the order quantity. Only the selected
// make on each line participates in the commercial offer.
export function calculate(lines,{overhead=0,margin=0,gst=0}={}){
  const rates={overhead:validBps(overhead),margin:validBps(margin,9999),gst:validBps(gst)};
  const selected=lines.map(l=>l.cells.find(c=>c.make===l.selected));
  check(selected.every(Boolean),'Choose one make per row');
  if(selected.some(c=>c.total==null))return {rates,totals:null};
  const cost=selected.reduce((sum,c)=>sum+BigInt(c.total),0n);
  const extra=rounded(cost*BigInt(overhead),10000n);
  const sale=rounded((cost+BigInt(extra))*10000n,BigInt(10000-margin));
  const tax=rounded(BigInt(sale)*BigInt(gst),10000n);
  const total=rounded(BigInt(sale)+BigInt(tax),1n);
  return {rates,totals:{cost:Number(cost),overhead:extra,margin:sale-extra-Number(cost),sale,tax,total}};
}

export function quoteRoutes(route){
  route('get','/quotes',false,({col,plant,actor,q})=>col('Quotes')
    .find({plant,actor},{projection:{project:1,client:1,at:1,voltage:1,sequence:1,'totals.total':1}})
    .sort({at:-1,_id:1}).skip(pageOffset(q)).limit(50).toArray());
  route('get','/quotes/:id',false,async({col,plant,actor,p})=>{
    const doc=await col('Quotes').findOne({plant,actor,_id:p.id});
    check(doc,'Quotation unavailable');
    return doc;
  });
  route('post','/quotes',false,async({col,plant,actor,b,audit})=>{
    check(['HT','LT'].includes(b.voltage) && Array.isArray(b.lines) && b.lines.length>0 && b.lines.length<=500);
    const project=field(b.project),client=field(b.client);
    const sourceId=field(b.sourceId);
    const source=sourceId?await col('Quotes').findOne({plant,actor,_id:sourceId}):null;
    check((!sourceId||source)&&(!b.revise||source),'Choose an available quotation');
    const ids=new Set();
    for(const l of b.lines){
      check(Array.isArray(l?.cells)&&l.cells.length>0&&l.cells.length<=30 && field(l.panel,80)&&field(l.feeder,80));
      for(const c of l.cells){
        check(c && (c.manual||typeof c.id==='string'));
        if(!c.manual)ids.add(c.id);
      }
    }
    const master=await col('Items').find({plant,status:'published',active:true,_id:{$in:[...ids]}},
      {projection:{sources:0,flags:0}}).toArray();
    const items=new Map(master.map(r=>[r._id,r]));
    // Historical prices come only from the owner's saved server snapshot.
    const previous=new Map();
    for(const l of source?.lines||[]) for(const c of l.cells){
      if(c._id)previous.set(c._id+'@'+c.revision,c);
    }
    const lines=snapshot(b.lines,items,previous);
    const {rates,totals}=calculate(lines,b.rates);
    const _id=randomUUID();
    const root=b.revise?(source.root||source._id):_id;
    const sequence=b.revise?(source.sequence||0)+1:0;
    const quote={_id,root,sequence,plant,actor,voltage:b.voltage,project,client,rates,totals,lines,at:new Date()};
    if(source)quote.basedOn=source._id;
    return mongoose.connection.transaction(async session=>{
      if(b.revise){
        const lock=await col('Quotes').updateOne({_id:source._id,plant,actor,next:{$exists:false}},
          {$set:{next:_id}},{session});
        check(lock.modifiedCount,'A newer revision exists. Open it or duplicate this version.');
      }
      await col('Quotes').insertOne(quote,{session});
      await audit('quotation',{id:_id,sequence,sourceId},session);
      return {id:_id,sequence,totals};
    });
  });
}
