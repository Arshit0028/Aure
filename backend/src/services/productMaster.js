import { assertPanelVoltage } from './panelVoltage.js';
import { Item, Bom } from "../models/index.js";
import { badRequest, conflict } from "../utils/errors.js";

/**
 * The Product Master, and the rules that hang off it.
 *
 * One master, two readers. Sales quotes from it; Production builds from it
 * through an approved BOM. They do not talk to each other — they agree because
 * they are both looking at the same row.
 *
 * ── Why this is Item and not a new Product collection ─────────────────────
 *
 * Every BOM component, stock balance, quotation line, work order and ledger row
 * in this system already points at `Item`. A parallel `Product` collection
 * would mean two masters that have to be kept in agreement, and in every ERP
 * that has tried it they drift within a quarter: somebody updates the HSN on
 * one, the GST on an invoice comes from the other, and nobody can say which is
 * right. So the Product Master is the commercial face of Item, not a rival to
 * it.
 *
 * ── Why saleability is a flag and not a type ──────────────────────────────
 *
 * `Item.type` says what something structurally is — raw, work in progress,
 * finished, spare. Whether it may be sold is a commercial decision that does
 * not follow from that: a plant sells spares off the shelf, sells a bought-in
 * component as a replacement part, and does not sell the copper it winds. Two
 * plants will answer differently for the same item type.
 *
 * Deriving saleability from `type === 'FG'` would also tangle it with finished
 * goods, and finished goods is a *place*. An item is not "an FG item"; it has
 * stock sitting in the FG store, and only after a work order built it and
 * inspection accepted it. Conflating the catalogue fact with the stock fact is
 * the mistake this whole design exists to avoid.
 */

/* -------------------------------------------------------------------------- *
 * The rule Sales is held to
 * -------------------------------------------------------------------------- */

/**
 * Refuses anything Sales may not quote.
 *
 * Called from every path that puts a line on a customer-facing document —
 * quotation, revision, proforma, order. One function rather than a check at
 * each call site, because a rule enforced in four places is a rule enforced in
 * three places within a year.
 *
 * The refusal names the item and says what to do about it. "Item not saleable"
 * sends a salesperson to raise a ticket; "RM-CU-8MM is a raw material — Sales
 * quotes finished products, and raw material reaches the customer through the
 * product it is built into" tells them what is actually true.
 */
export async function assertSaleable(itemIds = []) {
  const ids = [...new Set(itemIds.filter(Boolean).map(String))];
  if (!ids.length) return [];

  const items = await Item.find({ _id: { $in: ids } })
    .select("sku name type isProduct isSaleable productStatus isActive")
    .lean();

  const found = new Map(items.map((i) => [String(i._id), i]));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) {
    throw badRequest(`${missing.length} line(s) point at an item that is no longer on the master.`);
  }

  const problems = [];
  for (const item of items) {
    if (!item.isActive) {
      problems.push(`${item.sku} is deactivated on the master.`);
      continue;
    }
    /*
     * Two checks, not one, and the order matters — they fail for different
     * reasons and a salesperson needs to be told which.
     *
     * Not a product at all: this row lives in the item master. It is copper
     * strip, and no amount of flag-setting makes it something to put on a
     * customer document; it reaches the customer inside the product it is
     * built into.
     *
     * A product, but not marked saleable: somebody just has not flagged it yet,
     * and that is a two-second fix on a screen they can be pointed at.
     */
    if (!item.isProduct) {
      problems.push(
        `${item.sku} (${item.name}) is in the item master, not the Product Master. ` +
        `Sales quotes products; ${item.type === "RAW" ? "raw material" : item.type.toLowerCase()} ` +
        `reaches the customer inside the product it is built into. ` +
        `If this genuinely is sold on its own — a spare, say — add it to the Product Master first.`,
      );
      continue;
    }
    if (!item.isSaleable) {
      problems.push(
        `${item.sku} (${item.name}) is a product but is not marked saleable. ` +
        `Turn on "Sales can quote" on the Product Master, or ask whoever maintains it to.`,
      );
      continue;
    }
    if (item.productStatus === "DISCONTINUED" || item.productStatus === "OBSOLETE") {
      problems.push(`${item.sku} is ${item.productStatus.toLowerCase()} and cannot go on a new quotation.`);
    }
    if (item.productStatus === "DRAFT") {
      problems.push(`${item.sku} is still a draft on the Product Master — activate it before quoting it.`);
    }
  }

  if (problems.length) throw badRequest(problems.join("\n"));
  return items;
}

