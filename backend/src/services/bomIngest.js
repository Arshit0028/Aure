import XLSX from "xlsx";
import mongoose from "mongoose";
import { Item, Uom, Bom, WorkOrder } from "../models/index.js";
import { availableQtyMany } from "./stockService.js";
import { nextNumber } from "./numberSeries.js";
import { recordAudit } from "./audit.js";
import { round2 } from "../utils/totals.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";
import { explodeBom, q6 } from "./bomRequirement.js";

/**
 * Reads a bill of materials out of a spreadsheet and resolves it against the
 * Store Master.
 *
 * The existing importer on `/production/boms/:id/import` wants a column called
 * exactly `sku`, matches it exactly, and writes the result straight into the
 * BOM. That is fine for a file this system exported. It is useless for the file
 * a customer or a design engineer actually sends, where the column is called
 * "Part No." or "Material Code", the codes have stray spaces, and three rows
 * name an item that is not on the master at all.
 *
 * So this service does three things differently:
 *
 *   It finds the columns rather than demanding them. Headers are matched on a
 *   set of aliases and normalised, so "Part No", "part_no" and "PART NO." are
 *   the same column.
 *
 *   It never invents an item. The Store Master is the authority on what this
 *   plant stocks; a BOM row that does not resolve is reported as unmatched with
 *   candidates, for a human to decide. Auto-creating items from a supplier's
 *   spreadsheet is how a master ends up with four spellings of the same bearing.
 *
 *   It previews before it commits. Nothing is written until somebody has seen
 *   the match quality and the resulting shortage. An import that silently drops
 *   the rows it could not read is worse than one that refuses.
 */

/* -------------------------------------------------------------------------- *
 * Column detection
 * -------------------------------------------------------------------------- */

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

/** Aliases seen in real files, in rough order of how often they turn up. */
const COLUMNS = {
  sku: [
    "sku",
    "itemcode",
    "code",
    "partno",
    "partnumber",
    "materialcode",
    "material",
    "itemno",
    "partcode",
    "catalogno",
  ],
  name: [
    "description",
    "itemname",
    "name",
    "particulars",
    "item",
    "materialdescription",
    "desc",
  ],
  quantity: [
    "quantity",
    "qty",
    "reqdqty",
    "requiredqty",
    "nos",
    "no",
    "qtyper",
    "qtyperunit",
    "usage",
  ],
  uom: ["uom", "unit", "units", "unitofmeasure", "measure"],
  scrapPct: ["scrap", "scrappct", "scrapper", "wastage", "wastagepct"],
  remarks: ["remarks", "remark", "note", "notes", "comment"],
  /* The BOM's own price per unit — last, so every other column is claimed first. "Total …"
     and "Amount" headers are line values, not rates, and are never taken. */
  rate: ["rate", "unitrate", "rateperunit", "productionstdcost", "stdcost", "standardcost", "unitcost", "unitprice", "price"],
};

/** A line value ("Total", "Amount") is not a rate, however its header is worded. */
const NOT_A_RATE = /^(total|amount|value|linevalue)/;

/** "1,450.00", "₹ 85", 85 → a rate; empty, text or negative → null (the item's rate is used). */
export function readRate(v) {
  if (v === "" || v == null) return null;
  const s = String(v).replace(/[^0-9.\-]/g, "");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 10000) / 10000 : null;
}

/**
 * Maps the sheet's headers onto our fields.
 *
 * Longest alias wins on ties, so a sheet with both "item" and "item code" binds
 * the code to `sku` rather than to `name` — the shorter, vaguer header loses.
 */
function detectColumns(headers) {
  const map = {};
  const used = new Set();

  for (const [field, aliases] of Object.entries(COLUMNS)) {
    let best = null;
    for (const header of headers) {
      if (used.has(header)) continue;
      const h = norm(header);
      if (field === "rate" && NOT_A_RATE.test(h)) continue;
      /* "S.No", "Sr. No.", "Sl No" contain "no" — a row number, never the quantity (round 113). */
      if (field === "quantity" && SERIAL.test(h)) continue;
      const alias =
        aliases.find((a) => h === a) || aliases.find((a) => (field !== "sku" || ["itemcode","materialcode","partnumber","partno","catalogno","partcode"].includes(a)) && h.includes(a) && !(field === "sku" && /description|name/.test(h)));
      if (!alias) continue;
      const score = (h === alias ? 100 : 50) + alias.length;
      if (!best || score > best.score) best = { header, score };
    }
    if (best) {
      map[field] = best.header;
      used.add(best.header);
    }
  }
  // Many engineering workbooks have Item Name (family) plus Description
  // (dimensions/specification). Neither is an item code; retain both.
  const itemName=headers.find(h=>['itemname','materialname','partname'].includes(norm(h)));
  const description=headers.find(h=>['description','materialdescription','specification','specifications','size'].includes(norm(h)));
  if(itemName&&description&&itemName!==description&&!used.has(itemName)&&map.name===description){map.name=itemName;map.name2=description;}
  else if(itemName&&description&&itemName!==description&&map.name===itemName&&!used.has(description))map.name2=description;
  return map;
}

