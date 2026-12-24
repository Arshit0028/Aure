// Runs in a child process without network credentials. Page coordinates are
// fractions of the displayed (CropBox + Rotate) viewport, including for OCR.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument, OPS, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { textColumns } from './grid.mjs';

const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const bound = n => Math.max(0, Math.min(1, n));
let doc, prevColumns = null;

function visualRows(items, viewport, page) {
  const words = [];
  let vertical = 0;
  for (const item of items) {
    if (!item.str?.trim()) continue;
    const [a,b,c,d,x,y] = Util.transform(viewport.transform, item.transform);
    if (Math.abs(b) > Math.abs(a) || a < 0) vertical += item.str.length;
    words.push({ x,y,h:Math.hypot(c,d) || 10,w:item.width * viewport.scale,text:item.str });
  }
  const groups = [];
  for (const word of words.sort((a,b) => a.y-b.y)) {
    const last = groups.at(-1);
    if (last && word.y-last.y <= Math.max(1.5, Math.min(last.h,word.h)*0.32)) last.words.push(word);
    else groups.push({ y:word.y, h:word.h, words:[word] });
  }
  const lines = groups.map(({words}, i) => {
    let text = '', prev, left = Infinity, right = 0, top = Infinity, bottom = 0;
    for (const word of words.sort((a,b) => a.x-b.x)) {
      const {x,y,h,w} = word;
      left = Math.min(left,x); right = Math.max(right,x+w);
      top = Math.min(top,y-h); bottom = Math.max(bottom,y+0.25*h);
      const gap = prev ? x-prev.x-prev.w : 0;
      if (gap > h*0.85) text += '   ';
      else if (gap > h*0.12 && !text.endsWith(' ') && !word.text.startsWith(' ')) text += ' ';
      text += word.text;
      prev = word;
    }
    const bbox = [left/viewport.width,top/viewport.height,right/viewport.width,bottom/viewport.height].map(bound);
    return { page, line:i+1, text:text.trim(), bbox };
  });
  return {lines, vertical};
}

async function readPage({number,preview}) {
  const page = await doc.getPage(number);
  try {
    const view = page.getViewport({scale:1});
    if (!(view.width>0 && view.height>0 && Number.isFinite(view.width+view.height))) throw Error();
    if (!preview) {
      const [text,ops] = await Promise.all([page.getTextContent(),page.getOperatorList()]);
      const {lines,vertical} = visualRows(text.items,view,number);
      const body = lines.map(l => l.text).join('\n');
      const embedded = ops.fnArray.some((op,i) => {
        const args = ops.argsArray[i];
        return (op===OPS.paintImageXObject && args[1]*args[2]>180000) ||
          (op===OPS.paintInlineImageXObject && args[0]?.width*args[0]?.height>180000);
      });
      const table = /\b(?:quantity|qty|unit|uom|मात्रा)\b|मात्रा/i.test(body) && /amount|rate|price|राशि|दर/i.test(body);
      const hasCollapsedRow = lines.some(l => /\d[\d,.]*\s+(?:[A-Za-z]+\s+)?\d[\d,.]*\s+\d[\d,.]*/.test(l.text) && !/\d.*\s{2,}.*\d.*\s{2,}.*\d/.test(l.text));
      const lost = (table && !lines.some(l => /\d.*\s{2,}.*\d.*\s{2,}.*\d/.test(l.text)) && hasCollapsedRow) ||
        lines.filter(l => /\d[\d,.]* +\d[\d,.]* +\d[\d,.]*$/.test(l.text) && !/\s{2,}/.test(l.text)).length>=2;
      // A pre-base matra at a word boundary signals visual-order glyphs,
      // not Unicode reading order. Preserve the pixels instead of guessing.
      const invalidHindi = /(?:^|[\s:।(])[\u093a-\u094d]/u.test(body);
      const broken = invalidHindi || /[\uFFFD\u0000-\u0008\uE000-\uF8FF]/u.test(body) || !/[\p{L}\d]/u.test(body);
      if (!embedded && !lost && !broken && !vertical && body.trim().length>=5) {
        if (Buffer.byteLength(body)>256000 || lines.length>3000) return {error:'dense'};
        const gridRows = textColumns(text.items, view, Util, prevColumns);
        if (gridRows?.columns) prevColumns = gridRows.columns;
        return gridRows ? {lines, gridRows} : {lines};
      }
    }
    const edge = Math.max(view.width,view.height);
    const scale = preview==='vision' ? 2100/edge : preview ? 1650/edge : Math.min(200/72,4500/edge,Math.sqrt(12000000/(view.width*view.height)));
    const viewport = page.getViewport({scale});
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    try {
      await page.render({canvasContext:canvas.getContext('2d'),viewport,canvas,background:'white'}).promise;
      for (const quality of [90,75,58]) {
        const image = canvas.toBuffer('image/jpeg',quality);
        if (image.length<=3_500_000) return {image};
      }
      return {error:'large'};
    } finally { canvas.width=1; canvas.height=1; }
  } finally { page.cleanup(); }
}

process.on('message', async message => {
  try {
    if (message.open) {
      prevColumns = null;
      const task = getDocument({
        data:new Uint8Array(await readFile(process.argv[2])), password:message.password, verbosity:0,
        cMapUrl:join(root,'cmaps')+'/', cMapPacked:true, standardFontDataUrl:join(root,'standard_fonts')+'/',
        wasmUrl:join(root,'wasm')+'/', useSystemFonts:false, isEvalSupported:false, stopAtErrors:true,
        disableFontFace:true, maxImageSize:40000000
      });
      doc = await task.promise;
      process.send({total:doc.numPages});
    } else process.send(await readPage(message));
  } catch (e) {
    process.send({error:e.name==='PasswordException' ? 'password' : message.open ? 'corrupt' : 'read'});
  }
});
