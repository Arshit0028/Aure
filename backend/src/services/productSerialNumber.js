// Human-readable identity; the database ObjectId remains the internal reference.
export function serialPrefix(plantCode, orderNumber, orderDate) {
  const plant=String(plantCode||'').trim().toUpperCase();
  if(!/^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(plant))throw Error('Set a valid unique plant code before allocating serials.');
  const date=new Date(orderDate);
  if(!orderDate||!Number.isFinite(+date))throw Error('A valid Sales Order date is required for serial numbering.');
  const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit'}).formatToParts(date);
  const year=parts.find(p=>p.type==='year').value,month=parts.find(p=>p.type==='month').value;
  const number=String(orderNumber||'').trim();
  if(!number)throw Error('Sales Order number is required.');
  const standard=number.match(/^SO\/(\d{4})\/(\d+)$/);
  // Keep the plant visible once and avoid colliding with pre-cutover serials.
  const scoped=number.match(/^SO\/([A-Z0-9_-]+)\/(\d{4})\/(\d+)$/);
  if(scoped && scoped[1]===plant && scoped[2]===year) return [plant,year,month,'P-'+scoped[3]].join('/');
  // Nonstandard numbering retains its complete identity rather than guessing a suffix.
  const so=standard&&standard[1]===year?standard[2]:'X-'+encodeURIComponent(number);
  return [plant,year,month,so].join('/');
}
export function serialNumber(prefix,sequence){
  if(!Number.isSafeInteger(sequence)||sequence<1)throw Error('Invalid product sequence.');
  return prefix+'/'+String(sequence).padStart(4,'0');
}
export function serialSeries(rows, fallback){
  const issued=rows.filter(r=>r.numberingVersion===2);
  const prefixes=new Set(issued.map(r=>r.serialPrefix));
  if(prefixes.size>1||issued.some(r=>!r.serialPrefix||r.number!==serialNumber(r.serialPrefix,r.orderSequence)))throw Error('Inconsistent existing serial numbering; review this order before allocating.');
  return {prefix:issued[0]?.serialPrefix||fallback(),last:Math.max(0,...issued.map(r=>r.orderSequence))};
}
export function isLegacyGenerated(row,orderNumber){
  const line=String(row.salesOrderLine),n=String(row.ordinal).padStart(4,'0');
  return /^[a-f0-9]{24}$/i.test(line)&&[line,line.slice(-8)].some(id=>row.number==='PS/'+orderNumber+'/'+id+'/'+n);
}
export function isUnissuedLegacy(row,orderNumber){
  return isLegacyGenerated(row,orderNumber)&&row.state==='ALLOCATED'&&!row.workOrder&&!row.shipment&&!row.assignedAt&&!row.shippedAt&&!row.historicalEvidence&&!row.previousNumber;
}