/** A serial-number header ("S.No", "Sr No", "Sl. No.", "Serial No"). */
const SERIAL = /^(s|sr|sl|serial|sno)(no|number|num)?$|^(srno|slno|sno|serialno|serialnumber)$/;
/* Header labels are short; a cell of prose is not a header (as in services/stockIngest.js). */
const HEADER_CELL_MAX = 48;
const HEADER_SCAN_ROWS = 30;

/**
 * Finds the BOM table on one sheet (round 113): the header row is the row within the first 30
 * that names an item column and a quantity column and binds the most fields — so a sheet that
 * opens with the company name, "BILL OF MATERIALS", the product and the date still reads.
 * It used to take row 1 as the header, and such a sheet failed with "Could not find an item column".
 */
// Engineering's costed transformer layout: separate category/description, repeated
// serials, optional zero-quantity entries, a material subtotal followed by cost
// heads and a legacy item-code reference list. Never import the trailing list.
export function inspectCostedBomSheet(ws) {
  if (!ws?.['!ref']) return null;
  const first = XLSX.utils.decode_range(ws['!ref']).s.r;
  const cells = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true, blankrows: true });
  const at = cells.slice(0, HEADER_SCAN_ROWS).findIndex(row => {
    const h = row.map(norm);
    return ['itemname','description','qty','unit','productionstdcost','totalproductionstdcost'].every(x => h.includes(x));
  });
  if (at < 0) return null;
  const h = cells[at].map(norm);
  const pos = key => h.indexOf(key);
  const columns = { sku: 'Item code', name: 'Description', quantity: 'Qty', uom: 'UOM', rate: 'Production Std Cost', remarks: 'Remarks' };
  const rows = [], skipped = [];
  const productRow = cells.slice(0, at).find(row => norm(row[0]) === 'productcode');
  const productSku = String(productRow?.[1] || '').trim().toUpperCase();
  const sourceTitle = cells.slice(0,at).flat().map(v=>String(v||'').trim()).filter(v=>/transformer|\bkva\b|copper wound|aluminium wound|aluminum wound/i.test(v)).join(' · ').slice(0,250);
  const aliases = { KGS: 'KG', KG: 'KG', NOS: 'NOS', PCS: 'PCS', LTR: 'LTR', ROLL: 'ROLL', PCK: 'PKT', PKT: 'PKT', SET: 'SET', MTR: 'MTR', GRAMS: 'G' };
  const value = (r, k) => r[pos(k)] ?? '';
  for (let i = at + 1; i < cells.length; i++) {
    const r = cells[i];
    const item = String(value(r,'itemname')).trim(), description = String(value(r,'description')).trim();
    const q = value(r,'qty'), unit = String(value(r,'unit')).trim();
    const rate = value(r,'productionstdcost'), amount = value(r,'totalproductionstdcost');
    const row = first + i + 1;
    // The first non-component monetary subtotal ends the material list (even
    // when the source's subtotal label is blank, as in 800 kVA).
    if (!item && !description && typeof amount === 'number') break;
    if (!item && !description) continue;
    if (q === 0 || String(q).trim() === '0') {
      skipped.push({ row, text: [item,description].filter(Boolean).join(' — '), reason: 'zero-quantity source component' });
      continue;
    }
    const sku = String(value(r,'itemcode')).trim();
    const name = [item,description].filter(Boolean).join(' — ');
    const sourceUnit = unit.toUpperCase().replace(/\.$/,'');
    const uom = aliases[sourceUnit] || sourceUnit;
    const invalidRate = typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0;
    const invalidAmount = typeof q === 'number' && typeof rate === 'number' && typeof amount === 'number' && Math.abs(q*rate-amount) > .011;
    // No guessed SKU for a dimensional specification; operator must fill code
    // in the source or use the mapped ERP workbook. Missing qty remains a row.
    rows.push({ __row: row, __costedSource: true, __invalidRate: invalidRate, __invalidAmount: invalidAmount, 'Item code': sku, Description: name, Qty: q, UOM: uom, 'Production Std Cost': rate, Remarks: 'Source row '+row, __raw: { Qty:q, 'Production Std Cost':rate } });
  }
  return { suitable: rows.length > 0, headerRow: first + at + 1, headers: Object.values(columns), columns, fields: 20, rows, skipped, costedSource: true, productSku, sourceTitle };
}

