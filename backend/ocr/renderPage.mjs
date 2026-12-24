// Render one bounded page in a credential-free process. Only JPEG bytes go to stdout.
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const root=dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const input=await fs.readFile(process.argv[2]);
const index=Number(process.argv[3]);
if(input.length>32*1024*1024 || !Number.isInteger(index) || index<1 || index>24) throw Error('Invalid page');
const task=getDocument({verbosity:0,data:new Uint8Array(input),cMapUrl:join(root,'cmaps')+'/',cMapPacked:true,
  standardFontDataUrl:join(root,'standard_fonts')+'/',useSystemFonts:false,isEvalSupported:false,
  stopAtErrors:true,maxImageSize:40000000,disableFontFace:true});
try {
  const doc=await task.promise;
  if(doc.numPages>24) throw Error('Page limit');
  const page=await doc.getPage(index);
  const view=page.getViewport({scale:1});
  const viewport=page.getViewport({scale:2100/Math.max(view.width,view.height)});
  const canvas=createCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height));
  await page.render({canvasContext:canvas.getContext('2d'),viewport,canvas}).promise;
  process.stdout.write(canvas.toBuffer('image/jpeg',92));
} finally { await task.destroy(); }
