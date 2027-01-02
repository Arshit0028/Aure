import { withLock } from './locks.js';
import mongoose from 'mongoose';
import { withoutOwnerScope } from '../tenancy/ownerScope.js';
import { withoutDivisionScope } from '../tenancy/divisionScope.js';
import { currentPlantScope } from '../tenancy/plantScope.js';
import { recordAudit } from './audit.js';
import { startOfPlantDay } from './gatePassReminders.js';

/**
 * Gate security desk — what the gate does, and nothing else.
 *
 * Inward: a vehicle arrives against a PO (or returnable material / other),
 * vehicle and driver are recorded, documents photographed, and the vehicle is
 * marked out when it leaves (or turned away). Outward: approved gate passes
 * (RGP / NRGP) are checked out with the time and vehicle, and returnable
 * material is checked back in. Every view returns only what a guard needs —
 * no prices, values or rates — and every action is timestamped and audited.
 * The store still counts, inspects and posts; security never touches stock.
 *
 * Scope: the gate is a PLANT function. A guard sees every vehicle at their
 * plant's gate — whichever business line (Transformer / Medical) it delivers
 * for, and whoever raised the PO — so the desk runs with division and
 * ownership filters off. Plant isolation stays on: a NEMR001 guard never sees
 * NILS002's gate, and with a working plant selected, only that plant.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const ge = async () => (await import('./gateEntryService.js')).default;
const today = () => { const d = new Date(Date.now() + 5.5 * 3600e3); d.setUTCHours(0, 0, 0, 0); return new Date(d.getTime() - 5.5 * 3600e3); };
const DOC_MAX = 3 * 1024 * 1024;
/** Plant-scoped; division and ownership off (see above). */
const desk = (fn) => withoutOwnerScope(() => withoutDivisionScope(fn));

/** Pure: what a gate entry shows the guard. Tested. */
export function inwardView(g) {
  return {
    _id: g._id, number: g.number, at: g.entryAt || g.createdAt, outAt: g.vehicleOutAt || g.exitedAt || null, status: g.gateStatus,
    vehicleNumber: g.vehicleNumber, driverName: g.driverName || null, driverPhone: g.driverPhone || null,
    party: g.supplier?.name || g.partyName || null, purchaseOrder: g.purchaseOrder?.number || g.poNumber || null,
    invoiceNo: g.supplierInvoiceNo || g.invoiceNumber || g.challanNo || null, packages: g.packages ?? null,
    lines: (g.lines || []).map((l) => ({ item: l.item?.name || l.description || l.item?.sku || '', qty: l.documentQty ?? l.quantity ?? null, uom: l.uom?.code || '' })),
    remarks: g.remarks || null,
  };
}

export async function dashboard() {
  const since = today();
  const [onSite, inToday, passesOut, rgpDue] = await desk(() => Promise.all([
    M('GateEntry').countDocuments({ gateStatus: { $in: ['OPEN', 'RECEIVED'] } }),
    M('GateEntry').countDocuments({ createdAt: { $gte: since } }),
    /* Same as the outward list: only a pass the store has posted can leave. */
    M('GatePass').countDocuments({ status: 'POSTED', exitedAt: null }),
    /* Out of the gate and still not back in the store's books, past the plant day it was due (as on Overdue returns). */
    M('GatePass').countDocuments({ type: 'RGP', status: 'POSTED', returnStatus: { $in: ['PENDING', 'PARTIAL'] }, exitedAt: { $ne: null }, expectedReturnDate: { $lt: startOfPlantDay(new Date()) } }),
  ]));
  /* Which gate this is: the plant(s) in scope — what the guard is assigned, narrowed to the working plant. */
  const scope = await currentPlantScope();
  const plants = scope ? await M('Plant').find({ _id: { $in: scope.ids } }).select('code name').sort({ code: 1 }).lean() : null;
  return {
    onSite, inToday, passesWaitingToLeave: passesOut, rgpOverdue: rgpDue,
    plants: plants ? plants.map((p) => ({ _id: p._id, code: p.code, name: p.name })) : 'ALL',
    noPlant: Boolean(scope && !scope.ids.length),
  };
}

export async function inward({ view = 'ONSITE', search } = {}) {
  const svc = await ge();
  const status = view === 'ONSITE' ? undefined : undefined;
  const rows = await desk(() => svc.listGateEntries({ search, limit: 200, gateStatus: status }));
  const list = rows.map(inwardView);
  const since = today();
  if (view === 'ONSITE') return list.filter((r) => ['OPEN', 'RECEIVED'].includes(r.status));
  if (view === 'TODAY') return list.filter((r) => new Date(r.at) >= since);
  return list;
}

export async function openOrders(search) {
  const { openOrdersForGate } = await import('./procurement/receiving.js');
  const rows = await desk(() => openOrdersForGate({ search, limit: 30 }));
  return rows.map((p) => ({
    _id: p._id, number: p.number, supplier: p.supplier?.name || p.supplierName || null,
    lines: p.lines.map((l) => ({
      _id: l._id, item: [l.item?.sku, l.item?.name || l.description].filter(Boolean).join(' · '),
      pending: l.outstandingQty, outstandingQty: l.outstandingQty, orderedQty: l.orderedQty,
      acceptedQty: l.acceptedQty, inProcessQty: l.inProcessQty, uom: l.uom?.code || '',
    })),
  }));
}

