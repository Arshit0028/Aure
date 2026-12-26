import { isUtf8 } from 'node:buffer';
import XLSX from 'xlsx';
import mongoose from 'mongoose';
import { extractPdfLocal } from './pdfLocal.js';
import { pdfReader } from './pdfReads.js';
import { prepareTender } from './tenderTables.js';
import { signInspection } from './sourceReview.js';
import { badRequest, conflict } from '../../utils/errors.js';
import { digest, identity, masterSku, normalizeRows, summary, allocateTax, MAX_PROJECT_FILE_BYTES } from './policy.js';

const readPdf=pdfReader(extractPdfLocal);
const M=n=>mongoose.model(n);
const ext=f=>String(f?.originalname||'').split('.').pop().toLowerCase();
export function validateFile(file) {
  if(!file?.buffer?.length || file.buffer.length>MAX_PROJECT_FILE_BYTES || !['xlsx','xls','csv','pdf'].includes(ext(file))) throw badRequest('Choose a PDF, Excel or CSV file, at most 32 MB.');
  if(ext(file)==='pdf'&&!file.buffer.subarray(0,1024).includes('%PDF-'))throw badRequest('Invalid PDF file.');
  return file;
}
function workbook(file) {
  // SheetJS otherwise treats BOM-less CSV as a legacy code page.
  const csvOptions=ext(file)==='csv'&&isUtf8(file.buffer)?{codepage:65001}:{};
  let wb;try{wb=XLSX.read(csvOptions.codepage && file.buffer.subarray(0,3).toString("hex")==="efbbbf" ? file.buffer.subarray(3) : file.buffer,{...csvOptions,type:'buffer',sheetRows:1002,cellFormula:true,cellText:true,cellNF:true,raw:true});}catch{throw badRequest('The workbook could not be read.');}
  if(wb.SheetNames.length>30)throw badRequest('Select a workbook with up to 30 worksheets.');
  const sheets=wb.SheetNames.map(name=>{
    const ws=wb.Sheets[name];if(!ws?.['!ref'])return {name,rows:[]};
    const range=XLSX.utils.decode_range(ws['!fullref']||ws['!ref']);
    // Formatting can extend !ref far beyond the data. Only trim unused
    // columns when every row was read. Never discard a cell or a truncated tail.
    if(range.e.r<1000&&range.e.c>=50){
      range.e.c=0;
      for(const address of Object.keys(ws)){
        if(address.startsWith('!'))continue;
        const cell=ws[address];
        if(cell.f||cell.t==='e'||(cell.v!=null&&cell.v!==''))range.e.c=Math.max(range.e.c,XLSX.utils.decode_cell(address).c);
      }
    }
    if(range.e.r>=1000||range.e.c>=50)throw badRequest('Worksheet '+name+' exceeds 1,000 rows or 50 columns. Split the schedule, preserving original references.');
    const rows=[];
    for(let r=0;r<=range.e.r;r++){
      const values=[];for(let c=0;c<=range.e.c;c++){const cell=ws[XLSX.utils.encode_cell({r,c})];const v=cell?.t==='n'&&String(cell.z||'').includes('%')?String(cell.w??(cell.v*100)+'%'):cell?.v;values.push(cell?.f?{formula:true,value:cell.t==='e'||cell.v==null?null:v}:cell?.t==='e'?{error:true}:v??'');}
      rows.push(values);
    }return {name,rows};
  });return {sheets};
}
// Local-only. An obsolete consent flag from an older client cannot enable remote extraction.
export async function inspectAnnexure(file,plant){
  validateFile(file);const sourceHash=digest(file.buffer);
  const local=ext(file)==='pdf'?await readPdf(file.buffer,plant,sourceHash):workbook(file);
  const draft=prepareTender(local.sheets||[]);
  const result={sourceHash,...local,...draft,method:ext(file)==='pdf'?'LOCAL':'WORKBOOK',warnings:[...(local.warnings||[]),...draft.warnings]};
  // Raw OCR passes stay local. Send the original cells and the evidence
  // for each suggested change, not three copies of every PDF table.
  if(local.sheets&&ext(file)==='pdf'){
    result.sheets=local.sheets.map(({cellReads,...sheet})=>sheet);
  }
  return {...result,receipt:signInspection(result,plant)};
}

