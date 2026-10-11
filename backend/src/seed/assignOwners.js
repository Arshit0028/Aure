import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';
import '../models/salesCrm.js';
import '../models/costing.js';
import { OWNED, AUTHOR_FIELDS } from '../tenancy/ownerScope.js';

/**
 * Gives existing records their owner — the person who created them (for
 * requisitions and costing requests, the requester). Records with no author
 * at all are listed; --default-owner <email> gives them to one person.
 *
 *   node src/seed/assignOwners.js                 report
 *   node src/seed/assignOwners.js --apply
 *   node src/seed/assignOwners.js --apply --default-owner admin@factory.local
 */
const APPLY = process.argv.includes('--apply');
const di = process.argv.indexOf('--default-owner');
const DEFAULT = di >= 0 ? process.argv[di + 1] : null;

async function main() {
  await connectDb();
  const users = mongoose.connection.db.collection('users');
  const fallback = DEFAULT ? await users.findOne({ email: String(DEFAULT).toLowerCase() }) : null;
  if (DEFAULT && !fallback) throw new Error(`No user with e-mail ${DEFAULT}.`);
  console.log(`\nRecord owners${APPLY ? '' : ' (REPORT — add --apply)'}\n`);
  for (const name of Object.keys(OWNED)) {
    const M = mongoose.models[name];
    if (!M) continue;
    const col = M.collection;
    const missing = { $or: [{ owner: null }, { owner: { $exists: false } }] };
    const total = await col.countDocuments({});
    const without = await col.countDocuments(missing);
    let fixed = 0; let orphan = 0;
    for (const field of AUTHOR_FIELDS[name] || ['createdBy']) {
      const f = { ...missing, [field]: { $ne: null, $exists: true } };
      const n = await col.countDocuments(f);
      if (n && APPLY) {
        const rows = await col.find(f).project({ [field]: 1 }).toArray();
        for (const r of rows) await col.updateOne({ _id: r._id, ...missing }, { $set: { owner: r[field] } });
      }
      fixed += n;
    }
    orphan = APPLY ? await col.countDocuments(missing) : Math.max(0, without - fixed);
    if (orphan && APPLY && fallback) { await col.updateMany(missing, { $set: { owner: fallback._id } }); }
    console.log(`  ${name.padEnd(18)} ${String(total).padStart(6)} records · ${without} without owner → ${fixed} from their author${orphan ? ` · ${orphan} with no author${fallback ? ` → ${fallback.email}` : ' (seen only by ALL-level users; use --default-owner)'}` : ''}`);
  }
  console.log(APPLY ? '\n  ✔ Done.\n' : '\n  Nothing changed.\n');
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
