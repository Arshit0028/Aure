/**
 * One-off setup: BOMs and drawings are approved by management (and admin).
 *
 *   npm run setup:engineering-approvals            show what would change
 *   npm run setup:engineering-approvals -- --apply make the changes
 *
 * 1. The approval policies for production/Bom and design/DesignRevision get a
 *    single step: role MANAGEMENT. Administrators can always act on any
 *    approval (admin.approve), so "admin and management" is covered. Other
 *    policies are not touched.
 * 2. BOMs already uploaded from an order ("Extracted for SO/…") get the
 *    customer's name / code and sales order, and are linked to the open work
 *    order for that product on that order, so they attach automatically once
 *    approved. They are NOT submitted by this script — press "Send for
 *    approval" on the work order (or on the BOM).
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import '../tenancy/plantScope.js';
import { connectDb } from '../config/db.js';
import '../models/index.js';
import { customerTag } from '../services/engineeringApproval.js';

const apply = process.argv.includes('--apply');
const M = (n) => mongoose.models[n];

await connectDb();
const mgmt = await M('Role').findOne({ code: 'MANAGEMENT' }).select('_id code').lean();
if (!mgmt) { console.error('No MANAGEMENT role found — run the seed first.'); process.exit(1); }

console.log(`\n${apply ? 'APPLYING' : 'DRY RUN (add --apply to make changes)'}\n`);

/* 1. policies */
for (const [module, documentType, name] of [['production', 'Bom', 'BOM approval'], ['design', 'DesignRevision', 'Design revision approval']]) {
  const existing = await M('ApprovalPolicy').find({ module, documentType }).lean();
  const steps = [{ order: 1, name: 'Management', approverType: 'ROLE', role: mgmt._id, slaHours: 24 }];
  if (!existing.length) {
    console.log(`+ create policy ${module}/${documentType} → Management`);
    if (apply) await M('ApprovalPolicy').create({ module, documentType, name, steps, enabled: true });
    continue;
  }
  for (const p of existing) {
    const before = (p.steps || []).map((s) => s.name || s.approverType).join(' → ') || '(no steps)';
    console.log(`~ policy "${p.name}" ${module}/${documentType}: ${before}  ⇒  Management`);
    if (apply) await M('ApprovalPolicy').updateOne({ _id: p._id }, { $set: { steps } });
  }
}

/* 2. BOMs uploaded from orders */
const boms = await M('Bom').find({ notes: /Extracted for /, customer: { $exists: false } }).select('code number item notes status forWorkOrders').lean();
for (const b of boms) {
  const soNumber = (/Extracted for (\S+)/.exec(b.notes || '') || [])[1];
  const so = soNumber ? await M('SalesOrder').findOne({ number: soNumber }).select('_id').lean() : null;
  if (!so) { console.log(`- ${b.number || b.code}: sales order ${soNumber || '?'} not found, skipped`); continue; }
  const tag = await customerTag(so._id);
  const wos = await M('WorkOrder').find({ salesOrder: so._id, item: b.item, bom: { $exists: false }, productionStage: { $nin: ['COMPLETED', 'CLOSED', 'CANCELLED'] } }).select('_id number').lean();
  console.log(`~ ${b.number || b.code} (${b.status}) ⇒ ${tag.customerName || '?'} · ${tag.customerCode || '?'} · ${tag.salesOrderNumber}${wos.length ? ` · waits on ${wos.map((w) => w.number).join(', ')}` : ''}`);
  if (apply) {
    await M('Bom').updateOne({ _id: b._id }, { $set: { ...tag }, $addToSet: { forWorkOrders: { $each: wos.map((w) => w._id) } } });
    for (const w of wos) await M('WorkOrder').updateOne({ _id: w._id, pendingBom: { $exists: false } }, { $set: { pendingBom: b._id } });
  }
}
console.log(`\n${boms.length} order BOM(s) checked.${apply ? ' Done.' : ''}\n`);
await mongoose.disconnect();
