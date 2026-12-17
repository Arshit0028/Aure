import mongoose from 'mongoose';
import { MailSetting } from '../../models/mail.js';
import { recordAudit } from '../audit.js';
import { gmailSenderOf, gmailTransport, disconnectGmail } from '../google/gmail.js';
import googleOauth from '../google/oauth.js';
import { whoSent, sentByLine, appendToHtml, appendToText } from './sentBy.js';
import { NATIONAL_NAME,NATIONAL_DOMAIN,nationalEmail,nationalPlantId,isNationalPlant,mailHistoryPlantFilter } from '../nationalIdentity.js';
import { VERIFY_PROJECTION, lower, isAdminVerified, verificationState } from './verified.js';

/**
 * Mail centre — one set of rules for every mail the ERP sends.
 *
 *   Sender      Round 121: always the signed-in person's own Gmail. There is no company mailbox
 *               and no SMTP server: a mail nobody pressed Send on is not sent at all, and a person
 *               whose Gmail is not connected is told so — nothing ever falls back to a shared
 *               address. The mail sits in the person's Gmail Sent folder.
 *   Verified    the person's address must have been verified by an administrator (Setup › Mail ›
 *               Google addresses). That same verification lets them sign in with Google and
 *               connect Gmail. Changing the login's address cancels it.
 *   Archive     alwaysBcc is added to every mail.
 *   History     every mail is in EmailLog with sender, recipients, cc, bcc, subject, attachments,
 *               status, and a "Sent by … · Ref EMA/…" line at its foot (sentBy.js).
 */

const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const bad = (m, c = 'BAD_REQUEST') => E(400, m, c);
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));
const audit = (e) => recordAudit({ module: 'admin', ...e }).catch(() => {});
const MAX_RECIPIENTS = 50;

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

export const formatFrom = ({ fromName, fromAddress }) => `"${String(fromName || '').replace(/["\\\r\n]/g, '')}" <${fromAddress}>`;

/**
 * Whether this person can send now, and if not, why. Pure — tested.
 *   googleOn   Google sign-in with Gmail sending is set up on the server
 *   verified   an administrator verified the person's address
 *   gmail      { email } of their connected Gmail, or null
 */
export function sendState({ googleOn, verified, gmail, email }) {
  if (!googleOn) return { ready: false, reason: 'GOOGLE_OFF', code: 'MAIL_OFF', status: 409, message: 'Mail leaves from each person\'s own Gmail, and Gmail sending is not set up on this server. Ask your administrator.' };
  if (!verified) return { ready: false, reason: 'NOT_VERIFIED', code: 'EMAIL_NOT_VERIFIED', status: 403, message: `Your address${email ? ` (${email})` : ''} has not been verified by the administrator yet. You can send mail once they verify it.` };
  if (!gmail) return { ready: false, reason: 'NOT_CONNECTED', code: 'GMAIL_NOT_CONNECTED', status: 409, message: 'Connect your Gmail first (My profile › Gmail). Mail you send from the ERP always leaves from your own Gmail.' };
  return { ready: true, reason: null };
}

/* ------------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------------ */

const googleState = () => {
  const g = googleOauth.config();
  return { enabled: g.enabled, gmailSend: g.enabled && g.gmailSend, domains: g.enabled ? g.domains : [] };
};

export async function getSettings({plant}={}) {
  const nationalId=await nationalPlantId(plant);
  const national=Boolean(nationalId), key=national?'national-NILS002':'default';
  const s = await MailSetting.findOne({ key }).lean();
  const google=googleState();
  return {
    ...(national?{national:true,plant:nationalId}:{}),
    alwaysBcc: national?(s?.alwaysBcc||[]).filter(nationalEmail):s?.alwaysBcc || [],
    companyName: national?NATIONAL_NAME:s?.companyName || process.env.MAIL_COMPANY_NAME || '',
    autoDeliveryMail: national?false:s?.autoDeliveryMail !== false,
    google: national?{...google,domains:google.domains.filter(d=>d===NATIONAL_DOMAIN)}:google,
  };
}

