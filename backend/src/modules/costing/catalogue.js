import {check} from './pricing.js';

const literal=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
export function pageOffset(q) {
  const n=Number(q.offset||0);
  check(Number.isSafeInteger(n)&&n>=0&&n<=1000000,'Invalid page offset');
  return n;
}

export function catalogueFilter(plant,q) {
  const filter={plant,active:true,status:'published',template:{$ne:true}};
  for(const key of ['category','make','rating','poles','kA']) {
    const value=String(q[key]??'').trim();
    if(!value)continue;
    check(value.length<=160);
    if(key==='category'||key==='make')filter[key]=value;
    else {
      // Older reviewed rows contain both numeric and printed strings, e.g. 3, "3P".
      const unit={rating:'A',poles:'P',kA:'kA'}[key];
      const num=value.replace(new RegExp('\\s*'+unit+'$','i'),'');
      filter['attributes.'+key]=/^\d+(?:\.\d+)?$/.test(num)
        ?{$in:[Number(num),new RegExp('^'+literal(num)+'(?:\\s*'+unit+')?$','i')]}:value;
    }
  }
  const term=String(q.q||'').trim().slice(0,96);
  if(term){
    const regex=new RegExp(literal(term),'i');
    filter.$or=['display','category','make','series','description'].map(k=>({[k]:regex}));
    const code=term.replace(/[\s.^-]/g,'').toUpperCase();
    if(code)filter.$or.push({code:new RegExp(literal(code))});
  }
  if(q.key) filter.equivalence_key=String(q.key);
  return filter;
}

export const itemProjection={sources:0,'source.raw':0,'source.printed':0,plant:0,flags:0};

export async function priceHistory({plant,col,q}) {
  const item=await col('Items').findOne({plant,_id:String(q.id),status:'published'});
  check(item,'Select a published part');
  // Identical codes may belong to different makes. Join only books in this plant.
  return col('History').aggregate([
    {$match:{plant,code:item.code}},
    {$lookup:{from:'priceBooks',localField:'book',foreignField:'_id',as:'edition'}},
    {$unwind:'$edition'},
    {$match:{'edition.make':item.make,'edition.plant':plant}},
    {$sort:{at:-1,_id:-1}},{$skip:pageOffset(q)},{$limit:50},
    {$project:{list:'$edition.series',effective:'$edition.effective',before:1,after:1,action:1,decision:1,at:1}}
  ]).toArray();
}
