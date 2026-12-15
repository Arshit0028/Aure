import mongoose from 'mongoose';
import XLSX from 'xlsx';
import { ensureBomNumber } from './bomNumbering.js';
import { readRate, stockUnitKey } from './bomIngest.js';
import { quantityProblem } from './bomRequirement.js';

/**
 * BOM ⇄ Excel, round trip.
 *
 * Export writes the BOM in the ERP's own layout: a header (BOM number, version,
 * product, makes quantity, and for an order the work order and its quantity),
 * the component table, the routing, and an instructions sheet. Edit it — change
 * quantities, add or delete rows, fill in item codes — and import it back: the
 * importer recognises this layout exactly (no guessing at columns), matches
 * item codes to the Item master and reports any it cannot find. Any other Excel
 * still goes through the general matcher.
 */
const M = (n) => mongoose.models[n];
const MARK = 'AURE BOM';
const HEADER_ROW = 12; // 1-based row of the component table header
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const istNow = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().replace('T', ' ').slice(0, 16);

function sheetFrom(rows, widths) {
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = widths.map((w) => ({ wch: w }));
  return ws;
}
/** Pure: the workbook for a BOM (exported for tests). */
export function buildWorkbook({ head, columns, lines, routing }) {
  const wb = XLSX.utils.book_new();
  const top = [
    [MARK, 'v1', 'Edit the yellow columns, keep this layout, then import it back.'],
    ['BOM number', head.number || ''], ['Version', head.version ?? ''], ['Kind', head.kind], ['Product code', head.sku], ['Product', head.name],
    ['Makes quantity', head.makes ?? 1], ['Work order', head.workOrder || ''], ['Order quantity', head.orderQty ?? ''], ['Exported', `${istNow()} IST`], [],
    columns.map((c) => c.label),
  ];
  const body = lines.map((l, i) => columns.map((c) => (c.key === 'line' ? i + 1 : l[c.key] ?? '')));
  XLSX.utils.book_append_sheet(wb, sheetFrom([...top, ...body], columns.map((c) => c.width)), 'BOM');
  XLSX.utils.book_append_sheet(wb, sheetFrom([['Seq', 'Operation', 'Setup min', 'Run min per unit', 'Cost per hour'], ...routing.map((o) => [o.seq, o.name, o.setupMinutes || 0, o.runMinutesPerUnit || 0, o.costPerHour || 0])], [8, 36, 12, 16, 14]), 'Routing');
  XLSX.utils.book_append_sheet(wb, sheetFrom([
    ['How to use this file'],
    ['1. Change quantities, scrap % or remarks; add rows with an Item code from the Item master; delete rows you do not need.'],
    ['2. Do not rename the sheets or move the header rows. The item name is for reading only — the Item code decides the component.'],
    ['3. Import: Bills of material › Edit › Read from Excel (standard BOM), or the work order › Upload this order\'s BOM (one order).'],
    ['4. Importing never approves anything: the standard BOM is saved as a draft; an order BOM goes for approval and attaches to the work order once approved.'],
  ], [110]), 'Instructions');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

const STD_COLUMNS = [
  { key: 'line', label: 'Line', width: 6 }, { key: 'sku', label: 'Item code', width: 18 }, { key: 'name', label: 'Item name (for reading)', width: 42 }, { key: 'uom', label: 'UOM', width: 8 },
  { key: 'quantity', label: 'Qty per unit', width: 13 }, { key: 'scrapPct', label: 'Scrap %', width: 9 }, { key: 'critical', label: 'Critical (Y/N)', width: 13 }, { key: 'remarks', label: 'Remarks', width: 30 },
  { key: 'rate', label: 'Rate (₹)', width: 12 },
];
const ORDER_COLUMNS = [
  { key: 'line', label: 'Line', width: 6 }, { key: 'sku', label: 'Item code', width: 18 }, { key: 'name', label: 'Item name (for reading)', width: 42 }, { key: 'uom', label: 'UOM', width: 8 },
  { key: 'required', label: 'Required for this order', width: 22 }, { key: 'issued', label: 'Already issued (info)', width: 20 }, { key: 'remarks', label: 'Remarks', width: 30 },
];

export async function exportBom(bomId) {
  const bom = await M('Bom').findById(bomId).populate('item', 'sku name').populate('components.item', 'sku name').populate('components.uom', 'code').lean();
  if (!bom) throw Object.assign(new Error('BOM not found.'), { status: 404, expose: true });
  const { number } = await ensureBomNumber(bom);
  const buffer = buildWorkbook({
    head: { number, version: bom.version, kind: 'STANDARD', sku: bom.item?.sku, name: bom.item?.name, makes: bom.quantity || 1 },
    columns: STD_COLUMNS,
    lines: (bom.components || []).map((c) => ({ sku: c.item?.sku, name: c.item?.name, uom: c.uom?.code || '', quantity: c.quantity, scrapPct: c.scrapPct || 0, critical: c.isCritical ? 'Y' : 'N', remarks: c.remarks || '', rate: c.rate ?? '' })),
    routing: bom.operations || [],
  });
  return { buffer, filename: `${String(number).replace(/\//g, '-')}-v${bom.version}.xlsx` };
}

export async function exportWorkOrderBom(woId) {
  const wo = await M('WorkOrder').findById(woId).populate('item', 'sku name').populate('components.item', 'sku name').populate('components.uom', 'code').lean();
  if (!wo) throw Object.assign(new Error('Work order not found.'), { status: 404, expose: true });
  const bom = wo.bom ? await ensureBomNumber({ _id: wo.bom }) : null;
  const std = wo.bom ? await M('Bom').findById(wo.bom).select('operations version').lean() : null;
  const buffer = buildWorkbook({
    head: { number: bom?.number || '', version: std?.version ?? wo.bomVersion ?? '', kind: 'ORDER', sku: wo.item?.sku, name: wo.item?.name, workOrder: wo.number, orderQty: wo.quantity },
    columns: ORDER_COLUMNS,
    lines: (wo.components || []).map((c) => ({ sku: c.item?.sku, name: c.item?.name, uom: c.uom?.code || '', required: c.requiredQty, issued: r3(Number(c.issuedQty || 0) - Number(c.returnedQty || 0)) || '', remarks: '' })),
    routing: std?.operations || [],
  });
  return { buffer, filename: `${String(wo.number).replace(/\//g, '-')}-BOM.xlsx` };
}

/** Our own layout → lines, or null when the workbook is something else. */
export function parseTemplate(buffer) {
  let wb;
  try { wb = XLSX.read(buffer, { type: 'buffer' }); } catch { return null; }
  const ws = wb.Sheets.BOM;
  if (!ws) return null;
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true, blankrows: true });
  if (String(rows[0]?.[0] || '').trim() !== MARK) return null;
  /* The table's header row: row 12 as exported, but found by its labels (round 113), so a row or
     two inserted above it (a note, a revision line) does not break the import. */
  const isHeader = (r) => (r || []).some((h) => String(h).trim() === 'Item code') && (r || []).some((h) => ['Qty per unit', 'Required for this order'].includes(String(h).trim()));
  const hIdx = isHeader(rows[HEADER_ROW - 1]) ? HEADER_ROW - 1 : rows.slice(0, 40).findIndex(isHeader);
  const val = (label) => rows.slice(1, Math.max(hIdx, 1)).find((r) => String(r[0]).trim() === label)?.[1];
  const header = (rows[hIdx] || []).map((h) => String(h).trim());
  const col = (label) => header.indexOf(label);
  const kind = String(val('Kind') || 'STANDARD').toUpperCase() === 'ORDER' ? 'ORDER' : 'STANDARD';
  const qtyCol = kind === 'ORDER' ? col('Required for this order') : col('Qty per unit');
  if (hIdx < 0 || col('Item code') < 0 || qtyCol < 0) throw Object.assign(new Error('The BOM sheet\'s header row was moved or renamed. Export a fresh file and copy your changes into it.'), { status: 400, expose: true, code: 'BAD_TEMPLATE' });
  /* A quantity typed as text ("2.5", "1,250", "2.5 kg") is read as its number. */
  const num = (v) => (typeof v === 'number' ? v : Number((String(v ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/) || [NaN])[0]));
  const lines = [];
  for (let i = hIdx + 1; i < rows.length; i += 1) {
    const r = rows[i];
    const sku = String(r[col('Item code')] ?? '').trim();
    if (!sku && !String(r[col('Item name (for reading)')] ?? '').trim() && String(r[qtyCol] ?? '').trim() === '') continue;
    const rawRate = kind === 'STANDARD' && col('Rate (₹)') >= 0 ? r[col('Rate (₹)')] : '';
    const rate = readRate(rawRate);
    const invalidRate = String(rawRate ?? '').trim() !== '' && (rate === null || !/^\s*(?:₹\s*)?(?:\d+(?:,\d{3})*)(?:\.\d+)?\s*$/.test(String(rawRate)));
    lines.push({
      invalidRate,
      row: i + 1, sku: sku.toUpperCase(), rawUom: String(r[col('UOM')] ?? '').trim().toUpperCase(), name: String(r[col('Item name (for reading)')] ?? '').trim(),
      quantity: num(r[qtyCol]), scrapPct: kind === 'STANDARD' ? (num(r[col('Scrap %')]) || 0) : 0,
      critical: kind === 'STANDARD' ? /^y/i.test(String(r[col('Critical (Y/N)')] || '')) : false, remarks: String(r[col('Remarks')] ?? '').trim(),
      /* A file exported before the Rate column existed simply has none. */
      rate,
    });
  }
  const rws = wb.Sheets.Routing ? XLSX.utils.sheet_to_json(wb.Sheets.Routing, { header: 1, defval: '' }).slice(1).filter((r) => String(r[1] || '').trim()) : [];
  return {
    kind, number: String(val('BOM number') || ''), version: Number(val('Version')) || null, productSku: String(val('Product code') || '').toUpperCase(),
    workOrder: String(val('Work order') || ''), makes: Number(val('Makes quantity')) || 1, lines,
    routing: rws.map((r) => ({ seq: Number(r[0]) || 0, name: String(r[1]).trim(), setupMinutes: Number(r[2]) || 0, runMinutesPerUnit: Number(r[3]) || 0, costPerHour: Number(r[4]) || 0 })),
  };
}

