import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import { NationalProject as Project, NationalProjectEvent as Event } from '../../models/nationalProject.js';
import { writeNotifications } from '../../services/notificationStore.js';
import { resolveRecipients } from '../../services/notifications/recipients.js';
import { senderFor, envelope, sendAndLog, isEmail, parseAddresses } from '../../services/mail/mailCentre.js';
import { NATIONAL_NAME, NATIONAL_WEBSITE, nationalEmail } from '../../services/nationalIdentity.js';
import { recordAudit } from '../../services/audit.js';
import { badRequest, notFound } from '../../utils/errors.js';
import { logger } from '../../config/logger.js';
import { extendedPaise } from './policy.js';

const M = name => mongoose.model(name);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = paise => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(Number(paise || 0) / 100);
const nextLogNumber = async () => (await import('../../services/numberSeries.js')).nextNumber('EmailLog');

/** Optional dedicated National SMTP transport (strictly isolated to National Industries). */
function nationalSmtpConfig() {
  const host = String(process.env.NATIONAL_SMTP_HOST || '').trim();
  const user = String(process.env.NATIONAL_SMTP_USER || '').trim();
  const pass = String(process.env.NATIONAL_SMTP_PASS || '').trim();
  if (!host || !user || !pass) return null;
  const port = Number(process.env.NATIONAL_SMTP_PORT) || 587;
  const secure = process.env.NATIONAL_SMTP_SECURE === 'true' || port === 465;
  const fromAddress = String(process.env.NATIONAL_SMTP_FROM || user).trim();
  return { host, port, secure, user, pass, fromAddress };
}

/** Reports how automatic National handover emails are currently configured without changing NEMR mail settings. */
export async function nationalMailStatus(actor, plantId) {
  const smtp = nationalSmtpConfig();
  if (smtp) {
    return { ready: true, mode: 'NATIONAL_SMTP', from: smtp.fromAddress, label: `National SMTP (${smtp.fromAddress})` };
  }
  if (actor?._id) {
    try {
      const sender = await senderFor(actor, { plant: plantId });
      if (sender?.ready && sender.fromAddress && nationalEmail(sender.fromAddress)) {
        return { ready: true, mode: 'NATIONAL_GMAIL', from: sender.fromAddress, label: `Verified Gmail (${sender.fromAddress})` };
      }
    } catch { /* fall through to IN_APP_ONLY */ }
  }
  return {
    ready: false,
    mode: 'IN_APP_ONLY',
    from: null,
    label: 'In-app notifications & audit trail active (connect verified @nationalgroupinc.com Gmail or set NATIONAL_SMTP_* to auto-email)',
  };
}

/** Clean Apple-inspired HTML email template strictly branded for National Enterprises / NILS. */
export function renderNationalHandoverEmail({ kicker, title, summary, facts = [], nextStep, linkPath, actorName }) {
  const baseUrl = String(process.env.CLIENT_ORIGIN || NATIONAL_WEBSITE).replace(/\/+$/, '');
  const fullLink = linkPath ? (linkPath.startsWith('http') ? linkPath : `${baseUrl}${linkPath}`) : '';
  const factRows = facts
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => `<tr><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#64748b;font-size:12px;width:36%">${esc(k)}</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#0f172a;font-size:13px;font-weight:600">${esc(v)}</td></tr>`)
    .join('');

  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Inter',Segoe UI,Roboto,sans-serif;background:#f5f5f7;padding:24px;color:#0f172a">
  <div style="max-width:640px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:18px;overflow:hidden">
    <div style="padding:20px 24px;border-bottom:1px solid #eef0f4;background:linear-gradient(135deg,#f8fafc,#eef4ff)">
      <div style="font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#0066cc">${esc(NATIONAL_NAME)} · ${esc(kicker || 'Workflow Handover')}</div>
      <h1 style="margin:6px 0 0;font-size:20px;line-height:1.25;letter-spacing:-.02em;color:#0f172a">${esc(title)}</h1>
    </div>
    <div style="padding:20px 24px">
      <p style="margin:0 0 16px;font-size:14px;line-height:1.55;color:#334155;white-space:pre-line">${esc(summary)}</p>
      ${factRows ? `<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin:14px 0">${factRows}</table>` : ''}
      ${nextStep ? `<div style="margin:16px 0;padding:12px 14px;border-radius:12px;background:#f0f7ff;border:1px solid #cfe3ff;font-size:13px;color:#0b4a99"><strong>Next handover action:</strong> ${esc(nextStep)}</div>` : ''}
      ${fullLink ? `<p style="margin:18px 0 6px"><a href="${esc(fullLink)}" style="display:inline-block;padding:10px 18px;background:#0066cc;color:#ffffff;text-decoration:none;border-radius:999px;font-size:13px;font-weight:600">Open in National Portal</a></p>` : ''}
      <p style="margin:18px 0 0;font-size:11.5px;color:#64748b">Triggered by ${esc(actorName || 'National ERP Automation')} · ${esc(NATIONAL_NAME)} (${esc(NATIONAL_WEBSITE)})</p>
    </div>
  </div>