function compatible(p,row) {
  // Priced raw-material supply may reference a raw item; it is a project point,
  // not a manufacturing order. Explicit takeoff must reference stockable material.
  const stockable=['RAW','CONSUMABLE','SPARE','FG','WIP','ASSET'].includes(p.type);
  const saleable=p.isProduct===true&&p.productStatus==='ACTIVE'&&p.isSaleable===true;
  const work=p.type==='SERVICE'&&p.isManufactured!==true&&p.isSerialTracked!==true;
  return p.isActive!==false&&identity(p.name)===identity(row.description)&&p.uom?.code===row.uom&&
    (row.kind==='MATERIAL'?stockable:row.kind==='WORK'?saleable&&work:saleable&&p.type!=='SERVICE');
}

const UOM_CATALOG = {
  NOS: ['Numbers', 0], PCS: ['Pieces', 0], SET: ['Set', 0], SETS: ['Sets', 0],
  LOT: ['Lot', 3], L: ['Lot / Litre (L)', 3], JOB: ['Job / Lump Sum', 3],
  PAIR: ['Pair', 0], BOX: ['Box', 0], PKT: ['Packet', 0], BAG: ['Bag', 0],
  DRUM: ['Drum', 0], ROLL: ['Roll', 0], KIT: ['Kit', 0], UNIT: ['Unit', 0],
  PT: ['Point', 0], POINTS: ['Points', 0],
  MTR: ['Metre', 3], KM: ['Kilometre', 3], CM: ['Centimetre', 2], MM: ['Millimetre', 2],
  FT: ['Foot', 3], INCH: ['Inch', 2],
  SQM: ['Square Metre', 3], SQFT: ['Square Foot', 3],
  CUM: ['Cubic Metre', 3], CFT: ['Cubic Foot', 3],
  KG: ['Kilogram', 3], GM: ['Gram', 3], MT: ['Metric Tonne', 3], TON: ['Tonne', 3], QTL: ['Quintal', 3],
  LTR: ['Litre', 3], ML: ['Millilitre', 2],
  HR: ['Hour', 2], DAY: ['Day', 2], DAYS: ['Days', 2], WK: ['Week', 2], WEEK: ['Week', 2],
  MONTH: ['Month', 2], MONTHS: ['Months', 2], YEAR: ['Year', 2], YEARS: ['Years', 2],
  KVA: ['Kilovolt-Ampere', 2], KW: ['Kilowatt', 2], KWH: ['Kilowatt-Hour', 2], AMP: ['Ampere', 2],
};
function uomMeta(code) {
  const entry = UOM_CATALOG[code];
  return entry ? { name: entry[0], decimals: entry[1] } : { name: code, decimals: 3 };
}
function pickTax(taxes, rate) {
  if (rate === 0) {
    return taxes.find(t => Number(t.rate) === 0 && (t.type === 'NONE' || t.code === 'NIL' || t.code === 'GST0'))
      || taxes.find(t => Number(t.rate) === 0)
      || null;
  }
  const matches = taxes.filter(t => t.type === 'GST' && Number(t.rate) === rate);
  if (matches.length <= 1) return matches[0] || null;
  const slug = String(rate).replace('.', '_');
  return matches.find(t => t.code === 'GST' + slug || t.code === 'GST' + String(rate)) || matches[0];
}
function taxDraft(rate) {
  const slug = String(rate).replace('.', '_');
  return {
    code: rate === 0 ? 'GST0' : 'GST' + slug,
    name: rate === 0 ? 'GST 0% (Exempt)' : 'GST ' + rate + '%',
    rate,
    type: rate === 0 ? 'NONE' : 'GST',
    action: 'CREATE'
  };
}

