import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import {
  DEFAULT_REMINDER_DAYS,
  FinancialObligation,
  FinanceReminderLog,
  FinanceSettings,
} from '../../models/financePortal.js';
import { Plant, User } from '../../models/admin.js';
import { EmailLog } from '../../models/salesCrm.js';
import { usersWithPermission } from '../../services/notifications/recipients.js';
import { gmailSenderOf, gmailTransport } from '../../services/google/gmail.js';
import { sendAndLog, envelope } from '../../services/mail/mailCentre.js';
import {
  daysUntilDate,
  computeEffectiveStatus,
  evaluateObligationCompliance,
  getOrCreateSettings,
  parseScheduleDays,
} from './obligationsService.js';
import { appendFinanceAudit } from './auditLedger.js';

/**
 * Automated Reminder, Retry & Escalation Scheduler for the Enterprise Finance Portal.
 *
 * - Independently tracks:
 *     1. Guarantee Expiry (default 90, 60, 30, 15, 7, 3, 1 days + due today + overdue)
 *     2. Claim Expiry Deadline
 *     3. Renewal Due Date
 *     4. Contractual Obligation Milestone
 * - Prevents duplicate notifications via unique deterministic `dedupeKey` per
 *   `(plant, obligation, scheduleVersion, track, leadDays)`.
 * - Delivers strictly plant-scoped in-app notifications (`SalesNotification`),
 *   automated Gmail delivery (when a connected Finance sender is configured, with
 *   retry backoff up to 3 attempts), and 1-click manual Gmail send via `mailCentre`.
 * - Escalates unacknowledged critical reminders to escalation authority / management.
 */

const S = (v) => String(v?._id || v || '');
const OID = (v) => new mongoose.Types.ObjectId(S(v));
const SYS_OPTS = { skipPlantScope: true, skipOwnerScope: true, skipDivisionScope: true, skipShopfloorScope: true };
const DAY_MS = 86_400_000;
const RETRY_DELAYS_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000];

/** Pure: determines which configured lead-day band applies for a target date. */
export function matchReminderBand(daysRemaining, scheduleDays = DEFAULT_REMINDER_DAYS) {
  if (daysRemaining === null || daysRemaining === undefined || !Number.isFinite(daysRemaining)) return null;
  const sorted = parseScheduleDays(scheduleDays);
  if (daysRemaining < 0) return { bandDays: -1, severity: 'CRITICAL', label: `Overdue by ${Math.abs(daysRemaining)} day(s)` };
  if (daysRemaining === 0) return { bandDays: 0, severity: 'CRITICAL', label: 'Due today' };
  // Find the tightest (smallest) threshold >= daysRemaining so a 29-day remaining item triggers the 30-day band once.
  const eligible = sorted.filter((d) => d >= daysRemaining).sort((a, b) => a - b);
  if (!eligible.length) return null;
  const bandDays = eligible[0];
  const severity = bandDays <= 7 ? 'CRITICAL' : bandDays <= 30 ? 'WARNING' : 'INFO';
  return { bandDays, severity, label: `Due in ${daysRemaining} day(s) (${bandDays}-day notice)` };
}

export function buildReminderDedupeKey(obligationId, scheduleVersion, track, bandDays) {
  return `fin-rem:${S(obligationId)}:v${Number(scheduleVersion || 1)}:${track}:${bandDays}`;
}

async function resolvePlantFinanceRecipients(plantId, explicitIds = []) {
  const pid = OID(plantId);
  const financeUsers = await usersWithPermission('finance.read').catch(() => []);
  const allowedSet = new Set(financeUsers.map((u) => S(u._id)));

  const candidateIds = [...new Set([
    ...explicitIds.filter(Boolean).map(S),
    ...financeUsers.map((u) => S(u._id)),
  ])].filter((id) => allowedSet.has(id) && mongoose.isValidObjectId(id));

  if (!candidateIds.length) return [];

  const plantAssigned = await mongoose.model('UserPlantAccess').find({
    user: { $in: candidateIds.map(OID) },
    $or: [{ plants: pid }, { allPlants: true }],
  }).select('user').lean();
  const plantSet = new Set(plantAssigned.map((p) => S(p.user)));

  // Include explicit admins even if they have no UserPlantAccess row (ADMIN is unrestricted).
  const users = await User.find({ _id: { $in: candidateIds.map(OID) }, isActive: { $ne: false } })
    .select('_id name email roles')
    .populate('roles', 'code')
    .lean();

  return users.filter((u) => {
    const isAdmin = (u.roles || []).some((r) => ['ADMIN', 'MANAGEMENT'].includes(r.code));
    return isAdmin || plantSet.has(S(u._id));
  });
}