export async function vehicleIn({ body = {}, actor, bill }) {
  const log = () => recordArrival({ body, actor, bill });
  return body.purchaseOrder ? withLock('gate:arrival:' + String(body.purchaseOrder).toLowerCase(), log) : log();
}

async function recordArrival({ body, actor, bill }) {
  const svc = await ge();
  const payload = {
    sourceType: body.sourceType || 'PURCHASE_ORDER', purchaseOrder: body.purchaseOrder, partyName: body.partyName,
    vehicleNumber: String(body.vehicleNumber || '').toUpperCase().replace(/\s+/g, ''), driverName: body.driverName, driverPhone: body.driverPhone,
    supplierInvoiceNo: body.invoiceNo, supplierInvoiceDate: bill ? body.invoiceDate : undefined, remarks: body.remarks, lines: body.lines,
  };
  if (payload.sourceType === 'PURCHASE_ORDER' && payload.lines !== undefined) {
    if (!Array.isArray(payload.lines) || !payload.lines.length) throw E(400, 'Enter at least one invoice quantity.', 'QTY_INVALID');
    const { checkGateEntry } = await import('./procurement/receiving.js');
    const position = await desk(() => checkGateEntry(payload));
    if (bill) {
      for (const input of payload.lines) {
        const line = position?.lines.find(l => S(l) === input.purchaseOrderLine);
        if (!line || !(input.documentQty <= line.receivable)) {
          throw E(409, 'The PO balance changed. Refresh the order and review the quantities.', 'STALE_PO');
        }
      }
      const duplicate = await desk(() => M('GateEntry').findOne({
        purchaseOrder: payload.purchaseOrder, supplierInvoiceNo: payload.supplierInvoiceNo,
        gateStatus: { $ne: 'TURNED_AWAY' },
      }).collation({ locale: 'en', strength: 2 }).select('number').lean());
      if (duplicate) throw E(409, 'This bill is already logged on ' + duplicate.number + '.', 'DUPLICATE_BILL');
    }
  }
  const g = await desk(() => svc.createGateEntry({ payload, actor, bill }));
  await recordAudit({ action: 'CREATE', module: 'gate', entityType: 'GateEntry', entityId: g._id, entityNumber: g.number, actor, message: `Vehicle ${payload.vehicleNumber} in` }).catch(() => {});
  return inwardView(await desk(() => svc.getGateEntry(g._id)));
}
export async function vehicleOut({ id, actor }) {
  const svc = await ge();
  await desk(() => svc.recordVehicleOut({ id, actor }));
  return inwardView(await desk(() => svc.getGateEntry(id)));
}
export async function turnAway({ id, reason, actor }) {
  if (String(reason || '').trim().length < 5) throw E(400, 'Say why the vehicle was turned away.', 'REASON');
  const svc = await ge();
  await desk(() => svc.turnAway({ id, reason, actor }));
  return inwardView(await desk(() => svc.getGateEntry(id)));
}

