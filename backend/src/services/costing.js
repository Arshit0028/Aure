import mongoose from "mongoose";
import { Bom, Item, StockBalance } from "../models/index.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";
import { explodeBom } from "./bomRequirement.js";
import { recordAudit } from "./audit.js";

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
 *   0. the BOM line's own rate                     the price Design put on the BOM
 *                                                   (read from its Excel, or typed)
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
async function rateFor(item, balances, line) {
  /* The BOM's own price for the line — what Design costed it at — before anything the item says. */
  if (Number(line?.rate) > 0) return { rate: Number(line.rate), source: "BOM" };
  if (!item) return { rate: 0, source: "NONE" };

  const held = balances.get(String(item._id));
  if (held?.avgCost > 0) return { rate: held.avgCost, source: "MOVING_AVERAGE" };
  if (item.movingAverageCost > 0) return { rate: item.movingAverageCost, source: "MOVING_AVERAGE" };
  if (item.standardCost > 0) return { rate: item.standardCost, source: "STANDARD" };
  if (item.lastPurchaseRate > 0) return { rate: item.lastPurchaseRate, source: "LAST_PURCHASE" };
  return { rate: 0, source: "NONE" };
}

/**
 * Rolls the BOM's components up into a material cost for `quantity` units.
 *
 * Quantities come from the same engine that sizes a work order's material
 * (services/bomRequirement.js): component quantity ÷ the BOM's output quantity ×
 * the units costed, plus the line's scrap allowance, converted from the BOM
 * line's unit to the item's stock unit — which is the unit its rate is in. This
 * used to multiply the raw BOM figure by the rate: a BOM written for 10 units,
 * or a line in metres for wire stocked in kilograms, was priced as if neither
 * mattered, and the sheet then divided that by the quantity asked for.
 *
 * `scrapPct` on a component is included: if winding wastes six percent of the
 * copper, the product costs six percent more copper than the drawing says, and a
 * cost sheet that ignores that is understated on the single largest head.
 *
 * Unrounded: a work order rounds up to what the store can issue; a cost per unit
 * should not carry that rounding.
 */
export async function materialCost(bom, { quantity = 1 } = {}) {
  const components = bom.components || [];
  const ids = components.map((c) => c.item?._id || c.item).filter(Boolean);
  const exploded = await explodeBom({ ...bom, components: components.map((c) => ({ ...c, item: c.item?._id || c.item })) }, quantity);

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

  const unconverted = [];
  for (const [i, c] of components.entries()) {
    const item = byId.get(String(c.item?._id || c.item));
    const { rate, source } = await rateFor(item, balances, c);
    const x = exploded.lines[i] || {};

    /* In the stock unit, for the quantity costed; scrap allowance lifts the quantity, not the rate. */
    const qty = x.ok ? round(Number(x.exact?.inStock ?? x.grossQty ?? 0), 6) : null;
    if (!x.ok) unconverted.push(`${item?.sku || "a component"} (${(exploded.problems.find((p) => p.bomLine === i)?.message || "cannot be scaled").replace(/\.$/, "")})`);
    const amount = qty == null ? 0 : round(qty * rate);

    if (qty != null && rate === 0 && qty > 0) {
      unpriced.push(item?.sku || "unknown component");
    }

    lines.push({
      item: item?._id || c.item,
      sku: item?.sku || "",
      name: item?.name || c.description || "",
      uom: item?.uom?.code || "",
      bomQty: c.quantity || 0,
      bomUom: x.bomUom?.code || null,
      bomOutputQty: Number(bom.quantity || 1),
      scrapPct: c.scrapPct || 0,
      perUnitQty: x.ok ? round(Number(x.exact?.perUnit ?? x.perUnitQty ?? 0) * Number(x.uomFactor || 1) * (1 + (c.scrapPct || 0) / 100), 6) : null,
      effectiveQty: qty,
      uomVia: x.uomVia || null,
      rate: round(rate, 4),
      rateSource: source,
      amount,
      problem: x.ok ? null : "UNIT",
    });
    total += amount;
  }

  return { lines, total: round(total), unpriced, unconverted };
}

/**
 * Labour and machine time from the BOM's routing.
 *
 * Two heads rather than one, because they answer different questions: labour is
 * people and scales with headcount, machine time is capacity and scales with
 * plant. A plant deciding whether to take an order needs them apart.
 */
