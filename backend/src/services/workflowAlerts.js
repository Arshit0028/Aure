import mongoose from 'mongoose';
import { announce } from './notificationCentre.js';
import { logger } from '../config/logger.js';

/**
 * Workflow alerts raised from the audit trail.
 *
 * Every write that matters is already audited, with an entity, an action and
 * a message. Hanging alerts off that one point — after the transaction has
 * committed (see audit.js / realtime.afterCommit) — covers GRN, dispatch,
 * invoice, NCR and BOM-revision events without editing each route, and means
 * an alert can never describe a write that was rolled back.
 *
 * Rules are data. `when` narrows by the audit message where one action covers
 * several things (a GRN UPDATE can be a QC decision or a cancellation).
 */
export const RULES = [
  { entityType: 'Grn', action: 'CREATE', event: 'Grn.received' },
  { entityType: 'Grn', action: 'UPDATE', when: /^Incoming QC/i, event: 'Grn.qcDecided', severity: (m) => (/rejected 0\b/.test(m) ? 'SUCCESS' : 'WARNING') },
  { entityType: 'Grn', action: 'POST', event: 'Grn.posted' },
  { entityType: 'PurchaseOrder', action: 'CANCEL', event: 'PurchaseOrder.cancelled', severity: () => 'WARNING' },
  { entityType: 'Bom', action: 'CREATE', event: 'Bom.revised', doc: (d) => Boolean(d?.supersedes) },
  { entityType: 'Ncr', action: 'CREATE', event: 'Ncr.raised', severity: () => 'WARNING', priority: (d) => (d.severity === 'CRITICAL' ? 'URGENT' : 'HIGH') },
  { entityType: 'Shipment', action: 'POST', event: 'Shipment.dispatched', severity: () => 'SUCCESS' },
  { entityType: 'SalesInvoice', action: 'POST', event: 'SalesInvoice.posted', severity: () => 'SUCCESS' },
];

/** Pure: the rule an audit row triggers, if any. Tested. */
export function ruleFor(audit) {
  return RULES.find((r) => r.entityType === audit?.entityType && r.action === audit?.action && (!r.when || r.when.test(audit.message || ''))) || null;
}

export async function alertFromAudit(audit) {
  const rule = ruleFor(audit);
  if (!rule || !audit.entityId) return null;
  const Model = mongoose.models[audit.entityType];
  if (!Model) return null;
  try {
    const doc = await Model.findById(audit.entityId).lean();
    if (!doc || (rule.doc && !rule.doc(doc))) return null;
    if (audit.entityType === 'Grn' && doc.supplier && !doc.supplierName) {
      const s = await mongoose.models.Supplier?.findById(doc.supplier).select('name').lean();
      doc.supplierName = s?.name;
    }
    return await announce(rule.event, doc, {
      actor: audit.actor && typeof audit.actor === 'object' ? audit.actor : { _id: audit.actor },
      message: audit.message,
      severity: rule.severity ? rule.severity(audit.message || '') : undefined,
      priority: rule.priority ? rule.priority(doc) : undefined,
    });
  } catch (err) {
    logger.warn({ err, event: rule.event }, '[alerts] could not raise workflow alert');
    return null;
  }
}

export default { RULES, ruleFor, alertFromAudit };
