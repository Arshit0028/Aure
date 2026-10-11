import { Bom, Item, StockBalance } from "../models/index.js";
import { badRequest, notFound } from "../utils/errors.js";

/**
 * What a product costs to make, and what it should therefore sell for.
 *
 * ── The separation this exists to protect ─────────────────────────────────
 *
 * Cost and price are different numbers owned by different people, and every ERP
 * that lets them touch ends up with a salesperson who can change a margin by
 * editing a BOM, or an engineer who moves a price by correcting a material
 * quantity. So:
 *
 *   BOM        engineering owns it. What the product is made of.
 *   Cost       derived from the BOM plus rates. Nobody types it.
 *   Margin     management owns it. A policy, not a calculation.
 *   Price      cost + margin, computed — and then frozen on approval.
 *   Quotation  sales adjusts the line rate freely. Nothing writes back.
 *
 * The last line is the one that matters commercially: a salesperson discounting
 * a transformer by four percent must not silently restate what the product costs
 * or what it lists at. `hydrateLines` seeds a quotation line from
 * `Item.sellingPrice` and the line is editable from there; this file never reads
 * a quotation and a quotation never writes here.
 *
 * ── Why cost is computed and not stored ───────────────────────────────────
 *
 * A stored cost is wrong the day a copper rate moves. This computes from the
 * BOM on demand and only *snapshots* at a deliberate moment — when a cost sheet
 * is approved — so there is a defensible figure behind a price without every
 * figure in the system drifting silently.
 *
 * ── Material rate, in order of preference ─────────────────────────────────
 *
 *   1. moving average cost from the ledger        what it actually costs today
 *   2. standard cost on the item                  what engineering budgeted
 *   3. last purchase rate                         better than nothing
 *   4. zero, and the line is flagged              never silently absorbed
 *
 * A component with no rate at all is reported, not skipped. A cost sheet that
 * quietly treats an unpriced item as free produces a number that looks precise
 * and is not, which is worse than one that says it is incomplete.
 */

const round = (n, d = 2) => Number(Number(n || 0).toFixed(d));

/* -------------------------------------------------------------------------- *
 * Cost heads
 *
 * Named rather than a free list, because a cost sheet whose heads differ per
 * product cannot be compared with another one, and comparison is most of the
 * value. Overhead and transport carry a basis: a flat amount and a percentage of
 * material behave differently when volume changes, and the plant needs to say
 * which it means.
 * -------------------------------------------------------------------------- */

export const COST_HEADS = [
  { key: "material", label: "Raw material", derived: true },
  { key: "labour", label: "Labour", derived: true },
  { key: "manufacturing", label: "Manufacturing / machine", derived: true },
  { key: "overhead", label: "Factory overhead", derived: false },
  { key: "transport", label: "Transport / freight", derived: false },
  { key: "packing", label: "Packing", derived: false },
  { key: "testing", label: "Testing & certification", derived: false },
  { key: "other", label: "Other", derived: false },
];

export const BASIS = ["AMOUNT", "PCT_OF_MATERIAL", "PCT_OF_WORKS_COST"];

/* -------------------------------------------------------------------------- *
 * Material
 * -------------------------------------------------------------------------- */

/** The best rate available for a component, and where it came from. */
async function rateFor(item, balances) {
  if (!item) return { rate: 0, source: "NONE" };

  const held = balances.get(String(item._id));
  if (held?.avgCost > 0) return { rate: held.avgCost, source: "MOVING_AVERAGE" };
  if (item.movingAverageCost > 0) return { rate: item.movingAverageCost, source: "MOVING_AVERAGE" };
  if (item.standardCost > 0) return { rate: item.standardCost, source: "STANDARD" };
  if (item.lastPurchaseRate > 0) return { rate: item.lastPurchaseRate, source: "LAST_PURCHASE" };
  return { rate: 0, source: "NONE" };
}

/**
 * Rolls the BOM's components up into a material cost.
 *
 * `scrapPct` on a component is included: if winding wastes six percent of the
 * copper, the product costs six percent more copper than the drawing says, and a
 * cost sheet that ignores that is understated on the single largest head.
 */
