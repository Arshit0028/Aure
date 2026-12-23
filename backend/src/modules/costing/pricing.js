export const makes = ['Siemens','ABB','Schneider','L&K','Havells'];
export function check(value, message='Invalid price book data') {
  if (!value) throw Object.assign(new Error(message), { status:422, expose:true });
}

export function validate(r) {
  check(typeof r.display==='string' && r.display.trim(), 'Enter catalogue number');
  check(r.source?.note?.trim() || (r.source?.book && r.source.raw && r.source.page && r.source.bbox?.length===4), 'Missing evidence');
  const {type,paise,basis}=r.price;
  check(type==='LIST' ? Number.isSafeInteger(paise) && paise>0 && ['LP','MRP'].includes(basis)
    : paise===null && ['PRICE_ON_REQUEST','REFER_OTHER_PRICELIST','NOT_PRICED'].includes(type),'Check paise and price basis');
  check(r.category?.trim() && r.attributes && Object.getPrototypeOf(r.attributes)===Object.prototype);
  check(Object.entries(r.attributes).every(([k,v])=>/^[\w ]+$/.test(k) && ['string','number','boolean'].includes(typeof v)));
  return r;
}

export function equivalence(r) {
  const required={MCB:['poles','rating','curve','kA'],RCCB:['poles','rating','type','mA']}[r.category];
  if (!required?.every(k=>r.attributes[k])) return null;
  return JSON.stringify([r.category,Object.entries(r.attributes).sort(([a],[b])=>a.localeCompare(b))]);
}

export function changes(rows,old,prior) {
  const byCode=new Map(old.map(x=>[x.code,x]));
  const seen=new Set();
  const diff=[];
  for(const r of rows){
    const prev=byCode.get(r.code);
    const before=prev?.price.paise, after=r.price.paise;
    const conflict=before!=null && after!=null && (before!==after || prev.price.basis!==r.price.basis);
    const action=seen.has(r.code)?'duplicate':!prev?'new':before!=null && after==null?'retain':
      conflict?'conflict':before===null && after!=null?'resolve':'update';
    diff.push({code:r.code,action,before,after,percent:before && after ? (after-before)*100/before:null});
    seen.add(r.code);
  }
  for(const x of prior) if(!seen.has(x.code)) diff.push({code:x.code,action:'removed',before:x.price.paise,after:null});
  return diff;
}

export function snapshot(lines,items,previous=new Map()) {
  check(Array.isArray(lines) && lines.length && lines.length<=500);
  const totals=new Map();
  return lines.map(({panel,feeder,qty,cells,selected:choice})=>{
    check(panel?.trim() && feeder?.trim() && Number.isSafeInteger(qty) && qty>0 && qty<=100000 && Array.isArray(cells) && cells.length);
    const used=new Set();
    let key;
    const selected=cells.map(({id,bps,override,manual,revision},index)=>{
      const r=manual?validate({display:manual.display,category:manual.category,attributes:{},price:manual.price,
        source:{note:manual.note},make:manual.make,manualItem:true}):previous.get(id+'@'+revision)||items.get(id);
      check(r && !r.display.trim().endsWith('..') && !r.template && (manual || revision===r.revision),'Master changed. Select the item again.');
      if(manual)check(typeof r.make==='string' && r.make.trim() && r.make.length<=80 && !Object.hasOwn(Object.prototype,r.make)
        && typeof manual.note==='string' && manual.note.length<=1000 && r.display.length<=160 && r.category.length<=160 && r.price.type==='LIST','Check manual item');
      check(!used.has(r.make) && Number.isInteger(bps) && bps>=0 && bps<=10000);
      used.add(r.make);
      const current=equivalence(r);
      if(!index) key=current;
      const mismatch=index>0 && (!key || current!==key);
      check(!mismatch || override===true,'Confirm NOT identical');
      const value=r.price.paise;
      const net=value==null?null:Number((BigInt(value)*BigInt(10000-bps)+5000n)/10000n);
      const total=net===null?null:net*qty;
      totals.set(r.make,(totals.get(r.make)||0)+(total??0));
      check(Number.isSafeInteger(totals.get(r.make)),'Total too large');
      return {...r,bps,net,total,override:mismatch};
    });
    const make=choice??selected[0].make;
    check(used.has(make),'Choose a make');
    return {panel:panel.trim(),feeder:feeder.trim(),qty,item:selected[0].category,selected:make,cells:selected};
  });
}
