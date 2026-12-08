import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { MailSetting, EmailOtp } from '../../models/mail.js';
import { recordAudit } from '../audit.js';
import { derivedSecret } from '../../config/env.js';
import { gmailSenderOf, gmailTransport } from '../google/gmail.js';
import googleOauth from '../google/oauth.js';
import { whoSent, sentByLine, appendToHtml, appendToText } from './sentBy.js';

/**
 * Mail centre — one set of rules for every mail the ERP sends.
 *
 *   Sender      sendAs USER: from the signed-in user's own address, if it is
 *               verified and in an allowed domain (needs a relay that may send
 *               as any address of the domain — Google Workspace SMTP relay).
 *               Otherwise — or with sendAs COMPANY — from the company mailbox
 *               as "Riya Sharma via NEMR", replies going to the user.
 *   Verified    an address is verified by a one-time code mailed to it. With
 *               requireVerifiedSender, nobody sends documents until verified —
 *               a made-up or mistyped address cannot be used.
 *   Archive     alwaysBcc is added to every document mail (never to codes).
 *   History     every mail — document, purchase order, code — is in EmailLog
 *               with sender, recipients, cc, bcc, subject, attachments, status.
 */

const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const bad = (m, c = 'BAD_REQUEST') => E(400, m, c);
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));
const audit = (e) => recordAudit({ module: 'admin', ...e }).catch(() => {});
const MAX_RECIPIENTS = 50;
const OTP_MINUTES = 10;
const OTP_ATTEMPTS = 5;
const OTP_COOLDOWN_S = 60;
const OTP_PER_HOUR = 5;

/* ------------------------------------------------------------------------ *
 * Addresses (pure — tested)
 * ------------------------------------------------------------------------ */

const EMAIL_RX = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export const isEmail = (s) => EMAIL_RX.test(String(s || '').trim()) && String(s).length <= 254 && !/\.invalid$/i.test(String(s).trim()); // *.invalid: a login with no e-mail

/** "a@x.com; b@y.com" or ["a@x.com"] → ["a@x.com", "b@y.com"]; any invalid one is named. */
export function parseAddresses(input, label = 'Address') {
  const list = (Array.isArray(input) ? input : String(input || '').split(/[,;\s]+/)).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean);
  const badOnes = list.filter((s) => !isEmail(s));
  if (badOnes.length) throw bad(`${label}: "${badOnes.join('", "')}" ${badOnes.length === 1 ? 'is not an e-mail address' : 'are not e-mail addresses'}.`, 'BAD_ADDRESS');
  return [...new Set(list)];
}

/** To beats Cc beats Bcc; the archive BCC is added unless already a recipient. */
export function mergeRecipients({ to = [], cc = [], bcc = [], alwaysBcc = [] }) {
  const T = parseAddresses(to, 'To');
  if (!T.length) throw bad('Add at least one recipient.', 'NO_RECIPIENT');
  const C = parseAddresses(cc, 'Cc').filter((a) => !T.includes(a));
  const B = [...new Set([...parseAddresses(bcc, 'Bcc'), ...parseAddresses(alwaysBcc, 'Archive BCC')])].filter((a) => !T.includes(a) && !C.includes(a));
  if (T.length + C.length + B.length > MAX_RECIPIENTS) throw bad(`At most ${MAX_RECIPIENTS} recipients per mail.`, 'TOO_MANY');
  return { to: T, cc: C, bcc: B };
}

/** Who the mail is from, given the rules. Pure. */
export function resolveSender({ user, verified, settings, companyAddress, companyName }) {
  const domain = String(user?.email || '').split('@')[1]?.toLowerCase();
  const allowed = (settings?.senderDomains || []).map((d) => d.toLowerCase());
  const label = companyName || 'ERP';
  if (settings?.sendAs === 'USER' && verified && domain && allowed.includes(domain)) {
    return { mode: 'AS_USER', fromName: user.name, fromAddress: user.email, replyTo: user.email };
  }
  return {
    mode: 'ON_BEHALF',
    fromName: user?.name ? `${user.name} via ${label}` : label,
    fromAddress: companyAddress,
    replyTo: verified ? user.email : undefined,
    why: settings?.sendAs === 'USER' ? (!verified ? 'NOT_VERIFIED' : 'DOMAIN_NOT_ALLOWED') : 'COMPANY_MAILBOX',
  };
}
export const formatFrom = ({ fromName, fromAddress }) => `"${String(fromName || '').replace(/["\\\r\n]/g, '')}" <${fromAddress}>`;

