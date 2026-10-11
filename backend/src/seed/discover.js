/**
 * Aure — read-only schema discovery.
 *
 *   node src/seed/discover.js                 # all collections
 *   node src/seed/discover.js --full          # also sample values, not just field names
 *   node src/seed/discover.js stockledger     # only collections matching a substring
 *
 * WRITES NOTHING. No models are loaded, so the schema-recompile problem in
 * salesUpgrade.js cannot affect what you see here — this reads the raw
 * collections through the driver, which is the only view that can be trusted.
 *
 * Paste the whole output back and the invariant checker gets written against
 * your real field names instead of guessed ones.
 */
import mongoose from 'mongoose';

const URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
const DB = process.env.DB_NAME || 'factory_erp';
const FULL = process.argv.includes('--full');
const FILTER = process.argv.slice(2).find((a) => !a.startsWith('--')) || '';

/** Collections whose exact shape the money/stock invariants depend on. */
const CRITICAL = [
  'stockledgerentries', 'stockbalances', 'materialissues', 'grns', 'goodsreceipts',
  'purchaseorders', 'purchaserequisitions', 'salesorders', 'salesinvoices', 'invoices',
  'quotations', 'workorders', 'boms', 'jobs', 'items', 'numberseries', 'journalentries',
  'auditevents', 'users', 'roles', 'plants', 'receipts', 'dispatches',
];

const typeOf = (v) => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.length ? `array<${typeOf(v[0])}>[${v.length}]` : 'array<empty>';
  if (v instanceof Date) return 'date';
  if (v?._bsontype === 'ObjectId' || v?.constructor?.name === 'ObjectId') return 'ObjectId';
  if (v?._bsontype === 'Decimal128') return 'Decimal128';
  if (typeof v === 'object') return `object{${Object.keys(v).slice(0, 6).join(',')}}`;
  return typeof v;
};

const preview = (v) => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 19);
  if (typeof v === 'object') return '';
  const s = String(v);
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
};

/** Union of top-level keys across a sample, so optional fields are not missed. */
function shapeOf(docs) {
  const fields = new Map();
  for (const d of docs) {
    for (const [k, v] of Object.entries(d)) {
      if (!fields.has(k)) fields.set(k, { types: new Set(), seen: 0, sample: '' });
      const f = fields.get(k);
      f.types.add(typeOf(v));
      f.seen += 1;
      if (!f.sample) f.sample = preview(v);
    }
  }
  return fields;
}

async function main() {
  await mongoose.connect(URI, { dbName: DB, serverSelectionTimeoutMS: 8000 });
  const db = mongoose.connection.db;

  const admin = db.admin();
  let status = {};
  try {
    const si = await admin.serverStatus();
    status = {
      version: si.version,
      uptimeHours: (si.uptime / 3600).toFixed(1),
      replicaSet: si.repl?.setName || 'NONE (standalone — no transactions, no PITR)',
      connections: si.connections?.current,
    };
  } catch { status = { note: 'serverStatus not permitted' }; }

  console.log('='.repeat(78));
  console.log(`AURE SCHEMA DISCOVERY   db=${DB}   ${new Date().toISOString()}`);
  console.log('='.repeat(78));
  for (const [k, v] of Object.entries(status)) console.log(`  ${k.padEnd(16)} ${v}`);

  const all = (await db.listCollections().toArray())
    .map((c) => c.name)
    .filter((n) => !n.startsWith('system.'))
    .sort();

  const wanted = FILTER ? all.filter((n) => n.includes(FILTER.toLowerCase())) : all;

  // --- counts first, so empty critical collections are obvious immediately ---
  console.log(`\n${'-'.repeat(78)}\nCOUNTS (${all.length} collections)\n${'-'.repeat(78)}`);
  const counts = {};
  for (const name of all) {
    counts[name] = await db.collection(name).estimatedDocumentCount();
  }
  const missing = CRITICAL.filter((c) => !(c in counts));
  const empty = CRITICAL.filter((c) => counts[c] === 0);

  for (const name of all) {
    const flag = CRITICAL.includes(name) ? (counts[name] === 0 ? '  <-- EMPTY, CRITICAL' : '  *') : '';
    console.log(`  ${String(counts[name]).padStart(8)}  ${name}${flag}`);
  }
  if (empty.length) console.log(`\n  !! EMPTY CRITICAL COLLECTIONS: ${empty.join(', ')}`);
  if (missing.length) console.log(`  ?? NOT PRESENT (may be named differently): ${missing.join(', ')}`);

  // --- shapes ---
  console.log(`\n${'-'.repeat(78)}\nFIELD SHAPES (union over up to 25 newest docs each)\n${'-'.repeat(78)}`);
  for (const name of wanted) {
    if (!counts[name]) continue;
    const docs = await db.collection(name).find({}).sort({ _id: -1 }).limit(25).toArray();
    const fields = shapeOf(docs);
    console.log(`\n### ${name}  (${counts[name]} docs, sampled ${docs.length})`);
    for (const [k, f] of [...fields].sort((a, b) => a[0].localeCompare(b[0]))) {
      const opt = f.seen < docs.length ? ` [in ${f.seen}/${docs.length}]` : '';
      const val = FULL && f.sample ? `  = ${f.sample}` : '';
      console.log(`    ${k.padEnd(28)} ${[...f.types].join('|')}${opt}${val}`);
    }
  }

  // --- indexes on the collections where a missing unique index is a money bug ---
  console.log(`\n${'-'.repeat(78)}\nINDEXES on critical collections\n${'-'.repeat(78)}`);
  for (const name of CRITICAL) {
    if (!counts[name]) continue;
    const idx = await db.collection(name).indexes();
    console.log(`\n### ${name}`);
    for (const i of idx) {
      const u = i.unique ? '  UNIQUE' : '';
      const p = i.partialFilterExpression ? `  partial=${JSON.stringify(i.partialFilterExpression)}` : '';
      console.log(`    ${i.name.padEnd(34)} ${JSON.stringify(i.key)}${u}${p}`);
    }
  }

  // --- the three things the invariant checker needs verbatim ---
  console.log(`\n${'-'.repeat(78)}\nKEY REFERENCE DATA\n${'-'.repeat(78)}`);

  for (const [label, coll, proj] of [
    ['NUMBER SERIES', 'numberseries', {}],
    ['ROLES', 'roles', { name: 1, key: 1, code: 1 }],
    ['PLANTS', 'plants', { code: 1, name: 1, gstin: 1 }],
  ]) {
    if (!counts[coll]) { console.log(`\n### ${label}: collection '${coll}' absent or empty`); continue; }
    const rows = await db.collection(coll).find({}, { projection: proj }).limit(40).toArray();
    console.log(`\n### ${label} (${counts[coll]})`);
    for (const r of rows) console.log('    ' + JSON.stringify(r));
  }

  // distinct referenceType values tell the checker which documents post to the ledger
  if (counts.stockledgerentries) {
    const kinds = await db.collection('stockledgerentries').distinct('referenceType');
    console.log(`\n### LEDGER referenceType values: ${JSON.stringify(kinds)}`);
    const newest = await db.collection('stockledgerentries').find({}).sort({ _id: -1 }).limit(1).toArray();
    console.log(`### LEDGER newest row: ${JSON.stringify(newest[0])}`);
  }

  console.log(`\n${'='.repeat(78)}\nDone. Nothing was written. Paste this whole output back.\n${'='.repeat(78)}`);
  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error('\nFAILED:', e.message);
  console.error('If this is a connection error, check MongoDB is running and MONGO_URI/DB_NAME are right.');
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
