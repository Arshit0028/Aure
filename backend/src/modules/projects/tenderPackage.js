import { reviewScans } from './groqReview.js';
import { inspectPackageWithGroqVision } from './groqVisionImport.js';
import { assistTender } from './tenderAssistant.js';
import { splitTenders } from './tenderSelection.js';
import {signInspection} from './sourceReview.js';
import {suggestHeader,annexureKey} from './preview.js';
import {digest,invalid,MAX_PROJECT_PACKAGE_BYTES,MAX_POINTS} from './policy.js';
import {inspectAnnexure,validateFile} from './import.js';

export function sourceManifest(files){
  if(!files?.length||files.length>8)invalid('Select one to eight tender documents.');
  const hashes=files.map(file=>digest(validateFile(file).buffer));
  if(new Set(hashes).size!==files.length)invalid('The same file was selected twice. Remove the duplicate.');
  if(files.reduce((s,f)=>s+f.buffer.length,0)>MAX_PROJECT_PACKAGE_BYTES)invalid('Select up to 64 MB of tender documents in total.');
  return {hashes,sourceHash:hashes.length===1?hashes[0]:digest(hashes)};
}

export function classify(name,result){
  const text=[name,...(result.sheets||[]).slice(0,2).map(s=>s.rawText||s.rows.slice(0,10).flat().join(' '))].join(' ').replace(/\s+/g,' ');
  if(/free of cost|free issue items|without charge/i.test(text.slice(0,700)))return 'FREE_SUPPLY';
  if(!result.rows.length&&/letter of award|\baward\b|\bLOA\b/i.test(text))return 'AWARD';
  if(!result.rows.length&&/description of (?:the )?items/i.test(text)&&/as required/i.test(text))return 'QUANTITY_LIST';
  return result.rows.length?'SCHEDULE':'REVIEW';
}

export async function inspectPackage(files,plant,{assistance,vision=false} = {}){
  const {sourceHash}=sourceManifest(files);
  const split = splitTenders(files.map(f => ({ name: f.originalname })));
  if (split) return split;
  const parts=[];
  let directVision=null;
  const useDirectVision = assistance === 'groq-v1' && vision && Boolean(process.env.GROQ_API_KEY?.trim()) && files.some(f => /\.pdf$/i.test(f.originalname));
  if (useDirectVision) {
    const out = await inspectPackageWithGroqVision(files, plant);
    directVision = out.visionReport;
    for (const { file, result } of out.parts) {
      parts.push({ name: file.originalname, role: classify(file.originalname, result), result });
    }
  } else {
    // Run OCR serially so pages do not race the local worker.
    for(const file of files){
      const result=await inspectAnnexure(file,plant);
      parts.push({name:file.originalname,role:classify(file.originalname,result),result});
    }
  }
  const mixed = splitTenders(parts);
  if (mixed) return mixed;
  if (parts.some(p => !p.result.sheets?.length)) {
    const unread = parts.find(p => !p.result.sheets?.length);
    invalid(unread.name + ' could not be read. ' + (unread.result.warnings?.[0] || 'Retry the upload.'));
  }
  const assistant = assistance === 'groq-v1' ? await assistTender(parts) : null;
  const draft=combineTender(parts,sourceHash);
  if (assistant) {
    const { status, suggestions = {}, recovered = 0, annexures = [] } = assistant;
    const filled = [];
    for (const [key, item] of Object.entries(suggestions)) {
      const { quote, page, normalized } = item;
      if (key === 'awardTotal') {
        if (!draft.awardTotal && !draft.awardBreakdown && normalized) {
          draft.awardTotal = normalized;
          filled.push({ key, page });
        }
        continue;
      }
      if (['awardNo','poNo'].includes(key) && (draft.metadata[key] || quote === draft.metadata.tenderNo)) continue;
      if (!draft.metadata[key]) {
        draft.metadata[key] = quote;
        filled.push({ key, page });
      }
    }
    if (annexures.length) {
      const supplied = new Set(draft.suppliedAnnexures || []);
      const missing = new Set(draft.missingAnnexures || []);
      for (const { quote } of annexures) {
        const m = quote.match(/\bannexure[\s._-]*([ivxl]+|\d+)\b/i);
        if (!m) continue;
        const label = m[1];
        if (!/^\d+$/.test(label) && !/^(?:X{0,2}(?:IX|IV|V?I{0,3}))$/i.test(label)) continue;
        const id = annexureKey(label);
        if (!supplied.has(id) && !missing.has(id)) {
          missing.add(id);
          draft.warnings.push('Award refers to Annexure '+id+'. No matching filename was found. Check whether it is included or belongs to a separate package.');
        }
      }
      draft.missingAnnexures = [...missing];
    }
    draft.assistant = { status, filled, recovered, ...(annexures.length ? { annexures: annexures.length } : {}) };
  }
  if (directVision) {
    const flagged = (draft.rows || []).filter(r => r.scanConflict || r.issues?.some(m => /does not match|Missing or unreadable/.test(m))).length;
    draft.vision = { ...directVision, flagged };
  } else if (vision) {
    await reviewScans(draft,files,{concurrency:4});
  }
  return {...draft,receipt:signInspection(draft,plant)};
}

