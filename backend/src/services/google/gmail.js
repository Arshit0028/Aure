import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { GoogleAccount } from '../../models/googleAccount.js';
import oauth from './oauth.js';

/**
 * Sending as the person, through their own Gmail (round 119).
 *
 * The mail is built with nodemailer's composer (From, To, Cc, Bcc, Reply-To, HTML, text and
 * attachments) and handed to the Gmail API, so it leaves from the person's own mailbox and sits in
 * their Sent folder. Since round 121 this is the only way the ERP sends mail. Gmail delivers to the Bcc addresses and drops
 * the header. The access token comes from the person's refresh token (kept encrypted) and lives in
 * memory for under an hour. If Google has withdrawn access (password reset, admin removed the app,
 * the person disconnected it), the connection is marked as needing to be made again and the mail is
 * refused with that reason — it is never quietly sent from somewhere else.
 */

const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const MAX_BYTES = 35 * 1024 * 1024; // Gmail's limit for one message sent through the API
const tokens = new Map(); // userId → { token, exp }
const sid = (v) => String(v?._id || v || '');

/** The raw message (RFC 822) — Bcc kept in the header for Gmail to deliver and remove. */
export function buildMime(msg) {
  const node = new MailComposer(msg).compile();
  node.keepBcc = true;
  return new Promise((resolve, reject) => node.build((err, buf) => (err ? reject(err) : resolve(buf))));
}

/** The person's Gmail sender, when Google is set up and they allowed the ERP to send as them. */
export async function gmailSenderOf(userId, loginEmail) {
  const cfg = oauth.config();
  if (!cfg.enabled || !cfg.gmailSend || !userId) return null;
  const a = await GoogleAccount.findOne({ user: userId }).select('email sendReady').lean();
  if (!a?.sendReady) return null;
  /* Only while it is still the person's own login address (an admin may have changed it since). */
  if (loginEmail && String(loginEmail).toLowerCase() !== a.email) return null;
  return { email: a.email };
}

async function withdrawn(userId, reason) {
  tokens.delete(sid(userId));
  await GoogleAccount.updateOne({ user: userId }, { $set: { sendReady: false, lastError: reason }, $unset: { refreshTokenEnc: 1 } });
}

async function accessToken(userId) {
  const hit = tokens.get(sid(userId));
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const cfg = oauth.config();
  const a = await GoogleAccount.findOne({ user: userId }).select('+refreshTokenEnc sendReady').lean();
  if (!a?.sendReady || !a.refreshTokenEnc) throw E(409, 'Your Gmail is not connected to the ERP. Connect it from your profile, then send again.', 'GMAIL_NOT_CONNECTED');
  let t;
  try {
    t = await oauth.refreshAccess(cfg, oauth.unseal(a.refreshTokenEnc));
  } catch (err) {
    if (err.googleError === 'invalid_grant' || /unable to authenticate|unsupported state/i.test(err.message)) {
      await withdrawn(userId, 'Google withdrew the ERP\'s access to send mail — connect Gmail again');
      throw E(409, 'Google no longer lets the ERP send from your Gmail (access was withdrawn or expired). Connect Gmail again from your profile, then send again.', 'GMAIL_RECONNECT');
    }
    throw E(502, `Google did not answer: ${err.message}`, 'GMAIL_UNAVAILABLE');
  }
  tokens.set(sid(userId), { token: t.access_token, exp: Date.now() + (Number(t.expires_in) || 3600) * 1000 });
  return t.access_token;
}

/** A transport with nodemailer's sendMail shape (callers hand it the same mail object). */
export function gmailTransport(userId) {
  const cfg = oauth.config();
  const url = `${cfg.gmailUrl}/upload/gmail/v1/users/me/messages/send?uploadType=media`;
  const post = (token, raw) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'message/rfc822' }, body: raw, redirect: 'error', signal: AbortSignal.timeout(110_000) });
  return {
    mode: 'gmail',
    async sendMail(msg) {
      const raw = await buildMime(msg);
      if (raw.length > MAX_BYTES) throw E(413, `This mail is ${(raw.length / 1048576).toFixed(1)} MB; Gmail sends up to 35 MB. Remove an attachment and send again.`, 'TOO_LARGE');
      let r = await post(await accessToken(userId), raw);
      if (r.status === 401) { tokens.delete(sid(userId)); r = await post(await accessToken(userId), raw); }
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        const why = body?.error?.message || `Gmail answered ${r.status}`;
        if (r.status === 403 && /insufficient|scope|permission/i.test(why)) {
          await withdrawn(userId, 'Sending was not allowed — connect Gmail again and allow sending');
          throw E(409, 'Google did not allow the ERP to send from your Gmail. Connect Gmail again and allow "Send email on your behalf".', 'GMAIL_RECONNECT');
        }
        throw E(502, `Gmail did not send it: ${why}`, 'GMAIL_FAILED');
      }
      await GoogleAccount.updateOne({ user: userId }, { $set: { lastSentAt: new Date() }, $unset: { lastError: 1 } });
      return { messageId: body.id, response: `gmail id ${body.id} thread ${body.threadId || '-'}` };
    },
  };
}

export const forgetToken = (userId) => tokens.delete(sid(userId));

/**
 * Ends a person's Gmail connection: the permission is withdrawn at Google (best effort — a token
 * Google already dropped is fine) and the stored token is deleted. Used when they disconnect, when
 * an administrator removes their address's verification, and when their login's address changes.
 * Returns true when there was a connection.
 */
export async function disconnectGmail(userId) {
  if (!userId) return false;
  const a = await GoogleAccount.findOne({ user: userId }).select('+refreshTokenEnc').lean();
  if (a?.refreshTokenEnc) {
    try { await oauth.revoke(oauth.config(), oauth.unseal(a.refreshTokenEnc)); } catch { /* already unusable */ }
  }
  const r = await GoogleAccount.deleteOne({ user: userId });
  forgetToken(userId);
  return Boolean(a || r.deletedCount);
}

export default { buildMime, gmailSenderOf, gmailTransport, forgetToken, disconnectGmail };
