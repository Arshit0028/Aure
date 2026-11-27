import mongoose from 'mongoose';
import { OrderLifecycle } from '../../models/orderLifecycle.js';
import { getPolicy } from './policy.js';
import { nextNumber } from '../numberSeries.js';
import { recordAudit } from '../audit.js';
import { lineValueOf } from '../salesTotals.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { withoutOwnerScope } from '../../tenancy/ownerScope.js';
import { withoutDivisionScope } from '../../tenancy/divisionScope.js';

/**
 * Final packing, dispatch clearance, delivery challan / gate pass, gate-out and POD — O2C-505 … 605.
 *
 * The shipment (services/soDispatch.js) already carries the plan, the approval, the stock issue
 * at posting and the delivery acknowledgement. What the flow adds, on orders in the
 * order-to-cash workflow while `dispatchControlsRequired` is on:
 *
 *   O2C-505  packing recorded on the shipment — packages and a packing list number
 *   O2C-601  dispatch clearance — system checks (sales release, approval, QC passed with PDI, no
 *            open rework, packed) and the dispatch desk's own (documents, marking, commercial
 *            terms, vehicle) — before the challan is issued
 *   O2C-602  posting issues the delivery challan (DC series) and the outward gate pass (GPO
 *            series); the goods leave the FG store on the challan
 *   O2C-603  the tax invoice — generated with the dispatch plan and posted by Accounts before the
 *            packing (rounds 107–108; for plans made before, raised after the challan); for such a
 *            plan the clearance issues the challan on the invoice's vehicle and LR; the e-way bill is needed
 *            when the consignment value (with GST) is above the limit
 *   O2C-604  the gate lets the vehicle out only with the posted invoice and, above the limit,
 *            the e-way bill (or the stated reason none is needed)
 *   O2C-605  delivery is acknowledged only for a shipment that has left the gate
 *
 * Orders confirmed before go-live, and every order when the switch is off, keep the earlier
 * behaviour: posting is the vehicle leaving. Every shipment posted now gets its challan and gate
 * pass numbers either way — they are document numbers, not a gate.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const nameOf = (u) => u?.name || u?.email || null;
const txt = (v, max = 300) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
export const EWAY_THRESHOLD = () => Number(process.env.EWAY_BILL_THRESHOLD || 50000);
const OPEN_RW = ['OPEN', 'IN_PROGRESS', 'AWAITING_REINSPECTION'];
/* The gate is a plant function: plant scope stays, division and ownership filters off (as services/gateDesk.js). */
const atGate = (fn) => withoutOwnerScope(() => withoutDivisionScope(fn));

export const CLEARANCE_CHECKS = [
  { key: 'SALES_RELEASED', label: 'Sales has released the order for dispatch', auto: true },
  { key: 'SHIPMENT_APPROVED', label: 'Shipment created by Dispatch (no approval on dispatch)', auto: true },
  { key: 'INVOICE_POSTED', label: 'Tax invoice posted by Accounts and attached to the shipment', auto: true },
  { key: 'TRANSPORT_ENTERED', label: 'Vehicle and LR entered on the invoice', auto: true },
  { key: 'QC_PASSED', label: 'Final inspection passed, PDI report on file', auto: true },
  { key: 'NO_OPEN_REWORK', label: 'No rework open on the work orders shipped', auto: true },
  { key: 'PACKED', label: 'Packed — packages and packing list recorded', auto: true },
  { key: 'DOCUMENTS', label: 'Test certificates / PDI, warranty card and O&M manual go with the goods' },
  { key: 'MARKING', label: 'Nameplate, rating plate and marking checked against the order' },
  { key: 'COMMERCIAL', label: 'Commercial terms for dispatch met (advance / LC / credit as per the order)' },
  { key: 'TRANSPORT', label: 'Vehicle fit for the load; loading and securing agreed' },
];

/** Whether this shipment follows the dispatch controls (order in the workflow, switch on). */
export async function controlsApply(sh, policy) {
  if (!sh?.salesOrder) return false;
  const p = policy || await getPolicy();
  if (!p.dispatchControlsRequired) return false;
  const lc = await OrderLifecycle.findOne({ salesOrder: S(sh.salesOrder) }).select('enforced').lean();
  return Boolean(lc?.enforced);
}