</div>`;
}

async function sendViaNationalTransport({ plant, actor, to, cc = [], subject, html, text, entityType, entityId, entityNumber, templateCode }) {
  const cleanTo = [...new Set((to || []).map(x => String(x || '').trim().toLowerCase()).filter(isEmail))];
  const cleanCc = [...new Set((cc || []).map(x => String(x || '').trim().toLowerCase()).filter(a => isEmail(a) && !cleanTo.includes(a)))];
  if (!cleanTo.length) return { sent: false, reason: 'NO_RECIPIENT_EMAIL' };

  const smtp = nationalSmtpConfig();
  if (smtp) {
    const EmailLog = M('EmailLog');
    const log = await EmailLog.create({
      number: await nextLogNumber(),
      entityType,
      entityId,
      entityNumber,
      plant,
      to: cleanTo,
      cc: cleanCc,
      bcc: [],
      replyTo: smtp.fromAddress,
      fromAddress: smtp.fromAddress,
      fromName: NATIONAL_NAME,
      subject,
      templateCode,
      status: 'SENDING',
      attempts: 1,
      sentBy: actor?._id,
      createdBy: actor?._id,
      attachments: [],
    });
    try {
      const transport = nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: { user: smtp.user, pass: smtp.pass },
      });
      const info = await transport.sendMail({
        from: `"${NATIONAL_NAME}" <${smtp.fromAddress}>`,
        to: cleanTo.join(', '),
        ...(cleanCc.length ? { cc: cleanCc.join(', ') } : {}),
        subject,
        html,
        text: text || String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      });
      await EmailLog.updateOne({ _id: log._id }, { $set: { status: 'SENT', sentAt: new Date(), providerMessageId: info.messageId, bodyHtml: html } });
      return { sent: true, mode: 'NATIONAL_SMTP', logNumber: log.number, recipients: cleanTo.length };
    } catch (err) {
      await EmailLog.updateOne({ _id: log._id }, { $set: { status: 'FAILED', error: String(err.message || err).slice(0, 500) } });
      return { sent: false, mode: 'NATIONAL_SMTP', reason: err.message };
    }
  }

  // Fallback to actor's verified @nationalgroupinc.com Gmail when connected.
  if (actor?._id) {
    try {
      const env = await envelope({ actor, to: cleanTo, cc: cleanCc, plant });
      const log = await sendAndLog({
        actor, env, subject, html, text, entityType, entityId, entityNumber, templateCode, plant,
      });
      return { sent: true, mode: 'NATIONAL_GMAIL', logNumber: log.number, recipients: cleanTo.length };
    } catch (err) {
      return { sent: false, mode: 'NATIONAL_GMAIL', reason: err.code || err.message };
    }
  }

  return { sent: false, reason: 'NO_TRANSPORT' };
}

/**
 * Emits a plant-scoped in-app notification + optional automatic handover email for National Projects.
 * Always best-effort: never blocks or throws into business transactions.
 */
export async function emitProjectHandover({
  plant,
  project,
  actor,
  type,
  title,
  body,
  kicker = 'Project Handover',
  nextStep = '',
  facts = [],
  severity = 'INFO',
  priority = 'NORMAL',
  toPermissions = [],
  toUsers = [],
  ccUsers = [],
  dedupeKey,
  linkPath = '',
  sendAutoEmail = true,
}) {
  try {
    const resolved = await resolveRecipients(
      { to: [...toPermissions, ...toUsers], cc: ccUsers },
      { plant, actor: actor?._id }
    );
    const allUsers = [...(resolved.to || []), ...(resolved.cc || [])];
    const seen = new Set();
    const uniqueUsers = allUsers.filter(u => u?._id && !seen.has(String(u._id)) && seen.add(String(u._id)));

    const link = linkPath || `/projects/${project._id}`;
    let emailResult = { sent: false, reason: 'SKIPPED' };
    if (sendAutoEmail && uniqueUsers.length) {
      const toEmails = (resolved.to || []).map(u => u.email).filter(isEmail);
      const ccEmails = (resolved.cc || []).map(u => u.email).filter(isEmail);
      if (toEmails.length || ccEmails.length) {
        const html = renderNationalHandoverEmail({
          kicker,
          title,
          summary: body,
          facts: [
            ['Project', `${project.number} · ${project.name}`],
            ['Client', project.clientName || '—'],
            ...facts,
          ],
          nextStep,
          linkPath: link,
          actorName: actor?.name || actor?.email,
        });
        emailResult = await sendViaNationalTransport({
          plant,
          actor,
          to: toEmails.length ? toEmails : ccEmails,
          cc: toEmails.length ? ccEmails : [],
          subject: `[${project.number}] ${title}`.slice(0, 190),
          html,
          entityType: 'NationalProject',
          entityId: project._id,
          entityNumber: project.number,
          templateCode: 'NATIONAL_AUTO_HANDOVER',
        });
      }
    }

    if (uniqueUsers.length) {
      await writeNotifications(uniqueUsers.map(u => ({
        plant,
        recipient: u._id,
        module: 'projects',
        type,
        title: String(title || '').slice(0, 200),
        body: String(body || '').slice(0, 600),
        severity,
        priority,
        entityType: 'NationalProject',
        entityId: project._id,
        entityNumber: project.number,
        link,
        emailSent: Boolean(emailResult.sent),
        ...(dedupeKey ? { dedupeKey } : {}),
        createdBy: actor?._id,
      })));
    }

    return { notified: uniqueUsers.length, email: emailResult };
  } catch (err) {
    logger.warn({ err, type, project: project?.number }, '[national-handover] emit failed');
    return { notified: 0, email: { sent: false, reason: err.message } };
  }
}

export function emitProjectHandoverAsync(opts) {
  setImmediate(() => { void emitProjectHandover(opts); });
}

/** Explicit manager-initiated project status / handover / subcontractor email. */
export async function sendProjectStatusEmail({ plant, projectId, actor, body }) {
  if (!mongoose.isValidObjectId(String(projectId))) throw badRequest('Invalid project.');
  const p = await Project.findOne({ _id: projectId, plant }).lean();
  if (!p) throw notFound('Project not found in the working plant.');
  const to = parseAddresses(body?.to, 'To');
  if (!to.length) throw badRequest('Enter at least one recipient email address.');
  const cc = body?.cc ? parseAddresses(body.cc, 'Cc') : [];
  const subject = String(body?.subject || `[${p.number}] ${p.name} — Project handover & status`).trim().slice(0, 190);
  const message = String(body?.message || '').trim().slice(0, 10000);
  if (!message) throw badRequest('Enter an email message.');

  const executed = (p.points || []).reduce((s, x) => s + extendedPaise(x.executed || 0, x.rate || 0), 0);
  const actualCost = (p.totalMaterial || 0) + (p.totalExpense || 0);
  const boqTotal = p.taxComplete && Number.isSafeInteger(p.contractTax) ? p.contractValue + p.contractTax : p.contractValue;

  const html = renderNationalHandoverEmail({
    kicker: 'Executive Project Brief',
    title: subject,
    summary: message,
    facts: [
      ['Project', `${p.number} · ${p.name}`],
      ['Client', p.clientName],
      ['Status', p.status],
      ...(Number.isSafeInteger(p.awardValue) ? [['Award / PO Value', money(p.awardValue)]] : []),
      ['BOQ Value', `${money(boqTotal)}${p.taxComplete ? ' (incl. GST)' : ' (excl. GST)'}`],
      ['Executed Value', money(executed)],
      ['Net Billed', money(p.totalBilled)],
      ['Actual Cost (Material + Expense)', money(actualCost)],
      ['Net Profit on Billed', money((p.totalBilled || 0) - actualCost)],
    ],
    nextStep: body?.nextStep ? String(body.nextStep).trim().slice(0, 300) : '',
    linkPath: `/projects/${p._id}`,
    actorName: actor?.name || actor?.email,
  });

  const result = await sendViaNationalTransport({
    plant,
    actor,
    to,
    cc,
    subject,
    html,
    entityType: 'NationalProject',
    entityId: p._id,
    entityNumber: p.number,
    templateCode: 'NATIONAL_PROJECT_BRIEF',
  });

  if (!result.sent) {
    throw Object.assign(new Error(
      result.reason === 'NATIONAL_SENDER_REQUIRED'
        ? 'Connect your verified @nationalgroupinc.com Gmail in My Profile › Gmail (or configure NATIONAL_SMTP_* on the server) before sending email.'
        : `Email could not be delivered (${result.reason || 'mail transport not configured'}).`
    ), { status: 409, expose: true });
  }

  await recordAudit({
    action: 'SEND',
    module: 'projects',
    entityType: 'NationalProject',
    entityId: p._id,
    entityNumber: p.number,
    actor,
    message: `Sent National project email (${result.logNumber}) to ${to.join(', ')}`,
  }).catch(() => {});

  return result;
}

/** Unified chronological trail of National handovers, notifications, and automated/manual emails. */
export async function getNationalTrail({ plant, projectId = null, actor, moduleFilter = '', limit = 60 }) {
  const cap = Math.max(10, Math.min(120, Number(limit) || 60));
  const plantOid = new mongoose.Types.ObjectId(String(plant));
  const projOid = projectId && mongoose.isValidObjectId(String(projectId)) ? new mongoose.Types.ObjectId(String(projectId)) : null;

  const Notification = mongoose.models.SalesNotification || mongoose.models.Notification;
  const EmailLog = mongoose.models.EmailLog;
  const AuditEvent = mongoose.models.AuditEvent;
  const Handoff = mongoose.models.Handoff;

  const emailQuery = { plant: plantOid, ...(projOid ? { entityType: 'NationalProject', entityId: projOid } : {}) };
  const notifQuery = projOid
    ? { plant: plantOid, entityType: 'NationalProject', entityId: projOid }
    : { plant: plantOid, ...(moduleFilter ? { module: moduleFilter } : {}) };
  const eventQuery = { plant: plantOid, ...(projOid ? { project: projOid } : {}) };

  const [mailStatus, emails, notifications, projectEvents, handoffs, recentAudits] = await Promise.all([
    nationalMailStatus(actor, plantOid),
    EmailLog
      ? EmailLog.find(emailQuery).sort({ createdAt: -1 }).limit(cap)
          .select('number entityType entityId entityNumber to cc subject status sentAt createdAt templateCode error fromAddress')
          .populate('sentBy', 'name email').lean()
      : [],
    Notification
      ? Notification.find(notifQuery).sort({ createdAt: -1 }).limit(cap)
          .select('module type title body severity priority entityType entityId entityNumber link isRead emailSent createdAt recipient createdBy')
          .populate('recipient', 'name email').populate('createdBy', 'name').lean()
      : [],
    Event.find(eventQuery).sort({ createdAt: -1 }).limit(cap)
      .select('project kind status description amount date createdAt createdBy decidedBy decidedAt data.target data.header data.number')
      .populate('project', 'number name').populate('createdBy', 'name').populate('decidedBy', 'name').lean(),
    !projOid && Handoff
      ? Handoff.find({ plant: plantOid }).sort({ createdAt: -1 }).limit(30)
          .select('number salesOrder salesOrderNumber target status priority requiredBy createdAt lines')
          .populate('createdBy', 'name').lean()
      : [],
    projOid && AuditEvent
      ? AuditEvent.find({ entityType: 'NationalProject', entityId: projOid }).sort({ createdAt: -1 }).limit(30)
          .select('action module message actorName createdAt').lean()
      : [],
  ]);

  const timeline = [
    ...emails.map(e => ({
      id: 'mail-' + String(e._id),
      channel: 'EMAIL',
      module: e.entityType === 'NationalProject' ? 'projects' : 'sales',
      status: e.status,
      title: e.subject,
      detail: `${e.number} · To: ${(e.to || []).join(', ')}${e.error ? ' · Error: ' + e.error : ''}`,
      entityNumber: e.entityNumber || '',
      actor: e.sentBy?.name || e.fromAddress || 'Automation',
      at: e.sentAt || e.createdAt,
      link: e.entityType === 'NationalProject' && e.entityId ? `/projects/${e.entityId}` : '',
    })),
    ...handoffs.map(h => ({
      id: 'handoff-' + String(h._id),
      channel: 'HANDOVER',
      module: h.target === 'PRODUCTION' ? 'production' : 'inventory',
      status: h.status,
      title: `${h.target === 'PRODUCTION' ? 'Production' : 'Store'} Handover ${h.number}`,
      detail: `Order ${h.salesOrderNumber || ''} · ${(h.lines || []).length} line(s) · Priority ${h.priority || 'NORMAL'}`,
      entityNumber: h.salesOrderNumber || h.number,
      actor: h.createdBy?.name || 'Sales',
      at: h.createdAt,
      link: `/sales/handoffs/${h._id}`,
    })),
    ...projectEvents.map(ev => ({
      id: 'ev-' + String(ev._id),
      channel: 'PROJECT_EVENT',
      module: 'projects',
      status: ev.status,
      title: `${String(ev.kind || '').replaceAll('_', ' ')}${ev.project?.number ? ' · ' + ev.project.number : ''}`,
      detail: ev.description || (ev.data?.target ? `Stage → ${ev.data.target}` : ev.data?.number || ev.project?.name || ''),
      entityNumber: ev.project?.number || '',
      actor: ev.decidedBy?.name || ev.createdBy?.name || 'System',
      at: ev.decidedAt || ev.createdAt,
      link: ev.project?._id ? `/projects/${ev.project._id}` : (projOid ? `/projects/${projOid}` : ''),
    })),
    ...notifications.map(n => ({
      id: 'notif-' + String(n._id),
      channel: 'NOTIFICATION',
      module: n.module || 'projects',
      status: n.isRead ? 'READ' : 'UNREAD',
      severity: n.severity,
      emailSent: Boolean(n.emailSent),
      title: n.title,
      detail: `${n.body || ''}${n.recipient?.name ? ' · To ' + n.recipient.name : ''}`,
      entityNumber: n.entityNumber || '',
      actor: n.createdBy?.name || 'Automation',
      at: n.createdAt,
      link: n.link || '',
    })),
    ...recentAudits.map(a => ({
      id: 'audit-' + String(a._id),
      channel: 'AUDIT',
      module: a.module || 'projects',
      status: a.action,
      title: a.message,
      detail: `${a.action} · ${a.actorName || 'System'}`,
      entityNumber: '',
      actor: a.actorName || 'System',
      at: a.createdAt,
      link: projOid ? `/projects/${projOid}` : '',
    })),
  ]
    .sort((a, b) => new Date(b.at || 0).getTime() - new Date(a.at || 0).getTime())
    .slice(0, cap);

  return {
    mailStatus,
    counts: {
      emails: emails.length,
      emailsSent: emails.filter(e => e.status === 'SENT').length,
      handoffs: handoffs.length,
      notifications: notifications.length,
      unreadNotifications: notifications.filter(n => !n.isRead).length,
      projectEvents: projectEvents.length,
    },
    timeline,
  };
}
