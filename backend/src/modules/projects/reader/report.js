import { badRequest } from '../../../utils/errors.js';
import { annexureKey } from '../preview.js';
import { groups, id } from './extraction.js';
import { add, multiply, decimal, normalizeDate } from './figures.js';

const numeric=new Set(['quantity','rate','amount','estimatedTenderValue','awardPrice','awardTotalWithTax','gstAmount','emd','tenderFee','performanceSecurity','printedBoqTotal']);
const isDate = name => groups.dates.includes(name) || name==='date';
const label = key => ({
  emd:'EMD',printedBoqTotal:'Printed BOQ total',preBidMeeting:'Pre-bid meeting',
  poNumber:'PO number',gstAmount:'GST amount',awardTotalWithTax:'Award total (incl. tax)'
}[key] || key[0].toUpperCase()+key.slice(1).replace(/[A-Z]/g,c=>' '+c.toLowerCase()));
const compact=s=>s.replace(/\s+/gu,' ').trim();
const empty = name => ({name,label:label(name),value:null,normalized:null,status:'Not found',
  page:null,line:null,endLine:null,source:null,confidence:null});
const issue = (message, cell={}) => ({...cell,label:message,status:'Review'});
const lineKey = c => 'P'+c.page+'-L'+c.line;
const order = (a,b) => a.page-b.page || a.line-b.line;
function locate(quote, source) {
  // Allow wrapping and visual column gaps. A digit inside a larger printed
  // figure is never a match for a claimed price or date.
  const pattern = compact(quote).replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replaceAll(' ','\\s+');
  const prefix = /^\p{N}/u.test(quote) ? '(?<![\\p{N}.,/-])' : '';
  const suffix = /\p{N}$/u.test(quote) ? '(?![\\p{N}]|[.,/-]\\p{N})' : '';
  return new RegExp(prefix+pattern+suffix,'u').exec(source)?.[0];
}

function evidence({name,quote,first,last,outside}, page, lines, issues, docInfo) {
  const start=lines.get(first), end=lines.get(last);
  const valid=!outside && start && end && start.page===page && end.page===page && start.line<=end.line;
  const rows=valid ? Array.from({length:end.line-start.line+1},(_,i)=>lines.get('P'+page+'-L'+(start.line+i))) : [];
  const source=rows.map(r=>r.text).join('\n');
  const literal=valid && locate(quote.trim(),source);
  const cell={...empty(name),page,line:valid?start.line:null,endLine:valid?end.line:null,source:source||null,
    ...(docInfo ? {docIndex:docInfo.docIndex,docName:docInfo.docName,localPage:docInfo.localPage} : {})};
  if (!literal) {
    issues.push(issue('Unverified '+label(name)+' at '+first+' to '+last,{...cell,value:quote,confidence:'Unverified'}));
    return null;
  }
  const normalized=numeric.has(name) ? decimal(literal) : isDate(name) ? normalizeDate(literal) :
    ['oldValue','latestValue'].includes(name) ? normalizeDate(literal) ?? decimal(literal) : null;
  Object.assign(cell,{value:literal,normalized,confidence:start.ocr?'OCR, approximate':'Text match',status:'Found'});
  if (numeric.has(name) && normalized===null && !/[%％]/.test(literal)) issues.push(issue('Check number format',cell));
  if (isDate(name) && !normalized && /\d{1,2}[./-]\d{1,2}[./-]\d{4}/.test(literal)) issues.push(issue('Check date format',cell));
  return cell;
}

function flagConflicts(cells, issues) {
  for (const name of new Set(cells.map(c=>c.name))) {
    const same=cells.filter(c=>c.name===name);
    if (new Set(same.map(c=>c.normalized ?? c.value)).size>1) {
      for (const c of same) {
        c.status='Conflict';
        issues.push(issue('Conflicting '+c.label,c));
      }
    }
  }
}

