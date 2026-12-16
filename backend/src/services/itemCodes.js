import mongoose from 'mongoose';
import { nationalCatalogueSelected } from '../tenancy/plantScope.js';
import { badRequest } from '../utils/errors.js';

/**
 * Item Master codes: <prefix>-<GROUP>-<number>, e.g. RM-TRF-0550.
 *
 * The number continues the group's existing series. The first time a group
 * issues a code, the counter starts from the highest number already used by
 * items with that prefix (so RM-TRF-0549 in use → next is RM-TRF-0550), and
 * from then on it is one atomic $inc — two people creating items at the same
 * moment never get the same code. A code that is somehow already taken
 * (imported by hand) is skipped.
 *
 * Counters live in `item_code_counters`, keyed by the prefix ("RM-TRF-").
 */

const M = (n) => mongoose.models[n];
const counters = () => mongoose.connection.db.collection('item_code_counters');
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Pure. Tested. */
export function formatItemCode(prefix, group, seq, digits = 4) {
  return `${prefix}-${group}-${String(seq).padStart(digits, '0')}`;
}

/** Pure: highest number in a list of codes for a stem ("RM-TRF-"). Tested. */
export function highestSeq(codes = [], stem) {
  const rx = new RegExp(`^${esc(stem)}(\\d+)$`);
  return codes.reduce((max, c) => { const m = rx.exec(String(c || '')); return m ? Math.max(max, Number(m[1])) : max; }, 0);
}

async function groupOf(groupId) {
  if (!groupId || !mongoose.isValidObjectId(String(groupId))) throw badRequest('Pick the material group — the code is generated from it.');
  const g = await M('MaterialGroup').findById(groupId).lean();
  if (!g) throw badRequest('Material group not found.');
  if (g.isActive === false) throw badRequest(`Group ${g.code} is inactive.`);
  return g;
}

async function codePrefix(g) { return (await nationalCatalogueSelected() ? 'NILS002-' : '') + (g.codePrefix || 'RM'); }

async function seedCounter(stem) {
  const used = await M('Item').find({ sku: new RegExp(`^${esc(stem)}\\d+$`) }).select('sku').lean();
  const max = highestSeq(used.map((u) => u.sku), stem);
  await counters().updateOne({ _id: stem }, { $max: { seq: max } }, { upsert: true });
}

/** What the next code would be, without taking it (for the form's preview). */
export async function previewItemCode(groupId) {
  const g = await groupOf(groupId);
  const prefix = await codePrefix(g);
  const stem = `${prefix}-${g.code}-`;
  const c = await counters().findOne({ _id: stem });
  const used = c ? null : await M('Item').find({ sku: new RegExp(`^${esc(stem)}\\d+$`) }).select('sku').lean();
  const next = (c ? c.seq : highestSeq(used.map((u) => u.sku), stem)) + 1;
  return { code: formatItemCode(prefix, g.code, next, g.digits || 4), group: { _id: g._id, code: g.code, name: g.name } };
}

/** Takes the next code for a group. */
export async function nextItemCode(groupId) {
  const g = await groupOf(groupId);
  const prefix = await codePrefix(g);
  const stem = `${prefix}-${g.code}-`;
  await seedCounter(stem);
  for (let i = 0; i < 50; i += 1) {
    const r = await counters().findOneAndUpdate({ _id: stem }, { $inc: { seq: 1 } }, { returnDocument: 'after' });
    const seq = (r?.value ?? r)?.seq;
    const code = formatItemCode(prefix, g.code, seq, g.digits || 4);
    if (!(await M('Item').collection.findOne({ sku: code }, { projection: {_id: 1} }))) return code;
  }
  throw badRequest(`Could not find a free code in ${stem} — check the group's counter.`);
}

/**
 * Takes `count` codes for a group at once — an import creating hundreds of items.
 *
 * nextItemCode re-reads every code in the series to seed the counter, which is
 * right for one item and slow for eight hundred. Here the counter is seeded
 * once, the block is reserved with one atomic $inc (so a person creating an
 * item at the same moment gets a code outside it), and any code in the block
 * that is somehow already used is skipped and replaced.
 */
export async function reserveItemCodes(groupId, count) {
  const g = await groupOf(groupId);
  const prefix = await codePrefix(g);
  const stem = `${prefix}-${g.code}-`;
  await seedCounter(stem);
  const codes = [];
  for (let round = 0; codes.length < count && round < 20; round += 1) {
    const need = count - codes.length;
    const r = await counters().findOneAndUpdate({ _id: stem }, { $inc: { seq: need } }, { returnDocument: 'after' });
    const end = (r?.value ?? r)?.seq;
    const block = Array.from({ length: need }, (_, i) => formatItemCode(prefix, g.code, end - need + 1 + i, g.digits || 4));
    const taken = new Set((await M('Item').collection.find({ sku: { $in: block } }, { projection: {sku:1} }).toArray()).map((x) => x.sku));
    codes.push(...block.filter((c) => !taken.has(c)));
  }
  if (codes.length < count) throw badRequest(`Could not find ${count} free codes in ${stem} — check the group's counter.`);
  return { group: g, codes };
}

export default { nextItemCode, previewItemCode, reserveItemCodes, formatItemCode, highestSeq };
