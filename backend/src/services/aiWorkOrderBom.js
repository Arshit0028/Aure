import { readPanelSheet } from './panelBoq.js';
import { compatible, panelWarning } from './panelChecks.js';
import { materialScope, materialIndex, insertMaterial } from './plantMaterial.js';
import XLSX from "xlsx";
import mongoose from "mongoose";
import { Item, Uom, Bom, WorkOrder } from "../models/index.js";
import { MaterialAlias } from "../models/materialAlias.js";
import { inspectBomSheet, materialNameKey, stockUnitKey, readRate } from "./bomIngest.js";
import { groqEnabled, groqRespond } from "./groqAI.js";
import { availableQtyMany } from "./stockService.js";
import { explodeBom } from "./bomRequirement.js";
import { checkChange } from "./woBomDecision.js";
import { fingerprint, bomNumberFor, findIdenticalBom } from "./bomNumbering.js";
import { recordAudit } from "./audit.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";

/**
 * AI-assisted free-format Work Order BOM import & Plant Item Master auto-matcher.
 *
 * Designed so production / design teams can upload ANY Excel (.xlsx/.xls), CSV,
 * or PDF BOM directly on a Work Order without reformatting it to a rigid template:
 *
 *   1. Reads arbitrary spreadsheet layouts (via structured table detection + Groq AI
 *      free-format extraction + content-signature heuristic fallback) and PDFs (via
 *      local PDF extraction + Groq AI).
 *   2. Checks every extracted component against the active plant's Item Master:
 *        - Exact SKU -> Normalised SKU -> Plant MaterialAlias -> Exact normalised name
 *          (auto-resolving duplicate Item Master entries cleanly & surfacing them)
 *          -> High-confidence dimension-safe token name match -> Groq AI semantic
 *          name match against top lexical candidates from the plant's Item Master.
 *   3. Merges duplicate rows within the uploaded BOM automatically (summing quantities
 *      instead of refusing the file with "item is listed twice").
 *   4. Attaches the resulting BOM directly onto the Work Order, creates/reuses an
 *      order-linked Bom record, and automatically updates the linked OrderPackage.
 */

const S = (v) => String(v?._id ?? v ?? "");
const isId = (v) => /^[a-f0-9]{24}$/i.test(S(v));
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const CLOSED_WO = ["COMPLETED", "CLOSED", "CANCELLED"];

const skuKey = (s) =>
  String(s || "")
    .toUpperCase()
    .replace(/[\s\-_./]/g, "");

const UOM_TOKENS = new Set([
  "NOS", "NO", "PCS", "PC", "EA", "EACH", "UNIT", "UNITS", "SET", "SETS", "PAIR", "PAIRS",
  "KG", "KGS", "G", "GM", "GMS", "GRAM", "GRAMS", "MT", "TON", "TONS",
  "M", "MTR", "MTRS", "METER", "METERS", "METRE", "METRES", "MM", "CM", "FT", "SQM", "SQFT", "RMT",
  "L", "LTR", "LTRS", "LITRE", "LITRES", "LITER", "LITERS", "ML",
  "ROLL", "ROLLS", "PKT", "PKTS", "PCK", "BOX", "BAG", "BAGS", "TIN", "DRUM", "CAN", "BOTTLE", "SHEET", "SHEETS", "LENGTH", "LOT",
]);

const SKIP_LABEL_RE = /^(?:grand\s*total|sub\s*-?\s*total|total|net\s*total|gst|cgst|sgst|igst|tax|freight|packing|labour|labor|overhead|margin|discount|profit|terms\s*&?\s*conditions|notes?|remarks?|prepared\s*by|approved\s*by|checked\s*by|bill\s*of\s*material)/i;

const NUMBER_CELL_RE = /^-?(?:₹|rs\.?|inr)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(?:[a-z.%]{0,6})?$/i;

function parseNumber(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  const s = String(val ?? "").trim();
  if (!s) return NaN;
  const cleaned = s.replace(/,/g, "").replace(/^(?:₹|rs\.?|inr)\s*/i, "");
  const m = cleaned.match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))(?:\s*[A-Za-z.%]{0,6})?$/);
  return m ? Number(m[1]) : NaN;
}

function isPdfBuffer(buffer, filename = "") {
  if (/\.pdf$/i.test(String(filename || ""))) return true;
  if (Buffer.isBuffer(buffer) && buffer.length >= 5) {
    return buffer.subarray(0, 16).toString("latin1").includes("%PDF-");
  }
  return false;
}

/**
 * Extracts numeric/dimensional tokens (e.g., "12", "3", "32A", "304", "1/2", "M12")
 * so fuzzy/AI matching never confuses different ratings, gauges, or dimensions.
 */
export function extractSpecTokens(text) {
  const s = String(text || "")
    .toUpperCase()
    .normalize("NFKC")
    .replace(/[×]/g, "X")
    .replace(/\bBI[\s-]*METALLIC\b/g, "BIMETALLIC")
    .replace(/\bM[\s-]+(?=\d)/g, "M");
  const words = new Set(s.match(/[A-Z]+|\d+(?:[./]\d+)?/g) || []);
  const dims = new Set(s.match(/\d+(?:[./]\d+)?(?:[A-Z]{1,4})?/g) || []);
  return { words, dims };
}

function looksLikeCode(val) {
  const s = String(val || "").trim();
  if (!s || s.length < 3 || s.length > 36 || /\s{2,}/.test(s)) return false;
  if (/^\d+$/.test(s)) return false; // pure serial number
  return /^[A-Z0-9][A-Z0-9\-_./]{2,}$/i.test(s) && /\d/.test(s);
}

/**
 * Heuristic free-format extractor for any spreadsheet sheet whose headers don't match
 * standard aliases. Infers item/description, quantity, UOM, code, and rate columns from
 * cell value distributions. Pure and deterministic — works offline and in tests.
 */