function reconcile(boq,summary,issues,complete) {
  let total='0', comparable=complete && !!boq.length;
  const seen = new Map();
  for (const {cells} of boq) {
    const get = name => cells.find(c=>c.name===name);
    const itemCell=get('itemNumber'), item=itemCell?.value, section=get('section')?.value;
    const key=JSON.stringify([itemCell?.docIndex || 1,section,item]);
    if (item && seen.has(key)) {
      comparable=false;
      issues.push(issue('Repeated item number, check both rows before totalling',itemCell));
    }
    seen.set(key,true);
    const q=get('quantity')?.normalized, r=get('rate')?.normalized, a=get('amount');
    if (q!=null && r!=null && a?.normalized!=null && multiply(q,r)!==a.normalized) {
      issues.push(issue('Quantity × rate = '+multiply(q,r)+' differs from printed amount',a));
    }
    if (a?.normalized==null || cells.some(c=>c.status==='Conflict')) comparable=false;
    else total=add(total,a.normalized);
  }
  if (!comparable) {
    if (boq.length) issues.push(issue('BOQ total withheld. Resolve missing pages, duplicate items, amounts or conflicts.'));
    return null;
  }
  const estimates=summary.filter(c=>c.name==='estimatedTenderValue' && c.normalized!=null);
  const awards=summary.filter(c=>c.name==='awardPrice' && c.normalized!=null);
  if (!estimates.length && !awards.length) issues.push(issue('No comparable estimated tender value was found.'));
  for (const cell of [...estimates,...awards,...summary.filter(c=>c.name==='printedBoqTotal' && c.normalized!=null)]) {
    if (total!==cell.normalized) issues.push(issue('BOQ sum '+total+' differs from '+cell.label,cell));
  }
  return total;
}

const isValidAnnexToken = label => /^\d+$/.test(label) || /^(?:X{0,2}(?:IX|IV|V?I{0,3}))$/i.test(label);
function annexureToken(text) {
  const m = String(text || '').match(/\bannexure[\s._-]*([ivxl]+|\d+)\b/i);
  if (!m || !isValidAnnexToken(m[1])) return null;
  return annexureKey(m[1]);
}

function headingAnnexToken(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 100 || /^annexures\b/i.test(s)) return null;
  const m = s.match(/^annexure[\s.:_-]*([ivxl]+|\d+)\b(.*)$/i);
  if (!m || !isValidAnnexToken(m[1])) return null;
  const rest = m[2].trim();
  if (/^(?:,|&|\band\s+(?:annexure\b|[ivxl]+\b|\d+\b)|(?:is|are|was|were|shall|will|may|enclosed|attached|annexed|hereto|herewith)\b)/i.test(rest)) return null;
  if (/\b(?:enclosed|attached|annexed|herewith|separately)\b/i.test(rest)) return null;
  return annexureKey(m[1]);
}