/** Template lines → matched against the Item master (by code, case-insensitive). */
export async function resolveTemplate(t) {
  const skus = [...new Set(t.lines.map((l) => l.sku))];
  const items = await M('Item').find({ sku: { $in: skus }, isActive: { $ne: false }, deletedAt: null }).select('sku name uom standardCost').populate('uom', 'code decimals').collation({ locale: 'en', strength: 2 }).lean();
  const bySku = new Map(items.map((i) => [String(i.sku).toUpperCase(), i]));
  const seen = new Set();
  return t.lines.map((l) => {
    const item = bySku.get(l.sku);
    const problems = [];
    if (!item) problems.push('item code not on the Item master');
    if (!(l.quantity > 0) || !Number.isFinite(l.quantity)) problems.push('quantity must be more than zero');
    if (item && l.rawUom && stockUnitKey(l.rawUom) !== stockUnitKey(item.uom?.code)) problems.push('UOM must match the stock unit; convert quantity and rate explicitly first');
    if (l.invalidRate) problems.push('rate must be a non-negative number or blank');
    if (item && l.quantity > 0 && quantityProblem(l.quantity, item.uom)) problems.push('quantity precision does not match the stock unit; verify conversion');
    if (item && seen.has(String(item._id))) problems.push('item listed twice');
    if (item) seen.add(String(item._id));
    const ok = !problems.length;
    return {
      row: l.row, rawSku: l.sku, rawName: l.name, rawUom: stockUnitKey(l.rawUom), invalidRate: l.invalidRate, match: item ? 'EXACT_CODE' : 'NONE', resolved: ok, problems,
      item: item ? { _id: item._id, sku: item.sku, name: item.name, uom: item.uom?.code || null, decimals: item.uom?.decimals ?? 3, standardCost: item.standardCost ?? null } : null,
      quantity: l.quantity, scrapPct: l.scrapPct, isCritical: l.critical, remarks: l.remarks, rate: l.rate ?? null,
      requiredQty: t.kind === 'ORDER' ? l.quantity : null,
    };
  });
}