export function extractHeuristicRowsFromGrid(grid = [], sheetName = "Sheet1") {
  const nonEmpty = grid
    .map((cells, idx) => ({
      row: idx + 1,
      cells: (Array.isArray(cells) ? cells : []).map((c) => String(c ?? "").replace(/\s+/g, " ").trim()),
    }))
    .filter((r) => r.cells.some(Boolean));
  if (!nonEmpty.length) return { rows: [], skipped: [], sheet: sheetName, method: "HEURISTIC" };

  const maxCols = Math.min(25, Math.max(...nonEmpty.map((r) => r.cells.length)));
  const stats = Array.from({ length: maxCols }, (_, col) => ({
    col,
    nonEmpty: 0,
    numeric: 0,
    serialLike: 0,
    uomLike: 0,
    codeLike: 0,
    textChars: 0,
    textRows: 0,
    nums: [],
  }));

  for (const r of nonEmpty) {
    for (let c = 0; c < maxCols; c += 1) {
      const v = r.cells[c] || "";
      if (!v) continue;
      const st = stats[c];
      st.nonEmpty += 1;
      const up = v.toUpperCase().replace(/\.$/, "");
      if (UOM_TOKENS.has(up)) {
        st.uomLike += 1;
        continue;
      }
      const n = parseNumber(v);
      if (Number.isFinite(n) && NUMBER_CELL_RE.test(v)) {
        st.numeric += 1;
        st.nums.push(n);
        if (Number.isInteger(n) && n >= 1 && n <= nonEmpty.length + 5) st.serialLike += 1;
        continue;
      }
      if (looksLikeCode(v) && v.length <= 24) st.codeLike += 1;
      if (/[a-zA-Z]{2,}/.test(v)) {
        st.textRows += 1;
        st.textChars += v.length;
      }
    }
  }

  /* Pick description column: highest total text chars across rows. */
  const textCandidates = stats
    .filter((s) => s.textRows >= Math.max(1, Math.floor(nonEmpty.length * 0.25)))
    .sort((a, b) => b.textChars - a.textChars);
  const nameCol = textCandidates[0]?.col ?? -1;
  const specCol =
    textCandidates.length > 1 &&
    textCandidates[1].col !== nameCol &&
    textCandidates[1].textRows >= Math.max(1, Math.floor(textCandidates[0].textRows * 0.5)) &&
    textCandidates[1].codeLike < textCandidates[1].nonEmpty * 0.6
      ? textCandidates[1].col
      : -1;

  /* Pick UOM column: highest count of known UOM tokens. */
  const uomCol = stats
    .filter((s) => s.col !== nameCol && s.uomLike >= Math.max(1, Math.floor(nonEmpty.length * 0.25)))
    .sort((a, b) => b.uomLike - a.uomLike)[0]?.col ?? -1;

  /* Pick SKU/code column: alphanumeric codes distinct from description. */
  const codeCol = stats
    .filter((s) => s.col !== nameCol && s.col !== specCol && s.col !== uomCol && s.codeLike >= Math.max(2, Math.floor(nonEmpty.length * 0.3)))
    .sort((a, b) => b.codeLike - a.codeLike)[0]?.col ?? -1;

  /* Pick quantity column: numeric column that is NOT a pure 1..N serial column in col 0. */
  const isSequentialSerial = (st) => {
    if (st.col > 1 || st.nums.length < 3) return false;
    let inc = 0;
    for (let i = 1; i < st.nums.length; i += 1) {
      if (st.nums[i] === st.nums[i - 1] + 1) inc += 1;
    }
    return inc >= Math.floor((st.nums.length - 1) * 0.7);
  };
  const numCandidates = stats
    .filter((s) => s.col !== nameCol && s.col !== specCol && s.col !== uomCol && s.col !== codeCol && s.numeric >= Math.max(1, Math.floor(nonEmpty.length * 0.25)) && !isSequentialSerial(s))
    .sort((a, b) => {
      /* Prefer column closest to UOM column, or first non-serial numeric column (usually Qty precedes Rate/Amount). */
      const aNearUom = uomCol >= 0 && Math.abs(a.col - uomCol) === 1 ? 1 : 0;
      const bNearUom = uomCol >= 0 && Math.abs(b.col - uomCol) === 1 ? 1 : 0;
      if (aNearUom !== bNearUom) return bNearUom - aNearUom;
      return a.col - b.col;
    });
  const qtyCol = numCandidates[0]?.col ?? -1;
  const rateCol = numCandidates.length >= 2 ? numCandidates[1].col : -1;

  if (nameCol < 0 || qtyCol < 0) {
    return { rows: [], skipped: [], sheet: sheetName, method: "HEURISTIC" };
  }

  const rows = [];
  const skipped = [];
  for (const r of nonEmpty) {
    const rawNameMain = r.cells[nameCol] || "";
    const rawSpec = specCol >= 0 ? r.cells[specCol] || "" : "";
    const rawCode = codeCol >= 0 ? r.cells[codeCol] || "" : "";
    const qtyVal = parseNumber(r.cells[qtyCol]);
    const rawUom = uomCol >= 0 ? stockUnitKey(r.cells[uomCol]) : "";
    const rate = rateCol >= 0 ? readRate(r.cells[rateCol]) : null;
    const rawName = [rawNameMain, rawSpec].filter(Boolean).join(" — ").trim();

    if (!rawName && !rawCode) continue;
    /* Skip header row itself (non-numeric qty cell) */
    if (!Number.isFinite(qtyVal)) {
      if (rawName) skipped.push({ row: r.row, text: rawName, reason: "header or non-numeric row" });
      continue;
    }
    if (SKIP_LABEL_RE.test(rawNameMain) || SKIP_LABEL_RE.test(rawName)) {
      skipped.push({ row: r.row, text: rawName, reason: "total or summary row" });
      continue;
    }
    if (qtyVal <= 0) {
      skipped.push({ row: r.row, text: rawName || rawCode, reason: "zero quantity" });
      continue;
    }
    rows.push({
      row: r.row,
      rawSku: rawCode,
      rawName,
      rawUom,
      quantity: r3(qtyVal),
      scrapPct: 0,
      rate,
      remarks: "",
    });
  }
  return { rows, skipped, sheet: sheetName, method: "HEURISTIC" };
}

const AI_EXTRACT_SCHEMA = {
  name: "bom_extract",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["rows"],
    properties: {
      rows: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["row", "rawName", "quantity"],
          properties: {
            row: { type: "number" },
            rawSku: { type: "string" },
            rawName: { type: "string" },
            rawUom: { type: "string" },
            quantity: { type: "number" },
            scrapPct: { type: "number" },
            rate: { type: ["number", "null"] },
            remarks: { type: "string" },
          },
        },
      },
    },
  },
};

async function extractRowsWithGroqAI(tableText, filename, { groqFn = groqRespond } = {}) {
  const chunks = [];
  const lines = String(tableText || "").split("\n").filter((l) => l.trim());
  const MAX_CHUNK_CHARS = 18000;
  let current = [];
  let len = 0;
  for (const line of lines) {
    if (len + line.length > MAX_CHUNK_CHARS && current.length) {
      chunks.push(current.join("\n"));
      current = [];
      len = 0;
    }
    current.push(line);
    len += line.length + 1;
  }
  if (current.length) chunks.push(current.join("\n"));

  const extracted = [];
  for (const chunk of chunks.slice(0, 6)) {
    const res = await groqFn({
      system:
        "You are an expert manufacturing BOM (Bill of Materials) extraction engine for an Indian industrial factory ERP. " +
        "Extract EVERY material/component line item from the arbitrary spreadsheet or PDF content provided — regardless of column layout, merged headers, or custom format. " +
        "Rules:\n" +
        "1. Preserve exact item names, sizes, ratings, grades, and dimensions (e.g. 'Copper Strip 12x3mm', 'MCB 32A 4P 10kA', 'SS304 Sheet 1.5mm'). Combine Item + Spec/Size/Make into rawName if they are in separate columns.\n" +
        "2. Put item/part/material code into rawSku ONLY if an explicit code exists; otherwise empty string ''. Do NOT put serial numbers (1, 2, 3...) into rawSku.\n" +
        "3. Extract numeric positive quantity into quantity and unit (KG, NOS, PCS, MTR, LTR, SET, ROLL, PKT, etc.) into rawUom.\n" +
        "4. IGNORE company letterheads, document titles, column header rows, section titles with no quantity, Sub-Total / Grand Total / GST / Labour / Overhead / Packing / Freight / Terms & Conditions rows.\n" +
        "5. Do NOT invent rows or change numbers. Keep the original row number if visible.",
      input: `File: ${filename}\n\n${chunk}`,
      jsonSchema: AI_EXTRACT_SCHEMA,
      temperature: 0,
      maxTokens: 4096,
    });
    const list = Array.isArray(res?.data?.rows) ? res.data.rows : [];
    for (const r of list) {
      const qty = Number(r.quantity);
      const rawName = String(r.rawName || "").trim();
      const rawSku = String(r.rawSku || "").trim();
      if (!rawName && !rawSku) continue;
      if (!(qty > 0) || !Number.isFinite(qty)) continue;
      if (!rawSku && SKIP_LABEL_RE.test(rawName)) continue;
      extracted.push({
        row: Number.isFinite(Number(r.row)) ? Number(r.row) : extracted.length + 1,
        rawSku,
        rawName,
        rawUom: stockUnitKey(r.rawUom || ""),
        quantity: r3(qty),
        scrapPct: Math.max(0, Math.min(99, Number(r.scrapPct) || 0)),
        rate: r.rate != null && Number.isFinite(Number(r.rate)) && Number(r.rate) >= 0 ? Number(r.rate) : null,
        remarks: String(r.remarks || "").trim().slice(0, 200),
      });
    }
  }
  return extracted;
}