/** The archive copy, the company name and the automatic delivery mail; the sender is always the person. */
export async function saveSettings(body = {}, actor) {
  const national=await isNationalPlant(),key=national?'national-NILS002':'default';
  if(national&&(body.autoDeliveryMail===true||body.autoDeliveryMail==='true'))throw bad('National automatic email is disabled until a dedicated company mailbox is authorized.','NATIONAL_AUTO_MAIL_OFF');
  const $set = { updatedBy: actor?._id };
  if (body.alwaysBcc !== undefined) $set.alwaysBcc = parseAddresses(body.alwaysBcc, 'Archive BCC');
  if (body.companyName !== undefined) $set.companyName = String(body.companyName || '').slice(0, 120);
  if (body.autoDeliveryMail !== undefined) $set.autoDeliveryMail = body.autoDeliveryMail === true || body.autoDeliveryMail === 'true';
  if(national){
    if($set.alwaysBcc?.some(a=>!nationalEmail(a)))throw bad('National archive BCC must use @'+NATIONAL_DOMAIN+'.','NATIONAL_ARCHIVE_DOMAIN');
    $set.companyName=NATIONAL_NAME;$set.autoDeliveryMail=false;
  }
  await MailSetting.updateOne({ key }, { $set, $setOnInsert: { key } }, { upsert: true });
  await audit({ action: 'UPDATE', entityType: 'MailSetting', actor, message: `Mail settings: ${Object.keys($set).filter((k) => k !== 'updatedBy').map((k) => `${k}=${JSON.stringify($set[k])}`).join('; ') || 'no change'}` });
  return getSettings();
}

/* ------------------------------------------------------------------------ *
 * Verification (by an administrator) and the sender
 * ------------------------------------------------------------------------ */

const rawUser = (id) => (isId(S(id)) ? M('User').collection.findOne({ _id: new mongoose.Types.ObjectId(S(id)) }, { projection: VERIFY_PROJECTION }) : null);

/** A login's address and whether an administrator verified it. */
export async function verificationOf(userId) {
  const u = await rawUser(userId);
  if (!u) return null;
  return { _id: u._id, name: u.name, email: u.email, active: u.isActive !== false, ...verificationState(u) };
}

export async function senderFor(actor,{plant}={}) {
  const [v, settings] = await Promise.all([verificationOf(actor?._id), getSettings({plant})]);
  const g = settings.google;
  const email = v?.email || actor?.email || null;
  const gmail = g.gmailSend && v?.verified ? await gmailSenderOf(actor?._id, email).catch(() => null) : null;
  const st = settings.national&&(!nationalEmail(email)||(gmail&&!nationalEmail(gmail.email)))?{ready:false,status:409,reason:'NATIONAL_SENDER_REQUIRED',code:'NATIONAL_SENDER_REQUIRED',message:'Connect your verified @'+NATIONAL_DOMAIN+' Gmail before sending from National.'}:sendState({ googleOn: g.gmailSend, verified: Boolean(v?.verified), gmail, email });
  const base = {
    email, fromName: v?.name || actor?.name || '', verified: Boolean(v?.verified), verifiedAt: v?.verifiedAt || null, verifiedByName: v?.verifiedByName || null,
    ...(settings.national?{national:true,plant:settings.plant}:{}),
    alwaysBcc: settings.alwaysBcc, google: { available: g.gmailSend, connected: Boolean(gmail) },
  };
  if (!st.ready) return { ...base, mode: 'NONE', ready: false, reason: st.reason, code: st.code, httpStatus: st.status, message: st.message };
  return { ...base, mode: 'GMAIL', ready: true, reason: null, fromAddress: gmail.email, replyTo: gmail.email };
}

/** From, reply-to and the final recipient lists — or the reason this person cannot send yet. */
export async function envelope({ actor, to, cc, bcc, plant }) {
  if (!actor?._id) throw E(403, 'Mail is sent only by a signed-in person, from their own Gmail — the ERP has no mailbox of its own.', 'NO_SENDER');
  const s = await senderFor(actor,{plant});
  if (!s.ready) throw E(s.httpStatus, s.message, s.code);
  const r = mergeRecipients({ to, cc, bcc, alwaysBcc: s.alwaysBcc });
  return { ...r, from: formatFrom(s), fromName: s.fromName, fromAddress: s.fromAddress, replyTo: s.replyTo, mode: 'GMAIL', userId: actor._id, ...(s.national?{national:true,plant:s.plant}:{}) };
}

/** The sender's own Gmail. There is no other way out. */
export function transportFor(env) {
  if (env?.mode !== 'GMAIL' || !env.userId) throw E(409, 'Mail leaves only from the sender\'s own Gmail.', 'GMAIL_NOT_CONNECTED');
  return gmailTransport(env.userId);
}

/* ------------------------------------------------------------------------ *
 * Sending + history
 * ------------------------------------------------------------------------ */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nextLogNumber = async () => (await import('../numberSeries.js')).nextNumber('EmailLog');