/* -------------------------------------------------------------------------- *
 * The snapshot
 * -------------------------------------------------------------------------- */

/**
 * What the customer was quoted, frozen at the moment of quoting.
 *
 * A quotation line holding only an ObjectId describes whatever the product
 * happens to say today. Change a specification six months after the order and
 * the order silently describes something the customer never agreed to — and
 * the first anyone knows is a dispute over what was sold.
 *
 * So the commercial facts are copied onto the line: code, name, description,
 * specification, unit, HSN, the image, and a marker for which version of the
 * product row they came from. The `item` reference stays, because it is still
 * how the order reaches production and stock; the snapshot is what the document
 * *says*.
 *
 * Rate is not defaulted silently. `standardSellingPrice` seeds the field, and
 * the salesperson may change it — that is their job. What must not happen is a
 * rate arriving from the master onto a signed document without anyone choosing
 * it.
 */
/** "Voltage ratio", "Voltage" — a specification line that now belongs to the quotation line. */
export const isVoltageLabel = (label) => /^voltage( ratio)?$/i.test(String(label || "").trim());

export function snapshotProduct(item) {
  if (!item) return {};
  return {
    productCode: item.sku,
    productName: item.name,
    description: item.description || item.name,
    specifications: item.specifications || "",
    /* Not the product's voltage ratio, if an older product still has one: the line's own
       voltageRatio, typed on the quotation, is the one that counts (round 105). */
    specSheet: (item.specSheet || []).filter((s) => !isVoltageLabel(s.label)).map((s) => ({ label: s.label, value: s.value })),
    hsnCode: item.hsnSac || "",
    productImage: item.primaryImage || (item.images || [])[0] || null,
    /*
     * Mongoose bumps __v on array mutations, and updatedAt moves on any edit.
     * Together they are enough to answer "has the product changed since we
     * quoted it" without a separate product-versioning scheme — and that
     * question is all §2 of the spec actually asks.
     */
    productVersion: item.__v ?? 0,
    productSnapshotAt: item.updatedAt || new Date(),
  };
}

/**
 * Fills a set of quotation lines from the master.
 *
 * Runs the saleability check first, so a document with one bad line is refused
 * whole rather than half-populated. Existing values on a line win: a
 * salesperson who has already written a bespoke description for a customer must
 * not have it overwritten because someone re-opened the document.
 */
export async function hydrateLines(lines = []) {
  const hydrated = await hydrateProductLines(lines);
  /* A line quoting from a costing must cite one that was sent to sales, for this product. */
  const { linkCostingOnLines } = await import("./costingRequests.js");
  return linkCostingOnLines(hydrated);
}

/**
 * Lines that have lost their product.
 *
 * A line keeps a snapshot of its product (code, name, description) beside the
 * reference. When the product is deleted and loaded again — the NEMR list
 * re-imported — the reference points at nothing, the screen shows the line
 * from its snapshot, and the save failed with Mongoose's "lines.0.item: Path
 * `item` is required". The code is the product's identity, so the line is
 * re-linked to the Product Master item that carries exactly that code. A line
 * whose code is on no product is named in a plain message instead.
 */
async function relinkByCode(lines = []) {
  const refOf = (l) => (l.item?._id || l.item ? String(l.item?._id || l.item) : null);
  const ids = [...new Set(lines.map(refOf).filter((id) => id && /^[a-f0-9]{24}$/i.test(id)))];
  const alive = new Set(ids.length ? (await Item.find({ _id: { $in: ids } }).select("_id").lean()).map((i) => String(i._id)) : []);
  const isLost = (l) => !refOf(l) || !alive.has(refOf(l));
  const lost = lines.filter(isLost);
  if (!lost.length) return lines;
  const codes = [...new Set(lost.map((l) => String(l.productCode || "").trim().toUpperCase()).filter(Boolean))];
  const found = codes.length
    ? await Item.find({ sku: { $in: codes }, isProduct: true, isActive: true }).select("_id sku").lean()
    : [];
  const bySku = new Map(found.map((i) => [i.sku, i._id]));
  const unresolved = [];
  const out = lines.map((l, i) => {
    if (!isLost(l)) return l;
    const id = bySku.get(String(l.productCode || "").trim().toUpperCase());
    if (id) return { ...l, item: id };
    unresolved.push(`line ${i + 1} (${l.productName || l.description || "no name"}${l.productCode ? `, ${l.productCode}` : ""})`);
    return l;
  });
  if (unresolved.length) {
    throw badRequest(
      `${unresolved.join("; ")}: the product is no longer on the Product Master. ` +
      "Add it to the Product Master again (same code) or pick another product for the line, then save.",
    );
  }
  return out;
}

