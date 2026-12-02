import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { withTransaction } from '../config/db.js';
import { conflict } from '../utils/errors.js';
import { recordAudit } from './audit.js';
import { norm } from './panelBoq.js';
import { isNamedMake, makeKey, withMakes } from './panelOrders.js';

/**
 * Takes the make out of the names on the Item Master (round 115).
 *
 * Rounds 114 named a panel component "description (make)" — "6A, 10kA 1P MCB - Control
 * (SIEMENS/SCHNEIDER)" — when the store created it from an order's materials or imported it from the
 * panel import file. A make is who may supply the material, not another material: the item is now
 * named by its description alone, and its makes are listed on it ("Makes: SIEMENS/SCHNEIDER;
 * ELEMX/CONNECTWELL") and on each BOM line.
 *
 * One reviewed step, as the Product Master's voltage tidy (services/productVoltageTidy.js):
 *
 *   RENAME  an item whose name ends in "(a make)" gets its description as its name; the make joins
 *           the makes listed on it. Its code, unit, stock and history do not change.
 *   MERGE   items that differ only by the make are then the same material. One is kept — an item
 *           already named by the description, else the one in use, else the oldest — and a duplicate
 *           that nothing uses (no stock, BOM, work order, requisition, order or any other document)
 *           is merged into it: its remembered BOQ matches point to the kept item and it is made
 *           inactive, with a note naming the kept item. Nothing is deleted.
 *   LEFT    a duplicate that is in use is left exactly as it is, and listed with where it is used —
 *           merging stock or documents is a person's decision, not a rename.
 *
 * "A make" is a make the system knows: written in a panel BOM (an order's or a quotation's sheet),
 * remembered with a BOQ match, or listed on the item itself ("Make: …"). A bracket that names no
 * known make — "(LSI)", "(50 mm)" — is part of the description and is never touched.
 *
 * `plan()` says exactly what would change; `apply({ planId, groups })` refuses unless the master is
 * still the one that plan was made from, so what is applied is what was reviewed.
 */

const M = (n) => mongoose.model(n);
const S = (v) => String(v?._id ?? v ?? '');
/* The whole master and every document, whoever runs it: no plant, division or owner filter. */
const SYS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true };
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const MAKE_IN_TEXT = /\bMakes?\s*:\s*([^·|\n]*)/i;

/** "6A MCB (SIEMENS/SCHNEIDER)" → { base: "6A MCB", make: "SIEMENS/SCHNEIDER" } when the bracket is
 *  a known make; null otherwise. Pure. */
export function splitMake(name, knownMakes) {
  const m = clean(name).match(/^(.*\S)\s*\(([^()]+)\)$/);
  if (!m) return null;
  const base = clean(m[1]);
  const make = clean(m[2]);
  if (base.length < 3 || !isNamedMake(make) || !knownMakes.has(makeKey(make))) return null;
  return { base, make };
}

/** The makes a text lists: "Make: A · Cat. no.: X" → ["A"]; "Makes: A; B" → ["A", "B"]. Pure. */
export function makesIn(text) {
  const hit = String(text || '').match(MAKE_IN_TEXT);
  return hit ? hit[1].split(/\s*;\s*/).map(clean).filter(isNamedMake) : [];
}

/* ------------------------------------------------------------------------------------------- *
 * Where an item is used — read from the models, so a document type added later is covered.
 * ------------------------------------------------------------------------------------------- */

let modelsLoaded = null;
async function loadModels() {
  if (!modelsLoaded) {
    modelsLoaded = (async () => {
      const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'models');
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.js') || f === 'index.js' || f === 'performanceIndexes.js') continue;
        await import(path.join(dir, f));
      }
    })();
  }
  return modelsLoaded;
}

function itemPaths(schema, prefix = '', depth = 0) {
  const out = [];
  if (!schema || depth > 4) return out;
  schema.eachPath((p, t) => {
    const full = `${prefix}${p}`;
    const ref = t?.options?.ref || t?.caster?.options?.ref || (Array.isArray(t?.options?.type) ? t.options.type[0]?.ref : null);
    if (ref === 'Item') out.push(full);
    if (t?.schema) out.push(...itemPaths(t.schema, `${full}.`, depth + 1));
  });
  return out;
}

