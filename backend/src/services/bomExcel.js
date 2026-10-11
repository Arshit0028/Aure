import mongoose from 'mongoose';
import XLSX from 'xlsx';
import { ensureBomNumber } from './bomNumbering.js';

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
    lines: (bom.components || []).map((c) => ({ sku: c.item?.sku, name: c.item?.name, uom: c.uom?.code || '', quantity: c.quantity, scrapPct: c.scrapPct || 0, critical: c.isCritical ? 'Y' : 'N', remarks: c.remarks || '' })),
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
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
  if (String(rows[0]?.[0] || '').trim() !== MARK) return null;
  const val = (label) => rows.slice(1, HEADER_ROW - 1).find((r) => String(r[0]).trim() === label)?.[1];
  const header = (rows[HEADER_ROW - 1] || []).map((h) => String(h).trim());
  const col = (label) => header.indexOf(label);
  const kind = String(val('Kind') || 'STANDARD').toUpperCase() === 'ORDER' ? 'ORDER' : 'STANDARD';
  const qtyCol = kind === 'ORDER' ? col('Required for this order') : col('Qty per unit');
  if (col('Item code') < 0 || qtyCol < 0) throw Object.assign(new Error('The BOM sheet\'s header row was moved or renamed. Export a fresh file and copy your changes into it.'), { status: 400, expose: true, code: 'BAD_TEMPLATE' });
  const lines = [];
  for (let i = HEADER_ROW; i < rows.length; i += 1) {
    const r = rows[i];
    const sku = String(r[col('Item code')] ?? '').trim();
    if (!sku) continue;
    lines.push({
      row: i + 1, sku: sku.toUpperCase(), name: String(r[col('Item name (for reading)')] ?? '').trim(),
      quantity: Number(r[qtyCol]), scrapPct: kind === 'STANDARD' ? Number(r[col('Scrap %')] || 0) : 0,
      critical: kind === 'STANDARD' ? /^y/i.test(String(r[col('Critical (Y/N)')] || '')) : false, remarks: String(r[col('Remarks')] ?? '').trim(),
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
  const items = await M('Item').find({ sku: { $in: skus } }).select('sku name uom').populate('uom', 'code').collation({ locale: 'en', strength: 2 }).lean();
  const bySku = new Map(items.map((i) => [String(i.sku).toUpperCase(), i]));
  const seen = new Set();
  return t.lines.map((l) => {
    const item = bySku.get(l.sku);
    const problems = [];
    if (!item) problems.push('item code not on the Item master');
    if (!(l.quantity > 0)) problems.push('quantity must be more than zero');
    if (item && seen.has(String(item._id))) problems.push('item listed twice');
    if (item) seen.add(String(item._id));
    const ok = !problems.length;
    return {
      row: l.row, rawSku: l.sku, rawName: l.name, match: item ? 'EXACT_CODE' : 'NONE', resolved: ok, problems,
      item: item ? { _id: item._id, sku: item.sku, name: item.name, uom: item.uom?.code || null } : null,
      quantity: l.quantity, scrapPct: l.scrapPct, isCritical: l.critical, remarks: l.remarks,
      requiredQty: t.kind === 'ORDER' ? l.quantity : null,
    };
  });
}

export { STD_COLUMNS, ORDER_COLUMNS };
export default { buildWorkbook, exportBom, exportWorkOrderBom, parseTemplate, resolveTemplate };
