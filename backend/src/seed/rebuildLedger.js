import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';

/**
 * Rebuilds an EMPTY stock ledger — only when no backup can be restored.
 *
 *   node src/seed/rebuildLedger.js            plan (writes nothing)
 *   node src/seed/rebuildLedger.js --apply    write it
 *   node src/seed/rebuildLedger.js --undo-run <run id> [--apply]
 *       removes ONE rebuild run's rows again — only if nothing else has been
 *       posted to the ledger since (so a corrected rebuild can replace it)
 *
 * The balances survived and are kept exactly as they are; the ledger is rebuilt
 * so that it explains them:
 *   1. every movement whose source document survived is re-created with its own
 *      date, quantity and cost — posted GRNs (receipts), posted material issues
 *      and returns (with their unit cost), stock movements;
 *   2. one OPENING row per item · store · batch carries whatever those documents
 *      do not explain (opening stock, production output, dispatches …), dated
 *      before the first surviving movement, with the value that makes the
 *      ledger's value equal the balance's;
 *   3. where more came in on surviving documents than the balance holds, the
 *      difference left without a surviving document (a dispatch, scrap …): a
 *      dated "rebuild reconciliation" row says so, instead of hiding it.
 * Every row is marked rebuilt (rebuiltAt, remarks) and the run is audit-logged.
 * Refuses if the ledger is not empty.
 */
const APPLY = process.argv.includes('--apply');
const r4 = (n) => Number((Number(n) || 0).toFixed(4));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const S = (v) => String(v?._id || v || '');
const keyOf = (item, wh, batch) => `${S(item)}|${S(wh)}|${batch || ''}`;

/** Pure: ledger rows for each key from the surviving documents and the balances. Tested. */
export function planRebuild({ balances, movements, now = new Date() }) {
  const byKey = new Map();
  for (const m of movements) { const k = keyOf(m.item, m.warehouse, m.batchNo); byKey.set(k, [...(byKey.get(k) || []), m]); }
  const rows = []; const report = { keys: 0, rebuiltMovements: 0, openings: 0, reconciliations: [], unbalancedDocuments: [] };
  const balKeys = new Set();
  for (const b of balances) {
    const k = keyOf(b.item, b.warehouse, b.batchNo);
    balKeys.add(k);
    const list = (byKey.get(k) || []).slice().sort((a, c) => new Date(a.date) - new Date(c.date));
    const inQ = list.filter((m) => m.direction === 'IN').reduce((s, m) => s + m.quantity, 0);
    const outQ = list.filter((m) => m.direction === 'OUT').reduce((s, m) => s + m.quantity, 0);
    const inV = list.filter((m) => m.direction === 'IN').reduce((s, m) => s + m.quantity * (m.unitCost || 0), 0);
    const outV = list.filter((m) => m.direction === 'OUT').reduce((s, m) => s + m.quantity * (m.unitCost || 0), 0);
    let openQ = r4(Number(b.quantity || 0) - inQ + outQ);
    let openV = r2(Number(b.valuation || 0) - inV + outV);
    let deficit = 0;
    if (openQ < 0) { deficit = -openQ; openQ = 0; }
    const first = list[0]?.date ? new Date(new Date(list[0].date).getTime() - 1000) : new Date(b.createdAt || now);
    const seq = [];
    if (openQ > 0) seq.push({ kind: 'OPENING', direction: 'IN', quantity: openQ, unitCost: deficit ? 0 : r4(openV / openQ), date: first });
    for (const m of list) seq.push({ kind: 'DOC', ...m });
    if (deficit > 0) {
      /* More came in on surviving documents than is in stock: the rest left without one (dispatch, scrap …). */
      seq.push({ kind: 'RECON', direction: 'OUT', quantity: r4(deficit), unitCost: r4(-openV / deficit), date: now });
      report.reconciliations.push({ key: k, quantity: deficit });
    } else if (openQ === 0 && Math.abs(openV) > 0.005) {
      seq.push({ kind: 'RECON', direction: openV > 0 ? 'IN' : 'OUT', quantity: 0, unitCost: 0, valueOnly: Math.abs(openV), date: now });
      report.reconciliations.push({ key: k, value: openV });
    }
    let q = 0; let v = 0;
    for (const s of seq) {
      const value = s.valueOnly != null ? r2(s.valueOnly) : r2(s.quantity * (s.unitCost || 0));
      q = r4(q + (s.direction === 'IN' ? s.quantity : -s.quantity));
      v = r2(v + (s.direction === 'IN' ? value : -value));
      rows.push({
        item: b.item, warehouse: b.warehouse, batchNo: b.batchNo || undefined, direction: s.direction, quantity: s.quantity,
        signedQuantity: s.direction === 'IN' ? s.quantity : -s.quantity, unitCost: s.unitCost || 0, value,
        balanceAfter: q, valuationAfter: v, postedAt: s.date,
        movementType: s.kind === 'OPENING' ? 'OPENING' : s.kind === 'RECON' ? 'ADJUSTMENT' : s.movementType,
        referenceType: s.kind === 'DOC' ? s.referenceType : 'LedgerRebuild', referenceId: s.kind === 'DOC' ? s.referenceId : undefined,
        referenceNumber: s.kind === 'DOC' ? s.referenceNumber : `REBUILD/${now.toISOString().slice(0, 10)}`,
        remarks: s.kind === 'OPENING' ? 'Rebuilt opening: stock not explained by the surviving documents'
          : s.kind === 'RECON' ? 'Rebuild reconciliation: stock that left without a surviving document (dispatch, scrap …)'
            : `Rebuilt from ${s.referenceType} ${s.referenceNumber || ''}`.trim(),
      });
      if (s.kind === 'DOC') report.rebuiltMovements += 1;
      if (s.kind === 'OPENING') report.openings += 1;
    }
    report.keys += 1;
  }
  for (const [k, list] of byKey) if (!balKeys.has(k)) report.unbalancedDocuments.push({ key: k, movements: list.length });
  return { rows, report };
}