export async function reviewMasters({plant,rows:input,sourceHash,taxMethod="GROUP",allowDistinctKinds=false,session=null}){
  const distinctKinds = Boolean(allowDistinctKinds);
  const rows=normalizeRows(input);const taxCalculation=allocateTax(rows,taxMethod);
  if(!/^[a-f\d]{64}$/.test(String(sourceHash)))throw badRequest('Attach the source annexure before review.');
  const names=[...new Set(rows.map(r=>r.description))].map(name=>new RegExp('^\\s*'+name.split(/\s+/).map(s=>s.replace(/[.*+?^$${}()|[\]\\]/g,'\\$&')).join('\\s+')+'\\s*$','i'));
  const codes=[...new Set(rows.flatMap(r=>[r.sku,masterSku(r,false),masterSku(r,true)]).filter(Boolean))];
  const uomCodes=[...new Set(rows.map(r=>r.uom))];
  // Case-insensitive literal names via collation, never fuzzy matching.
  const itemQuery=M('Item').find({plant,$or:[{sku:{$in:codes}},{name:{$in:names}}]}).select('sku name type uom isProduct isSaleable productStatus isActive isManufactured isSerialTracked updatedAt').populate('uom','code isActive').session(session).lean();
  const unitQuery=M('Uom').find({code:{$in:uomCodes}}).select('code name decimals isActive').session(session).lean();
  const taxRates=[...new Set(rows.filter(r=>r.gst!==null).map(r=>r.gst))];
  const taxQuery=taxRates.length?M('Tax').find({rate:{$in:taxRates},type:{$in:['GST','NONE']},isActive:true}).select('code name rate type').sort({createdAt:1}).session(session).lean():[];
  // Mongo sessions require serial operations inside a transaction.
  const [products,units,taxes] = session
    ? [await itemQuery, await unitQuery, await taxQuery]
    : await Promise.all([itemQuery,unitQuery,taxQuery]);
  const bySku=new Map(), byName=new Map();
  for(const product of products){
    bySku.set(product.sku,product);
    const name=identity(product.name);
    if(!byName.has(name))byName.set(name,[]);
    byName.get(name).push(product);
  }
  const unitsByCode=new Map(units.map(u=>[u.code,u]));
  const kindsByName=new Map();
  for(const r of rows){
    const k=identity(r.description);
    if(!kindsByName.has(k))kindsByName.set(k,new Set());
    kindsByName.get(k).add(r.kind);
  }
  const newUomsMap=new Map(), newTaxesMap=new Map();
  const pickBestMatch=list=>[...list].sort((a,b)=>{
    const ap=String(a.sku||'').startsWith('NILS002-PRJ-')?0:1;
    const bp=String(b.sku||'').startsWith('NILS002-PRJ-')?0:1;
    if(ap!==bp)return ap-bp;
    return new Date(b.updatedAt||0).getTime()-new Date(a.updatedAt||0).getTime();
  })[0];
  const results=rows.map(r=>{
    const errors=[];const code=r.sku?bySku.get(r.sku):null;
    const idKey=identity(r.description);
    const named=byName.get(idKey) || [];
    const matching=(code?[code]:named).filter(p=>compatible(p,r));
    const sameUomNamed=named.filter(p=>p.uom?.code===r.uom);
    const useDistinctSku=distinctKinds&&(kindsByName.get(idKey).size>1||(!matching.length&&!code&&sameUomNamed.length>0));
    const targetSku=masterSku(r,useDistinctSku);
    const proposed=bySku.get(targetSku);
    let needsFreshSku=false;
    if(code&&!matching.length)errors.push('Selected SKU conflicts with description, UOM, status or item type. Review master; it will not be overwritten.');
    if(!code&&proposed&&!compatible(proposed,r)){
      if(distinctKinds)needsFreshSku=true;
      else errors.push('Existing project SKU conflicts with this line. Review master.');
    }
    if(matching.length>1&&(!distinctKinds||code))errors.push('Multiple matching National records. Enter the exact verified SKU.');
    if(!matching.length&&!code&&!distinctKinds&&sameUomNamed.length)errors.push('A National master with this name and unit already exists with a different item type or status. Enable distinct item types or enter the exact SKU.');
    const item=matching.length===1?matching[0]:(matching.length>1&&distinctKinds&&!code?pickBestMatch(matching):null);
    const u=unitsByCode.get(r.uom)||null;
    if(!u){
      if(!newUomsMap.has(r.uom)){const meta=uomMeta(r.uom);newUomsMap.set(r.uom,{code:r.uom,name:meta.name,decimals:meta.decimals,action:'CREATE'});}
    }else if(u.isActive===false){
      if(!newUomsMap.has(r.uom)){const meta=uomMeta(r.uom);newUomsMap.set(r.uom,{code:r.uom,name:u.name||meta.name,decimals:u.decimals??meta.decimals,action:'REACTIVATE',id:String(u._id)});}
    }
    const sku=item?.sku||targetSku;
    const matchedTax=r.gst!==null?pickTax(taxes,r.gst):null;
    if(!item&&r.gst!==null&&!matchedTax&&!newTaxesMap.has(r.gst)){
      newTaxesMap.set(r.gst,taxDraft(r.gst));
    }
    return {
      ...r,sku,
      item:item?{id:String(item._id),sku:item.sku,name:item.name,type:item.type,version:item.updatedAt}:null,
      create:!item&&!errors.length?{sku,uomId:u?String(u._id):null,uomCode:r.uom,taxId:matchedTax?String(matchedTax._id):undefined,gstRate:r.gst,type:r.kind==='MATERIAL'?'RAW':r.kind==='WORK'?'SERVICE':'FG'}:null,
      ...(needsFreshSku?{_needsFreshSku:true}:{}),
      errors
    };
  });
  // Same normalized name may legitimately recur across BOQ points (with different
  // rates, quantities, or UOMs — each UOM yields a distinct deterministic SKU).
  // Different classifications (WORK vs PRODUCT vs MATERIAL) require opt-in
  // distinct item types so accidental misclassifications stay guarded by default.
  if(!distinctKinds){
    const byIdentity=new Map();
    for(const r of results){
      const key=identity(r.description);
      if(!byIdentity.has(key))byIdentity.set(key,[]);
      byIdentity.get(key).push(r);
    }
    for(const group of byIdentity.values()){
      if(new Set(group.map(x=>x.kind)).size<=1)continue;
      const message='Same master identity has conflicting unit or classification in this tender. Resolve the exact existing master or enable distinct item types.';
      for(const r of group){
        if(!r.errors.includes(message))r.errors.push(message);
        r.create=null;
      }
    }
  }
  const proposals=results.filter(r=>r.create&&!r.errors.length);
  const keys=new Map();
  for(const r of proposals){
    const prev=keys.get(r.create.sku);
    if(prev&&(identity(prev.description)!==identity(r.description)||prev.kind!==r.kind||prev.uom!==r.uom)){
      const msg='Conflicting new master definitions.';
      if(!r.errors.includes(msg))r.errors.push(msg);
      if(!prev.errors.includes(msg))prev.errors.push(msg);
      r.create=null;prev.create=null;
    }else keys.set(r.create.sku,r);
  }
  // Only global uniqueness strings are queried, no cross-plant record details.
  const activeSkus=[...new Set(results.filter(r=>r.create&&!r.errors.length).map(r=>r.create.sku))];
  const occupied=!activeSkus.length?[]:await M('Item').collection.find({sku:{$in:activeSkus}},{projection:{_id:0,sku:1},...(session?{session}:{})}).toArray();
  const occupiedSet=new Set(occupied.map(p=>p.sku));
  const needsFallback=distinctKinds?results.filter(r=>r.create&&(r._needsFreshSku||occupiedSet.has(r.create.sku))):[];
  if(needsFallback.length){
    const candidatePool=new Set();
    const candidatesByKey=new Map();
    for(const r of needsFallback){
      const defKey=`${r.kind}|${identity(r.description)}|${r.uom}`;
      if(candidatesByKey.has(defKey))continue;
      const base=masterSku(r,true);
      const list=[base,...Array.from({length:12},(_,idx)=>`${base.slice(0,32)}-V${idx+2}`)];
      candidatesByKey.set(defKey,list);
      for(const s of list)candidatePool.add(s);
    }
    const takenRows=await M('Item').collection.find({sku:{$in:[...candidatePool]}},{projection:{_id:0,sku:1},...(session?{session}:{})}).toArray();
    const taken=new Set([...occupiedSet,...takenRows.map(p=>p.sku)]);
    const claimed=new Map();
    for(const r of needsFallback){
      const defKey=`${r.kind}|${identity(r.description)}|${r.uom}`;
      if(!claimed.has(defKey)){
        const free=(candidatesByKey.get(defKey)||[]).find(s=>!taken.has(s));
        if(free){taken.add(free);claimed.set(defKey,free);}
      }
      const nextSku=claimed.get(defKey);
      if(nextSku){r.sku=nextSku;r.create.sku=nextSku;}
      else{r.errors.push('Proposed SKU is unavailable. Resolve identity in National master.');r.create=null;}
    }
  }
  for(const r of results){
    delete r._needsFreshSku;
    if(r.create&&occupiedSet.has(r.create.sku)){
      r.errors.push('Proposed SKU is unavailable. Resolve identity in National master.');
      r.create=null;
    }
  }
  const total=summary(rows);
  const taxComplete=taxCalculation.complete,taxTotal=taxCalculation.total;
  const newUoms=[...newUomsMap.values()], newTaxes=[...newTaxesMap.values()];
  const newCount=new Set(results.filter(r=>r.create&&!r.errors.length).map(r=>r.create.sku)).size;
  return {
    rows:results,total,taxTotal,taxComplete,taxMethod,sourceHash,
    allowDistinctKinds:distinctKinds,newUoms,newTaxes,
    ready:results.every(r=>!r.errors.length),newCount,
    token:digest({plant:String(plant),sourceHash,results,total,taxMethod,taxTotal,allowDistinctKinds:distinctKinds,newUoms,newTaxes})
  };
}
export async function ensureMasters(review,plant,actor,session) {
  if(!session?.inTransaction()||!review.ready)throw conflict('Master review is not ready.');
  const uomByCode=new Map();
  for(const u of review.newUoms||[]){
    const existing=await M('Uom').findOne({code:u.code}).session(session);
    if(existing){
      if(existing.isActive===false){
        existing.isActive=true;
        existing.updatedBy=actor._id;
        await existing.save({session});
      }
      uomByCode.set(u.code,String(existing._id));
    }else{
      const [createdUom]=await M('Uom').create([{code:u.code,name:u.name,decimals:u.decimals,isActive:true,createdBy:actor._id}],{session});
      uomByCode.set(u.code,String(createdUom._id));
    }
  }
  const taxByRate=new Map();
  for(const t of review.newTaxes||[]){
    const existing=await M('Tax').findOne({rate:t.rate,type:t.rate===0?{$in:['NONE','GST']}:'GST',isActive:true}).sort({createdAt:1}).session(session);
    if(existing){
      taxByRate.set(t.rate,String(existing._id));
      continue;
    }
    const byCode=await M('Tax').findOne({code:t.code}).session(session);
    let code=t.code;
    if(byCode){
      if(byCode.isActive===false&&Number(byCode.rate)===t.rate&&(t.rate===0||byCode.type==='GST')){
        byCode.isActive=true;
        byCode.updatedBy=actor._id;
        await byCode.save({session});
        taxByRate.set(t.rate,String(byCode._id));
        continue;
      }
      code=t.code+'_PRJ';
    }
    const [createdTax]=await M('Tax').create([{code,name:t.name,rate:t.rate,type:t.type,isActive:true,createdBy:actor._id}],{session});
    taxByRate.set(t.rate,String(createdTax._id));
  }
  const created=new Map(),out=[];
  for(const r of review.rows){
    let id=r.item?.id||created.get(r.sku);
    if(!id){
      const product=r.kind!=='MATERIAL';
      const uomId=r.create.uomId||uomByCode.get(r.uom);
      if(!uomId)throw conflict('Unit '+r.uom+' could not be resolved in Unit Master.');
      const taxId=r.create.taxId||(r.gst!==null&&r.gst!==undefined?taxByRate.get(r.gst):undefined);
      const unitRate=!r.parent&&Number.isFinite(r.rate)&&r.rate>0?Math.round(r.rate*100)/100:0;
      const [item]=await M('Item').create([{
        plant,sku:r.sku,name:r.description,description:r.description,uom:uomId,
        ...(taxId?{tax:taxId}:{}),...(r.hsnSac?{hsnSac:r.hsnSac}:{}),
        type:r.create.type,isProduct:product,isSaleable:product,isManufactured:false,isSerialTracked:false,
        productStatus:product?'ACTIVE':'DRAFT',isActive:true,category:'National project',
        ...(unitRate>0?(product?{sellingPrice:unitRate}:{standardCost:unitRate}):{}),
        createdBy:actor._id
      }],{session});
      id=String(item._id);created.set(r.sku,id);
    }
    out.push({...r,id});
  }return out;
}


