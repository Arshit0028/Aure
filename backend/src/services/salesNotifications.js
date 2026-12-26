import mongoose from 'mongoose';
import { Notification } from '../models/salesCrm.js';
import { writeNotifications } from './notificationStore.js';

/**
 * In-app notifications for the sales workflow. Delivery is intentionally best-effort:
 * a notification failure never blocks the business action that triggered it.
 */

/**
 * Which module a notification belongs to, derived from its type.
 *
 * The bell groups unread counts by module so a buyer can see "3 purchase" and
 * ignore the rest. Sales notifications were written without one, so every one
 * of them landed under "other" and the filter had nothing to filter — the
 * grouping looked broken when it was only uninformed.
 */
const MODULE_OF = (type = '') => {
  if (type.startsWith('DISPATCH_')) return 'dispatch';
  if (type.startsWith('HANDOFF_') || type.includes('PRODUCTION')) return 'production';
  if (type.startsWith('INVOICE_') || type.startsWith('PAYMENT_')) return 'accounts';
  if (type.startsWith('STORE_')) return 'inventory';
  return 'sales';
};

export async function notify({ recipients, type, title, body, severity = 'INFO', entityType, entityId, entityNumber, link, lead, createdBy, module, dedupeKey, privateOutcome, plant }) {
  let ids = [...new Set((Array.isArray(recipients) ? recipients : [recipients])
    .filter(Boolean)
    .map((r) => String(r._id || r)))];
  if (!ids.length) return [];
  try {
    if(privateOutcome){const {resolveRecipients}=await import("./notifications/recipients.js");const audience=await resolveRecipients({to:ids,privateOutcome:true},{plant});ids=audience.to.map(u=>String(u._id)).filter(Boolean);if(!ids.length)return [];}
    return await writeNotifications(ids.map((recipient) => ({
      recipient,
      ...(plant ? { plant: plant?._id || plant } : {}),
      type, title, body, severity, entityType, entityId, entityNumber, link, lead, dedupeKey,
      module: module || MODULE_OF(type),
      createdBy: createdBy?._id || createdBy
    })));
  } catch (err) {
    console.error('[sales-v2] notification failed:', err.message);
    return [];
  }
}

/** Everyone holding a permission — used to alert approvers and the production/store desks. */
export async function usersWithPermission(permissionKey) {
  const User = mongoose.model('User');
  const Role = mongoose.model('Role');
  /* Implied keys count: a costing task reaches the design team too (utils/permissions.js › IMPLIED). */
  const { grantingKeys } = await import('../utils/permissions.js');
  const keys = grantingKeys(permissionKey);
  const roles = await Role.find({ permissions: { $in: [...keys, 'sales.admin'] } }).select('_id').lean();
  /*
   * `roles`, plural. This queried `role` — a field the User schema does not
   * have — so it matched nobody, every time, silently. Approval requests were
   * being raised and notified to an empty list, which looks exactly like a
   * working system until somebody asks why nothing ever reaches the approver.
   *
   * extraPermissions counts too: a person granted the permission individually
   * is as much an approver as one who holds it through a role, and leaving them
   * out is the same bug one layer down.
   */
  return User.find({
    isActive: true,
    $or: [
      { roles: { $in: roles.map((r) => r._id) } },
      { extraPermissions: { $in: [...keys, 'sales.admin'] } }
    ],
    deniedPermissions: { $nin: [permissionKey] }
  }).select('_id name email').lean();
}

export const salesNotify = {
  quotationSubmitted: (quote, approvers, actor) => notify({
    recipients: approvers, plant: quote.plant, type: 'QUOTATION_APPROVAL', severity: 'WARNING',
    title: `${quote.number} needs your approval`,
    body: `${quote.customerName || 'Customer'} — ${fmt(quote.grandTotal)}`,
    entityType: 'Quotation', entityId: quote._id, entityNumber: quote.number,
    link: `/sales/quotations/${quote._id}`, lead: quote.lead, createdBy: actor
  }),
  quotationApproved: (quote, actor) => notify({
    recipients: [quote.owner], plant: quote.plant, type: 'QUOTATION_APPROVED', severity: 'SUCCESS',
    title: `${quote.number} approved`, body: 'You can send it to the customer now.',
    entityType: 'Quotation', entityId: quote._id, entityNumber: quote.number,
    link: `/sales/quotations/${quote._id}`, lead: quote.lead, createdBy: actor
  }),
  quotationRejected: (quote, reason, actor) => notify({
    recipients: [quote.owner], plant: quote.plant, type: 'QUOTATION_REJECTED', severity: 'CRITICAL',
    title: `${quote.number} was rejected`, body: reason || 'Open the quotation to see the approver comments.',
    entityType: 'Quotation', entityId: quote._id, entityNumber: quote.number,
    link: `/sales/quotations/${quote._id}`, lead: quote.lead, createdBy: actor
  }),
  customerResponded: (quote, response, recipients) => notify({
    recipients, plant: quote.plant, type: `CUSTOMER_${response.action}`,
    severity: response.action === 'ACCEPTED' ? 'SUCCESS' : response.action === 'REJECTED' ? 'CRITICAL' : 'WARNING',
    title: `Customer ${response.action.toLowerCase().replace('_', ' ')} ${quote.number}`,
    body: response.comments || '',
    entityType: 'Quotation', entityId: quote._id, entityNumber: quote.number,
    link: `/sales/quotations/${quote._id}`, lead: quote.lead
  }),
  handoffRaised: (handoff, recipients) => notify({
    recipients, plant: handoff.plant, type: `HANDOFF_${handoff.target}`, severity: 'WARNING',
    title: `${handoff.target === 'PRODUCTION' ? 'Production' : 'Store'} handoff ${handoff.number}`,
    body: `Against order ${handoff.salesOrderNumber}${handoff.requiredBy ? ` — required by ${new Date(handoff.requiredBy).toLocaleDateString('en-IN')}` : ''}`,
    entityType: 'Handoff', entityId: handoff._id, entityNumber: handoff.number,
    link: `/sales/handoffs/${handoff._id}`, lead: handoff.lead
  }),
  followUpDue: (followUp) => notify({
    recipients: [followUp.owner], plant: followUp.plant, type: 'FOLLOW_UP_DUE', severity: 'WARNING',
    title: `Follow-up due: ${followUp.subject}`,
    entityType: 'FollowUp', entityId: followUp._id, entityNumber: followUp.number,
    link: `/sales/leads/${followUp.lead}`, lead: followUp.lead
  }),
  quotationExpiring: (quote, days) => notify({
    recipients: [quote.owner], plant: quote.plant, type: 'QUOTATION_EXPIRING', severity: 'WARNING',
    title: `${quote.number} expires in ${days} day${days === 1 ? '' : 's'}`,
    entityType: 'Quotation', entityId: quote._id, entityNumber: quote.number,
    link: `/sales/quotations/${quote._id}`, lead: quote.lead
  })
};

const fmt = (n) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(n || 0);

export default { notify, usersWithPermission, salesNotify };
