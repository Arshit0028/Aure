import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { EmailLog, CompanyProfile } from '../models/salesCrm.js';
import { timeline } from './leadTimeline.js';
import { audit } from './salesAudit.js';
import { nextNumber } from './numberSeries.js';
import { derivedSecret } from '../config/env.js';
import { whoSent, sentByLine, appendToText } from './mail/sentBy.js';

/**
 * Outbound customer email for the sales module.
 *
 * Every send is logged before the transport is touched, so a mail that fails mid-flight
 * still leaves a record explaining what happened. Tracking is a signed token: one pixel URL
 * for opens, one redirect endpoint for clicks, and the same token authorises the customer's
 * accept/reject page. That means the decision page needs no customer login.
 */

const SECRET = () => derivedSecret('sales-email-links', process.env.SALES_EMAIL_SECRET);
const BASE = () => (process.env.PUBLIC_BASE_URL || 'http://localhost:5000').replace(/\/$/, '');

export function makeToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET()).update(body).digest('base64url').slice(0, 32);
  return `${body}.${sig}`;
}

export function readToken(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', SECRET()).update(body).digest('base64url').slice(0, 32);
  /* timingSafeEqual throws on unequal lengths; a mangled link is "invalid", not a 500. */
  if (Buffer.byteLength(sig) !== Buffer.byteLength(expect)) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch { return null; }
}

/* ------------------------------------------------------------------ *
 * Transport
 * ------------------------------------------------------------------ */

let cachedTransport = null;

/**
 * Resolves a nodemailer transport from env. When SMTP is not configured the module falls
 * back to a console transport that logs the message and marks it SENT — the workflow stays
 * demonstrable on a laptop without giving the impression a real mail went out.
 */
async function getTransport() {
  if (cachedTransport) return cachedTransport;

  if (!process.env.SMTP_HOST) {
    console.warn('[sales-v2] SMTP_HOST not set — email runs in console mode, no mail is delivered.');
    cachedTransport = {
      mode: 'console',
      async sendMail(msg) {
        console.log('─'.repeat(70));
        console.log('[sales-v2] CONSOLE EMAIL');
        console.log('to      :', msg.to);
        console.log('subject :', msg.subject);
        console.log('attach  :', (msg.attachments || []).map((a) => a.filename).join(', ') || 'none');
        console.log('─'.repeat(70));
        return { messageId: `console-${Date.now()}@localhost`, response: 'logged to console' };
      }
    };
    return cachedTransport;
  }

  const { default: nodemailer } = await import('nodemailer');
  cachedTransport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_SECURE || 'false') === 'true',
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
    pool: true,
    maxConnections: 3
  });
  cachedTransport.mode = 'smtp';
  return cachedTransport;
}

/* ------------------------------------------------------------------ *
 * Body rendering
 * ------------------------------------------------------------------ */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

/**
 * The profile stores a legal name and an optional trading name. Customer-facing mail uses
 * the trading name when there is one — nobody signs an email "Acme Precision Engineering
 * Private Limited".
 */
const companyName = (profile) => profile?.tradeName || profile?.legalName || '';

/** Flattens the structured address into the one line an email footer needs. */
const addressLine = (profile) => {
  const a = profile?.address || {};
  return [a.line1, a.line2, a.city, a.state, a.pincode, a.country]
    .filter(Boolean)
    .join(', ');
};

/** Replaces {{token}} placeholders in a stored template. Unknown tokens resolve to blank. */
export function renderTemplate(text, vars) {
  return String(text || '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
    const value = key.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), vars);
    return value == null ? '' : String(value);
  });
}

/**
 * Wraps the message body in the company's letterhead colours. Quotation emails are
 * informational only: customers do not get action buttons because quotation decisions
 * are recorded by the Sales team or an administrator inside the ERP.
 */
