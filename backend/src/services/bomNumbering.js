import crypto from 'node:crypto';
import mongoose from 'mongoose';

/**
 * Register numbers and duplicate checks for BOMs and design packages.
 *
 *   BOM/<PLANT>/0001   one number per product's BOM family; versions keep it
 *                      (BOM/NEMR001/0001 v1, v2 …). The number is what a work
 *                      order shows, so "which BOM does WO/2026/00012 use" has
 *                      one answer.
 *   DES/<PLANT>/0001   one per design package; revisions keep it (Rev R01 …).
 *
 * Sequences are per plant, atomic ($inc on a counter), never reused.
 *
 * Duplicates: a BOM's content fingerprint is the sorted list of
 * component · quantity · scrap. Saving a BOM identical to an existing version of
 * the same product reuses that version instead of creating another.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');

/** Pure: same components, same quantities, same scrap → same fingerprint (order does not matter). */
export function fingerprint(components = []) {
  const rows = components.map((c) => `${S(c.item)}|${Math.round(Number(c.quantity || 0) * 1e4) / 1e4}|${Math.round(Number(c.scrapPct || 0) * 100) / 100}`).sort();
  return crypto.createHash('sha1').update(rows.join('\n')).digest('hex').slice(0, 20);
}
export const formatNumber = (prefix, plantCode, seq) => `${prefix}/${String(plantCode || 'PLANT').toUpperCase()}/${String(seq).padStart(4, '0')}`;

async function plantCodeOf(plant) {
  if (plant) { const p = await M('Plant')?.findById(plant).select('code').lean(); if (p?.code) return p.code; }
  const any = await M('Plant')?.findOne({}).sort({ createdAt: 1 }).select('code').lean();
  return any?.code || 'PLANT';
}
async function next(prefix, plant) {
  const code = await plantCodeOf(plant);
  const res = await mongoose.connection.db.collection('register_counters').findOneAndUpdate({ _id: `${prefix}:${code}` }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
  return formatNumber(prefix, code, res?.value?.seq ?? res?.seq);
}

/** The product's BOM number (an existing one, or the next of the plant). */
export async function bomNumberFor({ item, plant }) {
  const existing = await M('Bom').findOne({ item, number: { $nin: [null, ''] } }).select('number').setOptions({ skipPlantScope: true }).lean();
  return existing?.number || next('BOM', plant);
}

/** Gives a BOM its family number and fingerprint if it lacks them. Safe to call repeatedly. */
export async function ensureBomNumber(bom) {
  if (!bom) return null;
  const doc = bom.number && bom.fingerprint ? bom : await M('Bom').findById(bom._id).select('item plant number fingerprint components').lean();
  if (!doc) return null;
  const $set = {};
  if (!doc.number) $set.number = await bomNumberFor({ item: doc.item, plant: doc.plant });
  if (!doc.fingerprint) $set.fingerprint = fingerprint(doc.components);
  if (Object.keys($set).length) await M('Bom').collection.updateOne({ _id: doc._id }, { $set });
  return { ...doc, ...$set };
}

/**
 * An existing BOM of this product with exactly these components — draft, waiting or approved.
 * Rejected, obsolete and cancelled revisions are not offered: reusing one would put a
 * replaced revision back in front of a work order.
 */
export async function findIdenticalBom({ item, components, excludeId }) {
  const fp = fingerprint(components);
  const candidates = await M('Bom').find({ item, status: { $nin: ['REJECTED', 'OBSOLETE', 'CANCELLED'] }, ...(excludeId ? { _id: { $ne: excludeId } } : {}) })
    .select('number code version status fingerprint components isDefault').sort({ version: -1 }).lean();
  return candidates.find((b) => (b.fingerprint || fingerprint(b.components)) === fp) || null;
}

export async function designNumberFor(pkg) {
  if (pkg?.number) return pkg.number;
  const wo = pkg?.workOrder ? await M('WorkOrder').findById(pkg.workOrder).select('plant').lean() : null;
  const number = await next('DES', pkg?.plant || wo?.plant);
  await M('DesignPackage').collection.updateOne({ _id: pkg._id, $or: [{ number: null }, { number: { $exists: false } }] }, { $set: { number } });
  return number;
}

export default { fingerprint, formatNumber, bomNumberFor, ensureBomNumber, findIdenticalBom, designNumberFor };