export function combineTender(parts,sourceHash){
  const multi=parts.length>1;
  const out={sourceHash,method:multi?'PACKAGE':parts[0].result.method,rows:[],sheets:[],coverage:[],warnings:[],metadata:{},sources:[],totals:[],tableCount:0};
  const schedules=[];
  const annexId=annexureKey;
  const awardTotals=new Set();
  const awardItems=[];
  const isValidAnnex=label=>/^\d+$/.test(label)||/^(?:X{0,2}(?:IX|IV|V?I{0,3}))$/i.test(label);
  const headingAnnex=line=>{
    const text=String(line||'').trim();
    if(!text||text.length>100||/^annexures\b/i.test(text))return null;
    const m=text.match(/^annexure[\s.:_-]*([ivxl]+|\d+)\b(.*)$/i);
    if(!m||!isValidAnnex(m[1]))return null;
    const rest=m[2].trim();
    if(/^(?:,|&|\band\s+(?:annexure\b|[ivxl]+\b|\d+\b)|(?:is|are|was|were|shall|will|may|enclosed|attached|annexed|hereto|herewith)\b)/i.test(rest))return null;
    if(/\b(?:enclosed|attached|annexed|herewith|separately)\b/i.test(rest))return null;
    return annexId(m[1]);
  };
  const supplied=new Set();
  for(const p of parts){
    const byName=p.name.match(/annexure[\s._-]*([ivxl]+|\d+)\b/i)?.[1];
    if(byName&&isValidAnnex(byName))supplied.add(annexId(byName));
    if(p.role==='AWARD')continue;
    for(const [si,sheet] of (p.result.sheets||[]).entries()){
      const lines=String(sheet.topMatter||sheet.rawText||'').split('\n').slice(0,si<2?12:4);
      for(const line of lines){
        const k=headingAnnex(line);
        if(k)supplied.add(k);
      }
    }
  }
  const mentioned=new Set();
  const taxBases=new Set();
  for(const {name,role,result} of parts)if(role==='AWARD'){
    const docExact=new Set(), docRounded=new Set();
    for(const sheet of result.sheets||[]){
      const raw=sheet.rawText||'';
      if(/\b(?:all\s+taxes\s+(?:and|&)\s+duties\s+are\s+included|inclusive\s+of\s+(?:all\s+)?(?:applicable\s+)?(?:gst|taxes|duties)|incl\.?\s*(?:of\s+)?gst|including\s+(?:all\s+)?(?:gst|taxes))\b/i.test(raw))taxBases.add('INCL_GST');
      if(/\b(?:exclusive\s+of\s+(?:all\s+)?(?:gst|taxes)|excl\.?\s*(?:of\s+)?gst|excluding\s+(?:all\s+)?(?:gst|taxes)|gst\s+(?:shall\s+be\s+)?extra|taxes?\s+(?:and\s+duties\s+)?(?:are|shall\s+be)\s+extra)\b/i.test(raw))taxBases.add('EXCL_GST');
      for(const match of raw.matchAll(/\bannexures?[\s.:–-]+((?:[ivxl]+|\d+)\b(?:\s*(?:,|&|and)\s*(?:[ivxl]+|\d+)\b)*)/gi)){
        for(const label of match[1].split(/\s*(?:,|&|and)\s*/i)){
          if (!isValidAnnex(label)) {
            out.warnings.push('Unclear annexure reference on '+sheet.name+' (OCR read “'+label+'”). Check the award letter for the printed number.');
          }else mentioned.add(annexId(label));
        }
      }
      for(const line of raw.split('\n')){
        const amount=(line.match(/\b(?:grand\s+)?total\b[^\n]{0,70}?\s(?:(?:₹|INR|Rs\.?)\s*)?(\d[\d,]*\.\d{2})(?:\s*\/-)?(?:\s*\([^)]{0,40}\))?(?:\s*only\.?)?\s*$/i)
          || line.match(/\b(?:award|loa|contract|order)\s+(?:price|value|amount|total)\b[^\n]{0,50}?(?:₹|INR|Rs\.?)\s*(\d[\d,]*(?:\.\d{1,2})?)/i))?.[1];
        if(!amount)continue;
        const cleanAmt=amount.replace(/,/g,'');
        if(/\.\d{2}$/.test(cleanAmt))docExact.add(cleanAmt);
        else docRounded.add(cleanAmt);
        out.warnings.push('Award total found on '+sheet.name+': ₹ '+amount+'. Check the tax basis and compare with the priced schedules.');
      }
    }
    const chosen=docExact.size?docExact:docRounded;
    for(const v of chosen)awardTotals.add(v);
    if(chosen.size===1)awardItems.push({name,amount:[...chosen][0]});
  }
  out.suppliedAnnexures=[...supplied];
  out.missingAnnexures=[...mentioned].filter(id=>!supplied.has(id));
  out.awardTotal=awardTotals.size===1?[...awardTotals][0]:null;
  out.awardTaxBasis=taxBases.size===1?[...taxBases][0]:'UNSPECIFIED';
  if(awardItems.length>=2 && awardTotals.size===awardItems.length){
    const sumPaise=awardItems.reduce((s,item)=>s+Math.round(Number(item.amount)*100),0);
    if(Number.isSafeInteger(sumPaise))out.awardBreakdown={items:awardItems,combined:(sumPaise/100).toFixed(2)};
  }
  for(const id of mentioned)if(!supplied.has(id))out.warnings.push('Award refers to Annexure '+id+'. No matching filename was found. Check whether it is included or belongs to a separate package.');

  for(const [i,{name,role,result:r}] of parts.entries()){
    const id='S'+(i+1),prefix=multi?id+' / ':'';
    const included=role==='SCHEDULE';
    out.sources.push({id,name,role,lines:included?r.rows.length:0,pages:r.sheets?.length||0,subtotal:r.declaredTotal,tax:r.declaredTax});
    for(const [k,v] of Object.entries(r.metadata||{})){
      if(v&&out.metadata[k]&&out.metadata[k]!==v)out.warnings.push(prefix+'Conflicting '+k+' across documents. Check the contract header.');
      else if(v)out.metadata[k]=v;
    }
    if(!r.sheets?.length)out.warnings.push(prefix+'Source pages unavailable. Verify the original before using any draft lines.');
    if(role==='QUANTITY_LIST')out.warnings.push(prefix+'Unpriced item list. Confirm free supply and quantities against the original. Do not create priced work from this list.');
    else if(role==='AWARD'||role==='FREE_SUPPLY'){
      out.warnings.push(prefix+(role==='AWARD'?'Award reference only. Compare all listed schedules against the original. Do not duplicate award totals as work.':'Free supply reference only. Link verified quantities to a BOQ point through material planning. No rates or stock movements inferred.'));
    }else out.warnings.push(...r.warnings.map(w=>prefix+w));
    out.sheets.push(...(r.sheets||[]).map(s=>({...s,name:prefix+s.name})));
    out.coverage.push(...r.coverage.map(c=>({...c,name:prefix+c.name,extracted:included?c.extracted:0,sourceId:id,role})));
    out.totals.push(...(r.totals||[]).map(t=>({...t,source:prefix+t.source})));
    if(!included)continue;
    schedules.push(r);
    out.tableCount+=r.tableCount||0;
    const ref=v=>multi&&v?id+'-'+v:v;
    out.rows.push(...r.rows.map(row=>({...row,point:ref(row.point),parent:ref(row.parent),source:prefix+row.source})));
  }
  if(out.rows.length>MAX_POINTS)invalid('The combined BOQ exceeds '+MAX_POINTS+' lines. Split the tender into complete packages.');
  const sum=key=>schedules.length&&schedules.every(s=>/^\d+(\.\d{1,2})?$/.test(String(s[key]).replace(/,/g,'')))?
    (schedules.reduce((n,s)=>n+Math.round(Number(String(s[key]).replace(/,/g,''))*100),0)/100).toFixed(2):'';
  out.declaredTotal=multi?sum('declaredTotal'):schedules[0]?.declaredTotal||'';
  out.declaredTax=multi?sum('declaredTax'):schedules[0]?.declaredTax||'';
  if(/^\d+(?:\.\d{1,2})?$/.test(String(out.declaredTotal).replace(/,/g,''))&&/^\d+(?:\.\d{1,2})?$/.test(String(out.declaredTax).replace(/,/g,''))){
    const grandPaise=Math.round(Number(String(out.declaredTotal).replace(/,/g,''))*100)+Math.round(Number(String(out.declaredTax).replace(/,/g,''))*100);
    if(Number.isSafeInteger(grandPaise))out.boqGrandTotal=(grandPaise/100).toFixed(2);
  }
  if(schedules.length&&schedules.every(s=>s.taxMethod==='LINE'))out.taxMethod='LINE';
  out.metadata=suggestHeader(parts,out.metadata);
  if(!multi)return {...parts[0].result,...out};
  out.warnings.unshift('Verify every source. Totals cover detected priced schedules only. Point codes include the file number. All originals remain internal project documents.');
  return out;
}
