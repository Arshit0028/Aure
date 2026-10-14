/**
 * Customers whose GSTIN will stop a tax invoice — read only, changes nothing.
 *
 *   npm run check:gstin
 *
 * Finance › Sales invoices now refuses a buyer whose GSTIN is malformed, has an
 * unknown state code or fails the GSTN check digit (salesInvoicing.gstinProblem).
 * This lists every such customer, and the customers with open sales orders
 * first, so the master can be corrected before Finance tries to invoice them.
 * A blank GSTIN is not listed: that is an unregistered (B2C) buyer.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { gstinProblem } from '../services/salesInvoicing.js';

await connectDb();
const customers = await mongoose.models.Customer.find({}).select('code name gstin').setOptions({ skipPlantScope: true }).lean();
const open = await mongoose.models.SalesOrder.aggregate([
  { $match: { status: { $nin: ['CANCELLED', 'REJECTED', 'CLOSED', 'DELIVERED', 'COMPLETED'] } } },
  { $group: { _id: '$customer', orders: { $sum: 1 } } },
]);
const openBy = new Map(open.map((o) => [String(o._id), o.orders]));
const bad = customers
  .map((c) => ({ ...c, problem: gstinProblem(c.gstin), orders: openBy.get(String(c._id)) || 0 }))
  .filter((c) => c.problem)
  .sort((a, b) => b.orders - a.orders || String(a.name).localeCompare(String(b.name)));
const blank = customers.filter((c) => !String(c.gstin || '').trim()).length;

console.log(`\n${customers.length} customers · ${bad.length} with a GSTIN that will block invoicing · ${blank} without a GSTIN (invoiced as B2C)\n`);
for (const c of bad) console.log(`  ${String(c.code || '').padEnd(10)} ${String(c.name).slice(0, 40).padEnd(40)} ${c.orders ? `${c.orders} open order(s)` : ''}\n      ${c.problem}`);
if (!bad.length) console.log('  Every GSTIN on file is valid.');
console.log('\nFix them under Masters › Customers. Nothing was changed.\n');
await mongoose.disconnect();