/** Pure: the consignment value with GST of shipment lines priced from their sales order lines. */
export function consignmentValue(so, shipLines) {
  let total = 0;
  for (const sl of shipLines || []) {
    const l = (so?.lines || []).find((x) => S(x._id) === S(sl.salesOrderLine));
    if (!l || !(Number(l.quantity) > 0)) continue;
    const unit = lineValueOf(l) / Number(l.quantity);
    total += unit * Number(sl.quantity || 0) * (1 + Number(l.taxRate || 0) / 100);
  }
  return r2(total);
}

/** The value the e-way bill rule is judged on: the shipment's invoice when there is one, else its lines at order prices. */
export async function shipmentValue(sh) {
  if (sh.salesInvoice) {
    const inv = await M('SalesInvoice').collection.findOne({ _id: new mongoose.Types.ObjectId(S(sh.salesInvoice)) }, { projection: { grandTotal: 1, status: 1 } });
    if (inv && inv.status !== 'CANCELLED') return r2(inv.grandTotal);
  }
  const so = await M('SalesOrder').findById(sh.salesOrder).select('lines').lean();
  return consignmentValue(so, sh.lines);
}

async function load(id) {
  if (!mongoose.isValidObjectId(S(id))) throw notFound('Shipment not found.');
  const sh = await M('Shipment').findById(id).lean();
  if (!sh) throw notFound('Shipment not found.');
  return sh;
}

async function tellOrder(perm, sh, title, body, severity) {
  try {
    const { tell } = await import('./lifecycle.js');
    await tell(perm, { order: sh.salesOrder ? { _id: sh.salesOrder, number: sh.salesOrderNumber } : null, title, body, severity });
  } catch { /* the desks list it */ }
}

/* -------------------------------------------------------------------------- *
 * O2C-505 packing
 * -------------------------------------------------------------------------- */