async function hydrateProductLines(lines = []) {
  lines = await relinkByCode(lines);
  const items = await assertSaleable(lines.map((l) => l.item));
  const byId = new Map(items.map((i) => [String(i._id), i]));

  /* assertSaleable selects a narrow projection; the snapshot needs the rest. */
  const full = await Item.find({ _id: { $in: items.map((i) => i._id) } })
    .select("sku name description specifications specSheet hsnSac uom tax sellingPrice primaryImage images updatedAt __v")
    .populate("tax", "rate code")
    .lean();
  const detail = new Map(full.map((i) => [String(i._id), i]));

  return lines.map((line) => {
    const item = detail.get(String(line.item)) || byId.get(String(line.item));
    if (!item) return line;
    assertPanelVoltage(line, item);
    const snap = snapshotProduct(item);

    return {
      ...snap,
      ...line,
      /* Snapshot fields the caller left blank are filled; ones they set stand. */
      productCode: line.productCode || snap.productCode,
      description: line.description || snap.description,
      specifications: line.specifications ?? snap.specifications,
      hsnCode: line.hsnCode || snap.hsnCode,
      productImage: line.productImage ?? snap.productImage,
      uom: line.uom || item.uom,
      tax: line.tax || item.tax?._id,
      taxRate: line.taxRate ?? item.tax?.rate ?? 0,
      rate: line.rate ?? item.sellingPrice ?? 0,
    };
  });
}

/* -------------------------------------------------------------------------- *
 * The Production half
 * -------------------------------------------------------------------------- */

/**
 * The active standard BOM for a product, or null.
 *
 * "Active" means approved and flagged default. A product can carry several
 * approved BOMs — v3 driving work orders raised last month, v4 approved
 * yesterday and effective next week — and only one of them is the one a new
 * work order should copy.
 */
export async function activeBomFor(itemId) {
  return Bom.findOne({ item: itemId, status: "APPROVED", isDefault: true })
    .sort({ version: -1 })
    .lean();
}

/**
 * Whether a work order may be raised for this product.
 *
 * Returns a verdict rather than throwing, because two callers need it for
 * different purposes: the work order route needs to refuse, and the sales order
 * screen needs to *warn* — telling a salesperson at order-entry time that
 * engineering has not approved a BOM yet is worth far more than telling
 * production a week later.
 */
export async function canRaiseWorkOrder(itemId) {
  const item = await Item.findById(itemId).select("sku name isManufactured").lean();
  if (!item) return { ok: false, reason: "That product is not on the master." };

  if (!item.isManufactured) {
    return {
      ok: false,
      reason: `${item.sku} is not marked as manufactured, so there is nothing for production to build against. If it is bought in and resold, it ships from stock rather than through a work order.`,
    };
  }

  /* Prefer the flagged standard BOM. If none is flagged yet — a product whose single BOM was
     approved but never explicitly activated as the default — the latest approved BOM still makes
     it buildable, the same rule bomEngineering uses to resolve a BOM to cost or explode. Without
     this, an approved BOM shown on the product's BOM tab reads here as "no approved BOM". */
  const bom = (await activeBomFor(itemId))
    || await Bom.findOne({ item: itemId, status: "APPROVED" }).sort({ version: -1 }).lean();
  if (!bom) {
    return {
      ok: false,
      reason: `${item.sku} has no approved standard BOM. Engineering has to create one and get it through management approval before a work order can be raised — a work order with no BOM has nothing to issue material against.`,
      needsBom: true,
    };
  }

  return { ok: true, bom: { _id: bom._id, code: bom.code, version: bom.version } };
}

/** The same verdict for every line on an order, for the sales-side warning. */
export async function workOrderReadiness(itemIds = []) {
  const out = [];
  for (const id of [...new Set(itemIds.filter(Boolean).map(String))]) {
    out.push({ item: id, ...(await canRaiseWorkOrder(id)) });
  }
  return out;
}

export default {
  assertSaleable,
  snapshotProduct,
  hydrateLines,
  activeBomFor,
  canRaiseWorkOrder,
  workOrderReadiness,
};
