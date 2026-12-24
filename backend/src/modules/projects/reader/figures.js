// Fixed-point decimals, retaining the original spelling in the evidence.
const ascii = value => value.replace(/[०-९]/g,d=>String(d.charCodeAt(0)-0x966));
export function decimal(value) {
  const raw=ascii(value).trim().replace(/^(?:INR|Rs\.?|₹|रु\.?)\s*/i,'').replace(/\s*\/-\s*(?:only)?$/i,'').replace(/\s+only$/i,'').trim();
  const m=raw.match(/^(-?(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3}))(?:\.(\d+))?(?:\s*(lakh[s]?|lac[s]?|crore[s]?|cr\.?|लाख|करोड़|करोड़))?$/i);
  if (!m || raw.length>80) return null;
  const scale=m[3] ? /^(?:cr|कर)/i.test(m[3]) ? 7 : 5 : 0;
  const fraction=m[2] || '';
  return format(BigInt(m[1].replaceAll(',','')+fraction)*10n**BigInt(scale),fraction.length);
}
function format(number,places) {
  if (!places) return String(number);
  const digits=(number<0n?-number:number).toString().padStart(places+1,'0');
  return (number<0n?'-':'')+digits.slice(0,-places)+('.'+digits.slice(-places)).replace(/0+$/,'').replace(/\.$/,'');
}
const parts = s => [BigInt(s.replace('.','')),s.split('.')[1]?.length || 0];
export function multiply(a,b) {
  const [x,p]=parts(a), [y,q]=parts(b);
  return format(x*y,p+q);
}
export function add(a,b) {
  const [x,p]=parts(a), [y,q]=parts(b), n=Math.max(p,q);
  return format(x*10n**BigInt(n-p)+y*10n**BigInt(n-q),n);
}
export function normalizeDate(value) {
  const match = ascii(value).trim().match(/^(\d{1,2})[. /-]([a-zA-Z]+|\d{1,2})[. /-](\d{4})(.*)$/);
  if (!match) return null;
  const [,day,month,year,rest] = match;
  const months='january february march april may june july august september october november december'.split(' ');
  const m = Number(month) || months.findIndex(s=>s===month.toLowerCase() || s.slice(0,3)===month.toLowerCase())+1;
  const date = new Date(Date.UTC(+year,m-1,+day));
  if (date.getUTCMonth()!==m-1 || date.getUTCDate()!==+day || date.getUTCFullYear()!==+year) return null;
  return day.padStart(2,'0')+'-'+String(m).padStart(2,'0')+'-'+year+rest;
}
