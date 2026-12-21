// Poppler grayscale raster. Reuse the packaged OCR engine's geometry and TSV mapping.
import {cellReader,expandCells,serialColumn} from '../../../ocr/cellReader.mjs';
import {gridBounds,tsvCells} from '../../../ocr/grid.mjs';

export function unrule(pgm) {
  const header=pgm.subarray(0,80).toString('ascii').match(/^P5\s+(\d+)\s+(\d+)\s+255\s/);
  if(!header)return null;
  const w=Number(header[1]),h=Number(header[2]),pixels=pgm.subarray(header[0].length);
  if(w*h!==pixels.length||w*h>5500000)return null;
  const rgba=new Uint8Array(w*h*4);
  for(let i=0;i<w*h;i++)rgba[4*i]=pixels[i];
  const bounds=gridBounds(rgba,w,h);
  if(!bounds)return null;
  const {xs,ys}=bounds;
  const gap=24, pad=5;
  const width=w+gap*xs.length,height=h+gap*ys.length;
  if(width*height>12000000)return null;
  const raster=Buffer.alloc(width*height,255);
  const copy=(l,t,r,b,dx,dy)=>{
    for(let y=t;y<b;y++)pixels.copy(raster,(y+dy)*width+l+dx,y*w+l,y*w+r);
  };
  copy(0,0,w,Math.max(0,ys[0]-pad),0,0);
  const rects=ys.slice(1).map((b,i)=>xs.slice(1).map((r,j)=>{
    const l=xs[j],t=ys[i],dx=gap*(j+1),dy=gap*(i+1);
    if(r-l>2*pad&&b-t>2*pad)copy(l+pad,t+pad,r-pad,b-pad,dx,dy);
    return [l+dx,t+dy,r+dx,b+dy];
  }));
  copy(0,Math.min(h,ys.at(-1)+pad),w,h,0,gap*ys.length);
  const image=Buffer.concat([Buffer.from('P5\n'+width+' '+height+'\n255\n'),raster]);
  function compact(zoom,rows){
    const pass=cellReader(bounds,(x,y)=>x>=0&&x<w&&y>=0&&y<h?pixels[y*w+x]:255,zoom,serialColumn(rows));
    if(!pass)return [];
    return [pass,pass.references].filter(Boolean).map(image=>({
      references:image===pass.references,
      image:Buffer.concat([Buffer.from('P5\n'+image.width+' '+image.height+'\n255\n'),image.data]),
      rows:tsv=>expandCells(tsvCells(tsv,image.rects),image.cols,xs.length-1)
    }));
  }
  return {image,rows:tsv=>tsvCells(tsv,rects),compact};
}
