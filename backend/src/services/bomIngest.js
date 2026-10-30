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
      const alias =
        aliases.find((a) => h === a) || aliases.find((a) => h.includes(a));
      if (!alias) continue;
      const score = (h === alias ? 100 : 50) + alias.length;
      if (!best || score > best.score) best = { header, score };
    }
    if (best) {
      map[field] = best.header;
      used.add(best.header);
    }
  }
  return map;
}

/** Reads the first sheet into raw rows plus the detected column map. */
export function parseWorkbook(buffer, { sheet } = {}) {
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: true });
  const name = sheet && wb.Sheets[sheet] ? sheet : wb.SheetNames[0];
  if (!name) throw badRequest("That file has no sheets in it.");

  const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], {
    defval: "",
    raw: false,
  });
  if (!rows.length)
    throw badRequest("That sheet has headers but no data rows.");

  const headers = Object.keys(rows[0]);
  const columns = detectColumns(headers);

  if (!columns.sku && !columns.name) {
    throw badRequest(
      `Could not find an item column. Name one of them something like "Part No", "Item Code" or "Description". Found: ${headers.join(", ")}`,
    );
  }
  if (!columns.quantity) {
    throw badRequest(
      `Could not find a quantity column. Name one of them "Qty" or "Quantity". Found: ${headers.join(", ")}`,
    );
  }

  return { sheetNames: wb.SheetNames, sheet: name, headers, columns, rows };
}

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
export async function matchRows(rows, columns) {
  const parsed = rows
    .map((row, i) => ({
      row: i + 2, // +2: one for the header, one for 1-based spreadsheet rows
      rawSku: columns.sku ? String(row[columns.sku] || "").trim() : "",
      rawName: columns.name ? String(row[columns.name] || "").trim() : "",
      rawUom: columns.uom ? String(row[columns.uom] || "").trim() : "",
      quantity: Number(
        String(row[columns.quantity] ?? "").replace(/[^0-9.\-]/g, ""),
      ),
      scrapPct: columns.scrapPct
        ? Number(String(row[columns.scrapPct] || 0).replace(/[^0-9.]/g, "")) ||
          0
        : 0,
      remarks: columns.remarks ? String(row[columns.remarks] || "").trim() : "",
      rate: columns.rate ? readRate(row[columns.rate]) : null,
    }))
    .filter((r) => r.rawSku || r.rawName);

  if (!parsed.length)
    throw badRequest(
      "No rows in that file carry an item code or a description.",
    );

  /* One pass over the master. These files are tens of rows; the master is
     thousands. Pulling it once beats a query per row by a wide margin. */
  const items = await Item.find({ isActive: { $ne: false }, deletedAt: null })
    .select("sku name type uom category movingAverageCost standardCost")
    .populate("uom", "code")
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
    const n = norm(i.name);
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
  });

  return parsed.map((r) => {
    const base = {
      ...r,
      uom: r.rawUom ? uomByCode.get(r.rawUom.toUpperCase()) || null : null,
      uomUnknown: Boolean(r.rawUom && !uomByCode.get(r.rawUom.toUpperCase())),
    };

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
      const exact = byName.get(norm(r.rawName)) || [];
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

      const needle = norm(r.rawName);
      if (needle.length >= 4) {
        const partial = items.filter((i) => {
          const n = norm(i.name);
          return n.includes(needle) || needle.includes(n);
        });
        if (partial.length === 1)
          return {
            ...base,
            match: "PARTIAL_NAME",
            item: describe(partial[0]),
            candidates: [],
            message: "Matched on description, not on code — worth checking.",
          };
        if (partial.length > 1) {
          return {
            ...base,
            match: "AMBIGUOUS",
            item: null,
            candidates: partial.slice(0, 5).map(describe),
            message: `${partial.length} items have a similar description.`,
          };
        }
      }
    }

    return {
      ...base,
      match: "UNMATCHED",
      item: null,
      candidates: [],
      message:
        "Not on the Store Master. Add the item first, or map this row to an existing one — nothing is created automatically.",
    };
  });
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
}) {
  const {
    sheetNames,
    sheet: used,
    headers,
    columns,
    rows,
  } = parseWorkbook(buffer, { sheet });
  const matched = await matchRows(rows, columns);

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
    return { ...r, item, match, resolved: Boolean(item) && r.quantity > 0 };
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
    if (!scaled.ok) {
      line.resolved = false;
      line.match = "UOM_NO_CONVERSION";
      line.message = `The sheet says ${line.rawUom || "a unit"}, the item is stocked in ${line.item.uom || "another unit"}, and there is no conversion between them. Set one in Plant setup › Units of measure, or correct the sheet.`;
      continue;
    }
    const required = scaled.requiredQty;
    const stock = stockOf.get(String(line.item._id));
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
    file: { name: filename, sheet: used, sheetNames, headers, columns },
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