const labelOf = (name) => name.replace(/([a-z])([A-Z])/g, '$1 $2');
/* Not "use": the item itself, and the remembered BOQ matches (they are moved to the kept item). */
const NOT_USE = new Set(['Item', 'MaterialAlias']);

/** Every place an item can be named: [{ model, label, collection, paths }]. */
export async function itemReferenceTargets() {
  await loadModels();
  const out = [];
  for (const [name, m] of Object.entries(mongoose.models)) {
    if (NOT_USE.has(name)) continue;
    const paths = [...new Set(itemPaths(m.schema))];
    if (paths.length) out.push({ model: name, label: labelOf(name), collection: m.collection.collectionName, paths });
  }
  return out;
}

/** item id → [labels of the documents that name it], for these ids only. */
export async function whereUsed(ids) {
  const used = new Map();
  if (!ids.length) return used;
  const want = new Set(ids.map(S));
  const oids = ids.map((i) => new mongoose.Types.ObjectId(S(i)));
  const db = mongoose.connection.db;
  const jobs = [];
  for (const t of await itemReferenceTargets()) for (const p of t.paths) jobs.push({ t, p });
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(8, jobs.length) }, async () => {
    while (i < jobs.length) {
      const { t, p } = jobs[i++];
      let vals = [];
      try { vals = await db.collection(t.collection).distinct(p, { [p]: { $in: oids } }); } catch { vals = []; }
      for (const v of vals) {
        const k = S(v);
        if (!want.has(k)) continue;
        if (!used.has(k)) used.set(k, new Set());
        used.get(k).add(t.label);
      }
    }
  }));
  return new Map([...used].map(([k, v]) => [k, [...v].sort()]));
}

/* ------------------------------------------------------------------------------------------- *
 * The makes the system knows
 * ------------------------------------------------------------------------------------------- */

async function knownMakes(items) {
  const db = mongoose.connection.db;
  const coll = (n) => mongoose.models[n]?.collection?.collectionName;
  const lists = await Promise.all([
    db.collection(coll('MaterialAlias') || 'materialaliases').distinct('make').catch(() => []),
    coll('SalesOrder') ? db.collection(coll('SalesOrder')).distinct('lines.panel.sheet.groups.lines.make').catch(() => []) : [],
    /* Order panel sheets are kept beside the order since round 117. */
    coll('OrderPanelSheet') ? db.collection(coll('OrderPanelSheet')).distinct('sheet.groups.lines.make').catch(() => []) : [],
    coll('Quotation') ? db.collection(coll('Quotation')).distinct('lines.panel.sheet.groups.lines.make').catch(() => []) : [],
  ]);
  const set = new Set();
  for (const v of lists.flat()) if (isNamedMake(v)) set.add(makeKey(v));
  for (const it of items) for (const m of [...makesIn(it.description), ...makesIn(it.specifications)]) set.add(makeKey(m));
  return set;
}

/* ------------------------------------------------------------------------------------------- *
 * The plan
 * ------------------------------------------------------------------------------------------- */

const brief = (i) => ({ _id: i._id, sku: i.sku, name: i.name, uom: i.uom?.code || '', group: i.materialGroup?.code || '' });

/** How many active items carry a make in their name — cheap (no where-used scan), for the button. */
export async function count() {
  const items = await M('Item').find({ isProduct: { $ne: true }, isActive: { $ne: false }, name: /\)\s*$/ })
    .select('name description specifications').setOptions(SYS).lean();
  if (!items.length) return { itemsWithMake: 0 };
  const all = await M('Item').find({ isProduct: { $ne: true }, $or: [{ description: /make/i }, { specifications: /make/i }] }).select('description specifications').setOptions(SYS).lean();
  const makes = await knownMakes(all);
  return { itemsWithMake: items.filter((i) => splitMake(i.name, makes)).length };
}