function buildHtml({ bodyHtml, profile, decision, trackingUrl, signature, sentBy }) {
  const accent = profile?.pdfAccentColor || '#B45309';
  const buttons = '';

  return `<!doctype html><html><body style="margin:0;padding:0;background:#F1F5F9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F1F5F9;padding:24px 0">
<tr><td align="center">
<table role="presentation" width="640" cellspacing="0" cellpadding="0" style="background:#fff;border-radius:10px;overflow:hidden;box-shadow:0 1px 3px rgba(15,23,42,.12)">
  <tr><td style="background:${accent};height:5px"></td></tr>
  <tr><td style="padding:26px 32px 12px">
    ${profile?.logoUrl ? `<img src="${esc(profile.logoUrl)}" alt="${esc(companyName(profile))}" style="max-height:52px;margin-bottom:12px">` : ''}
    <div style="font-size:19px;font-weight:700;color:#0F172A">${esc(companyName(profile))}</div>
    ${profile?.tagline ? `<div style="font-size:13px;color:#64748B;margin-top:2px">${esc(profile.tagline)}</div>` : ''}
  </td></tr>
  <tr><td style="padding:8px 32px 4px;color:#1E293B;font-size:14.5px;line-height:1.62">${bodyHtml}</td></tr>
  ${buttons}
  ${signature ? `<tr><td style="padding:22px 32px 4px;color:#334155;font-size:14px;line-height:1.55">${signature}</td></tr>` : ''}
  <tr><td style="padding:22px 32px 26px;border-top:1px solid #E2E8F0;color:#64748B;font-size:11.5px;line-height:1.6">
    ${esc(addressLine(profile))}${profile?.gstin ? `<br>GSTIN: ${esc(profile.gstin)}` : ''}
    ${profile?.phone ? `<br>${esc(profile.phone)}` : ''}${profile?.email ? ` &nbsp;·&nbsp; ${esc(profile.email)}` : ''}
    ${profile?.website ? `<br><a href="${esc(profile.website)}" style="color:${accent}">${esc(profile.website)}</a>` : ''}
  </td></tr>
  ${sentBy ? `<tr><td class="erp-sent-by" style="padding:10px 32px 18px;border-top:1px solid #E2E8F0;color:#64748B;font-size:11.5px;line-height:1.5">${esc(sentBy.text)}</td></tr>` : ''}
</table>
</td></tr></table>
<img src="${trackingUrl}" width="1" height="1" alt="" style="display:block">
</body></html>`;
}

/** Rewrites every href so clicks route through the tracking redirect before going onward. */
function trackLinks(html, token) {
  return html.replace(/href="(https?:\/\/[^"]+)"/g, (match, url) => {
    if (url.includes('/api/sales/track/')) return match;
    return `href="${BASE()}/api/sales/track/${token}/click?url=${encodeURIComponent(url)}"`;
  });
}

/* ------------------------------------------------------------------ *
 * Send
 * ------------------------------------------------------------------ */

/**
 * Sends one sales document to a customer.
 *
 * `attachments` are already-materialised buffers — the caller resolves the generated PDF and
 * any annexures first, because the mail must carry the exact stored artefact rather than a
 * freshly rendered one that could differ from the approved revision.
 */
export async function sendDocumentEmail({
  entityType, entity, to, cc = [], bcc = [], subject, bodyHtml, bodyText,
  attachments = [], templateCode, decisionLinks = false, actor, replyTo, session
}) {
  const requested = (Array.isArray(to) ? to : [to]).filter(Boolean);
  if (!requested.length) throw new Error('No recipient address — add an email to the customer contact first.');
  /* Mail centre: sender (the user's own verified address, or the company mailbox
     on their behalf), verified senders only, archive BCC, validated recipients. */
  const { envelope, transportFor } = await import('./mail/mailCentre.js');
  const env = await envelope({ actor, to: requested, cc, bcc });
  const recipients = env.to;
  cc = env.cc;
  bcc = env.bcc;

  const profile = await CompanyProfile.findOne({}).lean();
  const token = makeToken({
    e: String(entity._id),
    t: entityType,
    exp: Date.now() + 1000 * 60 * 60 * 24 * 90
  });

  const log = await EmailLog.create([{
    number: await nextNumber('EmailLog'),
    entityType,
    entityId: entity._id,
    entityNumber: entity.number,
    lead: entity.lead,
    customer: entity.customer,
    to: recipients, cc, bcc, replyTo: replyTo || env.replyTo,
    fromAddress: env.fromAddress,
    fromName: env.fromName,
    subject,
    templateCode,
    attachments: attachments.map((a) => ({
      filename: a.filename, size: a.content?.length, file: a.fileId, source: a.source || 'MANUAL'
    })),
    status: 'SENDING',
    trackingToken: token,
    attempts: 1,
    sentBy: actor?._id,
    createdBy: actor?._id
  }], session ? { session } : {}).then((r) => r[0]);

  const decision = decisionLinks ? {
    acceptUrl: `${BASE()}/portal/decision/${token}?action=accept`,
    rejectUrl: `${BASE()}/portal/decision/${token}?action=reject`,
    reviseUrl: `${BASE()}/portal/decision/${token}?action=revise`
  } : null;

  /* Round 120: who pressed Send and the mail's number, at the foot of the mail — added here, after
     the sender wrote the message, so it cannot be edited out. */
  const sentBy = sentByLine({ who: await whoSent(actor), number: log.number, company: companyName(profile) });

  const html = trackLinks(
    buildHtml({
      bodyHtml,
      profile,
      decision,
      sentBy,
      trackingUrl: `${BASE()}/api/sales/track/${token}/open.gif`,
      signature: actor ? `${esc(actor.name)}${actor.designation ? `<br><span style="color:#64748B">${esc(actor.designation)}</span>` : ''}${actor.phone ? `<br><span style="color:#64748B">${esc(actor.phone)}</span>` : ''}` : profile?.emailSignature
    }),
    token
  );

  try {
    /* The sender's own Gmail when they connected it (round 119), else the server's mail transport. */
    const transport = env.mode === 'GMAIL' ? await transportFor(env) : await getTransport();
    const result = await transport.sendMail({
      from: env.from,
      to: recipients.join(', '),
      cc: cc.length ? cc.join(', ') : undefined,
      bcc: bcc.length ? bcc.join(', ') : undefined,
      replyTo: replyTo || env.replyTo,
      subject,
      text: appendToText(bodyText || String(bodyHtml).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), sentBy),
      html,
      attachments: attachments.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType }))
    });

    log.status = 'SENT';
    log.sentAt = new Date();
    log.providerMessageId = result.messageId;
    log.providerResponse = String(result.response || '').slice(0, 500);
    log.bodyHtml = html;
    await log.save();

    await timeline.email({
      lead: entity.lead, customer: entity.customer,
      action: 'SENT',
      title: `${entity.number} emailed to ${recipients[0]}${recipients.length > 1 ? ` +${recipients.length - 1}` : ''}`,
      body: subject,
      entityType, entityId: entity._id, entityNumber: entity.number,
      badge: 'SENT', actor,
      meta: { emailLog: log._id, attachments: attachments.map((a) => a.filename) }
    });
    await audit({ action: 'SEND', entityType, entityId: entity._id, entityNumber: entity.number, actor, message: `Emailed to ${recipients.join(', ')}` });

    return log;
  } catch (err) {
    log.status = 'FAILED';
    log.error = err.message;
    await log.save();

    await timeline.email({
      lead: entity.lead, customer: entity.customer, action: 'FAILED',
      title: `Email failed for ${entity.number}`, body: err.message,
      entityType, entityId: entity._id, entityNumber: entity.number, badge: 'FAILED', actor
    });
    /* Gmail problems the person can fix (reconnect, too large) keep their status so the message reaches them. */
    if (err.expose && Number(err.status) < 500) throw Object.assign(new Error(`Email could not be sent: ${err.message}`), { status: err.status, statusCode: err.status, expose: true, code: err.code });
    throw new Error(`Email could not be sent: ${err.message}`);
  }
}

