/**
 * Sales orders against the quotation / proforma they were punched from — read only, changes nothing.
 *
 *   npm run check:order-totals
 *
 * Until the order declared its commercial fields (models/salesUpgrade.js), an order dropped
 * the freight, packing and other charges it was punched with, so its total came out lower
 * than the quotation the customer accepted. This lists every order (not cancelled) whose
 * grand total differs from its proforma — or, without one, its quotation — with the charges
 * the source carried, so each can be checked before it is invoiced.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDb } from '../config/db.js';

await connectDb();
const db = mongoose.connection.db;
const money = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const orders = await db.collection('salesorders')
  .find({ status: { $ne: 'CANCELLED' }, deletedAt: null, $or: [{ proformaInvoice: { $ne: null } }, { quotation: { $ne: null } }] })
  .project({ number: 1, status: 1, grandTotal: 1, invoiceStatus: 1, proformaInvoice: 1, quotation: 1 })
  .sort({ createdAt: 1 })
  .toArray();

let differ = 0;
for (const o of orders) {
  const source = o.proformaInvoice
    ? await db.collection('proformainvoices').findOne({ _id: o.proformaInvoice }, { projection: { number: 1, grandTotal: 1, freightCharges: 1, packingCharges: 1, otherCharges: 1 } })
    : await db.collection('quotations').findOne({ _id: o.quotation }, { projection: { number: 1, grandTotal: 1, freightCharges: 1, packingCharges: 1, otherCharges: 1 } });
  if (!source) continue;
  const gap = Math.round((Number(source.grandTotal || 0) - Number(o.grandTotal || 0)) * 100) / 100;
  if (Math.abs(gap) < 0.01) continue;
  differ += 1;
  const charges = [['freight', source.freightCharges], ['packing', source.packingCharges], ['other', source.otherCharges]]
    .filter(([, v]) => Number(v)).map(([k, v]) => `${k} ₹${money(v)}`).join(', ') || 'no charges';
  console.log(` ⚠ ${String(o.number).padEnd(16)} ${String(o.status).padEnd(14)} order ₹${money(o.grandTotal)} · ${source.number} ₹${money(source.grandTotal)} · short by ₹${money(gap)} (${charges}) · ${o.invoiceStatus || 'NOT_INVOICED'}`);
}
console.log(`\n${orders.length} order(s) punched from a quotation or proforma; ${differ} differ from it.`);
if (differ) console.log('Nothing was changed. Check each with the sales desk before it is invoiced.');
await mongoose.disconnect();
