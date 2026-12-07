import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../assets/letterhead');
const cache=new Map();
export const BRAND_TEAL='#26999A';
export function brandAsset(kind){
 const name=kind==='header'?'nemr-header.png':'nemr-logo.png';
 const file=path.join(root,name);
 if(cache.has(file))return cache.get(file);
 try{const data=fs.readFileSync(file);cache.set(file,data);return data;}catch{return null;}
}
export function correctTagline(value){return String(value||'').replace(/emplowering|empowring|empwering/gi,m=>m===m.toUpperCase()?'EMPOWERING':m[0]===m[0].toUpperCase()?'Empowering':'empowering');}
export function isNemr(name){return /^nemr\s+industr(?:y|ies)\b/i.test(String(name||'').trim());}
export function officialHeader(doc,name,x,y,w,maxHeight=92){
 if(!isNemr(name))return null;
 const image=brandAsset('header');if(!image)return null;
 const h=Math.min(maxHeight,w*192/832),iw=h*832/192;
 try{doc.image(image,x+(w-iw)/2,y,{fit:[iw,h],align:'center',valign:'center'});return y+h;}catch{return null;}
}
export function footerDetails(company,settings={}){
 const a=company.address;
 const address=typeof a==='string'?a:[a?.line1,a?.line2,a?.city,a?.state,a?.pincode,a?.country].filter(Boolean).join(', ');
 const contact=settings.showContact===false?'':company.contact||[company.phone,company.email,company.website].filter(Boolean).join(' | ');
 return [address,contact,settings.footerText,settings.jurisdiction].filter(Boolean);
}
export function needsPage(y,required,limit){return y+required>limit;}
