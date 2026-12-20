// Geometry-based table reconstruction: no tender-specific dimensions or captions.
export function deskew(canvas,createCanvas){
 const scale=Math.min(1,600/canvas.width),w=Math.round(canvas.width*scale),h=Math.round(canvas.height*scale);
 const small=createCanvas(w,h),sc=small.getContext('2d');sc.fillStyle='white';sc.fillRect(0,0,w,h);sc.drawImage(canvas,0,0,w,h);
 const a=sc.getImageData(0,0,w,h).data,points=[];
 for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(a[(y*w+x)*4]<135)points.push([x-w/2,y-h/2]);
 let best=0,bestScore=-1;
 for(let k=-15;k<=15;k++){
  const angle=k*Math.PI/1800,c=Math.cos(angle),s=Math.sin(angle),hs=new Uint32Array(h),vs=new Uint32Array(w);
  for(const [x,y] of points){const xx=Math.round(x*c-y*s+w/2),yy=Math.round(x*s+y*c+h/2);if(xx>=0&&xx<w&&yy>=0&&yy<h){hs[yy]++;vs[xx]++;}}
  let score=0;for(const n of hs)score+=Math.max(0,n-w*.33)**2;for(const n of vs)score+=Math.max(0,n-h*.30)**2;
  if(score>bestScore){bestScore=score;best=angle;}
 }
 if(!best)return canvas;
 const rotated=createCanvas(canvas.width,canvas.height),ctx=rotated.getContext('2d');
 ctx.fillStyle='white';ctx.fillRect(0,0,rotated.width,rotated.height);ctx.translate(rotated.width/2,rotated.height/2);ctx.rotate(best);ctx.drawImage(canvas,-canvas.width/2,-canvas.height/2);
 return rotated;
}
function peaks(wide,raw,threshold,gap){
 const out=[];let start=-1,last=-1;
 const finish=()=>{if(start<0)return;let peak=start;for(let j=start;j<=last;j++)if(raw[j]>raw[peak])peak=j;out.push(peak);};
 for(let i=0;i<wide.length;i++)if(wide[i]>=threshold){if(last>=0&&i-last>gap){finish();start=i;}if(start<0)start=i;last=i;}finish();return out;
}
export function gridBounds(rgba,w,h){
 const ink=new Uint8Array(w*h),hr=new Uint32Array(h),hw=new Uint32Array(h);
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){const i=y*w+x;if(rgba[i*4]<150){ink[i]=1;hr[y]++;}}
 // Widen rules perpendicular to their length to tolerate a little residual skew.
 for(let x=0;x<w;x++){let n=0;for(let y=-4;y<h;y++){if(y+4<h)n+=ink[(y+4)*w+x];if(y-5>=0)n-=ink[(y-5)*w+x];if(y>=0&&n>0)hw[y]++;}}
 const ymax=Math.max(...hw);if(ymax<w*.45)return null;
 const ys=peaks(hw,hr,Math.max(w*.45,ymax*.78),12);
 if(ys.length<3||ys.length>302||ys.at(-1)-ys[0]<70)return null;
 const top=ys[0],bottom=ys.at(-1),vr=new Uint32Array(w),vw=new Uint32Array(w);
 for(let y=top;y<bottom;y++){let n=0;for(let x=-3;x<w;x++){if(x+3<w)n+=ink[y*w+x+3];if(x-4>=0)n-=ink[y*w+x-4];if(x>=0&&n>0)vw[x]++;if(x>=0&&ink[y*w+x])vr[x]++;}}
 let xs=peaks(vw,vr,(bottom-top)*.65,8);
 // A merged title block can occupy half of a short table. Recover columns
 // only where a continuous vertical rule also crosses multiple horizontal rules.
 if(xs.length<4){
   const candidates=peaks(vw,vr,(bottom-top)*.40,8);
   xs=candidates.filter(x=>ys.some((a,i)=>i+2<ys.length&&ys[i+2]-a>70&&
     ys.slice(i,i+3).every((y,j)=>!j||continuous(x,ys[i+j-1],y))));
 }
 function continuous(x,start,end){
   let count=0;
   for(let y=start;y<end;y++){
     for(let dx=-5;dx<=5;dx++)if(ink[y*w+x+dx]){count++;break;}
   }
   return count>=(end-start)*.8;
 }
 if(xs.length<4||xs.length>31||xs.some((x,i)=>i&&x-xs[i-1]<20)||xs.at(-1)-xs[0]<w*.45)return null;
 return {xs,ys};
}
function cellCrop(canvas,l,t,r,b,createCanvas){
 const pad=4;l+=pad;t+=pad;r-=pad;b-=pad;if(r<=l||b<=t)return null;
 const ctx=canvas.getContext('2d'),w=r-l,h=b-t,rgba=ctx.getImageData(l,t,w,h).data;
 let first=h,last=-1;
 for(let y=0;y<h;y++){let n=0;for(let x=0;x<w;x++)if(rgba[(y*w+x)*4]<145)n++;if(n>=2){first=Math.min(first,y);last=y;}}
 if(last<0)return null;first=Math.max(0,first-2);last=Math.min(h-1,last+2);
 const cell=createCanvas(w,last-first+1),c=cell.getContext('2d');c.drawImage(canvas,l,t+first,w,cell.height,0,0,w,cell.height);return cell;
}
export function tableMontage(canvas,createCanvas){
 const clean=deskew(canvas,createCanvas),ctx=clean.getContext('2d'),{width:w,height:h}=clean;
 const grid=gridBounds(ctx.getImageData(0,0,w,h).data,w,h);if(!grid)return null;
 const {xs,ys}=grid, widths=xs.slice(1).map((x,i)=>x-xs[i]+20),offset=[0];for(const v of widths)offset.push(offset.at(-1)+v);
 const cells=[],rects=[];let y=ys[0]>50?ys[0]+20:15;
 for(let i=0;i<ys.length-1;i++){
  const row=xs.slice(1).map((x,j)=>cellCrop(clean,xs[j],ys[i],x,ys[i+1],createCanvas));
  const height=Math.max(20,...row.map(c=>c?.height||0))+18;
  cells.push(row);rects.push(widths.map((_,j)=>[offset[j],y,offset[j+1],y+height]));y+=height;
 }
 if(offset.at(-1)*(y+10)>12000000)return null;
 const out=createCanvas(offset.at(-1),y+10),o=out.getContext('2d');o.fillStyle='white';o.fillRect(0,0,out.width,out.height);
 if(ys[0]>50)o.drawImage(clean,0,0,w,ys[0],0,0,out.width,ys[0]);
 cells.forEach((row,i)=>row.forEach((c,j)=>{if(c)o.drawImage(c,offset[j]+10,rects[i][j][1]+5);}));
 return {canvas:out,rects,cells,grid,clean};
}
export function tsvCells(tsv,rects){
 const result=rects.map(r=>r.map(()=>[]));
 for(const line of String(tsv||'').split('\n').slice(1)){
  const t=line.split('\t');if(t.length<12||t[0]!=='5'||!t.slice(11).join('\t').trim())continue;
  const x=Number(t[6])+Number(t[8])/2,y=Number(t[7])+Number(t[9])/2;
  for(let i=0;i<rects.length;i++){const j=rects[i].findIndex(([l,a,r,b])=>x>=l&&x<r&&y>=a&&y<b);if(j>=0){result[i][j].push({x,y,line:t.slice(1,5).join('|'),text:t.slice(11).join('\t').trim()});break;}}
 }
 return result.map(row=>row.map(tokens=>{
  const lines=[];for(const t of tokens){let l=lines.find(x=>x.id===t.line);if(!l){l={id:t.line,y:t.y,words:[]};lines.push(l);}l.words.push(t);}
  return lines.sort((a,b)=>a.y-b.y).map(l=>l.words.sort((a,b)=>a.x-b.x).map(t=>t.text).join(' ')).join(' ');
 }));
}
// Trim isolated scan specks for the independent pass only. Keep the full
// original cell in the primary pass, including punctuation and alternatives.
export function textBand(cell) {
 const {width:w,height:h}=cell;
 const data=cell.getContext('2d').getImageData(0,0,w,h).data;
 const bands=[];
 for(let y=0;y<h;y++){
   let ink=0;
   for(let x=0;x<w;x++)if(data[(y*w+x)*4]<160)ink++;
   if(ink<2)continue;
   let last=bands.at(-1);
   if(!last||y-last.end>5){last={start:y,end:y,weight:0};bands.push(last);}
   last.end=y;last.weight+=ink;
 }
 const [main,other]=bands.sort((a,b)=>b.weight-a.weight);
 if(!main||other&&other.weight*5>=main.weight)return [0,h];
 const top=Math.max(0,main.start-4);
 return [top,Math.min(h,main.end+5)-top];
}