/**
 * Extracts raw BOM rows from ANY Excel/CSV workbook without demanding a rigid template.
 */
export async function extractFreeFormatRowsFromWorkbook(buffer, filename = "bom.xlsx", { sheets, useAi = groqEnabled(), groqFn = groqRespond } = {}) {
  let wb;
  try {
    wb = XLSX.read(buffer, { type: "buffer", cellDates: true });
  } catch {
    throw badRequest("That file could not be read as an Excel or CSV file.");
  }
  if (!wb.SheetNames.length) throw badRequest("The uploaded workbook has no worksheets.");

  const names = wb.SheetNames;
  if (sheets != null && (!Array.isArray(sheets) || !sheets.length || sheets.some(n => !names.includes(n))))
    throw badRequest("Select valid worksheets for this work order.");
  const selected = new Set(sheets || names);
  const rows = [], skipped = [], methods = new Set();
  for (const name of names) {
    if (!selected.has(name)) continue;
    const ws = wb.Sheets[name];
    // Only use the feeder parser on panel schedules. Generic templates retain rate and scrap columns.
    const panel = readPanelSheet(ws, name);
    const result = panel && (panel.sections.length || /BOQ|PANEL/i.test(panel.titleRow)) ? {
      extractionMethod: "PANEL", skipped: panel.skipped,
      rows: panel.lines.map(l => ({ row: l.row, rawName: l.description, rawSku: l.catalogueNo,
        rawUom: stockUnitKey(l.uom), make: l.make, quantity: l.qty, remarks: [l.section, l.make].filter(Boolean).join(" · ") })),
    } : await extractWorksheet({ SheetNames: [name], Sheets: wb.Sheets }, filename, useAi, groqFn);
    methods.add(result.extractionMethod);
    for (const r of result.rows) rows.push({ ...r, sheet: name });
    for (const r of result.skipped || []) skipped.push({ ...r, sheet: name });
  }
  return { rows, skipped, sheet: [...selected].join(", "), selected: [...selected], sheetNames: names,
    extractionMethod: [...methods].join(" + ") };
}

async function extractWorksheet(wb, filename, useAi, groqFn) {
  /* 1. Try structured table detection across all sheets first (zero-latency for recognizable headers). */
  const inspected = wb.SheetNames.map((name) => ({ name, ...inspectBomSheet(wb.Sheets[name]) }));
  const structured = inspected
    .filter((s) => s.suitable && s.rows?.length)
    .sort((a, b) => b.fields - a.fields || b.rows.length - a.rows.length)[0];

  if (structured) {
    const cols = structured.columns || {};
    const rows = [];
    const skipped = [...(structured.skipped || [])];
    for (let i = 0; i < structured.rows.length; i += 1) {
      const row = structured.rows[i];
      const at = (field) => (cols[field] ? String(row[cols[field]] ?? "").trim() : "");
      const rawSku = at("sku");
      const rawName = [at("name"), at("name2")].filter(Boolean).join(" — ").trim();
      const sheetRow = row.__row ?? i + 2;
      if (!rawSku && !rawName) continue;
      if (!rawSku && SKIP_LABEL_RE.test(rawName)) {
        skipped.push({ row: sheetRow, text: rawName, reason: "total or summary row" });
        continue;
      }
      const qtyVal = parseNumber(row.__raw?.[cols.quantity] ?? at("quantity"));
      if (!Number.isFinite(qtyVal) || qtyVal <= 0) {
        skipped.push({ row: sheetRow, text: rawName || rawSku, reason: "heading or zero quantity" });
        continue;
      }
      rows.push({
        row: sheetRow,
        rawSku,
        rawName,
        rawUom: stockUnitKey(at("uom")),
        quantity: r3(qtyVal),
        scrapPct: cols.scrapPct ? Math.max(0, Math.min(99, parseNumber(row.__raw?.[cols.scrapPct] ?? at("scrapPct")) || 0)) : 0,
        rate: cols.rate ? readRate(row.__raw?.[cols.rate] ?? row[cols.rate]) : null,
        remarks: at("remarks").slice(0, 200),
      });
    }
    if (rows.length) {
      return {
        rows,
        skipped,
        sheet: structured.name,
        sheetNames: wb.SheetNames,
        extractionMethod: "STRUCTURED_SHEET",
      };
    }
  }

  /* 2. Arbitrary / non-standard Excel layout: pick the richest worksheet. */
  const sheetGrids = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const grid = ws?.["!ref"] ? XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: false, blankrows: false }) : [];
    const nonEmptyCount = grid.filter((r) => Array.isArray(r) && r.some((c) => String(c ?? "").trim())).length;
    return { name, grid, nonEmptyCount };
  }).sort((a, b) => b.nonEmptyCount - a.nonEmptyCount);

  const richest = sheetGrids[0];
  if (!richest || !richest.nonEmptyCount) {
    throw badRequest("No data found in the uploaded spreadsheet.");
  }

  /* 2a. Try Groq AI free-format reader first when enabled. */
  if (useAi) {
    try {
      const serialized = richest.grid
        .slice(0, 350)
        .map((cells, idx) => {
          const clean = (Array.isArray(cells) ? cells : []).map((c) => String(c ?? "").replace(/[\r\n\t]+/g, " ").trim());
          if (!clean.some(Boolean)) return "";
          return `R${idx + 1}: ${clean.slice(0, 18).join(" | ")}`;
        })
        .filter(Boolean)
        .join("\n");
      const aiRows = await extractRowsWithGroqAI(serialized, filename, { groqFn });
      if (aiRows.length) {
        return {
          rows: aiRows,
          skipped: [],
          sheet: richest.name,
          sheetNames: wb.SheetNames,
          extractionMethod: "AI_FREE_FORMAT",
        };
      }
    } catch {
      /* Fall back cleanly to content-signature heuristic extractor */
    }
  }

  /* 2b. Content-signature heuristic fallback (zero format assumptions). */
  const heur = extractHeuristicRowsFromGrid(richest.grid, richest.name);
  if (heur.rows.length) {
    return {
      rows: heur.rows,
      skipped: heur.skipped,
      sheet: richest.name,
      sheetNames: wb.SheetNames,
      extractionMethod: "HEURISTIC_FREE_FORMAT",
    };
  }

  throw badRequest(
    `Could not detect any material lines with quantities in "${filename}". Ensure each BOM row has a material name/code and a positive quantity.`,
  );
}

/**
 * Extracts raw BOM rows from a PDF BOM using local PDF reader + Groq AI (or heuristic fallback).
 */