/* ------------------------------------------------------------------------ *
 * Settings and sender
 * ------------------------------------------------------------------------ */

const companyAddress = () => process.env.SMTP_FROM || process.env.SMTP_USER || 'no-reply@localhost';

export async function getSettings() {
  const s = await MailSetting.findOne({ key: 'default' }).lean();
  const domain = companyAddress().split('@')[1];
  return {
    sendAs: s?.sendAs || 'COMPANY',
    senderDomains: s?.senderDomains?.length ? s.senderDomains : (domain && domain !== 'localhost' ? [domain] : []),
    alwaysBcc: s?.alwaysBcc || [],
    requireVerifiedSender: s?.requireVerifiedSender ?? true,
    companyName: s?.companyName || process.env.MAIL_COMPANY_NAME || '',
    smtp: { configured: Boolean(process.env.SMTP_HOST), host: process.env.SMTP_HOST || null, from: companyAddress() },
  };
}

export async function saveSettings(body = {}, actor) {
  const $set = { updatedBy: actor?._id };
  if (body.sendAs !== undefined) { if (!['USER', 'COMPANY'].includes(body.sendAs)) throw bad('sendAs is USER or COMPANY.'); $set.sendAs = body.sendAs; }
  if (body.senderDomains !== undefined) {
    const d = (Array.isArray(body.senderDomains) ? body.senderDomains : String(body.senderDomains).split(/[,;\s]+/)).map((x) => x.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
    if (d.some((x) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(x))) throw bad('Sender domains look like nemr.in.');
    $set.senderDomains = [...new Set(d)];
  }
  if (body.alwaysBcc !== undefined) $set.alwaysBcc = parseAddresses(body.alwaysBcc, 'Archive BCC');
  if (body.requireVerifiedSender !== undefined) $set.requireVerifiedSender = Boolean(body.requireVerifiedSender);
  if (body.companyName !== undefined) $set.companyName = String(body.companyName || '').slice(0, 120);
  await MailSetting.updateOne({ key: 'default' }, { $set, $setOnInsert: { key: 'default' } }, { upsert: true });
  await audit({ action: 'UPDATE', entityType: 'MailSetting', actor, message: `Mail settings: ${Object.keys($set).filter((k) => k !== 'updatedBy').map((k) => `${k}=${JSON.stringify($set[k])}`).join('; ')}` });
  return getSettings();
}

/** A user's verification, read straight from the collection (no schema change needed). */
export async function verificationOf(userId) {
  const u = await M('User').collection.findOne({ _id: new mongoose.Types.ObjectId(S(userId)) }, { projection: { name: 1, email: 1, emailVerifiedAt: 1, emailVerifiedFor: 1 } });
  if (!u) return null;
  const verified = Boolean(u.emailVerifiedAt && u.emailVerifiedFor && String(u.emailVerifiedFor).toLowerCase() === String(u.email || '').toLowerCase());
  return { _id: u._id, name: u.name, email: u.email, verified, verifiedAt: verified ? u.emailVerifiedAt : null };
}

export async function senderFor(actor) {
  const [v, settings] = await Promise.all([verificationOf(actor?._id), getSettings()]);
  const g = googleOauth.config();
  const gmail = await gmailSenderOf(actor?._id, v?.email || actor?.email).catch(() => null);
  const google = { available: g.enabled && g.gmailSend, connected: Boolean(gmail) };
  /* Connected Gmail (round 119): the mail leaves from the person's own mailbox. Google has
     confirmed the address, so it counts as verified. */
  if (gmail) {
    const name = v?.name || actor?.name || '';
    return { mode: 'GMAIL', fromName: name, fromAddress: gmail.email, replyTo: gmail.email, verified: true, email: gmail.email, requireVerifiedSender: settings.requireVerifiedSender, alwaysBcc: settings.alwaysBcc, smtpConfigured: true, google };
  }
  const sender = resolveSender({ user: v || actor, verified: Boolean(v?.verified), settings, companyAddress: companyAddress(), companyName: settings.companyName });
  return { ...sender, verified: Boolean(v?.verified), email: v?.email || actor?.email, requireVerifiedSender: settings.requireVerifiedSender, alwaysBcc: settings.alwaysBcc, smtpConfigured: settings.smtp.configured, google };
}

/** The transport for this envelope: the sender's own Gmail, or the server's SMTP (console without one). */
export const transportFor = (env) => (env?.mode === 'GMAIL' && env.userId ? gmailTransport(env.userId) : getTransport());

/** Everything a document mail needs: from, reply-to and the final recipient lists. Refuses unverified senders. */
export async function envelope({ actor, to, cc, bcc }) {
  if (!actor?._id) {
    /* System mail (no signed-in sender): the company mailbox, no verification needed. */
    const settings = await getSettings();
    const r = mergeRecipients({ to, cc, bcc, alwaysBcc: settings.alwaysBcc });
    const fromName = settings.companyName || 'ERP';
    return { ...r, from: formatFrom({ fromName, fromAddress: companyAddress() }), fromName, fromAddress: companyAddress(), replyTo: undefined, mode: 'SYSTEM' };
  }
  const s = await senderFor(actor);
  if (s.requireVerifiedSender && !s.verified) {
    throw E(403, `Verify your e-mail address (${s.email}) before sending mail from the ERP — a code will be sent to it.`, 'EMAIL_NOT_VERIFIED');
  }
  const r = mergeRecipients({ to, cc, bcc, alwaysBcc: s.alwaysBcc });
  return { ...r, from: formatFrom(s), fromName: s.fromName, fromAddress: s.fromAddress, replyTo: s.replyTo, mode: s.mode, ...(s.mode === 'GMAIL' ? { userId: actor._id } : {}) };
}

/* ------------------------------------------------------------------------ *
 * Transport (same SMTP_* settings as the sales mailer)
 * ------------------------------------------------------------------------ */

let transport = null;
export async function getTransport() {
  if (transport) return transport;
  if (!process.env.SMTP_HOST) {
    transport = { mode: 'console', async sendMail(m) { console.log(`[mail] CONSOLE (SMTP_HOST not set) to=${m.to} cc=${m.cc || ''} bcc=${m.bcc || ''} subject=${m.subject}`); return { messageId: `console-${Date.now()}@localhost`, response: 'logged to console' }; } };
    return transport;
  }
  const { default: nodemailer } = await import('nodemailer');
  transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587), secure: String(process.env.SMTP_SECURE || 'false') === 'true',
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
    pool: true, maxConnections: 3, requireTLS: String(process.env.SMTP_SECURE || 'false') !== 'true',
  });
  transport.mode = 'smtp';
  return transport;
}

