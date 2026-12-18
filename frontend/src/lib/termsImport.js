// Read locally. Only the editable title and clauses are sent when the user saves.
export function wordBlocks(xml, Parser = globalThis.DOMParser) {
  if (/<!DOCTYPE/i.test(xml)) throw Error('Export this document as a standard Word .docx file.');
  const doc = new Parser().parseFromString(xml, 'application/xml');
  const body = doc.getElementsByTagNameNS('*','body')[0];
  if (!body || doc.getElementsByTagName('parsererror').length) throw Error('Unable to read this Word document.');
  const elements = node => Array.from(node.childNodes).filter(n => n.nodeType === 1);
  const content = node => {
    if (node.localName === 't') return node.textContent;
    if (node.localName === 'del') return '';
    if (['br','cr'].includes(node.localName)) return '\n';
    if (node.localName === 'tab') return ' ';
    return elements(node).map(content).join('');
  };
  const blocks = [];
  for (const node of elements(body)) {
    if (node.localName === 'p') {
      const text = content(node).trim();
      if (text) blocks.push({text, numbered: !!node.getElementsByTagNameNS('*','numPr').length});
    }
    if (node.localName === 'tbl') {
      const rows = elements(node).filter(n=>n.localName==='tr').map(tr=>
        elements(tr).filter(n=>n.localName==='tc').map(cell=>
          elements(cell).filter(n=>n.localName==='p').map(content).join(' ').trim()).join(' — '));
      if (rows.length) blocks.push({text:rows.join('\n'), table:true});
    }
  }
  return blocks;
}

export function parseTerms(blocks, name) {
  let title = name.replace(/\.[^.]+$/, '').trim();
  const clauses = [];
  const numbered = /^\s*(?:\d+[.)](?!\d)|\(\d+\))\s*/;
  const hasNumbers = blocks.some(b=>b.numbered || numbered.test(b.text));
  for (const [i,b] of blocks.entries()) {
    const text = b.text.trim();
    if (!text) continue;
    if (!i && /^(?:.*\s+)?terms\s*(?:&|and)\s*conditions\s*[:.-]?$/i.test(text)) {
      title = text;
      continue;
    }
    const prev = clauses.at(-1);
    if (b.table && prev) {
      prev.text = [prev.text,text].filter(Boolean).join('\n');
    } else if (b.numbered || numbered.test(text)) {
      const [first,...rest] = text.replace(numbered,'').split(/\r?\n/);
      if (first.length<=120 && (rest.length || !/[.!?]$/.test(first))) {
        clauses.push({heading:first.trim(),text:rest.join('\n').trim()});
      } else clauses.push({heading:'',text:text.replace(numbered,'')});
    } else if (prev && hasNumbers && !prev.text) {
      prev.text = [prev.text,text].filter(Boolean).join('\n');
    } else clauses.push({heading:'',text});
  }
  for (const c of clauses) {
    if (!c.text) { c.text=c.heading; c.heading=''; }
    if (c.text.length>2000) throw Error('A clause exceeds 2,000 characters. Split it into numbered clauses before importing.');
  }
  if (!clauses.length) throw Error('No terms found. Select a document containing editable text.');
  return {title:title.slice(0,120),clauses};
}

export async function readTerms(file, Parser=globalThis.DOMParser) {
  if (!file.size || file.size>5*1024*1024) throw Error('Choose a non-empty file up to 5 MB.');
  if (/\.txt$/i.test(file.name)) return parseTerms((await file.text()).split(/\r?\n/).map(text=>({text:text.trim()})).filter(b=>b.text),file.name);
  if (!/\.docx$/i.test(file.name)) throw Error('Choose a Word .docx or plain text .txt file.');
  const {unzipSync,strFromU8}=await import('fflate');
  let bytes;
  try {
    const parts=unzipSync(new Uint8Array(await file.arrayBuffer()),{filter:entry=>
      entry.name==='word/document.xml' && entry.originalSize<=8*1024*1024});
    bytes=parts['word/document.xml'];
  } catch { throw Error('Unable to read this file. Save an unprotected .docx and retry.'); }
  if(!bytes)throw Error('Missing or oversized Word document content. Export the terms as text and retry.');
  return parseTerms(wordBlocks(strFromU8(bytes),Parser),file.name);
}
