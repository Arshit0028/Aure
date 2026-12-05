import { O2cPolicy } from '../../models/orderLifecycle.js';
import { recordAudit } from '../audit.js';
import { badRequest } from '../../utils/errors.js';
import { remember, dependsOn } from '../cache.js';
import { parallelDesignWindow } from './parallelDesign.js';

/**
 * Company switches for the order-to-cash gates. Defaults follow the flowchart; an administrator
 * may relax one (with a reason, kept with the policy and in the audit log). O2C_GATES=off in the
 * server environment switches every gate off at once (data migration), whatever is stored.
 */

export const SWITCHES = {
  commercialReviewToConfirm: 'Sales reviews the customer PO (commercial terms, scope, delivery) before the order is confirmed',
  designHandoverOnConfirm: 'Confirming an order hands it to Design for technical review',
  technicalReviewBeforeCosting: 'Design completes the technical review before costing goes to management',
  finalCostSheetRequired: 'Each work order\'s cost sheet is finalised by costing before the order is costed (off: BOM at item rates is accepted)',
  managementApprovalBeforeRelease: 'Management approves the order\'s costing and margin, drawings and BOM are frozen and handed to production before any work order is released',
  planBeforeProduction: 'Production plans and schedules each work order before it moves to production',
  stageInspectionRequired: 'An operation marked for inspection is inspected and passed before the next operation is booked or the work order completed',
  customerApprovalBeforeFreeze: 'Design sends the drawings / GTP to the customer through Sales, revising until approved, before the order\'s drawings and BOM are frozen (orders enrolled from now on)',
  engineersSeeAssignedOnly: 'The Design Head allocates each order and inquiry; an engineer\'s desk shows only the work assigned to them',
  dispatchControlsRequired: 'A shipment is packed and cleared before its delivery challan is issued; it leaves the gate only with its tax invoice (and e-way bill above the limit); delivery is acknowledged only after it has left',
};

const DEFAULTS = {
  commercialReviewToConfirm: true, designHandoverOnConfirm: true, technicalReviewBeforeCosting: true,
  finalCostSheetRequired: true, managementApprovalBeforeRelease: true, planBeforeProduction: true, stageInspectionRequired: true, dispatchControlsRequired: true,
  customerApprovalBeforeFreeze: true, engineersSeeAssignedOnly: true, minMarginPct: 10,
};

export const gatesOffByServer = () => String(process.env.O2C_GATES || 'on').toLowerCase() === 'off';

/* One company-wide document, read by most order steps: cached half a minute, and out the moment
   it is saved (round 117). */
dependsOn('o2c:policy', ['O2cPolicy']);
const SYS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true };

export async function getPolicy() {
  const stored = await remember('o2c:policy', 'DEFAULT', 30, async () => (await O2cPolicy.findOne({ key: 'DEFAULT' }).setOptions(SYS).lean()) || null);
  const p = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) if (stored && stored[k] != null) p[k] = stored[k];
  const off = gatesOffByServer();
  if (off) for (const k of Object.keys(SWITCHES)) p[k] = false;
  return { ...p, ...parallelDesignWindow(process.env.O2C_PARALLEL_DESIGN_UNTIL), overriddenByServer: off, note: stored?.note || '', updatedAt: stored?.updatedAt ? new Date(stored.updatedAt) : null, updatedBy: stored?.updatedByName || null, switches: SWITCHES };
}

export async function setPolicy(body = {}, actor) {
  const before = await getPolicy();
  const set = {};
  for (const k of Object.keys(SWITCHES)) {
    if (body[k] === undefined) continue;
    if (typeof body[k] !== 'boolean') throw badRequest(`${k} must be true or false.`);
    set[k] = body[k];
  }
  if (body.minMarginPct !== undefined) {
    const m = Number(body.minMarginPct);
    if (!Number.isFinite(m) || m < -100 || m > 100) throw badRequest('Minimum margin must be a percentage between -100 and 100.');
    set.minMarginPct = Math.round(m * 100) / 100;
  }
  const why = String(body.note || '').trim().slice(0, 300);
  if (why.length < 5) throw badRequest('Give the reason for the change (at least 5 characters) — it is kept with the policy and in the audit log.');
  const changed = Object.entries(set).filter(([k, v]) => before[k] !== v);
  await O2cPolicy.updateOne({ key: 'DEFAULT' }, { $set: { ...set, note: why, updatedByName: actor?.name, updatedBy: actor?._id } }, { upsert: true });
  await recordAudit({
    action: 'UPDATE', module: 'sales', entityType: 'O2cPolicy', entityNumber: 'Order-to-cash policy', actor,
    before: Object.fromEntries(changed.map(([k]) => [k, before[k]])), after: Object.fromEntries(changed),
    message: `Order-to-cash policy: ${changed.map(([k, v]) => `${k} → ${v}`).join('; ') || 'no change'} — ${why}`,
  });
  return getPolicy();
}

export default { getPolicy, setPolicy, SWITCHES, gatesOffByServer };
