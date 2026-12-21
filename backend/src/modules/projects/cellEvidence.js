import {extendedPaise,matchesPrintedRate,unit} from './policy.js';

const moneyKeys=['quantity','rate','amount'];
const text=v=>String(v??'').trim();
const distinct=values=>[...new Set(values.filter(Boolean))];
const point=v=>text(v).replace(/^[“"'‘|]+|[°|;:. _]+$/g,'').replace(/\s/g,'').replace('{','(').replace('}',')').replace(/^(\d+\([a-z])$/i,'$1)');
const valid=v=>/^\d+(?:\([a-z]\))?$/i.test(v);
const number=v=>{
  const raw=text(v).replace(/^\. +(?=\d)/,'').replace(/(\d[,.]\d{2})\s*[.,]$/,'$1').replace(/^[“"'©~|]+\s*|\s*[”"'|~]+$/g,'').trim();
  if(/^\d+,\d{2}$/.test(raw))return raw.replace(',','.');
  if(!/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d+)?$/.test(raw))return '';
  return raw.replaceAll(',','');
};
const knownUnit=v=>unit(text(v).replace(/^[^a-z]+|[^a-z0-9²³]+$/gi,''));
const common=/^(?:KG|SQM|CUM|MTR|RMT|NOS|SET|JOB|LOT|LS|LTR|MT|KM|TONNE|PAIR|EACH|MONTHS?|DAYS?|HRS?)$/;

function reconciles([q,r,a]){
  if(!(Number(q)>0&&Number(r)>0&&Number(a)>0))return false;
  const paise=Math.round(Number(a)*100);
  if(!Number.isSafeInteger(paise)||Math.abs(Number(a)*100-paise)>.0001)return false;
  try{
    return extendedPaise(+q,+r)===paise || matchesPrintedRate(+q,paise,+r,r.split('.')[1]?.length||0);
  }catch{return false;}
}

// Use literal readings only. Never back-solve a price, generate a missing
// point or distribute a subtotal difference over individual work lines.
export function combineCells(sheet,i,m){
  const raw=sheet.rows[i],cells=[...raw],notes=[];
  const reads=sheet.cellReads.map(pass=>pass[i]).filter(r=>r?.length===raw.length);
  if(!reads.length||!['description','quantity','uom','rate','amount'].every(k=>m[k]!==undefined)||m.parent!==undefined&&raw[m.parent])return {cells,notes};
  const candidates=[raw,...reads];
  // A negative price or a parenthesised credit cannot be made positive by
  // dropping the sign in a different OCR pass.
  if(moneyKeys.some(k=>/^(?:[-−]\d|\(\d[.,0-9]*\))/.test(text(raw[m[k]]))))return {cells,notes};
  const set=(key,value)=>{
    if(value && text(raw[m[key]])!==value){
      cells[m[key]]=value;
      notes.push(key+' read as '+value+' (first scan “'+(text(raw[m[key]]).slice(0,55)||'blank')+'”).');
    }
  };
  const pts=candidates.map(r=>point(r[m.point]));
  const units=reads.map(r=>knownUnit(r[m.uom])).filter(v=>common.test(v));
  const main=pts[0];
  if(m.point!==undefined){
    const others=distinct(pts.slice(1).filter(valid));
    const adjacent=j=>[sheet.rows,...sheet.cellReads].map(p=>point(p[j]?.[m.point]));
    const prev=adjacent(i-1),next=adjacent(i+1);
    const supported=others.filter(v=>/^\d+$/.test(v)
      ? prev.includes(String(+v-1))&&next.includes(String(+v+1))
      : prev.includes(v.split('(')[0])||[...prev,...next].some(n=>n.startsWith(v.split('(')[0]+'(')));
    const sibling=others.filter(v=>v.includes('(')&&next.some(n=>n.startsWith(v.split('(')[0]+'(')));
    if(sibling.length===1 && !valid(text(raw[m.point]).replace(/\s/g,'')))set('point',sibling[0]);
    else if(supported.length===1&&!supported.includes(main))set('point',supported[0]);
    else if(valid(main))set('point',main);
    else if(others.length===1&&(!main||!valid(main))&&(!/[a-z]/i.test(main)||pts.filter(p=>p===others[0]).length>=2||main.length===1))set('point',others[0]);
  }
  const u=distinct(units);
  if(u.length===1&&!common.test(knownUnit(raw[m.uom]))&&units.length>=2)set('uom',u[0]);
  const options=moneyKeys.map(k=>distinct(candidates.map(r=>number(r[m[k]]))));
  // A potential section must have two independent blank measurement
  // readings. The operator still needs to resolve its original source cells.
  const section=reads.length>=2 && !/[a-z0-9]/i.test(text(raw[m.uom])) &&
    !number(raw[m.quantity]) && !Number(text(raw[m.amount]).replaceAll(',','')) &&
    reads.every(r=>!text(r[m.uom])&&!text(r[m.quantity])&&
      (!text(r[m.rate])||/^0[.,]00(?: [i|])?$/.test(text(r[m.rate])))) &&
    (!options[2].some(n=>Number(n)>0) || reads.every(r=>number(r[m.rate])==='0.00')&&!/\d[.,]\d/.test(text(raw[m.amount])));
  const matches=[];
  for(const q of options[0])for(const r of options[1])for(const a of options[2]){
    if(reconciles([q,r,a]))matches.push([q,r,a]);
  }
  let conflict=false;
  const choicesByField={};
  if(matches.length){
    for(const [j,k] of moneyKeys.entries()){
      const choices=distinct(matches.map(t=>t[j]));
      if(choices.length===1)set(k,choices[0]);
      else {
        conflict=true;choicesByField[k]=choices;
        const repeated=choices.filter(v=>candidates.filter(r=>number(r[m[k]])===v).length>=2);
        if(repeated.length===1)set(k,repeated[0]);
        notes.push('Check '+k+' against the PDF. Multiple readings reconcile ('+choices.join(', ')+').');
      }
    }
  }
  if(!main&&!units.length&&!number(raw[m.quantity])&&!number(raw[m.rate])){
    const labels=distinct(reads.flat().map(text).filter(v=>/^(?:sub\s*total|grand\s*total|gst\s*@?\s*\d+(?:\.\d+)?%)$/i.test(v)));
    if(labels.length===1&&options[2].length===1&&reads.length>=2&&reads.every(r=>number(r[m.amount])===options[2][0]&&r.includes(labels[0]))){
      cells[m.description]=labels[0];set('amount',options[2][0]);
    }
  }
  return {cells,notes,conflict,choicesByField,section,matched:matches.length>0};
}

// Only an exact boundary can identify every ambiguous price independently.
// Never search for arbitrary combinations that happen to hit a contract sum.
export function reconcileScans(rows,printed,roundedRate){
  const target=number(printed);
  if(!target||!rows.some(r=>r.scanChoices?.amount))return;
  const paise=v=>Math.round(Number(v)*100);
  const items=rows.filter(r=>!r.parent);
  const ranges=[];
  for(const row of items){
    if(row.scanChoices?.quantity||row.scanChoices?.rate)return;
    const choices=row.scanChoices?.amount||[number(row.amount)];
    if(choices.some(v=>!v||!reconciles([number(row.quantity),number(row.rate),v])))return;
    ranges.push([...choices].sort((a,b)=>Number(a)-Number(b)));
  }
  const side=[0,-1].find(j=>{
    const sum=ranges.reduce((n,values)=>n+paise(values.at(j)),0);
    return Number.isSafeInteger(sum)&&sum===paise(target)&&Math.abs(Number(target)*100-sum)<.0001;
  });
  if(side===undefined)return;
  items.forEach((row,i)=>{
    if(!row.scanChoices?.amount)return;
    row.amount=ranges[i].at(side);
    row.subtotalMatch=true;
    const rate=roundedRate(row.quantity,row.rate,row.amount);
    delete row.roundedRate;
    delete row.scanSuggestion;
    if(rate!==null)row.roundedRate=String(rate);
    row.issues.push('Only this set of scanned amounts matches the printed subtotal. Confirm the amount on the source page.');
  });
}

// A child should be checked against the heading even when its misread point
// looks valid in isolation. Never invent a new point from the row position.
export function checkReferences(rows){
  for(const [i,row] of rows.entries()){
    if(!row.source.includes('(OCR)')||row.parent)continue;
    const match=row.point.match(/^(\d+)\(([a-z])\)$/i);
    if(!match)continue;
    const prev=rows[i-1]?.point||'',next=rows[i+1]?.point||'';
    const before=prev.match(/^(\d+)\(([a-z])\)$/i);
    const after=next.match(/^(\d+)\(([a-z])\)$/i);
    if((before&&match[2].toLowerCase()!=='a'&&before[1]!==match[1])||
        (after&&match[2].toLowerCase()==='a'&&after[1]!==match[1])){
      row.referenceCheck=true;
      const warning='Check the sub-item prefix. Adjacent points are '+(prev||'start')+' and '+(next||'end')+'.';
      row.referenceHint ||= warning;
      row.issues.push(warning);
    }
  }
}
