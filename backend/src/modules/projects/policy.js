import crypto from 'node:crypto';

export const MAX_POINTS = 1000;
export const MAX_PROJECT_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_PROJECT_PACKAGE_BYTES = 64 * 1024 * 1024;
export const INLINE_DOCUMENT_BYTES = 15 * 1024 * 1024;
export const STATUSES = ['TENDERING','AWARDED','IN_PROGRESS','TESTING','COMPLETED','CLOSED'];
export const DOCUMENT_TYPES = ['TENDER_SOURCE','AWARD','FREE_SUPPLY','ANNEXURE','PO','BG','AGREEMENT','GTP','DRAWING','TESTING','COMMISSIONING','COMPLETION_CERTIFICATE','EXPENSE_EVIDENCE','PAYMENT_EVIDENCE'];
export const normalize = v => String(v ?? '').trim().replace(/\s+/g, ' ');
export const identity = v => normalize(v).toUpperCase();
export const digest = value => crypto.createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export function invalid(message) { throw Object.assign(new Error(message), {status:400,code:'PROJECT_VALIDATION',expose:true}); }
export function text(v, label, max = 200, required = true) {
  if (typeof v !== 'string' && typeof v !== 'number') { if (!required && v == null) return ''; invalid(label + ' is required.'); }
  const s=normalize(v); if ((required && !s) || s.length>max) invalid(label + ' is missing or too long.'); return s;
}
export function number(v,label, {zero=false, decimals=6,max=1e9}={}) {
  const raw=typeof v==='number'?(String(v).includes('e')?v.toFixed(decimals):String(v)):String(v??'').trim().replace(/^(?:₹|INR|Rs\.?)\s*/i,'').replace(/\s*\/-$/,'').trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/.test(raw)) invalid(label+' is not a valid number.');
  const val=Number(raw.replace(/,/g,''));
  if (!Number.isFinite(val) || val<0 || (!zero && val===0) || val>max || Number(val.toFixed(decimals))!==val) invalid(label+' has invalid value or precision.');
  return val;
}
export function paise(v,label='Amount',zero=false){ return Math.round(number(v,label,{zero,decimals:2,max:1e11})*100); }
export function extendedPaise(q,rate) {
  const qScaled=BigInt(Number(q).toFixed(6).replace(".",""));
  const rateScaled=BigInt(Number(rate).toFixed(12).replace(".",""));
  const n=qScaled*rateScaled;
  const result=Number((n+5000000000000000n)/10000000000000000n);
  if (!Number.isSafeInteger(result) || result>1e13) invalid('Extended amount is too large.');
  return result;
}
export function qtyAdd(a,b){return Number((Number(a)+Number(b)).toFixed(6));}
const UNIT_ALIASES = {
  M2:'SQM','M²':'SQM','SQ M':'SQM','SQMTR':'SQM','SQMTRS':'SQM','SQ MTR':'SQM','SQ MTRS':'SQM','SQ MT':'SQM','SQMT':'SQM','S Q M':'SQM','SQ METER':'SQM','SQ METRE':'SQM','SQ METERS':'SQM','SQ METRES':'SQM','SQMETER':'SQM','SQMETRE':'SQM','SQUARE METER':'SQM','SQUARE METRE':'SQM','SQUARE METERS':'SQM','SQUARE METRES':'SQM',
  'SQ FT':'SQFT','SFT':'SQFT','S F T':'SQFT','SQ FEET':'SQFT','SQUARE FEET':'SQFT','SQUARE FOOT':'SQFT',
  M3:'CUM','M³':'CUM','CU M':'CUM','CUMTR':'CUM','CUMTRS':'CUM','CU MTR':'CUM','CU MTRS':'CUM','CU MT':'CUM','CUMT':'CUM','C U M':'CUM','CU METER':'CUM','CU METRE':'CUM','CU METERS':'CUM','CU METRES':'CUM','CUBIC METER':'CUM','CUBIC METRE':'CUM','CUBIC METERS':'CUM','CUBIC METRES':'CUM',
  'CU FT':'CFT','C F T':'CFT','CU FEET':'CFT','CUBIC FEET':'CFT','CUBIC FOOT':'CFT',
  M:'MTR',MTRS:'MTR',METER:'MTR',METRE:'MTR',METERS:'MTR',METRES:'MTR',RMT:'MTR',RMTS:'MTR','R M':'MTR','R MT':'MTR','R MTR':'MTR','R MTRS':'MTR',RM:'MTR','RUNNING METRE':'MTR','RUNNING METER':'MTR','RUNNING METRES':'MTR','RUNNING METERS':'MTR',
  'R FT':'RFT','R F T':'RFT','RUNNING FEET':'RFT',FEET:'FT',FOOT:'FT',KMS:'KM','K M':'KM',KILOMETER:'KM',KILOMETRE:'KM',KILOMETERS:'KM',KILOMETRES:'KM',
  NO:'NOS',NUM:'NOS',NUMBER:'NOS',NUMBERS:'NOS',EACH:'NOS',EA:'NOS',UNIT:'NOS',UNITS:'NOS',PC:'PCS',PIECE:'PCS',PIECES:'PCS',SETS:'SET',PAIRS:'PAIR',POINTS:'POINT',PTS:'POINT',PT:'POINT',LOTS:'LOT',
  BOXES:'BOX',PKTS:'PKT',PACKET:'PKT',PACKETS:'PKT',BAGS:'BAG',DRUMS:'DRUM',ROLLS:'ROLL',BUNDLES:'BUNDLE',SHEETS:'SHEET',PANELS:'PANEL',LENGTHS:'LENGTH',COILS:'COIL',
  KGS:'KG',KILOGRAM:'KG',KILOGRAMS:'KG','M T':'MT',TON:'MT',TONS:'MT',TONNE:'MT',TONNES:'MT','METRIC TON':'MT','METRIC TONNE':'MT','METRIC TONNES':'MT',QNTL:'QTL',QUINTAL:'QTL',QUINTALS:'QTL',GMS:'GM',GRAM:'GM',GRAMS:'GM',
  LTRS:'LTR',LITRE:'LTR',LITRES:'LTR',LITER:'LTR',LITERS:'LTR',
  LS:'JOB','L S':'JOB','LUMP SUM':'JOB',LUMPSUM:'JOB','LUMP-SUM':'JOB',JOBS:'JOB','COMPLETE JOB':'JOB',
  HRS:'HR',HOUR:'HR',HOURS:'HR',DAYS:'DAY',MANDAY:'DAY',MANDAYS:'DAY','MAN DAY':'DAY','MAN DAYS':'DAY',MONTHS:'MONTH',YEARS:'YEAR',YR:'YEAR',YRS:'YEAR',SHIFTS:'SHIFT',VISITS:'VISIT',TESTS:'TEST',
};
export function unit(v){
  const k=identity(v).replace(/^PER\s+/,'').replace(/\./g,' ').replace(/\s+/g,' ').trim();
  const compact=k.replace(/\s+/g,'');
  return UNIT_ALIASES[k]||UNIT_ALIASES[compact]||k;
}
export function masterSku(row, distinctKind = false) { const scope = distinctKind ? row.kind : (row.kind==='MATERIAL'?'MATERIAL':'PRODUCT'); return 'NILS002-PRJ-'+digest([scope,identity(row.description),row.uom]).slice(0,24).toUpperCase(); }
export function normalizeRows(input) {
  if (!Array.isArray(input) || !input.length || input.length>MAX_POINTS) invalid('Provide 1–'+MAX_POINTS+' reviewed lines.');
  const seen=new Set();
  const rows=input.map((r,i)=>{
    const label='Row '+(i+1);
    const kind=identity(r.kind||'WORK'); if(!['WORK','PRODUCT','MATERIAL'].includes(kind)) invalid(label+': choose work, product or material.');
    const point=text(r.point||String(i+1),label+' point',100);
    const parent=text(r.parent||'',label+' parent',100,false);
    if(parent && kind!=='MATERIAL') invalid(label+': only explicit material takeoff can have a parent point.');
    const key=identity(parent)+'|'+identity(point); if(seen.has(key)) invalid(label+': duplicate point code.');seen.add(key);
    const description=text(r.description,label+' description',3000),uom=text(unit(r.uom),label+' unit',30);
    const quantity=number(r.quantity,label+' quantity');
    let rate=0,amount=0,printedRate,rateBasis;
    if(!parent){
      rate=number(r.rate,label+' rate',{zero:true,decimals:12});
      amount=extendedPaise(quantity,rate);
      if(r.amount!==undefined&&r.amount!==null&&String(r.amount).trim()!==''){
        const printedAmount=paise(r.amount,label+' printed amount',true);
        if(printedAmount!==amount){
          if(r.rateBasis!=='PRINTED_AMOUNT')invalid(label+': quantity × rate differs from printed amount. Verify the printed rate and amount; select rounded-rate reconciliation only if the displayed rate is rounded.');
          const decimals=String(r.rate).replace(/,/g,'').split('.')[1]?.length??0;
          const effective=Number((printedAmount/100/quantity).toFixed(12));
          if(decimals>12||!Number.isFinite(effective)||!matchesPrintedRate(quantity,printedAmount,rate,decimals)||extendedPaise(quantity,effective)!==printedAmount)invalid(label+': printed amount does not reconcile with the displayed rate precision.');
          printedRate=rate;rateBasis='PRINTED_AMOUNT';rate=effective;amount=printedAmount;
        }
      }
    }
    const source=text(r.source||label,label+' source',300);
    const hsnSac=text(r.hsnSac||'',label+' HSN/SAC',30,false);
    const rawMode=r.executionMode?identity(r.executionMode):'';
    if(rawMode&&!['IN_HOUSE','SUBCONTRACT','MIXED'].includes(rawMode)) invalid(label+': choose in-house, subcontract or mixed execution mode.');
    const rawPart=r.scopePart?identity(r.scopePart):'';
    if(rawPart&&!['CIVIL','SUPPLY','ERECTION','SITC','OM'].includes(rawPart)) invalid(label+': invalid scope part.');
    const annexure=text(r.annexure||'',label+' annexure',80,false);
    const gst=!parent&&r.gst!==undefined&&r.gst!==null&&String(r.gst).trim()!==''?number(String(r.gst).replace(/%$/,'').trim(),label+' GST rate',{zero:true,decimals:4,max:100}):null;
    const tax=gst===null?null:Math.round(amount*gst/100);
    return {point,kind,parent,description,uom,quantity,rate,amount,gst,tax,...(hsnSac?{hsnSac}:{}),...(rawMode?{executionMode:rawMode}:{}),...(rawPart?{scopePart:rawPart}:{}),...(annexure?{annexure}:{}),...(rateBasis?{printedRate,rateBasis}:{}),sku:text(r.sku||'',label+' SKU',100,false).toUpperCase(),source};
  });
  const points=new Set(rows.filter(r=>!r.parent).map(r=>identity(r.point)));
  if(!points.size) invalid('No priced BOQ points.');
  for(const r of rows) if(r.parent&&!points.has(identity(r.parent))) invalid('Material '+r.point+' references an unknown BOQ point '+r.parent+'.');
  return rows;
}
export function summary(rows){const total=rows.filter(r=>!r.parent).reduce((s,r)=>s+r.amount,0);if(!Number.isSafeInteger(total)||total>1e13)invalid('Contract subtotal is too large.');return total;}
export function checkExcess({planned,used,requested,approvedLimit=planned}) {
  const next=qtyAdd(used,requested);return {next,excess:next>planned?Number((planned?((next-planned)/planned)*100:0).toFixed(3)):0,requiresApproval:next>Math.max(planned,approvedLimit)};
}
export function raValue(lines,discountKind,discountValue){
  const gross=lines.reduce((s,l)=>s+l.amount,0);
  const discount=discountKind==='PERCENT'?Math.round(gross*number(discountValue,'Discount percentage',{zero:true,decimals:4,max:100})/100):paise(discountValue??0,'Discount',true);
  if(discount>gross)invalid('Discount exceeds the bill value.');return {gross,discount,net:gross-discount};
}
export function canTransition(from,to,approvedDocs){
  const i=STATUSES.indexOf(from);if(i<0||STATUSES[i+1]!==to)return false;
  if(to==='IN_PROGRESS')return approvedDocs.has('AGREEMENT')&&approvedDocs.has('PO');
  if(to==='COMPLETED')return ['TESTING','COMMISSIONING','COMPLETION_CERTIFICATE'].every(k=>approvedDocs.has(k));
  return true;
}
/** Contract may round GST on each line or on each tax-rate group. In group mode,
 * distribute the group paise using largest remainder so every row reconciles. */