export function inspectBomSheet(ws) {
  if (!ws?.["!ref"]) return { suitable: false, rows: [] };
  const costed = inspectCostedBomSheet(ws);
  if (costed) return costed;
  const first = XLSX.utils.decode_range(ws["!ref"]).s.r;
  const text = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: false, blankrows: true });
  const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: true, blankrows: true });
  let best = null;
  for (let i = 0; i < Math.min(text.length, HEADER_SCAN_ROWS); i += 1) {
    const cells = (text[i] || []).map((c) => String(c ?? "").replace(/\s+/g, " ").trim());
    const seen = new Map();
    const headers = cells.map((c, j) => {
      const base = c && c.length <= HEADER_CELL_MAX ? c : `Column ${XLSX.utils.encode_col(j)}`;
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      return n > 1 ? `${base} (${n})` : base;
    });
    const labels = headers.filter((h, j) => cells[j] && cells[j].length <= HEADER_CELL_MAX);
    if (labels.length < 2) continue;
    const columns = detectColumns(labels);
    if (!(columns.sku || columns.name) || !columns.quantity) continue;
    const fields = Object.keys(columns).length;
    if (!best || fields > best.fields) best = { index: i, headers, columns, fields };
  }
  if (!best) return { suitable: false, rows: [] };
  const rows = [];
  for (let i = best.index + 1; i < text.length; i += 1) {
    const cells = text[i] || [];
    if (!cells.some((c) => String(c ?? "").trim() !== "")) continue;
    const row = { __row: first + i + 1, __raw: {} };
    best.headers.forEach((h, j) => {
      row[h] = cells[j] ?? "";
      row.__raw[h] = raw[i]?.[j] ?? "";
    });
    rows.push(row);
  }
  return { suitable: rows.length > 0, headerRow: first + best.index + 1, headers: best.headers, columns: best.columns, fields: best.fields, rows };
}

/**
 * Reads the BOM table out of a workbook plus the detected column map. Without a sheet named, the
 * sheet whose table binds the most fields is used (more rows breaks a tie) — not simply the first,
 * which on a real file is often a cover or instructions sheet.
 */
// Read a bounded sample for unfamiliar layouts. Nothing is written to the Item Master.
export function inspectBomLayout(buffer, sheet) {
  let wb;
  try { wb=XLSX.read(buffer,{type:'buffer',cellDates:true}); }
  catch { throw badRequest('That file is not a readable Excel or CSV workbook.'); }
  const chosen=sheet || wb.SheetNames[0];
  const ws=wb.Sheets[chosen];
  if(!ws?.['!ref']) throw badRequest('Select a nonempty worksheet.');
  const range=XLSX.utils.decode_range(ws['!ref']);
  const columns=Array.from({length:Math.min(range.e.c+1,100)},(_,i)=>XLSX.utils.encode_col(i));
  const sample=[];
  for(let row=range.s.r; row<=Math.min(range.e.r,range.s.r+29); row++){
    sample.push({row:row+1,cells:columns.map(c=>String(ws[c+(row+1)]?.w ?? ws[c+(row+1)]?.v ?? '').slice(0,160))});
  }
  const detected=inspectBomSheet(ws);
  let suggested=null;
  if(detected.suitable){
    const header=sample.find(r=>r.row===detected.headerRow);
    if(header){
      const labels=header.cells;
      const map=detectColumns(labels.filter(Boolean));
      const fields=Object.fromEntries(Object.entries(map).map(([k,v])=>[k,columns[labels.indexOf(v)]]).filter(([,v])=>v));
      const end=detected.costedSource?Math.max(...detected.rows.map(r=>r.__row),...(detected.skipped||[]).map(r=>r.row)):range.e.r+1;
      suggested={headerRow:detected.headerRow,startRow:detected.headerRow+1,endRow:end,columns:fields,costedSource:Boolean(detected.costedSource)};
    }
  }
  return {sheet:chosen,sheetNames:wb.SheetNames,columns,sample,firstRow:range.s.r+1,lastRow:range.e.r+1,suggested};
}