export async function operationCost(bom, { quantity = 1 } = {}) {
  /*
   * Set-up once for the quantity costed, run time per unit. This read `op.runMinutes` and
   * `op.labourRatePerHour`, neither of which the BOM routing has (it is `runMinutesPerUnit` and one
   * `costPerHour`), so run time was never costed and labour was always zero.
   *
   * Rate: the operation's own cost per hour, else its machine's hourly rate, else its work centre's —
   * the same masters production postings are costed from (services/woOutputCost.js). The routing
   * carries one rate per hour (people and machine together), shown under manufacturing; labour stays
   * zero unless a plant splits it out.
   */
  const ops = bom.operations || [];
  const S = (v) => String(v?._id ?? v ?? "");
  const machineIds = ops.map((o) => S(o.machine)).filter((v) => mongoose.isValidObjectId(v));
  const machines = machineIds.length ? await mongoose.model("Machine").find({ _id: { $in: machineIds } }).select("code hourlyRate workCenter").lean() : [];
  const wcIds = [...ops.map((o) => S(o.workCenter)), ...machines.map((m) => S(m.workCenter))].filter((v) => mongoose.isValidObjectId(v));
  const wcs = wcIds.length ? await mongoose.model("WorkCenter").find({ _id: { $in: wcIds } }).select("code costPerHour").lean() : [];
  const mOf = new Map(machines.map((m) => [S(m._id), m]));
  const wOf = new Map(wcs.map((w) => [S(w._id), w]));
  let machine = 0;
  const lines = [];
  const unrated = [];

  for (const op of ops) {
    const m = mOf.get(S(op.machine));
    const w = wOf.get(S(op.workCenter)) || wOf.get(S(m?.workCenter));
    const [rate, rateSource] = Number(op.costPerHour) > 0 ? [Number(op.costPerHour), "routing"]
      : Number(m?.hourlyRate) > 0 ? [Number(m.hourlyRate), `machine ${m.code}`]
        : Number(w?.costPerHour) > 0 ? [Number(w.costPerHour), `work centre ${w.code}`] : [0, null];
    const minutes = (op.setupMinutes || 0) + (op.runMinutesPerUnit || 0) * Math.max(quantity, 0);
    const amount = round((minutes / 60) * rate);
    if (minutes > 0 && !rate) unrated.push(op.name || `operation ${op.seq}`);
    machine += amount;
    lines.push({
      seq: op.seq,
      name: op.name || op.operation,
      workCenter: op.workCenter,
      minutes: round(minutes, 2),
      setupMinutes: op.setupMinutes || 0,
      runMinutesPerUnit: op.runMinutesPerUnit || 0,
      rate: round(rate, 2),
      rateSource,
      labour: 0,
      machine: amount,
    });
  }

  return { lines, labour: 0, machine: round(machine), unrated };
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

  const mat = await materialCost(bom, { quantity });
  const ops = await operationCost(bom, { quantity });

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
      unconvertedComponents: mat.unconverted,
      unratedOperations: ops.unrated,
      componentsPricedFromBom: mat.lines.filter((l) => l.rateSource === "BOM").length,
      componentsPricedFromStock: mat.lines.filter((l) => l.rateSource === "MOVING_AVERAGE").length,
      componentsPricedFromStandard: mat.lines.filter((l) => l.rateSource === "STANDARD").length,
      componentsWithNoRate: mat.unpriced.length,
      hasRouting: (bom.operations || []).length > 0,
      bomApproved: bom.status === "APPROVED",
      complete: mat.unpriced.length === 0 && mat.unconverted.length === 0 && (bom.operations || []).length > 0,
      note:
        mat.unconverted.length > 0
          ? `${mat.unconverted.length} component(s) cannot be converted to their stock unit — ${mat.unconverted.slice(0, 3).join("; ")}. They are left out, so this total is understated.`
          : mat.unpriced.length > 0
            ? `${mat.unpriced.length} component(s) have no rate anywhere — ${mat.unpriced.slice(0, 4).join(", ")}${mat.unpriced.length > 4 ? "…" : ""}. They are counted at zero, so this total is understated.`
            : (bom.operations || []).length === 0
              ? "This BOM has no routing, so labour and machine time are zero. The total is materials only."
              : ops.unrated.length
                ? `Every component priced. ${ops.unrated.length} operation(s) have no hourly rate on the routing, machine or work centre (${ops.unrated.slice(0, 3).join(", ")}), so their time is costed at zero.`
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
  /* A standard cost and price come from the BOM production builds — not a draft or a retired version. */
  if (sheet.bom?.status !== "APPROVED") {
    throw conflict(`BOM v${sheet.bom?.version ?? "?"} is ${String(sheet.bom?.status || "not approved").toLowerCase().replace(/_/g, " ")} — only an approved BOM can set the standard cost and price.`);
  }
  if (!sheet.confidence?.complete) {
    throw badRequest(
      `This cost sheet is incomplete, so it cannot set a selling price. ${sheet.confidence?.note || ""}`,
    );
  }
  if (String(reason || "").trim().length < 5) throw badRequest("Say why the standard cost and price are being set (at least 5 characters) — it is kept with the change.");
  const before = await Item.findById(sheet.product._id).select("standardCost sellingPrice targetMarginPct").lean();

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

  await recordAudit({
    action: "UPDATE", module: "costing", entityType: "Item", entityId: sheet.product._id, entityNumber: sheet.product.sku, actor,
    before: { standardCost: before?.standardCost, sellingPrice: before?.sellingPrice, targetMarginPct: before?.targetMarginPct },
    after: { standardCost: sheet.summary.unitCost, sellingPrice: sheet.summary.unitPrice, targetMarginPct: sheet.summary.markupPct },
    message: `Standard cost ${before?.standardCost ?? 0} → ${sheet.summary.unitCost}, price ${before?.sellingPrice ?? 0} → ${sheet.summary.unitPrice} from BOM v${sheet.bom.version} (${sheet.quantity} unit(s) costed): ${String(reason).trim()}`,
  });

  return {
    product: sheet.product.sku,
    standardCost: sheet.summary.unitCost,
    sellingPrice: sheet.summary.unitPrice,
    markupPct: sheet.summary.markupPct,
  };
}