export function numericMontage(table,rows,createCanvas){
 const norm=v=>String(v||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
 const detected=rows.slice(0,12).map((r,index)=>({index,cols:r.map((x,i)=>/^(qty|aty|oty|q ty|quantity|count|estimated quantity|unit rates?(?: rs| inr)?|rate(?: rs| inr)?|(?:total )?amount(?: rs| inr)?|total value|price)$/.test(norm(x))?i:-1).filter(i=>i>=0)})).sort((a,b)=>b.cols.length-a.cols.length)[0];const cols=detected?.cols||[];
 const h=rows[detected?.index]||[];
 const point=h.findIndex(v=>/^(?:s no|ss no|sr no|sl no|point|point no|ref|serial no|item no)$/.test(norm(v)));
 const uom=h.findIndex(v=>/^(?:unit|units|uom|measure|unit of measure)$/.test(norm(v)));
 // Return exact cell reference positions for the independent reference pass.
 const referenceCols=[point,uom].filter(j=>j>=0);
 if(cols.length<2)return null;
 // Independently read numeric cells in a compact, enlarged, ruled-line-free image.
 const rowH=105,colW=410,rects=[],out=createCanvas(cols.length*colW,rows.length*rowH+10),ctx=out.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,out.width,out.height);
 for(let i=0;i<rows.length;i++){const rect=[];for(let j=0;j<cols.length;j++){const c=table.cells[i]?.[cols[j]],x=j*colW,y=i*rowH;rect.push([x,y,x+colW,y+rowH]);if(i<=detected.index||!c)continue;
   const [top,height]=textBand(c);if(height>c.width*1.4)continue;
   const scale=Math.min(2.2,(colW-30)/c.width,(rowH-18)/height),cw=c.width*scale,ch=height*scale;ctx.drawImage(c,0,top,c.width,height,x+(colW-cw)/2,y+(rowH-ch)/2,cw,ch);
 }rects.push(rect);}
 return {canvas:out,rects,cols,referenceCols,pointColumn:point,headerIndex:detected.index};
}

