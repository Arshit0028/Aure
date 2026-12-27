import { stockUnitKey } from './bomIngest.js';

const voltage = text => [...new Set(Array.from(String(text).matchAll(/\b(\d+(?:\.\d+)?)\s*kv\b/gi), m => Number(m[1])))];
export function panelWarning(line, item) {
  const title = voltage(line?.panel?.title);
  const requested = title.length ? title : voltage(line?.description);
  const actual = voltage(item?.name);
  if (requested.length === 1 && actual.length === 1 && requested[0] !== actual[0]) {
    return 'Verify product with Design — ' + requested[0] + ' kV ordered, ' + actual[0] + ' kV linked.';
  }
  return null;
}

const norm = s => String(s || '').toUpperCase().replace(/(\d)\s+(?=[A-Z])/g,'$1')
  .replace(/(\d)AMPS?\b/g,'$1A').replace(/\b(SP|DP|TP|FP)\b/g,x=>({SP:'1P',DP:'2P',TP:'3P',FP:'4P'})[x]);
function specs(name) {
  const text = norm(name);
  const tags = Array.from(text.matchAll(/(\d+(?:\.\d+)?)(KVAR|KA|MA|KV|V|A|P|HZ|KW)(?![A-Z])/g), m=>m[0]);
  const family = text.match(/\b(MCCB|MCB|ACB|RCCB|RCBO|VCB|SOCKET|CONTACTOR|CAPACITOR|RELAY|FUSE|CT|PT)\b/)?.[1];
  return { tags, family, brand: text.match(/\b(ABB|SIEMENS|SCHNEIDER|HAVELLS|L&K)\b/)?.[1] };
}
export function compatible(row, item) {
  if (!item || item.isProduct || item.isActive === false || item.deletedAt) return false;
  const unit = stockUnitKey(row.rawUom || row.unitCode || row.unit);
  if (unit && unit !== stockUnitKey(item.uom?.code || item.uom)) return false;
  const a = specs(row.rawName || row.description), b = specs(item.name);
  if (a.family && a.family !== b.family) return false;
  if (a.brand && b.brand && a.brand !== b.brand) return false;
  if (b.brand && row.make && !/reputed|any/i.test(row.make) && !norm(row.make).includes(b.brand)) return false;
  const source = norm(row.rawName || row.description);
  const target = norm(item.name);
  for (const pattern of [/\b(?:LSIG|LSI|LI)\b/, /\b[BCD]\s*CURVE\b/, /\b(?:AC|DC)\b/, /\bSS\s*\d{3}L?\b/]) {
    const token = source.match(pattern)?.[0];
    if (token && target.match(pattern)?.[0] !== token) return false;
  }
  const dimensions = text => text.replace(/\s/g,'').match(/\d+(?:\.\d+)?(?:[X×]\d+(?:\.\d+)?)+/)?.[0].replaceAll('×','X');
  if (dimensions(source) && dimensions(source) !== dimensions(target)) return false;
  return a.tags.every(t => b.tags.includes(t));
}
