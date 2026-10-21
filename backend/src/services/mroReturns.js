import mongoose from 'mongoose';
import { recordAudit } from './audit.js';
import { withLock } from './locks.js';
import { withTransaction } from '../config/db.js';

/**
 * MRO returns — unused maintenance material back into the store.
 * Issues, approvals and posting already live in Store › MRO issues; what was
 * missing was the way back. A return is against a posted MRO issue, line by
 * line, never more than issued less already returned, at the cost it went out
 * at (so stock value and the machine's consumption both stay right), posted
 * through the normal stock posting, and audit-logged.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

/** Pure: which lines may come back and how much. Tested. */
export function planReturn(issue, request = []) {
  if (issue.status !== 'POSTED') throw E(409, `${issue.number} is ${String(issue.status).toLowerCase()} — only a posted issue can be returned against.`, 'NOT_POSTED');
  const out = [];
  for (const r of request) {
    const line = (issue.lines || []).find((l) => S(l._id) === S(r.line));
    if (!line) throw E(400, 'That line is not on this issue.', 'BAD_LINE');
    const qty = r3(r.qty);
    if (!(qty > 0)) continue;
    const open = r3(Number(line.quantity || 0) - Number(line.returnedQty || 0));
    if (qty > open + 1e-9) throw E(400, `Only ${open} of that item can come back (issued ${line.quantity}, returned ${line.returnedQty || 0}).`, 'OVER_RETURN');
    out.push({ line, qty, unitCost: Number(line.unitCost || 0) });
  }
  if (!out.length) throw E(400, 'Give a quantity to return.', 'NOTHING');
  return out;
}

export async function returnMro({ id, body = {}, actor }) {
  const why = String(body.reason || '').trim();
  if (why.length < 3) throw E(400, 'Say why it is coming back (unused, wrong item …).', 'REASON');
  if (!mongoose.isValidObjectId(S(id))) throw E(404, 'MRO issue not found.', 'NOT_FOUND');
  const { postMovementLine } = await import('./stockService.js');
  /*
   * One return at a time per issue, and the stock and the issue's returned counts in one transaction.
   * Two submits of the same return used to both read the same open quantity and both post, and a
   * failure between the stock posting and the count left stock back in the store that the issue
   * still showed as out.
   */
  await withLock(`mro-return:${S(id)}`, () => withTransaction(async (session) => {
    const issue = await M('MroIssue').findById(id).session(session).lean();
    if (!issue) throw E(404, 'MRO issue not found.', 'NOT_FOUND');
    const plan = planReturn(issue, body.lines || []);
    for (const p of plan) {
      await postMovementLine({
        item: p.line.item, warehouse: issue.warehouse, batchNo: p.line.batchNo || '', direction: 'IN', quantity: p.qty, unitCost: p.unitCost,
        movementType: 'RETURN_IN', referenceType: 'MroIssue', referenceId: issue._id, referenceNumber: issue.number, remarks: `MRO return — ${why}`, user: actor,
      }, session);
      await M('MroIssue').collection.updateOne({ _id: issue._id, 'lines._id': p.line._id }, { $inc: { 'lines.$.returnedQty': p.qty, 'lines.$.returnedValue': Math.round(p.qty * p.unitCost * 100) / 100 } }, session ? { session } : {});
    }
    await recordAudit({ action: 'POST', module: 'inventory', entityType: 'MroIssue', entityId: issue._id, entityNumber: issue.number, actor, message: `Returned to store: ${plan.map((p) => `${p.qty}`).join(', ')} — ${why}` }, session);
  }), { busyMessage: 'A return against this issue is being posted right now — refresh in a moment.' });
  return M('MroIssue').findById(id).lean();
}

/** MRO consumption by machine / department, net of returns. */
export async function consumption({ days = 90 } = {}) {
  const since = new Date(Date.now() - Number(days) * 864e5);
  const rows = await M('MroIssue').collection.aggregate([
    { $match: { status: 'POSTED', $or: [{ postedAt: { $gte: since } }, { date: { $gte: since } }] } },
    { $unwind: '$lines' },
    { $group: { _id: { machine: '$machine', department: '$department' }, issued: { $sum: { $ifNull: ['$lines.value', { $multiply: ['$lines.quantity', '$lines.unitCost'] }] } }, returned: { $sum: { $ifNull: ['$lines.returnedValue', 0] } }, issues: { $addToSet: '$number' } } },
  ]).toArray();
  const machines = new Map((await M('Machine')?.collection.find({}).project({ code: 1, name: 1 }).toArray().catch(() => []) || []).map((m) => [S(m._id), `${m.code} ${m.name || ''}`.trim()]));
  const depts = new Map((await M('Department').collection.find({}).project({ name: 1 }).toArray()).map((d) => [S(d._id), d.name]));
  return rows.map((r) => ({ machine: machines.get(S(r._id.machine)) || null, department: depts.get(S(r._id.department)) || null, issued: Math.round(r.issued * 100) / 100, returned: Math.round(r.returned * 100) / 100, net: Math.round((r.issued - r.returned) * 100) / 100, issues: r.issues.length }))
    .sort((a, b) => b.net - a.net);
}

export default { planReturn, returnMro, consumption };