// For selectable PDFs, use actual text coordinates in the ruled grid instead of OCR.
export function textGrid(items,viewport,{xs,ys}){
 const rows=ys.slice(1).map(()=>xs.slice(1).map(()=>[]));
 for(const item of items){if(typeof item.str!=='string'||!item.str.trim())continue;
  const [,,,h,x,y]=item.transform;const [vx,vy]=viewport.convertToViewportPoint(x,y);const xx=vx+Math.abs(item.width||0)*viewport.scale/2,yy=vy-Math.abs(h||10)*viewport.scale/2;
  const r=ys.findIndex((b,i)=>i&&yy>=ys[i-1]&&yy<b)-1,col=xs.findIndex((b,i)=>i&&xx>=xs[i-1]&&xx<b)-1;
  if(r>=0&&col>=0)rows[r][col].push({text:item.str,x:vx,y:vy,size:Math.abs(h||10)*viewport.scale});
 }
 return rows.map(r=>r.map(tokens=>{const lines=[];for(const t of tokens){let line=lines.find(l=>Math.abs(l.y-t.y)<=Math.max(2,t.size*.35));if(!line){line={y:t.y,words:[]};lines.push(line);}line.words.push(t);}return lines.sort((a,b)=>a.y-b.y).map(l=>l.words.sort((a,b)=>a.x-b.x).map(t=>t.text).join(' ')).join(' ').trim();}));
}


// Re-read the top grid band independently; a small header often loses Unit/Qty
// captions in a dense multi-row montage. This preserves cell locations.
export function headerMontage(table,createCanvas){
 const count=Math.min(5,table.cells.length),widths=table.cells[0].map((_,j)=>Math.min(1100,Math.max(240,...table.cells.slice(0,count).map(r=>(r[j]?.width||0)*2+30))));
 const xs=[0];for(const w of widths)xs.push(xs.at(-1)+w);
 const height=220,canvas=createCanvas(xs.at(-1),count*height),ctx=canvas.getContext('2d'),rects=[];
 ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);
 for(let i=0;i<count;i++){const row=[];for(let j=0;j<widths.length;j++){const c=table.cells[i][j],l=xs[j],t=i*height;row.push([l,t,xs[j+1],t+height]);if(!c)continue;const scale=Math.min(3,(widths[j]-24)/c.width,(height-24)/c.height);ctx.drawImage(c,l+12,t+12,c.width*scale,c.height*scale);}rects.push(row);}
 return {canvas,rects};
}

// Compact independently enlarged point and unit cells. Numeric OCR cannot
// recover a damaged printed reference such as a sub-item (a)/(b).
export function referenceMontage(table,numbers,createCanvas){
 const cols=numbers.referenceCols;if(!cols?.length)return null;
 const w=310,h=112,canvas=createCanvas(w*cols.length,h*table.cells.length),ctx=canvas.getContext('2d'),rects=[];
 ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);
 for(let i=0;i<table.cells.length;i++){const row=[];for(let j=0;j<cols.length;j++){const c=table.cells[i][cols[j]],x=j*w,y=i*h;row.push([x,y,x+w,y+h]);if(!c||i<=numbers.headerIndex)continue;const [top,height]=textBand(c);const scale=Math.min(4,(w-24)/c.width,(h-20)/height),cw=c.width*scale,ch=height*scale;ctx.drawImage(c,0,top,c.width,height,x+(w-cw)/2,y+(h-ch)/2,cw,ch);}rects.push(row);}
 return {canvas,rects,cols};
}