export function mapBomColumns(ws,mapping) {
  if(!ws?.['!ref'] || !mapping || typeof mapping!=='object') throw badRequest('Select a worksheet and its material columns.');
  const range=XLSX.utils.decode_range(ws['!ref']);
  const start=Number(mapping.startRow), end=Number(mapping.endRow);
  if(!Number.isInteger(start)||!Number.isInteger(end)||start<range.s.r+1||end<start||end>range.e.r+1||end-start+1>5000) throw badRequest('Select a valid material row range of at most 5,000 rows.');
  const columns={};
  for(const key of ['sku','name','name2','quantity','uom','scrapPct','rate','remarks']){
    const col=String(mapping.columns?.[key]||'').toUpperCase();
    if(!col) continue;
    if(!/^[A-Z]{1,2}$/.test(col)||XLSX.utils.decode_col(col)>Math.min(range.e.c,99)) throw badRequest('Invalid mapped column: '+key);
    columns[key]=col;
  }
  if(!(columns.sku||columns.name)||!columns.quantity||new Set(Object.values(columns)).size!==Object.keys(columns).length) throw badRequest('Map distinct material and quantity columns.');
  const costed=inspectCostedBomSheet(ws);
  const sourceRows=new Map((costed?.rows||[]).map(r=>[r.__row,r]));
  const skipped=[];
  const sourceSkipped=new Map((costed?.skipped||[]).map(r=>[r.row,r]));
  const rows=[];
  for(let row=start;row<=end;row++){
    const values=Object.values(columns);
    const raw=Object.fromEntries(values.map(c=>[c,ws[c+row]?.v??'']));
    const text=Object.fromEntries(values.map(c=>[c,ws[c+row]?.w??raw[c]]));
    if(!values.some(c=>String(raw[c]).trim()!=='')) continue;
    if(sourceSkipped.has(row)){skipped.push(sourceSkipped.get(row));continue;}
    const source=sourceRows.get(row);
    rows.push({__row:row,__raw:raw,__manualMapped:true,__invalidRate:source?.__invalidRate,__invalidAmount:source?.__invalidAmount,...text});
  }
  if(!rows.length) throw badRequest('No material values in the selected range.');
  return {suitable:true,headerRow:start-1,headers:Object.values(columns),columns,rows,skipped,costedSource:false,productSku:costed?.productSku||'',sourceTitle:costed?.sourceTitle||''};
}

export function parseWorkbook(buffer, { sheet, mapping } = {}) {
  let wb;
  try { wb = XLSX.read(buffer, { type: "buffer", cellDates: true }); }
  catch { throw badRequest("That file could not be read as a spreadsheet. Save it as .xlsx (or .xls / .csv) and try again."); }
  if (!wb.SheetNames.length) throw badRequest("That file has no sheets in it.");
  if (mapping) {
    if (!sheet || !wb.Sheets[sheet]) throw badRequest('Select the worksheet for custom column mapping.');
    return { sheetNames:wb.SheetNames, sheet, ...mapBomColumns(wb.Sheets[sheet],mapping) };
  }
  const looked = wb.SheetNames.map((name) => ({ name, ...inspectBomSheet(wb.Sheets[name]) }));
  const chosen = sheet && wb.Sheets[sheet]
    ? looked.find((l) => l.name === sheet)
    : looked.filter((l) => l.suitable).sort((a, b) => b.fields - a.fields || b.rows.length - a.rows.length)[0];
  if (!chosen?.suitable) {
    const where = sheet && wb.Sheets[sheet] ? `Sheet "${sheet}" has no` : "No sheet has a";
    throw badRequest(
      `${where} BOM table: a header row with an item column ("Item Code", "Part No" or "Description") and a quantity column ("Qty" or "Quantity"). Sheets: ${wb.SheetNames.join(", ")}`,
    );
  }
  return { sheetNames: wb.SheetNames, sheet: chosen.name, headerRow: chosen.headerRow, headers: chosen.headers, columns: chosen.columns, rows: chosen.rows, skipped: chosen.skipped || [], costedSource: chosen.costedSource || false, productSku: chosen.productSku || '', sourceTitle:chosen.sourceTitle||'' };
}

/** A number from a cell: the value itself, else the first number in its text ("2.5 kg", "1,250"). */
function cellNumber(raw, text) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const m = String(text ?? raw ?? "").trim().replace(/,/g, "").match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))(?:\s*[A-Za-z]+\.?)?$/);
  return m ? Number(m[1]) : NaN;
}
/* A row that is a section heading or a total, not a component (round 113): reported as skipped. */
const TOTAL_ROW = /^(sub\s*-?\s*total|grand\s*total|total)\b/i;

/* -------------------------------------------------------------------------- *
 * Matching against the Store Master
 * -------------------------------------------------------------------------- */

/** Codes differ by punctuation far more often than by substance. */
const key = (s) =>
  String(s || "")
    .toUpperCase()
    .replace(/[\s\-_./]/g, "");

/**
 * Resolves parsed rows to items on the master.
 *
 * The ladder, strictest first. Each rung records how it matched, because a
 * reviewer treats "exact code" and "close description" very differently:
 *
 *   EXACT_SKU    the code matches a SKU character for character
 *   NORMALISED   matches once punctuation and case are stripped
 *   EXACT_NAME   the description matches an item name exactly
 *   PARTIAL_NAME one item's name contains the description, or vice versa
 *   AMBIGUOUS    several items are equally plausible — a human picks
 *   UNMATCHED    nothing close; the row is reported, never invented
 */
