import crypto from 'node:crypto';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { plan, apply, productsOnQuotations, QUOTATION_SIDE, quotationSideCollection } from '../services/productVoltageTidy.js';

/**
 * Takes the voltage ratio out of product names on the Product Master — and leaves every product that
 * is on a quotation exactly as it is.
 *
 *   npm run products:remove-voltage                 preview: what would change; nothing is written
 *   npm run products:remove-voltage -- --apply      do it
 *
 * The same as "Review and remove" on the Product Master screen, from the command line.
 *
 * What it changes — products that are on NO quotation only:
 *   · the voltage ratio comes out of the name and the specification, and the "Voltage ratio" line goes
 *     ("1000 kVA Distribution Transformer, 11/0.433 kV, Copper wound, Oil type"
 *      → "1000 kVA Distribution Transformer, Copper wound, Oil type");
 *   · products that were told apart only by their voltage are then the same product: one is kept, the
 *     others are retired (Discontinued, not offered on a new quotation). Nothing is deleted.
 *
 * What it never touches:
 *   · a product on any quotation (any revision, any status), or on a proforma, an order inquiry or a
 *     sales order — not renamed, not retired, not changed at all; it stays linked as it is;
 *   · any quotation, proforma, order inquiry or sales order — nothing is written to them;
 *   · product codes, prices, stock, BOMs.
 *
 * After --apply it proves it: every quotation, proforma, order inquiry and sales order, and every
 * product left alone, is compared with how it was before the run.
 */

const APPLY = process.argv.includes('--apply');
const PLURAL = { quotation: 'quotations', proforma: 'proformas', 'order inquiry': 'order inquiries', 'sales order': 'sales orders' };
const line = (s = '') => console.log(s);
const pad = (s, n) => String(s ?? '').padEnd(n);
const list = (arr, n = 3) => (arr.length > n ? `${arr.slice(0, n).join(', ')} +${arr.length - n} more` : arr.join(', '));

/** A fingerprint of every document in a collection (or of some of its documents). */
async function fingerprint(collection, filter = {}) {
  const h = crypto.createHash('sha256');
  let n = 0;
  for await (const d of mongoose.connection.db.collection(collection).find(filter).sort({ _id: 1 })) {
    h.update(JSON.stringify(d));
    n += 1;
  }
  return { n, hash: h.digest('hex') };
}

async function snapshot(lockedIds) {
  const docs = {};
  for (const s of QUOTATION_SIDE) docs[s.label] = await fingerprint(quotationSideCollection(s));
  const items = await fingerprint(mongoose.models.Item.collection.collectionName, { _id: { $in: lockedIds } });
  return { docs, items };
}

async function main() {
  await connectDb();
  const p = await plan();
  const retiring = p.merges.flatMap((m) => m.retire.filter((r) => !r.alreadyRetired).map((r) => ({ ...r, keep: m.keep.sku, as: m.name })));

  line(`\nVoltage ratio off the Product Master${APPLY ? '' : '  (PREVIEW — nothing is written)'}`);
  line(`${p.scanned} products checked.\n`);

  line(`Left exactly as they are — on a quotation (${p.leftAsIs.length})`);
  line('  Not renamed, not retired, nothing changed; they stay linked to their documents.');
  for (const r of p.leftAsIs) {
    const on = Object.entries(r.usedOn).map(([k, v]) => `${k} ${list(v)}`).join(' · ');
    line(`  ${pad(r.sku, 26)} ${r.name}`);
    line(`  ${pad('', 26)} on ${on}`);
  }
  if (!p.leftAsIs.length) line('  (none)');

  line(`\nRenamed without the voltage ratio (${p.renames.length})`);
  for (const r of p.renames) {
    line(`  ${pad(r.sku, 26)} ${r.from}`);
    line(`  ${pad('', 26)} → ${r.to}${r.from === r.to ? '   (name unchanged — the voltage comes out of its specification)' : ''}`);
  }
  if (!p.renames.length) line('  (none)');

  line(`\nRetired as the same product as another (${retiring.length}) — Discontinued, kept, not deleted`);
  for (const r of retiring) line(`  ${pad(r.sku, 26)} ${r.name}   → same as ${r.keep} "${r.as}"`);
  if (!retiring.length) line('  (none)');

  if (!APPLY) {
    line(`\n${p.renames.length} to rename, ${retiring.length} to retire, ${p.leftAsIs.length} on a quotation left as they are.`);
    line('Nothing written. Run again with --apply to do it:  npm run products:remove-voltage -- --apply\n');
    return;
  }
  if (p.nothingToDo) { line('\nNothing to do — no product off a quotation carries a voltage ratio.\n'); return; }

  const lockedBefore = await productsOnQuotations();
  const lockedIds = [...lockedBefore.keys()].map((id) => new mongoose.Types.ObjectId(id));
  const before = await snapshot(lockedIds);
  const res = await apply({ planId: p.planId, actor: null });
  const after = await snapshot(lockedIds);

  line(`\n✔ ${res.renamed} renamed, ${res.retired} retired, ${res.leftAsIs} on a quotation left as they are.`);
  line('\nChecked after the run:');
  let ok = true;
  for (const s of QUOTATION_SIDE) {
    const same = before.docs[s.label].hash === after.docs[s.label].hash && before.docs[s.label].n === after.docs[s.label].n;
    ok = ok && same;
    line(`  ${same ? '✔' : '✘'} ${pad(PLURAL[s.label], 16)} ${after.docs[s.label].n} — ${same ? 'unchanged' : 'CHANGED during the run (by someone using the ERP — this script writes none)'}`);
  }
  const sameItems = before.items.hash === after.items.hash;
  ok = ok && sameItems;
  line(`  ${sameItems ? '✔' : '✘'} ${pad('products on them', 16)} ${after.items.n} — ${sameItems ? 'unchanged, still linked' : 'CHANGED during the run (by someone using the ERP)'}`);
  line(ok ? '\nYour quotations were not touched.\n' : '\nSomething above changed while this ran; it was not this script. Run the preview again to see the state now.\n');
}

main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