async function extractFreeFormatRowsFromPdf(buffer, filename = "bom.pdf", { useAi = groqEnabled(), groqFn = groqRespond } = {}) {
  const { extractPdfLocal } = await import("../modules/projects/pdfLocal.js");
  const pdf = await extractPdfLocal(buffer);
  const sheets = Array.isArray(pdf?.sheets) ? pdf.sheets : [];
  if (!sheets.length) {
    throw badRequest("Could not extract readable text from that PDF BOM. Upload a clearer PDF or Excel/CSV file.");
  }

  const combinedText = sheets
    .map((s) => `=== ${s.name || `Page ${s.page || 1}`} ===\n${s.rawText || (s.rows || []).map((r) => r.join(" | ")).join("\n")}`)
    .join("\n\n");

  if (useAi) {
    try {
      const aiRows = await extractRowsWithGroqAI(combinedText, filename, { groqFn });
      if (aiRows.length) {
        return {
          rows: aiRows,
          skipped: [],
          sheet: `PDF (${sheets.length} page${sheets.length === 1 ? "" : "s"})`,
          sheetNames: sheets.map((s) => s.name),
          extractionMethod: "AI_PDF_BOM",
        };
      }
    } catch {
      /* fall through to heuristic grid parser */
    }
  }

  const allGridRows = sheets.flatMap((s) => s.rows || []);
  const heur = extractHeuristicRowsFromGrid(allGridRows, "PDF");
  if (heur.rows.length) {
    return {
      rows: heur.rows,
      skipped: heur.skipped,
      sheet: `PDF (${sheets.length} page${sheets.length === 1 ? "" : "s"})`,
      sheetNames: sheets.map((s) => s.name),
      extractionMethod: "HEURISTIC_PDF_BOM",
    };
  }

  throw badRequest("No BOM component rows could be extracted from that PDF.");
}

const describeItem = (i) => ({
  _id: i._id,
  sku: i.sku,
  name: i.name,
  type: i.type,
  isProduct: Boolean(i.isProduct),
  uom: i.uom?.code || null,
  uomId: i.uom?._id || null,
  decimals: i.uom?.decimals ?? 3,
  standardCost: i.standardCost ?? null,
  movingAverageCost: i.movingAverageCost ?? null,
});

/**
 * Ranks duplicate Item Master entries sharing the same name/code so the cleanest canonical
 * raw material item is automatically picked.
 */
function pickCanonicalMasterItem(candidates = [], rawUom = "") {
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];
  const scored = candidates.map((it) => {
    let score = 0;
    if (!it.isProduct) score += 40;
    if (["RAW", "CONSUMABLE", "SPARE", "WIP"].includes(it.type)) score += 25;
    if (rawUom && stockUnitKey(it.uom?.code) === rawUom) score += 20;
    if (Number(it.movingAverageCost || 0) > 0) score += 10;
    if (Number(it.standardCost || 0) > 0) score += 5;
    return { it, score };
  });
  scored.sort((a, b) => b.score - a.score || String(a.it.sku || "").localeCompare(String(b.it.sku || "")));
  return scored[0].it;
}

function lexicalScore(rawName, item, rawUom = "") {
  const a = extractSpecTokens(rawName);
  const b = extractSpecTokens(item.name);
  if (!a.words.size || !b.words.size) return { score: 0, dimsMatch: true, shared: 0 };

  let shared = 0;
  for (const w of a.words) if (b.words.has(w)) shared += 1;
  const union = new Set([...a.words, ...b.words]).size;
  const jaccard = union ? shared / union : 0;
  const coverage = shared / Math.min(a.words.size, b.words.size);

  /* Dimension compatibility check: if both sides have explicit numbers/ratings, ensure they don't contradict. */
  let dimsMatch = true;
  if (a.dims.size > 0 && b.dims.size > 0) {
    let dimHits = 0;
    for (const d of a.dims) if (b.dims.has(d)) dimHits += 1;
    if (dimHits === 0) dimsMatch = false;
  }

  const uomBonus = rawUom && stockUnitKey(item.uom?.code) === rawUom ? 0.06 : 0;
  const rawBonus = !item.isProduct ? 0.03 : 0;
  const score = jaccard * 0.65 + coverage * 0.35 + uomBonus + rawBonus;
  return { score, dimsMatch, shared };
}

const AI_MATCH_SCHEMA = {
  name: "bom_master_match",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["matches"],
    properties: {
      matches: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["rowIndex", "matchedItemId", "confidence", "reason"],
          properties: {
            rowIndex: { type: "number" },
            matchedItemId: { type: ["string", "null"] },
            confidence: { type: "number" },
            reason: { type: "string" },
          },
        },
      },
    },
  },
};

/**
 * Matches extracted BOM rows against the active plant's Item Master:
 *   1. Exact SKU / Normalised SKU
 *   2. Learned MaterialAlias
 *   3. Exact normalised item name (auto-handling duplicate master entries!)
 *   4. Dimension-safe high-confidence token name match
 *   5. Groq AI semantic item-name matching over top plant Item Master candidates
 *
 * Pure & testable with injected `items`, `aliases`, `groqFn`.
 */