async function deliverInAppNotifications({ plantId, recipients, reminderDoc, obligation, now }) {
  const Notification = mongoose.models.SalesNotification;
  if (!Notification || !recipients.length) return { status: 'SKIPPED', notificationCount: 0 };

  let inserted = 0;
  const urgent = reminderDoc.severity === 'CRITICAL';
  for (const user of recipients) {
    const key = `${reminderDoc.dedupeKey}:${S(user._id)}`;
    const _id = new mongoose.Types.ObjectId(createHash('sha256').update(`${S(user._id)}|${key}`).digest('hex').slice(0, 24));
    try {
      const res = await Notification.collection.updateOne(
        { _id },
        {
          $setOnInsert: {
            recipient: user._id,
            plant: OID(plantId),
            module: 'finance',
            type: 'FINANCE_OBLIGATION_REMINDER',
            title: reminderDoc.title,
            body: reminderDoc.message,
            severity: reminderDoc.severity,
            priority: urgent ? 'URGENT' : (reminderDoc.severity === 'WARNING' ? 'HIGH' : 'NORMAL'),
            entityType: 'FinancialObligation',
            entityId: obligation._id,
            entityNumber: obligation.obligationNumber,
            link: `/finance-portal/obligations?id=${S(obligation._id)}`,
            dedupeKey: key,
            isRead: false,
            repeatCount: 1,
            createdAt: now,
            updatedAt: now,
            lastOccurredAt: now,
          },
        },
        { upsert: true },
      );
      inserted += res.upsertedCount || 0;
    } catch (e) {
      if (e?.code !== 11000) throw e;
    }
  }
  return { status: 'SENT', sentAt: now, notificationCount: inserted };
}

