import mongoose from 'mongoose';
import { groupOf } from './productCatalog.js';

/**
 * Shop floors (product lines) — where a work order is built and which Design engineers work it,
 * from the product's Product Master group.
 *
 *   A  Transformer         → Transformer
 *   B  Compact Sub-Station → CSS
 *   C  MV (HT) Panel       → HT Panel
 *   D  LV (LT) Panel       → LT Panel
 *   E  Bus Duct            → Bus Duct
 *   F  Medical Equipment   → Medical Equipment
 *   G  Powder Coating      → Powder Coating
 *   ungrouped              → Other
 *
 * A user can be given one or more lines (Setup › Access): production then sees only those floors'
 * work orders, and a design engineer only that work. Production managers (production.approve) and
 * administrators see every floor, and so does a user with no line assigned — nothing narrows until an
 * administrator sets it. CSS and Bus Duct were part of "Other" before they had floors of their own,
 * so a person given "Other" earlier keeps them (expandLines).
 */
export const SHOPFLOORS = [
  { key: 'TRANSFORMER', label: 'Transformer', groups: ['A'] },
  { key: 'CSS', label: 'CSS (Compact Sub-Station)', groups: ['B'] },
  { key: 'HT_PANEL', label: 'HT Panel', groups: ['C'] },
  { key: 'LT_PANEL', label: 'LT Panel', groups: ['D'] },
  { key: 'BUS_DUCT', label: 'Bus Duct', groups: ['E'] },
  { key: 'MEDICAL', label: 'Medical Equipment', groups: ['F'] },
  { key: 'POWDER_COATING', label: 'Powder Coating', groups: ['G'] },
  { key: 'OTHER', label: 'Other', groups: [] },
];
/** Lines that were inside "Other" before they had their own floor (see above). */
const FORMERLY_OTHER = ['CSS', 'BUS_DUCT'];
/** Pure: a stored line list with what "Other" covered when it was given. Tested. */
export function expandLines(keys = []) {
  const set = new Set(keys);
  if (set.has('OTHER')) FORMERLY_OTHER.forEach((k) => set.add(k));
  return [...set];
}
export const SHOPFLOOR_KEYS = SHOPFLOORS.map((s) => s.key);
const BY_KEY = Object.fromEntries(SHOPFLOORS.map((s) => [s.key, s]));

/** Pure: the shop floor of a product (Item with category / specSheet). */
export function shopfloorOf(item) {
  if (!item) return BY_KEY.OTHER;
  const letter = groupOf(item)?.letter;
  return SHOPFLOORS.find((s) => s.groups.includes(letter)) || BY_KEY.OTHER;
}

export const shopfloorLabel = (key) => BY_KEY[key]?.label || 'Other';

/** Pure: the floors a user may see — null means every floor. */
export function floorsFor(user) {
  const perms = user?.permissionSet;
  if (perms?.has?.('production.approve') || perms?.has?.('admin.update') || perms?.has?.('*')) return null;
  const mine = (user?.shopfloors || []).filter((k) => BY_KEY[k]);
  return mine.length ? expandLines(mine) : null;
}

/**
 * Pure: the product lines a person in Design works — null means every line. Management and
 * administrators see all; a Design Head or engineer with lines set (Setup › Access) sees those.
 */
export function designLinesFor(user) {
  const perms = user?.permissionSet;
  if (perms?.has?.('approvals.approve') || perms?.has?.('admin.update') || perms?.has?.('*')) return null;
  const mine = (user?.shopfloors || []).filter((k) => BY_KEY[k]);
  return mine.length ? expandLines(mine) : null;
}

/**
 * The work-order condition on `item` for given shop floors. Only products carry a group, so
 * "Other" is everything not on a named floor that was left out: a floor list with Other excludes
 * the other named floors' products; without it, it includes only the chosen floors' products.
 */
export async function floorCondition(keys) {
  const want = new Set(keys);
  const items = await mongoose.model('Item').find({ isProduct: true }).select('_id category specSheet').lean();
  if (want.has('OTHER')) return { $nin: items.filter((i) => { const k = shopfloorOf(i).key; return k !== 'OTHER' && !want.has(k); }).map((i) => i._id) };
  return { $in: items.filter((i) => want.has(shopfloorOf(i).key)).map((i) => i._id) };
}

export default { SHOPFLOORS, SHOPFLOOR_KEYS, shopfloorOf, shopfloorLabel, floorsFor, designLinesFor, expandLines, floorCondition };
