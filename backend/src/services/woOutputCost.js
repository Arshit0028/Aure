import mongoose from 'mongoose';

/**
 * Cost of what the floor books against a work order.
 *
 *   Run time   costed at posting from the masters — the machine's hourly rate, else its work
 *              centre's cost per hour, else the work centre of the operation. Never a rate the
 *              caller sends: the post route used to take `costPerHour` from the request body, so
 *              whoever posted chose the labour cost (and the screens sent none, so it was zero).
 *
 *   Output     finished goods are valued at the cost the work order has not yet put into stock,
 *              shared over the units still to come; the last unit takes whatever is left. The
 *              order's cost therefore reaches stock once. It used to be (material + operations) /
 *              units-booked-so-far at every booking — the first of two units carried the whole
 *              material cost, the second half of it again, and the operation cost of a booking
 *              arrived after its own output was valued.
 *
 *   Scrap      scrapped units go to the plant's scrap store at no value (their cost stays with
 *              the good units), never into quarantine where they counted as units to inspect
 *              and diluted the cost of the good ones.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** The hourly rate for run time on an entry, and where it came from (null when no master has one). */
export async function runRateFor({ machine, operationSeq, wo }, session = null) {
  const opt = (q) => (session ? q.session(session) : q);
  const m = mongoose.isValidObjectId(S(machine)) ? await opt(M('Machine').findById(S(machine)).select('code hourlyRate workCenter').lean()) : null;
  if (Number(m?.hourlyRate) > 0) return { rate: Number(m.hourlyRate), source: `machine ${m.code}` };
  const op = (wo?.operations || []).find((o) => Number(o.seq) === Number(operationSeq));
  const wcIds = [m?.workCenter, op?.workCenter].filter((v) => mongoose.isValidObjectId(S(v)));
  if (wcIds.length) {
    const wcs = await opt(M('WorkCenter').find({ _id: { $in: wcIds.map(S) } }).select('code costPerHour').lean());
    const byId = new Map(wcs.map((w) => [S(w._id), w]));
    for (const [id, label] of [[m?.workCenter, 'machine work centre'], [op?.workCenter, 'operation work centre']]) {
      const w = byId.get(S(id));
      if (Number(w?.costPerHour) > 0) return { rate: Number(w.costPerHour), source: `${label} ${w.code}` };
    }
  }
  return { rate: 0, source: null };
}

/**
 * Value of one output booking.
 *   totalCost  material + operations on the work order now (this booking's run time included)
 *   absorbed   value already put into finished goods
 *   ordered    work order quantity · producedBefore  good units booked before this one · okQty  this booking
 */
export function outputValue({ totalCost, absorbed, ordered, producedBefore, okQty }) {
  const open = Math.max(0, r2(Number(totalCost || 0) - Number(absorbed || 0)));
  if (!(okQty > 0)) return 0;
  const stillToCome = Math.max(okQty, Number(ordered || 0) - Number(producedBefore || 0));
  if (Number(producedBefore || 0) + okQty >= Number(ordered || 0)) return open;
  return r2((open * okQty) / stillToCome);
}

/** What production has put into finished goods for this work order — stored, else read from its ledger once. */
export async function absorbedSoFar(wo, session = null) {
  if (wo.fgValueAbsorbed != null) return Number(wo.fgValueAbsorbed);
  const opt = (q) => (session ? q.session(session) : q);
  const entries = await opt(M('ProductionEntry').find({ workOrder: wo._id, status: 'POSTED' }).select('_id').lean());
  if (!entries.length) return 0;
  const rows = await opt(M('StockLedgerEntry').find({ referenceType: 'ProductionEntry', referenceId: { $in: entries.map((e) => e._id) }, movementType: 'PRODUCTION_OUTPUT' }).select('value').lean());
  return r2(rows.reduce((s, e) => s + Number(e.value || 0), 0));
}

/** The plant's scrap store, if it has one. */
export async function scrapStoreFor(plant, session = null) {
  const q = M('Warehouse').findOne({ isActive: true, type: 'SCRAP', ...(plant ? { plant } : {}) }).sort({ isDefault: -1 }).select('code').lean();
  return session ? q.session(session) : q;
}

export default { runRateFor, outputValue, absorbedSoFar, scrapStoreFor };
