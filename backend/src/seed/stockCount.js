import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import XLSX from 'xlsx';
import '../tenancy/plantScope.js'; // first, as in app.js
import { withoutPlantScope } from '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';

/**
 * Physical stock count → adjustments. The way to correct stock that is wrong
 * (placeholder opening quantities, a zero-cost opening, a count difference)
 * without ever editing the ledger.
 *
 *   node src/seed/stockCount.js --template [--warehouse FFS01]
 *       writes stock-count-YYYY-MM-DD.xlsx: every item in stock with its system
 *       quantity and average cost. Fill "Counted qty" for what you counted;
 *       leave a row blank to leave it alone. "Rate" is only for stock that
 *       has no cost yet (or an item found that the system does not have).
 *
 *   node src/seed/stockCount.js --file stock-count-2026-10-09.xlsx            preview
 *   node src/seed/stockCount.js --file stock-count-2026-10-09.xlsx --apply    post
 *
 * Posting: one ADJUSTMENT document per store; each line goes through the same
 * stock posting as every other movement (ledger row + balance + moving average),
 * so the ledger explains the new balance. Counted more → IN at the stock's
 * average cost (or the Rate given); counted less → OUT at average cost; same
 * quantity but no cost and a Rate given → revalued (out at ₹0, in at the Rate).
 */

const args = process.argv.slice(2);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const APPLY = args.includes('--apply');
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const COLS = ['Item code', 'Item name', 'UOM', 'Store', 'Batch', 'System qty', 'Avg cost', 'Counted qty', 'Rate (only if no cost)', 'Remarks'];

/** Pure: what each counted row does. Tested. */
export function planCount(rows, { balanceOf, itemOf, storeOf }) {
  const errors = []; const actions = []; const seen = new Set();
  for (const r of rows) {
    if (r.counted === '' || r.counted == null) continue; // not counted — left alone
    const counted = Number(r.counted);
    const it = itemOf(r.sku); const wh = storeOf(r.store);
    const where = `row ${r.row} ${r.sku} @ ${r.store}`;
    if (!it) { errors.push(`${where}: item code not on the Item master`); continue; }
    if (!wh) { errors.push(`${where}: store code not found`); continue; }
    if (!Number.isFinite(counted) || counted < 0) { errors.push(`${where}: counted quantity must be zero or more`); continue; }
    const k = `${it._id}|${wh._id}|${r.batch || ''}`;
    if (seen.has(k)) { errors.push(`${where}: the same item, store and batch is counted twice`); continue; }
    seen.add(k);
    const bal = balanceOf(it._id, wh._id, r.batch || '') || { quantity: 0, avgCost: 0, valuation: 0 };
    const rate = Number(r.rate) > 0 ? Number(r.rate) : null;
    const diff = r3(counted - bal.quantity);
    const base = { row: r.row, item: it, store: wh, batch: r.batch || '', system: r3(bal.quantity), counted: r3(counted), remarks: r.remarks || '' };
    if (diff > 0) {
      const cost = rate || (bal.avgCost > 0 ? bal.avgCost : null) || (Number(it.standardCost) > 1 ? Number(it.standardCost) : null);
      if (!cost) { errors.push(`${where}: counted ${diff} more than the system, but there is no cost — give a Rate`); continue; }
      actions.push({ ...base, kind: 'IN', qty: diff, rate: r2(cost), value: r2(diff * cost) });
    } else if (diff < 0) {
      actions.push({ ...base, kind: 'OUT', qty: -diff, rate: r2(bal.avgCost || 0), value: r2(diff * (bal.avgCost || 0)) });
    } else if (counted > 0 && !(bal.avgCost > 0) && rate) {
      actions.push({ ...base, kind: 'REVALUE', qty: counted, rate: r2(rate), value: r2(counted * rate) });
    } else if (counted > 0 && !(bal.avgCost > 0)) {
      errors.push(`${where}: quantity agrees but the stock has no cost — give a Rate to value it`);
    }
  }
  return { actions, errors };
}

function readSheet(file) {
  const wb = XLSX.read(fs.readFileSync(file), { type: 'buffer' });
  const ws = wb.Sheets.Count || wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  const head = (rows[0] || []).map((h) => String(h).trim());
  const col = (name) => head.indexOf(name);
  for (const need of ['Item code', 'Store', 'Counted qty']) if (col(need) < 0) throw new Error(`The sheet has no "${need}" column. Start from --template.`);
  return rows.slice(1).map((r, i) => ({
    row: i + 2, sku: String(r[col('Item code')] || '').trim().toUpperCase(), store: String(r[col('Store')] || '').trim().toUpperCase(),
    batch: col('Batch') >= 0 ? String(r[col('Batch')] || '').trim() : '', counted: r[col('Counted qty')],
    rate: col('Rate (only if no cost)') >= 0 ? r[col('Rate (only if no cost)')] : '', remarks: col('Remarks') >= 0 ? String(r[col('Remarks')] || '').trim() : '',
  })).filter((r) => r.sku);
}

