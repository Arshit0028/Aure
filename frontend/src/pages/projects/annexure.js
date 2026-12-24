export function fileProblem(file) {
  if (!/\.(pdf|xlsx|xls|csv)$/i.test(file.name)) return 'Choose a PDF, Excel (.xlsx or .xls) or CSV annexure.';
  if (!file.size) return 'This file is empty. Save a complete copy and retry.';
  if (file.size > 32 * 1024 * 1024) return 'The annexure exceeds 32 MB. Compress it or export the complete schedule as Excel or CSV.';
  return '';
}

// Replace only fields that were filled from the previous source and left untouched.
export function mergeHeader(header, previous, incoming) {
  const next = { ...header };
  for (const key of Object.keys(header)) {
    if (!header[key] || header[key] === previous[key]) next[key] = incoming[key] || '';
  }
  return next;
}

// Match the server's decimal multiplication before comparing printed paise.
export function linePaise(quantity, rate) {
  const q = Number(quantity), r = Number(rate);
  if (![q,r].every(x => Number.isFinite(x) && x >= 0 && x <= 1e9)) return NaN;
  const scaled = (x, digits) => globalThis.BigInt(x.toFixed(digits).replace('.', ''));
  return Number((scaled(q,6)*scaled(r,12)+5000000000000000n)/10000000000000000n);
}

export function tenderProblem(files) {
  if (!files?.length || files.length>8) return 'Select one to eight tender documents.';
  const issue=files.map(fileProblem).find(Boolean);
  if (issue) return issue;
  if (files.reduce((n,f)=>n+f.size,0)>64*1024*1024) return 'Keep the combined tender under 64 MB.';
  return '';
}

export function progressFigures(p, today=new Date()){
  const percent=(amount,total)=>total>0?(amount*100/total).toFixed(1)+'%':'—';
  // Give each planned material line equal weight. Do not add kg, metres and pieces.
  const lines=p.points.flatMap(x=>x.materials||[]).filter(m=>m.planned>0);
  const fulfilled=lines.reduce((s,m)=>s+Math.min(1,(m.issued||0)/m.planned),0);
  const day=Date.parse(today.toLocaleDateString('sv-SE',{timeZone:'Asia/Kolkata'})+'T00:00:00Z');
  const days=p.completionDate?Math.round((Date.parse(p.completionDate.slice(0,10))-day)/86400000):null;
  return {materials:percent(fulfilled,lines.length),billing:percent(p.totalBilled,p.contractValue),
    completion:['COMPLETED','CLOSED'].includes(p.status)?'Completed':days===null?'No date':days<0?(-days)+' days overdue':days===0?'Due today':days+' days left'};
}

export function pendingDocuments(status,docs){
  const required=status==='AWARDED'?['PO','AGREEMENT']:
    status==='TESTING'?['TESTING','COMMISSIONING','COMPLETION_CERTIFICATE']:[];
  const latest=new Map();
  for(const d of docs){
    const key=d.kind+'|'+d.documentKey;
    if(!latest.has(key)||latest.get(key).revision<d.revision)latest.set(key,d);
  }
  const approved=new Set([...latest.values()].filter(d=>d.status==='APPROVED').map(d=>d.kind));
  return required.filter(kind=>!approved.has(kind));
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
