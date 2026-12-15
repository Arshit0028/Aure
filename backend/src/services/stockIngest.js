import XLSX from "xlsx";
import mongoose from "mongoose";
import {
  Item,
  Uom,
  Warehouse,
  StockBalance,
  StockLedgerEntry,
} from "../models/index.js";
import { postMovementLine } from "./stockService.js";
import { reserveItemCodes } from "./itemCodes.js";
import { withLock } from "./locks.js";
import { recordAudit } from "./audit.js";
import files from "./salesFiles.js";
import { badRequest, conflict } from "../utils/errors.js";

/**
 * Stock in and out of a spreadsheet.
 *
 * Three jobs that look alike and are not:
 *
 *   export        what is on hand now, as a file somebody can read in Excel
 *   items         create or update the item master from a supplier's list
 *   opening       set the starting balance, once, when the plant goes live
 *
 * The third is the dangerous one and is treated differently throughout. An
 * opening balance is not a correction and not a receipt — it is the assertion
 * that this is what was in the racks on day one, and every valuation the system
 * ever computes is built on top of it. Post it twice and the stock doubles.
 * Post it after a month of trading and the ledger no longer reconciles to
 * anything. So `commitOpeningStock` refuses any item that already has movement
 * behind it, by default and per item, rather than trusting the operator to have
 * checked.
 *
 * The shape follows `bomIngest.js` deliberately — detect columns, match against
 * the master, preview, then commit what the preview showed. A storekeeper who
 * has imported a BOM already knows how this works, and a second convention for
 * the same job would be a second thing to learn and a second thing to maintain.
 */

const norm = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

/**
 * An item name for comparison: case, spacing and punctuation aside — except a
 * dot, dash or slash between two digits, which is part of the size. "MPCB 0-1.6
 * A" and "MPCB 0-16 A" are different breakers, and "CT 300/5" is not "CT 3005";
 * stripping every mark made them one name. "Push button – Green" and "Push
 * button Green" still compare equal, as do "M-8" and "M8".
 */
export const nameKey = (s) =>
  String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\u00d7/g, "x")
    .replace(/\s+/g, "")
    .replace(/(\d)([.\-/])(?=\d)/g, "$1\u0001$2")
    .replace(/[^a-z0-9\u0001.\-/]/g, "")
    .replace(/[.\-/]/g, (m, i, str) => (str[i - 1] === "\u0001" ? m : ""))
    .replace(/\u0001/g, "");

const key = (s) =>
  String(s || "")
    .toUpperCase()
    .replace(/[\s\-_./]/g, "");

const round = (n, d = 4) => Number(Number(n || 0).toFixed(d));
const num = (v) => {
  if (v === "" || v == null) return null;
  const n = Number(String(v).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : null;
};

/* -------------------------------------------------------------------------- *
 * Column detection
 * -------------------------------------------------------------------------- */

/**
 * Aliases seen on real supplier lists and stock take sheets.
 *
 * `group` comes first so "Material Group" is read as the group and never
 * claimed by the item code's looser "material" alias.
 */
const COLUMNS = {
  group: ["materialgroup", "itemgroup", "group"],
  sku: ["sku", "itemcode", "code", "partno", "partnumber", "materialcode", "material", "itemno", "partcode"],
  name: ["description", "itemname", "name", "particulars", "item", "materialdescription", "desc"],
  type: ["type", "itemtype", "category", "materialtype", "class"],
  subCategory: ["subcategory", "subgroup", "productfamily", "family"],
  uom: ["uom", "unit", "units", "unitofmeasure", "measure"],
  quantity: ["quantity", "qty", "openingqty", "openingstock", "stock", "onhand", "closingstock", "balance", "physicalqty", "countedqty"],
  /* Before `rate`, so "Selling Price" is the selling price and not the cost. */
  sellingPrice: ["sellingprice", "listprice", "saleprice", "salesprice", "mrp"],
  /* Not "value": that is quantity × rate, and the stock export carries both — re-importing it read the line value as the rate. */
  rate: ["rate", "unitcost", "cost", "price", "purchaserate", "standardcost", "valuationrate"],
  warehouse: ["warehouse", "store", "location", "godown", "stores"],
  batchNo: ["batch", "batchno", "lot", "lotno", "heatno"],
  reorderLevel: ["reorderlevel", "reorder", "rol", "reorderat", "minlevel"],
  reorderQty: ["reorderqty", "orderqty", "reorderquantity"],
  minStock: ["minstock", "minimum", "min", "safetystock"],
  maxStock: ["maxstock", "maximum", "max"],
  hsnSac: ["hsn", "hsnsac", "hsncode", "sac"],
  gst: ["gst", "gstrate", "gstpercent", "taxrate", "igst"],
  specifications: ["specifications", "specification", "specs"],
  leadTimeDays: ["leadtime", "leadtimedays", "leaddays"],
  remarks: ["remarks", "remark", "note", "notes", "comment"],
  /* A count sheet's own verdict on a line ("OK", "Not counted – recount"); a product list's status. */
  status: ["status", "countstatus", "stockstatus", "productstatus"],
  /* A product list's "Sales can quote" / "Production builds" (Yes / No). */
  saleable: ["salescanquote", "saleable", "quotable", "forsale"],
  manufactured: ["productionbuilds", "manufactured", "buildable", "inhouse"],
};

/**
 * Binds sheet headers onto our fields. Longest matching alias wins, so a sheet
 * carrying both "Item" and "Item Code" binds the code to `sku` rather than
 * letting the vaguer header claim it.
 */
function detectColumns(headers) {
  const map = {};
  const used = new Set();

  for (const [field, aliases] of Object.entries(COLUMNS)) {
    let best = null;
    for (const header of headers) {
      if (used.has(header)) continue;
      const h = norm(header);
      const alias = aliases.find((a) => h === a) || aliases.find((a) => h.includes(a));
      if (!alias) continue;
      const score = (h === alias ? 100 : 50) + alias.length;
      if (!best || score > best.score) best = { header, score };
    }
    if (best) {
      map[field] = best.header;
      used.add(best.header);
    }
  }
  /* "Category" read as the type carries "Raw Material" on some sheets and a
     category ("Cable lugs & connectors") on others; the second is kept too. */
  if (map.type && norm(map.type).includes("category")) map.category = map.type;
  return map;
}

/* Header labels are short. A cell of prose ("One row per item (standard name +
   UOM) …") on an instructions sheet is not a header, however many aliases it
   happens to contain. */
const HEADER_CELL_MAX = 48;
const HEADER_SCAN_ROWS = 25;

/**
 * Finds the table on one sheet: the header row, its columns and the rows under it.
 *
 * Real registers open with a title and a line of instructions before the
 * header, so the header is the row (within the first 25) that binds the most
 * fields — at least two, one of them the item. Numbers are taken from the cell
 * value, not its display text: a column formatted "#,##0" shows 65.74 kg as
 * "66", and the display text is not the count.
 */
export function inspectSheet(ws, mode = "items") {
  if (!ws?.["!ref"]) return { suitable: false, rows: [] };
  const first = XLSX.utils.decode_range(ws["!ref"]).s.r;
  const text = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: false, blankrows: true });
  const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: true, blankrows: true });

  let best = null;
  for (let i = 0; i < Math.min(text.length, HEADER_SCAN_ROWS); i += 1) {
    const cells = (text[i] || []).map((c) => String(c ?? "").trim());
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
    const fields = Object.keys(columns).filter((k) => k !== "category").length;
    if (!(columns.sku || columns.name) || fields < 2) continue;
    if (mode === "opening" && !columns.quantity) continue;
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
  return {
    suitable: rows.length > 0,
    headerRow: first + best.index + 1,
    headers: best.headers,
    columns: best.columns,
    fields: best.fields,
    rows,
  };
}

