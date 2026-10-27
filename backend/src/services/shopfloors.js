import mongoose from 'mongoose';
import { groupOf } from './productCatalog.js';

/**
 * Shop floors — where a work order is built, from its product's Product Master group.
 *
 *   C  MV (HT) Panel       → HT Panel
 *   D  LV (LT) Panel       → LT Panel
 *   A  Transformer         → Transformer
 *   F  Medical Equipment   → Medical Equipment
 *   B, E and ungrouped     → Other
 *
 * A production user can be given one or more shop floors (Setup › Access); they then see only those
 * floors' work orders. Production managers (production.approve) and administrators see every floor,
 * and so does a user with no floor assigned — nothing narrows until an administrator sets it.
 */
export const SHOPFLOORS = [
  { key: 'HT_PANEL', label: 'HT Panel', groups: ['C'] },
  { key: 'LT_PANEL', label: 'LT Panel', groups: ['D'] },
  { key: 'TRANSFORMER', label: 'Transformer', groups: ['A'] },
  { key: 'MEDICAL', label: 'Medical Equipment', groups: ['F'] },
  { key: 'OTHER', label: 'Other', groups: [] },
];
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
  return mine.length ? mine : null;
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

export default { SHOPFLOORS, SHOPFLOOR_KEYS, shopfloorOf, shopfloorLabel, floorsFor, floorCondition };