export async function recordPacking({ shipmentId, packages, note, actor }) {
  const sh = await load(shipmentId);
  if (!['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(sh.status)) throw conflict(`${sh.number} is ${String(sh.status).toLowerCase().replace(/_/g, ' ')} — packing is recorded before the challan is issued.`);
  const list = (Array.isArray(packages) ? packages : []).filter((p) => txt(p?.packageNo, 30) || txt(p?.contents, 200)).slice(0, 50)
    .map((p, i) => ({ packageNo: txt(p.packageNo, 30) || String(i + 1), weightKg: Number(p.weightKg) > 0 ? Number(p.weightKg) : undefined, dimensions: txt(p.dimensions, 60) || undefined, contents: txt(p.contents, 200) || undefined }));
  if (!list.length) throw badRequest('List the packages — at least one, with its number or contents (and weight / dimensions where known).');
  if (list.some((p) => !p.contents)) throw badRequest('Say what is in each package — the packing list is checked against it at the customer\'s end.');
  const now = new Date();
  const packingListNo = sh.packing?.packingListNo || await nextNumber('PackingList');
  await M('Shipment').updateOne({ _id: sh._id }, { $set: {
    packages: list,
    packing: { packingListNo, note: txt(note, 500) || undefined, by: actor?._id, byName: nameOf(actor), at: now },
    updatedBy: actor?._id,
  } });
  await recordAudit({ action: 'UPDATE', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor,
    message: `Packed — packing list ${packingListNo}, ${list.length} package(s)${sh.packing?.at ? ' (re-recorded)' : ''}` });
  return M('Shipment').findById(sh._id).lean();
}

/* -------------------------------------------------------------------------- *
 * O2C-601 dispatch clearance
 * -------------------------------------------------------------------------- */

/** The clearance checklist with the system's own answers filled in. */
export async function clearanceView(shipmentId) {
  const sh = await load(shipmentId);
  const so = sh.salesOrder ? await M('SalesOrder').findById(sh.salesOrder).select('number dispatchDecision dispatchDecisionReason').lean() : null;
  const woIds = [...new Set((sh.lines || []).flatMap((l) => (l.allocations || []).map((a) => S(a.workOrder))))];
  const wos = woIds.length ? await M('WorkOrder').find({ _id: { $in: woIds } }).select('number productionStage').lean() : [];
  const finals = woIds.length ? await M('Inspection').find({ stage: 'FINAL', referenceType: 'WorkOrder', referenceId: { $in: woIds }, status: 'POSTED' }).select('number referenceId verdict reports').lean() : [];
  const reworks = woIds.length ? await M('ReworkOrder').find({ workOrder: { $in: woIds }, status: { $in: OPEN_RW } }).select('number woNumber').lean() : [];
  /* Round 108: a plan with its own sales invoice is cleared only once Accounts has posted it, and
     the challan the clearance issues needs the invoice's vehicle and LR. */
  const { clearanceFacts } = await import('../shipmentInvoice.js');
  const facts = await clearanceFacts(sh, { controls: await controlsApply(sh) });
  const invoiceChecks = facts
    ? {
      INVOICE_POSTED: facts.posted ? { result: 'OK', remark: facts.invoice.number } : { result: 'NOT_OK', remark: `Invoice ${facts.invoice.number} is ${String(facts.invoice.status).toLowerCase()} — Accounts posts it` },
      TRANSPORT_ENTERED: !facts.missing.length ? { result: 'OK' } : { result: 'NOT_OK', remark: `Missing on the invoice: ${facts.missing.join('; ')}` },
    }
    : {
      INVOICE_POSTED: { result: 'OK', remark: 'Planned before invoices came with the plan — invoiced after the challan' },
      TRANSPORT_ENTERED: { result: 'OK', remark: 'Entered with the challan' },
    };
  const qcProblems = [];
  for (const w of wos) {
    const mine = finals.filter((f) => S(f.referenceId) === S(w._id));
    const passed = mine.some((f) => ['PASS', 'PARTIAL'].includes(f.verdict)) || ['QC_PASSED', 'INVOICING', 'CLOSED'].includes(w.productionStage);
    if (!passed) qcProblems.push(`${w.number}: no passed final inspection`);
    else if (!mine.some((f) => (f.reports || []).some((r) => r.type === 'PDI'))) qcProblems.push(`${w.number}: no PDI report on its final inspection`);
  }
  const auto = {
    SALES_RELEASED: so?.dispatchDecision === 'YES' ? { result: 'OK' } : { result: 'NOT_OK', remark: `Sales decision is ${String(so?.dispatchDecision || 'pending').toLowerCase()}${so?.dispatchDecisionReason ? ` — ${so.dispatchDecisionReason}` : ''}` },
    SHIPMENT_APPROVED: sh.status === 'APPROVED' ? { result: 'OK' } : { result: 'NOT_OK', remark: `Shipment is ${String(sh.status).toLowerCase().replace(/_/g, ' ')}` },
    QC_PASSED: !wos.length ? { result: 'NOT_OK', remark: 'No work order behind this shipment' } : qcProblems.length ? { result: 'NOT_OK', remark: qcProblems.join('; ') } : { result: 'OK' },
    NO_OPEN_REWORK: reworks.length ? { result: 'NOT_OK', remark: reworks.map((r) => `${r.number} on ${r.woNumber}`).join(', ') } : { result: 'OK' },
    PACKED: sh.packing?.at ? { result: 'OK', remark: `Packing list ${sh.packing.packingListNo}, ${(sh.packages || []).length} package(s)` } : { result: 'NOT_OK', remark: 'Packing not recorded' },
    ...invoiceChecks,
  };
  const checks = CLEARANCE_CHECKS.map((c) => ({ ...c, ...(c.auto ? auto[c.key] : { result: null }) }));
  return {
    shipment: { _id: sh._id, number: sh.number, status: sh.status, salesOrderNumber: sh.salesOrderNumber },
    controlsApply: await controlsApply(sh),
    checks,
    systemReady: checks.filter((c) => c.auto).every((c) => c.result === 'OK'),
    clearance: sh.clearance?.at ? sh.clearance : null,
    /* Clearing this one issues the delivery challan as well (round 108). */
    issuesChallan: Boolean(facts),
    invoice: facts ? facts.invoice : null,
  };
}

export async function clearShipment({ shipmentId, checks, note, actor }) {
  const view = await clearanceView(shipmentId);
  const sh = await load(shipmentId);
  if (sh.status !== 'APPROVED') throw conflict(`${sh.number} is ${String(sh.status).toLowerCase().replace(/_/g, ' ')} — a shipment is cleared once it is approved to dispatch, before its challan is issued.`);
  if (sh.clearance?.at) throw conflict(`${sh.number} was cleared by ${sh.clearance.byName || 'someone'} on ${new Date(sh.clearance.at).toLocaleString('en-IN')}.`);
  const failing = view.checks.filter((c) => c.auto && c.result !== 'OK');
  if (failing.length) throw Object.assign(conflict(`${sh.number} cannot be cleared: ${failing.map((c) => `${c.label} — ${c.remark}`).join('; ')}.`, { checks: failing }), { code: 'NOT_CLEARABLE' });
  const given = new Map((Array.isArray(checks) ? checks : []).map((c) => [String(c?.key), c]));
  const manual = view.checks.filter((c) => !c.auto).map((c) => {
    const g = given.get(c.key);
    const result = ['OK', 'NOT_OK', 'NA'].includes(g?.result) ? g.result : null;
    return { key: c.key, label: c.label, result, remark: txt(g?.remark, 300) || undefined, auto: false };
  });
  const missing = manual.filter((c) => !c.result);
  if (missing.length) throw badRequest(`Answer every clearance check (OK, not OK or not applicable): ${missing.map((c) => c.label).join('; ')}.`);
  const naNoReason = manual.filter((c) => c.result === 'NA' && !c.remark);
  if (naNoReason.length) throw badRequest(`Say why each "not applicable" does not apply: ${naNoReason.map((c) => c.label).join('; ')}.`);
  const bad = manual.filter((c) => c.result === 'NOT_OK');
  if (bad.length) throw conflict(`${sh.number} is not cleared — ${bad.map((c) => `${c.label}${c.remark ? ` (${c.remark})` : ''}`).join('; ')}. Put it right, then clear the shipment.`);
  const now = new Date();
  const record = {
    status: 'CLEARED',
    checks: [...view.checks.filter((c) => c.auto).map((c) => ({ key: c.key, label: c.label, result: c.result, remark: c.remark, auto: true })), ...manual],
    note: txt(note, 500) || undefined, by: actor?._id, byName: nameOf(actor), at: now,
  };
  const upd = await M('Shipment').updateOne({ _id: sh._id, status: 'APPROVED', 'clearance.at': { $exists: false } }, { $set: { clearance: record, updatedBy: actor?._id } });
  if (upd.modifiedCount !== 1) throw conflict(`${sh.number} changed a moment ago — reload it.`);
  /*
   * A plan with its posted sales invoice: the clearance issues the delivery challan and gate pass
   * at once (FG stock out on the invoice's vehicle and LR) — the shipment is ready for the gate. If
   * the challan cannot be issued, the clearance is taken back so nothing is half-done.
   */
  let challan = null;
  if (view.issuesChallan) {
    const { clearanceFacts } = await import('../shipmentInvoice.js');
    const facts = await clearanceFacts(sh, { controls: view.controlsApply });
    try {
      const sod = await import('../soDispatch.js');
      const out = await sod.postShipment({ id: sh._id, body: facts.body, actor, viaInvoice: facts.invoice._id });
      challan = out?.shipment?.challanNumber || null;
    } catch (err) {
      await M('Shipment').updateOne({ _id: sh._id, status: 'APPROVED', 'clearance.at': now }, { $unset: { clearance: 1 } });
      err.message = `${sh.number} is not cleared — the delivery challan could not be issued: ${err.message}`;
      throw err;
    }
  }
  await recordAudit({ action: 'APPROVE', module: 'dispatch', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor,
    message: `Dispatch clearance given${challan ? ` — delivery challan ${challan} issued, ready for the gate` : ''}${record.note ? ` — ${record.note}` : ''}` });
  await tellOrder('dispatch.update', sh, `${sh.number} cleared for dispatch`, view.issuesChallan ? `Challan ${challan || ''} issued with invoice ${view.invoice?.number || ''} — ready for the gate (O2C-604).` : 'Issue the delivery challan and gate pass (O2C-602).');
  return clearanceView(sh._id);
}

/* -------------------------------------------------------------------------- *
 * Posting hooks (called from soDispatch.postShipment)
 * -------------------------------------------------------------------------- */

/** Refuses the challan for a shipment under the controls that is not packed and cleared. */
export async function assertPostable(sh) {
  if (!(await controlsApply(sh))) return { controls: false };
  const why = [];
  if (!sh.packing?.at) why.push('packing is not recorded (O2C-505)');
  if (!sh.clearance?.at) why.push('dispatch clearance is not given (O2C-601)');
  if (why.length) throw Object.assign(conflict(`${sh.number}: the delivery challan is issued once the shipment is packed and cleared — ${why.join('; ')}.`, { blockers: why }), { code: 'O2C_NOT_CLEARED' });
  return { controls: true };
}

/** The challan and gate pass numbers for a shipment being posted. */
export async function documentNumbers(sh) {
  return {
    challanNumber: sh.challanNumber || await nextNumber('DeliveryChallan'),
    gatePass: sh.gatePass?.number ? sh.gatePass : { number: await nextNumber('OutwardGatePass'), at: new Date() },
  };
}

/* -------------------------------------------------------------------------- *
 * O2C-603 / 604 gate-out
 * -------------------------------------------------------------------------- */

/** What the gate needs before the vehicle may leave, as plain reasons. */
export async function gateBlockers(sh, { ewayBillNumber, ewayExemptReason } = {}) {
  const out = [];
  if (sh.status !== 'POSTED') out.push(sh.status === 'COMPLETED' ? `${sh.number} is already delivered.` : `${sh.number} has no delivery challan yet — it is ${String(sh.status).toLowerCase().replace(/_/g, ' ')}.`);
  if (sh.gateOut?.at) out.push(`${sh.number} left the gate at ${new Date(sh.gateOut.at).toLocaleString('en-IN')}.`);
  const controls = await controlsApply(sh);
  /* soBilling is written by the invoicing service through the collection and is not on the
     SalesInvoice schema, so a model query on it has the filter dropped (strictQuery) and matches
     any invoice. Read the collection. */
  const proj = { projection: { number: 1, status: 1, grandTotal: 1, 'soBilling.ewayBillNumber': 1 } };
  let inv = null;
  if (sh.salesInvoice) inv = await M('SalesInvoice').collection.findOne({ _id: new mongoose.Types.ObjectId(S(sh.salesInvoice)) }, proj);
  if (!inv) inv = await M('SalesInvoice').collection.findOne({ 'soBilling.shipment': new mongoose.Types.ObjectId(S(sh._id)), status: { $ne: 'CANCELLED' } }, proj);
  if (controls && (!inv || inv.status !== 'POSTED')) out.push(inv ? `Tax invoice ${inv.number} is ${String(inv.status).toLowerCase()} — Sales posts it before the goods leave (O2C-603).` : `No tax invoice is raised for ${sh.number} — it is raised before the goods leave (O2C-603).`);
  const value = inv && inv.status !== 'CANCELLED' ? r2(inv.grandTotal) : await shipmentValue(sh);
  const eway = String(ewayBillNumber || sh.ewayBillNumber || inv?.soBilling?.ewayBillNumber || '').replace(/\s+/g, '');
  const reason = txt(ewayExemptReason || sh.ewayExemptReason, 200);
  if (eway && !/^\d{12}$/.test(eway)) out.push('An e-way bill number has 12 digits.');
  if (controls && !eway && value > EWAY_THRESHOLD() && reason.length < 5) out.push(`The consignment is worth ₹${value.toLocaleString('en-IN')}, above ₹${EWAY_THRESHOLD().toLocaleString('en-IN')} — the e-way bill number is needed, or the reason none is (O2C-603).`);
  return { blockers: out, controls, invoice: inv, value, eway: eway || null, reason: reason || null };
}

export async function gateOut(args) { return atGate(() => gateOutScoped(args)); }

async function gateOutScoped({ shipmentId, vehicleNumber, ewayBillNumber, ewayExemptReason, remarks, actor }) {
  const sh = await load(shipmentId);
  const g = await gateBlockers(sh, { ewayBillNumber, ewayExemptReason });
  if (g.blockers.length) throw Object.assign(conflict(`${sh.number} cannot leave yet: ${g.blockers.join(' ')}`, { blockers: g.blockers }), { code: 'O2C_GATE_BLOCKED' });
  const vehicle = String(vehicleNumber || sh.vehicleNumber || '').toUpperCase().replace(/\s+/g, '');
  if (!vehicle) throw badRequest('Record the vehicle number at the gate.');
  const note = txt(remarks, 300);
  if (sh.vehicleNumber && vehicle !== sh.vehicleNumber && note.length < 10) {
    throw conflict(`The vehicle at the gate (${vehicle}) is not the one on challan ${sh.challanNumber || sh.number} (${sh.vehicleNumber}). Stop it, or record why it changed (at least 10 characters).`);
  }
  const now = new Date();
  const $set = { gateOut: { at: now, vehicleNumber: vehicle, remarks: note || undefined, by: actor?._id, byName: nameOf(actor) }, transitStatus: 'IN_TRANSIT' };
  if (g.eway && !sh.ewayBillNumber) $set.ewayBillNumber = g.eway;
  if (!g.eway && g.reason && !sh.ewayExemptReason) $set.ewayExemptReason = g.reason;
  const upd = await M('Shipment').updateOne({ _id: sh._id, status: 'POSTED', 'gateOut.at': { $exists: false } }, {
    $set, $push: { tracking: { status: 'LEFT_GATE', note: `Left the gate on ${vehicle}${sh.gatePass?.number ? ` — gate pass ${sh.gatePass.number}` : ''}${note ? ` (${note})` : ''}`, at: now, by: actor?._id, byName: nameOf(actor) } },
  });
  if (upd.modifiedCount !== 1) throw conflict(`${sh.number} was checked out by someone else a moment ago.`);
  /* The invoice's transport block carries the e-way bill where it is still blank. */
  if (g.eway && g.invoice && !g.invoice.soBilling?.ewayBillNumber) {
    await M('SalesInvoice').collection.updateOne({ _id: g.invoice._id }, { $set: { 'soBilling.ewayBillNumber': g.eway, 'soBilling.transportUpdatedAt': now } });
  }
  await recordAudit({ action: 'UPDATE', module: 'gate', entityType: 'Shipment', entityId: sh._id, entityNumber: sh.number, actor,
    message: `Left the gate on ${vehicle} — challan ${sh.challanNumber || '—'}, gate pass ${sh.gatePass?.number || '—'}, invoice ${g.invoice?.number || '—'}, e-way bill ${g.eway || (g.reason ? `not needed: ${g.reason}` : '—')}` });
  await tellOrder('sales.update', sh, `${sh.number} left the plant`, `On ${vehicle}${g.invoice ? ` with invoice ${g.invoice.number}` : ''}. Delivery acknowledgement / POD next (O2C-605).`);
  return M('Shipment').findById(sh._id).lean();
}

/** Shipments with a challan waiting at the gate — what the guard needs, no prices. */
export async function gateQueue(opts) { return atGate(() => gateQueueScoped(opts)); }

async function gateQueueScoped({ limit = 100 } = {}) {
  const rows = await M('Shipment').find({ status: 'POSTED', 'gateOut.at': { $exists: false }, salesOrder: { $ne: null } })
    .select('number status gateOut challanNumber gatePass salesOrder salesOrderNumber customer vehicleNumber driverName transporter lrNumber lines.sku lines.name lines.quantity packages ewayBillNumber ewayExemptReason salesInvoice salesInvoiceNumber postedAt')
    .populate('customer', 'name').sort({ postedAt: 1 }).limit(Math.min(Number(limit) || 100, 300)).lean();
  const out = [];
  for (const sh of rows) {
    const g = await gateBlockers(sh);
    out.push({
      _id: sh._id, number: sh.number, challanNumber: sh.challanNumber || null, gatePassNumber: sh.gatePass?.number || null,
      salesOrderNumber: sh.salesOrderNumber, customer: sh.customer?.name || null, vehicleNumber: sh.vehicleNumber, driverName: sh.driverName || null,
      transporter: sh.transporter || null, lrNumber: sh.lrNumber || null, packages: (sh.packages || []).length,
      lines: (sh.lines || []).map((l) => ({ item: l.sku || l.name, quantity: l.quantity })),
      invoiceNumber: g.invoice?.number || null, ewayBillNumber: g.eway, ewayExemptReason: g.reason,
      controls: g.controls, canLeave: !g.blockers.length, blockers: g.blockers, postedAt: sh.postedAt,
    });
  }
  return out;
}

/* -------------------------------------------------------------------------- *
 * O2C-605 POD
 * -------------------------------------------------------------------------- */

export async function assertDeliverable(sh) {
  if (!(await controlsApply(sh))) return;
  if (!sh.gateOut?.at) throw Object.assign(conflict(`${sh.number} has not left the gate yet — delivery is acknowledged after the gate checks it out with its invoice (O2C-604).`), { code: 'O2C_NOT_OUT' });
}

export default { CLEARANCE_CHECKS, controlsApply, consignmentValue, shipmentValue, recordPacking, clearanceView, clearShipment, assertPostable, documentNumbers, gateBlockers, gateOut, gateQueue, assertDeliverable, EWAY_THRESHOLD };
