#!/usr/bin/env node
/**
 * The Item Master and the Product Master, side by side — read-only.
 *
 *   npm run check:masters              # report only, changes nothing
 *   npm run check:masters -- --views   # also create the read-only views item_master / product_master
 *
 * Reports how many rows each master holds, and the rows that sit on the edge
 * between them: the same name in both masters, and raw materials marked
 * saleable. Nothing is moved — moving a row is
 * "Add from Item Master" / "Move to Item Master" in the app, which checks
 * BOMs and saleability first.
 */
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { MATERIALS, PRODUCTS, ensureCatalogueViews } from '../services/catalogues.js';
import { nameKey } from '../services/stockIngest.js';

const VIEWS = process.argv.includes('--views');

async function main() {
  await mongoose.connect(env.mongoUri);
  const db = mongoose.connection.db;
  const items = db.collection('items');
  console.log(`\nDatabase ${mongoose.connection.name}\n`);

  const [all, materials, products] = await Promise.all([
    items.countDocuments({}), items.countDocuments(MATERIALS), items.countDocuments(PRODUCTS),
  ]);
  console.log(`items collection   ${all}`);
  console.log(`  Item Master      ${materials}`);
  console.log(`  Product Master   ${products}\n`);

  const rows = await items.find({}, { projection: { sku: 1, name: 1, isProduct: 1, isSaleable: 1 } }).toArray();
  const byName = new Map();
  for (const r of rows) byName.set(nameKey(r.name), [...(byName.get(nameKey(r.name)) || []), r]);
  const both = [...byName.values()].filter((list) => list.some((r) => r.isProduct === true) && list.some((r) => r.isProduct !== true));
  const saleableMaterials = rows.filter((r) => r.isProduct !== true && r.isSaleable === true);

  const show = (title, list, fmt) => {
    console.log(`${title}: ${list.length}`);
    for (const x of list.slice(0, 25)) console.log(`  ${fmt(x)}`);
    if (list.length > 25) console.log(`  … and ${list.length - 25} more`);
    console.log('');
  };
  show('Same name in both masters', both, (list) => list.map((r) => `${r.sku} (${r.isProduct === true ? 'product' : 'material'})`).join('  ·  ') + `  "${list[0].name}"`);
  show('Raw materials marked saleable (not quotable until moved to the Product Master)', saleableMaterials, (r) => `${r.sku}  "${r.name}"`);

  if (VIEWS) {
    const done = await ensureCatalogueViews(db);
    console.log(done.length ? `Views: ${done.join(', ')}\n` : 'Views item_master and product_master are already in place.\n');
  } else {
    const have = (await db.listCollections({ type: 'view' }, { nameOnly: true }).toArray()).map((c) => c.name);
    console.log(`Views in place: ${['item_master', 'product_master'].map((v) => `${v} ${have.includes(v) ? 'yes' : 'no'}`).join(', ')}`);
    console.log('The API creates them when it starts; add --views to create them now.\n');
  }
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('\ncheckMasters failed:', err.message, '\n');
  process.exit(1);
});