function summarizePackage(pages, rows, documents) {
  const docs = (documents?.length ? documents : []).map(d => ({
    ...d, boqCount: 0, subtotal: '0', completeSubtotal: true, suppliedAnnexures: new Set()
  }));
  const docByIndex = new Map(docs.map(d => [d.index, d]));
  const docByPage = new Map();
  for (const p of pages) {
    const d = docByIndex.get(p.docIndex);
    if (d) docByPage.set(p.page, d);
  }
  for (const d of docs) {
    const nameKey = annexureToken(d.name);
    if (nameKey) d.suppliedAnnexures.add(nameKey);
  }
  for (const p of pages) {
    const d = docByPage.get(p.page);
    if (!d) continue;
    const lines = p.lines || [];
    const topText = lines.slice(0, 15).map(l => l.text).join('\n');
    if (/\b(?:letter\s+of\s+award|award\s+letter)\b/i.test(topText)) continue;
    for (const l of lines.slice(0, (p.localPage || p.page) <= 2 ? 12 : 4)) {
      const k = headingAnnexToken(l.text);
      if (k) d.suppliedAnnexures.add(k);
    }
  }
  const boqRows = rows.filter(r => r.kind === 'boq');
  for (const r of boqRows) {
    const first = r.cells.find(c => c.page);
    const d = first && (docByIndex.get(first.docIndex) || docByPage.get(first.page));
    if (!d) continue;
    d.boqCount++;
    const amt = r.cells.find(c => c.name === 'amount')?.normalized;
    if (amt != null) d.subtotal = add(d.subtotal, amt);
    else d.completeSubtotal = false;
  }
  const supplied = new Set(docs.flatMap(d => [...d.suppliedAnnexures]));
  const referenced = new Set();
  for (const p of pages) {
    for (const l of p.lines || []) {
      for (const match of l.text.matchAll(/\bannexures?[\s.:–-]+((?:[ivxl]+|\d+)\b(?:\s*(?:,|&|and)\s*(?:[ivxl]+|\d+)\b)*)/gi)) {
        for (const lbl of match[1].split(/\s*(?:,|&|and)\s*/i)) {
          if (isValidAnnexToken(lbl)) referenced.add(annexureKey(lbl));
        }
      }
    }
  }
  for (const r of rows) {
    if (r.kind !== 'annexure') continue;
    const lbl = r.cells.find(c => c.name === 'annexure')?.value;
    const key = annexureToken(lbl);
    if (key) referenced.add(key);
  }
  const missing = [...referenced].filter(k => !supplied.has(k));
  return {
    documents: docs.map(d => ({
      index: d.index, name: d.name, pages: d.pages, startPage: d.startPage, endPage: d.endPage,
      boqCount: d.boqCount, subtotal: d.boqCount && d.completeSubtotal ? d.subtotal : null,
      annexures: [...d.suppliedAnnexures]
    })),
    annexures: {
      referenced: [...referenced],
      supplied: [...supplied],
      missing,
      count: rows.filter(r => r.kind === 'annexure').length
    }
  };
}

export function buildReport(pages, failures=[], documents=[]) {
  const issues=failures.map(f=>issue(f.message,{page:f.page,
    ...(f.docIndex ? {docIndex:f.docIndex,docName:f.docName,localPage:f.localPage} : {})}));
  const lines=new Map();
  const single={summary:[],dates:[]}, rows=[], anchors=new Map();
  const serial={boq:0,work:0,corrigendum:0,otherDate:0,annexure:0};
  for (const p of pages) {
    const {page,lines:source,records,docIndex,docName,localPage}=p;
    const docInfo = docIndex ? {docIndex,docName,localPage:localPage||page} : null;
    for (const l of source) lines.set(id(l),l);
    if (source[0]?.ocr) issues.push(issue('OCR, approximate. Check this page against the original.',{page,line:1,source:source[0].text,confidence:'OCR, approximate',...(docInfo||{})}));
    for (const {kind,fields,continuationOf} of records) {
      const cells=fields.map(f=>evidence(f,page,lines,issues,docInfo)).filter(Boolean).sort(order);
      if (!cells.length) continue;
      if (Object.hasOwn(single,kind)) { single[kind].push(...cells); continue; }
      const first=lineKey(cells[0]), previous=anchors.get(continuationOf);
      if (continuationOf && ['boq','work'].includes(kind) && previous?.kind===kind &&
          previous===rows.findLast(r=>r.kind===kind) && page-previous.cells.at(-1).page<=1 &&
          (!docInfo || !previous.cells[0]?.docIndex || previous.cells[0].docIndex===docInfo.docIndex) &&
          !cells.some(c=>c.name==='itemNumber' && previous.cells.some(p=>p.name===c.name && c.value!==p.value))) {
        previous.cells.push(...cells);
        anchors.set(first,previous);
        continue;
      }
      if (continuationOf) issues.push(issue('Unresolved continuation. Compare adjacent rows.',cells[0]));
      const row={kind,number:++serial[kind],cells};
      anchors.set(first,row);
      rows.push(row);
    }
  }
  for (const [kind,cells] of Object.entries(single)) {
    flagConflicts(cells,issues);
    for (const key of groups[kind]) if (!cells.some(c=>c.name===key)) cells.push(empty(key));
  }
  for (const row of rows) {
    const {kind,cells}=row;
    flagConflicts(cells.filter(c=>!['work','description','specifications','title','status'].includes(c.name)),issues);
    row.start=lineKey(cells[0]);
    const last=cells.at(-1);
    row.end=lineKey({...last,line:last.endLine});
    for (const key of groups[kind]) if (!cells.some(c=>c.name===key)) cells.push(empty(key));
  }
  // Flag likely missing BOQ rows, including pages where the model returns
  // an empty but structurally valid array. Never manufacture values.
  const cited=new Set();
  for (const r of rows) if (r.kind==='boq') for (const c of r.cells) {
    if (c.line) for (let n=c.line;n<=c.endLine;n++) cited.add('P'+c.page+'-L'+n);
  }
  const pageDocs=new Map(pages.map(p=>[p.page,p.docIndex?{docIndex:p.docIndex,docName:p.docName,localPage:p.localPage||p.page}:null]));
  for (const [key,l] of lines) {
    if (cited.has(key) || !/^([A-Za-z]*[0-9०-९])[.\d/-]*\s+.+(?:\s+[\d०-९.,]+){3}\s*$/u.test(l.text)) continue;
    issues.push(issue('Unmatched numeric row. Check for missing BOQ items.',{page:l.page,line:l.line,source:l.text,...(pageDocs.get(l.page)||{})}));
  }
  const pkg=summarizePackage(pages,rows,documents);
  for (const id of pkg.annexures.missing) {
    issues.push(issue('Missing annexure PDF: Annexure '+id+' is referenced but no matching PDF was uploaded.'));
  }
  const boq=rows.filter(r=>r.kind==='boq');
  const total=reconcile(boq,single.summary,issues,!failures.length && !issues.some(i=>/Unverified|Unresolved|Unmatched/.test(i.label)));
  return {...single,rows,issues,total,boqCount:boq.length,documents:pkg.documents,annexures:pkg.annexures};
}

