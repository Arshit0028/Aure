export function netRate(rate,discount=0){const a=Number(rate),d=Number(discount??0);return Number.isFinite(a)&&a>0&&Number.isFinite(d)&&d>=0&&d<=100?Math.round(a*(1-d/100)*1e6)/1e6:null;}

export function internalSupplierItemCode(supplier,item){const s=String(supplier?._id||supplier||""),i=String(item?._id||item||"");return s&&i?`SI-${s}-${i}`:null;}

export function leadDays(approved,received){if(!approved||!received)return null;const a=new Date(approved).getTime(),b=new Date(received).getTime();return Number.isFinite(a)&&Number.isFinite(b)&&b>=a?Math.round((b-a)/864e5*10)/10:null;}

export function mergeRequired(components){const m=new Map();for(const c of components||[]){const id=String(c.item?._id||c.item||"");const q=Number(c.requiredQty);if(id&&Number.isFinite(q)&&q>0)m.set(id,(m.get(id)||0)+q);}return [...m].map(([item,qty])=>({item,qty:Math.round(qty*1e6)/1e6}));}

export function receiptOrigin(inbound,receipts,at){const time=new Date(at).getTime();if(!Number.isFinite(time))return {status:"UNKNOWN"};const earlier=inbound.filter(x=>new Date(x.postedAt).getTime()<=time);if(!earlier.length)return {status:"UNKNOWN"};if(earlier.some(x=>x.referenceType!=="Grn"||x.movementType!=="RECEIPT"))return {status:"UNVERIFIED"};const known=earlier.map(x=>receipts.get(String(x.referenceId?._id||x.referenceId||"")));if(known.some(x=>!x?.supplier))return {status:"UNVERIFIED"};const ids=new Set(known.map(x=>String(x.supplier?._id||x.supplier)));if(ids.size!==1)return {status:"MIXED"};return {status:"VERIFIED",supplier:known[0].supplier,grns:[...new Set(known.map(x=>x.number))]};}
