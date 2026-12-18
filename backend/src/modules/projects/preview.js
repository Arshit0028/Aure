// Header suggestions only. Never use award totals to manufacture missing BOQ lines.
export function suggestHeader(parts, metadata) {
  const result={...metadata};
  const clients=new Set(),titles=new Set(),sites=new Set();
  for(const part of parts){
    for(const sheet of (part.result.sheets||[]).slice(0,2)){
      const lines=String(sheet.rawText||'').split('\n').slice(0,45)
        .map(s=>s.replace(/^[^a-z0-9]+/i,'').replace(/\s+/g,' ').trim());
      for(const line of lines.slice(0,10)){
        if(/^[A-Z][A-Z &.,()-]{10,130}\b(?:LIMITED|LTD\.?|BOARD|CORPORATION|AUTHORITY)$/.test(line))clients.add(line);
      }
      if(part.role!=='AWARD')continue;
      const subject=lines.join(' ').match(/\bsubject\s*[:.-]+(.{1,1200}?)(?=\breference\s*[:.-]|\bagainst tender\b)/i)?.[1];
      if(!subject)continue;
      const title=subject.match(/\b(?:construction|installation|erection|renovation|maintenance|supply|development|upgradation) of [^;“”"]{5,150}?(?=\s+by\b|\s+under\b|\s+on (?:turn|tur)key|$)/i)?.[0];
      if(title)titles.add(title.replace(/\s*-\s*station\b/i,'-Station').trim());
      const district=subject.match(/\bDistrict\s+([A-Za-z]+(?:\s+\([A-Z. ]+\))?)/i)?.[1];
      if(district)sites.add('District '+district);
    }
  }
  if(clients.size===1&&!result.clientName)result.clientName=[...clients][0];
  if(sites.size===1&&!result.site)result.site=[...sites][0];
  if(titles.size===1&&(!result.name||/[,;:-]$/.test(result.name)))result.name=[...titles][0];
  return result;
}

export function annexureKey(value){
  const roman=['','I','II','III','IV','V','VI','VII','VIII','IX','X','XI','XII','XIII','XIV','XV','XVI','XVII','XVIII','XIX','XX'];
  const label=value.toUpperCase().replace(/^ILL$/,'III');
  return roman[Number(label)]||label;
}