/*
 * The blank import format — the "Download format" button on every BOM import
 * screen. One flat sheet with the headers on row 1, which is what the general
 * importer (services/bomIngest.js) reads, so the same file works on the order
 * BOM upload, the work-order BOM panel and the standard BOM editor.
 */
export const FORMAT_HEADERS = ['Item code', 'Item name', 'Qty per unit', 'UOM', 'Scrap %', 'Remarks', 'Rate (₹)'];

/** Pure: the format workbook (exported for tests). `items` fills the reference sheet. */
export function buildFormatWorkbook({ product = null, workOrder = null, items = [] } = {}) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheetFrom([FORMAT_HEADERS], [18, 42, 13, 8, 9, 30, 12]), 'BOM');
  XLSX.utils.book_append_sheet(wb, sheetFrom([
    ['How to fill this format'],
    [product ? `Product: ${product.sku} — ${product.name}` : 'Product: the item this BOM makes'],
    ...(workOrder ? [[`Work order: ${workOrder.number} — quantity ${workOrder.quantity}`]] : []),
    [''],
    ['1. One row per material on the BOM sheet. Keep the header row exactly as it is, on row 1.'],
    ['2. Item code must be a code from the Item master (see the "Item codes" sheet). Item name is for reading only.'],
    ['3. Qty per unit is the quantity for ONE finished unit — the ERP multiplies it by the order / work-order quantity.'],
    ['4. Scrap % is optional (e.g. 2 for 2%). UOM and Remarks are optional. Rate is optional: the BOM\'s own price per unit, used to cost the BOM (empty = the item\'s rate).'],
    ['5. Upload it on the order\'s BOM upload, the work order\'s "Upload this order\'s BOM", or Bills of material › Read from Excel.'],
    ['6. Nothing is saved until you review the preview; an order BOM still goes for approval as before.'],
    [''],
    ['Example row:'],
    FORMAT_HEADERS,
    ['CRGO-0.27', 'CRGO steel 0.27 mm', 2.5, 'KG', 2, 'Core', 180],
  ], [110]), 'Instructions');
  XLSX.utils.book_append_sheet(wb, sheetFrom([
    ['Item code', 'Item name', 'UOM', 'Type'],
    ...items.map((i) => [i.sku, i.name, i.uom?.code || '', i.type || '']),
  ], [18, 48, 8, 16]), 'Item codes');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

export async function formatTemplate({ productId, workOrderId } = {}) {
  const valid = (id) => id && mongoose.isValidObjectId(String(id));
  const wo = valid(workOrderId) ? await M('WorkOrder').findById(workOrderId).select('number quantity item').populate('item', 'sku name').lean() : null;
  const product = wo?.item || (valid(productId) ? await M('Item').findById(productId).select('sku name').lean() : null);
  const items = await M('Item').find({ isActive: { $ne: false } }).select('sku name type uom').populate('uom', 'code').sort({ sku: 1 }).limit(5000).lean();
  const buffer = buildFormatWorkbook({ product, workOrder: wo, items: items.filter((i) => !product || String(i._id) !== String(product._id)) });
  const tag = wo?.number || product?.sku || 'BOM';
  return { buffer, filename: `${String(tag).replace(/[^A-Za-z0-9._-]+/g, '-')}-BOM-format.xlsx` };
}

export { STD_COLUMNS, ORDER_COLUMNS };
export default { buildWorkbook, exportBom, exportWorkOrderBom, parseTemplate, resolveTemplate, buildFormatWorkbook, formatTemplate };