function buildReminderEmailContent(obligation, reminderDoc) {
  const subject = `[Finance Portal · ${reminderDoc.severity}] ${reminderDoc.title} — ${obligation.guaranteeNumber || obligation.obligationNumber}`;
  const text = [
    reminderDoc.title,
    '',
    reminderDoc.message,
    '',
    `Obligation Ref: ${obligation.obligationNumber}`,
    `Guarantee / Instrument: ${obligation.instrumentType} · ${obligation.guaranteeNumber || '—'}`,
    `Issuing Bank: ${obligation.issuingBank || '—'}`,
    `Beneficiary: ${obligation.beneficiary || '—'}`,
    `Customer / Linked Record: ${obligation.customerName} · ${obligation.entityType} ${obligation.entityNumber}`,
    `Amount: ${obligation.currency || 'INR'} ${obligation.amountDisplay || '—'}`,
    `Target Date (${reminderDoc.track}): ${new Date(reminderDoc.targetDate).toISOString().slice(0, 10)}`,
    '',
    'Please review and acknowledge this reminder inside the Enterprise Finance Portal.',
  ].join('\n');

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;color:#111827;line-height:1.5">
      <div style="padding:16px 20px;border-radius:12px;background:${reminderDoc.severity === 'CRITICAL' ? '#FEF2F2' : '#FFFBEB'};border:1px solid ${reminderDoc.severity === 'CRITICAL' ? '#FECACA' : '#FDE68A'}">
        <div style="font-size:12px;font-weight:600;text-transform:uppercase;color:${reminderDoc.severity === 'CRITICAL' ? '#B91C1C' : '#B45309'}">Finance Portal · ${reminderDoc.severity} Alert</div>
        <h2 style="margin:6px 0 4px;font-size:18px">${reminderDoc.title}</h2>
        <p style="margin:0;color:#374151">${reminderDoc.message}</p>
      </div>
      <table style="width:100%;border-collapse:collapse;margin-top:16px;font-size:13px">
        <tr><td style="padding:6px 0;color:#6B7280">Obligation Ref</td><td style="padding:6px 0;font-weight:600">${obligation.obligationNumber}</td></tr>
        <tr><td style="padding:6px 0;color:#6B7280">Guarantee / Type</td><td style="padding:6px 0;font-weight:600">${obligation.instrumentType} · ${obligation.guaranteeNumber || '—'}</td></tr>
        <tr><td style="padding:6px 0;color:#6B7280">Issuing Bank</td><td style="padding:6px 0">${obligation.issuingBank || '—'}</td></tr>
        <tr><td style="padding:6px 0;color:#6B7280">Beneficiary</td><td style="padding:6px 0">${obligation.beneficiary || '—'}</td></tr>
        <tr><td style="padding:6px 0;color:#6B7280">Customer / Order</td><td style="padding:6px 0">${obligation.customerName} · ${obligation.entityNumber}</td></tr>
        <tr><td style="padding:6px 0;color:#6B7280">Amount</td><td style="padding:6px 0;font-weight:600">${obligation.currency || 'INR'} ${obligation.amountDisplay || '—'}</td></tr>
        <tr><td style="padding:6px 0;color:#6B7280">Target Date</td><td style="padding:6px 0;font-weight:600">${new Date(reminderDoc.targetDate).toISOString().slice(0, 10)} (${reminderDoc.track})</td></tr>
      </table>
    </div>
  `;
  return { subject, text, html };
}

/**
 * Attempts automated background email dispatch through the plant's configured
 * connected Finance Gmail sender (with automatic retry tracking on failure).
 */
async function attemptAutomatedEmail({ plantId, settings, recipients, obligation, reminderDoc, now }) {
  const toEmails = [...new Set(recipients.map((u) => u.email).filter((e) => e && /@/.test(e) && !/\.invalid$/i.test(e)))];
  if (!toEmails.length) {
    return { status: 'SKIPPED', attempts: 0, maxRetries: 3, lastError: 'No deliverable recipient emails' };
  }

  const senderUserId = settings?.emailSenderUser || obligation.responsibleUser || null;
  if (!senderUserId) {
    return { status: 'PENDING_SENDER', attempts: 0, maxRetries: 3, lastError: 'Configure a connected Finance Gmail sender in Finance Settings or send manually' };
  }

  const senderUser = await User.findById(senderUserId).select('_id email isActive').lean();
  const gmailSender = senderUser?.isActive !== false ? await gmailSenderOf(senderUser._id, senderUser.email) : null;
  if (!gmailSender) {
    return { status: 'PENDING_SENDER', attempts: 0, maxRetries: 3, lastError: 'Configured sender does not have an active connected Gmail account' };
  }

  const attempts = (reminderDoc.channels?.email?.attempts || 0) + 1;
  const maxRetries = reminderDoc.channels?.email?.maxRetries || 3;
  const { subject, text, html } = buildReminderEmailContent(obligation, reminderDoc);

  try {
    const transport = gmailTransport(senderUser._id);
    const sent = await transport.sendMail({
      from: gmailSender.email,
      to: toEmails.join(', '),
      subject,
      text,
      html,
    });
    const log = await EmailLog.create({
      plant: OID(plantId),
      number: `FIN-MAIL-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      to: toEmails,
      subject,
      templateCode: 'FINANCE_OBLIGATION_REMINDER',
      entityType: 'FinancialObligation',
      entityId: obligation._id,
      entityNumber: obligation.obligationNumber,
      status: 'SENT',
      sentAt: now,
      providerMessageId: sent?.messageId || null,
      createdBy: senderUser._id,
    }).catch(() => null);

    return {
      status: 'SENT',
      sentAt: now,
      attempts,
      maxRetries,
      nextRetryAt: null,
      lastError: null,
      emailLogId: log?._id || null,
      senderEmail: gmailSender.email,
    };
  } catch (err) {
    const retryDelay = RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
    const willRetry = attempts < maxRetries;
    return {
      status: willRetry ? 'RETRYING' : 'FAILED',
      attempts,
      maxRetries,
      nextRetryAt: willRetry ? new Date(now.getTime() + retryDelay) : null,
      lastError: String(err?.message || 'Email delivery failed').slice(0, 300),
      senderEmail: gmailSender.email,
    };
  }
}

/**
 * Evaluates all verified open financial obligations across one or all plants,
 * generates deduplicated reminders, retries failed emails, and escalates
 * unresolved critical alerts.
 */