export async function materialCost(bom) {
  const components = bom.components || [];
  const ids = components.map((c) => c.item?._id || c.item).filter(Boolean);

  const [items, balanceRows] = await Promise.all([
    Item.find({ _id: { $in: ids } })
      .select("sku name standardCost movingAverageCost lastPurchaseRate uom")
      .populate("uom", "code")
      .lean(),
    StockBalance.aggregate([
      { $match: { item: { $in: ids.map((i) => (typeof i === "string" ? i : i)) } } },
      { $group: { _id: "$item", qty: { $sum: "$quantity" }, value: { $sum: "$valuation" } } },
    ]),
  ]);

  const byId = new Map(items.map((i) => [String(i._id), i]));
  const balances = new Map(
    balanceRows.map((b) => [String(b._id), { avgCost: b.qty > 0 ? b.value / b.qty : 0 }]),
  );

  const lines = [];
  let total = 0;
  const unpriced = [];

  for (const c of components) {
    const item = byId.get(String(c.item?._id || c.item));
    const { rate, source } = await rateFor(item, balances);

    /* Scrap allowance lifts the effective quantity, not the rate. */
    const gross = round((c.quantity || 0) * (1 + (c.scrapPct || 0) / 100), 4);
    const amount = round(gross * rate);

    if (rate === 0 && gross > 0) {
      unpriced.push(item?.sku || "unknown component");
    }

    lines.push({
      item: item?._id || c.item,
      sku: item?.sku || "",
      name: item?.name || c.description || "",
      uom: item?.uom?.code || "",
      bomQty: c.quantity || 0,
      scrapPct: c.scrapPct || 0,
      effectiveQty: gross,
      rate: round(rate, 4),
      rateSource: source,
      amount,
    });
    total += amount;
  }

  return { lines, total: round(total), unpriced };
}

/**
 * Labour and machine time from the BOM's routing.
 *
 * Two heads rather than one, because they answer different questions: labour is
 * people and scales with headcount, machine time is capacity and scales with
 * plant. A plant deciding whether to take an order needs them apart.
 */
export function operationCost(bom, { quantity = 1 } = {}) {
  const ops = bom.operations || [];
  let labour = 0;
  let machine = 0;
  const lines = [];

  for (const op of ops) {
    const minutes = ((op.setupMinutes || 0) / Math.max(quantity, 1)) + (op.runMinutes || 0);
    const hours = minutes / 60;
    const labourAmt = round(hours * (op.labourRatePerHour || 0));
    const machineAmt = round(hours * (op.costPerHour || 0));

    labour += labourAmt;
    machine += machineAmt;
    lines.push({
      seq: op.seq,
      name: op.name || op.operation,
      workCenter: op.workCenter,
      minutes: round(minutes, 2),
      labour: labourAmt,
      machine: machineAmt,
    });
  }

  return { lines, labour: round(labour), machine: round(machine) };
}

/* -------------------------------------------------------------------------- *
 * The sheet
 * -------------------------------------------------------------------------- */

/** Resolves one additional cost head against its basis. */
export function applyBasis(head, { material, worksCost }) {
  switch (head.basis) {
    case "PCT_OF_MATERIAL":
      return round((material * (head.value || 0)) / 100);
    case "PCT_OF_WORKS_COST":
      return round((worksCost * (head.value || 0)) / 100);
    default:
      return round(head.value || 0);
  }
}

/**
 * The full cost sheet for a product at a given BOM.
 *
 * `additional` is the plant's own heads — overhead, transport, packing, testing —
 * each `{ key, label, basis, value }`. They are applied in two passes because a
 * percentage of works cost cannot be computed until the amount-based heads that
 * make up works cost are known, and computing them in one pass makes the answer
 * depend on the order somebody typed them in.
 */
