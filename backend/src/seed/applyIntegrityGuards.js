import mongoose from 'mongoose';
import { connectDb } from '../config/db.js';
import { PROPOSED_INDEXES } from './checkIntegrity.js';

/**
 * Adds the unique indexes `checkIntegrity` proposes — the migration that file's comment refers to.
 *
 * Each one closes a way the same thing could be stored twice:
 *
 *   JournalEntry    {idempotencyKey}       one journal per business event — an invoice or a
 *                                          receipt can never post to the books twice
 *   ApprovalRequest {entityType, entityId} one live approval per document — a double submit
 *                                          cannot open two
 *   Bom             {item}                 one standard BOM per product
 *   Warehouse       {code}                 store codes identify stores in imports and at the gate
 *   Shipment        {workOrder}            a work order is dispatched once
 *
 * A unique index cannot be built on data that already breaks it, and a failed build while the
 * server is starting is a poor way to find that out. So this checks each rule against the real
 * rows first, adds only the ones that already hold, and prints the offending groups for the ones
 * that do not — so they can be cleaned up and the migration run again.
 *
 *   node src/seed/applyIntegrityGuards.js            dry run: what would be added, what blocks it
 *   node src/seed/applyIntegrityGuards.js --commit   add the ones that are safe
 *
 * The Shipment rule is held back unless asked for. It only holds if dispatch writes the work order
 * as the shipment is created rather than afterwards, so add it with --include-shipment and post a
 * test dispatch before relying on it.
 */

/** The groups that would break a unique rule, worst first. Empty means the rule already holds. */
async function duplicateGroups(coll, keys, filter) {
  const id = Object.fromEntries(Object.keys(keys).map((k) => [k.replace(/\./g, '_'), '$' + k]));
  return coll.aggregate([
    ...(filter && Object.keys(filter).length ? [{ $match: filter }] : []),
    { $group: { _id: id, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
    { $sort: { n: -1 } },
    { $limit: 10 },
  ]).toArray();
}

export async function applyGuards({ commit = false, includeShipment = false } = {}) {
  const db = mongoose.connection.db;
  const live = new Set((await db.listCollections().toArray()).map((c) => c.name));
  let added = 0; let blocked = 0; let already = 0; let held = 0;

  for (const g of PROPOSED_INDEXES) {
    let Model;
    try { Model = mongoose.model(g.model); } catch { continue; }
    const coll = Model.collection.name;
    const label = `${g.model} {${Object.keys(g.key).join(', ')}}`.padEnd(44);

    if (!live.has(coll)) { console.log(`  -  ${label} collection not there yet — nothing to do`); continue; }
    if (g.model === 'Shipment' && !includeShipment) {
      held += 1;
      console.log(`  ~  ${label} held back (add with --include-shipment, then post a test dispatch)`);
      continue;
    }

    const c = db.collection(coll);
    const want = Object.keys(g.key).join(',');
    const have = await c.indexes();
    if (have.some((i) => Object.keys(i.key).join(',') === want && i.unique)) {
      already += 1; console.log(`  OK ${label} already enforced`); continue;
    }

    const dupes = await duplicateGroups(c, g.key, g.options && g.options.partialFilterExpression);
    if (dupes.length) {
      blocked += 1;
      console.log(`  !! ${label} BLOCKED — ${dupes.length} duplicate group(s):`);
      for (const d of dupes.slice(0, 3)) console.log(`        ${JSON.stringify(d._id)} x${d.n}`);
      console.log('        clean these up, then run this again');
      continue;
    }

    if (!commit) { added += 1; console.log(`  +  ${label} would be added — ${g.why}`); continue; }
    try {
      await c.createIndex(g.key, { ...g.options, background: true });
      added += 1; console.log(`  ++ ${label} added — ${g.why}`);
    } catch (err) {
      blocked += 1; console.log(`  !! ${label} failed: ${String(err.message).slice(0, 110)}`);
    }
  }

  console.log(`\n${commit ? 'Added' : 'Would add'} ${added}; already enforced ${already}; blocked ${blocked}; held back ${held}.`);
  if (!commit && added) console.log('Re-run with --commit to apply.');
  return { added, blocked, already, held };
}

export default applyGuards;

if (process.argv[1] && process.argv[1].endsWith('applyIntegrityGuards.js')) {
  await connectDb();
  await import('../models/index.js').catch(() => {});
  await applyGuards({
    commit: process.argv.includes('--commit'),
    includeShipment: process.argv.includes('--include-shipment'),
  });
  await mongoose.disconnect();
  process.exit(0);
}