/* -------------------------------------------------------------------------- *
 * A BOM's own cost — the BOM page
 * -------------------------------------------------------------------------- */

/** The heads Design / costing may set on a BOM: every head but material, as on a work order's cost sheet. */
export const BOM_HEADS = COST_HEADS.filter((h) => h.key !== "material").map(({ key, label }) => ({ key, label }));

/**
 * Pure: the other charges on top of material and operations, in two passes like the cost sheet —
 * amounts and % of material first, works cost, then % of works cost — so the order they were
 * typed in never changes the answer. Exported for tests.
 */
export function chargesOn({ material = 0, operations = 0, heads = [] }) {
  const amountOf = new Map();
  const first = heads.filter((h) => h.basis !== "PCT_OF_WORKS_COST");
  first.forEach((h) => amountOf.set(h, applyBasis(h, { material, worksCost: 0 })));
  const worksCost = round(material + operations + first.reduce((t, h) => t + amountOf.get(h), 0));
  const second = heads.filter((h) => h.basis === "PCT_OF_WORKS_COST");
  second.forEach((h) => amountOf.set(h, applyBasis(h, { material, worksCost })));
  const lines = heads.map((h) => ({ ...h, amount: amountOf.get(h) }));
  return {
    heads: lines,
    otherCharges: round(lines.reduce((t, h) => t + h.amount, 0)),
    worksCost,
    totalCost: round(worksCost + second.reduce((t, h) => t + amountOf.get(h), 0)),
  };
}

/**
 * What one unit made from this BOM costs: each line at the BOM's own rate (else the item's),
 * the routing, and the other charges set on the BOM. Read-only.
 */
