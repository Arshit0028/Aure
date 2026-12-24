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

// Reconstruct columns on borderless digital PDFs (e.g. SAP / ERP / Excel-exported work orders)
// using visual token X-coordinates anchored to a single-line or 2-line table header row,
// with optional continuation-page fallback from the previous page's verified column layout.
export function textColumns(items, viewport = null, util = null, prevColumns = null) {
  const rows = [];
  for (const item of items || []) {
    if (typeof item?.str !== 'string' || !item.str.trim()) continue;
    let x, y, size, w;
    if (viewport && util) {
      const [,, c, d, vx, vy] = util.transform(viewport.transform, item.transform);
      x = vx; y = vy; size = Math.hypot(c, d) || 10; w = Math.abs(item.width || 0) * viewport.scale;
    } else {
      const [,,, h, tx, ty] = item.transform;
      x = tx; y = ty; size = Math.abs(h) || 10; w = Math.abs(item.width || 0);
    }
    let row = rows.find(r => Math.abs(r.y - y) <= Math.max(1.5, Math.min(size, r.size) * 0.35));
    if (!row) { row = { y, size, tokens: [] }; rows.push(row); }
    row.tokens.push({ x, right: x + w, size, text: item.str });
  }
  rows.sort((a, b) => viewport ? a.y - b.y : b.y - a.y);

  const visualRows = rows.map(r => {
    const tokens = r.tokens.sort((a, b) => a.x - b.x);
    const cells = [];
    for (const t of tokens) {
      const prev = cells.at(-1);
      if (prev && t.x - prev.right <= Math.max(4.5, t.size * 0.72)) {
        const gap = t.x - prev.right;
        if (gap > t.size * 0.12 && !prev.text.endsWith(' ') && !t.text.startsWith(' ')) prev.text += ' ';
        prev.text += t.text;
        prev.right = Math.max(prev.right, t.right);
      } else {
        cells.push({ left: t.x, right: t.right, text: t.text });
      }
    }
    return { y: r.y, size: r.size, cells: cells.map(c => ({ ...c, text: c.text.trim() })).filter(c => c.text) };
  }).filter(r => r.cells.length);

  const role = raw => {
    const n = raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (/^(?:s no|sr no|sl no|sno|slno|srno|point|point no|item no|item sl no|boq no|boq item no|boq sl no|ref|reference|serial|serial no|line no|pos|pos no)$/.test(n)) return 'point';
    if (/^(?:description|description of work|description of works|description of item|description of items|description of goods|description of material|description of service|description of services|particulars|particulars of work|particulars of item|particulars of items|sub head|sub head item of work|item description|work description|activity|scope of work|item|item name|material description|service description|goods description|item specification|specification)$/.test(n)) return 'description';
    if (/^(?:unit|units|uom|u o m|um|measure|unit of measure|unit of measurement|measurement unit|unit of qty)$/.test(n)) return 'uom';
    if (/^(?:qty|quantity|total qty|total quantity|estimated qty|estimated quantity|approx qty|approximate quantity|order qty|ordered qty|ordered quantity|po qty|boq qty|boq quantity|tender qty|tender quantity|req qty|required qty|required quantity|net qty|count)$/.test(n)) return 'quantity';
    if (/^(?:(?:basic|quoted|awarded|contract|supply|erection|ex works|unit|l1|final) )?(?:rate|rates|price)(?: per unit)?(?: in)?(?: rs| inr)?(?: each)?$/.test(n)) return 'rate';
    if (/^(?:(?:total|basic|total basic|taxable|extended|net|line|quoted|order|item) )?(?:amount|value|price|total|cost)(?: in)?(?: rs| inr)?(?: excl(?:uding)? gst)?$/.test(n)) return 'amount';
    return null;
  };

  const isHeaderCells = cells => {
    if (cells.length < 4 || cells.length > 16) return false;
    const matched = new Set(cells.map(c => role(c.text)).filter(Boolean));
    return matched.size >= 3 && (matched.has('description') || matched.size >= 4);
  };

  const mergeHeaderPair = (r1, r2) => {
    const dy = Math.abs(r2.y - r1.y);
    if (dy > Math.max(24, Math.max(r1.size, r2.size) * 2.6)) return null;
    if (r1.cells.length > 16 || r2.cells.length > 16 || r1.cells.length + r2.cells.length < 4) return null;
    const clusters = r1.cells.map(c => ({ left: c.left, right: c.right, text: c.text }));
    for (const c of r2.cells) {
      let bestIdx = -1, bestScore = Infinity;
      for (let j = 0; j < clusters.length; j++) {
        const cl = clusters[j];
        const overlap = Math.min(cl.right, c.right) - Math.max(cl.left, c.left);
        const dist = overlap >= -4 ? -overlap : Math.abs(((cl.left + cl.right) / 2) - ((c.left + c.right) / 2));
        if (overlap >= -4 || dist <= 26) {
          const prevRight = j > 0 ? clusters[j - 1].right : -Infinity;
          const nextLeft = j + 1 < clusters.length ? clusters[j + 1].left : Infinity;
          if (c.left >= prevRight - 2 && c.right <= nextLeft + 2 && dist < bestScore) {
            bestScore = dist; bestIdx = j;
          }
        }
      }
      if (bestIdx >= 0) {
        const cl = clusters[bestIdx];
        cl.left = Math.min(cl.left, c.left);
        cl.right = Math.max(cl.right, c.right);
        cl.text = (cl.text + ' ' + c.text).trim();
      } else {
        clusters.push({ left: c.left, right: c.right, text: c.text });
        clusters.sort((a, b) => a.left - b.left);
      }
    }
    return isHeaderCells(clusters) ? clusters : null;
  };

  const roleCount = cells => new Set(cells.map(c => role(c.text)).filter(Boolean)).size;
  let headerIndex = visualRows.findIndex(r => isHeaderCells(r.cells));
  let headerSpan = 1;
  let header = headerIndex >= 0 ? visualRows[headerIndex].cells : null;

  if (headerIndex > 0) {
    const mergedPrev = mergeHeaderPair(visualRows[headerIndex - 1], visualRows[headerIndex]);
    if (mergedPrev && roleCount(mergedPrev) > roleCount(header)) {
      headerIndex -= 1;
      headerSpan = 2;
      header = mergedPrev;
    }
  }
  if (headerIndex >= 0 && headerSpan === 1 && headerIndex + 1 < visualRows.length) {
    const mergedNext = mergeHeaderPair(visualRows[headerIndex], visualRows[headerIndex + 1]);
    if (mergedNext && roleCount(mergedNext) > roleCount(header)) {
      headerSpan = 2;
      header = mergedNext;
    }
  }
  if (headerIndex < 0) {
    for (let i = 0; i < visualRows.length - 1; i++) {
      const merged = mergeHeaderPair(visualRows[i], visualRows[i + 1]);
      if (merged) {
        headerIndex = i;
        headerSpan = 2;
        header = merged;
        break;
      }
    }
  }

  const projectRows = (cols, startAt, mergedHeaderRow = null, span = 0) => {
    const { width, L, sep, descCol } = cols;
    const colAt = x => {
      let j = 0;
      while (j < sep.length && x >= sep[j]) j++;
      return j;
    };
    const out = [];
    for (let i = 0; i < visualRows.length; i++) {
      const cells = visualRows[i].cells;
      if (mergedHeaderRow && i < startAt) {
        out.push(cells.map(c => c.text));
        continue;
      }
      if (mergedHeaderRow && i === startAt) {
        out.push(mergedHeaderRow.map(c => c.text));
        i += span - 1;
        continue;
      }
      if (cells.length === 1) {
        const c = cells[0];
        const firstCol = colAt(c.left + 2);
        const lastCol = colAt(Math.max(c.left + 2, c.right - 2));
        // A full-width spanning banner, horizontal rule, footer, or T&C prose paragraph stays single-cell.
        if (lastCol - firstCol >= 2) {
          out.push([c.text]);
          continue;
        }
      }
      const row = Array(width).fill('');
      for (const c of cells) {
        let j;
        if (descCol >= 0 && Math.abs(c.left - L[descCol]) <= 14 && (descCol === width - 1 || c.right <= L[descCol + 1] - 4)) {
          j = descCol;
        } else {
          j = colAt((c.left + c.right) / 2);
        }
        row[j] = row[j] ? row[j] + ' ' + c.text : c.text;
      }
      out.push(row);
    }
    Object.defineProperty(out, 'columns', { value: cols, enumerable: false });
    return out;
  };

  if (headerIndex < 0) {
    if (!prevColumns || prevColumns.width < 4) return null;
    const candidate = projectRows(prevColumns, 0);
    const numCell = s => /\d/.test(s) && /^[₹RsINR.,\d\s/-]+$/i.test(s.trim());
    const dataRows = candidate.filter(r =>
      r.length === prevColumns.width &&
      r.filter(Boolean).length >= 4 &&
      prevColumns.numericCols.filter(j => numCell(r[j] || '')).length >= 2
    );
    return dataRows.length >= 2 ? candidate : null;
  }

  const width = header.length;
  const L = header.map(c => c.left);
  const R = header.map(c => c.right);
  const descCol = header.findIndex(c => role(c.text) === 'description');
  const numericCols = header.map((c, j) => ['quantity', 'rate', 'amount'].includes(role(c.text)) ? j : -1).filter(j => j >= 0);

  // Expand column envelopes from matching full-width data rows below the header.
  for (let i = headerIndex + headerSpan; i < visualRows.length; i++) {
    const cells = visualRows[i].cells;
    if (cells.length !== width) continue;
    const nextL = L.map((v, j) => Math.min(v, cells[j].left));
    const nextR = R.map((v, j) => Math.max(v, cells[j].right));
    if (nextR.slice(0, -1).every((r, j) => r + 4 < nextL[j + 1])) {
      for (let j = 0; j < width; j++) { L[j] = nextL[j]; R[j] = nextR[j]; }
    }
  }

  // Compute non-overlapping separators; allow left-aligned description column to expand toward the next column.
  const sep = [];
  for (let j = 0; j < width - 1; j++) {
    if (j === descCol && L[j + 1] - R[j] > 30) {
      sep.push(L[j + 1] - Math.min(18, (L[j + 1] - R[j]) * 0.25));
    } else {
      sep.push((R[j] + L[j + 1]) / 2);
    }
  }

  return projectRows({ width, L, R, sep, descCol, numericCols }, headerIndex, header, headerSpan);
}