/** What the tidy would do to the Item Master as it is now. */
export async function plan() {
  await loadModels();
  const items = await M('Item').find({ isProduct: { $ne: true } })
    .select('sku name description specifications notes isActive materialGroup uom createdAt updatedAt')
    .populate('uom', 'code').populate('materialGroup', 'code')
    .sort({ createdAt: 1, _id: 1 }).setOptions(SYS).lean();
  const makes = await knownMakes(items);

  /* Items named "description (make)", and the active items already named by a description. */
  const withMake = [];
  for (const it of items) {
    if (it.isActive === false) continue;
    const sp = splitMake(it.name, makes);
    if (sp) withMake.push({ it, ...sp, key: norm(sp.base) });
  }
  const keys = new Set(withMake.map((x) => x.key));
  const plainByKey = new Map();
  for (const it of items) {
    if (it.isActive === false || !keys.has(norm(it.name))) continue;
    if (!plainByKey.has(norm(it.name))) plainByKey.set(norm(it.name), []);
    plainByKey.get(norm(it.name)).push(it);
  }
  const used = await whereUsed([...withMake.map((x) => x.it._id), ...[...plainByKey.values()].flat().map((i) => i._id)]);

  const groups = new Map();
  for (const x of withMake) {
    if (!groups.has(x.key)) groups.set(x.key, []);
    groups.get(x.key).push(x);
  }
  const out = [];
  for (const [key, members] of groups) {
    const plain = plainByKey.get(key) || [];
    const usedBy = (i) => used.get(S(i._id)) || [];
    /* The kept item: one already named by the description (the one in use first), else the
       make-named one in use (most kinds of document), else the oldest. */
    let keeper; let keeperIsPlain = false;
    if (plain.length) { keeper = [...plain].sort((a, b) => usedBy(b).length - usedBy(a).length)[0]; keeperIsPlain = true; }
    else keeper = [...members].sort((a, b) => usedBy(b.it).length - usedBy(a.it).length)[0].it;
    const base = keeperIsPlain ? clean(keeper.name) : members.find((m) => S(m.it._id) === S(keeper._id)).base;
    const groupMakes = [...new Map(members.map((m) => [makeKey(m.make), m.make])).values()];
    const field = makesIn(keeper.specifications).length && !makesIn(keeper.description).length ? 'specifications' : 'description';
    const keepFrom = keeper[field] || '';
    const keepTo = withMakes(keepFrom, [...makesIn(keepFrom), ...groupMakes]);
    const merge = []; const left = [];
    for (const m of members) {
      if (S(m.it._id) === S(keeper._id)) continue;
      const u = usedBy(m.it);
      if (u.length) left.push({ ...brief(m.it), make: m.make, usedOn: u });
      else merge.push({ ...brief(m.it), make: m.make });
    }
    const otherPlain = plain.filter((p) => S(p._id) !== S(keeper._id)).map((p) => ({ ...brief(p), usedOn: usedBy(p) }));
    out.push({
      key, name: base, makes: groupMakes,
      keep: {
        ...brief(keeper), from: keeper.name, to: base, rename: clean(keeper.name) !== base, usedOn: usedBy(keeper),
        field, makesFrom: keepFrom, makesTo: keepTo,
      },
      merge, left, otherPlain,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  const stamp = crypto.createHash('sha256').update(JSON.stringify([
    [...makes].sort(),
    out.map((g) => [g.key, g.keep._id, g.keep.from, g.keep.makesFrom, g.merge.map((x) => S(x._id)), g.left.map((x) => [S(x._id), x.usedOn])]),
    items.filter((i) => withMake.some((x) => x.it === i) || plainByKey.has(norm(i.name))).map((i) => [S(i._id), i.name, i.isActive, i.updatedAt]),
  ])).digest('hex').slice(0, 16);
  return {
    planId: stamp,
    scanned: items.filter((i) => i.isActive !== false).length,
    knownMakes: makes.size,
    groups: out,
    summary: {
      groups: out.length,
      renamed: out.filter((g) => g.keep.rename).length,
      merged: out.reduce((t, g) => t + g.merge.length, 0),
      left: out.reduce((t, g) => t + g.left.length, 0),
      itemsWithMake: withMake.length,
    },
    nothingToDo: !out.some((g) => g.keep.rename || g.merge.length || g.keep.makesFrom !== g.keep.makesTo),
  };
}

/* ------------------------------------------------------------------------------------------- *
 * Apply
 * ------------------------------------------------------------------------------------------- */

const stale = () => conflict('The Item Master changed since this was reviewed — review it again.', { code: 'STALE_PLAN' });

/**
 * Applies the reviewed plan — all of it, or the groups named in `groups` (each group whole: the kept
 * item renamed and its duplicates merged together). In one transaction where the database has them.
 */
export async function apply({ planId, groups = null, actor } = {}) {
  const p = await plan();
  if (!planId || planId !== p.planId) throw stale();
  const want = Array.isArray(groups) && groups.length ? new Set(groups.map(String)) : null;
  const chosen = p.groups.filter((g) => !want || want.has(g.key));
  if (want && chosen.length !== want.size) throw stale();
  /* Belt and braces: nothing merged has come into use since the plan. */
  const nowUsed = await whereUsed(chosen.flatMap((g) => g.merge.map((m) => m._id)));
  if (nowUsed.size) throw stale();
  const Item = M('Item');
  const Alias = M('MaterialAlias');
  const now = new Date();
  const who = actor?.name || actor?.email || 'the store';
  const stampDay = now.toISOString().slice(0, 10);
  const result = { renamed: 0, merged: 0, left: 0, aliasesMoved: 0, groups: 0 };
  await withTransaction(async (session) => {
    const opt = session ? { session } : {};
    for (const g of chosen) {
      const k = g.keep;
      const set = { [k.field]: k.makesTo, updatedBy: actor?._id, updatedAt: now };
      if (k.rename) set.name = k.to;
      const keepDoc = await Item.findById(k._id).select('notes').session(session || null).setOptions(SYS).lean();
      const notes = [keepDoc?.notes, k.rename ? `${stampDay}: name was "${k.from}" — the make is listed under Makes, not in the name (round 115).` : '',
        g.merge.length ? `${stampDay}: ${g.merge.map((m) => m.sku).join(', ')} merged into this item (the same material in another make).` : '']
        .filter(Boolean).join('\n').slice(-4000);
      set.notes = notes;
      await Item.collection.updateOne({ _id: k._id }, { $set: set }, opt);
      if (k.rename) result.renamed += 1;
      for (const m of g.merge) {
        const doc = await Item.findById(m._id).select('notes').session(session || null).setOptions(SYS).lean();
        await Item.collection.updateOne({ _id: m._id }, { $set: {
          name: k.to, isActive: false, updatedBy: actor?._id, updatedAt: now,
          notes: [doc?.notes, `${stampDay}: merged into ${k.sku} by ${who} — the same material; make ${m.make} is listed on ${k.sku}. Was "${m.name}" (round 115).`].filter(Boolean).join('\n').slice(-4000),
        } }, opt);
        result.merged += 1;
      }
      /* Remembered BOQ matches follow the kept item, under its new name. */
      const moved = g.merge.length ? await Alias.collection.updateMany({ item: { $in: g.merge.map((m) => m._id) } }, { $set: { item: k._id, itemSku: k.sku, itemName: k.to, updatedBy: actor?._id } }, opt) : { modifiedCount: 0 };
      await Alias.collection.updateMany({ item: k._id }, { $set: { itemName: k.to, itemSku: k.sku } }, opt);
      result.aliasesMoved += moved.modifiedCount || 0;
      result.left += g.left.length;
      result.groups += 1;
    }
  });
  /* The record: one entry per item touched, and one for the run. */
  for (const g of chosen) {
    const k = g.keep;
    if (k.rename || k.makesFrom !== k.makesTo) {
      await recordAudit({ action: 'UPDATE', module: 'inventory', entityType: 'Item', entityId: k._id, entityNumber: k.sku, actor,
        message: `${k.rename ? `Renamed "${k.from}" → "${k.to}"` : `Makes listed on "${k.to}"`}: ${k.makesTo || '—'}${g.merge.length ? `; ${g.merge.map((m) => m.sku).join(', ')} merged into it` : ''}` }).catch(() => {});
    }
    for (const m of g.merge) {
      await recordAudit({ action: 'UPDATE', module: 'inventory', entityType: 'Item', entityId: m._id, entityNumber: m.sku, actor,
        message: `Merged into ${k.sku} "${k.to}" and made inactive — the same material in make ${m.make}; it was on no document (was "${m.name}")` }).catch(() => {});
    }
  }
  await recordAudit({ action: 'UPDATE', module: 'inventory', entityType: 'Item', entityNumber: `${result.renamed + result.merged} items`, actor,
    message: `Makes taken out of item names: ${result.renamed} renamed, ${result.merged} duplicate(s) merged and made inactive, ${result.aliasesMoved} remembered match(es) moved, ${result.left} in use left as they are` }).catch(() => {});
  return { ...result, planId: p.planId };
}

export default { plan, apply, count, splitMake, makesIn, whereUsed, itemReferenceTargets };