export async function matchAgainstPlantItems(rawRows = [], { items = [], aliases = [], useAi = groqEnabled(), groqFn = groqRespond } = {}) {
  const byId = new Map(items.map((i) => [S(i._id), i]));
  const bySku = new Map();
  const bySkuKey = new Map();
  const byNameKey = new Map();

  for (const it of items) {
    const up = String(it.sku || "").trim().toUpperCase();
    if (up) {
      if (!bySku.has(up)) bySku.set(up, []);
      bySku.get(up).push(it);
    }
    const sk = skuKey(it.sku);
    if (sk) {
      if (!bySkuKey.has(sk)) bySkuKey.set(sk, []);
      bySkuKey.get(sk).push(it);
    }
    const nk = materialNameKey(it.name);
    if (nk) {
      if (!byNameKey.has(nk)) byNameKey.set(nk, []);
      byNameKey.get(nk).push(it);
    }
  }

  const aliasByKey = new Map();
  for (const a of aliases) {
    const target = byId.get(S(a.item));
    if (!target) continue;
    const k1 = materialNameKey(a.description || a.key);
    if (k1 && !aliasByKey.has(k1)) aliasByKey.set(k1, target);
    const k2 = String(a.key || "").trim().toUpperCase();
    if (k2 && !aliasByKey.has(k2)) aliasByKey.set(k2, target);
  }

  const results = rawRows.map((r, idx) => {
    const base = {
      rowIndex: idx, sheet: r.sheet, make: r.make,
      row: r.row ?? idx + 1,
      rawSku: String(r.rawSku || "").trim(),
      rawName: String(r.rawName || "").trim(),
      rawUom: stockUnitKey(r.rawUom || ""),
      quantity: r3(r.quantity),
      scrapPct: Number(r.scrapPct || 0),
      rate: r.rate ?? null,
      remarks: String(r.remarks || "").trim(),
      match: "UNMATCHED",
      confidence: 0,
      matchReason: "",
      item: null,
      candidates: [],
      masterDuplicates: [],
    };

    /* 1. Exact SKU */
    if (base.rawSku) {
      const exactSkus = bySku.get(base.rawSku.toUpperCase()) || [];
      if (exactSkus.length) {
        const picked = pickCanonicalMasterItem(exactSkus, base.rawUom);
        return {
          ...base,
          match: "EXACT_SKU",
          confidence: 1,
          matchReason: "Exact SKU match on plant Item Master",
          item: describeItem(picked),
          masterDuplicates: exactSkus.length > 1 ? exactSkus.filter((x) => S(x._id) !== S(picked._id)).map(describeItem) : [],
        };
      }
      /* 2. Normalised SKU */
      const nearSkus = bySkuKey.get(skuKey(base.rawSku)) || [];
      if (nearSkus.length) {
        const picked = pickCanonicalMasterItem(nearSkus, base.rawUom);
        return {
          ...base,
          match: "NORMALISED_SKU",
          confidence: 0.96,
          matchReason: "Normalised item code match on plant Item Master",
          item: describeItem(picked),
          masterDuplicates: nearSkus.length > 1 ? nearSkus.filter((x) => S(x._id) !== S(picked._id)).map(describeItem) : [],
        };
      }
    }

    if (base.rawName) {
      const nk = materialNameKey(base.rawName);

      /* 3. Exact normalised name on Plant Item Master (handles duplicates cleanly!) */
      const exactNames = byNameKey.get(nk) || [];
      if (exactNames.length) {
        const picked = pickCanonicalMasterItem(exactNames, base.rawUom);
        const hasDup = exactNames.length > 1;
        return {
          ...base,
          match: hasDup ? "EXACT_NAME_DEDUPED" : "EXACT_NAME",
          confidence: 0.98,
          matchReason: hasDup
            ? `Matched item name (${exactNames.length} duplicate entries in plant Item Master — selected canonical item ${picked.sku})`
            : "Exact item name match on plant Item Master",
          item: describeItem(picked),
          masterDuplicates: hasDup ? exactNames.filter((x) => S(x._id) !== S(picked._id)).map(describeItem) : [],
          candidates: hasDup ? exactNames.slice(0, 6).map(describeItem) : [],
        };
      }

      /* 4. Previously learned MaterialAlias in this plant */
      const aliasHit = aliasByKey.get(nk);
      if (aliasHit) {
        return {
          ...base,
          match: "PLANT_ALIAS",
          confidence: 0.95,
          matchReason: "Matched via saved plant material alias",
          item: describeItem(aliasHit),
        };
      }

      /* 5. Score lexical candidates from plant Item Master */
      const scored = [];
      for (const it of items) {
        const sc = lexicalScore(base.rawName, it, base.rawUom);
        if (sc.shared >= 1 && sc.score >= 0.25 && compatible(base, it)) scored.push({ it, ...sc });
      }
      scored.sort((a, b) => b.score - a.score || b.shared - a.shared);
      const topCandidates = scored.slice(0, 12);
      base.candidates = topCandidates.slice(0, 6).map((x) => describeItem(x.it));

      /* High-confidence deterministic name match (dimension-safe!) */
      const top = topCandidates[0];
      const second = topCandidates[1];
      if (top && top.dimsMatch && top.shared >= 2 && top.score >= 0.78) {
        /* If top 2 are effectively duplicates of the same normalized name, pick canonical! */
        const sameGroup = topCandidates.filter((x) => x.score >= top.score - 0.04 && x.dimsMatch);
        const picked = pickCanonicalMasterItem(sameGroup.map((x) => x.it), base.rawUom);
        if (!second || top.score - second.score >= 0.12 || sameGroup.length > 1) {
          return {
            ...base,
            match: "FUZZY_NAME",
            confidence: r2(Math.min(0.94, top.score)),
            matchReason:
              sameGroup.length > 1
                ? `Auto-matched item name across ${sameGroup.length} similar master items (picked ${picked.sku})`
                : "High-confidence item name match on plant Item Master",
            item: describeItem(picked),
            masterDuplicates: sameGroup.length > 1 ? sameGroup.map((x) => x.it).filter((x) => S(x._id) !== S(picked._id)).map(describeItem) : [],
          };
        }
      }
    }

    return base;
  });

  for (const r of results) {
    r.candidates = r.candidates.filter(c => compatible(r, c));
    if (r.item && !compatible(r, r.item)) {
      Object.assign(r, { item: null, match: "UNMATCHED", confidence: 0, matchReason: "Check rating, type and stock unit" });
    }
  }
  /* 6. Groq AI semantic name matcher for any remaining unmatched rows (batched in a single call). */
  const unresolved = results.filter((r) => !r.item && (r.rawName || r.rawSku));
  if (useAi && unresolved.length && items.length) {
    try {
      /* Build compact candidate pools per unresolved row so prompt stays fast and grounded in real plant IDs. */
      for (let offset = 0; offset < unresolved.length; offset += 40) {
        const batchPayload = unresolved.slice(offset, offset + 40).map((r) => {
          let pool = r.candidates;
          if (!pool.length) {
            /* Include prefix / substring hits across all items */
            const qTokens = [...extractSpecTokens(r.rawName || r.rawSku).words].filter((w) => w.length >= 2);
            pool = items
              .map((it) => {
                const hay = `${it.sku} ${it.name}`.toUpperCase();
                const hits = qTokens.filter((t) => hay.includes(t)).length;
                return { it, hits };
              })
              .filter((x) => x.hits > 0)
              .sort((a, b) => b.hits - a.hits)
              .slice(0, 12)
              .map((x) => describeItem(x.it));
          }
          return {
            rowIndex: r.rowIndex,
            rawSku: r.rawSku,
            rawName: r.rawName,
            rawUom: r.rawUom,
            candidates: pool.filter(c => compatible(r, c)).map((c) => ({
              id: S(c._id),
              sku: c.sku,
              name: c.name,
              uom: c.uom,
              type: c.type,
            })),
          };
        }).filter((x) => x.candidates.length > 0);

        if (batchPayload.length) {
          const aiRes = await groqFn({
            system:
              "You are a precision ERP Item Master matching engine for an industrial manufacturing plant. " +
              "For each BOM row, match it to the exact candidate item `id` from the plant's Item Master ONLY when it represents the SAME physical material/component. " +
              "Handle Indian engineering abbreviations (Cu = Copper, Al = Aluminium, SS304 = Stainless Steel 304, GI = Galvanized Iron, MS = Mild Steel, FP = 4P / 4 Pole, TP = 3P / 3 Pole, MCCB/MCB/ACB, CRGO, etc.), word reordering, and duplicate master entries (prefer RAW/CONSUMABLE with matching UOM). " +
              "CRITICAL: NEVER match items with different electrical ratings, sizes, thicknesses, or material grades (e.g. 32A != 63A, 10mm != 12mm, SS304 != SS316). If no candidate is truly the same item, return matchedItemId: null with confidence 0.",
            input: JSON.stringify({ rows: batchPayload }),
            jsonSchema: AI_MATCH_SCHEMA,
            temperature: 0,
            maxTokens: 3000,
          });

          const validByRow = new Map(batchPayload.map((b) => [b.rowIndex, new Set(b.candidates.map((c) => c.id))]));
          for (const m of aiRes?.data?.matches || []) {
            if (!Number.isInteger(m.rowIndex)) continue;
            const target = results[m.rowIndex];
            if (!target || target.item) continue;
            const allowed = validByRow.get(m.rowIndex);
            const conf = Number(m.confidence) || 0;
            if (!m.matchedItemId || !allowed?.has(String(m.matchedItemId)) || !Number.isFinite(conf) || conf > 1 || conf < 0.72) continue;
            const matchedDoc = byId.get(String(m.matchedItemId));
            if (!matchedDoc || !compatible(target, matchedDoc)) continue;
            target.item = describeItem(matchedDoc);
            target.match = "AI_NAME_MATCH";
            target.confidence = r2(Math.min(0.97, conf));
            target.matchReason = String(m.reason || "Matched by AI against plant Item Master").slice(0, 180);
          }
        }
      }
    } catch {
      /* If AI matching fails or times out, deterministic matches still hold cleanly */
    }
  }

  return results;
}

/**
 * Deduplicates rows in the uploaded BOM that resolved to the same plant Item Master item
 * (or identical raw name when unmatched), summing quantities cleanly instead of failing.
 */
