// A second, independent neural OCR input. Keep grey levels, remove margins
// and align compact single-line fields without shrinking the whole table.
export function cellReader({xs,ys},pixel,zoom=2){
  const cols=xs.slice(1).map((x,i)=>i).filter(i=>xs[i+1]-xs[i] <= (xs.at(-1)-xs[0])*0.26);
  const cw=420,ch=84,width=cw*cols.length,height=ch*(ys.length-1);
  if(cols.length<3 || width*height>8000000)return null;
  const data=new Uint8Array(width*height).fill(255);
  const rects=ys.slice(1).map((bottom,i)=>cols.map((col,j)=>{
    const box=[j*cw,i*ch,(j+1)*cw,(i+1)*ch];
    const a=xs[col],b=xs[col+1];
    function border(at,start,stop,horizontal){
      let best=at,score=(stop-start)*.40;
      for(let k=Math.max(0,at-11);k<=at+11;k++){
        let weight=0;
        for(let v=start+2;v<stop-2;v++)if((horizontal?pixel(v,k):pixel(k,v))<160)weight++;
        if(weight>score){best=k;score=weight;}
      }
      return best;
    }
    const top=border(ys[i],a,b,true)+3,end=border(bottom,a,b,true)-3;
    const left=border(a,top,end,false)+3,right=border(b,top,end,false)-3;
    const bands=[];
    for(let y=top;y<end;y++){
      let ink=0;
      for(let x=left;x<right;x++)if(pixel(x,y)<150)ink++;
      if(ink<2)continue;
      if(!bands.length || y-bands.at(-1).end>4)bands.push({start:y,weight:0});
      const band=bands.at(-1);band.end=y;band.weight+=ink;
    }
    const [main,other]=bands.sort((a,b)=>b.weight-a.weight);
    if(!main||main.weight<20||other&&other.weight>main.weight*.22)return box;
    const y0=Math.max(top,main.start-2),y1=Math.min(end,main.end+3),h=y1-y0;
    if(h<6||h>50)return box;
    let l=right,r=left;
    for(let y=y0;y<y1;y++)for(let x=left;x<right;x++)if(pixel(x,y)<150){l=Math.min(l,x);r=Math.max(r,x+1);}
    if(r<=l)return box;
    // Suppress a tiny isolated mark before a numeral on the second pass only.
    if(zoom===2&&r-l>3*h){
      let ink=0;
      for(let x=l;x<Math.min(l+6,r);x++){
        let n=0;
        for(let y=y0;y<y1;y++)if(pixel(x,y)<150)n++;
        if(n===0&&ink>0&&ink<=3){
          while(x<r){
            let occupied=false;
            for(let y=y0;y<y1;y++)if(pixel(x,y)<150){occupied=true;break;}
            if(occupied)break;
            x++;
          }
          l=x;break;
        }
        ink+=n;
      }
    }
    const scale=Math.min(zoom,42/h,(cw-32)/(r-l));
    const dx=Math.round(box[0]+(cw-(r-l)*scale)/2),dy=Math.round(box[1]+(ch-h*scale)/2);
    for(let y=0;y<Math.floor(h*scale);y++)for(let x=0;x<Math.floor((r-l)*scale);x++)
      {
        const u=x/scale,v=y/scale,a=l+Math.floor(u),b=y0+Math.floor(v);
        const fx=u%1,fy=v%1;
        data[(dy+y)*width+dx+x]=Math.round(
          (1-fy)*((1-fx)*pixel(a,b)+fx*pixel(a+1,b))+
          fy*((1-fx)*pixel(a,b+1)+fx*pixel(a+1,b+1)));
      }
    return box;
  }));
  return {data,width,height,cols,rects};
}

// Always return the original row/column coordinates, including skipped cells.
export function expandCells(values,cols,width){
  return values.map(row=>{
    const cells=Array(width).fill('');
    cols.forEach((col,j)=>{cells[col]=row[j]||'';});
    return cells;
  });
}
