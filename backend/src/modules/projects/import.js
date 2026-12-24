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
  if(ext(file)==='pdf'&&!file.buffer.subarray(0,5).equals(Buffer.from('%PDF-')))throw badRequest('Invalid PDF file.');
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

export async function reviewMasters({plant,rows:input,sourceHash,taxMethod="GROUP",session=null}){
  const rows=normalizeRows(input);const taxCalculation=allocateTax(rows,taxMethod);
  if(!/^[a-f\d]{64}$/.test(String(sourceHash)))throw badRequest('Attach the source annexure before review.');
  const names=[...new Set(rows.map(r=>r.description))].map(name=>new RegExp('^\\s*'+name.split(/\s+/).map(s=>s.replace(/[.*+?^$${}()|[\]\\]/g,'\\$&')).join('\\s+')+'\\s*$','i')), codes=[...new Set(rows.flatMap(r=>[r.sku,masterSku(r)]).filter(Boolean))];
  // Case-insensitive literal names via collation, never fuzzy matching.
  const itemQuery=M('Item').find({plant,$or:[{sku:{$in:codes}},{name:{$in:names}}]}).select('sku name type uom isProduct isSaleable productStatus isActive isManufactured isSerialTracked updatedAt').populate('uom','code isActive').session(session).lean();
  const unitQuery=M('Uom').find({code:{$in:[...new Set(rows.map(r=>r.uom))]},isActive:true}).select('code').session(session).lean();
  const taxRates=[...new Set(rows.filter(r=>r.gst!==null).map(r=>r.gst))];
  const taxQuery=taxRates.length?M('Tax').find({rate:{$in:taxRates},type:'GST',isActive:true}).select('rate').session(session).lean():[];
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
  const results=rows.map(r=>{
    const errors=[];const code=r.sku?bySku.get(r.sku):null;
    const named=byName.get(identity(r.description)) || [];
    const matching=(code?[code]:named).filter(p=>compatible(p,r));
    const proposed=bySku.get(masterSku(r));
    if(code&&!matching.length)errors.push('Selected SKU conflicts with description, UOM, status or item type. Review master; it will not be overwritten.');
    if(!code&&proposed&&!compatible(proposed,r))errors.push('Existing project SKU conflicts with this line. Review master.');
    if(matching.length>1)errors.push('Multiple matching National records. Enter the exact verified SKU.');
    if(!matching.length&&!code&&named.length)errors.push('A National master with this name already exists but is incompatible. Resolve the identity instead of duplicating it.');
    const item=matching.length===1?matching[0]:null,u=units.find(u=>u.code===r.uom);
    if(!u)errors.push('Missing active unit '+r.uom+' in Unit Master.');
    if(item?.uom?.isActive===false)errors.push('Existing unit is inactive.');
    const sku=item?.sku||masterSku(r),taxMatches=taxes.filter(t=>Number(t.rate)===r.gst);
    if(!item&&r.gst!==null&&taxMatches.length!==1)errors.push('Configure one active GST master at '+r.gst+'% before creating this master.');
    return {...r,sku,item:item?{id:String(item._id),sku:item.sku,name:item.name,type:item.type,version:item.updatedAt}:null,create:!item&&!errors.length?{sku,uomId:String(u._id),taxId:taxMatches.length===1?String(taxMatches[0]._id):undefined,type:r.kind==='MATERIAL'?'RAW':r.kind==='WORK'?'SERVICE':'FG'}:null,errors};
  });
  const proposals=results.filter(r=>r.create);
  // Detect conflicts *within* one upload too, before either record exists.
  // Same normalized name may legitimately recur across BOQ points; different
  // classifications/UOMs need a deliberate master decision, never two clones.
  const namesInDraft=new Map();
  for(const r of results){
    const key=identity(r.description);const prior=namesInDraft.get(key);
    if(prior&&(prior.uom!==r.uom||prior.kind!==r.kind)&&!(prior.item&&r.item&&prior.item.id===r.item.id)){
      const message='Same master identity has conflicting unit or classification in this tender. Resolve the exact existing master or correct the source.';
      if(!r.errors.includes(message))r.errors.push(message);if(!prior.errors.includes(message))prior.errors.push(message);
    }else if(!prior)namesInDraft.set(key,r);
  }
  const keys=new Map();for(const r of proposals){const prev=keys.get(r.create.sku);if(prev&&(identity(prev.description)!==identity(r.description)||prev.kind!==r.kind||prev.uom!==r.uom)){r.errors.push('Conflicting new master definitions.');prev.errors.push('Conflicting new master definitions.');}else keys.set(r.create.sku,r);}
  // Only global uniqueness strings are queried, no cross-plant record details.
  const occupied=!keys.size?[]:await M('Item').collection.find({sku:{$in:[...keys.keys()]}},{projection:{_id:0,sku:1},...(session?{session}:{})}).toArray();
  for(const r of proposals)if(occupied.some(p=>p.sku===r.create.sku))r.errors.push('Proposed SKU is unavailable. Resolve identity in National master.');
  const total=summary(rows);
  const taxComplete=taxCalculation.complete,taxTotal=taxCalculation.total;
  return {rows:results,total,taxTotal,taxComplete,taxMethod,sourceHash,ready:results.every(r=>!r.errors.length),newCount:keys.size,token:digest({plant:String(plant),sourceHash,results,total,taxMethod,taxTotal})};
}
export async function ensureMasters(review,plant,actor,session) {
  if(!session?.inTransaction()||!review.ready)throw conflict('Master review is not ready.');
  const created=new Map(),out=[];
  for(const r of review.rows){
    let id=r.item?.id||created.get(r.sku);
    if(!id){
      const product=r.kind!=='MATERIAL';
      const [item]=await M('Item').create([{plant,sku:r.sku,name:r.description,description:r.description,uom:r.create.uomId,tax:r.create.taxId,type:r.create.type,isProduct:product,isSaleable:product,isManufactured:false,isSerialTracked:false,productStatus:product?'ACTIVE':'DRAFT',isActive:true,category:'National project',createdBy:actor._id}],{session});
      id=String(item._id);created.set(r.sku,id);
    }
    out.push({...r,id});
  }return out;
}