/* ------------------------------------------------------------------------ *
 * Sending + history
 * ------------------------------------------------------------------------ */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nextLogNumber = async () => (await import('../numberSeries.js')).nextNumber('EmailLog');

/**
 * Sends one mail and records it. `storeBody: false` keeps the body out of the
 * history (verification codes). Errors are recorded and re-thrown.
 */
export async function sendAndLog({ actor, env, subject, html, text, attachments = [], entityType, entityId, entityNumber, templateCode, storeBody = true, plant }) {
  const EmailLog = M('EmailLog');
  const log = await EmailLog.create({
    number: await nextLogNumber(), entityType, entityId, entityNumber, plant,
    to: env.to, cc: env.cc, bcc: env.bcc, replyTo: env.replyTo, fromAddress: env.fromAddress, fromName: env.fromName,
    subject, templateCode, status: 'SENDING', attempts: 1, sentBy: actor?._id, createdBy: actor?._id,
    attachments: attachments.map((a) => ({ filename: a.filename, size: a.content?.length, source: a.source || 'GENERATED_PDF' })),
  });
  /* Round 120: who pressed Send and this mail's number, at the foot of the mail. Added after the
     sender wrote the message, so it cannot be edited out; stored with the body below. */
  try {
    const [who, settings] = await Promise.all([whoSent(actor), getSettings()]);
    const line = sentByLine({ who, number: log.number, company: settings.companyName });
    html = appendToHtml(html, line);
    text = text ? appendToText(text, line) : String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const t = await transportFor(env);
    const r = await t.sendMail({
      from: env.from, to: env.to.join(', '), cc: env.cc.length ? env.cc.join(', ') : undefined, bcc: env.bcc.length ? env.bcc.join(', ') : undefined,
      replyTo: env.replyTo, subject, html, text,
      attachments: attachments.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType })),
    });
    await EmailLog.updateOne({ _id: log._id }, { $set: { status: 'SENT', sentAt: new Date(), providerMessageId: r.messageId, providerResponse: String(r.response || '').slice(0, 500), ...(storeBody ? { bodyHtml: html } : {}) } });
    return { ...log.toObject(), status: 'SENT', providerMessageId: r.messageId, transport: t.mode };
  } catch (err) {
    await EmailLog.updateOne({ _id: log._id }, { $set: { status: 'FAILED', error: String(err.message).slice(0, 500) } });
    if (/^GMAIL_(RECONNECT|NOT_CONNECTED)$|^TOO_LARGE$/.test(err.code || '')) throw err; // says what to do
    throw E(502, `The mail could not be sent: ${err.message}`, 'SEND_FAILED');
  }
}

