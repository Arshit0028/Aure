import mongoose from 'mongoose';
import { withTransaction } from '../../config/db.js';
import { initialiseSerials } from '../productSerials.js';
import { ensureLifecycle, pushHistory, tell, withOrderLock } from './lifecycle.js';
import { computeSalesTotals } from '../salesTotals.js';
import { nextNumber } from '../numberSeries.js';
import { recordAudit } from '../audit.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { normaliseAddress,formatAddress } from '../partyAddress.js';

/**
 * Sales negotiation / amendment — O2C-307.
 *
 * A confirmed order is never edited; it is amended. Each amendment is numbered, says why, may
 * cite the customer's PO amendment, and records every field it changed (before → after). It is
 * the "customer revision" branch of management's costing decision, and also how a customer's
 * own PO amendment is taken in before the order is costed and frozen.
 *
 * What can change: per line quantity, rate, discount %; on the order its delivery date and the
 * payment / delivery / warranty terms, and the customer PO reference. Not once the order's
 * costing is approved (reopen engineering first), not once anything is invoiced, and a line's
 * quantity never below what its work orders already cover or what has been delivered.
 *
 * After an amendment the order goes back to Design for technical review (the flowchart's loop),
 * and a costing round waiting for management is withdrawn — its figures no longer stand.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const nameOf = (u) => u?.name || u?.email || null;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const HEADER = ['paymentTerms', 'deliveryTerms', 'warrantyTerms', 'customerPoNumber'];
const DATES = ['deliveryDate', 'promisedDate', 'customerPoDate'];

async function companyState() {
  const profile = await (M('SalesCompanyProfile') || M('CompanyProfile'))?.findOne({}).select('address gstin').lean();
  return profile?.address?.stateCode || String(profile?.gstin || '').slice(0, 2);
}

export async function amendOrder({ soId, changes = {}, reason, customerReference, actor }) {
  const why = String(reason || '').trim().slice(0, 1000);
  if (why.length < 10) throw badRequest('Say why the order is amended (at least 10 characters) — it is kept with the amendment.');
  if (!mongoose.isValidObjectId(S(soId))) throw notFound('Sales order not found.');
  return withOrderLock(soId, async () => {
    const so = await M('SalesOrder').findById(soId);
    if (!so || so.deletedAt) throw notFound('Sales order not found.');
    if (!so.confirmedAt) throw conflict(`${so.number} is not confirmed — edit the draft instead of amending it.`);
    if (['CANCELLED', 'CLOSED'].includes(so.status)) throw conflict(`${so.number} is ${so.status.toLowerCase()}.`);
    if (so.invoiceStatus && so.invoiceStatus !== 'NOT_INVOICED') throw conflict(`${so.number} has been invoiced — a change now goes through a credit note or a new order.`);
    const lc = await ensureLifecycle(so);
    if (lc.costing?.status === 'APPROVED' || lc.freeze?.at) throw conflict(`${so.number}'s costing is approved and its engineering frozen — reopen engineering before amending it.`);

    const diff = [];
    const lineChanges = Array.isArray(changes.lines) ? changes.lines : [];
    const wos = await M('WorkOrder').find({ salesOrder: so._id, status: { $ne: 'CANCELLED' } }).select('salesOrderLine quantity').lean();
    for (const c of lineChanges) {
      const line = so.lines.id(c.lineId);
      if (!line) throw badRequest(`Line ${c.lineId} is not on ${so.number}.`);
      const label = line.productCode || line.productName || line.description || S(line._id).slice(-6);
      if (c.quantity !== undefined) {
        const qn = Number(c.quantity);
        if (!Number.isFinite(qn) || qn <= 0) throw badRequest(`${label}: quantity must be more than zero.`);
        const onWos = wos.filter((w) => S(w.salesOrderLine) === S(line._id)).reduce((t, w) => t + Number(w.quantity || 0), 0);
        if (qn + 1e-9 < onWos) throw conflict(`${label}: its work orders already cover ${onWos} — cancel or reduce them before reducing the line to ${qn}.`);
        if (qn + 1e-9 < Number(line.deliveredQty || 0)) throw conflict(`${label}: ${line.deliveredQty} is already delivered.`);
        if (qn !== Number(line.quantity)) { diff.push({ line: label, field: 'quantity', before: line.quantity, after: qn }); line.quantity = qn; }
      }
      if (c.rate !== undefined) {
        const rn = Number(c.rate);
        if (!Number.isFinite(rn) || rn < 0) throw badRequest(`${label}: rate cannot be negative.`);
        if (rn !== Number(line.rate)) { diff.push({ line: label, field: 'rate', before: line.rate, after: rn }); line.rate = rn; }
      }
      if (c.discountPercent !== undefined) {
        const dn = Number(c.discountPercent);
        if (!Number.isFinite(dn) || dn < 0 || dn > 100) throw badRequest(`${label}: discount is a percentage from 0 to 100.`);
        const before = Number(line.discountPercent ?? line.discountPct ?? 0);
        if (dn !== before) { diff.push({ line: label, field: 'discountPercent', before, after: dn }); line.discountPercent = dn; line.discountPct = dn; }
      }
    }
    for (const k of HEADER) {
      if (changes[k] === undefined) continue;
      const v = String(changes[k] ?? '').trim().slice(0, 2000);
      if (v !== String(so[k] ?? '')) { diff.push({ field: k, before: so[k] ?? null, after: v }); so[k] = v; }
    }
    if (changes.warrantyMonths !== undefined) {
      const v=changes.warrantyMonths;
      if(v!==null&&(!Number.isInteger(v)||v<0||v>1200)) throw badRequest('Warranty months must be a whole number from 0 to 1200, or null.');
      if(v!==(so.warrantyMonths??null)){diff.push({field:'warrantyMonths',before:so.warrantyMonths??null,after:v});so.warrantyMonths=v;}
    }
    for (const k of DATES) {
      if (changes[k] === undefined) continue;
      const d = changes[k] ? new Date(changes[k]) : null;
      if (d && Number.isNaN(d.getTime())) throw badRequest(`${k} is not a valid date.`);
      const before = so[k] ? new Date(so[k]).toISOString().slice(0, 10) : null;
      const after = d ? d.toISOString().slice(0, 10) : null;
      if (before !== after) { diff.push({ field: k, before, after }); so[k] = d || undefined; }
    }
    for(const k of ['billingAddress','shippingAddress']){
      if(changes[k]===undefined)continue;
      if(['DELIVERED','COMPLETED','REJECTED'].includes(so.status)|| (so.dispatchStatus && so.dispatchStatus!=='NOT_DISPATCHED') || so.shipments?.length)throw conflict('Address amendments are locked once shipment has started.');
      const address=normaliseAddress(changes[k],k==='billingAddress'?'Bill To':'Ship To');
      if(!address)throw badRequest('A complete address is required.');
      if(k==='billingAddress'&&address.stateCode&&so.placeOfSupply&&String(address.stateCode)!==String(so.placeOfSupply).padStart(2,'0'))throw conflict('Billing GST state differs from place of supply. Use the authorized commercial correction process.');
      const before=formatAddress(so[k]),after=formatAddress(address);
      if(before!==after){diff.push({field:k,before,after});so[k]=address;}
    }
    if (!diff.length) throw badRequest('Nothing in the amendment differs from the order as it stands.');

    const valueBefore = r2(so.taxableValue);
    computeSalesTotals(so, { companyStateCode: await companyState() });
    const number = await nextNumber('SalesOrderAmendment');
    const now = new Date();
    so.statusHistory = so.statusHistory || [];
    so.statusHistory.push({ from: so.status, to: so.status, at: now, by: actor?._id, byName: nameOf(actor), reason: `Amendment ${number}: ${why}` });
    so.updatedBy = actor?._id;
    if(so.serialTrackingVersion) await withTransaction(async session=>{await so.save({session});await initialiseSerials(so,session);});
    else await so.save();

    lc.amendments.push({ number, reason: why, customerReference: String(customerReference || '').trim().slice(0, 200) || undefined, changes: diff, orderValueBefore: valueBefore, orderValueAfter: r2(so.taxableValue), by: actor?._id, byName: nameOf(actor), at: now });
    /* Back to Design: the amended order is reviewed again before it is costed. */
    if (lc.technicalReview?.status === 'CLEARED' || lc.technicalReview?.round) lc.technicalReview.status = 'NOT_STARTED';
    const waiting = (lc.costing?.rounds || []).at(-1);
    if (waiting?.status === 'SUBMITTED') { waiting.status = 'SUPERSEDED'; waiting.supersededReason = `Order amended (${number})`; }
    if (lc.costing && lc.costing.status !== 'NOT_SUBMITTED') lc.costing.status = 'NOT_SUBMITTED';
    pushHistory(lc, 'SALES_AMENDMENT', `${number}: ${diff.length} change(s); order value ${valueBefore} → ${r2(so.taxableValue)}`, actor, why);
    pushHistory(lc, 'TECHNICAL_REVIEW', 'Back to Design for technical review after the amendment', actor);
    await lc.save();

    await recordAudit({ action: 'UPDATE', module: 'sales', entityType: 'SalesOrder', entityId: so._id, entityNumber: so.number, actor,
      before: Object.fromEntries(diff.map((d) => [`${d.line ? `${d.line} ` : ''}${d.field}`, d.before])), after: Object.fromEntries(diff.map((d) => [`${d.line ? `${d.line} ` : ''}${d.field}`, d.after])),
      message: `Amendment ${number}: ${why}` });
    await tell('design.update', { order: so, title: `${so.number} amended (${number}) — technical review again`, body: `${why}. Review the PO and specifications again (O2C-201) before it is costed.` });
    return { order: so, amendment: lc.amendments.at(-1) };
  });
}

export default { amendOrder };
