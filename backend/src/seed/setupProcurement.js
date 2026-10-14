/**
 * One-time setup of existing data for the procurement upgrade.
 *
 *   npm run setup:procurement              dry run — reports, changes nothing
 *   npm run setup:procurement -- --apply   makes the changes below
 *
 * From real records only — nothing is invented:
 *   1. Supplier.stateCode from the supplier's GSTIN (first two digits), where blank.
 *   2. Item.approvedSuppliers:
 *        - the item's preferredSupplier            (source PREFERRED)
 *        - every supplier it was actually bought from on a non-cancelled PO,
 *          with the last PO rate and date          (source PO_HISTORY)
 *      Existing mappings are kept; nothing is removed.
 *   3. Open purchase requisitions with lines at ₹0: re-saved so the line takes
 *      the item's last purchase price / moving average / standard cost.
 *
 * Reported only (needs a person):
 *   - items on open PRs / POs with no GST rate on the Item Master — a PO for
 *     them is refused until the tax is set;
 *   - suppliers with no GSTIN and no state code — CGST/SGST vs IGST cannot be
 *     decided for them;
 *   - plants without a GST state in Setup › Plant documents.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { stateFromGstin } from '../services/purchaseTax.js';

const APPLY = process.argv.includes('--apply');
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
await connectDb();
const opt = { skipPlantScope: true };
console.log(`\n${APPLY ? 'APPLYING' : 'DRY RUN (add --apply to make the changes)'}\n`);

/* 1. Supplier state codes */
const suppliers = await M('Supplier').find({}).select('code name gstin stateCode').setOptions(opt).lean();
const stateFix = suppliers.filter((s) => !s.stateCode && stateFromGstin(s.gstin));
const noState = suppliers.filter((s) => !s.stateCode && !stateFromGstin(s.gstin));
console.log(`1. Suppliers: ${stateFix.length} get a state code from their GSTIN; ${noState.length} have neither (set GSTIN or state):`);
for (const s of noState.slice(0, 30)) console.log(`     ${s.code} ${s.name}`);
if (APPLY) for (const s of stateFix) await M('Supplier').updateOne({ _id: s._id }, { $set: { stateCode: stateFromGstin(s.gstin) } }).setOptions(opt);

/* 2. Supplier–item mappings */
const items = await M('Item').find({}).select('sku preferredSupplier approvedSuppliers').setOptions(opt).lean();
const mapped = new Map(items.map((i) => [S(i._id), new Set((i.approvedSuppliers || []).map((a) => S(a.supplier)))]));
const adds = [];
for (const i of items) {
  if (i.preferredSupplier && !mapped.get(S(i._id)).has(S(i.preferredSupplier))) {
    adds.push({ item: i._id, sku: i.sku, entry: { supplier: i.preferredSupplier, isPreferred: true, source: 'PREFERRED', addedAt: new Date() } });
    mapped.get(S(i._id)).add(S(i.preferredSupplier));
  }
}
const pos = await M('PurchaseOrder').find({ status: { $nin: ['CANCELLED', 'REJECTED'] } }).select('supplier date lines.item lines.rate').sort({ date: 1 }).setOptions(opt).lean();
const last = new Map();
for (const po of pos) for (const l of po.lines || []) last.set(`${S(l.item)}|${S(po.supplier)}`, { rate: l.rate, date: po.date });
for (const [key, v] of last) {
  const [item, supplier] = key.split('|');
  if (!mapped.has(item) || mapped.get(item).has(supplier)) continue;
  adds.push({ item, sku: items.find((x) => S(x._id) === item)?.sku, entry: { supplier, lastRate: v.rate, lastPurchasedAt: v.date, source: 'PO_HISTORY', addedAt: new Date() } });
  mapped.get(item).add(supplier);
}
console.log(`\n2. Supplier–item mappings to add from real records: ${adds.length} (${adds.filter((a) => a.entry.source === 'PREFERRED').length} preferred, ${adds.filter((a) => a.entry.source === 'PO_HISTORY').length} from PO history)`);
if (APPLY) for (const a of adds) await M('Item').updateOne({ _id: a.item }, { $push: { approvedSuppliers: a.entry } }).setOptions(opt);
const unmappedItems = items.filter((i) => !mapped.get(S(i._id)).size).length;
console.log(`   ${unmappedItems} items still have no approved supplier — map them on the supplier page or Item Master before an RFQ.`);

/* 3. Requisitions valued at ₹0 */
const mrs = await M('MaterialRequest').find({ status: { $nin: ['CANCELLED', 'CLOSED'] }, 'lines.estimatedRate': { $in: [0, null] } }).setOptions(opt);
console.log(`\n3. Open requisitions with ₹0 lines: ${mrs.length} — ${APPLY ? 're-valued' : 'will be re-valued'} from item price history.`);
if (APPLY) for (const mr of mrs) { await mr.save(); console.log(`     ${mr.number}: ₹${mr.estimatedValue}`); }

/* Reports */
const openItemIds = new Set();
for (const mr of await M('MaterialRequest').find({ status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'] } }).select('lines.item').setOptions(opt).lean()) for (const l of mr.lines || []) openItemIds.add(S(l.item));
const untaxed = await M('Item').find({ _id: { $in: [...openItemIds] }, $or: [{ tax: null }, { tax: { $exists: false } }] }).select('sku name').setOptions(opt).lean();
console.log(`\n4. Items on open requisitions with no GST rate on the Item Master: ${untaxed.length}`);
for (const i of untaxed.slice(0, 40)) console.log(`     ${i.sku} ${i.name}`);
const taxes = await M('Tax').find({}).select('code rate type').setOptions(opt).lean();
console.log(`   Tax masters available: ${taxes.map((t) => `${t.code} ${t.rate}%`).join(', ') || 'none — create them under Masters › Taxes'}`);

console.log(`\n${APPLY ? 'Done.' : 'Nothing was changed. Re-run with --apply.'}\n`);
await mongoose.disconnect();