// Preserve dimensions: 1/2, 1.2 and 12 must never become the same name.
export function materialNameKey(value) {
  return String(value || '').toUpperCase().normalize('NFKC')
    .replace(/[“”″]/g, '"').replace(/[×]/g, 'X')
    .replace(/\bINCH(?:ES)?\b/g, '"').replace(/\bBI[\s-]*METALLIC\b/g, 'BIMETALLIC')
    .replace(/\bM[\s-]+(?=\d)/g, 'M').replace(/(\d)\s+(?=\d)/g, '$1~').replace(/["\s()]/g, '')
    .replace(/-(?!\d)/g, '');
}
export function stockUnitKey(value) {
  const u = String(value || '').trim().toUpperCase().replace(/\.$/, '');
  return ({
    KGS: 'KG', KILO: 'KG', KILOS: 'KG', KILOGRAM: 'KG', KILOGRAMS: 'KG',
    LITRE: 'LTR', LITRES: 'LTR', LITER: 'LTR', LITERS: 'LTR', LTRS: 'LTR', L: 'LTR',
    GRAM: 'G', GRAMS: 'G',
    PCK: 'PKT', PKTS: 'PKT', PACK: 'PKT', PACKET: 'PKT', PACKETS: 'PKT',
    NUMBER: 'NOS', NUMBERS: 'NOS', NO: 'NOS', PC: 'NOS', PCS: 'NOS', PIECE: 'NOS', PIECES: 'NOS', EA: 'NOS', EACH: 'NOS', UNIT: 'NOS', UNITS: 'NOS',
    M: 'MTR', MTRS: 'MTR', METRE: 'MTR', METRES: 'MTR', METER: 'MTR', METERS: 'MTR', RMT: 'MTR',
    SETS: 'SET', PAIRS: 'PAIR', ROLLS: 'ROLL', BOXES: 'BOX', BAGS: 'BAG', SHEETS: 'SHEET',
    TON: 'MT', TONS: 'MT', TONNE: 'MT', TONNES: 'MT',
  })[u] || u;
}
export function exactMaterialCandidates(items, name, unit) {
  const k = materialNameKey(name);
  const matches = items.filter(i => materialNameKey(i.name) === k);
  const same = matches.filter(i => stockUnitKey(i.uom?.code) === stockUnitKey(unit));
  return unit && same.length ? same : matches;
}

export async function matchRows(rows, columns) {
  /*
   * Rows that are not components are set aside and reported, not refused (round 113): a section
   * heading ("CORE ASSEMBLY" — a description with no code and no quantity) and a total row
   * ("Total", "Sub-total", "Grand total" with no code). A row WITH a code but no quantity is still
   * a row to fix — that one is a component somebody forgot to quantify.
   */
  const skipped = [];
  const parsed = [];
  rows.forEach((row, i) => {
    const at = (field) => (columns[field] ? String(row[columns[field]] ?? "").trim() : "");
    const rawSku = at("sku");
    const rawName = [at("name"),at("name2")].filter(Boolean).join(" — ") || (row.__manualMapped && at("quantity") && !rawSku ? "Missing material description" : "");
    if (!rawSku && !rawName) return;
    const sheetRow = row.__row ?? i + 2; // the sheet's own row number
    const qtyText = at("quantity");
    if (!rawSku && TOTAL_ROW.test(rawName)) { skipped.push({ row: sheetRow, text: rawName, reason: "a total row" }); return; }
    if (!row.__costedSource && !rawSku && qtyText === "") { skipped.push({ row: sheetRow, text: rawName, reason: "a heading (no code, no quantity)" }); return; }
    parsed.push({
      row: sheetRow,
      rawSku,
      rawName,
      rawUom: stockUnitKey(at("uom")),
      /* The cell's value, not its display text: "#,##0" shows 2.5 as "3". */
      quantity: cellNumber(row.__raw?.[columns.quantity], qtyText),
      scrapPct: columns.scrapPct ? (cellNumber(row.__raw?.[columns.scrapPct], at("scrapPct")) || 0) : 0,
      remarks: at("remarks"),
      rate: columns.rate ? readRate(row.__raw?.[columns.rate] ?? row[columns.rate]) : null,
      costedSource: row.__costedSource === true, invalidRate: row.__invalidRate === true || Boolean(columns.rate && at("rate") && !/^\s*(?:₹\s*|INR\s*)?(?:\d+(?:,\d+)*)(?:\.\d+)?\s*$/i.test(at("rate"))), invalidAmount: row.__invalidAmount === true,
    });
  });

  if (!parsed.length)
    throw badRequest(
      skipped.length
        ? `No component rows found: ${skipped.length} row(s) look like headings or totals (no item code and no quantity). Put the item code or description and the quantity on each component row.`
        : "No rows in that file carry an item code or a description.",
    );

  /* One pass over the master. These files are tens of rows; the master is
     thousands. Pulling it once beats a query per row by a wide margin. */
  const items = await Item.find({ isActive: { $ne: false }, deletedAt: null })
    .select("sku name type uom category movingAverageCost standardCost")
    .populate("uom", "code decimals")
    .lean();

  const bySku = new Map(items.map((i) => [i.sku.toUpperCase(), i]));
  const byKey = new Map();
  for (const i of items) {
    const k = key(i.sku);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(i);
  }
  const byName = new Map();
  for (const i of items) {
    const n = materialNameKey(i.name);
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(i);
  }

  const uoms = await Uom.find().select("code").lean();
  const uomByCode = new Map(uoms.map((u) => [u.code.toUpperCase(), u._id]));

  const describe = (i) => ({
    _id: i._id,
    sku: i.sku,
    name: i.name,
    type: i.type,
    uom: i.uom?.code || null,
    decimals: i.uom?.decimals ?? 3,
    standardCost: i.standardCost ?? null,
  });

  const out = parsed.map((r) => {
    const base = {
      ...r,
      uom: r.rawUom ? uomByCode.get(r.rawUom.toUpperCase()) || null : null,
      uomUnknown: Boolean(r.rawUom && !uomByCode.get(r.rawUom.toUpperCase())),
    };

    if (r.costedSource && (r.invalidRate || r.invalidAmount)) return { ...base, match: 'UNMATCHED', item: null, candidates: [], message: r.invalidRate ? 'Source standard cost is missing or zero' : 'Quantity × rate differs from source amount' };
    if (!(r.quantity > 0)) {
      return {
        ...base,
        match: "INVALID_QTY",
        item: null,
        candidates: [],
        message: "Quantity is missing or not a number.",
      };
    }

    if (r.rawSku) {
      const exact = bySku.get(r.rawSku.toUpperCase());
      if (exact)
        return {
          ...base,
          match: "EXACT_SKU",
          item: describe(exact),
          candidates: [],
        };


      const near = byKey.get(key(r.rawSku)) || [];
      if (near.length === 1)
        return {
          ...base,
          match: "NORMALISED",
          item: describe(near[0]),
          candidates: [],
        };
      if (near.length > 1) {
        return {
          ...base,
          match: "AMBIGUOUS",
          item: null,
          candidates: near.slice(0, 5).map(describe),
          message: `${near.length} items share that code once punctuation is ignored.`,
        };
      }
    }

    if (r.rawName) {
      const exact = exactMaterialCandidates(byName.get(materialNameKey(r.rawName)) || [], r.rawName, r.rawUom);
      if (exact.length === 1)
        return {
          ...base,
          match: "EXACT_NAME",
          item: describe(exact[0]),
          candidates: [],
        };
      if (exact.length > 1) {
        return {
          ...base,
          match: "AMBIGUOUS",
          item: null,
          candidates: exact.slice(0, 5).map(describe),
          message: `${exact.length} items share that description.`,
        };
      }

      const needle = materialNameKey(r.rawName);
      if (needle.length >= 4) {
        const partial = items.filter((i) => {
          const n = materialNameKey(i.name);
          return n.includes(needle) || needle.includes(n);
        });
        if (partial.length === 1)
          return {
            ...base,
            match: "AMBIGUOUS",
            item: null,
            candidates: partial.map(describe),
            message: "Matched on description, not on code — worth checking.",
          };
        if (partial.length > 1) {
          return {
            ...base,
            match: "AMBIGUOUS",
            item: null,
            candidates: partial.sort((a,b)=>Number(stockUnitKey(b.uom?.code)===r.rawUom)-Number(stockUnitKey(a.uom?.code)===r.rawUom)).slice(0, 5).map(describe),
            message: `${partial.length} items have a similar description.`,
          };
        }
      }
    }

    // Suggestions only: terminology and tokens can differ even for the same part.
    // They must never select a material automatically.
    const tokens = text => new Set(String(text || '').toUpperCase().replace(/\bBI[\s-]*METALLIC\b/g,'BIMETALLIC').replace(/\bM[\s-]+(?=\d)/g,'M').match(/[A-Z]+|\d+(?:[./]\d+)?/g) || []);
    const wanted = tokens(r.rawName);
    const candidates = wanted.size > 1 ? items.map(i => {
      const have = tokens(i.name);
      const shared = [...wanted].filter(x => have.has(x)).length;
      return { i, score: shared / Math.max(wanted.size,have.size) + (r.rawUom && stockUnitKey(i.uom?.code) === r.rawUom ? .08 : 0), shared };
    }).filter(x=>x.shared>=2 && x.score>=.35).sort((a,b)=>b.score-a.score).slice(0,5).map(x=>describe(x.i)) : [];
    return {
      ...base,
      match: "UNMATCHED",
      item: null,
      candidates,
      message:
        "Not on the Store Master. Add the item first, or map this row to an existing one — nothing is created automatically.",
    };
  });
  out.skipped = skipped;
  return out;
}

const RESOLVED = ["EXACT_SKU", "NORMALISED", "EXACT_NAME", "PARTIAL_NAME"];

/**
 * Parse, match, and net against free stock — all without writing anything.
 *
 * `quantity` scales the BOM to the order line, so the shortage shown is the
 * shortage for the job in hand rather than for one unit. That is the number a
 * planner is actually deciding on.
 */
export async function previewBom({
  buffer,
  filename,
  sheet,
  quantity = 1,
  warehouse,
  overrides = {},
  mapping,
}) {
  const {
    sheetNames,
    sheet: used,
    headerRow,
    headers,
    columns,
    rows, skipped: sourceSkipped, costedSource, productSku, sourceTitle,
  } = parseWorkbook(buffer, { sheet, mapping });
  const matched = await matchRows(rows, columns);
  const skipped = [...(sourceSkipped || []), ...(matched.skipped || [])];

  /* A reviewer can bind an unmatched or ambiguous row to an item by hand; the
     override is keyed by spreadsheet row so it survives a re-parse. */
  const overrideIds = Object.values(overrides).filter(Boolean);
  const overrideItems = overrideIds.length
    ? await Item.find({ _id: { $in: overrideIds } })
        .select("sku name type uom")
        .populate("uom", "code")
        .lean()
    : [];
  const overrideById = new Map(overrideItems.map((i) => [String(i._id), i]));

  const lines = matched.map((r) => {
    const forced = overrides[r.row]
      ? overrideById.get(String(overrides[r.row]))
      : null;
    const item = forced
      ? {
          _id: forced._id,
          sku: forced.sku,
          name: forced.name,
          type: forced.type,
          uom: forced.uom?.code || null,
        }
      : r.item;
    const match = forced ? "MAPPED_BY_HAND" : r.match;
    return { ...r, item, match, resolved: Boolean(item) && r.quantity > 0 && !(r.costedSource && (r.invalidRate || r.invalidAmount)) };
  });

  /* The same exact scaling the work order will get (services/bomRequirement.js), so
     "For N" here is the figure the store will be asked for — unit conversion included.
     A unit that does not convert to the item's stock unit is a row to fix, not a 1:1.
     One explosion and one stock read for the whole sheet: each line's result depends only
     on that line, and per-line calls (four database round trips a row) made a 100-line
     BOM take most of a minute against a hosted database. */
  const toScale = lines.filter((l) => l.resolved);
  const exploded = toScale.length
    ? (await explodeBom({ quantity: 1, components: toScale.map((l) => ({ item: l.item._id, quantity: l.quantity, uom: l.uom || undefined, scrapPct: l.scrapPct || 0 })) }, Number(quantity || 1))).lines
    : [];
  const scaledOf = new Map(toScale.map((l, i) => [l, exploded[i] || {}]));
  const stockOf = await availableQtyMany(toScale.filter((l) => scaledOf.get(l).ok).map((l) => l.item._id), warehouse);

  for (const line of toScale) {
    const scaled = scaledOf.get(line);
    if (line.uomUnknown || !scaled.ok || (line.costedSource && line.rawUom && line.rawUom.toUpperCase() !== String(line.item.uom || '').toUpperCase())) {
      line.resolved = false;
      line.match = "UOM_NO_CONVERSION";
      line.message = `The sheet says ${line.rawUom || "a unit"}, the item is stocked in ${line.item.uom || "another unit"}, and there is no conversion between them. Set one in Plant setup › Units of measure, or correct the sheet.`;
      continue;
    }
    const required = scaled.requiredQty;
    const stock = stockOf.get(String(line.item._id)) || {quantity:0,free:0};
    line.perUnitQty = q6(line.quantity * (1 + (line.scrapPct || 0) / 100));
    line.perUnitStockQty = scaled.uomFactor === 1 ? undefined : scaled.perUnitQty * scaled.uomFactor;
    line.roundingQty = scaled.roundingQty || 0;
    line.requiredQty = required;
    line.onHandQty = round2(stock.quantity);
    line.freeQty = round2(Math.max(0, stock.free));
    line.shortageQty = round2(
      Math.max(0, required - Math.max(0, stock.free)),
    );
  }

  const resolved = lines.filter((l) => l.resolved);
  const shortages = resolved.filter((l) => l.shortageQty > 0);

  return {
    file: { name: filename, sheet: used, sheetNames, headerRow, headers, columns, costedSource, productSku, sourceTitle },
    /* Headings and totals set aside (round 113) — listed so nothing disappears silently. */
    skipped,
    quantity: Number(quantity || 1),
    lines,
    summary: {
      rows: lines.length,
      resolved: resolved.length,
      needsAttention: lines.length - resolved.length,
      unmatched: lines.filter((l) => l.match === "UNMATCHED").length,
      ambiguous: lines.filter((l) => l.match === "AMBIGUOUS").length,
      invalid: lines.filter((l) => l.match === "INVALID_QTY").length,
      noConversion: lines.filter((l) => l.match === "UOM_NO_CONVERSION").length,
      /* Worth surfacing separately: a description-only match is the one most
         likely to be wrong, and it looks identical to a good match in a list. */
      matchedOnDescription: lines.filter((l) =>
        ["EXACT_NAME", "PARTIAL_NAME"].includes(l.match),
      ).length,
      shortages: shortages.length,
      skipped: skipped.length,
      canCommit: resolved.length > 0 && lines.length === resolved.length,
    },
  };
}

/**
 * Writes the BOM.
 *
 * Refuses while any row is unresolved. A BOM missing three components does not
 * announce itself later — it produces a material check that passes, a work order
 * that reaches the floor, and a fitter who discovers the gap at the bench.
 */
export async function commitBom({
  preview,
  item,
  code,
  version,
  quantity = 1,
  notes,
  actor,
}) {
  const unresolved = preview.lines.filter((l) => !l.resolved);
  if (unresolved.length) {
    throw conflict(
      `${unresolved.length} row(s) are still unresolved. Map them to items on the Store Master, or remove them — a BOM with missing components fails at the bench, not here.`,
      {
        rows: unresolved.map((l) => ({
          row: l.row,
          sku: l.rawSku,
          name: l.rawName,
          match: l.match,
        })),
      },
    );
  }
  if (!item) throw badRequest("Say which product this BOM is for.");

  const existing = await Bom.find({ item })
    .select("version")
    .sort({ version: -1 })
    .limit(1)
    .lean();
  const nextVersion = version || (existing[0]?.version || 0) + 1;

  const product = await Item.findById(item).select("sku name uom").lean();
  if (!product) throw badRequest("That product is not on the Store Master.");

  /* No duplicate versions: the same components as an existing BOM of this
     product means that BOM is used, not copied into another version. */
  const { fingerprint, bomNumberFor, findIdenticalBom } = await import("./bomNumbering.js");
  const incoming = preview.lines.map((l) => ({ item: l.item._id, quantity: l.quantity, scrapPct: l.scrapPct || 0 }));
  const same = await findIdenticalBom({ item, components: incoming });
  if (same) {
    await recordAudit({ action: "IMPORT", module: "production", entityType: "Bom", entityId: same._id, entityNumber: same.number || same.code, actor,
      message: `${preview.file?.name || "Upload"} is identical to ${same.number || same.code} v${same.version} — that BOM is used; no new version created` });
    return Bom.findById(same._id);
  }

  const bom = await Bom.create({
    fingerprint: fingerprint(incoming),
    code: code || `BOM-${product.sku}`,
    item,
    version: nextVersion,
    kind: "MANUFACTURING",
    quantity: Number(quantity || 1),
    uom: product.uom,
    components: preview.lines.map((l) => ({
      item: l.item._id,
      quantity: l.quantity,
      uom: l.uom || undefined,
      scrapPct: l.scrapPct || 0,
      remarks: l.remarks || undefined,
    })),
    /* DRAFT, always. The upload is a data-entry step, not an approval — and the
       work-order gate refuses anything but an approved BOM, which is the point. */
    status: "DRAFT",
    importSource: preview.file?.name,
    notes,
    createdBy: actor?._id,
  });

  /* Family number: the product's existing BOM number, or the next of this plant. */
  bom.number = await bomNumberFor({ item, plant: bom.plant });
  await Bom.collection.updateOne({ _id: bom._id }, { $set: { number: bom.number } });

  await recordAudit({
    action: "IMPORT",
    module: "production",
    entityType: "Bom",
    entityId: bom._id,
    entityNumber: bom.number || bom.code,
    actor,
    message: `Extracted ${bom.components.length} component(s) from ${preview.file?.name || "an upload"}; every row matched the Store Master`,
  });

  return bom;
}

export default { parseWorkbook, matchRows, previewBom, commitBom };