/**
 * Reads a workbook into rows plus the detected column map.
 *
 * Without a sheet named, the sheet whose table binds the most fields is used
 * (more rows breaks a tie) — not simply the first, which on a real register is
 * the "Read Me". Every sheet is described in `sheets` so the screen can offer
 * the others.
 *
 * `mode` decides which columns are non-negotiable. An item list needs something
 * to identify the item; an opening balance needs that plus a quantity, because
 * an opening row with no quantity is not a row somebody meant to send.
 */
export function parseWorkbook(buffer, { sheet, mode = "items" } = {}) {
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: true });
  if (!wb.SheetNames.length) throw badRequest("That file has no sheets in it.");

  const looked = wb.SheetNames.map((name) => ({ name, ...inspectSheet(wb.Sheets[name], mode) }));
  const sheets = looked.map((l) => ({
    name: l.name,
    suitable: l.suitable,
    headerRow: l.headerRow || null,
    rows: l.rows.length,
    fields: l.fields || 0,
  }));

  let chosen;
  if (sheet && wb.Sheets[sheet]) {
    chosen = looked.find((l) => l.name === sheet);
  } else {
    chosen = looked
      .filter((l) => l.suitable)
      .sort((a, b) => b.fields - a.fields || b.rows.length - a.rows.length)[0];
  }

  if (!chosen?.suitable) {
    const where = sheet && wb.Sheets[sheet] ? `Sheet "${sheet}" has no` : "No sheet has a";
    throw badRequest(
      mode === "opening"
        ? `${where} header row with an item column and a quantity column. Name them something like "Item Code" / "Description" and "Quantity" / "Closing Stock". Sheets: ${wb.SheetNames.join(", ")}`
        : `${where} header row with an item column. Name one of them something like "Item Code", "Part No" or "Description". Sheets: ${wb.SheetNames.join(", ")}`,
    );
  }

  return {
    sheetNames: wb.SheetNames,
    sheets,
    sheet: chosen.name,
    headerRow: chosen.headerRow,
    headers: chosen.headers,
    columns: chosen.columns,
    rows: chosen.rows,
  };
}

/** Pulls our fields out of a sheet row using the detected map. */
function readRow(row, columns, index) {
  const at = (field) => (columns[field] ? String(row[columns[field]] ?? "").trim() : "");
  /* Numbers from the cell value; the display text only when the cell holds text. */
  const n = (field) => {
    if (!columns[field]) return null;
    const v = row.__raw?.[columns[field]];
    return typeof v === "number" && Number.isFinite(v) ? v : num(at(field));
  };
  return {
    row: row.__row ?? index + 2, // the sheet's own row number
    sku: at("sku"),
    name: at("name"),
    type: at("type"),
    category: at("category"),
    group: at("group"),
    uom: at("uom"),
    quantity: n("quantity"),
    rate: n("rate"),
    warehouse: at("warehouse"),
    batchNo: at("batchNo"),
    reorderLevel: n("reorderLevel"),
    reorderQty: n("reorderQty"),
    minStock: n("minStock"),
    maxStock: n("maxStock"),
    hsnSac: at("hsnSac"),
    gst: n("gst"),
    subCategory: at("subCategory"),
    sellingPrice: n("sellingPrice"),
    specifications: at("specifications"),
    leadTimeDays: n("leadTimeDays"),
    remarks: at("remarks"),
    status: at("status"),
    saleable: yesNo(at("saleable")),
    manufactured: yesNo(at("manufactured")),
  };
}

/** "Yes" / "No" (and Y, N, True, False, 1, 0, ✓) — null when the cell says nothing. */
function yesNo(v) {
  const s = norm(v);
  if (!s) return null;
  if (["yes", "y", "true", "1", "on"].includes(s) || /^[✓✔]$/.test(String(v).trim())) return true;
  if (["no", "n", "false", "0", "off"].includes(s)) return false;
  return null;
}

/* -------------------------------------------------------------------------- *
 * Mapping the sheet's words onto the masters
 * -------------------------------------------------------------------------- */

/* How registers write the units the master knows. Only ever used when the
   master has a unit with the canonical code; never to invent one. */
const UNIT_ALIASES = {
  NOS: ["nos", "no", "nr", "pcs", "pc", "piece", "pieces", "numbers", "number", "each", "ea"],
  KG: ["kg", "kgs", "kilogram", "kilograms", "kilo"],
  MTR: ["mtr", "mtrs", "m", "meter", "meters", "metre", "metres", "rmt"],
  LTR: ["ltr", "ltrs", "l", "litre", "litres", "liter", "liters", "lt"],
  SET: ["set", "sets"],
  ROLL: ["roll", "rolls", "rl"],
  PKT: ["pkt", "pkts", "packet", "packets", "pack"],
  BUNDLE: ["bundle", "bundles", "bdl"],
  BOX: ["box", "boxes"],
  PAIR: ["pair", "pairs", "pr"],
  GM: ["gm", "gms", "gram", "grams", "g"],
  MM: ["mm"],
};

/**
 * The master unit a sheet's unit means, or why there is none.
 *
 * A unit written with a "?" ("Nos?") is the person who wrote the register
 * saying they were not sure. It is never read as NOS by itself — someone
 * confirms it in the mapping, or fixes the sheet.
 */
export function resolveUnit(value, uoms, mapped = {}) {
  const v = String(value ?? "").trim();
  if (!v) return { uom: null, via: null };
  if (mapped[v]) {
    const u = uoms.find((x) => String(x._id) === String(mapped[v]));
    if (u) return { uom: u, via: "MAPPED" };
  }
  if (/[?]/.test(v)) return { uom: null, via: null, uncertain: true };
  const n = norm(v);
  const direct = uoms.find((u) => norm(u.code) === n || norm(u.name) === n);
  if (direct) return { uom: direct, via: "EXACT" };
  for (const [code, words] of Object.entries(UNIT_ALIASES)) {
    if (!words.includes(n)) continue;
    const u = uoms.find((x) => norm(x.code) === norm(code));
    if (u) return { uom: u, via: "ALIAS" };
  }
  return { uom: null, via: null };
}

/**
 * A master record (material group, warehouse) for a word in the sheet.
 *
 * Exact code or name first. Then a suggestion — the one record whose code or
 * name appears as a whole word in the value ("Transformer / RM store" → the
 * TRANSFORMER group, or the RM warehouse). A suggestion is shown on the
 * screen as one, and the person can change it before anything is written.
 */