async function main() {
  await connectDb();
  const db = mongoose.connection.db;
  const ledger = db.collection('stockledgerentries');
  const undoIdx = process.argv.indexOf('--undo-run');
  if (undoIdx >= 0) {
    const id = process.argv[undoIdx + 1];
    if (!mongoose.isValidObjectId(id)) throw new Error('Give the run id printed by the rebuild: --undo-run <id>.');
    const run = new mongoose.Types.ObjectId(id);
    const [mine, total] = await Promise.all([ledger.countDocuments({ rebuildRun: run }), ledger.countDocuments()]);
    if (!mine) { console.log(`\n  No rows from run ${id}.\n`); return; }
    if (total !== mine) { console.log(`\n  ✘ ${total - mine} other row(s) were posted since the rebuild — undoing it now would lose them. Nothing done.\n`); process.exitCode = 1; return; }
    console.log(`\n  ${APPLY ? 'Removing' : 'Would remove'} the ${mine} row(s) of rebuild run ${id} (the ledger holds nothing else).`);
    if (!APPLY) { console.log('  Add --apply.\n'); return; }
    await ledger.deleteMany({ rebuildRun: run });
    await db.collection('auditevents').insertOne({ action: 'DELETE', module: 'inventory', entityType: 'StockLedgerEntry', entityNumber: `REBUILD run ${id}`, message: `Rebuild run ${id} undone (${mine} rebuilt rows, nothing else in the ledger) to be rebuilt again`, createdAt: new Date(), updatedAt: new Date() });
    console.log('  ✔ Undone. Run the rebuild again.\n');
    return;
  }
  const existing = await ledger.countDocuments();
  if (existing > 0) { console.log(`\n  ✘ The ledger holds ${existing} rows — this tool only rebuilds an empty ledger. Nothing done.\n`); return; }

  const [balances, grns, issues, moves, items, stores] = await Promise.all([
    db.collection('stockbalances').find({}).toArray(),
    db.collection('grns').find({ status: 'POSTED' }).toArray(),
    db.collection('materialissues').find({ status: { $in: ['POSTED', 'APPROVED', 'COMPLETED'] } }).toArray(),
    db.collection('stockmovements').find({ status: { $nin: ['DRAFT', 'CANCELLED', 'REJECTED'] } }).toArray(),
    db.collection('items').find({}, { projection: { sku: 1 } }).toArray(),
    db.collection('warehouses').find({}, { projection: { code: 1 } }).toArray(),
  ]);
  const movements = [];
  for (const g of grns) for (const l of g.lines || []) {
    const q = Number(l.acceptedQty ?? l.receivedQty ?? 0);
    if (q > 0) movements.push({ item: l.item, warehouse: g.warehouse, batchNo: l.batchNo || '', direction: 'IN', quantity: q, unitCost: Number(l.rate || 0), date: g.postedAt || g.date || g.createdAt, movementType: 'RECEIPT', referenceType: 'Grn', referenceId: g._id, referenceNumber: g.number });
  }
  for (const m of issues) for (const l of m.lines || []) {
    const q = Number(l.quantity || 0);
    if (q > 0) movements.push({ item: l.item, warehouse: m.warehouse, batchNo: l.batchNo || '', direction: m.direction === 'RETURN' ? 'IN' : 'OUT', quantity: q, unitCost: Number(l.unitCost || 0), date: m.postedAt || m.date || m.createdAt, movementType: m.direction === 'RETURN' ? 'RETURN_IN' : 'PRODUCTION_CONSUME', referenceType: 'MaterialIssue', referenceId: m._id, referenceNumber: m.number });
  }
  for (const m of moves) for (const l of m.lines || []) {
    const q = Number(l.quantity || 0);
    if (!(q > 0)) continue;
    const base = { item: l.item, batchNo: l.batchNo || '', quantity: q, unitCost: Number(l.unitCost || 0), date: m.date || m.createdAt, referenceType: 'StockMovement', referenceId: m._id, referenceNumber: m.number };
    if (m.type === 'TRANSFER') {
      movements.push({ ...base, warehouse: m.fromWarehouse, direction: 'OUT', movementType: 'TRANSFER_OUT' });
      movements.push({ ...base, warehouse: m.toWarehouse, direction: 'IN', movementType: 'TRANSFER_IN' });
    } else if (m.type === 'ISSUE') movements.push({ ...base, warehouse: m.fromWarehouse, direction: 'OUT', movementType: 'ISSUE' });
    else if (m.type !== 'ADJUSTMENT') movements.push({ ...base, warehouse: m.toWarehouse || m.fromWarehouse, direction: 'IN', movementType: m.type === 'OPENING' ? 'OPENING' : 'RECEIPT' });
  }
  const now = new Date();
  const { rows, report } = planRebuild({ balances, movements, now });
  const sku = new Map(items.map((i) => [S(i._id), i.sku])); const wh = new Map(stores.map((w) => [S(w._id), w.code]));
  const label = (k) => { const [i, w, b] = k.split('|'); return `${sku.get(i) || i} @ ${wh.get(w) || w}${b ? ` batch ${b}` : ''}`; };

  console.log(`\nLedger rebuild${APPLY ? '' : ' (PLAN — add --apply to write)'}\n`);
  console.log(`  From surviving documents: ${grns.length} posted GRN(s), ${issues.length} material issue(s), ${moves.length} stock movement(s) → ${report.rebuiltMovements} movement row(s)`);
  console.log(`  Opening rows (stock the documents do not explain): ${report.openings}`);
  console.log(`  Total rows to write: ${rows.length} for ${report.keys} item · store · batch balances (balances are not changed)`);
  if (report.reconciliations.length) { console.log(`  ⚠ ${report.reconciliations.length} reconciliation row(s) — stock that left without a surviving document:`); report.reconciliations.slice(0, 12).forEach((r) => console.log(`      ${label(r.key)}: ${r.quantity != null ? `${r.quantity} units` : `value ${r.value}`}`)); }
  if (report.unbalancedDocuments.length) { console.log(`  ⚠ ${report.unbalancedDocuments.length} document movement(s) for item · store pairs that have no balance row (left out):`); report.unbalancedDocuments.slice(0, 8).forEach((r) => console.log(`      ${label(r.key)} (${r.movements})`)); }
  if (!APPLY) { console.log('\n  Nothing written.\n'); return; }

  const run = new mongoose.Types.ObjectId();
  const docs = rows.map((r) => ({ ...r, rebuiltAt: now, rebuildRun: run, createdAt: now, updatedAt: now }));
  for (let i = 0; i < docs.length; i += 500) await ledger.insertMany(docs.slice(i, i + 500), { ordered: true });
  await db.collection('auditevents').insertOne({ action: 'CREATE', module: 'inventory', entityType: 'StockLedgerEntry', entityNumber: `REBUILD/${now.toISOString().slice(0, 10)}`,
    message: `Stock ledger rebuilt after it was found empty: ${docs.length} rows (${report.rebuiltMovements} from documents, ${report.openings} openings, ${report.reconciliations.length} reconciliations). Balances unchanged.`, createdAt: now, updatedAt: now });
  console.log(`\n  ✔ ${docs.length} ledger row(s) written (run ${run}). Run src/seed/checkStore.js.\n`);
}

if (process.argv[1] && process.argv[1].endsWith('rebuildLedger.js')) {
  main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
}
