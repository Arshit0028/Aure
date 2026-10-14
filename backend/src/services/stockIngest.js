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

/** Aliases seen on real supplier lists and stock take sheets. */
const COLUMNS = {
  sku: ["sku", "itemcode", "code", "partno", "partnumber", "materialcode", "material", "itemno", "partcode"],
  name: ["description", "itemname", "name", "particulars", "item", "materialdescription", "desc"],
  type: ["type", "itemtype", "category", "materialtype", "class"],
  uom: ["uom", "unit", "units", "unitofmeasure", "measure"],
  quantity: ["quantity", "qty", "openingqty", "openingstock", "stock", "onhand", "closingstock", "balance", "physicalqty", "countedqty"],
  /* Not "value": that is quantity × rate, and the stock export carries both — re-importing it read the line value as the rate. */
  rate: ["rate", "unitcost", "cost", "price", "purchaserate", "standardcost", "valuationrate"],
  warehouse: ["warehouse", "store", "location", "godown", "stores"],
  batchNo: ["batch", "batchno", "lot", "lotno", "heatno"],
  reorderLevel: ["reorderlevel", "reorder", "rol", "reorderat", "minlevel"],
  reorderQty: ["reorderqty", "orderqty", "reorderquantity"],
  minStock: ["minstock", "minimum", "min", "safetystock"],
  maxStock: ["maxstock", "maximum", "max"],
  hsnSac: ["hsn", "hsnsac", "hsncode", "sac"],
  leadTimeDays: ["leadtime", "leadtimedays", "leaddays"],
  remarks: ["remarks", "remark", "note", "notes", "comment"],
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
  return map;
}

/**
 * Reads a sheet into rows plus the detected column map.
 *
 * `mode` decides which columns are non-negotiable. An item list needs something
 * to identify the item; an opening balance needs that plus a quantity, because
 * an opening row with no quantity is not a row somebody meant to send.
 */
export function parseWorkbook(buffer, { sheet, mode = "items" } = {}) {
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: true });
  const name = sheet && wb.Sheets[sheet] ? sheet : wb.SheetNames[0];
  if (!name) throw badRequest("That file has no sheets in it.");

  const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: "", raw: false });
  if (!rows.length) throw badRequest("That sheet has headers but no data rows.");

  const headers = Object.keys(rows[0]);
  const columns = detectColumns(headers);

  if (!columns.sku && !columns.name) {
    throw badRequest(
      `Could not find an item column. Name one of them something like "Item Code", "Part No" or "Description". Found: ${headers.join(", ")}`,
    );
  }
  if (mode === "opening" && !columns.quantity) {
    throw badRequest(
      `Could not find a quantity column. Name one of them "Opening Qty", "Quantity" or "On Hand". Found: ${headers.join(", ")}`,
    );
  }

  return { sheetNames: wb.SheetNames, sheet: name, headers, columns, rows };
}