export function resolveMaster(value, records, mapped = {}) {
  const v = String(value ?? "").trim();
  if (!v) return { record: null, via: null };
  if (mapped[v]) {
    const r = records.find((x) => String(x._id) === String(mapped[v]));
    if (r) return { record: r, via: "MAPPED" };
  }
  const n = norm(v);
  const exact = records.find((r) => norm(r.code) === n || norm(r.name) === n);
  if (exact) return { record: exact, via: "EXACT" };
  const words = new Set(String(v).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const hits = records.filter((r) => {
    const nameWords = String(r.name || "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !["store", "stores", "material", "materials", "parts", "items"].includes(w));
    return words.has(String(r.code || "").toLowerCase()) || nameWords.some((w) => words.has(w));
  });
  if (hits.length === 1) return { record: hits[0], via: "SUGGESTED" };
  return { record: null, via: null };
}

/** The distinct values of one sheet column, with how many rows carry each. */
function distinct(rows, pick) {
  const counts = new Map();
  for (const r of rows) {
    const v = pick(r);
    if (!v) continue;
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  return [...counts.entries()].map(([value, rows]) => ({ value, rows }));
}

/** A name that is a note — "(struck 146 GI nut …)", "— not on page —" — not an item. */
export const looksLikeNote = (name) => /^\s*[([\u2013\u2014-]/.test(String(name || ""));

/* A count sheet's verdict that the line is not a settled count yet. */
const UNSETTLED = /recount|not\s*counted|verify|re-?check|unclear|doubt/i;

/**
 * Reads the choices the screen sends: { units, groups, warehouses } of sheet
 * value → master id, and `asNew` — rows a person has said are new items, not
 * the similar one already on the master.
 */
export function readMapping(input) {
  let m = input;
  if (typeof m === "string") {
    try { m = JSON.parse(m); } catch { m = {}; }
  }
  const pick = (o) => (o && typeof o === "object" && !Array.isArray(o) ? o : {});
  const asNew = new Set((Array.isArray(m?.asNew) ? m.asNew : []).map(Number).filter(Number.isFinite));
  return { units: pick(m?.units), groups: pick(m?.groups), warehouses: pick(m?.warehouses), asNew };
}

/**
 * Keeps the spreadsheet that did this.
 *
 * An import that creates four hundred items or posts an opening balance is one
 * of the largest single acts anyone performs in this system, and until now the
 * file that did it was parsed and dropped. The audit row said "400 created" and
 * nothing could answer "created from what" — which is the first question asked
 * when a figure turns out wrong six months later.
 *
 * Never allowed to fail the import. The rows are already written by the time
 * this runs, and refusing the whole operation because the archive copy did not
 * upload would be trading a real success for a bookkeeping one.
 */
async function archiveSheet({ buffer, filename, entityType, entityId, actor, notes }) {
  try {
    return await files.store({
      buffer,
      filename: filename || `import-${new Date().toISOString().slice(0, 10)}.xlsx`,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      category: "imports",
      entityType,
      entityId,
      uploadedBy: actor?._id,
      notes,
    });
  } catch (err) {
    console.warn(`[stockIngest] the import succeeded but the source sheet was not archived: ${err.message}`);
    return null;
  }
}

/* -------------------------------------------------------------------------- *
 * Export
 * -------------------------------------------------------------------------- */

/**
 * On-hand stock as a workbook.
 *
 * The same sheet is the import template, which is the point: an operator who
 * wants to correct twenty balances exports, edits the quantity column, and
 * sends it back. A separate "download template" button produces a file whose
 * relationship to the real data nobody is sure of.
 */
export async function exportStock({ warehouse, itemType, includeZero = false } = {}) {
  const itemFilter = { isActive: true };
  if (itemType) itemFilter.type = { $in: String(itemType).split(",") };

  const items = await Item.find(itemFilter)
    .select("sku name type uom reorderLevel reorderQty minStock maxStock hsnSac leadTimeDays movingAverageCost")
    .populate("uom", "code")
    .sort({ sku: 1 })
    .lean();

  const balanceFilter = {};
  if (warehouse) balanceFilter.warehouse = warehouse;
  const balances = await StockBalance.find(balanceFilter)
    .populate("warehouse", "code name")
    .lean();

  /* One row per item per warehouse it is actually held in. An item held nowhere
     still gets a row at zero when includeZero is on, because an opening-stock
     sheet needs a line to type the opening quantity onto. */
  const byItem = new Map();
  for (const b of balances) {
    const list = byItem.get(String(b.item)) || [];
    list.push(b);
    byItem.set(String(b.item), list);
  }

  const rows = [];
  for (const item of items) {
    const held = byItem.get(String(item._id)) || [];
    const relevant = held.filter((b) => includeZero || b.quantity !== 0);

    const base = {
      "Item Code": item.sku,
      Description: item.name,
      Type: item.type,
      UOM: item.uom?.code || "",
    };
    const tail = {
      "Reorder Level": item.reorderLevel ?? 0,
      "Reorder Qty": item.reorderQty ?? 0,
      "Min Stock": item.minStock ?? 0,
      "Max Stock": item.maxStock ?? 0,
      HSN: item.hsnSac || "",
      "Lead Time Days": item.leadTimeDays ?? 0,
    };

    if (!relevant.length) {
      if (includeZero) {
        rows.push({ ...base, Warehouse: "", Batch: "", Quantity: 0, Rate: item.movingAverageCost ?? 0, Value: 0, ...tail });
      }
      continue;
    }

    for (const b of relevant) {
      rows.push({
        ...base,
        Warehouse: b.warehouse?.code || "",
        Batch: b.batchNo || "",
        Quantity: round(b.quantity),
        Rate: round(b.avgCost, 2),
        Value: round(b.valuation, 2),
        ...tail,
      });
    }
  }

  if (!rows.length) {
    rows.push({
      "Item Code": "", Description: "", Type: "RAW", UOM: "", Warehouse: "",
      Batch: "", Quantity: 0, Rate: 0, Value: 0, "Reorder Level": 0,
      "Reorder Qty": 0, "Min Stock": 0, "Max Stock": 0, HSN: "", "Lead Time Days": 0,
    });
  }

  const sheet = XLSX.utils.json_to_sheet(rows);
  sheet["!cols"] = [
    { wch: 18 }, { wch: 38 }, { wch: 10 }, { wch: 8 }, { wch: 12 },
    { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 12 }, { wch: 13 },
    { wch: 12 }, { wch: 11 }, { wch: 11 }, { wch: 12 }, { wch: 14 },
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, "Stock on hand");

  return {
    buffer: XLSX.write(wb, { type: "buffer", bookType: "xlsx" }),
    rowCount: rows.length,
  };
}

/* -------------------------------------------------------------------------- *
 * Products (the Product Master's import)
 * -------------------------------------------------------------------------- */

/* Columns a product list carries as specification lines — the Product
   Master's filters read these labels (services/productCatalog.js FACETS). */
/* No "Voltage ratio" (round 105): it is written on each quotation line, not kept on the product.
   A sheet that still has the column is read without it, and the preview says so. */
const SPEC_HEADERS = {
  rating: "Rating",
  winding: "Winding",
  construction: "Construction",
  variant: "Type",
  varianttype: "Type",
};
export const PRODUCT_STATUSES = ["DRAFT", "ACTIVE", "DISCONTINUED", "OBSOLETE"];

/** The specification lines a row carries in its spec columns. */
function specSheetOf(raw, headers) {
  const out = [];
  for (const h of headers) {
    const label = SPEC_HEADERS[norm(h)];
    const value = String(raw[h] ?? "").trim();
    if (label && value) out.push({ label, value, sortOrder: out.length + 1 });
  }
  return out;
}

const readStatus = (v, fallback) => {
  const s = norm(v).toUpperCase();
  return PRODUCT_STATUSES.find((x) => x === s) || (s === "INACTIVE" ? "DISCONTINUED" : fallback);
};

/* -------------------------------------------------------------------------- *
 * Matching
 * -------------------------------------------------------------------------- */

/* Names shorter than this are too generic for "one contains the other": "CT"
   is inside "Contactor". */
const PARTIAL_MIN = 6;

/**
 * Resolves parsed rows against the item master.
 *
 * The rungs, strictest first — the same ladder the BOM ingest uses, because a
 * reviewer reads "exact code" and "close description" very differently:
 *
 *   EXACT_SKU    code matches a SKU character for character
 *   NORMALISED   matches once punctuation and case are stripped
 *   EXACT_NAME   description matches an item name (spacing and punctuation
 *                aside); several items of that name are told apart by unit
 *   PARTIAL_NAME one name contains the other — shown with the candidate, never
 *                applied: "Transformer roller" is not "Transformer roller
 *                100MM", and stock posted onto a guessed item is corruption
 *   AMBIGUOUS    several items are equally plausible — a person picks
 *   UNMATCHED    nothing close
 *
 * UNMATCHED is a result, not a failure. On an item import it means "new item,
 * ready to create". On an opening-stock import it means "this row names
 * something that does not exist", which is a problem to show, never to guess at.
 */
export async function matchRows(parsed, { codeOnly = false, master = null } = {}) {
  const items = await Item.find({ isActive: true })
    .select("sku name description type uom materialGroup category subCategory reorderLevel reorderQty minStock maxStock hsnSac leadTimeDays standardCost sellingPrice specifications specSheet tax isProduct isSaleable isManufactured productStatus")
    .populate("uom", "code")
    .lean();
  return matchAgainst(parsed, items, { codeOnly, master });
}

/**
 * The matching itself, on rows already read — pure, so it can be tested.
 *
 * `master` is the catalogue the import belongs to: "materials" (Item Master),
 * "products" (Product Master), or null for both (opening stock — a finished
 * transformer holds stock as much as copper strip does). A row that names a
 * row of the other master is OTHER_MASTER: never matched, never created as a
 * second record of the same thing. Codes are looked up across both, because a
 * code identifies one row in the whole collection.
 */
export function matchAgainst(parsed, items, { codeOnly = false, master = null } = {}) {
  const inMaster = (i) => !master || (master === "products") === (i.isProduct === true);
  const mine = items.filter(inMaster);
  const theirs = master ? items.filter((i) => !inMaster(i)) : [];

  const bySku = new Map(items.map((i) => [key(i.sku), i]));
  const byName = new Map();
  for (const i of mine) byName.set(nameKey(i.name), [...(byName.get(nameKey(i.name)) || []), i]);
  const theirNames = new Map(theirs.map((i) => [nameKey(i.name), i]));
  const brief = (list) => list.slice(0, 5).map((i) => ({ _id: i._id, sku: i.sku, name: i.name, uom: i.uom?.code }));
  const elsewhere = (r, i, via) => ({ ...r, item: null, match: "OTHER_MASTER", via, candidates: brief([i]) });

  return parsed.map((r) => {
    if (r.sku) {
      const exact = items.find((i) => i.sku === r.sku.toUpperCase()) || bySku.get(key(r.sku));
      if (exact) {
        if (!inMaster(exact)) return elsewhere(r, exact, "code");
        return { ...r, item: exact, match: exact.sku === r.sku.toUpperCase() ? "EXACT_SKU" : "NORMALISED" };
      }
      /* A product's code is its identity: another item of the same name is not it. */
      if (codeOnly) return { ...r, item: null, match: "UNMATCHED" };
    }
    if (r.name) {
      const same = byName.get(nameKey(r.name)) || [];
      if (same.length === 1) return { ...r, item: same[0], match: "EXACT_NAME" };
      if (same.length > 1) {
        const byUnit = r.uomCode ? same.filter((i) => i.uom?.code === r.uomCode) : [];
        if (byUnit.length === 1) return { ...r, item: byUnit[0], match: "EXACT_NAME" };
        return { ...r, item: null, match: "AMBIGUOUS", candidates: brief(same) };
      }
      const other = theirNames.get(nameKey(r.name));
      if (other) return elsewhere(r, other, "name");
      /* A row that names its own code is a new item, not a near-miss of another
         one: "MSP" is inside "MS pipe 50mm". */
      if (r.sku) return { ...r, item: null, match: "UNMATCHED" };
      const own = nameKey(r.name);
      const partial = mine.filter((i) => {
        const their = nameKey(i.name);
        if (Math.min(their.length, own.length) < PARTIAL_MIN) return false;
        return their.includes(own) || own.includes(their);
      });
      if (partial.length) {
        return { ...r, item: null, match: partial.length === 1 ? "PARTIAL_NAME" : "AMBIGUOUS", candidates: brief(partial) };
      }
    }
    return { ...r, item: null, match: "UNMATCHED" };
  });
}

/** Collects a row's problems with a code, so the screen can count them by kind. */
function problemList() {
  const list = [];
  const codes = [];
  return {
    add(code, text) { codes.push(code); list.push(text); },
    list,
    codes,
  };
}

const REASONS = {
  NO_ID: "No item code or description",
  OTHER_MASTER: "Belongs to the other master (Item Master / Product Master) — not changed by this import",
  NOTE: "Notes in the register (struck lines), not items",
  UNIT_UNCERTAIN: "Unit marked uncertain (e.g. \"Nos?\") — choose it above",
  UNIT_UNKNOWN: "Unit not on the unit master — choose it above, or add it",
  NO_UNIT: "No unit for a new item",
  AMBIGUOUS: "Several master items match — needs the item code",
  CLOSE: "Close to an existing item — needs the item code or a distinct name",
  NO_GROUP: "No material group for the new item code — choose it above",
  NO_CODE: "No product code",
  NO_NAME: "No description for a new item",
  UNIT_MISMATCH: "Unit differs from the item master",
  DUPLICATE: "Repeated in the sheet",
  NOT_ON_MASTER: "Not on the item master — import the items first",
  NO_QTY: "No quantity",
  NEGATIVE: "Negative quantity",
  ZERO: "Zero — nothing to post",
  UNSETTLED: "Marked in the sheet as not a settled count (recount / verify)",
  NO_WAREHOUSE: "No warehouse — choose it above",
  ALREADY_OPENED: "Opening stock already set for the item there",
  ALREADY_TRADING: "Already moving in that warehouse — post an adjustment instead",
};

function reasonSummary(plan) {
  const counts = new Map();
  for (const p of plan) {
    const code = p.reason;
    if (!code) continue;
    counts.set(code, (counts.get(code) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([code, count]) => ({ code, label: REASONS[code] || code, count }))
    .sort((a, b) => b.count - a.count);
}

/** The unit column's values with what each resolved to, for the mapping panel. */
function unitMapping(rows) {
  return distinct(rows, (r) => r.uom).map(({ value, rows: n }) => {
    const r = rows.find((x) => x.uom === value);
    return {
      value,
      rows: n,
      uom: r.unit?.uom ? { _id: r.unit.uom._id, code: r.unit.uom.code, name: r.unit.uom.name } : null,
      via: r.unit?.via || null,
      uncertain: Boolean(r.unit?.uncertain),
    };
  });
}

/* -------------------------------------------------------------------------- *
 * Item master import
 * -------------------------------------------------------------------------- */

const ITEM_TYPES = ["RAW", "WIP", "FG", "CONSUMABLE", "ASSET", "SERVICE", "SPARE"];

/** Reads the type column generously — sheets say "Raw Material" as often as "RAW". */
function readType(value, fallback = "RAW") {
  const v = norm(value);
  if (!v) return fallback;
  if (v.startsWith("raw")) return "RAW";
  if (v.startsWith("consum")) return "CONSUMABLE";
  if (v.startsWith("spare")) return "SPARE";
  if (v.startsWith("asset") || v.startsWith("capital")) return "ASSET";
  if (v.startsWith("service")) return "SERVICE";
  if (v === "fg" || v.startsWith("finish")) return "FG";
  if (v === "wip" || v.startsWith("semi")) return "WIP";
  const direct = ITEM_TYPES.find((t) => norm(t) === v);
  return direct || fallback;
}

const ALL_NEW = "*";

/**
 * Shows what an item import would do, changing nothing.
 *
 * `mapping` carries the person's choices from the screen: which master unit a
 * sheet unit means, and which material group's series new items without a
 * code are numbered in (per value of the sheet's group or store column).
 */
export async function previewItems({ buffer, sheet, defaultType = "RAW", mapping, asProducts = false, productStatus = "DRAFT" }) {
  const parsedSheet = parseWorkbook(buffer, { sheet, mode: "items" });
  const map = readMapping(mapping);
  const MaterialGroup = mongoose.model("MaterialGroup");
  const Tax = mongoose.models.Tax;
  const [uoms, groups, taxes] = await Promise.all([
    Uom.find({ isActive: true }).select("code name").lean(),
    MaterialGroup.find({ isActive: { $ne: false } }).select("code name codePrefix digits").lean(),
    asProducts && Tax ? Tax.find({ isActive: { $ne: false } }).select("code name rate type").lean() : [],
  ]);
  /* A product list without a unit column is in numbers, as every product is sold. */
  const productUnit = asProducts && !parsedSheet.columns.uom ? uoms.find((u) => norm(u.code) === "nos") || null : null;
  const taxFor = (rate) => (rate == null ? null : taxes.find((t) => Number(t.rate) === Number(rate)) || null);
  const status = readStatus(productStatus, "DRAFT");

  const rows = parsedSheet.rows.map((raw, i) => {
    const r = readRow(raw, parsedSheet.columns, i);
    r.unit = r.uom ? resolveUnit(r.uom, uoms, map.units) : { uom: productUnit, via: productUnit ? "DEFAULT" : null };
    r.uomCode = r.unit.uom?.code;
    r.specSheet = asProducts ? specSheetOf(raw, parsedSheet.headers) : [];
    return r;
  });
  const matched = await matchRows(rows, { codeOnly: asProducts, master: asProducts ? "products" : "materials" });

  /* New items with no code take the next code in a material group's series —
     chosen per value of the sheet's group column, or of its store column. */
  const groupField = parsedSheet.columns.group ? "group" : parsedSheet.columns.warehouse ? "warehouse" : null;
  const groupKey = (r) => (groupField && r[groupField]) || ALL_NEW;

  const firstSeen = new Map();
  const nameSeen = new Map();
  const plan = matched.map((r) => {
    const p = problemList();
    const warnings = [];
    const resolvedUom = r.unit.uom;

    if (!r.sku && !r.name) p.add("NO_ID", "No item code or description on this row");
    if (looksLikeNote(r.name)) p.add("NOTE", "A note in the register (a struck line, or a place with no item), not an item");
    if (r.uom && !resolvedUom) {
      p.add(
        r.unit.uncertain ? "UNIT_UNCERTAIN" : "UNIT_UNKNOWN",
        r.unit.uncertain
          ? `Unit "${r.uom}" is marked uncertain — choose it under "Units in the sheet", or correct the sheet`
          : `Unit "${r.uom}" is not on the unit master — choose one under "Units in the sheet", or add it under Masters › Units`,
      );
    }
    /* A person can say "this is a different item" — then it is created, never matched by guess. */
    /* Only by name: a code that is already the other master's is that row, not a new one. */
    const otherByName = r.match === "OTHER_MASTER" && r.via === "name";
    const confirmedNew = map.asNew.has(r.row) && (["AMBIGUOUS", "PARTIAL_NAME"].includes(r.match) || otherByName);
    const here = asProducts ? "Product Master" : "Item Master";
    const there = asProducts ? "Item Master" : "Product Master";
    if (confirmedNew) {
      warnings.push(otherByName
        ? `Created in the ${here} — the ${there} has ${r.candidates[0].sku} with the same name; they stay two separate records`
        : `Created as a new item — the master has a similar one: ${r.candidates.slice(0, 2).map((c) => `${c.sku} "${c.name}"`).join(", ")}`);
    } else if (r.match === "OTHER_MASTER") {
      const c = r.candidates[0];
      p.add("OTHER_MASTER", r.via === "code"
        ? (asProducts
          ? `${c.sku} is a raw material in the Item Master — move it with "Add from Item Master" on the Product Master, or give the product its own code`
          : `${c.sku} is a product in the Product Master — this import only changes the Item Master; edit or import products from the Product Master`)
        : `The ${there} already has ${c.sku} "${c.name}" — this import does not touch the ${there}. If this is a different ${asProducts ? "product" : "material"}, create it as a new one`);
    } else if (r.match === "AMBIGUOUS") {
      p.add("AMBIGUOUS", `Several items on the master are called this (${r.candidates.map((c) => `${c.sku} ${c.uom || ""}`.trim()).join(", ")}) — put the item code in the sheet, or create it as a new item`);
    } else if (r.match === "PARTIAL_NAME") {
      const c = r.candidates[0];
      p.add("CLOSE", `Close to ${c.sku} "${c.name}" on the master — if it is the same item put ${c.sku} in the sheet; if not, create it as a new item`);
    }

    const willCreate = !r.item && (confirmedNew || !["AMBIGUOUS", "PARTIAL_NAME", "OTHER_MASTER"].includes(r.match));
    /* The sheet's own Material Group column, for any material row — not only the
       new rows that take a code from it. A row that brings its own code, or an
       item already on the master with no group yet, is filed in it too. */
    const sheetGroup = !asProducts && r.group ? resolveMaster(r.group, groups, map.groups).record : null;
    let codeFrom = null;
    if (willCreate) {
      if (!r.sku && asProducts) {
        p.add("NO_CODE", "A product needs its code — Product Master codes are not generated");
      } else if (!r.sku) {
        const g = resolveMaster(groupKey(r) === ALL_NEW ? "" : groupKey(r), groups, map.groups);
        const chosen = g.record || (map.groups[ALL_NEW] && groups.find((x) => String(x._id) === String(map.groups[ALL_NEW])));
        if (chosen) codeFrom = { _id: chosen._id, code: chosen.code, name: chosen.name, prefix: chosen.codePrefix || "RM", via: g.record ? g.via : "MAPPED" };
        else p.add("NO_GROUP", "Choose the material group whose series numbers this new item (under \"Codes for new items\")");
      }
      if (!r.name) p.add("NO_NAME", "A new item needs a description");
      if (!resolvedUom && !r.uom) p.add("NO_UNIT", "A new item needs a unit — add a UOM column");
    }

    /* An import never changes an existing item's stock unit: every balance and
       ledger row is in it. A different unit is a different item, or a slip. */
    if (r.item && resolvedUom && r.item.uom && String(r.item.uom._id) !== String(resolvedUom._id)) {
      p.add("UNIT_MISMATCH", `On the master ${r.item.sku} is in ${r.item.uom.code}; the sheet says ${r.uom}. An import does not change an item's unit`);
    }

    /* Twice in one file: the second would create a duplicate item. */
    const identity = r.item ? `item:${r.item._id}` : `new:${nameKey(r.name)}:${resolvedUom?._id || r.uom}`;
    if (r.sku || r.name) {
      if (firstSeen.has(identity)) p.add("DUPLICATE", `Same item as row ${firstSeen.get(identity)}`);
      else firstSeen.set(identity, r.row);
    }
    if (willCreate && r.name) {
      const other = nameSeen.get(nameKey(r.name));
      if (other && other.unit !== (resolvedUom?.code || r.uom)) warnings.push(`Row ${other.row} has the same name in ${other.unit} — they become two items`);
      else if (!other) nameSeen.set(nameKey(r.name), { row: r.row, unit: resolvedUom?.code || r.uom });
    }
    if (/\?/.test(r.name) && !p.list.length) warnings.push("The name has a \"?\" — check it before importing");

    const isType = r.category && readType(r.category, null);
    const tax = asProducts ? taxFor(r.gst) : null;
    if (asProducts && r.gst != null && !tax) warnings.push(`No tax of GST ${r.gst}% on the tax master — set the tax on the product`);
    const fields = asProducts
      ? {
          /* On a product list the price is what it sells at; its cost comes from costing. */
          sellingPrice: r.sellingPrice ?? (parsedSheet.columns.sellingPrice ? null : r.rate),
          hsnSac: r.hsnSac || null,
          tax: tax?._id || null,
          category: !isType && r.category ? r.category.slice(0, 80) : null,
          subCategory: r.subCategory ? r.subCategory.slice(0, 80) : null,
          specifications: r.specifications || null,
          specSheet: r.specSheet.length ? r.specSheet : null,
          reorderLevel: r.reorderLevel,
          minStock: r.minStock,
          maxStock: r.maxStock,
        }
      : {
          reorderLevel: r.reorderLevel,
          reorderQty: r.reorderQty,
          minStock: r.minStock,
          maxStock: r.maxStock,
          hsnSac: r.hsnSac || null,
          leadTimeDays: r.leadTimeDays,
          standardCost: r.rate,
          /* A material's Specifications column ("Make: SIEMENS/SCHNEIDER · Cat. no.: …") is kept as its
             description — the makes are on the item, not in its name (round 115). It used to be dropped. */
          description: r.specifications ? String(r.specifications).replace(/\s+/g, " ").trim().slice(0, 1000) : null,
        };
    if (r.item && !asProducts && sheetGroup) {
      if (!r.item.materialGroup) fields.materialGroup = sheetGroup._id;
      else if (String(r.item.materialGroup) !== String(sheetGroup._id)) {
        warnings.push(`On the master ${r.item.sku} is in another material group; the sheet says ${sheetGroup.code} — its group is not changed by an import (use "Set group" on the Item Master)`);
      }
    }
    const same = (k, v) => (k === "specSheet"
      ? JSON.stringify((r.item.specSheet || []).map((x) => [x.label, x.value])) === JSON.stringify(v.map((x) => [x.label, x.value]))
      : String(r.item[k] ?? "") === String(v));
    /* What an update would actually change — nothing, for most rows of a count sheet. */
    const changes = r.item
      ? Object.entries(fields).filter(([k, v]) => v != null && v !== "" && !same(k, v)).map(([k]) => k)
      : [];
    /* What the sheet says about sales, production and status — applied when the cell says something. */
    const manufactured = r.manufactured ?? (readType(r.type, defaultType) === "FG");
    /* Only products reach here: a raw material named by code is OTHER_MASTER above, never moved by an import. */
    if (asProducts && r.item) {
      if (r.saleable != null) fields.isSaleable = r.saleable;
      if (r.manufactured != null) fields.isManufactured = r.manufactured;
      if (readStatus(r.status, null)) fields.productStatus = readStatus(r.status, null);
      for (const k of ["isSaleable", "isManufactured", "productStatus"]) {
        if (k in fields && String(r.item[k] ?? "") !== String(fields[k]) && !changes.includes(k)) changes.push(k);
      }
    }

    return {
      row: r.row,
      sku: r.sku || r.item?.sku || "",
      name: r.name || r.item?.name || "",
      match: r.match,
      /* OTHER_MASTER: "code" (that row itself) or "name" (a different row may be meant). */
      via: r.via || null,
      candidates: r.candidates,
      action: p.list.length ? "SKIP" : willCreate ? "CREATE" : changes.length ? "UPDATE" : "KEEP",
      reason: p.codes[0] || null,
      type: readType(r.type, defaultType),
      /* A count sheet's "NOT IN PHYSICAL COUNT – Fasteners" is a note about the count; the category is "Fasteners". */
      category: !isType && r.category ? r.category.replace(/^\s*not\s+in\s+(the\s+)?physical\s+count\s*[–—:-]\s*/i, "").slice(0, 80) || null : null,
      product: asProducts && !r.item ? { status: readStatus(r.status, status), manufactured, saleable: r.saleable ?? true } : null,
      uom: resolvedUom ? { _id: resolvedUom._id, code: resolvedUom.code } : null,
      sheetUom: r.uom || "",
      codeFrom,
      /* The group a new row is filed in: its code series, or the sheet's group when it brings its own code. */
      groupId: willCreate ? (codeFrom?._id || sheetGroup?._id || null) : null,
      groupValue: willCreate && !r.sku ? groupKey(r) : null,
      itemId: r.item?._id || null,
      currentStandardCost: !asProducts && r.item ? (r.item.standardCost ?? null) : null,
      proposedStandardCost: !asProducts ? (fields.standardCost ?? null) : null,
      fields,
      changes,
      problems: p.list,
      warnings,
    };
  });

  const needCode = plan.filter((x) => x.groupValue && !["NOTE", "NO_ID"].includes(x.reason));
  const groupMapping = distinct(needCode, (x) => x.groupValue).map(({ value, rows: n }) => {
    const g = value === ALL_NEW ? { record: null, via: null } : resolveMaster(value, groups, map.groups);
    const chosen = g.record || (map.groups[value] && groups.find((x) => String(x._id) === String(map.groups[value])));
    return {
      value,
      label: value === ALL_NEW ? "All new items" : value,
      rows: n,
      group: chosen ? { _id: chosen._id, code: chosen.code, name: chosen.name, prefix: chosen.codePrefix || "RM" } : null,
      via: g.record ? g.via : chosen ? "MAPPED" : null,
    };
  });

  return {
    sheet: parsedSheet.sheet,
    sheetNames: parsedSheet.sheetNames,
    sheets: parsedSheet.sheets,
    headerRow: parsedSheet.headerRow,
    columns: parsedSheet.columns,
    headers: parsedSheet.headers,
    mapping: { units: unitMapping(rows), groups: groupMapping, groupColumn: groupField ? parsedSheet.columns[groupField] : null },
    summary: {
      total: plan.length,
      create: plan.filter((p) => p.action === "CREATE").length,
      update: plan.filter((p) => p.action === "UPDATE").length,
      keep: plan.filter((p) => p.action === "KEEP").length,
      skip: plan.filter((p) => p.action === "SKIP").length,
      warnings: plan.filter((p) => p.warnings.length).length,
    },
    reasons: reasonSummary(plan),
    rows: plan,
    notes: asProducts && parsedSheet.headers.some((h) => /^voltage( ?ratio)?$/.test(norm(h)) || norm(h) === "voltageratio")
      ? ["The Voltage ratio column is not imported: voltage ratio is written on each quotation line, not on the product."]
      : [],
  };
}

/**
 * Writes the item import.
 *
 * Only rows the preview marked CREATE or UPDATE are written, and `rows` can
 * narrow that further — the operator reviews the preview and deselects what
 * they do not want. An update never blanks a field the sheet left empty:
 * a missing column means "the sheet had nothing to say", not "set this to zero",
 * and a supplier list that omits reorder levels must not wipe the ones the
 * plant spent a year tuning. Nor does it change an item's unit.
 *
 * One item import runs at a time: two people sending the same new names at
 * once would otherwise both see them as new and create each twice.
 */
export async function commitItems({ buffer, sheet, defaultType = "RAW", mapping, asProducts = false, productStatus = "DRAFT", rows: selected, sourceFilename, actor }) {
  return withLock("import:items", async () => {
    const preview = await previewItems({ buffer, sheet, defaultType, mapping, asProducts, productStatus });
    const wanted = selected?.length ? new Set(selected.map(Number)) : null;

    const todo = preview.rows.filter(
      (r) => (r.action === "CREATE" || r.action === "UPDATE") && (!wanted || wanted.has(r.row)),
    );
    if (!todo.length) {
      throw badRequest(
        preview.summary.keep && !preview.summary.create && !preview.summary.update
          ? "Every item in that sheet is already on the master with nothing to change."
          : "Nothing in that sheet is ready to import. Check the preview for what is blocking each row.",
      );
    }

    /* Codes for new items without one, reserved per group in one block each. */
    const byGroup = new Map();
    for (const r of todo) {
      if (r.action !== "CREATE" || r.sku) continue;
      const k = String(r.codeFrom._id);
      byGroup.set(k, [...(byGroup.get(k) || []), r]);
    }
    for (const [groupId, list] of byGroup) {
      const { codes } = await reserveItemCodes(groupId, list.length);
      list.forEach((r, i) => { r.newSku = codes[i]; });
    }

    const created = [];
    const updated = [];

    for (const r of todo) {
      const set = {};
      for (const field of r.action === "UPDATE" ? r.changes : Object.keys(r.fields)) {
        const value = r.fields[field];
        if (value != null && value !== "") set[field] = value;
      }

      if (r.action === "CREATE") {
        const doc = await Item.create({
          sku: (r.sku || r.newSku).toUpperCase(),
          name: r.name,
          type: r.type,
          uom: r.uom._id,
          ...(r.groupId ? { materialGroup: r.groupId } : {}),
          ...(r.category ? { category: r.category } : {}),
          /* Product Master rows: on the master, saleable, in the status chosen for the import. */
          ...(r.product
            ? { isProduct: true, isSaleable: r.product.saleable, isManufactured: r.product.manufactured, productStatus: r.product.status, description: set.specifications || r.name }
            : {}),
          createdBy: actor?._id,
          ...set,
        });
        created.push({ row: r.row, _id: doc._id, sku: doc.sku });
      } else {
        set.updatedBy = actor?._id;
        await Item.updateOne({ _id: r.itemId }, { $set: set });
        updated.push({ row: r.row, _id: r.itemId, sku: r.sku });
      }
    }

    const archived = await archiveSheet({
      buffer,
      filename: sourceFilename,
      entityType: "Item",
      actor,
      notes: `${created.length} created, ${updated.length} updated (sheet "${preview.sheet}")`,
    });

    await recordAudit({
      action: "IMPORT",
      module: "inventory",
      entityType: "Item",
      actor,
      message:
        `Item import from spreadsheet (sheet "${preview.sheet}") — ${created.length} created, ${updated.length} updated, ${preview.summary.keep} already on the master` +
        (archived ? ` (source archived as ${archived._id})` : " (source sheet not archived)"),
    });

    return {
      created,
      updated,
      kept: preview.summary.keep,
      skipped: preview.rows.filter((r) => r.action === "SKIP").length,
      sheet: preview.sheet,
      archived: archived?._id,
    };
  }, { ttlMs: 15 * 60_000, waitMs: 20_000, busyMessage: "Another item import is running — try again when it has finished." });
}

/* -------------------------------------------------------------------------- *
 * Opening stock
 * -------------------------------------------------------------------------- */

/*
 * Has this item ever moved in this warehouse? The question the whole safety of
 * this feature rests on. An item with a ledger row has a history, and an
 * opening balance posted behind a history is not an opening balance — it is an
 * undocumented adjustment that makes every valuation since wrong. Asked per
 * item per warehouse, not per plant, because a second warehouse commissioned
 * next year legitimately gets its own opening balance.
 */

/** Shows what an opening-stock import would post, changing nothing. */
export async function previewOpeningStock({ buffer, sheet, warehouse: defaultWarehouse, mapping }) {
  const parsedSheet = parseWorkbook(buffer, { sheet, mode: "opening" });
  const map = readMapping(mapping);
  const [uoms, warehouses] = await Promise.all([
    Uom.find({ isActive: true }).select("code name").lean(),
    Warehouse.find({ isActive: true }).select("code name").lean(),
  ]);
  const fallback = defaultWarehouse
    ? warehouses.find((w) => String(w._id) === String(defaultWarehouse))
    : null;

  const rows = parsedSheet.rows.map((raw, i) => {
    const r = readRow(raw, parsedSheet.columns, i);
    r.unit = resolveUnit(r.uom, uoms, map.units);
    r.uomCode = r.unit.uom?.code;
    r.wh = r.warehouse ? resolveMaster(r.warehouse, warehouses, map.warehouses) : { record: fallback || null, via: fallback ? "DEFAULT" : null };
    return r;
  });
  const matched = await matchRows(rows);

  /* Every item × warehouse that already has ledger history, in one read — asked
     row by row, an 872-line count sheet was 872 round trips per preview. */
  const itemIds = [...new Set(matched.filter((r) => r.item).map((r) => String(r.item._id)))];
  const whIds = [...new Set(matched.filter((r) => r.wh.record).map((r) => String(r.wh.record._id)))];
  const histories = new Map();
  if (itemIds.length && whIds.length) {
    const seen = await StockLedgerEntry.aggregate([
      { $match: { item: { $in: itemIds.map((id) => new mongoose.Types.ObjectId(id)) }, warehouse: { $in: whIds.map((id) => new mongoose.Types.ObjectId(id)) } } },
      { $sort: { _id: 1 } },
      { $group: { _id: { item: "$item", warehouse: "$warehouse" }, movementType: { $first: "$movementType" }, opening: { $max: { $cond: [{ $eq: ["$movementType", "OPENING"] }, 1, 0] } } } },
    ]);
    for (const h of seen) histories.set(`${h._id.item}:${h._id.warehouse}`, { movementType: h.opening ? "OPENING" : h.movementType });
  }

  const firstSeen = new Map();
  const plan = [];
  for (const r of matched) {
    const p = problemList();

    if (looksLikeNote(r.name)) p.add("NOTE", "A note in the register (a struck line, or a place with no item), not an item");
    else if (!r.item) {
      if (r.match === "AMBIGUOUS") p.add("AMBIGUOUS", "Several items match — use the item code instead");
      else if (r.match === "PARTIAL_NAME") p.add("CLOSE", `Not on the master by this name — close to ${r.candidates[0].sku} "${r.candidates[0].name}". Stock is never posted to a guessed item; put the code in the sheet`);
      else p.add("NOT_ON_MASTER", "No such item on the master. Import the item list first.");
    }
    if (r.uom && !r.unit.uom) {
      p.add(r.unit.uncertain ? "UNIT_UNCERTAIN" : "UNIT_UNKNOWN", r.unit.uncertain
        ? `Unit "${r.uom}" is marked uncertain — confirm it under "Units in the sheet"`
        : `Unit "${r.uom}" is not on the unit master`);
    } else if (r.item && r.unit.uom && r.item.uom && String(r.item.uom._id) !== String(r.unit.uom._id)) {
      p.add("UNIT_MISMATCH", `The sheet counts in ${r.uom}; ${r.item.sku} is stocked in ${r.item.uom.code}`);
    }
    if (r.status && UNSETTLED.test(r.status)) p.add("UNSETTLED", `Marked "${r.status}" in the sheet — settle the count before posting it`);

    if (r.quantity == null) p.add("NO_QTY", "No quantity on this row");
    else if (r.quantity < 0) p.add("NEGATIVE", "Opening quantity cannot be negative");
    else if (r.quantity === 0) p.add("ZERO", "Zero — nothing to post");

    const wh = r.wh.record;
    if (!wh) {
      p.add("NO_WAREHOUSE", r.warehouse
        ? `Warehouse "${r.warehouse}" is not on the master — choose it under "Stores in the sheet"`
        : "No warehouse on this row and none chosen for the import");
    }

    /* The same item twice for one warehouse would be counted twice. */
    if (r.item && wh) {
      const k = `${r.item._id}:${wh._id}:${r.batchNo || ""}`;
      if (firstSeen.has(k)) p.add("DUPLICATE", `Same item and warehouse as row ${firstSeen.get(k)} — it would be counted twice`);
      else firstSeen.set(k, r.row);
    }

    /* The check that matters. Reported per row so the operator sees exactly
       which items are already trading rather than a single refusal for the
       whole file. */
    let history = null;
    if (r.item && wh) {
      history = histories.get(`${r.item._id}:${wh._id}`) || null;
      if (history) {
        p.add(
          history.movementType === "OPENING" ? "ALREADY_OPENED" : "ALREADY_TRADING",
          history.movementType === "OPENING"
            ? "Opening stock has already been set for this item here"
            : "This item has already moved in this warehouse — post an adjustment, not an opening balance",
        );
      }
    }

    plan.push({
      row: r.row,
      sku: r.item?.sku || r.sku,
      name: r.item?.name || r.name,
      itemId: r.item?._id || null,
      match: r.match,
      candidates: r.candidates,
      warehouse: wh ? { _id: wh._id, code: wh.code } : null,
      batchNo: r.batchNo || "",
      quantity: r.quantity,
      uom: r.item?.uom?.code || r.uomCode || r.uom || "",
      rate: r.rate ?? 0,
      value: round((r.quantity || 0) * (r.rate ?? 0), 2),
      hasHistory: Boolean(history),
      /* Only the history check can be overridden; every other problem is final. */
      forceable: Boolean(history) && p.codes.every((c) => c === "ALREADY_OPENED" || c === "ALREADY_TRADING"),
      action: p.list.length ? "SKIP" : "POST",
      reason: p.codes[0] || null,
      problems: p.list,
      warnings: [],
    });
  }

  const postable = plan.filter((p) => p.action === "POST");
  const storeValues = distinct(rows, (r) => r.warehouse).map(({ value, rows: n }) => {
    const r = rows.find((x) => x.warehouse === value);
    return { value, rows: n, warehouse: r.wh.record ? { _id: r.wh.record._id, code: r.wh.record.code, name: r.wh.record.name } : null, via: r.wh.via };
  });

  return {
    sheet: parsedSheet.sheet,
    sheetNames: parsedSheet.sheetNames,
    sheets: parsedSheet.sheets,
    headerRow: parsedSheet.headerRow,
    columns: parsedSheet.columns,
    headers: parsedSheet.headers,
    mapping: { units: unitMapping(rows), warehouses: storeValues, warehouseColumn: parsedSheet.columns.warehouse || null },
    summary: {
      total: plan.length,
      post: postable.length,
      skip: plan.length - postable.length,
      zero: plan.filter((p) => p.reason === "ZERO").length,
      alreadyTrading: plan.filter((p) => p.hasHistory).length,
      totalValue: round(postable.reduce((s, p) => s + p.value, 0), 2),
    },
    reasons: reasonSummary(plan),
    rows: plan,
  };
}

/**
 * Posts the opening balances.
 *
 * All or nothing where the database allows it. A half-posted opening balance is
 * the worst outcome available — worse than a failure, because a failure is
 * obvious and a half-posted opening looks like a completed one. On a replica set
 * this runs in a transaction; on standalone mongod, which is what this plant
 * runs, it validates every row first and posts only once nothing can refuse.
 *
 * `force` exists for the one real case: a plant that imported a wrong file
 * ten minutes ago and has an administrator standing over it. It is per request,
 * never a default, and it is recorded in the audit message.
 */
export async function commitOpeningStock({
  buffer,
  sheet,
  warehouse: defaultWarehouse,
  mapping,
  rows: selected,
  asOf,
  force = false,
  sourceFilename,
  actor,
}) {
  const preview = await previewOpeningStock({ buffer, sheet, warehouse: defaultWarehouse, mapping });
  const wanted = selected?.length ? new Set(selected.map(Number)) : null;

  const todo = preview.rows.filter((r) => {
    if (wanted && !wanted.has(r.row)) return false;
    if (r.action === "POST") return true;
    /* force only forgives the history check. A row with no item, no quantity, no
       warehouse, a unit that differs or a repeat in the file is not a judgement
       call — it is unpostable. */
    return force && r.forceable;
  });

  if (!todo.length) {
    throw badRequest(
      preview.summary.alreadyTrading > 0
        ? `Nothing to post. ${preview.summary.alreadyTrading} of these items have already moved in that warehouse — opening stock can only be set before an item starts trading.`
        : "Nothing in that sheet is ready to post. Check the preview for what is blocking each row.",
    );
  }

  const forced = todo.filter((r) => r.hasHistory);
  if (forced.length && !force) {
    throw conflict(`${forced.length} of these items already have stock movement behind them.`);
  }

  const session = await mongoose.startSession();
  const postedAt = asOf ? new Date(asOf) : new Date();
  const reference = `OPENING/${postedAt.getFullYear()}`;
  const posted = [];

  try {
    const run = async (s) => {
      for (const r of todo) {
        const entry = await postMovementLine(
          {
            item: r.itemId,
            warehouse: r.warehouse._id,
            batchNo: r.batchNo,
            direction: "IN",
            quantity: r.quantity,
            unitCost: r.rate,
            movementType: "OPENING",
            referenceType: "OpeningStock",
            referenceNumber: reference,
            user: actor,
            remarks: r.hasHistory ? "Opening balance posted over existing history" : "Opening balance",
          },
          s,
        );
        posted.push({ row: r.row, sku: r.sku, quantity: r.quantity, entry: entry._id });
      }
    };

    /* Standalone mongod cannot start a transaction; rather than branch on the
       deployment, try and fall back. The per-row validation in the preview is
       what actually protects the standalone case. */
    try {
      await session.withTransaction(() => run(session));
    } catch (err) {
      if (!/replica set|Transaction numbers/i.test(err.message || "")) throw err;
      posted.length = 0;
      await run(null);
    }
  } finally {
    await session.endSession();
  }

  const archived = await archiveSheet({
    buffer,
    filename: sourceFilename,
    entityType: "OpeningStock",
    actor,
    notes: `Opening stock ${reference} — ${posted.length} balance(s)`,
  });

  await recordAudit({
    action: "IMPORT",
    module: "inventory",
    entityType: "OpeningStock",
    entityNumber: reference,
    actor,
    message:
      `Opening stock posted for ${posted.length} item(s), value ` +
      `${round(todo.reduce((s, r) => s + (r.quantity || 0) * (r.rate || 0), 2), 2)}` +
      (forced.length ? ` — ${forced.length} posted over existing history by explicit override` : "") +
      (archived ? ` (source archived as ${archived._id})` : " (source sheet not archived)"),
  });

  return {
    reference,
    posted,
    postedAt,
    forcedCount: forced.length,
    skipped: preview.rows.length - todo.length,
    archived: archived?._id,
  };
}

export default {
  parseWorkbook,
  exportStock,
  previewItems,
  commitItems,
  previewOpeningStock,
  commitOpeningStock,
};
