import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { catalogueContext } from '../tenancy/plantScope.js';
import { materialNameKey } from './bomIngest.js';
import { compatible } from './panelChecks.js';
import { conflict } from '../utils/errors.js';

// Apply explicit ownership even when catalogue middleware is disabled.
export async function materialScope(plant) {
  const scope = await catalogueContext();
  if (!scope) return { filter: { plant: plant || null }, owner: plant || null };
  if (!scope.working || (plant && String(plant) !== String(scope.working)))
    throw conflict('Select the order plant before matching materials.');
  return { filter: scope.cond, owner: scope.isLegacy ? null : scope.working };
}

export const materialId = (owner, name) => new mongoose.Types.ObjectId(createHash('sha256')
  .update(JSON.stringify(['bom-material-v1', String(owner || 'legacy'), materialNameKey(name)]))
  .digest('hex').slice(0, 24));

const code = s => String(s || '').toUpperCase().replace(/[\s._-]/g, '');
export function materialIndex(items) {
  const index = new Map();
  function add(it) {
    for (const k of ['name:' + materialNameKey(it.name), 'sku:' + code(it.sku)]) {
      if (!index.has(k)) index.set(k, []);
      index.get(k).push(it);
    }
  }
  items.forEach(add);
  return { add, find(row) {
    const sku = code(row.rawSku || row.catalogueNo);
    const matches = new Set([...(index.get('name:' + materialNameKey(row.rawName || row.description)) || []),
      ...(sku ? index.get('sku:' + sku) || [] : [])]);
    const [it] = matches;
    if (matches.size > 1 || (it && !compatible(row, it))) throw conflict('Existing material needs review for ' + (row.rawName || row.description) + '. Check SKU, rating and unit.');
    return it;
  } };
}

// Both creation paths use the same Mongo primary key. Concurrent inserts cannot
// both succeed, even when the two requests allocated different stock codes.
export async function insertMaterial(Item, owner, doc) {
  try {
    return await Item.create({ ...doc, _id: materialId(owner, doc.name), plant: owner });
  } catch (e) {
    if (e.code === 11000) throw conflict('Material or code already registered. Refresh the plant master and select the existing item.');
    throw e;
  }
}