const rowNames = {boq:'BOQ row',work:'Work',corrigendum:'Corrigendum',otherDate:'Other date',annexure:'Annexure'};
export function workbookSheets(report) {
  const header=['Group','Field','Value','Normalized','Page','Line','Through line','Source text','Confidence','Status','First row line','Last row line','Document','Document page'];
  const format=(c,row)=>[row?rowNames[row.kind]+' '+row.number:'',c.label,c.value??'',c.normalized??'',c.page??'',c.line??'',
    c.endLine??'',c.source??'',c.confidence??'',c.status??'',row?.start??'',row?.end??'',c.docName??'',c.localPage??''];
  const details=kind=>report.rows.filter(r=>r.kind===kind).flatMap(row=>row.cells.map(c=>format(c,row)));
  // Excel limits cell text to 32,767 characters. Refuse instead of silently truncating evidence.
  const docs=(report.documents||[]).map(d=>['Document '+d.index,d.name,d.boqCount+' BOQ rows',d.subtotal??'',d.startPage,'','','Pages '+d.startPage+'–'+d.endPage,'','', '', '', d.name, d.pages+' pages']);
  const missing=(report.annexures?.missing||[]).map(a=>['Missing annexure','Annexure '+a,'Not uploaded','','','','','','','Review']);
  const sheets=[
    ['Summary',[header,...report.summary.map(c=>format(c)),...details('corrigendum'),...details('annexure'),...docs,...missing,['Calculation','Sum of BOQ amounts',report.total??'Unavailable']]],
    ['Works',[header,...details('work')]],['BOQ',[header,...details('boq')]],
    ['Dates',[header,...report.dates.map(c=>format(c)),...details('otherDate')]],
    ['Issues',[header,...report.issues.map(c=>format(c))]]
  ];
  if (sheets.some(([,rows])=>rows.some(row=>row.some(v=>typeof v==='string' && v.length>32767)))) {
    throw badRequest('A citation exceeds the Excel cell limit. Review that source in the browser.');
  }
  return sheets;
}
