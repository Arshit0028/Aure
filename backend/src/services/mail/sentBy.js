/**
 * The "Sent by" line at the foot of every mail the ERP sends (round 120).
 *
 *   Sent by Tarun Kumar (tarun@nemrgroup.com) from the NEMR Industries ERP · Ref EMA/2026/00123
 *   Sent automatically by the NEMR Industries ERP · after an action by Tarun Kumar (…) · Ref …
 *
 * The server adds it after the sender has written the message, so it cannot be edited out in the
 * mail window. The name and address are the ERP login's, read from the users collection — not
 * whatever the caller happened to carry — so the line names the person who pressed Send even when
 * the mail leaves from the company mailbox. The Ref is the mail's number in Admin › Mail › Mail
 * history, where the full record is (to, cc, bcc, attachments, status).
 */
import mongoose from 'mongoose';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const oneLine = (s, max = 120) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** { name, email } of the ERP login behind `actor` (a user document, a session user or just an id). */
export async function whoSent(actor) {
  const id = actor?._id || (mongoose.isValidObjectId(actor) ? actor : null);
  let u = null;
  if (id && mongoose.isValidObjectId(id)) {
    u = await mongoose.connection.collection('users').findOne({ _id: new mongoose.Types.ObjectId(String(id)) }, { projection: { name: 1, email: 1 } }).catch(() => null);
  }
  const name = oneLine(u?.name || actor?.name || '');
  const email = oneLine(u?.email || actor?.email || '', 254).toLowerCase();
  return name || email ? { name, email } : null;
}

/**
 * The line as text and as HTML.
 *   who        { name, email } of the person (whoSent), or null for a mail nobody pressed Send on
 *   automatic  true for mail the ERP sends on its own (notifications, reminders); `who` is then the
 *              person whose action set it off, if any
 */
export function sentByLine({ who, number, company, automatic = false }) {
  const erp = company ? `the ${oneLine(company)} ERP` : 'the ERP';
  const name = oneLine(who?.name); const email = oneLine(who?.email, 254);
  const person = name || email ? `${name || email}${name && email ? ` (${email})` : ''}` : '';
  const ref = number ? ` · Ref ${oneLine(number, 60)}` : '';
  /* Nobody pressed Send (a scheduled job, a system mail): say so rather than name nobody. */
  const text = automatic || !person
    ? `Sent automatically by ${erp}${person ? ` · after an action by ${person}` : ''}${ref}`
    : `Sent by ${person} from ${erp}${ref}`;
  const html = `<div class="erp-sent-by" style="margin-top:18px;padding-top:8px;border-top:1px solid #E2E8F0;color:#64748B;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:11.5px;line-height:1.5">${esc(text)}</div>`;
  return { text, html };
}

/** Puts the line at the end of an HTML mail: inside <body> when the mail is a full document. */
export function appendToHtml(html, line) {
  const s = String(html ?? '');
  const at = s.search(/<\/body>/i);
  return at >= 0 ? `${s.slice(0, at)}${line.html}${s.slice(at)}` : `${s}${line.html}`;
}

/** Puts the line at the end of a plain-text mail. */
export const appendToText = (text, line) => `${String(text ?? '').replace(/\s+$/, '')}\n\n--\n${line.text}\n`;

export default { whoSent, sentByLine, appendToHtml, appendToText };