async function main() {
  await connectDb();
  await withoutPlantScope(async () => {
    const { StockBalance, Item, Warehouse, StockMovement } = mongoose.models;
    const items = await Item.find({}).select('sku name uom standardCost').populate('uom', 'code').lean();
    const stores = await Warehouse.find({}).select('code name').lean();
    const bySku = new Map(items.map((i) => [String(i.sku).toUpperCase(), i]));
    const byId = new Map(items.map((i) => [String(i._id), i]));
    const storeByCode = new Map(stores.map((w) => [String(w.code).toUpperCase(), w]));
    const storeById = new Map(stores.map((w) => [String(w._id), w]));

    if (args.includes('--template')) {
      const only = val('--warehouse') ? storeByCode.get(String(val('--warehouse')).toUpperCase()) : null;
      if (val('--warehouse') && !only) throw new Error(`No store with code ${val('--warehouse')}.`);
      const bals = await StockBalance.find({ ...(only ? { warehouse: only._id } : {}), quantity: { $ne: 0 } }).lean();
      const data = bals.map((b) => { const it = byId.get(String(b.item)); return [it?.sku, it?.name, it?.uom?.code || '', storeById.get(String(b.warehouse))?.code, b.batchNo || '', r3(b.quantity), r2(b.avgCost), '', '', '']; })
        .sort((a, b) => String(a[3]).localeCompare(String(b[3])) || String(a[0]).localeCompare(String(b[0])));
      const ws = XLSX.utils.aoa_to_sheet([COLS, ...data]);
      ws['!cols'] = [16, 40, 7, 8, 10, 11, 11, 12, 18, 30].map((wch) => ({ wch }));
      const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Count');
      const name = `stock-count-${new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10)}${only ? `-${only.code}` : ''}.xlsx`;
      fs.writeFileSync(name, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
      console.log(`\n  ✔ ${path.resolve(name)} — ${data.length} row(s). Fill "Counted qty" for what you count; leave the rest blank.\n`);
      return;
    }

    const file = val('--file');
    if (!file) { console.log('\n  Use --template to start a count, then --file <sheet> to preview and --apply to post.\n'); return; }
    const rows = readSheet(file);
    const bals = await StockBalance.find({}).lean();
    const balMap = new Map(bals.map((b) => [`${b.item}|${b.warehouse}|${b.batchNo || ''}`, b]));
    const { actions, errors } = planCount(rows, { balanceOf: (i, w, b) => balMap.get(`${i}|${w}|${b}`), itemOf: (s) => bySku.get(s), storeOf: (c) => storeByCode.get(c) });

    console.log(`\nStock count ${path.basename(file)}${APPLY ? '' : ' (PREVIEW — add --apply to post)'}\n`);
    for (const a of actions.slice(0, 40)) console.log(`  ${a.kind.padEnd(7)} ${a.item.sku.padEnd(16)} @ ${a.store.code.padEnd(6)} system ${a.system} → counted ${a.counted}  ${a.kind === 'REVALUE' ? `valued at ${inr(a.rate)}` : `${a.kind === 'IN' ? '+' : '−'}${a.qty} @ ${inr(a.rate)}`}  (${a.value >= 0 ? '+' : ''}${inr(a.value)})`);
    if (actions.length > 40) console.log(`  … and ${actions.length - 40} more`);
    for (const e of errors) console.log(`  ✘ ${e}`);
    const delta = r2(actions.reduce((s, a) => s + a.value, 0));
    console.log(`\n  ${actions.length} adjustment(s) · stock value change ${delta >= 0 ? '+' : ''}${inr(delta)}${errors.length ? ` · ${errors.length} row(s) need fixing first` : ''}`);
    if (!APPLY) { console.log('  Nothing posted.\n'); return; }
    if (errors.length) { console.log('  ✘ Fix the rows above first; nothing was posted.\n'); process.exitCode = 1; return; }

    /* Never post a count onto a ledger that is missing. */
    if (!(await mongoose.connection.db.collection('stockledgerentries').estimatedDocumentCount())) {
      console.log('  ✘ The stock ledger is empty — not posting. Run src/seed/diagnose.js first.\n'); process.exitCode = 1; return;
    }
    const { postMovementLine } = await import('../services/stockService.js');
    const { nextNumber } = await import('../services/numberSeries.js');
    const byStore = new Map();
    for (const a of actions) byStore.set(String(a.store._id), [...(byStore.get(String(a.store._id)) || []), a]);
    for (const [storeId, list] of byStore) {
      const mv = await StockMovement.create({
        number: await nextNumber('StockMovement'), type: 'ADJUSTMENT', date: new Date(), toWarehouse: storeId, status: 'POSTED',
        reason: `Physical stock count — ${path.basename(file)}`,
        lines: list.map((a) => ({ item: a.item._id, quantity: a.qty, unitCost: a.rate, batchNo: a.batch || undefined, remarks: `${a.kind} system ${a.system} → counted ${a.counted}${a.remarks ? ` · ${a.remarks}` : ''}` })),
      });
      const ref = { movementType: 'ADJUSTMENT', referenceType: 'StockMovement', referenceId: mv._id, referenceNumber: mv.number };
      for (const a of list) {
        const line = { item: a.item._id, warehouse: storeId, batchNo: a.batch, ...ref };
        if (a.kind === 'IN') await postMovementLine({ ...line, direction: 'IN', quantity: a.qty, unitCost: a.rate, remarks: `Count +${a.qty}` });
        else if (a.kind === 'OUT') await postMovementLine({ ...line, direction: 'OUT', quantity: a.qty, remarks: `Count −${a.qty}`, allowNegative: false });
        else { // revalue: the quantity goes out at its ₹0 cost and back in at the given rate
          await postMovementLine({ ...line, direction: 'OUT', quantity: a.qty, remarks: 'Revaluation — out at ₹0', allowNegative: false });
          await postMovementLine({ ...line, direction: 'IN', quantity: a.qty, unitCost: a.rate, remarks: `Revaluation — in at ${a.rate}` });
        }
      }
      console.log(`  ✔ ${mv.number}: ${list.length} line(s) at ${storeById.get(storeId)?.code}`);
    }
    console.log('\n  Posted. Run src/seed/checkStore.js again.\n');
  });
}

if (process.argv[1] && process.argv[1].endsWith('stockCount.js')) {
  main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
}