export async function scanFinanceReminders({ plantId = null, now = new Date() } = {}) {
  const plants = plantId
    ? [{ _id: OID(plantId) }]
    : await Plant.find({ isActive: { $ne: false } }).select('_id').lean();

  const summary = {
    scannedAt: now.toISOString(),
    plantsScanned: plants.length,
    obligationsEvaluated: 0,
    remindersCreated: 0,
    emailsSent: 0,
    emailsRetried: 0,
    escalationsTriggered: 0,
  };

  for (const p of plants) {
    const pid = OID(p._id);
    const settings = await getOrCreateSettings(pid);
    const obligations = await FinancialObligation.find({
      plant: pid,
      archivedAt: null,
      verificationStatus: { $in: ['VERIFIED', 'PENDING_AMENDMENT'] },
      isAuthoritative: true,
      status: { $nin: ['RELEASED', 'INVOKED'] },
    }).setOptions(SYS_OPTS);

    for (const ob of obligations) {
      summary.obligationsEvaluated += 1;

      // Refresh status & compliance flags deterministically on every scan.
      const nextStatus = computeEffectiveStatus(ob, now, settings.expiringSoonDays);
      const nextFlags = evaluateObligationCompliance(ob, now);
      if (ob.status !== nextStatus || JSON.stringify((ob.complianceFlags || []).map((f) => f.code).sort()) !== JSON.stringify(nextFlags.map((f) => f.code).sort())) {
        ob.status = nextStatus;
        ob.complianceFlags = nextFlags;
        ob.lastComplianceCheckAt = now;
        await ob.save();
      }

      const tracks = [
        { track: 'EXPIRY', label: 'Guarantee Expiry', date: ob.expiryDate, schedule: ob.reminderScheduleDays?.length ? ob.reminderScheduleDays : settings.defaultReminderDays },
        { track: 'CLAIM_EXPIRY', label: 'Claim Expiry Deadline', date: ob.claimExpiryDate, schedule: settings.claimReminderDays },
        { track: 'RENEWAL', label: 'Renewal Deadline', date: ob.renewalDueDate, schedule: settings.renewalReminderDays },
        { track: 'CONTRACT_OBLIGATION', label: 'Contractual Obligation', date: ob.contractualDeadline, schedule: settings.contractReminderDays },
      ];

      const explicitUserIds = [
        ob.responsibleUser,
        ob.escalationAuthority,
        ...(ob.additionalRecipients || []),
        ...(settings.defaultEscalationUsers || []),
      ].filter(Boolean);

      for (const item of tracks) {
        if (!item.date) continue;
        const days = daysUntilDate(item.date, now);
        const match = matchReminderBand(days, item.schedule);
        if (!match) continue;

        const dedupeKey = buildReminderDedupeKey(ob._id, ob.scheduleVersion || 1, item.track, match.bandDays);
        const exists = await FinanceReminderLog.exists({ plant: pid, dedupeKey }).setOptions(SYS_OPTS);
        if (exists) continue;

        const recipients = await resolvePlantFinanceRecipients(pid, explicitUserIds);
        const title = `${ob.instrumentType} ${item.label}: ${match.label}`;
        const message = `${ob.guaranteeNumber || ob.obligationNumber} (${ob.issuingBank || 'Bank'} · ${ob.currency || 'INR'} ${ob.amountDisplay || '0.00'}) for ${ob.customerName} (${ob.entityNumber}) — ${item.label} on ${new Date(item.date).toISOString().slice(0, 10)}.`;

        const draftLog = {
          plant: pid,
          obligation: ob._id,
          obligationNumber: ob.obligationNumber,
          guaranteeNumber: ob.guaranteeNumber,
          entityNumber: ob.entityNumber,
          customerName: ob.customerName,
          scheduleVersion: ob.scheduleVersion || 1,
          track: item.track,
          leadDays: match.bandDays,
          targetDate: new Date(item.date),
          dedupeKey,
          severity: match.severity,
          title,
          message,
          recipients: recipients.map((u) => u._id),
          recipientEmails: recipients.map((u) => u.email).filter(Boolean),
          channels: {
            inApp: { status: 'SKIPPED', notificationCount: 0 },
            email: { status: 'SKIPPED', attempts: 0, maxRetries: 3 },
          },
        };

        let created;
        try {
          created = await FinanceReminderLog.create(draftLog);
        } catch (err) {
          if (err?.code === 11000) continue; // Atomic duplicate prevention
          throw err;
        }
        summary.remindersCreated += 1;

        const inAppRes = await deliverInAppNotifications({ plantId: pid, recipients, reminderDoc: created, obligation: ob, now });
        const emailRes = await attemptAutomatedEmail({ plantId: pid, settings, recipients, obligation: ob, reminderDoc: created, now });
        if (emailRes.status === 'SENT') summary.emailsSent += 1;

        await FinanceReminderLog.updateOne(
          { _id: created._id },
          { $set: { 'channels.inApp': inAppRes, 'channels.email': emailRes } },
          SYS_OPTS,
        );
      }
    }

    // Retry failed/retrying reminder emails whose backoff window elapsed.
    const retryables = await FinanceReminderLog.find({
      plant: pid,
      supersededAt: null,
      acknowledgedAt: null,
      'channels.email.status': 'RETRYING',
      'channels.email.nextRetryAt': { $lte: now },
    }).setOptions(SYS_OPTS).limit(25);

    for (const rem of retryables) {
      const ob = await FinancialObligation.findById(rem.obligation).setOptions(SYS_OPTS).lean();
      if (!ob || ['RELEASED', 'INVOKED'].includes(ob.status)) continue;
      const recipients = await User.find({ _id: { $in: rem.recipients || [] }, isActive: { $ne: false } }).select('_id name email').lean();
      const emailRes = await attemptAutomatedEmail({ plantId: pid, settings, recipients, obligation: ob, reminderDoc: rem, now });
      await FinanceReminderLog.updateOne({ _id: rem._id }, { $set: { 'channels.email': emailRes } }, SYS_OPTS);
      summary.emailsRetried += 1;
      if (emailRes.status === 'SENT') summary.emailsSent += 1;
    }

    // Escalate unresolved critical reminders older than escalationAfterDays.
    const cutoff = new Date(now.getTime() - (settings.escalationAfterDays || 3) * DAY_MS);
    const unackCritical = await FinanceReminderLog.find({
      plant: pid,
      supersededAt: null,
      acknowledgedAt: null,
      escalatedAt: null,
      severity: 'CRITICAL',
      leadDays: { $lte: settings.escalationThresholdDays || 15 },
      createdAt: { $lte: cutoff },
    }).setOptions(SYS_OPTS).limit(30);

    for (const rem of unackCritical) {
      const ob = await FinancialObligation.findById(rem.obligation).setOptions(SYS_OPTS).lean();
      if (!ob || ['RELEASED', 'INVOKED'].includes(ob.status) || ob.archivedAt) continue;
      const escalationTargets = await resolvePlantFinanceRecipients(pid, [
        ob.escalationAuthority,
        ...(settings.defaultEscalationUsers || []),
      ].filter(Boolean));
      if (!escalationTargets.length) continue;

      const reason = `Unacknowledged critical ${rem.track} reminder after ${settings.escalationAfterDays || 3} day(s)`;
      const escDoc = {
        ...rem.toObject(),
        dedupeKey: `${rem.dedupeKey}:ESCALATED`,
        severity: 'CRITICAL',
        title: `ESCALATION: ${rem.title}`,
        message: `${reason}. ${rem.message}`,
      };
      await deliverInAppNotifications({ plantId: pid, recipients: escalationTargets, reminderDoc: escDoc, obligation: ob, now });

      await FinanceReminderLog.updateOne(
        { _id: rem._id },
        {
          $set: {
            escalatedAt: now,
            escalatedTo: escalationTargets.map((u) => u._id),
            escalatedToNames: escalationTargets.map((u) => u.name),
            escalationReason: reason,
          },
        },
        SYS_OPTS,
      );
      await appendFinanceAudit({
        plant: pid,
        action: 'ESCALATE',
        entityType: 'FinanceReminderLog',
        entityId: rem._id,
        entityNumber: ob.obligationNumber,
        after: { escalatedTo: escalationTargets.map((u) => u.email), track: rem.track, leadDays: rem.leadDays },
        reason,
      });
      summary.escalationsTriggered += 1;
    }
  }

  return summary;
}