export async function history({ q, status, entityType, from, to, mine, page = 1, limit = 50 } = {}, actor, { all = false } = {}) {
  const f = {};
  if (!all || mine === '1') f.sentBy = actor?._id;
  if (status) f.status = status;
  if (entityType) f.entityType = entityType;
  if (from || to) f.createdAt = { ...(from ? { $gte: new Date(`${from}T00:00:00+05:30`) } : {}), ...(to ? { $lte: new Date(`${to}T23:59:59.999+05:30`) } : {}) };
  if (q) { const rx = new RegExp(String(q).slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); f.$or = [{ subject: rx }, { to: rx }, { cc: rx }, { entityNumber: rx }, { number: rx }]; }
  const lim = Math.min(Number(limit) || 50, 200); const skip = (Math.max(1, Number(page) || 1) - 1) * lim;
  const [rows, total] = await Promise.all([
    M('EmailLog').find(f).sort({ createdAt: -1 }).skip(skip).limit(lim).select('-bodyHtml -trackingToken').populate('sentBy', 'name email').lean(),
    M('EmailLog').countDocuments(f),
  ]);
  return { rows, total, page: Number(page) || 1, limit: lim };
}

export async function historyItem(id, actor, { all = false } = {}) {
  if (!isId(id)) throw E(404, 'Not found.', 'NOT_FOUND');
  const log = await M('EmailLog').findById(id).select('-trackingToken').populate('sentBy', 'name email').lean();
  if (!log || (!all && S(log.sentBy) !== S(actor?._id))) throw E(404, 'Not found.', 'NOT_FOUND');
  return log;
}

/* ------------------------------------------------------------------------ *
 * One-time codes
 * ------------------------------------------------------------------------ */

const pepper = () => derivedSecret('email-otp', process.env.OTP_SECRET);
export const hashCode = (code, userId) => crypto.createHmac('sha256', pepper()).update(`${S(userId)}:${code}`).digest('hex');

