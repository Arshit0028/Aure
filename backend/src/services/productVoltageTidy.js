import crypto from 'node:crypto';
import mongoose from 'mongoose';

/**
 * Takes the voltage ratio off the products already on the Product Master (round 105).
 *
 * The voltage ratio is now written by the salesperson on each quotation line, any value. What the
 * master still holds from before is tidied in one reviewed step:
 *
 *   1. RENAME  the "Voltage ratio" specification line goes, and the ratio comes out of the name and
 *              the specification text ("1000 kVA Distribution Transformer, 11/0.433 kV, Copper
 *              wound, Oil type" → "1000 kVA Distribution Transformer, Copper wound, Oil type").
 *   2. MERGE   products that were told apart only by their voltage are then the same product. One
 *              is kept — Active first, then the one with an approved BOM, then the oldest (the first
 *              row of the NEMR list, usually the 11 kV one) — and the others are retired (Discontinued, not
 *              quotable). Nothing is deleted or re-pointed: quotations, orders, work orders, BOMs
 *              and stock that name a retired product keep naming it, with the voltage it was sold at.
 *
 * Codes never change: a code is how every document, BOM and import finds its product.
 *
 * A product on a quotation is left exactly as it is (round 106): not renamed, not retired, nothing
 * changed, and it stays linked. "On a quotation" means any quotation line, any revision, any status —
 * and the documents that carry a quotation line forward: its proforma, its sales order, and the order
 * inquiry it was priced from. Nothing here ever writes to any of those documents.
 *
 * `plan()` says exactly what would change; `apply({ planId })` refuses unless the master is still
 * the one that plan was made from, so what is applied is what was reviewed.
 */

const M = (n) => mongoose.model(n);
/* The whole master and every document, whoever runs it: no plant, division or salesperson filter. */
const SYS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true };

/** The documents that put a product "on a quotation", and the line field that names it. */
export const QUOTATION_SIDE = [
  { model: 'Quotation', collection: 'quotations', field: 'item', label: 'quotation' },
  { model: 'ProformaInvoice', collection: 'proformainvoices', field: 'item', label: 'proforma' },
  { model: 'OrderInquiry', collection: 'orderinquiries', field: 'product', label: 'order inquiry' },
  { model: 'SalesOrder', collection: 'salesorders', field: 'item', label: 'sales order' },
];
export const quotationSideCollection = (s) => mongoose.models[s.model]?.collection?.collectionName || s.collection;

/**
 * Every product on a quotation-side document -> the document numbers, by kind. Read straight from the
 * collections, so a quotation in another plant, division or salesperson's book is never missed.
 */
export async function productsOnQuotations() {
  const db = mongoose.connection.db;
  const on = new Map();
  for (const s of QUOTATION_SIDE) {
    const path = `lines.${s.field}`;
    const rows = await db.collection(quotationSideCollection(s)).aggregate([
      { $match: { [path]: { $ne: null } } },
      { $unwind: '$lines' },
      { $match: { [path]: { $ne: null } } },
      { $group: { _id: `$${path}`, numbers: { $addToSet: '$number' } } },
    ]).toArray();
    for (const r of rows) {
      const k = String(r._id);
      if (!on.has(k)) on.set(k, {});
      on.get(k)[s.label] = r.numbers.filter(Boolean).map(String).sort();
    }
  }
  return on;
}
const isVoltageLabel = (label) => /^voltage( ratio)?$/i.test(String(label || '').trim());
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/* "33/11 kV", "11/0.433 kV", "11kV/415V", "11/415 V" — a ratio with its unit; never "11 kV" alone. */
const RATIO_IN_TEXT = /\d+(?:\.\d+)?\s*(?:k?V)?\s*\/\s*\d+(?:\.\d+)?\s*k?V\b/gi;