export function deduplicateMatchedLines(lines = []) {
  const byKey = new Map();
  const deduped = [];
  const mergedDuplicates = [];

  for (const line of lines) {
    const key = line.item?._id
      ? `ITEM:${S(line.item._id)}${line.sheet ? JSON.stringify([line.rawSku, line.make, line.rawUom]) : ""}`
      : `RAW:${materialNameKey(line.rawName || line.rawSku)}:${line.rawUom || ""}:${line.rawSku || ""}:${line.make || ""}`;
    const existing = byKey.get(key);
    if (!existing) {
      const entry = {
        ...line,
        sourceRows: [line.sheet ? line.sheet + "!" + line.row : line.row],
        duplicateCount: 1,
      };
      byKey.set(key, entry);
      deduped.push(entry);
    } else {
      const prevQty = existing.quantity;
      existing.quantity = r3(existing.quantity + line.quantity);
      existing.sourceRows.push(line.sheet ? line.sheet + "!" + line.row : line.row);
      existing.duplicateCount += 1;
      if (line.remarks && !existing.remarks.includes(line.remarks)) {
        existing.remarks = [existing.remarks, line.remarks].filter(Boolean).join("; ").slice(0, 200);
      }
      if (existing.rate == null && line.rate != null) existing.rate = line.rate;
      mergedDuplicates.push({
        sku: existing.item?.sku || existing.rawSku || null,
        name: existing.item?.name || existing.rawName,
        rows: [...existing.sourceRows],
        previousQty: prevQty,
        addedQty: line.quantity,
        combinedQty: existing.quantity,
      });
    }
  }

  return { lines: deduped, mergedDuplicates };
}

/**
 * Full AI BOM Preview for a Work Order:
 * Reads ANY Excel/CSV/PDF -> matches against the active plant's Item Master -> merges duplicates
 * -> computes scaled requirement & free stock availability.
 */
export async function previewAiWoBom({ woId, buffer, filename, sheets, qtyMode = "PER_UNIT", actor }) {
  if (!isId(woId)) throw notFound("Work order not found.");
  const wo = await WorkOrder.findById(woId).populate("item", "sku name").lean();
  if (!wo) throw notFound("Work order not found.");
  if (!buffer?.length) throw badRequest("Upload a non-empty Excel, CSV, or PDF BOM file.");

  if (!sheets && !isPdfBuffer(buffer, filename)) {
    const sheetNames = XLSX.read(buffer, { type: "buffer", bookSheets: true }).SheetNames;
    if (sheetNames.length > 1) return { chooseSheets: true, file: { name: filename, sheetNames } };
  }
  const scope = await materialScope(wo.plant);
  const extracted = isPdfBuffer(buffer, filename)
    ? await extractFreeFormatRowsFromPdf(buffer, filename)
    : await extractFreeFormatRowsFromWorkbook(buffer, filename, { sheets });

  /* Load the active plant's Item Master (tenancy plugin automatically scopes Item to the active plant). */
  const [items, aliases, uoms] = await Promise.all([
    Item.find({ ...scope.filter, isProduct: { $ne: true }, isActive: { $ne: false }, deletedAt: null })
      .select("sku name type isProduct uom category movingAverageCost standardCost")
      .populate("uom", "code decimals")
      .lean(),
    MaterialAlias.find().select("key description item").lean().catch(() => []),
    Uom.find().select("code").lean(),
  ]);
  const uomByCode = new Map(uoms.map((u) => [String(u.code || "").toUpperCase(), u._id]));

  // Match once per specification, then restore quantities and provenance per occurrence.
  const key = r => JSON.stringify([r.rawSku, r.rawName, r.rawUom, r.make]);
  const unique = new Map(extracted.rows.map(r => [key(r), r]));
  const picks = await matchAgainstPlantItems([...unique.values()], { items, aliases });
  const byKey = new Map([...unique.keys()].map((k, i) => [k, picks[i]]));
  const matched = extracted.rows.map(r => ({ ...byKey.get(key(r)), ...r }));
  const { lines, mergedDuplicates } = deduplicateMatchedLines(matched);

  const scaleFactor = qtyMode === "TOTAL" ? 1 : Math.max(1, Number(wo.quantity) || 1);
  const resolvedRows = lines.filter((l) => Boolean(l.item?._id));

  /* Explode UOM conversion where possible, falling back gracefully to direct stock unit scaling. */
  const exploded = resolvedRows.length
    ? (
        await explodeBom(
          {
            quantity: 1,
            components: resolvedRows.map((l) => ({
              item: l.item._id,
              quantity: l.quantity,
              uom: l.rawUom && uomByCode.get(l.rawUom) ? uomByCode.get(l.rawUom) : l.item.uomId || undefined,
              scrapPct: l.scrapPct || 0,
            })),
          },
          scaleFactor,
        )
      ).lines
    : [];

  const stockOf = resolvedRows.length
    ? await availableQtyMany(resolvedRows.map((l) => l.item._id), wo.warehouseSource)
    : new Map();

  resolvedRows.forEach((line, idx) => {
    const ex = exploded[idx];
    const reqQty = ex?.ok
      ? r3(ex.requiredQty)
      : r3(line.quantity * (1 + (line.scrapPct || 0) / 100) * scaleFactor);
    const st = stockOf.get(S(line.item._id)) || { quantity: 0, free: 0 };
    line.requiredQty = reqQty;
    line.onHandQty = r2(st.quantity);
    line.freeQty = r2(Math.max(0, st.free));
    line.shortageQty = r2(Math.max(0, reqQty - Math.max(0, st.free)));
    line.resolved = true;
    if (ex && !ex.ok && line.rawUom && line.item.uom && line.rawUom !== line.item.uom) {
      line.uomWarning = `Sheet unit ${line.rawUom} differs from stock unit ${line.item.uom} — using quantity as ${line.item.uom}`;
    }
  });

  for (const line of lines) {
    if (!line.item?._id) {
      line.resolved = false;
      line.requiredQty = r3(line.quantity * (1 + (line.scrapPct || 0) / 100) * scaleFactor);
    }
  }

  void actor;
  const aiMatched = lines.filter((l) => l.match === "AI_NAME_MATCH").length;
  const nameMatched = lines.filter((l) => ["EXACT_NAME", "EXACT_NAME_DEDUPED", "FUZZY_NAME", "PLANT_ALIAS"].includes(l.match)).length;
  const masterDups = lines.filter((l) => (l.masterDuplicates || []).length > 0).length;

  return {
    workOrder: {
      _id: wo._id,
      number: wo.number,
      quantity: wo.quantity,
      item: wo.item,
      packageRef: wo.packageRef || null,
    },
    file: {
      name: filename,
      sheet: extracted.sheet,
      selected: extracted.selected, sheetNames: extracted.sheetNames || [],
      extractionMethod: extracted.extractionMethod,
      qtyMode,
    },
    skipped: extracted.skipped || [],
    mergedDuplicates,
    lines,
    summary: {
      extractedRows: extracted.rows.length,
      rows: lines.length,
      resolved: lines.filter((l) => l.resolved).length,
      unmatched: lines.filter((l) => !l.resolved).length,
      aiMatched,
      nameMatched,
      duplicatesMerged: mergedDuplicates.length,
      masterDuplicatesHandled: masterDups,
      shortages: lines.filter((l) => l.resolved && (l.shortageQty || 0) > 0).length,
    },
  };
}

/**
 * Generates a unique raw-material SKU inside the active plant when auto-creating a genuinely
 * missing item. Always checks the plant's Item Master first so duplicates are never created.
 */