export async function sendVerificationCode({ userId, actor }) {
  const v = await verificationOf(userId);
  if (!v) throw E(404, 'User not found.', 'NOT_FOUND');
  if (!isEmail(v.email)) throw bad(`"${v.email}" is not a deliverable e-mail address. Correct the user's e-mail first.`);
  if (v.verified) return { alreadyVerified: true, email: v.email };
  const since = new Date(Date.now() - 3600e3);
  const recent = await EmailOtp.find({ user: v._id, createdAt: { $gte: since } }).sort({ createdAt: -1 }).select('createdAt').lean();
  if (recent[0] && Date.now() - recent[0].createdAt < OTP_COOLDOWN_S * 1000) throw E(429, `A code was sent less than a minute ago. Wait ${Math.ceil((OTP_COOLDOWN_S * 1000 - (Date.now() - recent[0].createdAt)) / 1000)} s.`, 'COOLDOWN');
  if (recent.length >= OTP_PER_HOUR) throw E(429, 'Too many codes in the last hour. Try again later.', 'RATE_LIMIT');

  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  await EmailOtp.updateMany({ user: v._id, consumedAt: null }, { $set: { consumedAt: new Date() } }); // older codes stop working
  await EmailOtp.create({ user: v._id, email: v.email, codeHash: hashCode(code, v._id), expiresAt: new Date(Date.now() + OTP_MINUTES * 60e3), requestedBy: actor?._id });
  const settings = await getSettings();
  const company = settings.companyName || 'the ERP';
  const html = `<div style="font-family:Inter,Arial,sans-serif;font-size:14px;color:#0f172a">
    <p>Hello ${esc(v.name || '')},</p>
    <p>Your verification code for <strong>${esc(company)}</strong> is:</p>
    <p style="font-size:28px;letter-spacing:6px;font-weight:700;font-family:'IBM Plex Mono',monospace">${code}</p>
    <p>It expires in ${OTP_MINUTES} minutes. If you did not expect this, ignore this mail — nothing changes until the code is entered.</p></div>`;
  /* From the company mailbox, never BCC'd: a code must reach only its owner. */
  const env = { to: [v.email], cc: [], bcc: [], from: formatFrom({ fromName: company, fromAddress: companyAddress() }), fromName: company, fromAddress: companyAddress() };
  await sendAndLog({ actor, env, subject: `Your verification code for ${company}`, html, entityType: 'User', entityId: v._id, entityNumber: v.email, templateCode: 'EMAIL_OTP', storeBody: false });
  await audit({ action: 'UPDATE', entityType: 'User', entityId: v._id, entityNumber: v.email, actor, message: 'E-mail verification code sent' });
  return { sent: true, email: v.email, expiresInMinutes: OTP_MINUTES };
}

export async function confirmVerificationCode({ userId, code, actor }) {
  const v = await verificationOf(userId);
  if (!v) throw E(404, 'User not found.', 'NOT_FOUND');
  if (v.verified) return { verified: true, email: v.email };
  const c = String(code || '').replace(/\D/g, '');
  if (c.length !== 6) throw bad('Enter the 6-digit code.');
  const otp = await EmailOtp.findOne({ user: v._id, consumedAt: null }).sort({ createdAt: -1 });
  if (!otp || otp.expiresAt < new Date()) throw bad('The code has expired. Send a new one.', 'EXPIRED');
  if (otp.email !== String(v.email).toLowerCase()) throw bad('The e-mail address changed after the code was sent. Send a new one.', 'EMAIL_CHANGED');
  if (otp.attempts >= OTP_ATTEMPTS) throw bad('Too many wrong codes. Send a new one.', 'LOCKED');
  const ok = crypto.timingSafeEqual(Buffer.from(hashCode(c, v._id)), Buffer.from(otp.codeHash));
  if (!ok) {
    otp.attempts += 1;
    await otp.save();
    throw bad(`That code is not right. ${OTP_ATTEMPTS - otp.attempts} attempt(s) left.`, 'WRONG_CODE');
  }
  otp.consumedAt = new Date();
  await otp.save();
  await M('User').collection.updateOne({ _id: v._id }, { $set: { emailVerifiedAt: new Date(), emailVerifiedFor: String(v.email).toLowerCase() } });
  await audit({ action: 'UPDATE', entityType: 'User', entityId: v._id, entityNumber: v.email, actor, message: `E-mail verified${S(actor?._id) !== S(v._id) ? ` by ${actor?.name || 'admin'}` : ''}` });
  return { verified: true, email: v.email };
}

export async function usersWithVerification() {
  const [users, gmail] = await Promise.all([
    M('User').collection.find({}, { projection: { name: 1, email: 1, emailVerifiedAt: 1, emailVerifiedFor: 1, isActive: 1 } }).sort({ name: 1 }).limit(2000).toArray(),
    M('GoogleAccount').find({}).select('user email sendReady').lean(), // round 119: who sends from their own Gmail
  ]);
  const g = new Map(gmail.map((a) => [S(a.user), a]));
  return users.map((u) => ({ _id: u._id, name: u.name, email: u.email, active: u.isActive !== false, deliverable: isEmail(u.email),
    verified: Boolean(u.emailVerifiedAt && String(u.emailVerifiedFor || '').toLowerCase() === String(u.email || '').toLowerCase()), verifiedAt: u.emailVerifiedAt || null,
    gmail: Boolean(g.get(S(u._id))?.sendReady && g.get(S(u._id)).email === String(u.email || '').toLowerCase()) }));
}

