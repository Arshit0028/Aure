import { badRequest } from '../../../utils/errors.js';
import { groups, id } from './extraction.js';
import { add, multiply, decimal, normalizeDate } from './figures.js';

const numeric=new Set(['quantity','rate','amount','estimatedTenderValue','emd','tenderFee','performanceSecurity','printedBoqTotal']);
const isDate = name => groups.dates.includes(name) || name==='date';
const label = key => ({emd:'EMD',printedBoqTotal:'Printed BOQ total',preBidMeeting:'Pre-bid meeting'}[key] ||
  key[0].toUpperCase()+key.slice(1).replace(/[A-Z]/g,c=>' '+c.toLowerCase()));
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

function evidence({name,quote,first,last,outside}, page, lines, issues) {
  const start=lines.get(first), end=lines.get(last);
  const valid=!outside && start && end && start.page===page && end.page===page && start.line<=end.line;
  const rows=valid ? Array.from({length:end.line-start.line+1},(_,i)=>lines.get('P'+page+'-L'+(start.line+i))) : [];
  const source=rows.map(r=>r.text).join('\n');
  const literal=valid && locate(quote.trim(),source);
  const cell={...empty(name),page,line:valid?start.line:null,endLine:valid?end.line:null,source:source||null};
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
    const item=get('itemNumber')?.value, section=get('section')?.value;
    const key=JSON.stringify([section,item]);
    if (item && seen.has(key)) {
      comparable=false;
      issues.push(issue('Repeated item number, check both rows before totalling',get('itemNumber')));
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
  if (!estimates.length) issues.push(issue('No comparable estimated tender value was found.'));
  for (const cell of [...estimates,...summary.filter(c=>c.name==='printedBoqTotal' && c.normalized!=null)]) {
    if (total!==cell.normalized) issues.push(issue('BOQ sum '+total+' differs from '+cell.label,cell));
  }
  return total;
}

export function buildReport(pages, failures=[]) {
  const issues=failures.map(f=>issue(f.message,{page:f.page}));
  const lines=new Map();
  const single={summary:[],dates:[]}, rows=[], anchors=new Map();
  const serial={boq:0,work:0,corrigendum:0,otherDate:0};
  for (const {page,lines:source,records} of pages) {
    for (const l of source) lines.set(id(l),l);
    if (source[0]?.ocr) issues.push(issue('OCR, approximate. Check this page against the original.',{page,line:1,source:source[0].text,confidence:'OCR, approximate'}));
    for (const {kind,fields,continuationOf} of records) {
      const cells=fields.map(f=>evidence(f,page,lines,issues)).filter(Boolean).sort(order);
      if (!cells.length) continue;
      if (Object.hasOwn(single,kind)) { single[kind].push(...cells); continue; }
      const first=lineKey(cells[0]), previous=anchors.get(continuationOf);
      if (continuationOf && ['boq','work'].includes(kind) && previous?.kind===kind &&
          previous===rows.findLast(r=>r.kind===kind) && page-previous.cells.at(-1).page<=1 &&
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
    flagConflicts(cells.filter(c=>!['work','description','specifications'].includes(c.name)),issues);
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
  for (const [key,l] of lines) {
    if (cited.has(key) || !/^([A-Za-z]*[0-9०-९])[.\d/-]*\s+.+(?:\s+[\d०-९.,]+){3}\s*$/u.test(l.text)) continue;
    issues.push(issue('Unmatched numeric row. Check for missing BOQ items.',{page:l.page,line:l.line,source:l.text}));
  }
  const boq=rows.filter(r=>r.kind==='boq');
  const total=reconcile(boq,single.summary,issues,!failures.length && !issues.some(i=>/Unverified|Unresolved|Unmatched/.test(i.label)));
  return {...single,rows,issues,total,boqCount:boq.length};
}

const rowNames = {boq:'BOQ row',work:'Work',corrigendum:'Corrigendum',otherDate:'Other date'};
export function workbookSheets(report) {
  const header=['Group','Field','Value','Normalized','Page','Line','Through line','Source text','Confidence','Status','First row line','Last row line'];
  const format=(c,row)=>[row?rowNames[row.kind]+' '+row.number:'',c.label,c.value??'',c.normalized??'',c.page??'',c.line??'',
    c.endLine??'',c.source??'',c.confidence??'',c.status??'',row?.start??'',row?.end??''];
  const details=kind=>report.rows.filter(r=>r.kind===kind).flatMap(row=>row.cells.map(c=>format(c,row)));
  // Excel limits cell text to 32,767 characters. Refuse instead of silently truncating evidence.
  const sheets=[
    ['Summary',[header,...report.summary.map(c=>format(c)),...details('corrigendum'),['Calculation','Sum of BOQ amounts',report.total??'Unavailable']]],
    ['Works',[header,...details('work')]],['BOQ',[header,...details('boq')]],
    ['Dates',[header,...report.dates.map(c=>format(c)),...details('otherDate')]],
    ['Issues',[header,...report.issues.map(c=>format(c))]]
  ];
  if (sheets.some(([,rows])=>rows.some(row=>row.some(v=>typeof v==='string' && v.length>32767)))) {
    throw badRequest('A citation exceeds the Excel cell limit. Review that source in the browser.');
  }
  return sheets;
}
