import mongoose from 'mongoose';
import { OrderInquiry } from '../models/orderInquiry.js';
import { getAutomationSettings } from './orderAutomation.js';
import { responsibleSide } from './inquiryCoordinationPolicy.js';
import { reminderPlan } from './inquirySlaPolicy.js';
import { resolveRecipients } from './notifications/recipients.js';
import { notify } from './salesNotifications.js';
const statuses = ['REQUESTED', 'SUBMITTED', 'REVISION_REQUIRED'];
const open = ['WITH_DESIGN','IN_DESIGN','CUSTOMER_REVIEW','REVISION','APPROVED'];
const designing = ['WITH_DESIGN','IN_DESIGN','REVISION'];
const roleCodes = ['ADMIN','MANAGEMENT','COORDINATOR','SALES_COORDINATOR','DESIGN_COORDINATOR'];
const eligible = (now, settings, extra = {}) => ({ ...extra, $or: [{ 'reminder.nextAt': null }, { 'reminder.nextAt': { $lte: now } }], 'reminder.count': { $not: { $gte: settings.stopAfterReminders } } });
async function tell(i, side, label, plan, key, coordinators, management) {
  // The background scanner has no HTTP tenant context: scope each recipient explicitly.
  if (!i.plant) return;
  const to = side === 'SALES' ? [i.owner] : i.design?.engineer ? [i.design.engineer] : ['design.approve'];
  const audience = await resolveRecipients({ to: [...to.filter(Boolean), ...coordinators, ...(plan.escalated ? management : [])] }, { plant: i.plant, ...(i.productLine ? { floorKeys: [i.productLine] } : { floorKeys: [] }) });
  await notify({ recipients: audience.to.map(u => u._id), type: plan.escalated ? 'INQUIRY_SLA_ESCALATED' : 'INQUIRY_SLA_REMINDER', module: 'sales', severity: plan.escalated ? 'WARNING' : 'INFO', title: i.number + ': ' + label + ' overdue', body: 'Waiting on ' + side + '. Reminder ' + plan.count + (plan.escalated ? ' (escalated to management).' : '.'), entityType: 'OrderInquiry', entityId: i._id, entityNumber: i.number, link: side === 'DESIGN' ? '/design/inquiries/' + i._id : '/sales/inquiries/' + i._id, dedupeKey: 'inquiry-sla:' + i._id + ':' + key + ':' + side + ':' + (plan.escalated ? 'escalated' : 'reminder') });
}
export async function sendInquiryReminders({ now = new Date(), limit = 200 } = {}) {
  const settings = (await getAutomationSettings()).reminders;
  if (!settings.enabled) return { sent: 0 };
  const roles = await mongoose.model('Role').find({ code: { $in: roleCodes } }).select('_id code').lean();
  const people = await mongoose.model('User').find({ isActive: { $ne: false }, deletedAt: null, roles: { $in: roles.map(r => r._id) } }).select('_id roles').lean();
  const idsOf = codes => people.filter(p => p.roles.some(id => roles.some(r => String(r._id) === String(id) && codes.includes(r.code)))).map(p => p._id);
  const coordinators = idsOf(['COORDINATOR','SALES_COORDINATOR','DESIGN_COORDINATOR']);
  const management = idsOf(['ADMIN','MANAGEMENT']);
  const latest = new Date(+now - (24 * 60 - 330) * 60000);
  const earliest = new Date(+latest - settings.ignoreOlderThanDays * 86400000);
  const due = { $gte: earliest, $lte: latest };
  const base = { deletedAt: null, plant: { $ne: null } };
  let sent = 0;
  const rows = await OrderInquiry.find({ ...base, status: { $in: open }, documentRequests: { $elemMatch: eligible(now, settings, { status: { $in: statuses }, dueDate: due }) } }).select('number plant productLine owner design.engineer documentRequests').sort({ 'documentRequests.dueDate': 1 }).limit(limit).lean();
  for (const i of rows) for (const r of i.documentRequests || []) {
    if (sent >= limit || !statuses.includes(r.status)) continue;
    const plan = reminderPlan({ dueDate: r.dueDate, reminder: r.reminder, now, settings });
    if (!plan) continue;
    const filter = { _id: i._id, status: { $in: open }, documentRequests: { $elemMatch: { _id: r._id, status: r.status, dueDate: r.dueDate, 'reminder.count': r.reminder?.count ?? null } } };
    // Raw update avoids changing the parent inquiry's commercial timestamps on every reminder.
    const claim = await OrderInquiry.collection.updateOne(filter, { $set: { 'documentRequests.$.reminder': { count: plan.count, nextAt: plan.nextAt, lastAt: now } } });
    if (!claim.modifiedCount) continue;
    await tell(i, responsibleSide(r.status), r.docType + ' request', plan, String(r._id), coordinators, management);
    sent++;
  }
  const keyExpr = { $concat: [{ $ifNull: ['$status',''] }, '|', { $toString: '$design.dueDate' }, '|', { $ifNull: [{ $toString: '$design.engineer' }, ''] }] };
  const changed = { $expr: { $ne: [{ $ifNull: ['$coordinationReminder.key', ''] }, keyExpr] } };
  const repeat = { $and: [{ 'coordinationReminder.count': { $not: { $gte: settings.stopAfterReminders } } }, { $or: [{ 'coordinationReminder.nextAt': null }, { 'coordinationReminder.nextAt': { $lte: now } }] }] };
  const designRows = await OrderInquiry.find({ ...base, status: { $in: designing }, 'design.dueDate': due, $or: [changed, repeat] }).select('number plant productLine owner status design.engineer design.dueDate coordinationReminder').sort({ 'design.dueDate': 1 }).limit(limit).lean();
  for (const i of designRows) {
    if (sent >= limit * 2) break;
    const key = i.status + '|' + new Date(i.design.dueDate).toISOString() + '|' + String(i.design.engineer || '');
    const prior = i.coordinationReminder?.key === key ? i.coordinationReminder : {};
    const plan = reminderPlan({ dueDate: i.design.dueDate, reminder: prior, now, settings });
    if (!plan) continue;
    const claim = await OrderInquiry.collection.updateOne({ _id: i._id, status: i.status, 'design.dueDate': i.design.dueDate, 'design.engineer': i.design.engineer || null, 'coordinationReminder.key': i.coordinationReminder?.key ?? null, 'coordinationReminder.count': i.coordinationReminder?.count ?? null }, { $set: { coordinationReminder: { key, count: plan.count, nextAt: plan.nextAt, lastAt: now } } });
    if (!claim.modifiedCount) continue;
    await tell(i, 'DESIGN', 'Costing / design response', plan, key, coordinators, management);
    sent++;
  }
  return { sent };
}
let timer, running = false;
export function startInquiryReminderTimer() {
  if (timer || String(process.env.INQUIRY_REMINDERS || '').toLowerCase() === 'off') return timer;
  const tick = async () => { if (running) return; running = true; try { await sendInquiryReminders(); } catch (err) { console.error('[inquiry reminders]', err.message); } finally { running = false; } };
  timer = setInterval(tick, Math.max(1, Number(process.env.INQUIRY_REMINDER_EVERY_MIN) || 15) * 60000);
  timer.unref?.();
  setTimeout(tick, 30000).unref?.();
  return timer;
}
