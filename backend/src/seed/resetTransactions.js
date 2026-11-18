import mongoose from 'mongoose';
import fs from 'node:fs';
import path from 'node:path';
import { connectDb } from '../config/db.js';

/**
 * Reset the transactional data to a clean slate, keeping every master.
 *
 * What this is for
 * ----------------
 * You punched sales orders, work orders and dispatches while testing, and their numbers
 * do not line up (SO/2026/00031 but WO/2026/00042). From §82 onwards a new work order and
 * its dispatch borrow their sales order's number, so the trail reads SO → WO → SHP as one
 * number. That rule only governs *new* documents. The simplest way to make everything line
 * up is to clear the test transactions and punch them again — every fresh chain is then born
 * aligned, with no half-updated copies left behind.
 *
 * This empties the transactional collections (orders, work orders, dispatches, stock ledger,
 * invoices, receipts, …) and restarts their number counters, so the next sales order is
 * SO/<year>/00001 again. It never touches your masters — customers, suppliers, items, BOMs,
 * warehouses, users, roles, the chart of accounts, number-series definitions, inspection and
 * maintenance templates all stay exactly as they are.
 *
 * How it stays safe
 * -----------------
 *  - It works on the collections that are actually in your database, and deletes only from an
 *    explicit list below. A collection it does not recognise is reported and left untouched —
 *    it is never guessed into the delete.
 *  - It is a dry run unless you pass --commit, and even then it refuses to run until you name
 *    the exact database with --confirm <dbname>, so it cannot fire against the wrong one.
 *  - Before it deletes anything it writes every row it is about to remove to JSON files, so the
 *    wipe is reversible (mongoimport brings them back).
 *
 * Usage
 * -----
 *   node src/seed/resetTransactions.js                      # dry run: show what would go, what stays
 *   node src/seed/resetTransactions.js --commit --confirm factory_erp
 *                                                           # actually clear it (after a backup)
 *
 *   --out <dir>          where the backup JSON goes (default: ./reset-backup-<timestamp>)
 *   --no-backup          skip the backup (not advised)
 *   --keep-counters      leave number counters where they are (do NOT restart at /00001)
 *   --include a,b,c      also clear optional groups: audit, files, design (kept by default)
 *
 * Restoring from a backup:  mongoimport --uri "$MONGO_URI" --collection <name> --file <dir>/<name>.json --jsonArray
 *
 * ---------------------------------------------------------------------------------------------
 * A note on GST invoice numbers: if any sales invoice in here was already filed with the tax
 * authority, its series is a legal, gapless register and must not restart. In that case run with
 * --keep-counters (or clear a test database only). For genuinely test data, the default is right.
 */

/* Masters, configuration, templates and auth — NEVER deleted. Collection names (what Mongo
   actually calls them), so the check is exact. */
const KEEP = new Set([
  // parties and product/material masters
  'customers', 'suppliers', 'items', 'materialgroups', 'uoms', 'taxes', 'boms',
  // facilities and plant assets
  'plants', 'warehouses', 'bins', 'workcenters', 'machines', 'shifts', 'downtimereasons',
  // people and access
  'users', 'roles', 'departments', 'apikeys', 'userplantaccesses', 'loginhistories', 'emailotps',
  // accounting structure (the chart, not the postings)
  'accounts', 'costcenters', 'fiscalperiods',
  // configuration, policy, templates, number-series definitions
  'appsettings', 'mailsettings', 'approvalpolicies', 'documenttypes', 'o2cpolicies',
  'numberseries', 'inspectionplans', 'maintenanceschedules', 'productmedia',
]);

/* Transactional collections — the punched documents. Cleared with --commit. Grouped only so the
   dry-run reads clearly; they are cleared together (clearing one group but not another it depends
   on would leave dangling references). */