/** A text with a ratio taken out, and the comma or the word "ratio" that went with it. */
export function stripRatio(textIn, values = []) {
  let t = String(textIn || '');
  if (!t) return t;
  const patterns = [...new Set(values.filter(Boolean).map((v) => String(v).trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map((v) => new RegExp(esc(v).replace(/\\?\s+/g, '\\s*'), 'gi'));
  patterns.push(new RegExp(RATIO_IN_TEXT.source, 'gi'));
  for (const re of patterns) {
    t = t.replace(new RegExp(`(?:,\\s*|\\s+)?(?:(?:voltage|current)\\s+)?(?:ratio\\s+)?(?:${re.source})`, 'gi'), '');
  }
  return t
    .replace(/\s+,/g, ',')
    .replace(/,\s*,/g, ',')
    .replace(/,\s*;/g, ';')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,;]+|[\s,;]+$/g, '')
    .replace(/,\s*\./g, '.')
    .trim();
}

/* "Group" and "Product" restate the category and sub-category (the NEMR list writes them, an
   imported sheet does not): they do not tell two products apart. */
const specKey = (sheet) => JSON.stringify((sheet || [])
  .filter((s) => !isVoltageLabel(s.label) && !/^(group|product)$/i.test(String(s.label).trim()))
  .map((s) => [String(s.label).trim().toLowerCase(), String(s.value).trim().toLowerCase()])
  .sort());
const nameKey = (n) => String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** What the tidy would do to the master as it is now. */
export async function plan() {
  const Item = M('Item');
  const products = await Item.find({ isProduct: true })
    .select('sku name specifications specSheet productStatus isSaleable isManufactured category subCategory createdAt updatedAt')
    .sort({ createdAt: 1, _id: 1 }).setOptions(SYS).lean();
  const on = await productsOnQuotations();

  /* 1. Each product without its voltage ratio. */
  const after = products.map((p) => {
    const values = (p.specSheet || []).filter((s) => isVoltageLabel(s.label)).map((s) => s.value);
    const name = stripRatio(p.name, values) || p.name;
    const specifications = p.specifications ? stripRatio(p.specifications, values) : p.specifications;
    const specSheet = (p.specSheet || []).filter((s) => !isVoltageLabel(s.label));
    const changed = name !== p.name || (specifications || '') !== (p.specifications || '') || specSheet.length !== (p.specSheet || []).length;
    return { p, name, specifications, specSheet, values, changed, usedOn: on.get(String(p._id)) || null };
  });

  /* A product on a quotation is not touched: listed, never renamed, never retired, never a keeper
     that others are retired into. */
  const leftAsIs = after.filter((a) => a.usedOn && a.changed).map((a) => ({
    _id: a.p._id, sku: a.p.sku, name: a.p.name, voltage: a.values.join(', ') || null, status: a.p.productStatus,
    usedOn: a.usedOn, documents: Object.values(a.usedOn).reduce((t, l) => t + l.length, 0),
  }));
  const free = after.filter((a) => !a.usedOn);

  /* 2. Products (not on a quotation) that are the same once the voltage is gone. */
  const groups = new Map();
  for (const a of free) {
    const key = [a.p.category || '', a.p.subCategory || '', nameKey(a.name), specKey(a.specSheet)].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  const dupGroups = [...groups.values()].filter((g) => g.length > 1);
  const ids = dupGroups.flat().map((a) => a.p._id);
  const bomRows = ids.length
    ? await M('Bom').aggregate([{ $match: { item: { $in: ids }, status: 'APPROVED' } }, { $group: { _id: '$item', n: { $sum: 1 } } }]).option(SYS)
    : [];
  const boms = new Map(bomRows.map((r) => [String(r._id), r.n]));
  const rank = (a) => [a.p.productStatus === 'ACTIVE' ? 1 : 0, boms.get(String(a.p._id)) ? 1 : 0];
  const better = (x, y) => { const a = rank(x); const b = rank(y); for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i] > b[i]; return false; };

  const retire = new Map();
  const merges = [];
  for (const g of dupGroups) {
    let keeper = g[0];
    for (const a of g.slice(1)) if (better(a, keeper)) keeper = a;
    const others = g.filter((a) => a !== keeper);
    for (const o of others) retire.set(String(o.p._id), keeper);
    merges.push({
      name: keeper.name,
      keep: { _id: keeper.p._id, sku: keeper.p.sku, voltage: keeper.values.join(', ') || null, status: keeper.p.productStatus },
      retire: others.map((o) => ({
        _id: o.p._id, sku: o.p.sku, name: o.p.name, voltage: o.values.join(', ') || null, status: o.p.productStatus,
        alreadyRetired: ['DISCONTINUED', 'OBSOLETE'].includes(o.p.productStatus),
        approvedBoms: boms.get(String(o.p._id)) || 0,
      })),
    });
  }

  /* Renames: the products that stay, with their voltage taken out. A retired one keeps its name —
     the voltage it was sold at — so the documents that name it still read correctly. */
  const renames = free.filter((a) => a.changed && !retire.has(String(a.p._id))).map((a) => ({
    _id: a.p._id, sku: a.p.sku, from: a.p.name, to: a.name,
    specificationsFrom: a.p.specifications || '', specificationsTo: a.specifications || '',
    voltage: a.values.join(', ') || null,
  }));
  /* The plan stands for this master and this set of products on quotations: a product put on a
     quotation after the review changes the plan, and the reviewed one is refused. */
  const stamp = crypto.createHash('sha256').update(JSON.stringify([
    products.map((p) => [String(p._id), p.name, p.specifications, p.specSheet, p.productStatus, p.updatedAt]),
    after.filter((a) => a.usedOn).map((a) => String(a.p._id)),
  ])).digest('hex').slice(0, 16);
  return {
    planId: stamp,
    scanned: products.length,
    renames,
    merges,
    leftAsIs,
    retireCount: merges.reduce((t, m) => t + m.retire.filter((r) => !r.alreadyRetired).length, 0),
    nothingToDo: !renames.length && !merges.some((m) => m.retire.some((r) => !r.alreadyRetired)),
  };
}

/** Applies the plan the person reviewed — refused if the master changed since. */
export async function apply({ planId, actor } = {}) {
  const p = await plan();
  if (!planId || planId !== p.planId) {
    throw Object.assign(new Error('The Product Master changed since this was reviewed — review it again.'), { status: 409, statusCode: 409, expose: true, code: 'CONFLICT' });
  }
  if (p.nothingToDo) return { renamed: 0, retired: 0, leftAsIs: p.leftAsIs.length, planId: p.planId };
  const Item = M('Item');
  const ops = [];
  for (const r of p.renames) {
    const doc = await Item.findById(r._id).select('specSheet').setOptions(SYS).lean();
    ops.push({ updateOne: {
      filter: { _id: r._id },
      update: { $set: { name: r.to, specifications: r.specificationsTo, specSheet: (doc?.specSheet || []).filter((s) => !isVoltageLabel(s.label)) } },
    } });
  }
  let retired = 0;
  for (const m of p.merges) {
    for (const r of m.retire) {
      if (r.alreadyRetired) continue;
      retired += 1;
      ops.push({ updateOne: { filter: { _id: r._id }, update: { $set: { productStatus: 'DISCONTINUED', isSaleable: false } } } });
    }
  }
  /* Belt and braces: a write never lands on a product that is on a quotation. */
  const onNow = await productsOnQuotations();
  if (ops.some((o) => onNow.has(String(o.updateOne.filter._id)))) {
    throw Object.assign(new Error('A product in this review was put on a quotation since — review it again.'), { status: 409, statusCode: 409, expose: true, code: 'CONFLICT' });
  }
  if (ops.length) await Item.bulkWrite(ops, { ordered: true });
  try {
    const { recordAudit } = await import('./audit.js');
    await recordAudit({
      action: 'UPDATE', module: 'inventory', entityType: 'Item', entityNumber: `${p.renames.length + retired} products`, actor,
      message: `Voltage ratio moved to the quotation line: ${p.renames.length} product(s) renamed without it, ${retired} retired as the same product as another, ${p.leftAsIs.length} on a quotation left as they are — ${p.merges.map((m) => `${m.retire.map((r) => r.sku).join(', ')} → ${m.keep.sku}`).join('; ').slice(0, 900)}`,
    });
  } catch { /* audit is best effort */ }
  return { renamed: p.renames.length, retired, leftAsIs: p.leftAsIs.length, planId: p.planId };
}

export default { plan, apply, stripRatio, productsOnQuotations };