/** Pulls our fields out of a sheet row using the detected map. */
function readRow(row, columns, index) {
  const at = (field) => (columns[field] ? String(row[columns[field]] ?? "").trim() : "");
  return {
    row: index + 2, // +1 for the header, +1 because spreadsheets are 1-based
    sku: at("sku"),
    name: at("name"),
    type: at("type"),
    uom: at("uom"),
    quantity: num(at("quantity")),
    rate: num(at("rate")),
    warehouse: at("warehouse"),
    batchNo: at("batchNo"),
    reorderLevel: num(at("reorderLevel")),
    reorderQty: num(at("reorderQty")),
    minStock: num(at("minStock")),
    maxStock: num(at("maxStock")),
    hsnSac: at("hsnSac"),
    leadTimeDays: num(at("leadTimeDays")),
    remarks: at("remarks"),
  };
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
 * Matching
 * -------------------------------------------------------------------------- */

/**
 * Resolves parsed rows against the item master.
 *
 * The rungs, strictest first — the same ladder the BOM ingest uses, because a
 * reviewer reads "exact code" and "close description" very differently:
 *
 *   EXACT_SKU    code matches a SKU character for character
 *   NORMALISED   matches once punctuation and case are stripped
 *   EXACT_NAME   description matches an item name exactly
 *   PARTIAL_NAME one name contains the other — only for rows with no code
 *   AMBIGUOUS    several items are equally plausible — a person picks
 *   UNMATCHED    nothing close
 *
 * UNMATCHED is a result, not a failure. On an item import it means "new item,
 * ready to create". On an opening-stock import it means "this row names
 * something that does not exist", which is a problem to show, never to guess at.
 */
export async function matchRows(parsed) {
  const items = await Item.find({ isActive: true })
    .select("sku name type uom reorderLevel minStock")
    .populate("uom", "code")
    .lean();

  const bySku = new Map(items.map((i) => [key(i.sku), i]));
  const byName = new Map(items.map((i) => [norm(i.name), i]));

  return parsed.map((r) => {
    if (r.sku) {
      const exact = items.find((i) => i.sku === r.sku.toUpperCase());
      if (exact) return { ...r, item: exact, match: "EXACT_SKU" };
      const normalised = bySku.get(key(r.sku));
      if (normalised) return { ...r, item: normalised, match: "NORMALISED" };
    }
    if (r.name) {
      const exact = byName.get(norm(r.name));
      if (exact) return { ...r, item: exact, match: "EXACT_NAME" };
      /* A row that names its own code is a new item, not a near-miss of another
         one: "MSP" is inside "MS pipe 50mm", and posting its stock there would be
         silent corruption. Partial descriptions only stand in for a missing code. */
      if (r.sku) return { ...r, item: null, match: "UNMATCHED" };
      const partial = items.filter(
        (i) => norm(i.name).includes(norm(r.name)) || norm(r.name).includes(norm(i.name)),
      );
      if (partial.length === 1) return { ...r, item: partial[0], match: "PARTIAL_NAME" };
      if (partial.length > 1) {
        return { ...r, item: null, match: "AMBIGUOUS", candidates: partial.slice(0, 5).map((i) => ({ _id: i._id, sku: i.sku, name: i.name })) };
      }
    }
    return { ...r, item: null, match: "UNMATCHED" };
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

/** Shows what an item import would do, changing nothing. */
export async function previewItems({ buffer, sheet, defaultType = "RAW" }) {
  const parsedSheet = parseWorkbook(buffer, { sheet, mode: "items" });
  const rows = parsedSheet.rows.map((r, i) => readRow(r, parsedSheet.columns, i));
  const matched = await matchRows(rows);

  const uoms = await Uom.find({ isActive: true }).select("code name").lean();
  const uomByCode = new Map(uoms.map((u) => [norm(u.code), u]));

  const plan = matched.map((r) => {
    const problems = [];
    if (!r.sku && !r.name) problems.push("No item code or description on this row");

    const resolvedUom = r.uom ? uomByCode.get(norm(r.uom)) : null;
    if (r.uom && !resolvedUom) problems.push(`Unknown unit "${r.uom}"`);

    const willCreate = !r.item;
    if (willCreate && !r.sku) problems.push("A new item needs an item code");
    if (willCreate && !r.name) problems.push("A new item needs a description");
    if (willCreate && !resolvedUom) problems.push("A new item needs a unit — add a UOM column");

    return {
      row: r.row,
      sku: r.sku || r.item?.sku || "",
      name: r.name || r.item?.name || "",
      match: r.match,
      candidates: r.candidates,
      action: problems.length ? "SKIP" : willCreate ? "CREATE" : "UPDATE",
      type: readType(r.type, defaultType),
      uom: resolvedUom ? { _id: resolvedUom._id, code: resolvedUom.code } : null,
      itemId: r.item?._id || null,
      fields: {
        reorderLevel: r.reorderLevel,
        reorderQty: r.reorderQty,
        minStock: r.minStock,
        maxStock: r.maxStock,
        hsnSac: r.hsnSac || null,
        leadTimeDays: r.leadTimeDays,
        standardCost: r.rate,
      },
      problems,
    };
  });

  return {
    sheet: parsedSheet.sheet,
    sheetNames: parsedSheet.sheetNames,
    columns: parsedSheet.columns,
    headers: parsedSheet.headers,
    summary: {
      total: plan.length,
      create: plan.filter((p) => p.action === "CREATE").length,
      update: plan.filter((p) => p.action === "UPDATE").length,
      skip: plan.filter((p) => p.action === "SKIP").length,
    },
    rows: plan,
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
 * plant spent a year tuning.
 */
export async function commitItems({ buffer, sheet, defaultType = "RAW", rows: selected, sourceFilename, actor }) {
  const preview = await previewItems({ buffer, sheet, defaultType });
  const wanted = selected?.length ? new Set(selected.map(Number)) : null;

  const todo = preview.rows.filter(
    (r) => r.action !== "SKIP" && (!wanted || wanted.has(r.row)),
  );
  if (!todo.length) throw badRequest("Nothing in that sheet is ready to import. Check the preview for what is blocking each row.");

  const created = [];
  const updated = [];

  for (const r of todo) {
    const set = {};
    for (const [field, value] of Object.entries(r.fields)) {
      if (value != null && value !== "") set[field] = value;
    }

    if (r.action === "CREATE") {
      const doc = await Item.create({
        sku: r.sku.toUpperCase(),
        name: r.name,
        type: r.type,
        uom: r.uom._id,
        createdBy: actor?._id,
        ...set,
      });
      created.push({ row: r.row, _id: doc._id, sku: doc.sku });
    } else {
      if (r.uom) set.uom = r.uom._id;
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
    notes: `${created.length} created, ${updated.length} updated`,
  });

  await recordAudit({
    action: "IMPORT",
    module: "inventory",
    entityType: "Item",
    actor,
    message:
      `Item import from spreadsheet — ${created.length} created, ${updated.length} updated` +
      (archived ? ` (source archived as ${archived._id})` : " (source sheet not archived)"),
  });

  return { created, updated, skipped: preview.rows.filter((r) => r.action === "SKIP").length, archived: archived?._id };
}

/* -------------------------------------------------------------------------- *
 * Opening stock
 * -------------------------------------------------------------------------- */

/**
 * Has this item ever moved in this warehouse?
 *
 * The question the whole safety of this feature rests on. An item with a ledger
 * row has a history, and an opening balance posted behind a history is not an
 * opening balance — it is an undocumented adjustment that makes every valuation
 * since wrong. Asked per item per warehouse, not per plant, because a second
 * warehouse commissioned next year legitimately gets its own opening balance.
 */
async function hasHistory(itemId, warehouseId) {
  const existing = await StockLedgerEntry.findOne({ item: itemId, warehouse: warehouseId })
    .select("_id movementType")
    .lean();
  return existing || null;
}

/** Shows what an opening-stock import would post, changing nothing. */
export async function previewOpeningStock({ buffer, sheet, warehouse: defaultWarehouse }) {
  const parsedSheet = parseWorkbook(buffer, { sheet, mode: "opening" });
  const rows = parsedSheet.rows.map((r, i) => readRow(r, parsedSheet.columns, i));
  const matched = await matchRows(rows);

  const warehouses = await Warehouse.find({ isActive: true }).select("code name").lean();
  const byCode = new Map(warehouses.map((w) => [norm(w.code), w]));
  const fallback = defaultWarehouse
    ? warehouses.find((w) => String(w._id) === String(defaultWarehouse))
    : null;

  const plan = [];
  for (const r of matched) {
    const problems = [];

    if (!r.item) {
      problems.push(
        r.match === "AMBIGUOUS"
          ? "Several items match this description — use the item code instead"
          : "No such item on the master. Import the item list first.",
      );
    }
    if (r.quantity == null) problems.push("No quantity on this row");
    else if (r.quantity < 0) problems.push("Opening quantity cannot be negative");

    const wh = r.warehouse ? byCode.get(norm(r.warehouse)) : fallback;
    if (!wh) {
      problems.push(
        r.warehouse
          ? `Unknown warehouse "${r.warehouse}"`
          : "No warehouse on this row and none chosen for the import",
      );
    }

    /* The check that matters. Reported per row so the operator sees exactly
       which items are already trading rather than a single refusal for the
       whole file. */
    let history = null;
    if (r.item && wh) {
      history = await hasHistory(r.item._id, wh._id);
      if (history) {
        problems.push(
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
      rate: r.rate ?? 0,
      value: round((r.quantity || 0) * (r.rate ?? 0), 2),
      hasHistory: Boolean(history),
      action: problems.length ? "SKIP" : "POST",
      problems,
    });
  }

  const postable = plan.filter((p) => p.action === "POST");

  return {
    sheet: parsedSheet.sheet,
    sheetNames: parsedSheet.sheetNames,
    columns: parsedSheet.columns,
    headers: parsedSheet.headers,
    summary: {
      total: plan.length,
      post: postable.length,
      skip: plan.length - postable.length,
      alreadyTrading: plan.filter((p) => p.hasHistory).length,
      totalValue: round(postable.reduce((s, p) => s + p.value, 0), 2),
    },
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
  rows: selected,
  asOf,
  force = false,
  sourceFilename,
  actor,
}) {
  const preview = await previewOpeningStock({ buffer, sheet, warehouse: defaultWarehouse });
  const wanted = selected?.length ? new Set(selected.map(Number)) : null;

  const todo = preview.rows.filter((r) => {
    if (wanted && !wanted.has(r.row)) return false;
    if (r.action === "POST") return true;
    /* force only forgives the history check. A row with no item, no quantity or
       no warehouse is not a judgement call — it is unpostable. */
    return force && r.hasHistory && r.itemId && r.warehouse && r.quantity != null;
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