/** Pure: what a gate pass shows the guard. Tested. */
export function passView(p) {
  return {
    _id: p._id, number: p.number, type: p.type, status: p.status, party: p.party?.name || p.partyName || null, purpose: p.reason || null,
    vehicleNumber: p.vehicleNumber || p.exitVehicle || null, exitedAt: p.exitedAt || null, returnedInAt: p.returnedInAt || null, expectedReturnDate: p.expectedReturnDate || null,
    lines: (p.lines || []).map((l) => ({ item: l.description || l.item?.name || '', qty: l.quantity, uom: l.uom?.code || '' })),
  };
}
export async function outward({ view = 'WAITING' } = {}) {
  /* Waiting to leave = posted by the store (stock already out of the books). An approved pass the
     store has not posted is not offered: letting it out would leave the stock showing material that
     has gone. */
  const f = view === 'WAITING' ? { status: 'POSTED', $or: [{ exitedAt: null }, { exitedAt: { $exists: false } }] }
    : view === 'RGP_OUT' ? { type: 'RGP', exitedAt: { $ne: null }, $or: [{ returnedInAt: null }, { returnedInAt: { $exists: false } }] } : {};
  const rows = await desk(() => M('GatePass').find(f).populate('lines.item', 'name').populate('lines.uom', 'code').sort({ createdAt: -1 }).limit(200).lean());
  return rows.map(passView);
}
export async function passExit({ id, body = {}, actor }) {
  const p = await desk(() => M('GatePass').findById(id).lean());
  if (!p) throw E(404, 'Gate pass not found.', 'NOT_FOUND');
  if (p.status !== 'POSTED') {
    throw E(409, p.status === 'APPROVED'
      ? `${p.number} is approved but the store has not issued it yet — the stock still shows it in the store. Ask the store to post it, then let it out.`
      : `${p.number} is ${String(p.status).toLowerCase().replace(/_/g, ' ')} — only a gate pass the store has issued may leave.`, p.status === 'APPROVED' ? 'NOT_ISSUED' : 'NOT_APPROVED');
  }
  if (p.exitedAt) throw E(409, `${p.number} already left at ${new Date(p.exitedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}.`, 'ALREADY');
  const vehicle = String(body.vehicleNumber || p.vehicleNumber || '').toUpperCase().replace(/\s+/g, '');
  if (!vehicle) throw E(400, 'Record the vehicle number.', 'VEHICLE');
  await M('GatePass').collection.updateOne({ _id: p._id, exitedAt: { $in: [null, undefined] } }, { $set: { exitedAt: new Date(), exitVehicle: vehicle, exitBy: actor?._id || null, exitRemarks: String(body.remarks || '').slice(0, 300) } });
  await recordAudit({ action: 'UPDATE', module: 'gate', entityType: 'GatePass', entityId: p._id, entityNumber: p.number, actor, message: `Left the gate on ${vehicle}` }).catch(() => {});
  return passView(await M('GatePass').findById(id).lean());
}
export async function passReturnIn({ id, body = {}, actor }) {
  const p = await desk(() => M('GatePass').findById(id).lean());
  if (!p) throw E(404, 'Gate pass not found.', 'NOT_FOUND');
  if (p.type !== 'RGP') throw E(409, 'Only a returnable gate pass comes back in.', 'NOT_RGP');
  if (!p.exitedAt) throw E(409, `${p.number} has not left yet.`, 'NOT_OUT');
  if (p.returnedInAt) throw E(409, `${p.number} was already checked back in.`, 'ALREADY');
  await M('GatePass').collection.updateOne({ _id: p._id }, { $set: { returnedInAt: new Date(), returnedInBy: actor?._id || null, returnRemarks: String(body.remarks || '').slice(0, 300) } });
  await recordAudit({ action: 'UPDATE', module: 'gate', entityType: 'GatePass', entityId: p._id, entityNumber: p.number, actor, message: 'Material back in at the gate — store to receive it against the pass' }).catch(() => {});
  return passView(await M('GatePass').findById(id).lean());
}

/* Documents photographed at the gate (challan, invoice, e-way bill, vehicle). */
export async function addDocument({ entityType, id, file, actor }) {
  if (!['GateEntry', 'GatePass'].includes(entityType)) throw E(400, 'Documents attach to a gate entry or gate pass.', 'BAD_TYPE');
  if (!file?.buffer?.length) throw E(400, 'Attach a photo or PDF.', 'NO_FILE');
  if (file.buffer.length > DOC_MAX) throw E(400, 'Up to 3 MB per document.', 'TOO_BIG');
  const mime = /^%PDF/.test(file.buffer.subarray(0, 4).toString()) ? 'application/pdf' : file.buffer[0] === 0xff && file.buffer[1] === 0xd8 ? 'image/jpeg' : file.buffer[0] === 0x89 && file.buffer[1] === 0x50 ? 'image/png' : null;
  if (!mime) throw E(400, 'Only JPEG, PNG or PDF.', 'BAD_FILE');
  const parent = await desk(() => M(entityType).findById(id).select('number').lean()); // plant-scoped: only this gate's records
  if (!parent) throw E(404, 'Not found.', 'NOT_FOUND');
  const r = await mongoose.connection.db.collection('gate_documents').insertOne({ entityType, entityId: parent._id, entityNumber: parent.number, fileName: String(file.originalname || 'document').slice(0, 120), mime, size: file.buffer.length, data: file.buffer, uploadedBy: actor?._id || null, uploadedAt: new Date() });
  await recordAudit({ action: 'CREATE', module: 'gate', entityType, entityId: parent._id, entityNumber: parent.number, actor, message: `Gate document "${file.originalname}" added` }).catch(() => {});
  return { _id: r.insertedId };
}
export async function documents({ entityType, id }) {
  const parent = M(entityType) ? await desk(() => M(entityType).findById(id).select('_id').lean()) : null;
  if (!parent) throw E(404, 'Not found.', 'NOT_FOUND');
  return mongoose.connection.db.collection('gate_documents').find({ entityType, entityId: parent._id }).project({ data: 0 }).sort({ uploadedAt: -1 }).toArray();
}
export async function document(docId) {
  if (!mongoose.isValidObjectId(String(docId))) throw E(404, 'Not found.', 'NOT_FOUND');
  const d = await mongoose.connection.db.collection('gate_documents').findOne({ _id: new mongoose.Types.ObjectId(String(docId)) });
  if (!d) throw E(404, 'Not found.', 'NOT_FOUND');
  const parent = M(d.entityType) ? await desk(() => M(d.entityType).findById(d.entityId).select('_id').lean()) : null; // the parent decides who may see it
  if (!parent) throw E(404, 'Not found.', 'NOT_FOUND');
  return d;
}

export default { inwardView, passView, dashboard, inward, openOrders, vehicleIn, vehicleOut, turnAway, outward, passExit, passReturnIn, addDocument, documents, document };
