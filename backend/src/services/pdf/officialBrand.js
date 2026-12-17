import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../assets/letterhead');
const cache=new Map();
export const BRAND_TEAL='#26999A';
export function brandAsset(kind,plantCode){
 const prefix=plantCode==='NILS002'?'national':'nemr';
 const name=prefix+(kind==='header'?'-header.png':'-logo.png');
 const file=path.join(root,name);
 if(cache.has(file))return cache.get(file);
 try{const data=fs.readFileSync(file);cache.set(file,data);return data;}catch{return null;}
}
export function correctTagline(value){return String(value||'').replace(/emplowering|empowring|empwering/gi,m=>m===m.toUpperCase()?'EMPOWERING':m[0]===m[0].toUpperCase()?'Empowering':'empowering');}
export function isNemr(name){return /^nemr\s+industr(?:y|ies)\b/i.test(String(name||'').trim());}
export function officialHeader(doc,name,x,y,w,maxHeight=92,plantCode){
 const national=plantCode==='NILS002';
 if(!national&&!isNemr(name))return null;
 const image=brandAsset('header',plantCode);if(!image)return null;
 const aspect=national?801/187:832/192;
 const h=Math.min(maxHeight,w/aspect),iw=h*aspect;
 try{doc.image(image,x,y,{fit:[iw,h],align:'left',valign:'center'});return y+h;}catch{return null;}
}
export function footerDetails(company,settings={}){
 const a=company.address;
 const address=typeof a==='string'?a:[a?.line1,a?.line2,a?.city,a?.state,a?.pincode,a?.country].filter(Boolean).join(', ');
 const contact=settings.showContact===false?'':company.contact||[company.phone,company.email,company.website].filter(Boolean).join(' | ');
 return [address,contact,settings.footerText,settings.jurisdiction].filter(Boolean);
}
export function needsPage(y,required,limit){return y+required>limit;}