/** Acknowledges a reminder so it stops escalating and records audit proof. */
export async function acknowledgeReminder({ plantId, reminderId, note = '', actor, ip = null, requestId = null }) {
  const pid = OID(plantId);
  const rem = await FinanceReminderLog.findOne({ _id: OID(reminderId), plant: pid }).setOptions(SYS_OPTS);
  if (!rem) throw Object.assign(new Error('Reminder log not found.'), { status: 404, statusCode: 404, expose: true });
  rem.acknowledgedAt = new Date();
  rem.acknowledgedBy = actor._id;
  rem.acknowledgedByName = actor.name;
  rem.acknowledgementNote = String(note || 'Acknowledged').slice(0, 500);
  await rem.save();
  await appendFinanceAudit({
    plant: pid,
    action: 'ACKNOWLEDGE_REMINDER',
    entityType: 'FinanceReminderLog',
    entityId: rem._id,
    entityNumber: rem.obligationNumber,
    actor,
    ip,
    requestId,
    after: { acknowledgedAt: rem.acknowledgedAt, note: rem.acknowledgementNote },
    reason: rem.acknowledgementNote,
  });
  return rem.toObject();
}

/** Manual 1-click Send Email through the signed-in Finance officer's connected Gmail (Round 121 compliant). */
export async function sendReminderEmailNow({ plantId, reminderId, toOverride = null, actor, ip = null, requestId = null }) {
  const pid = OID(plantId);
  const rem = await FinanceReminderLog.findOne({ _id: OID(reminderId), plant: pid }).setOptions(SYS_OPTS);
  if (!rem) throw Object.assign(new Error('Reminder log not found.'), { status: 404, statusCode: 404, expose: true });
  const ob = await FinancialObligation.findOne({ _id: rem.obligation, plant: pid }).setOptions(SYS_OPTS).lean();
  if (!ob) throw Object.assign(new Error('Linked financial obligation not found.'), { status: 404, statusCode: 404, expose: true });

  const recipients = Array.isArray(toOverride) && toOverride.length
    ? toOverride
    : (rem.recipientEmails || []).filter((e) => e && /@/.test(e) && !/\.invalid$/i.test(e));
  if (!recipients.length) {
    throw Object.assign(new Error('Provide at least one valid recipient email address.'), { status: 400, statusCode: 400, expose: true });
  }

  const { subject, text, html } = buildReminderEmailContent(ob, rem);
  const env = await envelope({ actor, to: recipients, plant: pid });
  const result = await sendAndLog({
    actor,
    env,
    subject,
    html,
    text,
    entityType: 'FinancialObligation',
    entityId: ob._id,
    entityNumber: ob.obligationNumber,
    templateCode: 'FINANCE_OBLIGATION_REMINDER',
    plant: pid,
  });

  const now = new Date();
  rem.channels = rem.channels || {};
  rem.channels.email = {
    status: 'SENT',
    sentAt: now,
    attempts: (rem.channels?.email?.attempts || 0) + 1,
    maxRetries: rem.channels?.email?.maxRetries || 3,
    nextRetryAt: null,
    lastError: null,
    emailLogId: result?.log?._id || null,
    senderEmail: env.from,
  };
  await rem.save();

  await appendFinanceAudit({
    plant: pid,
    action: 'SEND',
    entityType: 'FinanceReminderLog',
    entityId: rem._id,
    entityNumber: ob.obligationNumber,
    actor,
    ip,
    requestId,
    after: { to: recipients, sender: env.from, status: 'SENT' },
    reason: `Dispatched Finance reminder email for ${rem.track}`,
  });

  return rem.toObject();
}

let timer = null;
let initTimer = null;
let running = false;

export function startFinanceReminderTimer() {
  if (timer || process.env.FINANCE_REMINDERS === 'off' || process.env.NODE_ENV === 'test') return timer;
  const everyMin = Math.max(5, Math.min(180, Number(process.env.FINANCE_REMINDER_EVERY_MIN) || 30));
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await scanFinanceReminders();
    } catch (err) {
      console.error('[finance reminders]', err?.message || err);
    } finally {
      running = false;
    }
  };
  timer = setInterval(tick, everyMin * 60_000);
  timer.unref();
  initTimer = setTimeout(tick, 45_000);
  initTimer.unref();
  return timer;
}

export function stopFinanceReminderTimer() {
  if (timer) { clearInterval(timer); timer = null; }
  if (initTimer) { clearTimeout(initTimer); initTimer = null; }
}

export default {
  matchReminderBand,
  buildReminderDedupeKey,
  scanFinanceReminders,
  acknowledgeReminder,
  sendReminderEmailNow,
  startFinanceReminderTimer,
  stopFinanceReminderTimer,
};