/* ------------------------------------------------------------------ *
 * Tracking
 * ------------------------------------------------------------------ */

const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

export async function recordOpen(token, { ip, userAgent } = {}) {
  const payload = readToken(token);
  if (!payload) return PIXEL;
  const now = new Date();
  try {
    const log = await EmailLog.findOne({ trackingToken: token });
    if (log) {
      log.openCount += 1;
      log.lastOpenedAt = now;
      log.opens.push({ at: now, ip, userAgent });
      const isFirst = !log.firstOpenedAt;
      if (isFirst) log.firstOpenedAt = now;
      await log.save();

      if (isFirst) {
        const Model = mongoose.models[log.entityType];
        if (Model) {
          await Model.updateOne({ _id: log.entityId }, {
            $set: { firstOpenedAt: now },
            $inc: { openCount: 1 }
          });
        }
        await timeline.email({
          lead: log.lead, customer: log.customer, action: 'OPENED',
          title: `Customer opened ${log.entityNumber}`,
          body: `First open of "${log.subject}"`,
          entityType: log.entityType, entityId: log.entityId, entityNumber: log.entityNumber,
          badge: 'OPENED', isSystem: true, meta: { emailLog: log._id }
        });
      }
    }
  } catch (err) {
    console.error('[sales-v2] open tracking failed:', err.message);
  }
  return PIXEL;
}

export async function recordClick(token, url, { ip, userAgent } = {}) {
  const payload = readToken(token);
  if (!payload) return null;
  try {
    const log = await EmailLog.findOne({ trackingToken: token });
    if (log) {
      const now = new Date();
      log.clickCount += 1;
      if (!log.firstClickedAt) log.firstClickedAt = now;
      log.clicks.push({ url, at: now, ip, userAgent });
      await log.save();
    }
  } catch (err) {
    console.error('[sales-v2] click tracking failed:', err.message);
  }
  return url;
}

/** Engagement roll-up shown on the quotation detail screen. */
export async function emailHistory(entityType, entityId) {
  return EmailLog.find({ entityType, entityId })
    .sort({ createdAt: -1 })
    .select('-bodyHtml -opens.userAgent -clicks.userAgent')
    .populate('sentBy', 'name email')
    .lean();
}

export default {
  sendDocumentEmail, recordOpen, recordClick, emailHistory,
  makeToken, readToken, renderTemplate
};
