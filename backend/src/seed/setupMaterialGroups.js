/**
 * Creates raw-material groups from the codes already in the Item Master and
 * links the items to them. Nothing else changes — no code is renamed.
 *
 *   npm run setup:material-groups              show what would happen
 *   npm run setup:material-groups -- --apply   do it
 *
 * Codes like RM-TRF-0549 give group TRF (prefix RM). The group's name is the
 * most common category of its items (rename it later under Store › Material
 * groups). Items whose code has no group part, and items already in a group,
 * are left as they are. Running it twice changes nothing the second time.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';

const APPLY = process.argv.includes('--apply');
const CODE = /^([A-Z]{1,6})-([A-Z0-9]{2,8})-(\d{2,8})$/;
const M = (n) => mongoose.models[n];

await connectDb();
const items = await M('Item').find({ isProduct: { $ne: true } }).select('sku category materialGroup').lean();
const found = new Map();
for (const it of items) {
  const m = CODE.exec(String(it.sku || ''));
  if (!m) continue;
  const key = m[2];
  const g = found.get(key) || { code: m[2], prefix: m[1], digits: m[3].length, items: [], categories: new Map() };
  g.items.push(it);
  if (it.category) g.categories.set(it.category, (g.categories.get(it.category) || 0) + 1);
  g.digits = Math.max(g.digits, m[3].length);
  found.set(key, g);
}
console.log(`\n${APPLY ? 'APPLYING' : 'DRY RUN (add --apply to make the changes)'} — ${items.length} item-master items, ${found.size} group code(s) found\n`);
let linked = 0;
for (const g of [...found.values()].sort((a, b) => a.code.localeCompare(b.code))) {
  const name = [...g.categories.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || g.code;
  let group = await M('MaterialGroup').findOne({ code: g.code }).lean();
  const toLink = g.items.filter((i) => !i.materialGroup);
  console.log(`  ${g.prefix}-${g.code}-…  ${String(g.items.length).padStart(5)} item(s)  → group ${g.code} "${group?.name || name}"${group ? ' (exists)' : ' (new)'} · ${toLink.length} to link`);
  if (!APPLY) continue;
  if (!group) group = (await M('MaterialGroup').create({ code: g.code, name, codePrefix: g.prefix, digits: g.digits })).toObject();
  if (toLink.length) {
    const r = await M('Item').updateMany({ _id: { $in: toLink.map((i) => i._id) }, materialGroup: { $in: [null, undefined] } }, { $set: { materialGroup: group._id } });
    linked += r.modifiedCount || 0;
  }
}
const loose = items.filter((i) => !CODE.test(String(i.sku || ''))).length;
console.log(`\n${loose} item(s) have codes without a group part — give them a group on the Item Master when convenient.${APPLY ? `\n${linked} item(s) linked. Done.` : ''}\n`);
await mongoose.disconnect();
