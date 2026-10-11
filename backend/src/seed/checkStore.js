import mongoose from 'mongoose';
import '../tenancy/plantScope.js'; // first, as in app.js
import { connectDb } from '../config/db.js';
import '../models/index.js';

/**
 * Store data check — every number on Stock on hand must be explained by the
 * stock ledger.
 *
 *   node src/seed/checkStore.js                    report (changes nothing)
 *   node src/seed/checkStore.js --fix-balances     rebuild mismatched balances from the ledger (asks for --apply)
 *   node src/seed/checkStore.js --fix-balances --apply
 *   node src/seed/checkStore.js --sync-item-rates [--apply]   item standard cost from stock where the master holds a ₹1 placeholder
 *
 * Checks
 *   1. balance quantity = Σ ledger (IN − OUT) for the same item · store · batch
 *   2. balance value    = Σ ledger value (± ₹1)
 *   3. no negative stock; reserved between 0 and on hand
 *   4. value = quantity × average cost (± ₹1)
 *   5. balances and ledger rows pointing at items or stores that do not exist
 *   6. stock held at zero cost, and average costs far from the item's own rates
 *      (a mistyped opening rate is the usual reason a stock value looks absurd)
 *   7. work-order issued quantities = what the store's issues to that order say
 *   8. the 10 largest stock values, to eyeball
 * The ledger is never edited; only the denormalised balances can be rebuilt.
 */
const FIX = process.argv.includes('--fix-balances');
const APPLY = process.argv.includes('--apply');
const SYNC_RATES = process.argv.includes('--sync-item-rates');
const PLACEHOLDER = 1; // a rate of ₹1 or less in the item master is a placeholder, not a price
const U = { skipPlantScope: true };
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const key = (i, w, b) => `${i}|${w}|${b || ''}`;
let problems = 0;
const flag = (title, rows, fmt) => {
  if (!rows.length) { console.log(`  ✔ ${title}`); return; }
  problems += rows.length;
  console.log(`  ✘ ${title}: ${rows.length}`);
  rows.slice(0, 12).forEach((r) => console.log(`      ${fmt(r)}`));
  if (rows.length > 12) console.log(`      … and ${rows.length - 12} more`);
};

