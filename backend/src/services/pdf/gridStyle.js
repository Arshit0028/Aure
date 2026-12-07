import {FONT,PALETTE,bottomLimit} from './letterhead.js';
export function ruledRow(doc,x,y,width,height,columns,{header=false,alternate=false}={}){
 doc.save();
 if(header)doc.rect(x,y,width,height).fill(PALETTE.navy);
 else if(alternate)doc.fillOpacity(.65).rect(x,y,width,height).fill(PALETTE.light).fillOpacity(1);
 doc.lineWidth(.45).strokeColor(header?'#627497':'#CED6E2').rect(x,y,width,height).stroke();
 let cx=x;for(const c of columns.slice(0,-1)){cx+=c.w;doc.moveTo(cx,y).lineTo(cx,y+height).stroke();}
 doc.restore();
}
export function measuredHead(doc,x,y,columns,{labelTransform=x=>x,pad=3,size=7.2}={}){
 const w=columns.reduce((s,c)=>s+c.w,0);
 doc.font(FONT.BOLD).fontSize(size);
 const h=Math.max(22,...columns.map(c=>doc.heightOfString(labelTransform(c.label),{width:Math.max(4,c.w-2*pad),lineGap:0})+10));
 ruledRow(doc,x,y,w,h,columns,{header:true});
 let cx=x;for(const c of columns){doc.font(FONT.BOLD).fontSize(size).fillColor('#FFFFFF').text(labelTransform(c.label),cx+pad,y+5,{width:Math.max(4,c.w-pad*2),align:c.align||'left'});cx+=c.w;}
 return y+h;
}
