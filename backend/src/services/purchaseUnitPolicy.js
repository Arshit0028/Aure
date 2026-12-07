export function unitId(v){return String(v?._id??v??'');}

export function unitCode(v){const t=typeof v==='object'&&v?v.code:v;return typeof t==='string'&&t.trim()&&!/^[a-f0-9]{24}$/i.test(t.trim())&&t!=='[object Object]'?t.trim():null;}

export function choosePurchaseUnit(master, requisitions=[]){const m=unitId(master);const units=[...new Set(requisitions.map(unitId).filter(Boolean))];if(units.length>1)return {ok:false,reason:'Requisition units differ.'};if(requisitions.some(x=>!unitId(x))&&units.length&&units[0]!==m)return {ok:false,reason:'A missing requisition unit cannot be assumed to match a different purchase unit.'};const unit=units[0]||m;return unit?{ok:true,unit}:{ok:false,reason:'No unit is defined on the item or requisition.'};}

export function displayPurchaseUnit(line,raw){const saved=unitCode(line.uom);if(saved)return {code:saved,source:'ORDER'};if(!raw||unitId(raw.uom))return {code:'Not resolved',source:'UNRESOLVED'};const master=unitCode(line.item?.uom);if(master)return {code:master,source:'MASTER_FALLBACK'};return {code:'Not set',source:'MISSING'};}

export function recordedTaxRows(po){const tax=Number(po.taxTotal);const split=[['CGST',po.cgstTotal],['SGST / UTGST',po.sgstTotal],['IGST',po.igstTotal]];const all=split.every(([,v])=>v!=null&&Number.isFinite(Number(v))&&Number(v)>=0);const sum=split.reduce((s,[,v])=>s+Number(v||0),0);return all&&Number.isFinite(tax)&&Math.abs(sum-tax)<0.005?split.filter(([,v])=>Number(v)!==0):[['GST / tax',po.taxTotal]];}
