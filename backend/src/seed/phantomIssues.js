import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';

/**
 * Material issues that exist on paper twice but moved stock once.
 *
 * Without transactions, an issue that failed half-way leaves its document
 * behind: the work order and the balances took the issue once, but a second
 * MaterialIssue with the same lines exists. Rebuilding the ledger from
 * documents then counts it twice (WO/2026/00011: every component at 2×).
 *
 *   node src/seed/phantomIssues.js            list them (changes nothing)
 *   node src/seed/phantomIssues.js --apply    mark the later duplicate CANCELLED, with the reason
 *
 * A duplicate is: same work order, same direction, the same items and
 * quantities as an earlier issue, and the work order's issued quantities equal
 * ONE of them (so the stock moved once). Anything less certain is only listed.
 */
const APPLY = process.argv.includes('--apply');
const S = (v) => String(v?._id || v || '');
const sig = (lines) => (lines || []).map((l) => `${S(l.item)}:${Math.round(Number(l.quantity || 0) * 1e4)}`).sort().join('|');

/** Pure: which issue documents are later copies of an earlier one that the work order counted once. Tested. */
export function findPhantoms({ issues, workOrders }) {
  const out = [];
  const woById = new Map(workOrders.map((w) => [S(w._id), w]));
  const byWo = new Map();
  for (const m of issues) if (m.status !== 'CANCELLED') byWo.set(S(m.workOrder), [...(byWo.get(S(m.workOrder)) || []), m]);
  for (const [woId, list] of byWo) {
    const wo = woById.get(woId);
    if (!wo) continue;
    const sorted = list.slice().sort((a, b) => new Date(a.postedAt || a.date || a.createdAt) - new Date(b.postedAt || b.date || b.createdAt));
    const book = new Map();
    for (const c of wo.components || []) book.set(S(c.item), (book.get(S(c.item)) || 0) + Number(c.issuedQty || 0) - Number(c.returnedQty || 0));
    const net = new Map();
    for (const m of sorted) for (const l of m.lines || []) net.set(S(l.item), (net.get(S(l.item)) || 0) + (m.direction === 'RETURN' ? -1 : 1) * Number(l.quantity || 0));
    for (let i = 0; i < sorted.length; i += 1) {
      const m = sorted[i];
      const twin = sorted.slice(0, i).find((p) => p.direction === m.direction && sig(p.lines) === sig(m.lines));
      if (!twin) continue;
      /* certain only if removing this copy makes the documents equal the work order */
      const sign = m.direction === 'RETURN' ? -1 : 1;
      const agreesWithout = [...net.keys()].every((item) => {
        const minus = (m.lines || []).filter((l) => S(l.item) === item).reduce((s, l) => s + sign * Number(l.quantity || 0), 0);
        return Math.abs((net.get(item) - minus) - (book.get(item) || 0)) < 1e-6;
      });
      out.push({ workOrder: wo.number, issue: m, twin, certain: agreesWithout });
      if (agreesWithout) for (const l of m.lines || []) net.set(S(l.item), net.get(S(l.item)) - sign * Number(l.quantity || 0));
    }
  }
  return out;
}

async function main() {
  await connectDb();
  const db = mongoose.connection.db;
  const issues = await db.collection('materialissues').find({}).toArray();
  const workOrders = await db.collection('workorders').find({ _id: { $in: [...new Set(issues.map((m) => S(m.workOrder)))].map((id) => new mongoose.Types.ObjectId(id)) } }).toArray();
  const found = findPhantoms({ issues, workOrders });
  console.log(`\nDuplicate material issues${APPLY ? '' : ' (REPORT — add --apply to cancel the certain ones)'}\n`);
  if (!found.length) { console.log('  ✔ None.\n'); return; }
  for (const f of found) console.log(`  ${f.certain ? '✘' : '?'} ${f.workOrder}: ${f.issue.number} (${new Date(f.issue.postedAt || f.issue.date || f.issue.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}, ${f.issue.lines?.length} lines) repeats ${f.twin.number}${f.certain ? ' — the work order counted it once: this copy never moved stock' : ' — NOT certain; check by hand'}`);
  const certain = found.filter((f) => f.certain);
  if (!APPLY) { console.log(`\n  ${certain.length} certain duplicate(s). Nothing changed.\n`); return; }
  for (const f of certain) {
    await db.collection('materialissues').updateOne({ _id: f.issue._id, status: { $ne: 'CANCELLED' } }, { $set: { status: 'CANCELLED', cancelReason: `Duplicate of ${f.twin.number}: the issue failed part-way and was entered again; the work order and stock took it once.`, cancelledAt: new Date() } });
    await db.collection('auditevents').insertOne({ action: 'UPDATE', module: 'production', entityType: 'MaterialIssue', entityId: f.issue._id, entityNumber: f.issue.number, message: `Cancelled as a duplicate of ${f.twin.number} (${f.workOrder}) — moved no stock`, createdAt: new Date(), updatedAt: new Date() });
    console.log(`  ✔ ${f.issue.number} cancelled.`);
  }
  console.log('\n  Next: undo the ledger rebuild and run it again, so the cancelled copy drops out.\n');
}
if (process.argv[1] && process.argv[1].endsWith('phantomIssues.js')) {
  main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
}
