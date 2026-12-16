import crypto from 'node:crypto';
const fail = message => { throw Object.assign(new Error(message), { status: 400, statusCode: 400, expose: true, code: 'CIVIL_BOQ_INVALID' }); };
export const HEADERS = ['Product Code', 'Item Description', 'Qty', 'Unit', 'Rate each', 'Amount', 'GST %'];
export const MATERIAL_HEADERS = ['Work Product Code', 'Material Code', 'Qty per work unit', 'Unit', 'Source Reference'];
const cents = n => Math.round(n * 100);
const scaled = (n, precision) => BigInt(n.toFixed(precision).replace('.', ''));
const multiplyCents = (qty, rate) => Number((scaled(qty,6)*scaled(rate,10)+50000000000000n)/100000000000000n);
const exact = (n, precision) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1e12 && Math.abs(n - Number(n.toFixed(precision))) <= 1e-10;
export const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Strict rectangular schedule only, never interpret civil work as inventory components.
export function parseCivilRows(grid) {
  if (!Array.isArray(grid) || grid.length < 2 || grid.length > 501 || HEADERS.some((h, i) => String(grid[0]?.[i] ?? '').trim() !== h) || grid[0].slice(7).some(v => v != null && v !== '')) fail('Use the Order Punch sheet with the seven required headers and at most 500 lines.');
  const rows = [], seen = new Set();
  for (let i = 1; i < grid.length; i++) {
    const r = grid[i]; if (!r?.some(v => v != null && v !== '')) continue;
    const [rawCode, description, quantity, unit, rate, amount, gst] = r;
    const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    const uom = typeof unit === 'string' ? unit.trim().toUpperCase() : '';
    if (!code || code.length > 100 || seen.has(code)) fail(`Row ${i + 1}: missing, duplicate or invalid product code.`);
    if (typeof description !== 'string' || !description.trim() || description.length > 300 || !uom || uom.length > 20 || r.slice(7).some(v => v != null && v !== '')) fail(`Row ${i + 1}: invalid description, UOM or extra data.`);
    if (!exact(quantity, 6) || quantity <= 0 || !exact(rate, 10) || rate < 0 || !exact(amount, 2) || amount < 0 || !exact(gst, 2) || gst < 0 || gst > 100 || quantity * rate > 1e12) fail(`Row ${i + 1}: invalid numeric quantity, rate, amount or GST.`);
    if (multiplyCents(quantity,rate) !== cents(amount) || cents(quantity * rate) !== cents(amount)) fail(`Row ${i + 1}: quantity × rate does not equal contractual amount to the paise. Use the reconciled rate.`);
    seen.add(code); rows.push({ row: i + 1, code, description: description.trim(), quantity, uom, rate, amount, gst });
  }
  if (!rows.length) fail('No priced work items found.');
  return rows;
}
/** Largest remainder in paise: each GST-rate group matches the contract-level rounded tax. */
export function allocateCivilTax(lines) {
  const groups = new Map();
  for (const [i, line] of lines.entries()) {
    const net = cents(line.net), taxRate = Number(line.taxRate);
    if (!Number.isSafeInteger(net) || net < 0 || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) fail('Invalid civil taxable amount or GST.');
    const raw = BigInt(net) * scaled(taxRate,2);
    const group = groups.get(taxRate) || []; group.push({ i, net, remainder:Number(raw%10000n), floor: Number(raw/10000n) }); groups.set(taxRate, group);
  }
  const result = Array(lines.length).fill(0);
  for (const [rate, entries] of groups) {
    const target = Number((entries.reduce((n,e)=>n+BigInt(e.net),0n)*scaled(rate,2)+5000n)/10000n);
    let left = target - entries.reduce((n, e) => n + e.floor, 0);
    entries.sort((a, b) => b.remainder - a.remainder || a.i - b.i);
    if (left < 0 || left > entries.length) fail('Civil tax allocation cannot reconcile.');
    for (const e of entries) result[e.i] = (e.floor + (left-- > 0 ? 1 : 0)) / 100;
  }
  return result;
}
export function civilSummary(rows) {
  const subtotal = rows.reduce((n, r) => n + cents(r.amount), 0);
  const tax = allocateCivilTax(rows.map(r => ({ net: r.amount, taxRate: r.gst }))).reduce((n, t) => n + cents(t), 0);
  if (!Number.isSafeInteger(subtotal + tax)) fail('Contract amount outside supported precision.');
  return { lineCount: rows.length, subtotal: subtotal / 100, tax: tax / 100, total: (subtotal + tax) / 100 };
}
export function verifyContract(summary, declared) {
  for (const k of ['subtotal', 'tax', 'total']) if (!exact(declared?.[k], 2) || cents(declared[k]) !== cents(summary[k])) fail(`Contract ${k} differs from workbook calculation. No order was created.`);
}

/** Stable National-only alternative code. Never rename or adopt the occupied SKU. */
export function civilWorkSku(code) {
  return `NILS002-CIV-${hash(code).slice(0,16).toUpperCase()}-${code.replace(/[^A-Z0-9-]/g,'-').slice(0,65)}`;
}

/** Only explicitly supplied per-unit material quantities are a takeoff. A priced work
 * schedule, mix proportion or free-text material specification is never a quantity. */
export function parseCivilMaterialRows(grid, workRows) {
  if (!grid) return [];
  if (!Array.isArray(grid) || !grid.length || grid.length>1501 || MATERIAL_HEADERS.some((h,i)=>String(grid[0]?.[i]??'').trim()!==h) || grid[0].slice(5).some(v=>v!=null&&v!=='')) fail('Use Material BOM with the five required headers and at most 1500 material lines.');
  const work=new Map(workRows.map(r=>[r.code,r])), seen=new Set(), out=[];
  for(let i=1;i<grid.length;i++){
    const r=grid[i]; if(!r?.some(v=>v!=null&&v!==''))continue;
    const [rawWork,rawMaterial,qty,rawUnit,source]=r;
    const code=typeof rawWork==='string'?rawWork.trim().toUpperCase():'';
    const material=typeof rawMaterial==='string'?rawMaterial.trim().toUpperCase():'';
    const uom=typeof rawUnit==='string'?rawUnit.trim().toUpperCase():'';
    const key=JSON.stringify([code,material]);
    if(!work.has(code)||!material||material.length>100||!uom||uom.length>20||seen.has(key)||!exact(qty,6)||qty<=0||typeof source!=='string'||!source.trim()||source.length>300||r.slice(5).some(v=>v!=null&&v!==''))fail(`Material BOM row ${i+1}: invalid or duplicate work/material code, quantity, unit or source reference.`);
    const total=qty*work.get(code).quantity;
    if(!Number.isFinite(total)||total>1e12)fail(`Material BOM row ${i+1}: total quantity outside supported range.`);
    seen.add(key);out.push({row:i+1,code,material,quantityPerUnit:qty,uom,sourceReference:source.trim(),totalQuantity:Number(total.toFixed(12))});
  }
  return out;
}