async function main() {
  await connectDb();
  const { StockBalance, StockLedgerEntry, Item, Warehouse, WorkOrder, MaterialIssue } = mongoose.models;
  const [items, whs] = await Promise.all([Item.find({}).select('sku name standardCost lastPurchaseRate movingAverageCost').setOptions(U).lean(), Warehouse.find({}).select('code').setOptions(U).lean()]);
  const itemOf = new Map(items.map((i) => [String(i._id), i]));
  const whOf = new Map(whs.map((w) => [String(w._id), w]));
  const label = (i, w, b) => `${itemOf.get(String(i))?.sku || `item ${i}`} @ ${whOf.get(String(w))?.code || `store ${w}`}${b ? ` batch ${b}` : ''}`;

  console.log('\nStore data check\n');
  const ledger = await StockLedgerEntry.aggregate([
    { $group: { _id: { i: '$item', w: '$warehouse', b: { $ifNull: ['$batchNo', ''] } },
      qty: { $sum: { $cond: [{ $eq: ['$direction', 'OUT'] }, { $multiply: ['$quantity', -1] }, '$quantity'] } },
      value: { $sum: { $cond: [{ $eq: ['$direction', 'OUT'] }, { $multiply: [{ $ifNull: ['$value', 0] }, -1] }, { $ifNull: ['$value', 0] }] } },
      rows: { $sum: 1 } } },
  ]).option({ allowDiskUse: true });
  const led = new Map(ledger.map((l) => [key(l._id.i, l._id.w, l._id.b), l]));
  const bals = await StockBalance.find({}).setOptions(U).lean();
  const bal = new Map(bals.map((b) => [key(b.item, b.warehouse, b.batchNo), b]));

  const qtyMismatch = []; const valMismatch = [];
  for (const [k, b] of bal) {
    const l = led.get(k) || { qty: 0, value: 0 };
    if (Math.abs(r3(b.quantity) - r3(l.qty)) > 0.001) qtyMismatch.push({ k, b, l });
    else if (Math.abs(r2(b.valuation) - r2(l.value)) > 1) valMismatch.push({ k, b, l });
  }
  const missingBal = [...led.entries()].filter(([k, l]) => !bal.has(k) && Math.abs(l.qty) > 0.001).map(([k, l]) => ({ k, l }));
  const ledgerRowsSeen = ledger.reduce((a, l) => a + l.rows, 0);
  if (ledgerRowsSeen === 0 && bals.length) console.log('  ✘ THE STOCK LEDGER RETURNED NO ROWS — every check against it below is meaningless. Run src/seed/diagnose.js; change nothing.\n');
  flag('balance quantity = ledger', qtyMismatch, (x) => `${label(x.b.item, x.b.warehouse, x.b.batchNo)}: balance ${r3(x.b.quantity)}, ledger ${r3(x.l.qty)}`);
  flag('balance value = ledger value', valMismatch, (x) => `${label(x.b.item, x.b.warehouse, x.b.batchNo)}: balance ${inr(x.b.valuation)}, ledger ${inr(x.l.value)}`);
  flag('stock in the ledger with no balance row', missingBal, (x) => { const [i, w, b] = x.k.split('|'); return `${label(i, w, b)}: ledger ${r3(x.l.qty)}`; });
  flag('negative stock', bals.filter((b) => b.quantity < -0.0005), (b) => `${label(b.item, b.warehouse, b.batchNo)}: ${r3(b.quantity)}`);
  flag('reserved outside 0 … on hand', bals.filter((b) => (b.reserved || 0) < -0.0005 || (b.reserved || 0) - b.quantity > 0.0005), (b) => `${label(b.item, b.warehouse, b.batchNo)}: on hand ${r3(b.quantity)}, reserved ${r3(b.reserved)}`);
  flag('value = quantity × average cost', bals.filter((b) => Math.abs(r2(b.valuation) - r2(b.quantity * (b.avgCost || 0))) > Math.max(1, Math.abs(b.quantity) * 0.005)), (b) => `${label(b.item, b.warehouse, b.batchNo)}: ${r3(b.quantity)} × ${inr(b.avgCost)} ≠ ${inr(b.valuation)}`);
  flag('balances for items or stores that do not exist', bals.filter((b) => !itemOf.has(String(b.item)) || !whOf.has(String(b.warehouse))), (b) => `${b.item} @ ${b.warehouse}`);
  flag('stock held at zero cost', bals.filter((b) => b.quantity > 0 && !(b.avgCost > 0)), (b) => `${label(b.item, b.warehouse, b.batchNo)}: ${r3(b.quantity)} at ₹0`);
  /* The item's own rate, ignoring ₹1 placeholders left by an item-master import. */
  const refRate = (it) => [it?.lastPurchaseRate, it?.standardCost].map(Number).find((r) => r > PLACEHOLDER) || 0;
  const odd = bals.filter((b) => {
    const ref = refRate(itemOf.get(String(b.item)));
    return b.quantity > 0 && ref > 0 && b.avgCost > 0 && (b.avgCost > ref * 10 || b.avgCost < ref / 10);
  });
  flag('average cost more than 10× away from the item\'s purchase / standard rate', odd, (b) => `${label(b.item, b.warehouse, b.batchNo)}: avg ${inr(b.avgCost)} vs rate ${inr(refRate(itemOf.get(String(b.item))))} → value ${inr(b.valuation)}`);
  const placeholderItems = [...new Set(bals.filter((b) => b.quantity > 0 && b.avgCost > PLACEHOLDER && !refRate(itemOf.get(String(b.item)))).map((b) => String(b.item)))];
  if (placeholderItems.length) {
    console.log(`  ⚠ ${placeholderItems.length} item(s) carry a ₹1 placeholder rate in the item master while their stock is valued at a real average cost`);
    console.log('      (not a stock error — costing reads the item rate; --sync-item-rates copies the stock average into the standard cost)');
  }

  if (WorkOrder && MaterialIssue) {
    const issues = await MaterialIssue.find({}).select('_id workOrder').setOptions(U).lean();
    const woOfIssue = new Map(issues.map((i) => [String(i._id), String(i.workOrder)]));
    const led2 = await StockLedgerEntry.aggregate([
      { $match: { referenceType: 'MaterialIssue' } },
      { $group: { _id: { r: '$referenceId', i: '$item' }, out: { $sum: { $cond: [{ $eq: ['$direction', 'OUT'] }, '$quantity', 0] } }, back: { $sum: { $cond: [{ $eq: ['$direction', 'IN'] }, '$quantity', 0] } } } },
    ]);
    const net = new Map();
    for (const l of led2) { const wo = woOfIssue.get(String(l._id.r)); if (!wo) continue; const k = `${wo}|${l._id.i}`; net.set(k, r3((net.get(k) || 0) + l.out - l.back)); }
    const wos = await WorkOrder.find({ 'components.0': { $exists: true } }).select('number components').setOptions(U).lean();
    const woBad = []; const twice = [];
    for (const w of wos) {
      /* A work order may list one item on two lines (the BOM did); compare per item. */
      const per = new Map();
      for (const c of w.components) { const k = String(c.item); per.set(k, { n: (per.get(k)?.n || 0) + 1, book: r3((per.get(k)?.book || 0) + Number(c.issuedQty || 0) - Number(c.returnedQty || 0)) }); }
      for (const [item, p] of per) {
        if (p.n > 1) twice.push({ w, item, n: p.n });
        const ledgerNet = net.get(`${w._id}|${item}`) || 0;
        if (Math.abs(p.book - ledgerNet) > 0.001) woBad.push({ w, item, book: p.book, ledgerNet });
      }
    }
    flag('work-order issued quantity = store issues in the ledger', woBad, (x) => `${x.w.number} ${itemOf.get(x.item)?.sku || x.item}: work order says ${x.book}, ledger ${x.ledgerNet}${x.ledgerNet > x.book ? `  → see: node src/seed/reverseDuplicate.js --work-order ${x.w.number} --item ${itemOf.get(x.item)?.sku}` : ''}`);
    if (twice.length) console.log(`  ⚠ ${twice.length} work-order component(s) listed on more than one line (e.g. ${twice.slice(0, 3).map((t) => `${t.w.number} ${itemOf.get(t.item)?.sku}`).join(', ')}) — harmless, but fix the BOM so each item appears once`);
  }

  /* Many rows holding the same round quantity is the mark of a placeholder opening import. */
  const freq = new Map();
  for (const b of bals) if (b.quantity >= 100 && Number.isInteger(b.quantity)) { const e = freq.get(b.quantity) || { rows: 0, value: 0 }; e.rows += 1; e.value += Number(b.valuation || 0); freq.set(b.quantity, e); }
  const common = [...freq.entries()].filter(([, e]) => e.rows >= 20).sort((a, b) => b[1].rows - a[1].rows).slice(0, 3);
  for (const [q, e] of common) console.log(`  ⚠ ${e.rows} balance row(s) hold exactly ${q.toLocaleString('en-IN')} — worth ${inr(e.value)}. Same round quantity on many items usually means placeholder opening stock: confirm with a physical count (src/seed/stockCount.js).`);

  const total = bals.reduce((s, b) => s + Number(b.valuation || 0), 0);
  console.log(`\n  Stock value ${inr(total)} across ${bals.length} balance row(s). Largest:`);
  [...bals].sort((a, b) => (b.valuation || 0) - (a.valuation || 0)).slice(0, 10)
    .forEach((b) => console.log(`      ${inr(b.valuation).padStart(18)}  ${label(b.item, b.warehouse, b.batchNo)} — ${r3(b.quantity)} × ${inr(b.avgCost)}`));

  if (FIX) {
    const targets = [...qtyMismatch, ...valMismatch];
    /* A ledger that is empty or explains almost nothing is a missing ledger, not a set of wrong balances. */
    const ledgerRows = ledger.reduce((a, l) => a + l.rows, 0);
    if (ledgerRows === 0 || targets.length > Math.max(20, bals.length * 0.05)) {
      console.log(`\n  ✘ Refusing --fix-balances: ${ledgerRows === 0 ? 'the stock ledger returned no rows' : `${targets.length} of ${bals.length} balances disagree with it`}.`);
      console.log('    That means the ledger is missing or unreadable, not that the balances are wrong. Run src/seed/diagnose.js.\n');
      return;
    }
    console.log(`\n  ${APPLY ? 'Rebuilding' : 'Would rebuild'} ${targets.length} balance row(s) from the ledger${missingBal.length ? ` and create ${missingBal.length}` : ''}.`);
    if (APPLY) {
      for (const x of targets) {
        const q = r3(x.l.qty); const v = r2(x.l.value);
        await StockBalance.collection.updateOne({ _id: x.b._id }, { $set: { quantity: q, valuation: v, avgCost: q > 0 ? Number((v / q).toFixed(4)) : x.b.avgCost } });
      }
      for (const x of missingBal) {
        const [i, w, b] = x.k.split('|'); const q = r3(x.l.qty); const v = r2(x.l.value);
        await StockBalance.collection.insertOne({ item: new mongoose.Types.ObjectId(i), warehouse: new mongoose.Types.ObjectId(w), batchNo: b || '', quantity: q, reserved: 0, valuation: v, avgCost: q > 0 ? Number((v / q).toFixed(4)) : 0, createdAt: new Date(), updatedAt: new Date() });
      }
      console.log('  ✔ Balances now equal the ledger. Run the check again.');
    } else console.log('  Add --apply to do it.');
  }
  if (SYNC_RATES) {
    const avgOf = new Map();
    for (const b of bals) if (b.quantity > 0 && b.avgCost > 0) { const e = avgOf.get(String(b.item)) || { q: 0, v: 0 }; e.q += b.quantity; e.v += b.valuation; avgOf.set(String(b.item), e); }
    const targets = placeholderItems.filter((i) => avgOf.get(i)?.q > 0);
    console.log(`\n  ${APPLY ? 'Setting' : 'Would set'} the standard cost of ${targets.length} item(s) to their stock average (only where the master holds ≤ ₹${PLACEHOLDER}).`);
    for (const i of targets.slice(0, 8)) console.log(`      ${itemOf.get(i)?.sku}: ₹${itemOf.get(i)?.standardCost || 0} → ${inr(r2(avgOf.get(i).v / avgOf.get(i).q))}`);
    if (APPLY) for (const i of targets) await Item.collection.updateOne({ _id: new mongoose.Types.ObjectId(i), $or: [{ standardCost: { $lte: PLACEHOLDER } }, { standardCost: null }] }, { $set: { standardCost: r2(avgOf.get(i).v / avgOf.get(i).q) } });
    else console.log('  Add --apply to do it.');
  }
  console.log(problems ? `\n  ${problems} problem(s) found. Correct data through adjustments (never by editing the ledger).\n` : '\n  ✔ Store data is consistent with the ledger.\n');
}
main().catch((e) => { console.error(`✘ ${e.message}`); process.exitCode = 1; }).finally(() => mongoose.disconnect());