const CLEAR_GROUPS = {
  'sales / CRM': [
    'salesorders', 'orderinquiries', 'quotations', 'leads', 'orderlifecycles',
    'paymentfollowups', 'documenttransmittals', 'proformainvoices', 'costingrequests',
  ],
  production: [
    'workorders', 'productionentries', 'materialissues', 'jobcards', 'reworkorders',
    'mroissues', 'materialrequirements', 'wocostsheets', 'wocostcloses', 'wobomchanges',
  ],
  quality: ['inspections', 'ncrs'],
  dispatch: ['shipments', 'deliverychallans', 'gateentries', 'gatepasses'],
  store: ['materialrequests', 'storerequisitions', 'stockmovements', 'cyclecounts', 'stockreservations'],
  inventory: ['stockledgerentries', 'stockbalances'],
  purchase: [
    'purchaseorders', 'purchaseorderamendments', 'purchasereturns', 'purchasecomparisons',
    'rfqs', 'supplierquotations', 'supplierpayments', 'vendorbills', 'grns',
  ],
  finance: ['salesinvoices', 'creditnotes', 'salesreturns', 'customerreceipts', 'journalentries', 'expenses'],
  maintenance: ['maintenancelogs', 'breakdowntickets'],
  approvals: ['approvalrequests'],
};

/* Kept by default; cleared only when named in --include. These hold things you may want to
   preserve across a reset (the audit trail, uploaded files, design deliverables). */
const OPTIONAL_GROUPS = {
  audit: ['auditevents'],
  files: ['fileassets', 'businessdocuments'],
  design: ['designpackages', 'designrevisions'],
};

function parseArgs(argv) {
  const has = (f) => argv.includes(f);
  const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const include = (val('--include') || '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    commit: has('--commit'),
    confirm: val('--confirm'),
    out: val('--out'),
    backup: !has('--no-backup'),
    keepCounters: has('--keep-counters'),
    include,
    help: has('--help') || has('-h'),
  };
}

function buildSets(include) {
  const clear = new Set();
  const groups = { ...CLEAR_GROUPS };
  for (const g of include) {
    if (OPTIONAL_GROUPS[g]) groups[`optional: ${g}`] = OPTIONAL_GROUPS[g];
    else console.warn(`  (ignoring unknown --include group "${g}"; valid: ${Object.keys(OPTIONAL_GROUPS).join(', ')})`);
  }
  for (const names of Object.values(groups)) names.forEach((n) => clear.add(n));
  // Optional groups not included stay kept.
  const keep = new Set(KEEP);
  for (const [g, names] of Object.entries(OPTIONAL_GROUPS)) {
    if (!include.includes(g)) names.forEach((n) => keep.add(n));
  }
  return { clear, keep, groups };
}

const pad = (s, n) => String(s).padEnd(n);
const num = (n) => Number(n).toLocaleString('en-IN');

