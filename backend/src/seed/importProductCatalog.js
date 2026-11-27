import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { importCatalog, workbookToData } from '../services/productCatalog.js';

/**
 * NEMR product list → Product Master (the same rows the store's Item master uses).
 * The same import is on the Product Master screen: "NEMR product list".
 *
 *   node src/seed/importProductCatalog.js                         preview
 *   node src/seed/importProductCatalog.js --apply                 create (ACTIVE)
 *   node src/seed/importProductCatalog.js --apply --draft         create as DRAFT
 *   node src/seed/importProductCatalog.js --apply --update        also refresh group / product / specs of existing codes
 *   node src/seed/importProductCatalog.js --file ~/Downloads/NEMR_Product_List.xlsx --apply
 *
 * Never changes prices, status or stock of an existing product; never deletes.
 * Also repairs products created by the first version of this script, which
 * left them out of the Product Master.
 */

const args = process.argv.slice(2);
const fileArg = args.includes('--file') ? args[args.indexOf('--file') + 1] : null;
const here = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const data = fileArg
    ? workbookToData(fs.readFileSync(path.resolve(fileArg.replace(/^~(?=\/)/, process.env.HOME || '~'))))
    : JSON.parse(fs.readFileSync(path.join(here, 'data/nemrProductCatalog.json'), 'utf8'));
  await connectDb();
  const s = await importCatalog({ data, apply: args.includes('--apply'), status: args.includes('--draft') ? 'DRAFT' : 'ACTIVE', update: args.includes('--update') });
  console.log(`\nNEMR product list → Product Master${args.includes('--apply') ? '' : ' (PREVIEW)'}\n`);
  for (const g of s.groups) console.log(`  ${String(g.count).padStart(4)}  ${g.group} › ${g.product}${g.new !== g.count ? `  (${g.count - g.new} already there)` : ''}`);
  console.log(`  ----\n  ${String(s.total).padStart(4)}  products · ${s.toCreate} new · unit ${s.unit} · GST ${s.gst ?? 'not set'}% · status ${s.status}`);
  if (s.notProduct) console.log(`        ${s.notProduct} existing code(s) are not in the Product Master yet — they are added to it.`);
  if (s.others.length) {
    console.log('\n  Other products in the Product Master (archive duplicates such as an old "63 Kva"):');
    for (const o of s.others) console.log(`    ${o.sku.padEnd(22)} ${o.name} · ${o.category || '—'} · ${o.status || ''}`);
  }
  if (!args.includes('--apply')) { console.log('\n  Nothing written. Add --apply to create them.\n'); return; }
  console.log(`\n  ✔ ${s.created} created, ${s.updated} updated${s.failed.length ? `, ✘ ${s.failed.length} failed:` : '.'}`);
  for (const f of s.failed.slice(0, 20)) console.log(`    ${f.sku}: ${f.message}`);
  if (s.leftOnQuotation) console.log(`  ${s.leftOnQuotation} product(s) on a quotation left exactly as they are (the import never changes those).`);
  console.log('');
}

main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