/** Sends one mail from the sender's Gmail and records it. Errors are recorded and re-thrown. */
export async function sendAndLog({ actor, env, subject, html, text, attachments = [], entityType, entityId, entityNumber, templateCode, storeBody = true, plant }) {
  const national=await nationalPlantId(plant||env.plant);
  if(national&&(!env.national||!nationalEmail(env.fromAddress)))throw E(409,'Use a verified National company Gmail.','NATIONAL_SENDER_REQUIRED');
  if(national)plant=national;
  if(national)html='<div style="font-weight:700;color:#9f381c;margin-bottom:12px">National Enterprises</div>'+String(html||'');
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
    const [who, settings] = await Promise.all([whoSent(actor), getSettings({plant})]);
    const line = sentByLine({ who, number: log.number, company: settings.companyName });
    html = appendToHtml(html, line);
    text = text ? appendToText(text, line) : String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const t = transportFor(env);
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

/** A test mail from my own Gmail to myself. */
export async function sendTestMail(actor) {
  const env = await envelope({ actor, to: [actor.email] });
  const log = await sendAndLog({
    actor, env, subject: 'Test mail from the ERP', entityType: 'User', entityId: actor._id, entityNumber: actor.email, templateCode: 'TEST',
    html: `<p>This test went out from your own Gmail, through the ERP.</p><p>From: ${esc(env.from)}<br>Archive BCC: ${esc(env.bcc.join(', ') || 'none')}</p>`,
  });
  return { sent: true, from: env.from, bcc: env.bcc, number: log.number, transport: log.transport };
}

export async function history({ q, status, entityType, from, to, mine, page = 1, limit = 50 } = {}, actor, { all = false } = {}) {
  const f = await mailHistoryPlantFilter();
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
  const log = await M('EmailLog').findOne({_id:id,...await mailHistoryPlantFilter()}).select('-trackingToken').populate('sentBy', 'name email').lean();
  if (!log || (!all && S(log.sentBy) !== S(actor?._id))) throw E(404, 'Not found.', 'NOT_FOUND');
  return log;
}

/* ------------------------------------------------------------------------ *
 * Google addresses: verified by an administrator (round 121)
 * ------------------------------------------------------------------------ */

const domainOf = (email) => lower(email).split('@')[1] || '';

/** Every login: its address, whether it is a work address, verified (by whom), waiting, Gmail. */
async function nationalUserFilter(){
 const plant=await nationalPlantId();if(!plant)return null;
 const ids=await M('UserPlantAccess').find({$or:[{plants:plant},{allPlants:true}]}).distinct('user');
 return {_id:{$in:ids},email:/@nationalgroupinc\.com$/i};
}
async function assertMailUserScope(user){
 const f=await nationalUserFilter();
 if(f&&(!nationalEmail(user.email)||!f._id.$in.some(i=>S(i)===S(user._id))))throw E(404,'User not found.','NOT_FOUND');
}
export async function usersWithVerification() {
  const g = googleState();
  const filter=await nationalUserFilter();
  const [users, gmail] = await Promise.all([
    M('User').collection.find(filter||{}, { projection: VERIFY_PROJECTION }).sort({ name: 1 }).limit(2000).toArray(),
    M('GoogleAccount').find({}).select('user email sendReady').lean(),
  ]);
  const acct = new Map(gmail.map((a) => [S(a.user), a]));
  return users.map((u) => {
    const st = verificationState(u);
    const a = acct.get(S(u._id));
    return {
      _id: u._id, name: u.name, email: u.email, active: u.isActive !== false, deliverable: isEmail(u.email),
      workAddress: g.domains.length ? g.domains.includes(domainOf(u.email)) : isEmail(u.email),
      ...st,
      gmail: Boolean(st.verified && a?.sendReady && a.email === lower(u.email)),
    };
  });
}

/**
 * An administrator verifies a login's address. `email` must be the address they saw on screen, so
 * an address changed in the meantime is never verified by mistake. Only work addresses (the Google
 * domains set on the server) can be verified while Google sign-in is on.
 */
export async function verifyAddress({ userId, email, actor }) {
  const u = await rawUser(userId);
  if (!u) throw E(404, 'User not found.', 'NOT_FOUND');
  await assertMailUserScope(u);
  if (!email || lower(email) !== lower(u.email)) throw E(409, `${u.name}'s address is now ${u.email}. Reload the list and check it before verifying.`, 'EMAIL_CHANGED');
  if (!isEmail(u.email)) throw bad(`"${u.email}" is not a real e-mail address. Set ${u.name}'s work e-mail on their login first.`, 'NOT_DELIVERABLE');
  const g = googleState();
  if (g.domains.length && !g.domains.includes(domainOf(u.email))) {
    throw bad(`${u.email} is not a work address (${g.domains.map((d) => `@${d}`).join(', ')}). Google sign-in only accepts work accounts — set ${u.name}'s work e-mail on their login first.`, 'NOT_WORK_ADDRESS');
  }
  if (isAdminVerified(u)) return { alreadyVerified: true, ...(await verificationOf(u._id)) };
  const now = new Date();
  await M('User').collection.updateOne({ _id: u._id }, {
    $set: { emailVerifiedAt: now, emailVerifiedFor: lower(u.email), emailVerifiedBy: actor?._id || null, emailVerifiedByName: String(actor?.name || '').slice(0, 120) },
    $unset: { googleRequestedAt: 1, googleRequestedEmail: 1 },
  });
  await audit({ action: 'UPDATE', entityType: 'User', entityId: u._id, entityNumber: u.email, actor, message: `Address verified by ${actor?.name || 'an administrator'}: ${lower(u.email)} may sign in with Google and send mail from its Gmail` });
  return { verified: true, ...(await verificationOf(u._id)) };
}

/**
 * An administrator removes the verification: Google sign-in stops, the Gmail connection is ended
 * (withdrawn at Google) and every sign-in session is ended (an access token already issued lapses within 15 minutes).
 */
export async function unverifyAddress({ userId, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw bad('Give the reason (at least 5 characters). It is kept in the audit log.', 'REASON');
  const u = await rawUser(userId);
  if (!u) throw E(404, 'User not found.', 'NOT_FOUND');
  await assertMailUserScope(u);
  const was = isAdminVerified(u);
  await M('User').collection.updateOne({ _id: u._id }, { $unset: { emailVerifiedAt: 1, emailVerifiedFor: 1, emailVerifiedBy: 1, emailVerifiedByName: 1, googleRequestedAt: 1, googleRequestedEmail: 1 } });
  const hadGmail = await disconnectGmail(u._id).catch(() => false);
  const { closeAllSessions } = await import('../authSessions.js');
  await closeAllSessions(u._id);
  try { (await import('../authCache.js')).forgetUser(u._id); } catch { /* cache refreshes on its own */ }
  await audit({ action: 'UPDATE', entityType: 'User', entityId: u._id, entityNumber: u.email, actor, message: `Address verification removed${was ? '' : ' (was not verified)'}${hadGmail ? '; Gmail disconnected' : ''}; sign-in sessions ended — ${why}` });
  return { verified: false, gmailDisconnected: hadGmail, ...(await verificationOf(u._id)) };
}

/** A login's address changed (Setup › Users): its verification and Gmail connection end. */
export async function addressChanged({ userId, from, to, actor }) {
  if (lower(from) === lower(to)) return false;
  await M('User').collection.updateOne({ _id: new mongoose.Types.ObjectId(S(userId)) }, { $unset: { emailVerifiedAt: 1, emailVerifiedFor: 1, emailVerifiedBy: 1, emailVerifiedByName: 1, googleRequestedAt: 1, googleRequestedEmail: 1 } });
  const hadGmail = await disconnectGmail(userId).catch(() => false);
  await audit({ action: 'UPDATE', entityType: 'User', entityId: userId, entityNumber: lower(to), actor, message: `Address changed ${lower(from)} → ${lower(to)}: verification cleared${hadGmail ? ', Gmail disconnected' : ''} — an administrator verifies the new address` });
  return true;
}

/**
 * Someone tried "Sign in with Google" (or to connect Gmail) before their address was verified:
 * kept on the login so Setup › Mail lists them as waiting, and administrators get a bell — once,
 * then again only if they try after 12 hours.
 */
export async function noteGoogleRequest(u, email) {
  if (!u?._id) return false;
  const last = u.googleRequestedAt && lower(u.googleRequestedEmail) === lower(email) ? new Date(u.googleRequestedAt).getTime() : 0;
  await M('User').collection.updateOne({ _id: u._id }, { $set: { googleRequestedAt: new Date(), googleRequestedEmail: lower(email) } });
  if (Date.now() - last < 12 * 3600e3) return false;
  try {
    const { announce } = await import('../notificationCentre.js');
    await announce('User.googleSignInRequested', { _id: u._id, number: lower(email), name: u.name });
  } catch { /* the waiting list still shows them */ }
  return true;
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
  const s = await senderFor(actor,{plant:po.plant});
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
  const env = await envelope({ actor, to, cc, bcc, plant:po.plant });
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
  isEmail, parseAddresses, mergeRecipients, formatFrom, sendState, getSettings, saveSettings, verificationOf, senderFor, envelope,
  transportFor, sendAndLog, sendTestMail, history, historyItem, usersWithVerification, verifyAddress, unverifyAddress, addressChanged, noteGoogleRequest,
  composePurchaseOrder, sendPurchaseOrder,
};