/* ------------------------------------------------------------------------ *
 * Purchase orders by mail
 * ------------------------------------------------------------------------ */

const PO_SENDABLE = ['APPROVED', 'PARTIAL', 'COMPLETED', 'RELEASED'];
async function loadPo(id) {
  if (!isId(id)) throw E(404, 'Purchase order not found.', 'NOT_FOUND');
  const { getPurchaseOrder } = await import('../procurementWorkflow.js');
  const po = await getPurchaseOrder(id);
  if (!po) throw E(404, 'Purchase order not found.', 'NOT_FOUND');
  return po;
}

export async function composePurchaseOrder(id, actor) {
  const po = await loadPo(id);
  const s = await senderFor(actor);
  const supplier = po.supplier || {};
  return {
    number: po.number, status: po.status, sendable: PO_SENDABLE.includes(po.status) || Boolean(po.approvedAt),
    to: [supplier.email].filter((x) => isEmail(x)), supplierName: supplier.name,
    subject: `Purchase order ${po.number}`,
    body: `Dear ${supplier.contactPerson || supplier.name || 'Sir / Madam'},\n\nPlease find attached our purchase order ${po.number}. Kindly acknowledge receipt and confirm the delivery date.\n\nRegards,\n${actor?.name || ''}`,
    attachments: [`${String(po.number).replace(/[^A-Za-z0-9._-]/g, '-')}.pdf`],
    sender: s,
  };
}

export async function sendPurchaseOrder({ id, to, cc, bcc, subject, body, actor }) {
  const po = await loadPo(id);
  if (!(PO_SENDABLE.includes(po.status) || po.approvedAt)) throw E(409, `${po.number} is ${String(po.status).toLowerCase()} — only an approved order is sent to the supplier.`, 'NOT_APPROVED');
  const env = await envelope({ actor, to, cc, bcc });
  const { renderPurchaseOrderPdf } = await import('../pdf/purchaseOrderPdf.js');
  const { protectPdf } = await import('../pdf/protect.js');
  const pdf = await protectPdf(await renderPurchaseOrderPdf(po, { draft: false }), {
    kind: po.poType === 'SERVICE' ? 'SERVICE_PURCHASE_ORDER' : 'PURCHASE_ORDER', number: po.number, plant: po.plant?._id || po.plant, actor, channel: 'EMAIL',
  });
  const subj = String(subject || `Purchase order ${po.number}`).slice(0, 200);
  const html = `<div style="font-family:Inter,Arial,sans-serif;font-size:14px;color:#0f172a;white-space:pre-wrap">${esc(body || '')}</div>`;
  const log = await sendAndLog({
    actor, env, subject: subj, html, entityType: 'PurchaseOrder', entityId: po._id, entityNumber: po.number, templateCode: 'PO_SEND', plant: po.plant?._id || po.plant,
    attachments: [{ filename: `${String(po.number).replace(/[^A-Za-z0-9._-]/g, '-')}.pdf`, content: pdf, contentType: 'application/pdf' }],
  });
  await recordAudit({ action: 'SEND', module: 'purchase', entityType: 'PurchaseOrder', entityId: po._id, entityNumber: po.number, actor, message: `Emailed to ${env.to.join(', ')}${env.cc.length ? ` cc ${env.cc.join(', ')}` : ''} from ${env.fromAddress}` }).catch(() => {});
  return { sent: true, log: { _id: log._id, number: log.number, status: log.status }, from: env.from, to: env.to, cc: env.cc, bccCount: env.bcc.length };
}

export default {
  isEmail, parseAddresses, mergeRecipients, resolveSender, formatFrom, getSettings, saveSettings, verificationOf, senderFor, envelope,
  getTransport, transportFor, sendAndLog, history, historyItem, hashCode, sendVerificationCode, confirmVerificationCode, usersWithVerification, composePurchaseOrder, sendPurchaseOrder,
};
