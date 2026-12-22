import mongoose from 'mongoose';
import {randomUUID} from 'node:crypto';
import {Router,json} from 'express';
import {currentPlantScope} from '../../tenancy/plantScope.js';
import {makes,check,validate,changes,equivalence,snapshot} from './pricing.js';

async function worker(payload){
  check(process.env.PRICE_SECRET && process.env.PRICE_WORKER,'Price worker unavailable');
  const response=await fetch(process.env.PRICE_WORKER,{method:'POST',signal:AbortSignal.timeout(15000),
    headers:{Authorization:'Bearer '+process.env.PRICE_SECRET,'Content-Type':'application/json'},body:JSON.stringify(payload)});
  check(response.ok,'Price worker rejected job');
  return response.json();
}

export function books(can){
  const router=Router();
  router.use(json({limit:'2mb'}));
  function route(method,path,admin,fn){
    router[method](path,can(...(admin?['costing.import']:['costing.post','costing.import'])),async(req,res,next)=>{
      try {
        const scope=await currentPlantScope();
        const plant=String(req.headers['x-plant']||scope?.default||'');
        check(/^[a-f0-9]{24}$/i.test(plant) && (!scope||scope.ids.map(String).includes(plant)),'Select an authorised plant');
        const db=mongoose.connection.db;
        const col=name=>db.collection('price'+name);
        check(req.user._id||req.user.id);
        const actor=String(req.user._id||req.user.id);
        const audit=(action,detail,session)=>col('Audit').insertOne({plant,actor,action,detail,at:new Date()},{session});
        const data=await fn({plant,actor,col,audit,b:req.body||{},q:req.query,p:req.params});
        res.json({data});
      } catch(e){next(e)}
    });
  }
  route('get','/books',true,({col,plant})=>col('Books').find({plant}).sort({at:-1}).limit(100).toArray());
  route('post','/upload',true,async({plant,col,b,actor,audit})=>{
    check(makes.includes(b.make) && typeof b.name==='string' && /\.pdf$/i.test(b.name) && typeof b.sha256==='string' && /^[a-f0-9]{64}$/.test(b.sha256));
    check(Number.isInteger(b.size) && b.size>0 && b.size<=250*1024*1024 && b.series?.trim());
    const _id=plant+'-'+b.sha256;
    const existing=await col('Books').findOne({_id});
    if(existing && !['pending','failed'].includes(existing.status)) return {id:_id};
    const path=plant+'/'+randomUUID()+'.pdf';
    const signed=await worker({type:'put',path,size:b.size});
    await col('Books').replaceOne({_id,status:{$in:['pending','failed']}},{_id,plant,path,actor,name:b.name,series:b.series.trim(),
      make:b.make,sha256:b.sha256,status:'pending',at:new Date(),version:0},{upsert:true});
    await audit('upload',_id);
    return {...signed,id:_id};
  });
  route('post','/queue',true,async({col,plant,b})=>{
    check(typeof b.id==='string');
    const filter={plant,_id:b.id,status:'pending'};
    check((await col('Books').updateOne(filter,{$set:{status:'queued'}})).modifiedCount);
    try {
      for(const name of ['Rows','Pages']) await col(name).deleteMany({plant,book:b.id});
      return await worker({plant,id:b.id,type:'import'});
    } catch(e){
      await col('Books').updateOne({...filter,status:'queued'},{$set:{status:'failed'}});
      throw e;
    }
  });
  route('get','/pages/:book',true,({col,plant,p})=>col('Pages').find({plant,book:p.book},{projection:{words:0}}).sort({page:1}).toArray());
  route('get','/page/:book/:page',true,({col,plant,p})=>col('Rows').find({plant,book:p.book,'source.page':Number(p.page)}).toArray());
  route('get','/source/:book/:page',false,async({col,plant,p})=>{
    const page=await col('Pages').findOne({plant,book:p.book,page:Number(p.page)});
    check(page);
    return worker({type:'get',path:page.path});
  });

  route('post','/recover/:book/:page',true,async({col,plant,p,b,audit})=>{
    check(Number.isSafeInteger(b.version));
    const filter={plant,book:p.book,page:Number(p.page)};
    return mongoose.connection.transaction(async session=>{
      const book=await col('Books').findOne({plant,_id:p.book,status:'review',version:b.version},{session});
      const page=await col('Pages').findOne(filter,{session});
      check(book && page && Array.isArray(b.rect) && b.rect.length===4 && b.rect.every(Number.isFinite));
      const [left,top,right,bottom]=b.rect;
      const words=page.words.filter(([x,y,x1,y1])=>left<=(x+x1)/2 && (x+x1)/2<=right && top<=(y+y1)/2 && (y+y1)/2<=bottom);
      check(words.length>0 && words.length<100,'Draw a tighter box around the printed row');
      const bbox=[0,1,2,3].map(i=>(i<2?Math.min:Math.max)(...words.map(w=>w[i])));
      const source={file:book.name,book:p.book,page:filter.page,size:page.size,bbox,raw:words.map(w=>w[4]).join(' ')};
      const result=await col('Rows').insertOne({plant,book:p.book,make:book.make,display:'',code:'',category:'',attributes:{},
        stock:null,pack:null,price:{type:'NOT_PRICED',paise:null,basis:null},source,flags:['Recovered span'],confidence:'uncertain',status:'review'},{session});
      await col('Pages').updateOne(filter,{$inc:{count:1},$set:{checked:false}},{session});
      await col('Books').updateOne({_id:p.book},{$inc:{version:1}},{session});
      await audit('recover',source,session);
      return result.insertedId;
    });
  });
  route('post','/review/:book/:page',true,async({plant,col,p,b,audit})=>{
    check(Number.isSafeInteger(b.version));
    const filter={plant,book:p.book,page:Number(p.page)};
    return mongoose.connection.transaction(async session=>{
      check((await col('Books').updateOne({plant,_id:p.book,status:'review',version:b.version},
        {$inc:{version:1}},{session})).modifiedCount,'Refresh this review');
      const rows=await col('Rows').find({plant,book:p.book,'source.page':filter.page},{session}).toArray();
      check(Array.isArray(b.rows) && rows.length===b.rows.length);
      for(const row of rows){
        const edit=b.rows.find(x=>x._id===String(row._id));
        check(edit);
        const {display,price,attributes,category,stock,pack}=edit;
        const code=display.trim().replace(/(?:\d\)|@|¹⁾)$/,'').replace(/[\s.^-]/g,'').toUpperCase();
        const update=edit.reject?{status:'rejected'}:{display,code,price,attributes,category,stock,pack,status:'verified'};
        if(!edit.reject){
          check(code && row.source.raw.replace(/[\s.^-]/g,'').toUpperCase().includes(code),'Catalogue number must appear in source span');
          if (row.price.paise!==price.paise || row.display!==display) check(edit.reason?.trim(),'Explain catalogue or price correction');
          validate({...row,...update});
        }
        await col('Rows').updateOne({_id:row._id},{$set:update},{session});
        await audit('review',{before:row,update,reason:edit.reason},session);
      }
      check((await col('Pages').updateOne(filter,{$set:{checked:true}},{session})).matchedCount);
      await audit('page',filter,session);
      return true;
    });
  });

  async function plan({plant,col,p},session){
    const book=await col('Books').findOne({plant,_id:p.book,status:'review'},{session});
    check(book);
    const {make,series}=book;
    const previous=await col('Books').findOne({plant,make,series,status:'published'},{session});
    const rows=await col('Rows').find({plant,book:p.book,status:{$in:['approved','verified']}},{session}).toArray();
    const old=await col('Items').find({plant,make,active:true},{session}).toArray();
    const prior=previous?old.filter(x=>x.source.book===previous._id):[];
    const diff=changes(rows,old,prior);
    const version=await col('Versions').findOne({_id:plant},{session});
    return {book,previous,rows,old,diff,token:book.version+'-'+(version?.n||0)};
  }
  route('get','/diff/:book',true,async ctx=>{
    const {diff,token}=await plan(ctx);
    return {diff,token};
  });
  route('post','/publish/:book',true,async ctx=>mongoose.connection.transaction(async session=>{
    const {col,plant,p,b,audit}=ctx;
    const {book,previous,rows,old,diff,token}=await plan(ctx,session);
    check(token===b.token && rows.length && !diff.some(x=>x.action==='duplicate'),'Refresh diff or resolve duplicates');
    check(await col('Pages').countDocuments({plant,book:p.book,checked:true},{session})===book.pages,'Check every page');
    check(typeof b.effective==='string' && /^\d{4}-\d{2}-\d{2}$/.test(b.effective) &&
      new Date(b.effective).toISOString().startsWith(b.effective) && (!book.effective || b.effective===book.effective) &&
      (!previous || previous.effective<=b.effective),'Verify in-page date');
    await col('Versions').updateOne({_id:plant},{$inc:{n:1}},{upsert:true,session});
    const before=new Map(old.map(x=>[x.code,x]));
    const writes=[];
    for(const [i,d] of diff.entries()){
      const prev=before.get(d.code);
      const _id=plant+':'+book.make+':'+d.code;
      if(d.action==='removed'){
        writes.push({updateOne:{filter:{_id},update:{$set:{active:false}}}});
        continue;
      }
      const r=validate(rows[i]);
      const keep=d.action==='retain'||(d.action==='conflict' && b.decisions?.[d.code]==='keep');
      if(d.action==='conflict') check(keep||b.decisions?.[d.code]==='replace','Resolve price conflicts');
      const item={...(keep?prev:r),_id,active:true,revision:randomUUID(),equivalence_key:equivalence(keep?prev:r),
        template:(keep?prev:r).display.trim().endsWith('..'),kit:(keep?prev:r).display.includes('+'),
        effective:keep?prev.effective:b.effective,status:'published',sources:[...(prev?.sources||[]),r.source]};
      writes.push({replaceOne:{filter:{_id},replacement:item,upsert:true}});
    }
    await col('Items').bulkWrite(writes,{session});
    await col('History').insertMany(diff.map(d=>({...d,plant,book:p.book,decision:b.decisions?.[d.code],at:new Date()})),{session});
    if(previous) await col('Books').updateOne({_id:previous._id},{$set:{status:'superseded'}},{session});
    await col('Books').updateOne({_id:p.book},{$set:{status:'published',effective:b.effective,supersedes:previous?._id}},{session});
    await audit('publish',{book:p.book,token,decisions:b.decisions},session);
    return true;
  }));
  route('get','/items',false,async({col,plant,q})=>{
    const term=String(q.q||'').slice(0,64).replace(/[^a-z0-9]/gi,'');
    const regex=new RegExp(term,'i');
    const filter={plant,active:true,template:{$ne:true},$or:[{code:regex},{category:regex}]};
    if(q.make) filter.make=String(q.make);
    if(q.key) filter.equivalence_key=String(q.key);
    if(q.anchor){
      const anchor=await col('Items').findOne({plant,active:true,_id:String(q.anchor)});
      check(anchor);
      filter.category=anchor.category;
      filter.make=q.make?String(q.make):{$ne:anchor.make};
      const fields=Object.entries(anchor.attributes);
      const score=fields.map(([k,v])=>({$cond:[{$eq:['$attributes.'+k,{$literal:v}]},1,0]}));
      return col('Items').aggregate([{$match:filter},{$addFields:{
        matchScore:score.length?{$sum:score}:0,
        exact:anchor.equivalence_key?{$eq:['$equivalence_key',{$literal:anchor.equivalence_key}]}:false
      }},{$sort:{exact:-1,matchScore:-1,_id:1}},{$skip:Math.max(0,Number(q.offset)||0)},{$limit:100}]).toArray();
    }
    return col('Items').find(filter).sort({_id:1}).skip(Math.max(0,Number(q.offset)||0)).limit(100).toArray();
  });
  route('post','/quotes',false,async({col,plant,actor,b,audit})=>{
    check(['HT','LT'].includes(b.voltage) && Array.isArray(b.lines));
    const ids=b.lines.flatMap(l=>l.cells.map(c=>c.id).filter(x=>typeof x==='string'));
    const master=await col('Items').find({plant,active:true,_id:{$in:ids}}).toArray();
    const lines=snapshot(b.lines,new Map(master.map(r=>[r._id,r])));
    const _id=randomUUID();
    await col('Quotes').insertOne({_id,plant,actor,voltage:b.voltage,lines,at:new Date()});
    await audit('quotation',_id);
    return {id:_id};
  });
  route('post','/export/:id',false,async({col,plant,actor,p,b,audit})=>{
    const quote=await col('Quotes').findOne({plant,actor,_id:p.id});
    check(quote && ['xlsx','pdf'].includes(b.format));
    const selected=makes.filter(m=>(!b.make||b.make===m)&&quote.lines.some(l=>l.cells.some(c=>c.make===m)));
    check(selected.length);
    const _id=randomUUID();
    await col('Exports').insertOne({...quote,_id,quote:p.id,format:b.format,makes:selected,path:plant+'/'+_id+'.'+b.format,status:'queued'});
    await worker({plant,type:'export',id:_id});
    await audit('export',_id);
    return {id:_id};
  });
  route('get','/export/:id',false,async({col,plant,actor,p})=>{
    const item=await col('Exports').findOne({plant,actor,_id:p.id});
    check(item);
    return item.status==='ready'?worker({type:'get',path:item.path}):{status:item.status};
  });
  return router;
}