export async function buildCostSheet({
  item: itemId,
  bom: bomId,
  quantity = 1,
  additional = [],
  marginPct = null,
}) {
  const bom = bomId
    ? await Bom.findById(bomId).populate("components.item", "sku name").lean()
    : await Bom.findOne({ item: itemId, status: "APPROVED", isDefault: true }).sort({ version: -1 }).lean();

  if (!bom) {
    throw notFound(
      "No approved BOM for this product, so there is nothing to cost. Engineering has to create one and get it approved first.",
    );
  }

  const product = await Item.findById(bom.item).select("sku name uom sellingPrice targetMarginPct").lean();

  const mat = await materialCost(bom);
  const ops = operationCost(bom, { quantity });

  /* Pass one: everything that does not depend on works cost. */
  const primary = additional
    .filter((h) => h.basis !== "PCT_OF_WORKS_COST")
    .map((h) => ({ ...h, amount: applyBasis(h, { material: mat.total, worksCost: 0 }) }));

  const worksCost = round(
    mat.total + ops.labour + ops.machine + primary.reduce((s, h) => s + h.amount, 0),
  );

  /* Pass two: the ones that needed it. */
  const secondary = additional
    .filter((h) => h.basis === "PCT_OF_WORKS_COST")
    .map((h) => ({ ...h, amount: applyBasis(h, { material: mat.total, worksCost }) }));

  const heads = [...primary, ...secondary];
  const totalCost = round(worksCost + secondary.reduce((s, h) => s + h.amount, 0));

  /*
   * Margin on cost, not on price. The distinction is worth 4-5% on a large
   * order and the two are routinely confused: a 20% markup on cost is a 16.7%
   * margin on price. This uses markup — `cost × (1 + pct/100)` — because that
   * is how a works quotes, and says so in the field name.
   */
  const markupPct = marginPct ?? product?.targetMarginPct ?? 0;
  const marginAmount = round((totalCost * markupPct) / 100);
  const derivedPrice = round(totalCost + marginAmount);

  return {
    product: product ? { _id: product._id, sku: product.sku, name: product.name } : null,
    bom: { _id: bom._id, code: bom.code, version: bom.version, status: bom.status },
    quantity,

    material: { lines: mat.lines, total: mat.total },
    operations: { lines: ops.lines, labour: ops.labour, machine: ops.machine },
    heads,

    summary: {
      material: mat.total,
      labour: ops.labour,
      manufacturing: ops.machine,
      additional: round(heads.reduce((s, h) => s + h.amount, 0)),
      worksCost,
      totalCost,
      markupPct,
      marginAmount,
      derivedPrice,
      unitCost: quantity > 0 ? round(totalCost / quantity) : totalCost,
      unitPrice: quantity > 0 ? round(derivedPrice / quantity) : derivedPrice,
    },

    /*
     * Everything a reader needs to decide whether to trust the number. A cost
     * sheet without this is a figure with no provenance, and the first question
     * anyone senior asks is "where did that come from".
     */
    confidence: {
      unpricedComponents: mat.unpriced,
      componentsPricedFromStock: mat.lines.filter((l) => l.rateSource === "MOVING_AVERAGE").length,
      componentsPricedFromStandard: mat.lines.filter((l) => l.rateSource === "STANDARD").length,
      componentsWithNoRate: mat.unpriced.length,
      hasRouting: (bom.operations || []).length > 0,
      complete: mat.unpriced.length === 0 && (bom.operations || []).length > 0,
      note:
        mat.unpriced.length > 0
          ? `${mat.unpriced.length} component(s) have no rate anywhere — ${mat.unpriced.slice(0, 4).join(", ")}${mat.unpriced.length > 4 ? "…" : ""}. They are counted at zero, so this total is understated.`
          : (bom.operations || []).length === 0
            ? "This BOM has no routing, so labour and machine time are zero. The total is materials only."
            : "Every component priced and routing present.",
    },
  };
}

/**
 * Freezes a cost sheet onto the product as its approved standard cost and price.
 *
 * The only thing in this file that writes. Called on approval, never on view —
 * a price that moves every time somebody opens a screen is not a price.
 *
 * `sellingPrice` is what `hydrateLines` seeds a quotation with. Setting it here
 * is the point at which costing becomes commercially visible, which is why it is
 * an approval rather than a save.
 */
export async function applyCostSheet({ sheet, actor, reason }) {
  if (!sheet?.product?._id) throw badRequest("That cost sheet has no product on it.");
  if (!sheet.confidence?.complete) {
    throw badRequest(
      `This cost sheet is incomplete, so it cannot set a selling price. ${sheet.confidence?.note || ""}`,
    );
  }

  await Item.updateOne(
    { _id: sheet.product._id },
    {
      $set: {
        standardCost: sheet.summary.unitCost,
        sellingPrice: sheet.summary.unitPrice,
        targetMarginPct: sheet.summary.markupPct,
        costedFromBom: sheet.bom._id,
        costedAt: new Date(),
        costedBy: actor?._id,
        costingNote: reason || "",
      },
    },
  );

  return {
    product: sheet.product.sku,
    standardCost: sheet.summary.unitCost,
    sellingPrice: sheet.summary.unitPrice,
    markupPct: sheet.summary.markupPct,
  };
}

export default { COST_HEADS, BASIS, materialCost, operationCost, buildCostSheet, applyCostSheet };
