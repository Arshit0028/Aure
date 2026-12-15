// Pure review rules: never create a master item, silently drop a row or merge different rates.
export const unitKey = value => {
  const u=String(value?.code || value || '').trim().toUpperCase().replace(/\.$/,'');
  return ({KGS:'KG',KILOGRAM:'KG',KILOGRAMS:'KG',LITRE:'LTR',LITRES:'LTR',LITER:'LTR',LITERS:'LTR',LTRS:'LTR',GRAM:'G',GRAMS:'G',PCK:'PKT',PACKET:'PKT',NUMBER:'NOS',NUMBERS:'NOS',NO:'NOS',METRE:'MTR',METRES:'MTR'})[u] || u;
};
export function material(item) {
  if (!item?._id) return null;
  return { _id:String(item._id), sku:item.sku, name:item.name, uom:unitKey(item.uom), decimals:item.uom?.decimals ?? item.decimals ?? (unitKey(item.uom)==='NOS'?0:3), standardCost:item.standardCost };
}
export function reviewRows(lines) {
  return lines.map(l => ({
    ...l, item:material(l.item), originalQty:l.quantity, originalRate:l.rate, originalUnit:l.rawUom,
    quantity:l.quantity == null || !Number.isFinite(Number(l.quantity))?'':String(l.quantity),
    rate:l.rate == null?'':String(l.rate), scrapPct:String(l.scrapPct || 0),
    confirmed:false, manual:false,
  }));
}
const n = v => String(v??'').trim()===''?NaN:Number(v);
const close=(a,b)=>Math.abs(a-b)<1e-8;
export function checkReview(rows, productId) {
  const errors={}, groups=new Map();
  let merged=0;
  for (const r of rows) {
    const why=[];
    const id=r.item?._id;
    const q=n(r.quantity), rate=r.rate===''?null:n(r.rate), scrap=n(r.scrapPct);
    if(!id) why.push('Choose an existing Item Master material');
    if(id && id===String(productId)) why.push('Product cannot be its own component');
    if(!(q>0) || !Number.isFinite(q)) why.push('Enter a positive stock-unit quantity');
    const dp=Math.max(0,Math.min(3,Number.isInteger(r.item?.decimals)?r.item.decimals:3));
    if(q>0 && !close(q,Math.round(q*10**dp)/10**dp)) why.push('Quantity precision exceeds stock unit');
    if(rate!==null && (!(rate>=0)||!Number.isFinite(rate))) why.push('Enter a valid rate or leave blank for master cost');
    if(!(scrap>=0 && scrap<100)) why.push('Scrap must be 0–99%');
    if(id && !r.item.uom) why.push('Material has no stock unit');
    const unitMismatch=r.rawUom && r.item?.uom && unitKey(r.rawUom)!==r.item.uom;
    const needsReview=unitMismatch || r.invalidRate || r.invalidAmount || r.manual || (!r.resolved && !(r.problems||[]).every(p=>p==='item listed twice')) || (r.rawSku && !['EXACT_SKU','EXACT_CODE','NORMALISED'].includes(r.match)) || r.match==='PARTIAL_NAME';
    if(needsReview && !r.confirmed) why.push('Confirm material, quantity and rate in the stock unit');
    if(why.length) { errors[r.row]=why; continue; }
    if(!id) continue;
    const prev=groups.get(id);
    const row={item:id,sku:r.item.sku,name:r.item.name,quantity:q,scrapPct:scrap,rate,isCritical:Boolean(r.isCritical),remarks:r.remarks||'',rows:[r.row]};
    if(!prev) groups.set(id,row);
    else if(prev.rate!==row.rate || prev.scrapPct!==row.scrapPct) {
      errors[r.row]=['Repeated item has a different rate or scrap %. Review both rows; do not silently average.'];
      for(const old of prev.rows) errors[old]=errors[r.row];
    } else {
      prev.quantity=Math.round((prev.quantity+q)*1000)/1000;
      prev.isCritical ||= row.isCritical;
      prev.rows.push(r.row);
      merged++;
      prev.remarks=[prev.remarks,row.remarks].filter(Boolean).join('; ').slice(0,200);
    }
  }
  return { errors, components:[...groups.values()].map(({rows,...r})=>({...r,quantity:String(r.quantity),scrapPct:String(r.scrapPct),rate:r.rate==null?'':String(r.rate)})), merged };
}