export function allocateTax(rows,method='GROUP'){
  if(!['GROUP','LINE','SCHEDULE'].includes(method))invalid('Choose the contract GST rounding basis.');
  const priced=rows.filter(r=>!r.parent),complete=priced.every(r=>r.gst!==null&&r.gst!==undefined);
  if(!complete)return {complete:false,total:null};
  const groups=new Map();
  for(const r of priced){const n=BigInt(r.amount)*BigInt(Math.round(r.gst*1e4));const floor=Number(n/1000000n),remainder=Number(n%1000000n);const source=String(r.source||'').match(/^S(\d+) \/ /)?.[1];
    const key=method==='SCHEDULE'?(source||'manual')+'|'+r.gst:r.gst;
    const group=groups.get(key)||[];group.push({r,n,floor,remainder});groups.set(key,group);}
  for(const group of groups.values()){
    if(method==='LINE'){for(const x of group)x.r.tax=x.floor+(x.remainder>=500000?1:0);continue;}
    const target=Number((group.reduce((s,x)=>s+x.n,0n)+500000n)/1000000n);
    let extra=target-group.reduce((s,x)=>s+x.floor,0);
    for(const x of [...group].sort((a,b)=>b.remainder-a.remainder)){x.r.tax=x.floor+(extra>0?1:0);extra--;}
  }
  return {complete:true,total:priced.reduce((s,r)=>s+r.tax,0)};
}

// Compare the printed rate to amount / quantity with exact half-up rounding.
// Binary toFixed can round a decimal tie such as 301.955 down to 301.95.
export function matchesPrintedRate(quantity, paise, rate, digits) {
  if (!Number.isSafeInteger(paise) || paise < 0 || quantity <= 0 || quantity > 1e9 ||
      !Number.isFinite(quantity) || !Number.isFinite(rate) || rate < 0 || rate > 1e9 ||
      !Number.isInteger(digits) || digits < 0 || digits > 12) return false;
  const q = globalThis.BigInt(quantity.toFixed(6).replace('.', ''));
  if (!q) return false;
  const scaled = globalThis.BigInt(paise) * 10000n * 10n ** globalThis.BigInt(digits);
  return (scaled * 2n + q) / (2n * q) === globalThis.BigInt(rate.toFixed(digits).replace('.', ''));
}