async function findOrCreatePlantRawItem({ rawName, rawSku, rawUom, rate, scope, index, uomByCode, actor }) {
  const cleanName = String(rawName || "").trim();
  if (!cleanName) throw badRequest("Every unmatched BOM line needs a material name.");

  const existing = index.find({ rawName, rawSku, rawUom });
  if (existing) return { item: existing, created: false };
  /* 2. Build clean unique SKU. */
  const baseCode = (rawSku || cleanName)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 18) || "MAT";
  let candidateSku = rawSku && /^[A-Z0-9][A-Z0-9\-_./]{2,28}$/i.test(rawSku) ? rawSku.toUpperCase() : `RM-${baseCode}`;
  let suffix = 1;
  while (await Item.exists({ sku: candidateSku })) {
    suffix += 1;
    candidateSku = `RM-${baseCode.slice(0, 14)}-${suffix}`;
  }

  const uomId = uomByCode.get(stockUnitKey(rawUom));
  if (!uomId) throw badRequest("Check the stock unit for " + cleanName + " before creating it.");

  const createdItem = await insertMaterial(Item, scope.owner, {
    sku: candidateSku,
    name: cleanName.slice(0, 180),
    type: "RAW",
    isProduct: false,
    uom: uomId,
    standardCost: Number.isFinite(Number(rate)) && Number(rate) >= 0 ? Number(rate) : 0,
    notes: "Created automatically from Work Order AI BOM upload after verifying plant Item Master.",
    createdBy: actor?._id,
  });

  await recordAudit({
    action: "CREATE",
    module: "masters",
    entityType: "Item",
    entityId: createdItem._id,
    entityNumber: createdItem.sku,
    actor,
    message: `Created raw material ${createdItem.sku} (${createdItem.name}) from Work Order AI BOM upload`,
  }).catch(() => {});

  index.add({ ...createdItem.toObject(), uom: { code: rawUom } });
  return { item: createdItem.toObject(), created: true };
}

/**
 * Attaches an AI-matched BOM directly to the Work Order, creates/reuses the linked Bom document,
 * and automatically syncs the OrderPackage (so WO and OrderPackage always agree with zero confusion).
 */