export async function resetTransactions(opts = {}) {
  const { commit = false, confirm, out, backup = true, keepCounters = false, include = [] } = opts;
  const db = mongoose.connection.db;
  const dbName = db.databaseName;
  const { clear, keep, groups } = buildSets(include);

  const present = (await db.listCollections().toArray())
    .map((c) => c.name)
    .filter((n) => !n.startsWith('system.'))
    .sort();

  const counts = {};
  await Promise.all(present.map(async (n) => { counts[n] = await db.collection(n).countDocuments(); }));

  const inClear = present.filter((n) => clear.has(n));
  const inKeep = present.filter((n) => keep.has(n));
  const unknown = present.filter((n) => !clear.has(n) && !keep.has(n));

  console.log(`\nDatabase: ${dbName}`);
  console.log('='.repeat(72));

  console.log('\nWILL CLEAR (transactional):');
  let clearTotal = 0;
  for (const [g, names] of Object.entries(groups)) {
    const live = names.filter((n) => present.includes(n));
    if (!live.length) continue;
    console.log(`  ${g}`);
    for (const n of live) { console.log(`    ${pad(n, 28)} ${num(counts[n])}`); clearTotal += counts[n]; }
  }
  console.log(`  ${pad('', 28)} ${'-'.repeat(10)}`);
  console.log(`  ${pad('rows to delete', 28)} ${num(clearTotal)}`);

  console.log('\nWILL KEEP (masters / config / templates):');
  const keptWithRows = inKeep.filter((n) => counts[n] > 0);
  console.log(`  ${keptWithRows.length} collections, ${num(keptWithRows.reduce((a, n) => a + counts[n], 0))} rows — e.g. ` +
    keptWithRows.slice(0, 8).map((n) => `${n}(${num(counts[n])})`).join(', ') + (keptWithRows.length > 8 ? ', …' : ''));

  if (unknown.length) {
    console.log('\nNOT RECOGNISED — left untouched (review these yourself):');
    for (const n of unknown) console.log(`    ${pad(n, 28)} ${num(counts[n])}`);
  }

  const counterNote = keepCounters ? '(counters left as-is)' : '(counters restart at /00001 for cleared types)';
  console.log(`\nNumber series: ${counterNote}`);

  if (!commit) {
    console.log('\n' + '-'.repeat(72));
    console.log('DRY RUN — nothing was changed.');
    console.log(`To apply:  node src/seed/resetTransactions.js --commit --confirm ${dbName}`);
    console.log('-'.repeat(72) + '\n');
    return { dryRun: true, clearTotal, collections: inClear.length };
  }

  /* -------- committing -------- */
  if (confirm !== dbName) {
    console.error(`\nREFUSED. To clear "${dbName}" you must pass --confirm ${dbName} exactly.`);
    console.error(`You passed --confirm ${confirm ?? '(nothing)'}. Nothing was changed.\n`);
    throw new Error('confirmation mismatch');
  }

  const toClear = inClear.filter((n) => counts[n] > 0);

  if (backup && toClear.length) {
    const dir = out || path.resolve(process.cwd(), `reset-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(dir, { recursive: true });
    console.log(`\nBacking up ${toClear.length} collections to ${dir}`);
    for (const n of toClear) {
      const rows = await db.collection(n).find({}).toArray();
      fs.writeFileSync(path.join(dir, `${n}.json`), JSON.stringify(rows, null, 0));
      console.log(`  ${pad(n, 28)} ${num(rows.length)} rows`);
    }
    console.log(`Restore one with:  mongoimport --uri "$MONGO_URI" --collection <name> --file ${dir}/<name>.json --jsonArray`);
  } else if (!backup) {
    console.log('\n--no-backup: skipping backup.');
  }

  console.log('\nClearing…');
  let deleted = 0;
  for (const n of toClear) {
    const res = await db.collection(n).deleteMany({});
    deleted += res.deletedCount || 0;
    console.log(`  ${pad(n, 28)} removed ${num(res.deletedCount || 0)}`);
  }

  let resetSeries = 0;
  if (!keepCounters) {
    await import('../models/index.js').catch(() => {});
    const series = await db.collection('numberseries').find({}).toArray();
    const collOf = (documentType) => {
      try { return mongoose.model(documentType).collection.name; } catch { /* not registered */ }
      return `${String(documentType).toLowerCase()}s`;
    };
    const resetIds = series.filter((s) => clear.has(collOf(s.documentType))).map((s) => s._id);
    if (resetIds.length) {
      const res = await db.collection('numberseries').updateMany(
        { _id: { $in: resetIds } },
        { $set: { nextNumber: 1, lastResetKey: null } },
      );
      resetSeries = res.modifiedCount || 0;
    }
    console.log(`\nNumber counters restarted for ${resetSeries} series (cleared document types). Kept series untouched.`);
  }

  console.log('\n' + '='.repeat(72));
  console.log(`Done. Removed ${num(deleted)} rows from ${toClear.length} collections. Masters kept. Punch your orders again — each SO → WO → dispatch will be born aligned.`);
  console.log('='.repeat(72) + '\n');
  return { dryRun: false, deleted, collections: toClear.length, resetSeries };
}

export default resetTransactions;

if (process.argv[1]?.endsWith('resetTransactions.js')) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('See the comment at the top of src/seed/resetTransactions.js for full usage.');
    process.exit(0);
  }
  await connectDb();
  try {
    await resetTransactions(opts);
    await mongoose.disconnect();
    process.exit(0);
  } catch (err) {
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  }
}