export async function bomRolledUp(bomId) {
  if (!mongoose.isValidObjectId(String(bomId))) throw notFound("BOM not found");
  const bom = await Bom.findById(bomId).populate("components.item", "sku name").lean();
  if (!bom) throw notFound("BOM not found");
  const mat = await materialCost(bom, { quantity: 1 });
  const ops = await operationCost(bom, { quantity: 1 });
  const operations = round(ops.labour + ops.machine);
  const charges = chargesOn({ material: mat.total, operations, heads: bom.costHeads || [] });
  const fromBom = mat.lines.filter((l) => l.rateSource === "BOM").length;
  const {purchasePrices}=await import('./costAnalysis.js');
  const livePrices=bom.plant?await purchasePrices((bom.components||[]).map(c=>c.item?._id||c.item).filter(Boolean),{plant:bom.plant}):new Map();
  let replacementMaterial=0,missing=0;
  const livePurchase=(bom.components||[]).map((c,i)=>{const latest=livePrices.get(String(c.item?._id||c.item))?.latest||null;const qty=mat.lines[i]?.effectiveQty;const valid=latest&&Number.isFinite(Number(qty))&&qty!=null&&!mat.lines[i]?.problem;const value=valid?round(Number(qty)*latest.rate):null;if(value==null)missing++;else replacementMaterial+=value;return {item:c.item?._id||c.item,latest,quantity:qty??null,value};});
  return {
    livePurchase:{material:missing?null:round(replacementMaterial),pricedSubtotal:round(replacementMaterial),missing,lines:livePurchase,asOf:new Date()},
    bom: { _id: bom._id, code: bom.code, version: bom.version, status: bom.status, makes: Number(bom.quantity || 1) },
    components: (bom.components || []).map((c, i) => {
      const l = mat.lines[i] || {};
      return {
        item: c.item ? { _id: c.item._id, sku: c.item.sku, name: c.item.name } : null,
        quantity: c.quantity, scrapPct: c.scrapPct || 0, isCritical: Boolean(c.isCritical), operationSeq: c.operationSeq,
        grossQuantity: l.effectiveQty, uom: l.uom, bomRate: c.rate ?? null,
        rate: l.rate, rateSource: l.rateSource, lineCost: l.problem ? null : l.amount, problem: l.problem,
      };
    }),
    materialCost: mat.total,
    operationCost: operations,
    heads: charges.heads,
    otherCharges: charges.otherCharges,
    /* Kept for screens that read the earlier names. */
    overheadCost: charges.otherCharges,
    worksCost: charges.worksCost,
    unitCost: charges.totalCost,
    pricing: {
      fromBom,
      fromItem: mat.lines.filter((l) => ["MOVING_AVERAGE", "STANDARD", "LAST_PURCHASE"].includes(l.rateSource)).length,
      unpriced: mat.unpriced,
      unconverted: mat.unconverted,
      unratedOperations: ops.unrated,
    },
    material: mat.total, operation: operations, total: charges.totalCost,
  };
}

/**
 * Design / costing: the other charges on a BOM, per unit made. The list sent replaces the one
 * held (a head at zero is dropped). Not part of the recipe, so it can be set on an approved BOM;
 * a retired one is left as it was. Audited.
 */
export async function setBomCostHeads({ bomId, heads, actor }) {
  if (!mongoose.isValidObjectId(String(bomId))) throw notFound("BOM not found");
  if (!Array.isArray(heads)) throw badRequest("Send the other charges as a list.");
  const bom = await Bom.findById(bomId);
  if (!bom) throw notFound("BOM not found");
  if (bom.status === "OBSOLETE") throw conflict(`${bom.code} v${bom.version} is retired; set the charges on the version in use.`);
  const labelOf = new Map(BOM_HEADS.map((h) => [h.key, h.label]));
  const seen = new Set();
  const clean = [];
  for (const h of heads) {
    if (!labelOf.has(h?.key)) throw badRequest(`"${h?.key}" is not a cost head. Use one of: ${[...labelOf.keys()].join(", ")}.`);
    if (seen.has(h.key)) throw badRequest(`${labelOf.get(h.key)} is listed twice — give it once.`);
    seen.add(h.key);
    const basis = h.basis || "AMOUNT";
    if (!BASIS.includes(basis)) throw badRequest("Basis must be AMOUNT, PCT_OF_MATERIAL or PCT_OF_WORKS_COST.");
    const value = Number(h.value || 0);
    if (!Number.isFinite(value) || value < 0 || (basis !== "AMOUNT" && value > 1000)) throw badRequest(`${labelOf.get(h.key)}: enter an amount or percentage of zero or more.`);
    if (value === 0) continue;
    clean.push({ key: h.key, label: labelOf.get(h.key), basis, value: round(value, 4), note: String(h.note || "").slice(0, 300), by: actor?._id, byName: actor?.name || actor?.email || "", at: new Date() });
  }
  const before = (bom.costHeads || []).map((h) => `${h.key} ${h.basis} ${h.value}`).join("; ");
  bom.costHeads = clean;
  bom.updatedBy = actor?._id;
  await bom.save();
  await recordAudit({
    action: "UPDATE", module: "production", entityType: "Bom", entityId: bom._id, entityNumber: `${bom.number || bom.code} v${bom.version}`, actor,
    message: `Other charges: ${clean.map((h) => `${h.label} ${h.basis === "AMOUNT" ? `₹${h.value}` : `${h.value}% of ${h.basis === "PCT_OF_MATERIAL" ? "material" : "works cost"}`}`).join("; ") || "none"} (were: ${before || "none"})`,
  });
  return bomRolledUp(bom._id);
}

export default { COST_HEADS, BASIS, BOM_HEADS, materialCost, operationCost, buildCostSheet, applyCostSheet, chargesOn, bomRolledUp, setBomCostHeads };
