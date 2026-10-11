import fs from 'node:fs';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';

/**
 * Database health — read-only, straight through the MongoDB driver (no
 * Mongoose hooks, no plant scoping), each step on its own so one failure
 * cannot hide the rest.
 *
 *   node src/seed/diagnose.js
 *
 * Answers: is the server up and how long since it (re)started; how full is the
 * disk; how many records each key collection holds; when the stock ledger was
 * last written; whether anything was dropped, repaired or crashed (from the
 * server's log); whether the collections validate; and which read of
 * PO/2026/00013 resets the connection.
 */
const out = (s = '') => console.log(s);
const gb = (n) => `${(Number(n || 0) / 1024 ** 3).toFixed(1)} GB`;
const when = (d) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '—');
async function step(title, fn) {
  try { await fn(); } catch (e) { out(`  ✘ ${title}: ${e.message}`); }
}

async function main() {
  await connectDb();
  const db = mongoose.connection.db;
  const admin = db.admin();
  let logPath = null; let dbPath = null; let ledgerCount = null; let balanceCount = null;
  out('\nDatabase health (read-only)\n');

  await step('server', async () => {
    const s = await admin.serverStatus();
    const opts = await admin.command({ getCmdLineOpts: 1 }).catch(() => ({}));
    logPath = opts?.parsed?.systemLog?.path || null; dbPath = opts?.parsed?.storage?.dbPath || null;
    const up = Number(s.uptime || 0);
    out(`  Server ${s.version} on ${s.host} · up ${up > 86400 ? `${(up / 86400).toFixed(1)} days` : `${(up / 3600).toFixed(1)} hours`} (started ${when(Date.now() - up * 1000)})`);
    out(`  Data folder ${dbPath || '(default)'} · log ${logPath || '(console / not configured)'}`);
  });
  await step('disk', async () => {
    const st = await db.stats();
    const pct = st.fsTotalSize ? Math.round((st.fsUsedSize / st.fsTotalSize) * 100) : null;
    out(`  Database ${db.databaseName}: ${st.collections} collections, data ${gb(st.dataSize)}, on disk ${gb(st.storageSize + (st.indexSize || 0))} · disk ${pct == null ? 'size unknown' : `${pct}% full (${gb(st.fsTotalSize - st.fsUsedSize)} free)`}${pct >= 95 ? '  ← DISK NEARLY FULL' : ''}`);
  });

  out('\n  Records per collection (raw counts):');
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
  const want = ['stockledgerentries', 'stockbalances', 'stockmovements', 'materialissues', 'grns', 'gateentries', 'purchaseorders', 'po_line_closures', 'workorders', 'items', 'salesorders', 'salesinvoices', 'journalentries', 'auditevents'];
  for (const n of want) {
    await step(n, async () => {
      if (!names.includes(n)) { out(`    ${n.padEnd(22)} — collection does not exist`); return; }
      const c = await db.collection(n).countDocuments();
      if (n === 'stockledgerentries') ledgerCount = c;
      if (n === 'stockbalances') balanceCount = c;
      out(`    ${n.padEnd(22)} ${String(c).padStart(8)}`);
    });
  }
  await step('model mapping', async () => {
    out(`\n  StockLedgerEntry model reads "${mongoose.models.StockLedgerEntry?.collection?.collectionName}"`);
  });

  await step('ledger', async () => {
    const col = db.collection('stockledgerentries');
    const first = await col.find({}).sort({ postedAt: 1 }).limit(1).toArray();
    const last = await col.find({}).sort({ postedAt: -1 }).limit(5).toArray();
    out(`  Stock ledger: first entry ${when(first[0]?.postedAt)} · last ${when(last[0]?.postedAt)}`);
    for (const e of last) out(`    ${when(e.postedAt)}  ${e.movementType} ${e.direction} ${e.quantity} · ${e.referenceType} ${e.referenceNumber || ''}`);
  });

  await step('audit', async () => {
    const col = db.collection('auditevents');
    const since = new Date(Date.now() - 3 * 864e5);
    const recent = await col.find({ createdAt: { $gte: since } }).sort({ createdAt: -1 }).limit(400).toArray();
    const del = recent.filter((a) => /DELETE|PURGE|RESET/i.test(String(a.action)) || /ledger|wipe|clear|reset/i.test(String(a.message || '')));
    out(`\n  Audit log, last 3 days: ${recent.length} event(s); deletions / resets: ${del.length}`);
    for (const a of del.slice(0, 10)) out(`    ${when(a.createdAt)}  ${a.action} ${a.entityType || ''} ${a.entityNumber || ''} — ${String(a.message || '').slice(0, 120)}`);
  });

  const pattern = /drop|repair|salvage|WiredTiger error|checksum|No space left|Fatal|fassert|Invariant|corrupt|unclean shutdown|recover/i;
  await step('server log (memory)', async () => {
    const lg = await admin.command({ getLog: 'global' });
    const hits = (lg.log || []).filter((l) => pattern.test(l));
    out(`\n  Server log since start: ${hits.length} line(s) about drops / repair / crashes`);
    hits.slice(-12).forEach((l) => out(`    ${l.slice(0, 220)}`));
  });
  await step('server log (file)', async () => {
    if (!logPath || !fs.existsSync(logPath)) return;
    const text = fs.readFileSync(logPath, 'utf8');
    const lines = text.split('\n').slice(-60000).filter((l) => pattern.test(l));
    out(`  Log file ${logPath}: ${lines.length} matching line(s) in the last 60,000`);
    lines.slice(-20).forEach((l) => out(`    ${l.slice(0, 220)}`));
  });

  out('\n  Collection checks (validate, quick):');
  for (const n of ['stockledgerentries', 'stockbalances', 'materialissues', 'grns', 'gateentries', 'purchaseorders']) {
    await step(`validate ${n}`, async () => {
      if (!names.includes(n)) return;
      const v = await db.command({ validate: n, full: false });
      out(`    ${n.padEnd(22)} ${v.valid ? 'valid' : 'NOT VALID'} · ${v.nrecords ?? v.count ?? '?'} records${v.errors?.length ? ` · errors: ${v.errors.slice(0, 2).join('; ')}` : ''}${v.warnings?.length ? ` · warnings: ${v.warnings.slice(0, 2).join('; ')}` : ''}`);
    });
  }

  out('\n  Reading PO/2026/00013 piece by piece (where does the connection reset?):');
  await step('PO/2026/00013', async () => {
    const po = await db.collection('purchaseorders').findOne({ number: 'PO/2026/00013' });
    out(`    purchase order        ${po ? 'read' : 'not found'}`);
    if (!po) return;
    for (const [n, f] of [['gateentries', { purchaseOrder: po._id }], ['grns', { purchaseOrder: po._id }], ['po_line_closures', { purchaseOrder: po._id }], ['supplier_invoice_matches', { purchaseOrder: po._id }]]) {
      await step(`  ${n}`, async () => { const r = await db.collection(n).find(f).toArray(); out(`    ${n.padEnd(22)} ${r.length} read`); });
    }
  });

  out('\n  Verdict');
  if (ledgerCount === 0 && balanceCount > 0) {
    out('  ✘ The stock ledger collection is EMPTY while 2,000+ balances exist. Every movement record is gone from');
    out('    this database. Nothing in Aure deletes ledger rows; look at the log lines above (drop / repair) and at');
    out('    what was run against the database since yesterday evening. Restore stockledgerentries from a backup.');
    out('    Do NOT run --fix-balances or any --apply until it is back: they would follow an empty ledger.');
  } else if (ledgerCount > 0) out(`  ✔ The stock ledger holds ${ledgerCount} entries.`);
  out('');
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
