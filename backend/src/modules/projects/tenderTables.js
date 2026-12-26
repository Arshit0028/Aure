// Document-neutral header detection. No client, tender number or fixed column order.
import { unit,extendedPaise,matchesPrintedRate,identity,MAX_POINTS } from './policy.js';
import { inferLayout } from './layoutModel.js';
import { combineCells,reconcileScans,checkReferences } from './cellEvidence.js';
const aliases={
 point:['point', 'sr', 'slno', 'srno', 'item number', 'serial number', 'point no', 'sr no', 's no', 'sno', 'sl no', 'ss no', 'serial no', 'serial', 'item no', 'item sl no', 'boq no', 'boq item no', 'boq sl no', 'schedule item no', 'line no', 'line item', 'pos', 'pos no', 'ref', 'reference', 'sl', 'no', 'sn'],
 description:['description', 'description of item', 'description of items', 'description of work', 'description of works', 'description of goods', 'description of material', 'description of service', 'description of services', 'item particulars', 'item of works', 'details of work', 'particulars of work', 'particulars of item', 'particulars of items', 'item description', 'work description', 'particulars', 'particullers', 'particulars drawings', 'particullers drawings', 'particulars drawing', 'particullers drawing', 'description drawings', 'item particulars drawings', 'activity', 'name of work', 'item', 'item name', 'work item', 'sub head item of work', 'sub head', 'item of work', 'activity supply', 'scope of work', 'scope', 'material description', 'product description', 'service description', 'goods description', 'material name', 'product name', 'item specification', 'specification', 'brief description', 'sub head items of work', 'sub head item of works', 'sub head tem of work', 'sub head item work'],
 sku:['sku', 'product code', 'material code', 'item code', 'stock code'],
 uom:['unit', 'uom', 'u o m', 'um', 'unit of measure', 'measure', 'units', 'unit no', 'unit of measurement', 'measurement unit', 'unit of qty', 'units of measure', 'unit measure'],
 quantity:['qty', 'total qty', 'total quantity', 'approx qty', 'approximate quantity', 'quantity', 'boq qty', 'boq quantity', 'order qty', 'ordered qty', 'ordered quantity', 'po qty', 'tender qty', 'tender quantity', 'estimated quantity', 'count', 'qty nos', 'aty', 'q ty', 'quantities', 'oty', 'qiy', 'estimated qty', 'req qty', 'required qty', 'required quantity', 'net qty', 'contract quantity'],
 rate:['rate', 'rate per unit', 'rate per unit rs', 'rate per unit in rs', 'rate in rs', 'rate in inr', 'unit price rs', 'unit price in rs', 'unit rate in rs', 'rate each', 'unit rate', 'unit rates', 'unit rates rs', 'unit rate rs', 'rate rs', 'rate inr', 'price', 'unit price', 'unit price inr', 'unit rate inr', 'unit rates rs each', 'unit rate rs each', 'basic rate', 'basic rate rs', 'basic rate inr', 'basic price', 'basic unit price', 'basic unit rate', 'ex works rate', 'unit basic price', 'unit basic rate', 'item rate', 'supply rate', 'supply price', 'erection rate', 'installation rate', 'installation price', 'quoted unit rate', 'quoted unit price', 'quoted rate', 'awarded rate', 'contract rate', 'l1 rate', 'final rate', 'rate per unit inr'],
 amount:['amount', 'amount in rs', 'total amount in rs', 'amount in inr', 'total amount', 'total amount rs', 'total value', 'total value rs', 'total value inr', 'value', 'extended amount', 'total', 'total rs', 'total inr', 'amount rs', 'amount inr', 'total price', 'total price rs', 'total price inr', 'line total', 'item total', 'total cost', 'total cost rs', 'total cost inr', 'total amount inr', 'extended price', 'quoted amount', 'net amount', 'net value', 'net total', 'basic amount', 'basic value', 'basic total', 'total basic amount', 'total basic value', 'total basic price', 'taxable value', 'taxable amount', 'order value', 'supply amount', 'installation amount', 'installaton amount', 'erection amount', 'amount excl gst', 'amount excluding tax', 'total amount excl gst', 'total amount excluding gst'],
 gst:['gst','igst','gst percentage','gst rate','gst pct','igst rate','tax rate','tax percentage','gst percent','tax'],
 parent:['parent point','work point','parent','work product code','parent item','boq point','parent sku'],
 kind:['kind','type','line type','item type'],source:['source','source reference']
};
const norm=v=>String(v??'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const value=v=>v&&typeof v==='object'?v.formula?(v.value==null?'':String(v.value)):'':String(v??'').trim();
function dualRateColumns(row){
 const labels=row.map(x=>norm(value(x)));
 const find=(re,skip=new Set())=>labels.findIndex((l,j)=>!skip.has(j)&&re.test(l));
 const sRate=find(/^(?:supply|material|ex\s*works?)\s*(?:unit\s*)?(?:rate|price)(?:\s*(?:in\s*)?(?:rs|inr))?$/);
 const sAmt=find(/^(?:supply|material|ex\s*works?)\s*(?:total\s*)?(?:amount|value|cost)(?:\s*(?:in\s*)?(?:rs|inr))?$/,new Set([sRate]));
 const iRate=find(/^(?:installat?i?on|erection|labour|labor|service|testing|commissioning)\s*(?:unit\s*)?(?:rate|price)(?:\s*(?:in\s*)?(?:rs|inr))?$/,new Set([sRate,sAmt]));
 const iAmt=find(/^(?:installat?i?on|erection|labour|labor|service|testing|commissioning)\s*(?:total\s*)?(?:amount|value|cost)(?:\s*(?:in\s*)?(?:rs|inr))?$/,new Set([sRate,sAmt,iRate]));
 if(sRate>=0&&sAmt>=0&&iRate>=0&&iAmt>=0)return {supplyRate:sRate,supplyAmount:sAmt,installRate:iRate,installAmount:iAmt};
 return null;
}
function mapping(row){
 const out={};
 for(const [k,aa] of Object.entries(aliases)){
   const j=row.findIndex(x=>{
     const label=norm(value(x));
     if(aa.includes(label))return true;
     if(k==='description'&&/^particull?ers(?:\s+of)?(?:\s+(?:item|work|goods|drawings?))?$/.test(label))return true;
     if(k==='rate'||k==='amount'){
       const base=label.replace(/(?: in)?(?: rs| inr)(?: each)?$/,'').trim();
       if(base&&aa.includes(base))return true;
     }
     if(k==='rate')return /^(?:total |unit |basic )?rate per (?:month|day|week|year|hour|annum|km|metre|meter)s?(?: rs| inr)?$/.test(label);
     if(k==='amount')return /^(?:total )?amount for (?:\d+ )?(?:months?|days?|weeks?|years?|hours?)(?: rs| inr)?$/.test(label);
     return false;
   });
   if(j>=0)out[k]=j;
 }
 const dual=dualRateColumns(row);
 if(dual){out.rate=dual.supplyRate;out.amount=dual.supplyAmount;out.dual=dual;}
 return out;
}
const hsnAliases=['hsn','sac','hsn sac','hsn code','sac code','hsn sac code','hsn no','sac no','tariff code'];
function hsnColumn(row){
 const j=row.findIndex(x=>hsnAliases.includes(norm(value(x))));
 return j>=0?j:undefined;
}
// For damaged repeated headers use only positions supported by intact matching cells.
// Never infer a price column from numeric values.
function repairHeader(cells,known){
 const partial=mapping(cells),pairs=Object.entries(partial);
 if(pairs.filter(([k,j])=>known[k]===j).length<3||pairs.some(([k,j])=>known[k]!==undefined&&known[k]!==j))return null;
 return {...known,...partial};
}
function score(m){return m.description!==undefined&&m.uom!==undefined&&m.quantity!==undefined&&(m.rate!==undefined||m.amount!==undefined||m.parent!==undefined)?Object.keys(m).length:0;}
function numberedHeader(rows,i){
 const a=rows[i]||[],b=rows[i+1]||[];
 if(a.length!==6||b.length!==6||!b.slice(1,5).every((v,j)=>norm(value(v))===String(j+2))||!/^6(?: 3x5| 3 x 5| 3 5)?$/.test(norm(value(b[5]))))return null;
 const m=mapping(a),expected={point:0,description:1,uom:2,quantity:3,rate:4,amount:5};
 // The printed index row plus at least three matching captions is strong structural
 // evidence; never infer an arbitrary six-column workbook.
 const pairs=Object.entries(m);if(norm(value(b[0]))!=='1'&&m.point!==0)return null;if(pairs.filter(([k,j])=>expected[k]===j).length<3||pairs.some(([k,j])=>expected[k]!==undefined&&expected[k]!==j))return null;
 return {map:expected,skip:2,recovered:true};
}
function headerAt(rows,i){const a=rows[i]||[],b=rows[i+1]||[],m=mapping(a),both=mapping(Array.from({length:Math.max(a.length,b.length)},(_,j)=>[value(a[j]),value(b[j])].filter(Boolean).join(' ')));return score(m)?{map:m,skip:1}:score(mapping(b))?null:score(both)?{map:both,skip:2}:null;}
const get=(a,i)=>i===undefined?'':value(a[i]);
const blankRow=a=>a.every(c=>!value(c));
const pointKey=v=>String(v||'').replace(/[^a-z0-9()/-]/gi,'').toUpperCase();
const cleanPoint=v=>{const s=String(v||'').trim().replace(/[.\s]+$/,'').replace(/^["'~\s]+/,'');return s.replace(/\s+/g,'');};
const isNumber=s=>/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/.test(s);
function numeric(raw,ocr){
 let s=String(raw||'').trim().replace(/^(?:₹|INR|Rs\.?)\s*/i,'').replace(/\s*\/-$/,'').replace(/%$/,'').trim();
 if(/^\.\d+$/.test(s))s='0'+s;
 if(!s||isNumber(s))return {v:s,changed:false};
 if(!ocr)return {v:s,changed:false};
 const decimal=s.match(/^[^\da-z]*?(\d+):(\d{2})[^\da-z]*$/i);
 if(decimal)return {v:decimal[1]+'.'+decimal[2],changed:true};
 // Strip only peripheral OCR marks, never replace a digit or infer a missing decimal.
 if(/[A-Za-z]/.test(s))return {v:s,changed:false};
 const hits=s.match(/\d[\d,.]*\d|\d/g)||[];
 if(hits.length===1){let n=hits[0];if(!isNumber(n)&&/^\d+,\d{1,2}$/.test(n))n=n.replace(',','.');if(isNumber(n))return {v:n,changed:true};}
 return {v:s,changed:false};
}
function cleanUnit(s,ocr){
 const literal=s.trim();
 if(!ocr)return unit(literal);
 // Only remove isolated punctuation around a known unit. Ambiguous words stay editable.
 const r=literal.replace(/^[^A-Za-z0-9²³]+|[^A-Za-z0-9²³]+$/g,'').trim();
 if(/^[A-Za-z](?:\s+[A-Za-z]){1,3}$/.test(r)){
  const joined=unit(r.replace(/\s+/g,''));
  if(/^(?:SQM|CUM|MTR|NOS|PCS|SET|JOB|LOT|LTR|RMT|SQFT|CFT|RFT|KG|MT|KM)$/.test(joined))return joined;
 }
 return unit(r);
}
// An OCR token is numeric evidence only if it is a numeric cell, not prose
// containing a number (voltage, date, page number, or a tender reference).
function measuredNumber(raw){
 const s=String(raw||'').trim().replace(/^(?:₹|INR|Rs\.?)\s*/i,'').replace(/\s*\/-$/,'').trim();
 return /^[\s"'|~*©:;._-]*\d[\d,.]*\s*["'|~*©:;._-]*$/.test(s)&&Number.isFinite(number(numeric(s,true).v));
}
function measuredUnit(raw){const s=cleanUnit(raw,true);return /^[A-Z][A-Z0-9²³ /-]{0,11}$/.test(s)&&s.split(/ +/).length<=3&&/[A-Z]/.test(s);}
const printedPoint=p=>/^(?:[A-Za-z]*\d[\w./()-]*|[A-Za-z]{1,3}(?:[.)])?)$/.test(p);
function metadataCaption(cells){
 const line=cells.map(value).join(' ').replace(/\s+/g,' ').trim();
 const compact=line.replace(/[^a-z0-9]/gi,'').toLowerCase();
 return /^(?:annexure|scheduleofquantit|schedulecivilwor|scheduleofprice|billofquantit|nameofwork|projectname|scopeofwork|contracttitle|tenderspecification|subject)/.test(compact)||
   /\bof\s+work\s*[:.-]+/i.test(line)&&/\b(?:design|construction|engineering|installation|supply)\b/i.test(line)||
   /\bschedule\s*[-:–]\s*(?:civil|erection|supply|work|services?)/i.test(line);
}
// Extract only actionable project metadata, from intact source text. Never
// use a split OCR table cell or a guessed award amount as a contract value.
export function extractProjectMetadata(sheet){
 const m={};
 const raw=String(sheet.topMatter||sheet.rawText||'').split(/\r?\n/).slice(0,45).map(x=>x.replace(/\s+/g,' ').trim()).filter(Boolean);
 const workbookRows=(sheet.rows||[]).slice(0,12);
 const headerIndex=workbookRows.findIndex((_,i)=>headerAt(workbookRows,i));
 const top=[...raw,...(sheet.ocr&&sheet.grid?[]:workbookRows.slice(0,headerIndex>=0?headerIndex:12).map(r=>r.map(value).filter(Boolean).join(' ')))];
 const text=top.join(' ');
 const set=(key,v,max)=>{v=String(v||'').trim();if(v&&!m[key])m[key]=v.slice(0,max);};
 for(const [key,re] of [['tenderNo',/\b(?:tender(?: specification)?|nit|bid|rfp|rfq|qtn|quotation)\s*(?:no|number|ref)\.?\s*[:,.–-]?\s*([A-Z0-9][A-Z0-9./-]{2,80})/i],['awardNo',/\b(?:award|loa|letter of award)\s*(?:no|number|ref)\.?\s*[:,.–-]?\s*([A-Z0-9][A-Z0-9./-]{2,80})/i],['poNo',/\b(?:purchase order|po|work order)\s*(?:no|number|ref)\.?\s*[:,.–-]?\s*([A-Z0-9][A-Z0-9./-]{2,80})/i]]){
  const v=text.match(re)?.[1]?.replace(/[.,]+$/,'');if(v&&/\d/.test(v))set(key,v,120);
 }
 for(const x of top){
  set('clientName',x.match(/^(?:client|employer|customer|owner)\s*[:.-]+\s*(.+)$/i)?.[1],200);
  if(!m.clientName){const ms=x.match(/\bM\/S\.?\s+([A-Z0-9][A-Z0-9 &.,()-]{2,80}?)(?=\s{2,}|\s+(?:Qtn|Quotation|Tender|Ref|Date|PO|WO)\b|\n|$)/i)?.[1];if(ms)set('clientName','M/S '+ms.trim(),200);}
  if(/^[A-Z][A-Z &.,()-]{12,}(?:LIMITED|LTD\.?|BOARD|CORPORATION|AUTHORITY)$/.test(x))set('clientName',x,200);
  const schedule=x.match(/^schedule\s*[-:–]\s*(.+)$/i)?.[1];if(schedule)set('schedule',schedule.replace(/\s*\([^)]*$/,'').trim(),100);
  set('site',x.match(/^(?:site location|site|location)\s*[:.-]+\s*(.+)$/i)?.[1],300);
  for(const [key,label] of [['awardDate','(?:award|loa) date'],['completionDate','(?:contractual completion|completion|due) date']]){
   const v=x.match(new RegExp('^'+label+'\\s*[:.-]+\\s*(\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[/-]\\d{1,2}[/-]\\d{4})','i'))?.[1];
   if(v){const [a,b,c]=v.split(/[/-]/);const iso=a.length===4?v:c+'-'+b.padStart(2,'0')+'-'+a.padStart(2,'0');const d=new Date(iso+'T00:00:00Z');if(!isNaN(d)&&d.toISOString().slice(0,10)===iso)set(key,iso,10);}
  }
 }
 // Scope may wrap across several text lines. Stop before schedule or
 // reference labels, not after a fixed column or a single OCR line.
 const joinedTop=top.join('\n');
 const scope=top.find(x=>/^project name\s*[:.-]+/i.test(x))?.replace(/^project name\s*[:.-]+\s*/i,'')
  || joinedTop.match(/(?:^|\n)(?:project name|name of work|scope of work|subject)(?:\s*[:.-]+|\s*\n[-_=]{3,}\s*\n)\s*([\s\S]{1,1400}?)(?=\n(?:schedule\b|bill of quantities|tender (?:no|specification)|reference\b|client\b|employer\b|site\b|price\s*:|s\.?\s*no\b)|\bagainst tender\b|$)/i)?.[1]?.replace(/\s+/g,' ').trim()
  || joinedTop.match(/(?:^|\n)Dear Sir\/Madam,?\n([A-Z0-9][A-Z0-9 &.,()/-]{15,240}(?:\n[A-Z0-9][A-Z0-9 &.,()/-]{1,80})?)\nWith reference to/i)?.[1]?.replace(/\s+/g,' ').trim();
 if(scope){
  const title=scope.match(/\b(?:for\s+)?((?:construction|installation|erection|renovation|maintenance|supply|development|upgradation) of .{5,180}?)(?=\s+by\b|\s+under\b|\s+on (?:turn|tur)\s*key\b|$)/i)?.[1];
  const name=(title||scope).replace(/\s*[-–—]\s*station\b/i,'-station');
  if(name.length<=200)set('name',name,200);else {const cut=name.slice(0,197).lastIndexOf(' ');set('name',name.slice(0,cut>0?cut:197)+'…',200);}
  set('site',scope.match(/\bat\s+([A-Za-z][A-Za-z .-]{1,60},\s*District\s+[A-Za-z][A-Za-z .-]{1,60}(?:\s*\([A-Za-z .-]+\))?)/i)?.[1],300);
 }
 return m;
}
function number(s){return isNumber(String(s))?Number(String(s).replace(/,/g,'')):NaN;}
export function roundedRateCandidate(q,rate,amount){
 const qty=number(q),r=number(rate),a=number(amount);
 if(!Number.isFinite(qty)||qty<=0||!Number.isFinite(r)||!Number.isFinite(a)||r<0||a<0)return null;
 const printedPaise=Math.round(a*100);
 if(!Number.isSafeInteger(printedPaise)||Math.abs(a*100-printedPaise)>0.0001)return null;
 try{
  if(extendedPaise(qty,r)===printedPaise)return null;
  const digits=String(rate).replace(/,/g,'').split('.')[1]?.length??0;
  if(digits>12)return null;
  const effective=Number((a/qty).toFixed(12));
  if(!matchesPrintedRate(qty,printedPaise,r,digits)||extendedPaise(qty,effective)!==printedPaise)return null;
  return effective;
 }catch{return null;}
}
function indexRow(a,m){
 // Printed ordinal keys often have one damaged character on scanned pages.
 const numbered=a.filter((cell,j)=>norm(value(cell))===String(j+1)).length;
 if(a.length>=5&&numbered>=a.length-2&&norm(get(a,m.amount)).startsWith('6')&&norm(get(a,m.uom))==='3')return true;
 return ['description','uom','quantity','rate'].every((k,i)=>norm(get(a,m[k]))===String(i+2))&&norm(get(a,m.amount)).includes('6');}
function childOf(point,section){
 const rp=cleanPoint(section).toUpperCase(),rk=cleanPoint(point).toUpperCase();
 if(rp&&rk&&rk!==rp&&rk.startsWith(rp+'.'))return true;
 const k=pointKey(point),p=pointKey(section);
 return !!p&&k!==p&&(k.startsWith(p+'(')||k.startsWith(p+'/')||k.startsWith(p+'-')||new RegExp('^'+p.replace(/[.*+?^$\{\}()|[\]\\]/g,'\\$&')+'[A-Z]$').test(k));
}
const blankPlaceholder=x=>{const s=String(x??'').trim();return !s||/^[-–—_./\\*:\s]+$|^(?:nil|n\/?a|none)$/i.test(s);};
const cleanZeroOrBlank=x=>{const s=String(x??'').trim();return blankPlaceholder(s)||/^(?:₹|INR|Rs\.?)?\s*0+(?:\.0+)?(?:\s*\/-)?$/i.test(s);};
const sectionHeadingMarker=p=>/^(?:(?:part|sec(?:tion)?|sub[\s-]*head|head|sch(?:edule)?|group|annex(?:ure)?)[\s.:_-]*)?(?:[A-Za-z]{1,3}|[IVXL]{1,5}|\d+(?:\.\d+)*)[.)]?$/i.test(String(p||'').trim());
function looksLikeSectionTitle(d){
 const s=String(d||'').trim();
 if(!s||s.length>220||!/[A-Za-z]/.test(s))return false;
 if(/^(?:part|sec(?:tion)?|sub[\s-]*head|head|sch(?:edule)?|group|annex(?:ure)?|chapter|division|package|category|scope)\b/i.test(s))return true;
 if(/^(?:[A-Z]|[IVXL]{1,5})\s*[.):–-]\s+[A-Z]/.test(s))return true;
 const letters=s.replace(/[^A-Za-z]/g,'');
 return letters.length>=4&&letters===letters.toUpperCase()&&!/\d{4,}/.test(s);
}
// A repeated ruled PDF table can have a damaged or absent header. Inherit only an
// independently recognized layout with the same column count and multiple priced-row
// anchors. Any contradictory recognized header rejects inheritance.
function continuationMap(sheet,rows,previous,width){
 if(!previous||!width||!rows.length)return null;
 if(['point','description','uom','quantity','rate','amount'].some(k=>previous[k]===undefined))return null;
 const allowMixed=!sheet.ocr;
 if(sheet.grid&&!allowMixed&&rows.some(r=>r.length!==width))return null;
 if(!sheet.grid&&!allowMixed)return null;
 if(allowMixed&&rows.some(r=>r.length!==width&&r.length!==1&&!blankRow(r)))return null;
 const wideRows=rows.filter(r=>r.length===width);
 if(!wideRows.length)return null;
 const anchors=wideRows.filter(r=>{
  const p=cleanPoint(get(r,previous.point)),d=get(r,previous.description),u=get(r,previous.uom);
  const ns=['quantity','rate','amount'].map(k=>number(numeric(get(r,previous[k]),!!sheet.ocr).v));
  return printedPoint(p)&&d.length>=3&&/[a-z]/i.test(d)&&measuredUnit(u)&&['quantity','rate','amount'].every(k=>measuredNumber(get(r,previous[k])))&&ns.every(Number.isFinite)&&ns[0]>0;
 });
 const partial=wideRows.slice(0,5).map(mapping).find(m=>Object.keys(m).length>=2);
 if(partial&&Object.entries(partial).some(([k,j])=>previous[k]!==undefined&&previous[k]!==j))return null;
 return anchors.length>=2||(!allowMixed&&anchors.length===1&&partial&&Object.entries(partial).length>=2)?previous:null;
}
function isRuleLine(cells){
 const joined=cells.map(value).filter(Boolean).join('').trim();
 return /^(?:[a-z]{0,3}[_-]{6,}|[-_=─━—*•.]{6,})$/i.test(joined);
}
function isHeaderUnitRow(cells){
 const nonEmpty=cells.map(value).filter(Boolean);
 return nonEmpty.length>0&&nonEmpty.every(s=>/^\(?\s*(?:in\s+)?(?:rs\.?|inr|₹|%|nos\.?)\s*\)?$/i.test(s));
}
function footerKey(cells){
 return cells.map(value).filter(Boolean).join(' ').replace(/\s+/g,' ').replace(/\bpage\s+\d+\s+of\s+\d+\b/gi,'Page # of #').trim().toLowerCase();
}
function itemTaxRow(cells,m,lastItem){
 if(!lastItem||lastItem.parent||!isNumber(lastItem.amount)||!(number(lastItem.amount)>0))return false;
 if(isNumber(get(cells,m.quantity)))return false;
 const nonEmpty=cells.map(value).filter(Boolean);
 if(nonEmpty.length<2||nonEmpty.length>4)return false;
 const kwIndex=nonEmpty.findIndex(s=>/^(?:i|c|s|ut)?gst\s*@?(?:\s*\d+(?:\.\d+)?\s*%)?$/i.test(s));
 if(kwIndex<0)return false;
 const kw=nonEmpty[kwIndex];
 const taxType=(kw.match(/^(i|c|s|ut)?gst/i)?.[0]||'GST').toUpperCase();
 const rateToken=kw.match(/(\d+(?:\.\d+)?)\s*%/)?.[1]||nonEmpty.find((s,idx)=>idx!==kwIndex&&/^\d+(?:\.\d+)?\s*%$/.test(s))?.replace(/%$/,'').trim();
 const amtToken=nonEmpty.filter((s,idx)=>idx!==kwIndex&&!/%$/.test(s)).map(s=>numeric(s,false).v).reverse().find(v=>isNumber(v));
 if(!rateToken||!amtToken)return false;
 const pct=number(rateToken),taxAmt=number(amtToken);
 if(!Number.isFinite(pct)||pct<=0||pct>100||!Number.isFinite(taxAmt)||taxAmt<0)return false;
 if(Math.abs(Math.round(number(lastItem.amount)*pct)/100-taxAmt)>0.011)return false;
 lastItem._lineTaxes ||= [];
 if(lastItem._lineTaxes.some(t=>t.type===taxType))return false;
 lastItem._lineTaxes.push({type:taxType,rate:pct,amountPaise:Math.round(taxAmt*100)});
 lastItem.gst=String(lastItem._lineTaxes.reduce((s,t)=>s+t.rate,0));
 return true;
}
function summaryRow(a,m){
 // A priced line can itself contain a standalone label such as GST.
 if(get(a,m.uom)&&isNumber(get(a,m.quantity))&&get(a,m.description))return null;
 const joined=a.map(value).join(' ').replace(/\s+/g,' ').trim();
 const labels=a.map(value).filter(Boolean);
 const amounts=labels.filter(v=>!v.endsWith('%')).map(v=>numeric(v,false).v);
 const last=amounts.slice().reverse().find(v=>isNumber(v));const n=last??'';
 // Page carry-forward / brought-forward / page-subtotal lines are neither BOQ items nor contract subtotals.
 if(!isNumber(get(a,m.quantity))&&/\b(?:carried\s+(?:forward|over)|brought\s+(?:forward|over)|c\s*\/\s*f|b\s*\/\s*f|page\s+(?:sub[\s-]*)?total|sub[\s-]*total\s*(?:\(\s*|\s*-\s*)?page\s*\d+)\b/i.test(joined)){
  return {kind:'pageSubtotal',value:n,rate:'',label:joined};
 }
 // Dual-rate schedules often list partial totals ("Total of Supply Part" / "Total of Installation part") plus a combined "Net Total INR".
 if(m?.dual&&!get(a,m.uom)&&!isNumber(get(a,m.quantity))){
  if(/total\s+of\s+(?:supply|installat?i?on|erection)/i.test(joined))return {kind:'unclassifiedTotal',value:'',rate:'',label:joined};
  if(/^(?:as\s+per\s+p\.?\s*o|diff(?:erence)?\s+find|terms\s*&?\s*conditions)/i.test(joined))return {kind:'unclassifiedTotal',value:'',rate:'',label:joined};
 }
 // Summary labels must stand alone in a cell, or be a short merged-cell label.
 if(!get(a,m.uom)&&labels.some(s=>/^(?:(?:add|plus|output)\s*:?\s*)?(?:gst|cgst|sgst|igst|utgst)\s*[@() ]*\d+(?:\.\d+)?%$/i.test(s))&&!n)return {kind:'tax',value:'',label:joined};
 const taxLabel=labels.find(s=>/^(?:(?:add|plus|output)\s*:?\s*)?(?:gst|cgst|sgst|igst|utgst|tax|total\s+(?:gst|tax)|(?:i|c|s|ut)?gst\s+amount)\s*@?\s*(?:\d+(?:\.\d+)?\s*%)?$/i.test(s));
 const totalLabel=labels.find(s=>/^(?:sub\s*total|basic\s+(?:amount|value|total|price)|total\s+basic\s+(?:amount|value|price)|net\s+basic\s+(?:amount|value)|net\s+total(?:\s+(?:inr|rs\.?))?|(?:total\s+)?taxable\s+(?:value|amount)|total\s+before\s+tax|total\s+(?:excl\.?|excluding)\s+gst|total\s+value\s*\(\s*excl\.?\s*gst\s*\)|total(?:\s+amount)?(?:\s*\(.*\))?|grand\s*total(?:\s*\(.*\))?|contract\s+total|total\s+(?:with|incl(?:usive|uding)?\.?\s*(?:of\s+)?)\s*(?:gst|tax(?:es)?|all)|total\s+value\s*\(\s*(?:with|incl\.?|including|inclusive)\s*(?:of\s+)?(?:gst|tax(?:es)?)\s*\)|total\s+(?:order|contract|po|wo|work\s+order)\s+(?:value|amount|price|cost)|net\s+(?:order|payable)\s+(?:value|amount)|net\s+payable)$/i.test(s));
 if(!taxLabel&&!totalLabel&&/\btotal\s*\((?:rs\.?|inr|schedule[^)]*)\)/i.test(joined)&&!isNumber(get(a,m.quantity)))return {kind:'unclassifiedTotal',label:joined,value:''};
 if(!taxLabel&&!totalLabel&&!(joined.length<100&&/^(?:sub\s*total|grand\s*total|total\s+order\s+value|total\s+basic\s+(?:value|amount)|taxable\s+(?:value|amount)|(?:add\s*:?\s*)?(?:i|c|s|ut)?gst\s*@)/i.test(joined))&&!(joined.length<90&&/\btotal\b/i.test(joined)&&!isNumber(get(a,m.quantity))&&!get(a,m.uom).match(/^[a-z]{2,6}$/i)))return null;
 const raw=taxLabel||totalLabel||joined;
 const rate=taxLabel?.match(/(\d+(?:\.\d+)?)\s*%/)?.[1]||labels.find(v=>/^\d+(?:\.\d+)?\s*%$/.test(v))?.replace(/%$/,'').trim()||joined.match(/\b(?:i|c|s|ut)?gst\s*@?\s*(\d+(?:\.\d+)?)\s*%/i)?.[1]||'';
 const isGrandTotal=/grand|with\s+(?:gst|tax(?:es)?)|incl(?:usive|uding)?\.?\s*(?:of\s+)?(?:gst|tax(?:es)?|all)|all\s+incl|net\s+payable|say\s+(?:rs\.?|inr)|contract\s+total|order\s+(?:value|amount|price|cost)|(?:po|wo)\s+value/i.test(raw);
 return {kind:taxLabel||/^(?:(?:add|plus|output)\s*:?\s*)?(?:i|c|s|ut)?gst\b/i.test(raw)?'tax':isGrandTotal?'grand':/sub\s*total|basic\s+(?:amount|value|total|price)|net\s+total|taxable\s+(?:value|amount)|before\s+tax|excl(?:uding)?\.?\s+gst/i.test(raw)||/^total(?:\s+amount)?(?:\s*\(.*\))?$/i.test(raw)?'subtotal':'unclassifiedTotal',value:n,rate,label:raw};
}
// A scan can lose a decimal or pick up a stray margin mark. Keep the
// original, and suggest a repair only when the other two cells support it.
function scanSuggestion(vals) {
 const fields=['quantity','rate','amount'];
 const raw=fields.map(k=>vals[k].v);
 const reconciles=([q,r,a])=>{
   if(![q,r,a].every(isNumber)||![q,r,a].every(v=>number(v)>0))return false;
   try{return extendedPaise(number(q),number(r))===Math.round(number(a)*100)||roundedRateCandidate(q,r,a)!==null;}
   catch{return false;}
 };
 if(reconciles(raw))return null;
 const suggestions=[];
 for(const [j,v] of raw.entries()){
   if(v.length>40||/[-+%()]/.test(v))continue;
   const candidates=new Set();
   if(/^\d{4,14}$/.test(v)) candidates.add(v.slice(0,-2)+'.'+v.slice(-2));
   const m=v.match(/^[^\d]{0,6}(\d+(?: \d{3})*\.\d{2})[^\d]{0,4}$/);
   if(m)candidates.add(m[1].replaceAll(' ',''));
   for(const value of candidates){
     const next=[...raw];next[j]=value;
     if(value!==v&&reconciles(next))suggestions.push({field:fields[j],value,original:v});
   }
 }
 return suggestions.length===1?suggestions[0]:null;
}

export function prepareTender(sheets, proposedLayouts = new Map()){
 const templates=new Map();
 for(const sheet of sheets)if(sheet.page&&sheet.ocr)for(const cells of sheet.rows.slice(0,8)){
   const m=mapping(cells);
   if(score(m)&&m.point!==undefined&&m.amount!==undefined&&m.rate!==undefined){
     const prev=templates.get(cells.length);
     if(prev===undefined)templates.set(cells.length,m);
     else if(prev&&JSON.stringify(prev)!==JSON.stringify(m))templates.set(cells.length,null);
   }
 }
 const pdfSheets=sheets.filter(s=>!!s.page||/^(?:PDF page )/.test(s.name));
 const repeatingFooters=new Set();
 if(pdfSheets.length>=3){
  const counts=new Map();
  for(const s of pdfSheets){
   const seen=new Set();
   for(const r of (s.rows||[]).filter(x=>!blankRow(x)).slice(-6)){
    const key=footerKey(r);
    if(!key||seen.has(key))continue;
    if((key.match(/\d[\d,.]*/g)||[]).length>=3&&/\b(?:nos|no|cum|sqm|mtr|rmt|kg|lot|set|job|ltr)\b/i.test(key))continue;
    seen.add(key);counts.set(key,(counts.get(key)||0)+1);
   }
  }
  for(const [k,n] of counts)if(n>=3)repeatingFooters.add(k);
 }
 const rows=[],warnings=[],coverage=[],totals=[],metadata={},sections=[];let tableCount=0,lastPdfMap=null,lastPdfWidth=0,lastPdfHsnCol=undefined,lastItem=null;
 for(const [sheetIndex,sheet] of sheets.entries()){
  const learned=[];let reread=0;
  const a=sheet.rows||[],ocr=!!sheet.ocr||String(sheet.name).includes('(OCR)'),pdf=!!sheet.page||/^(?:PDF page )/.test(sheet.name);if(!pdf){sections.length=0;lastItem=null;}let m=null,hsnCol=undefined,recognized=0,unmapped=0,added=0,headerFound=false,unpriced=0,inherited=false,uncertainSections=0,afterHeader=false;const sectionEvidence=[];
  const next=sheets[sheetIndex+1];const nextHeader=next?.grid&&next?.page?next.rows.slice(0,8).map((_,i)=>headerAt(next.rows,i)).find(Boolean):null;
  const recovery=pdf?(continuationMap(sheet,a,lastPdfMap,lastPdfWidth)||continuationMap(sheet,a,nextHeader?.map,next?.rows?.[0]?.length)):null;
  if(recovery&&!a.slice(0,8).some((_,i)=>headerAt(a,i)||numberedHeader(a,i))){m=recovery;hsnCol=recovery===lastPdfMap?lastPdfHsnCol:undefined;headerFound=true;inherited=true;tableCount++;}
  const source=i=>sheet.name+' / '+(sheet.ocr?'table row ':'row ')+(i+1);
  // Extraction is independent of the BOQ geometry; only actionable fields.
  const sheetMetadata=extractProjectMetadata(sheet);
  for(const [key,v] of Object.entries(sheetMetadata))if(v&&!metadata[key])metadata[key]=v;
  const schedule=sheetMetadata.schedule||metadata.schedule||'';
  for(let i=0;i<a.length;i++){
   let cells=a[i];if(blankRow(cells))continue;
   let h=headerAt(a,i);if(pdf&&sheet.grid){const numbered=numberedHeader(a,i);if(numbered&&(!h||h.map.point===undefined))h=numbered;}
   if(pdf && (!h || h.map.amount===undefined || h.map.rate===undefined || h.map.point===undefined) &&
      (i<10 || !m || Object.keys(mapping(cells)).length>=2)){
     const inferred=inferLayout(cells,mapping(cells),sheet.cellReads?.map(pass=>pass[i]));
     if(inferred){
       h={map:inferred.map,skip:1};
       learned.push({row:i+1,columns:inferred.added});
       warnings.push(source(i)+' · Local layout model identified '+inferred.added.join(', ')+'. Verify column mapping.');
     }
   }
   if(pdf&&i<8){
     const prior=templates.get(cells.length)||(cells.length===lastPdfWidth?lastPdfMap:null);
     const repaired=prior&&repairHeader(cells,prior);
     if(repaired&&(!h||Object.keys(repaired).length>Object.keys(h.map).length))h={map:repaired,skip:1};
   }
   if(!h&&pdf&&lastPdfMap&&i<5&&cells.length===lastPdfWidth){const partial=mapping(cells),pairs=Object.entries(partial);if(pairs.filter(([k,j])=>lastPdfMap[k]===j).length>=3&&pairs.every(([k,j])=>lastPdfMap[k]===undefined||lastPdfMap[k]===j)){h={map:{...lastPdfMap,...partial},skip:1};}}
   const proposed = proposedLayouts.get(sheetIndex + '/' + i);
   if (pdf && !h && !m && proposed) {
     const known = mapping(cells);
     if (Object.entries(known).every(([key, col]) => proposed[key] === col)) {
       h = { map: proposed, skip: 1 };
       learned.push({ row: i+1, columns: Object.keys(proposed), provider: 'Groq' });
       warnings.push(source(i)+' · Check the Groq column suggestion against the original PDF.');
     }
   }
   if(h&&learned.at(-1)?.row===i+1){
     // The same signed coverage check as a damaged section applies.
     uncertainSections++;
     sectionEvidence.push({source:source(i),point:'Header',description:cells.map(value).join(' | ')});
   }
   if(h){m=h.map;const detectedHsn=hsnColumn(cells)??(h.skip===2?hsnColumn(Array.from({length:Math.max(cells.length,(a[i+1]||[]).length)},(_,j)=>[value(cells[j]),value(a[i+1]?.[j])].filter(Boolean).join(' '))):undefined);hsnCol=detectedHsn!==undefined?detectedHsn:(pdf&&cells.length===lastPdfWidth?lastPdfHsnCol:undefined);headerFound=true;afterHeader=true;if(h.recovered)inherited=true;tableCount++;if(pdf){lastPdfMap=m;lastPdfWidth=cells.length;lastPdfHsnCol=hsnCol;}i+=h.skip-1;continue;}
   if(!m){const summary=summaryRow(cells,{});if(summary&&summary.value&&summary.kind!=='unclassifiedTotal'){totals.push({...summary,source:source(i)});recognized++;continue;}unmapped++;continue;}
   if(afterHeader){afterHeader=false;if(isHeaderUnitRow(cells)){recognized++;continue;}}
   if(isRuleLine(cells)){recognized++;continue;}
   if(pdf&&cells.length===1&&lastPdfWidth>=4){
    const summary=summaryRow(cells,m);
    if(summary){totals.push({...summary,source:source(i)});lastItem=null;if(summary.kind==='grand')m=null;recognized++;continue;}
    unmapped++;continue;
   }
   if(pdf&&repeatingFooters.size&&!isNumber(get(cells,m.quantity))&&!isNumber(get(cells,m.rate))&&repeatingFooters.has(footerKey(cells))){unmapped++;continue;}
   if(ocr&&i<9&&a[i-1]&&Object.keys(mapping(a[i-1])).length>=2&&
      norm(get(cells,m.description))==='2'&&norm(get(cells,m.uom))==='3'&&
      norm(get(cells,m.quantity))==='4'&&/^6 .+/.test(norm(get(cells,m.amount))))continue;
   if(indexRow(cells,m)||sheet.cellReads?.some(pass=>pass[i]&&indexRow(pass[i],m)))continue;
   const evidenceRead=ocr&&sheet.cellReads?.length?combineCells(sheet,i,m):null;
   if(evidenceRead?.notes.length){cells=evidenceRead.cells;reread++;}
   if(inherited&&i<5&&Object.entries(mapping(cells)).filter(([k,j])=>m[k]===j).length>=2)continue;
   // Damaged GST captions may look like work. Require an immediately preceding
   // subtotal and a tax amount that agrees with the printed percentage.
   const prior=totals.at(-1);
   if(ocr && !get(cells,m.point) && !get(cells,m.uom) && !get(cells,m.rate) &&
      prior?.kind==='subtotal' && prior.source===source(i-1) &&
      /^[^a-z0-9]{0,3}[a-z]?[^a-z0-9]{0,3}$/i.test(get(cells,m.description))){
     const pct=get(cells,m.quantity),amount=get(cells,m.amount);
     if(number(pct)>0 && number(pct)<=100 && number(prior.value)>0 &&
        Math.abs(number(prior.value)*number(pct)/100-number(amount))<0.005){
       totals.push({kind:'tax',value:amount,rate:pct,label:cells.map(value).join(' '),source:source(i)});
       warnings.push(source(i)+' appears to be tax after the subtotal. Check the damaged label and printed amount.');
       continue;
     }
   }
   const allowItemTax=!!lastItem&&!lastItem.parent&&(rows.some(r=>r._lineTaxes?.length)||a.slice(i+1).some(r=>!blankRow(r)&&((isNumber(get(r,m.quantity))&&isNumber(get(r,m.amount)))||summaryRow(r,m)?.kind==='grand'))||(pdf&&sheets.slice(sheetIndex+1,sheetIndex+3).some(ns=>(ns.rows||[]).some(r=>!blankRow(r)&&(summaryRow(r,m)?.kind==='grand'||(r.length>=4&&r.filter(x=>isNumber(value(x))).length>=3))))));
   if(allowItemTax&&itemTaxRow(cells,m,lastItem)){recognized++;continue;}
   const summary=summaryRow(cells,m);if(summary){totals.push({...summary,source:source(i)});lastItem=null;if(summary.kind==='grand')m=null;continue;}
   let p=cleanPoint(get(cells,m.point)||get(cells,m.sku));
   const d=get(cells,m.description),u=get(cells,m.uom),q0=get(cells,m.quantity),r0=get(cells,m.rate),a0=get(cells,m.amount),parent=get(cells,m.parent);
   if(m.dual&&!parent){
    const qVal=numeric(q0,ocr).v;
    if(!d||!u||!isNumber(qVal)||number(qVal)<=0){recognized++;unpriced++;continue;}
    const sR=numeric(get(cells,m.dual.supplyRate),ocr).v,sA=numeric(get(cells,m.dual.supplyAmount),ocr).v;
    const iR=numeric(get(cells,m.dual.installRate),ocr).v,iA=numeric(get(cells,m.dual.installAmount),ocr).v;
    const hasS=(isNumber(sA)&&number(sA)>0)||(isNumber(sR)&&number(sR)>0);
    const hasI=(isNumber(iA)&&number(iA)>0)||(isNumber(iR)&&number(iR)>0);
    if(!hasS&&!hasI){recognized++;unpriced++;continue;}
    const rawHsn=hsnCol!==undefined?get(cells,hsnCol).replace(/\s+/g,''):'';
    const hsnSac=/^\d{4,10}$/.test(rawHsn)?rawHsn:'';
    const gstVal=numeric(get(cells,m.gst),ocr).v;
    const pushPart=(suffix,label,kind,rateStr,amtStr)=>{
     const partIssues=[];
     const rateN=isNumber(rateStr)?rateStr:(isNumber(amtStr)?String(Number((number(amtStr)/number(qVal)).toFixed(6))):'');
     const amtN=isNumber(amtStr)?amtStr:(isNumber(rateN)?String((extendedPaise(number(qVal),number(rateN))/100).toFixed(2)):'');
     let roundedRate;
     if(!isNumber(rateN)||!isNumber(amtN))partIssues.push('Missing or unreadable printed rate/amount.');
     else{try{if(extendedPaise(number(qVal),number(rateN))!==Math.round(number(amtN)*100)){const eff=roundedRateCandidate(qVal,rateN,amtN);if(eff!==null){roundedRate=String(eff);partIssues.push('Printed rate is rounded; amount reconciliation available after explicit review.');}else partIssues.push('Quantity × printed rate does not match printed amount. Verify every digit.');}}catch{partIssues.push('Invalid amount or precision.');}}
     const baseCode=p||String(i+1);
     const row={point:hasS&&hasI?baseCode+'-'+suffix:baseCode,description:(d.replace(/\s+/g,' ').trim()+' — '+label).slice(0,3000),kind,sku:get(cells,m.sku),uom:cleanUnit(u,ocr),quantity:qVal,rate:rateN,amount:amtN,gst:gstVal,parent:'',source:source(i),issues:partIssues,needsFormulaReview:false,...(hsnSac?{hsnSac}:{}),...(roundedRate?{roundedRate}:{})};
     rows.push(row);lastItem=row;added++;recognized++;
    };
    if(hasS)pushPart('S','Supply','PRODUCT',sR,sA);
    if(hasI)pushPart('I','Installation','WORK',iR,iA);
    continue;
   }
   if(!d&&!p&&!q0&&!r0&&!a0){unmapped++;continue;}
   if(pdf&&lastItem&&!parent&&!u&&!q0&&!r0&&!a0){
    const openSubCode=/^\(\d+(?:\.\d+)*$/.test(p);
    const subCode=/^\(\d+(?:\.\d+)*\)$/.test(p)||openSubCode||p===')'||(lastItem._openSubCode&&/^\d*(?:\.\d+)*\)$/.test(p));
    if(!p&&d&&looksLikeSectionTitle(d)){
     sections.push({point:d.slice(0,24),description:d,sheet:sheet.name,index:i});lastItem=null;recognized++;unpriced++;continue;
    }
    if((!p&&d&&!metadataCaption(cells))||subCode){
     if(openSubCode)lastItem._openSubCode=true;
     else if(/\)$/.test(p))lastItem._openSubCode=false;
     if(d)lastItem.description=(lastItem.description+' '+d).replace(/\s+/g,' ').trim().slice(0,3000);
     recognized++;continue;
    }
   }
   // Do not turn wide merged title blocks into line items when a continuation
   // layout was recovered from another page. Numeric prose is not a price.
   // A genuinely measured row always survives, even with an unusual caption.
   const evidence=[q0,r0,a0].filter(measuredNumber).length;
   if(pdf&&metadataCaption(cells)&&evidence<2&&(!printedPoint(p)||evidence===0)&&!(measuredUnit(u)&&measuredNumber(q0))){recognized++;unpriced++;continue;}
   if(pdf&&ocr&&inherited&&evidence<2&&!printedPoint(p)&&!parent&&!(measuredUnit(u)&&measuredNumber(q0))){
     // Preserve uncertain data as source coverage, not as a fabricated item.
     // The signed coverage gate requires the operator to account for it.
     unmapped++;uncertainSections++;sectionEvidence.push({source:source(i),point:p,description:cells.map(value).filter(Boolean).join(' '),rate:r0,amount:a0});
     continue;
   }
   // Preserve an unpriced section for its actual child lines, never treat it as a material quantity.
   const following=a.slice(i+1,i+4);if(pdf&&following.length<3&&next?.grid&&next.rows[0]?.length===cells.length)following.push(...next.rows.slice(0,8));
   const nextPoints=following.map(r=>cleanPoint(get(r,m.point))).filter(Boolean);
   const punctuationBlank=x=>!x||!/[a-z0-9]/i.test(x);const zeroOrBlank=x=>punctuationBlank(x)||number(numeric(x,ocr).v)===0;const noNonzero=x=>zeroOrBlank(x)||ocr&&!/[1-9]/.test(x);
   const namedChild=nextPoints.some(next=>childOf(next,p)||pointKey(next).startsWith(pointKey(p)+'('));
   // On a scan, a zero-rate, zero-looking amount with no measured quantity or
   // unit can be a section whose child reference was damaged by OCR. Preserve
   // its exact cells and require an explicit coverage explanation; never discard
   // a nonzero readable amount or assume a child reference.
   const possibleSection=ocr&&!namedChild&&number(numeric(r0,ocr).v)===0&&/(?:^|[^0-9])0[.,]00(?:[^0-9]|$)/.test(a0)&&following.some(r=>number(numeric(get(r,m.quantity),ocr).v)>0);
   if(evidenceRead&&m.point!==undefined&&sections.length){
     const last=sections.at(-1);
     const actual=get(cells,m.point).replace(/\s/g,'').replace('{','(').replace('}',')');
     const sibling=sheet.cellReads.map(pass=>get(pass[i+1]||[],m.point)).some(v=>childOf(cleanPoint(v),last.point));
     if(sibling&&/^\d+\([a-z]\)?$/i.test(actual)&&!childOf(actual,last.point)){
       const alternatives=sheet.cellReads.map(pass=>get(pass[i],m.point).replace(/\s/g,'').replace('{','(').replace('}',')'));
       const corroborated=alternatives.find(v=>childOf(v,last.point)&&v.split('(')[1]?.replace(')','')===actual.split('(')[1]?.replace(')',''));
       if(corroborated){
         evidenceRead.notes.push('Check the alternate printed point against the preceding heading. First scan '+p+'.');
         p=corroborated.endsWith(')')?corroborated:corroborated+')';
         evidenceRead.pointChanged=true;
       }
     }
   }
   const uncertainHeading=evidenceRead?.section && !evidenceRead.matched && !parent && d && p &&
     !measuredUnit(u) && !isNumber(q0) && !(number(a0)>0) &&
     (namedChild || possibleSection || following.some(r=>measuredUnit(get(r,m.uom))) || next?.grid&&i===a.length-1);
   if(uncertainHeading && (!(number(r0)>0)||number(a0)===0)){
     sections.push({point:p,description:d,sheet:sheet.name,index:i});lastItem=null;recognized++;unpriced++;uncertainSections++;
     sectionEvidence.push({source:source(i),point:p,description:d,rate:r0,amount:a0});
     continue;
   }
   if(d&&p&&punctuationBlank(q0)&&punctuationBlank(u)&&!parent&&(namedChild&&noNonzero(r0)&&noNonzero(a0)||possibleSection)){
     sections.push({point:p,description:d,sheet:sheet.name,index:i});lastItem=null;recognized++;unpriced++;
     if(possibleSection||!zeroOrBlank(r0)||!zeroOrBlank(a0)){uncertainSections++;sectionEvidence.push({source:source(i),point:p,description:d,rate:r0,amount:a0});}
     continue;
   }
   // Clean BOQ section headings (e.g. "A | CIVIL WORKS", "1 | EARTHWORK", "PART-II | ERECTION")
   // have descriptive text and empty/dash/nil (or clean-zero on non-OCR/Vision sheets) measure & price cells,
   // followed by priced BOQ items. Keep them as section context instead of emitting broken error rows.
   if(!parent&&d&&/[A-Za-z]/.test(d)&&blankPlaceholder(u)&&blankPlaceholder(q0)&&
      (blankPlaceholder(r0)&&blankPlaceholder(a0)||(!sheet.cellReads&&cleanZeroOrBlank(r0)&&cleanZeroOrBlank(a0)))&&
      ((p&&sectionHeadingMarker(p))||(!p&&looksLikeSectionTitle(d)))){
     const hasLaterPriced=a.slice(i+1).some(r=>!blankRow(r)&&(measuredUnit(get(r,m.uom))||isNumber(numeric(get(r,m.quantity),ocr).v)||isNumber(numeric(get(r,m.amount),ocr).v)))||
       (pdf&&sheets.slice(sheetIndex+1,sheetIndex+3).some(ns=>(ns.rows||[]).some(r=>!blankRow(r)&&r.length>=4&&r.filter(x=>isNumber(numeric(value(x),ocr).v)).length>=2)));
     if(hasLaterPriced){
       sections.push({point:p||d.slice(0,24),description:d,sheet:sheet.name,index:i});lastItem=null;recognized++;unpriced++;
       continue;
     }
   }
   // Most sheets contain some non-BOQ notes after the table. Do not hide potential incomplete priced rows.
   if(!p&&!q0&&!r0&&!a0&&!u&&!parent){unmapped++;continue;}
   const issues=evidenceRead?.notes||[];if(inherited)issues.push('Continuation layout recovered from a verified adjacent table; check source alignment.');const vals={quantity:numeric(q0,ocr),rate:numeric(r0,ocr),amount:numeric(a0,ocr),gst:numeric(get(cells,m.gst),ocr)};
   // A digit run split by OCR can only be suggested if the printed amount
   // independently reconciles to the displayed rate and measured quantity.
   if(ocr&&!isNumber(vals.amount.v)&&isNumber(vals.quantity.v)&&isNumber(vals.rate.v)){
     const candidates=[...a0.matchAll(/\b\d{1,4}(?:\s+\d{2,4})+\.\d{2}\b/g)].map(m=>m[0].replace(/\s/g,''));
     const matches=candidates.filter(v=>{
       try{return extendedPaise(number(vals.quantity.v),number(vals.rate.v))===Math.round(number(v)*100)||roundedRateCandidate(vals.quantity.v,vals.rate.v,v)!==null;}catch{return false;}
     });
     if(matches.length===1){vals.amount={v:matches[0],changed:true};issues.push('Verify the split amount against the printed cell: '+a0);}
   }
   // A scan can attach a short fragment to an otherwise intact currency cell.
   // Only use the literal amount if both other cells independently support it.
   if(ocr&&!parent&&!isNumber(vals.amount.v)&&isNumber(vals.quantity.v)&&isNumber(vals.rate.v)){
     const token=a0.match(/^[A-Za-z]{1,2}\s+(\d[\d,]*\.\d{2})$/);
     if(token&&isNumber(token[1])&&number(vals.quantity.v)>0&&number(vals.rate.v)>0){
       try{
         if(extendedPaise(number(vals.quantity.v),number(vals.rate.v))===Math.round(number(token[1])*100)
             ||roundedRateCandidate(vals.quantity.v,vals.rate.v,token[1])!==null){
           vals.amount={v:token[1],changed:true};
           issues.push('Check the original OCR amount: '+a0);
         }
       }catch{/* Keep unreadable amounts for manual review. */}
     }
   }
   const alt=sheet.alternatives?.[i];if(alt?.some(Boolean))issues.push('Independent cell OCR differs; compare the source cells.');
   for(const [key,v] of Object.entries(vals))if(v.changed)issues.push(key+' has OCR punctuation; verify source.');
   if(ocr&&alt&&!evidenceRead?.matched){
    const options=['quantity','rate','amount'].map(k=>[...new Set([vals[k].v,numeric(alt[m[k]],true).v].filter(v=>Number.isFinite(number(v))))]);
    const matches=[];for(const q of options[0])for(const r of options[1])for(const a of options[2]){try{if(number(q)>0&&(extendedPaise(number(q),number(r))===Math.round(number(a)*100)||roundedRateCandidate(q,r,a)!==null))matches.push([q,r,a]);}catch{}}
    if(matches.length===1){for(const [j,k] of ['quantity','rate','amount'].entries())vals[k].v=matches[0][j];issues.push('One independently read numeric combination reconciles; verify it against the source.');}
   }
   const formula=Object.entries(m).filter(([,j])=>cells[j]&&typeof cells[j]==='object');if(formula.length)issues.push('Cached formula or spreadsheet error: verify '+formula.map(([k])=>k).join(', ')+'.');
   let desc=d;const section=[...sections].reverse().find(s=>childOf(p,s.point));if(section&&d&&!d.startsWith(section.description))desc=section.description+' — '+d;
   const rawKind=get(cells,m.kind).toUpperCase();const kind=parent?'MATERIAL':/material|raw|consumable/i.test(rawKind)?'MATERIAL':/product|supply|finished/i.test(rawKind)||!rawKind&&/^supply(?: of|$)/i.test(schedule)&&!/erection|install|commission|service|work|construction/i.test(schedule)?'PRODUCT':'WORK';
   const rawHsn=hsnCol!==undefined?get(cells,hsnCol).replace(/\s+/g,''):'';
   const hsnSac=/^\d{4,10}$/.test(rawHsn)?rawHsn:'';
   let resolvedUom=cleanUnit(u,ocr);
   if(!resolvedUom&&!parent&&/\b(?:lump\s*sum|l\.?\s*s\.?|complete\s+job|testing\s*(?:&|and)\s*commissioning)\b/i.test(desc)&&Number.isFinite(number(vals.quantity.v))&&number(vals.quantity.v)>0&&Number.isFinite(number(vals.amount.v))){
     resolvedUom='JOB';
   }
   const row={point:p,description:desc.slice(0,3000),kind,sku:get(cells,m.sku),uom:resolvedUom,quantity:vals.quantity.v,rate:vals.rate.v,amount:vals.amount.v,gst:parent?'':vals.gst.v,parent,source:source(i),issues,needsFormulaReview:formula.length>0,...(hsnSac?{hsnSac}:{}),...(alt?.some(Boolean)?{ocrAlternatives:alt}:{})};
   if(evidenceRead?.pointChanged)row.referenceCheck=true;
   // OCR can lose the leftmost digit on multiple successive children. A matching
   // amount does not confirm a reference. Show the actual heading, never renumber.
   const preceding=sections.at(-1);
   if(ocr && !parent && /^\d+\([a-z]\)$/i.test(p) && preceding?.sheet===sheet.name &&
      /^\d+$/.test(preceding.point) && i-preceding.index<=3 && !childOf(p,preceding.point)){
     row.referenceCheck=true;
     row.referenceHint='Scan read '+p+' under heading '+preceding.point+'. Compare the printed prefix before confirming.';
     row.issues.push(row.referenceHint);
   }
   if(evidenceRead?.conflict){
     row.scanConflict=true;row.scanChoices=evidenceRead.choicesByField;
   }
   if(!p||ocr&&!/^[A-Za-z]*\d[\w./()-]*$/.test(p))issues.push('Printed point reference incomplete or unusual; verify original.');
   if(!row.description||!row.uom||!Number.isFinite(number(row.quantity))||number(row.quantity)<=0)issues.push('Missing or unreadable description, unit or quantity.');
   if(!parent){if(!Number.isFinite(number(row.rate))||!Number.isFinite(number(row.amount)))issues.push('Missing or unreadable printed rate/amount.');
    else if(Number.isFinite(number(row.quantity))&&number(row.quantity)>0){try{if(extendedPaise(number(row.quantity),number(row.rate))!==Math.round(number(row.amount)*100)){const effective=roundedRateCandidate(row.quantity,row.rate,row.amount);if(effective!==null){row.roundedRate=String(effective);issues.push('Printed rate is rounded; amount reconciliation available after explicit review.');}else issues.push('Quantity × printed rate does not match printed amount. Verify every digit.');}}catch{issues.push('Invalid amount or precision.');}}
   }
   if(ocr&&!parent){
     const suggestion=scanSuggestion(vals);
     if(suggestion)row.scanSuggestion=suggestion;
     const otherPoint=cleanPoint(alt?.[m.point]);
     if(otherPoint&&otherPoint!==p&&printedPoint(otherPoint))row.otherPoint=otherPoint;
   }
   rows.push(row);lastItem=row;added++;recognized++;
  }
  if(!headerFound)lastItem=null;
  coverage.push({name:sheet.name,rows:a.length,extracted:added,recognized,unmapped,unpriced,tableDetected:headerFound,inherited,uncertainSections,sectionEvidence,ocr,learned,reread});
 }
 if(rows.length>MAX_POINTS)throw Object.assign(Error('More than '+MAX_POINTS+' possible BOQ/material lines. Split into complete contract packages; no partial import was created.'),{status:400,code:'PROJECT_VALIDATION',expose:true});
 const summaries=totals.filter(t=>t.value&&isNumber(t.value));
 // A single explicit overall subtotal and GST (or split CGST + SGST/UTGST pair) can be suggested, never fabricated.
 const base=summaries.filter(t=>t.kind==='subtotal'),gst=summaries.filter(t=>t.kind==='tax'),grand=summaries.filter(t=>t.kind==='grand');
 const splitGstPair=gst.length===2&&
   ((/\bcgst\b/i.test(gst[0].label)&&/\b(?:s|ut)gst\b/i.test(gst[1].label))||
    (/\b(?:s|ut)gst\b/i.test(gst[0].label)&&/\bcgst\b/i.test(gst[1].label)))&&
   Number.isFinite(number(gst[0].value))&&Number.isFinite(number(gst[1].value));
 const pricedRows=rows.filter(r=>!r.parent);
 const allPricedValid=pricedRows.length>0&&pricedRows.every(r=>isNumber(r.amount));
 const boqSumPaise=allPricedValid?pricedRows.reduce((s,r)=>s+Math.round(number(r.amount)*100),0):null;
 let declaredTax=gst.length===1&&Number.isFinite(number(gst[0].value))
   ? number(gst[0].value).toFixed(2)
   : splitGstPair
     ? ((Math.round(number(gst[0].value)*100)+Math.round(number(gst[1].value)*100))/100).toFixed(2)
     : '';
 // Guard: never treat a GST-inclusive grand total (e.g. "Total (Rs.)" printed after GST) as the pre-tax subtotal.
 const taxPaise=declaredTax&&isNumber(declaredTax)?Math.round(number(declaredTax)*100):null;
 if(base.length===1&&boqSumPaise!==null&&boqSumPaise>0){
   const basePaise=Math.round(number(base[0].value)*100);
   const taxRow=totals.find(t=>t.kind==='tax');
   const expectedGrand=taxPaise!==null&&taxPaise>0
     ? boqSumPaise+taxPaise
     : (taxRow?.rate&&Number.isFinite(number(taxRow.rate))&&number(taxRow.rate)>0&&number(taxRow.rate)<=100
       ? Math.round(boqSumPaise*(1+number(taxRow.rate)/100))
       : null);
   if(expectedGrand!==null&&Math.abs(basePaise-boqSumPaise)>Math.max(100,Math.round((expectedGrand-boqSumPaise)*0.5))&&Math.abs(basePaise-expectedGrand)<=Math.max(100,Math.round(boqSumPaise*0.01))){
     grand.push({...base[0],kind:'grand'});
     base.length=0;
   }
 }
 let declaredTotal=base.length===1?base[0].value:'';
 // Multi-section schedules print per-part subtotals plus an overall subtotal; pick the exact overall match when unambiguous.
 if(!declaredTotal&&base.length>1&&boqSumPaise!==null&&boqSumPaise>0){
   const exact=base.filter(b=>Math.abs(Math.round(number(b.value)*100)-boqSumPaise)<=2);
   if(exact.length===1)declaredTotal=exact[0].value;
 }
 let taxMethod=undefined;
 if(!declaredTotal&&!declaredTax&&grand.length===1){
  if(pricedRows.length&&pricedRows.every(r=>r._lineTaxes?.length&&isNumber(r.amount))){
   const lineTaxPaise=pricedRows.reduce((s,r)=>s+r._lineTaxes.reduce((a,t)=>a+t.amountPaise,0),0);
   const grandPaise=Math.round(number(grand[0].value)*100);
   if(Number.isSafeInteger(boqSumPaise)&&Number.isSafeInteger(lineTaxPaise)&&Math.abs((boqSumPaise+lineTaxPaise)-grandPaise)<=1){
    declaredTotal=(boqSumPaise/100).toFixed(2);
    declaredTax=(lineTaxPaise/100).toFixed(2);
    taxMethod='LINE';
   }
  }
 }
 if(!declaredTotal&&declaredTax&&grand.length===1&&boqSumPaise!==null&&taxPaise!==null){
  const grandPaise=Math.round(number(grand[0].value)*100);
  const tol=boqSumPaise>=10000000?100:1;
  if(Number.isSafeInteger(boqSumPaise)&&Math.abs((boqSumPaise+taxPaise)-grandPaise)<=tol){
   declaredTotal=(boqSumPaise/100).toFixed(2);
  }
 }
 for(const r of rows){delete r._lineTaxes;delete r._openSubCode;}
 if(declaredTax&&gst.length===1&&String(gst[0].value).split('.')[1]?.length>2)warnings.push('Printed GST has more than two decimal places; suggested currency amount is rounded to paise. Verify the printed total.');
 const effectiveSubtotal=declaredTotal?number(declaredTotal):(boqSumPaise!==null&&boqSumPaise>0?boqSumPaise/100:NaN);
 if(Number.isFinite(effectiveSubtotal)&&effectiveSubtotal>0&&pricedRows.length&&rows.every(r=>r.parent||!r.gst)){
  const gstTol=effectiveSubtotal>=100000?1.0:0.011;
  if(gst.length===1&&gst[0].rate){
   const rate=number(gst[0].rate),tax=Number(gst[0].value.replace(/,/g,''));
   if(Number.isFinite(rate)&&rate<=100&&Math.abs(Math.round(effectiveSubtotal*rate)/100-tax)<=gstTol)for(const r of rows)if(!r.parent)r.gst=gst[0].rate;
  }else if(splitGstPair&&gst[0].rate&&gst[1].rate){
   const rate=Number((number(gst[0].rate)+number(gst[1].rate)).toFixed(4)),tax=number(declaredTax);
   if(Number.isFinite(rate)&&rate>0&&rate<=100&&Math.abs(Math.round(effectiveSubtotal*rate)/100-tax)<=(effectiveSubtotal>=100000?1.0:0.021))for(const r of rows)if(!r.parent)r.gst=String(rate);
  }
 }
 reconcileScans(rows,declaredTotal,roundedRateCandidate);
 checkReferences(rows);
 const grouped=new Map();
 for(const row of rows){
   if(!row.point)continue;
   const key=JSON.stringify([row.parent,row.point].map(identity));
   if(!grouped.has(key))grouped.set(key,[]);
   grouped.get(key).push(row);
 }
 for(const group of grouped.values())if(group.length>1)for(const row of group){
   row.issues.push('Duplicate point reference. Compare the printed number and parent on both source rows before editing.');
 }
 if(!rows.length)warnings.push('No unambiguous priced table header was recognized. Open source mapping or add reviewed rows; no partial project was created.');
 if(coverage.some(c=>!c.tableDetected))warnings.push('Some source pages or worksheets have no recognized table. Review the coverage list and source preview before creating the project.');
 if(coverage.some(c=>c.uncertainSections))warnings.push('Check uncertain headings and suggested column mappings in source coverage before confirming the BOQ.');
 if(rows.some(r=>r.issues.length))warnings.push('Review highlighted rows, formula caches, OCR alternatives and rounded rates. No values are silently repaired.');
 if(!declaredTotal)warnings.push('No single independent printed subtotal was recognized. Enter the verified contract subtotal.');
 if(grand.length===1&&declaredTotal&&declaredTax&&Math.abs(number(grand[0].value)-number(declaredTotal)-number(declaredTax))>.011)warnings.push('Printed grand total does not reconcile with subtotal and GST. Verify original tender.');
 return {rows,warnings,coverage,metadata,totals,declaredTotal,declaredTax,...(taxMethod?{taxMethod}:{}),tableCount};
}