export async function attachAiWoBom({
  woId,
  components = [],
  autoCreateMissing = false,
  filename = "",
  reason = "",
  actor,
}) {
  if (!isId(woId)) throw notFound("Work order not found.");
  const wo = await WorkOrder.findById(woId).populate("item", "sku name uom");
  if (!wo) throw notFound("Work order not found.");
  if (CLOSED_WO.includes(wo.status) || CLOSED_WO.includes(wo.productionStage)) {
    throw conflict(`${wo.number} is ${String(wo.status || wo.productionStage).toLowerCase()} — its BOM can no longer change.`);
  }
  await (await import("./o2c/gates.js")).assertEngineeringOpen(wo._id, { changeOrder: true });

  if (!Array.isArray(components) || !components.length) {
    throw badRequest("No BOM components were provided to attach.");
  }

  const uoms = await Uom.find().select("code").lean();
  const uomByCode = new Map(uoms.map((u) => [String(u.code || "").toUpperCase(), u._id]));
  const scope = await materialScope(wo.plant);
  if (wo.salesOrder && wo.salesOrderLine) {
    const order = await mongoose.model("SalesOrder").findById(wo.salesOrder).select("lines._id lines.panel.title lines.description").lean();
    const line = order?.lines.find(l => S(l._id) === S(wo.salesOrderLine));
    if (line?.panel?.title) {
      const warning = panelWarning(line, wo.item);
      if (warning) throw conflict(warning);
    }
  }
  const missing = components.some(row => !isId(row.item));
  if (missing && !autoCreateMissing) throw badRequest("Resolve every unmatched row before attaching.");
  if (missing && !actor?.permissionSet?.has("inventory.create")) throw badRequest("Inventory create permission required.");
  const docs = await Item.find({ ...scope.filter, ...(missing ? {} : { _id: { $in: components.map(r => r.item) } }) })
    .select("sku name type uom isProduct isActive deletedAt").populate("uom", "code").lean();
  const byId = new Map(docs.map(i => [S(i._id), i]));
  const index = materialIndex(docs);
  for (const row of components) {
    const qty = Number(row.requiredQty ?? row.quantity);
    if (!Number.isFinite(qty) || r3(qty) <= 0) throw badRequest("Every BOM quantity must be positive.");
    if (row.item && !compatible(row, byId.get(S(row.item)))) throw conflict("Review material, rating and stock unit for " + row.rawName);
    if (!row.item) {
      if (!row.rawName?.trim() || !uomByCode.has(stockUnitKey(row.rawUom))) throw badRequest("Check missing item name and unit.");
      index.find(row);
    }
  }

  /* Resolve rows, optionally creating genuinely missing raw materials (duplicate-checked), and merge duplicate item IDs. */
  // Do not create stock items when the proposed change would strand issued stock.
  checkChange(wo.components || [], components.filter(r => r.item).map(r => ({
    item: r.item, requiredQty: r3(r.requiredQty ?? r.quantity),
  })));
  const merged = new Map();
  const createdItems = [];
  let duplicatesMerged = 0;

  for (const row of components) {
    const qty = Number(row.requiredQty ?? row.quantity);
    let itemId = isId(row.item) ? S(row.item) : null;
    if (!itemId) {

      const res = await findOrCreatePlantRawItem({
        rawName: row.rawName || row.name,
        rawSku: row.rawSku || row.sku,
        rawUom: row.rawUom || row.uom,
        rate: row.rate,
        scope, index,
        uomByCode,
        actor,
      });
      itemId = S(res.item._id);
      if (res.created) createdItems.push({ _id: res.item._id, sku: res.item.sku, name: res.item.name });
    }

    const prev = merged.get(itemId);
    if (!prev) {
      merged.set(itemId, {
        item: itemId,
        requiredQty: r3(qty),
        scrapPct: Math.max(0, Math.min(99, Number(row.scrapPct) || 0)),
        rate: row.rate != null && Number.isFinite(Number(row.rate)) && Number(row.rate) >= 0 ? Number(row.rate) : undefined,
        remarks: String(row.remarks || "").trim().slice(0, 200) || undefined,
      });
    } else {
      prev.requiredQty = r3(prev.requiredQty + qty);
      duplicatesMerged += 1;
    }
  }

  const finalList = [...merged.values()];
  if (!finalList.length) {
    throw badRequest("Match at least one component to the plant Item Master (or enable auto-create for missing items) before attaching.");
  }

  /* Verify all referenced items exist on the plant Item Master. */
  const itemDocs = await Item.find({ ...scope.filter, isProduct: { $ne: true }, isActive: { $ne: false }, deletedAt: null, _id: { $in: finalList.map((c) => oid(c.item)) } })
    .select("_id sku name uom")
    .lean();
  const itemMap = new Map(itemDocs.map((i) => [S(i._id), i]));
  const missingIds = finalList.filter((c) => !itemMap.has(c.item));
  if (missingIds.length) {
    throw badRequest(`${missingIds.length} component(s) are not on the plant's Item Master.`);
  }

  /* Material already issued cannot be dropped below net issued qty. */
  checkChange(wo.components || [], finalList);

  /* Preserve existing issued/returned progress on any component already on this WO. */
  const existingByItem = new Map((wo.components || []).map((c) => [S(c.item), c.toObject ? c.toObject() : c]));
  const nextWoComponents = finalList.map((c) => {
    const prev = existingByItem.get(c.item);
    const issuedQty = Number(prev?.issuedQty || 0);
    const returnedQty = Number(prev?.returnedQty || 0);
    const net = Math.max(0, issuedQty - returnedQty);
    return {
      ...(prev?._id ? { _id: prev._id } : {}),
      item: oid(c.item),
      uom: prev?.uom || itemMap.get(c.item)?.uom || undefined,
      requiredQty: c.requiredQty,
      issuedQty,
      returnedQty,
      status: net >= c.requiredQty ? "ISSUED" : net > 0 ? "PARTIAL" : "PENDING",
    };
  });

  /* Ensure OrderPackage exists when the WO belongs to a SalesOrder. */
  const opkg = await import("./orderPackages.js");
  let orderPkg = wo.orderPackage
    ? await mongoose.models.OrderPackage?.findById(wo.orderPackage).lean()
    : null;
  if (!orderPkg && wo.salesOrder) {
    orderPkg = await opkg.linkWorkOrderSafe(wo, { actor });
    if (orderPkg) {
      wo.orderPackage = orderPkg._id;
      wo.packageRef = orderPkg.ref;
    }
  }

  /* Create or reuse a real Bom document so BOM register, WO, and OrderPackage stay 100% synced. */
  const productId = wo.item?._id || wo.item;
  const woQty = Math.max(1, Number(wo.quantity) || 1);
  const canApproveBom = Boolean(
    actor?.permissionSet?.has?.("production.approve") ||
    actor?.permissionSet?.has?.("design.approve") ||
    actor?.permissions?.includes?.("production.approve") ||
    actor?.permissions?.includes?.("design.approve"),
  );
  const now = new Date();
  let linkedBom = null;

  if (productId) {
    const perUnit = finalList.map((c) => ({
      item: oid(c.item),
      quantity: r3(c.requiredQty / woQty) || c.requiredQty,
      uom: itemMap.get(c.item)?.uom || undefined,
      scrapPct: c.scrapPct || 0,
      ...(c.rate !== undefined ? { rate: c.rate } : {}),
      ...(c.remarks ? { remarks: c.remarks } : {}),
    }));

    const same = await findIdenticalBom({ item: productId, components: perUnit });
    const sameUsable = same && !opkg.foreignOrder(same, { customerId: wo.customer, packageId: orderPkg?._id });

    if (sameUsable) {
      linkedBom = await Bom.findById(same._id);
      if (linkedBom && linkedBom.status === "DRAFT" && canApproveBom) {
        linkedBom.status = "APPROVED";
        linkedBom.approval = { ...(linkedBom.approval || {}), status: "APPROVED", approvedBy: actor?._id, approvedAt: now };
        await linkedBom.save();
      }
    } else {
      const last = await Bom.findOne({ item: productId }).sort({ version: -1 }).select("version code number").lean();
      const nextVersion = (last?.version || 0) + 1;
      const productSku = wo.item?.sku || "PRODUCT";
      const createdBom = await Bom.create({
        code: String(last?.code || `BOM-${productSku}`).toUpperCase().slice(0, 60),
        item: productId,
        version: nextVersion,
        kind: "MANUFACTURING",
        quantity: 1,
        uom: wo.item?.uom || uomByCode.get("NOS") || undefined,
        components: perUnit,
        isDefault: false,
        status: canApproveBom ? "APPROVED" : "DRAFT",
        ...(canApproveBom ? { approval: { status: "APPROVED", approvedBy: actor?._id, approvedAt: now }, activatedAt: now } : {}),
        customer: wo.customer || undefined,
        customerName: orderPkg?.customerName || undefined,
        customerCode: orderPkg?.customerCode || undefined,
        salesOrderNumber: wo.salesOrderNumber || orderPkg?.salesOrderNumber || undefined,
        orderPackage: orderPkg?._id || undefined,
        packageRef: orderPkg?.ref || wo.packageRef || undefined,
        importSource: filename ? `AI_WO_BOM:${filename}` : "AI_WO_BOM",
        changeReason: reason ? String(reason).slice(0, 300) : `Uploaded on ${wo.number}${filename ? ` (${filename})` : ""}`,
        notes: `Uploaded directly on ${wo.number}${filename ? ` from ${filename}` : ""}`,
        fingerprint: fingerprint(perUnit),
        createdBy: actor?._id,
      });
      const bomNo = last?.number || (await bomNumberFor({ item: productId, plant: wo.plant }));
      await Bom.collection.updateOne({ _id: createdBom._id }, { $set: { number: bomNo } });
      createdBom.number = bomNo;
      linkedBom = createdBom;
    }
  }

  /* Update WorkOrder with the new components + linked BOM. */
  wo.components = nextWoComponents;
  wo.bomCustomised = true;
  wo.bomAttachedAt = now;
  wo.bomAttachedBy = actor?._id;
  if (linkedBom) {
    wo.bom = linkedBom._id;
    wo.bomVersion = linkedBom.version;
    if (linkedBom.status === "APPROVED" || canApproveBom) {
      wo.bomApprovedAt = now;
      wo.bomApprovedBy = actor?._id;
    }
  } else if (canApproveBom) {
    wo.bomApprovedAt = now;
    wo.bomApprovedBy = actor?._id;
  }
  if (wo.engineeringStatus === "PENDING") wo.engineeringStatus = "IN_PROGRESS";
  await wo.save();

  /* Auto-sync OrderPackage so Order Package & Order Folder immediately reflect this WO BOM! */
  let packageSynced = false;
  if (orderPkg && linkedBom) {
    try {
      await opkg.noteBom(orderPkg._id, linkedBom._id, {
        source: "WORK_ORDER",
        role: "PRIMARY",
        actor,
        note: filename ? `AI BOM upload on ${wo.number} (${filename})` : `Attached on ${wo.number}`,
        silent: true,
      });
      await opkg.setPrimaryBom({ packageId: orderPkg._id, bomId: linkedBom._id, actor, silent: true }).catch(() => {});
      await mongoose.models.OrderPackage?.updateOne(
        { _id: orderPkg._id },
        {
          $push: {
            events: {
              by: actor?._id,
              byName: actor?.name || actor?.email || "",
              kind: "BOM",
              text: `BOM ${linkedBom.number || linkedBom.code} v${linkedBom.version} (${nextWoComponents.length} item(s)) uploaded on ${wo.number}${filename ? ` from ${filename}` : ""}`,
            },
          },
        },
      );
      packageSynced = true;
    } catch {
      /* non-blocking */
    }
  }

  await recordAudit({
    action: "IMPORT",
    module: "production",
    entityType: "WorkOrder",
    entityId: wo._id,
    entityNumber: wo.number,
    actor,
    message: `AI BOM attached to ${wo.number} (${nextWoComponents.length} component(s)${linkedBom ? `, ${linkedBom.number || linkedBom.code} v${linkedBom.version}` : ""}${packageSynced ? `, synced to ${orderPkg.ref}` : ""})`,
  }).catch(() => {});

  return {
    workOrder: {
      _id: wo._id,
      number: wo.number,
      components: nextWoComponents.length,
      bomApproved: Boolean(wo.bomApprovedAt),
    },
    bom: linkedBom
      ? {
          _id: linkedBom._id,
          label: `${linkedBom.number || linkedBom.code} v${linkedBom.version}`,
          status: linkedBom.status,
          version: linkedBom.version,
        }
      : null,
    orderPackage: orderPkg ? { _id: orderPkg._id, ref: orderPkg.ref, synced: packageSynced } : null,
    createdItems,
    duplicatesMerged,
  };
}

export default {
  extractSpecTokens,
  extractHeuristicRowsFromGrid,
  extractFreeFormatRowsFromWorkbook,
  matchAgainstPlantItems,
  deduplicateMatchedLines,
  previewAiWoBom,
  attachAiWoBom,
};
