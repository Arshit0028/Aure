/**
 * Collection-by-collection document counts, for the move to MongoDB Atlas.
 *
 *   node scripts/compare-db-counts.mjs --check-empty <targetUri> [db]
 *       exits 1 if the target database already holds documents (a restore on
 *       top of it would mix or duplicate records)
 *   node scripts/compare-db-counts.mjs <sourceUri> <targetUri> [db] [targetDb]
 *       prints both counts side by side; exits 1 on any difference
 *       (targetDb: the copy's name when it differs, e.g. a rehearsal copy)
 *
 * Read-only on both sides. Used by migrate-to-atlas.sh.
 */
import mongoose from "mongoose";

const args = process.argv.slice(2);
const checkEmpty = args[0] === "--check-empty";
if (checkEmpty) args.shift();
const dbName = (checkEmpty ? args[1] : args[2]) || process.env.DB_NAME || "factory_erp";
const targetDbName = (!checkEmpty && args[3]) || dbName;

async function counts(uri, db = dbName) {
  const conn = await mongoose.createConnection(uri, { dbName: db, serverSelectionTimeoutMS: 15000 }).asPromise();
  try {
    const out = {};
    const list = await conn.db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of list.filter((c) => !c.name.startsWith("system."))) out[name] = await conn.db.collection(name).countDocuments({});
    return out;
  } finally {
    await conn.close();
  }
}

if (checkEmpty) {
  if (!args[0]) { console.error("usage: compare-db-counts.mjs --check-empty <targetUri> [db]"); process.exit(2); }
  const target = await counts(args[0]);
  const held = Object.entries(target).filter(([, n]) => n > 0);
  if (held.length) {
    console.error(`✘ ${dbName} on the target already holds data (${held.length} collection(s), e.g. ${held.slice(0, 3).map(([c, n]) => `${c}: ${n}`).join(", ")}).`);
    console.error("  Nothing was copied. Restore only into an empty database — never on top of one.");
    process.exit(1);
  }
  console.log(`✔ ${dbName} on the target is empty`);
  process.exit(0);
}

if (args.length < 2) { console.error("usage: compare-db-counts.mjs <sourceUri> <targetUri> [db] [targetDb]"); process.exit(2); }
const [source, target] = await Promise.all([counts(args[0]), counts(args[1], targetDbName)]);
if (targetDbName !== dbName) console.log(`${dbName} → ${targetDbName}`);
const names = [...new Set([...Object.keys(source), ...Object.keys(target)])].sort();
let diff = 0;
let total = 0;
for (const n of names) {
  const a = source[n] ?? "—";
  const b = target[n] ?? "—";
  const same = a === b;
  if (!same) diff += 1;
  if (typeof a === "number") total += a;
  console.log(`${same ? "  " : "✘ "}${n.padEnd(40)} ${String(a).padStart(9)} ${String(b).padStart(9)}`);
}
console.log(`\n${names.length} collections, ${total} documents in the source.`);
if (diff) {
  console.error(`✘ ${diff} collection(s) differ — do not switch over; investigate first.`);
  process.exit(1);
}
console.log("✔ every collection matches");
