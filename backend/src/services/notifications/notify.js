import mongoose from "mongoose";
import { EVENTS } from "./events.js";
import { resolveRecipients, eventAudience, notificationScope } from "./recipients.js";
import { esc } from "./format.js";
import { buildAttachment } from "./attachments.js";
import { whoSent, sentByLine, appendToText } from "../mail/sentBy.js";

/**
 * Internal notification: tell the right people a document moved, and attach the
 * printed form so they can act on it without logging in.
 *
 * Named `notify.js`, not `index.js`, on purpose. As a folder barrel it was a
 * trap: every sibling in here imports models from `../../models/index.js`, and
 * an editor asked to auto-resolve `index.js` picks the nearest one — which was
 * this file. The rewrite type-checks in the IDE and dies at boot with "does not
 * provide an export named 'Role'", which reads like a module-system fault
 * rather than a one-token path change. It cost three separate startup crashes
 * before the pattern was obvious. A folder whose barrel shares a filename with
 * the thing its members import is a folder that will keep doing this.
 *
 * This is deliberately not `salesEmail.js`. That one is customer-facing — signed
 * tracking tokens, open pixels, a portal link that authorises a decision without
 * a login. None of that belongs on a mail to your own buyer, and half of it is
 * actively unwanted: nobody should be tracking whether a colleague opened an
 * approval request. The two share a transport shape and the EmailLog collection,
 * and nothing else.
 *
 * Design rules that matter here:
 *
 *   Never break the workflow. A requisition that was raised has been raised, and
 *   an SMTP timeout must not roll that back. Every failure is caught, logged to
 *   EmailLog with the error, and swallowed. The caller finds out by reading the
 *   log, not by having its transaction fail.
 *
 *   Log before sending. A mail that dies mid-flight still leaves a record saying
 *   what was attempted and to whom, which is the only way to answer "was I told?"
 *   after the fact.
 *
 *   Degrade honestly. With no SMTP_HOST the transport prints to the console and
 *   marks the log CONSOLE rather than SENT. The workflow stays demonstrable on a
 *   laptop without giving anyone the impression a real mail went out.
 */

let cachedTransport = null;

async function getTransport() {
  if (cachedTransport) return cachedTransport;

  if (!process.env.SMTP_HOST) {
    cachedTransport = {
      mode: "console",
      async sendMail(msg) {
        console.log("─".repeat(72));
        console.log(
          "[notify] CONSOLE EMAIL — SMTP_HOST not set, nothing was delivered",
        );
        console.log("to      :", msg.to);
        if (msg.cc) console.log("cc      :", msg.cc);
        console.log("subject :", msg.subject);
        console.log(
          "attach  :",
          (msg.attachments || [])
            .map((a) => `${a.filename} (${a.content?.length || 0} bytes)`)
            .join(", ") || "none",
        );
        console.log("─".repeat(72));
        return {
          messageId: `console-${Date.now()}@localhost`,
          response: "logged to console",
        };
      },
    };
    return cachedTransport;
  }

  const { default: nodemailer } = await import("nodemailer");
  cachedTransport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_SECURE || "false") === "true",
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
      : undefined,
    pool: true,
    maxConnections: 2,
  });
  cachedTransport.mode = "smtp";
  return cachedTransport;
}

const baseUrl = () =>
  (
    process.env.APP_BASE_URL ||
    /* CLIENT_ORIGIN may list several origins; links use the first. */
    String(process.env.CLIENT_ORIGIN || "").split(",")[0].trim() ||
    "http://localhost:5173"
  ).replace(/\/$/, "");

async function companyName() {
  try {
    const Profile =
      mongoose.models.SalesCompanyProfile || mongoose.models.CompanyProfile;
    const profile = Profile
      ? await Profile.findOne({})
          .select("tradeName legalName pdfAccentColor")
          .lean()
      : null;
    return {
      name: profile?.tradeName || profile?.legalName || "Factory ERP",
      accent: profile?.pdfAccentColor || "#B45309",
    };
  } catch {
    return { name: "Factory ERP", accent: "#B45309" };
  }
}

/**
 * The body.
 *
 * One paragraph of context, a fact table, one button. Internal mail is read on a
 * phone between two other things, so it says what happened and what to do, and
 * stops. The plain-text alternative is generated from the same data rather than
 * being a stripped copy of the HTML, so it stays readable rather than becoming a
 * pile of orphaned link text.
 */
function render({ event, doc, ctx, company, sentBy }) {
  const facts = (event.facts?.(doc, ctx) || []).filter(Boolean);
  const action = event.action?.(doc, ctx);
  const intro = event.intro?.(doc, ctx) || "";
  const url = action ? `${baseUrl()}${action.path}` : null;

  const rows = facts
    .map((f) => {
      const [label, ...rest] = String(f).split(": ");
      return `<tr>
      <td style="padding:5px 14px 5px 0;color:#6B7280;font-size:13px;white-space:nowrap">${esc(label)}</td>
      <td style="padding:5px 0;color:#111827;font-size:13px;font-weight:600">${esc(rest.join(": "))}</td>
    </tr>`;
    })
    .join("");

  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#F3F4F6;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
  <table role="presentation" width="100%" style="max-width:560px;margin:0 auto;background:#fff;border-radius:10px;border:1px solid #E5E7EB">
    <tr><td style="padding:20px 24px;border-bottom:3px solid ${esc(company.accent)}">
      <div style="font-size:15px;font-weight:700;color:#111827">${esc(company.name)}</div>
      <div style="font-size:11px;color:#6B7280;letter-spacing:.4px;text-transform:uppercase">${esc(ctx.moduleLabel || "Notification")}</div>
    </td></tr>
    <tr><td style="padding:22px 24px">
      <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#374151">${esc(intro)}</p>
      <table role="presentation" style="border-collapse:collapse;margin-bottom:20px">${rows}</table>
      ${url ? `<a href="${esc(url)}" style="display:inline-block;background:${esc(company.accent)};color:#fff;text-decoration:none;padding:10px 20px;border-radius:6px;font-size:13px;font-weight:600">${esc(action.label)}</a>` : ""}
    </td></tr>
    <tr><td style="padding:14px 24px;border-top:1px solid #E5E7EB;color:#9CA3AF;font-size:11px">
      Sent by ${esc(company.name)} because you hold the permission to act on this document.
      ${sentBy ? `<div class="erp-sent-by" style="margin-top:6px">${esc(sentBy.text)}</div>` : ""}
    </td></tr>
  </table>
</body></html>`;

  const body = [intro, "", ...facts, url ? `\n${action.label}: ${url}` : ""]
    .filter((l) => l !== null)
    .join("\n");
  const text = sentBy ? appendToText(body, sentBy) : body;

  return { html, text };
}

/**
 * Fires one notification.
 *
 * Returns the EmailLog row rather than the transport result, so a caller that
 * wants to surface "we told four people" has something to read. Never throws.
 */
export async function notify(eventKey, doc, ctx = {}) {
  const event = EVENTS[eventKey];
  if (!event) {
    console.warn(`[notify] unknown event "${eventKey}" — nothing sent`);
    return null;
  }
  if (String(process.env.NOTIFY_ENABLED || "true") === "false") return null;

  const EmailLog = mongoose.models.EmailLog;
  if (!EmailLog) return null;

  let log = null;
  try {
    const resolved = ctx.resolvedRecipients || await resolveRecipients((await eventAudience(eventKey,event,doc,ctx)).spec,{...await notificationScope(event,doc),actor:ctx.actor?._id});
    const recipients = {to:resolved.to.filter(r=>r.email),cc:resolved.cc.filter(r=>r.email),bcc:resolved.bcc||[]};
    if (!recipients.to.length && recipients.cc.length) recipients.to=recipients.cc.splice(0);
    if (!recipients.to.length) {
      console.warn(
        `[notify] ${eventKey} for ${doc?.number}: nobody holds the permission to receive this. Check role permissions.`,
      );
      return null;
    }

    const company = await companyName();
    const subject = event.subject(doc, ctx);
    /* Round 120: every mail log has a number. These used to be created without one, and the
       unique index on `number` then refused every notification after the first (duplicate null),
       so the mail never went out. The number is also the Ref in the "Sent automatically" line. */
    const { nextNumber } = await import("../numberSeries.js");
    const number = await nextNumber("EmailLog");
    const sentBy = sentByLine({ who: await whoSent(ctx.actor), number, company: company.name, automatic: true });
    const { html, text } = render({ event, doc, ctx, company, sentBy });

    // Log first: a send that dies still leaves a record of the attempt.
    log = await EmailLog.create({
      number,
      entityType: event.entityType,
      entityId: doc?._id,
      entityNumber: doc?.number || doc?.entityNumber, // Mail history shows and searches it
      to: recipients.to.map((r) => r.email),
      cc: recipients.cc.map((r) => r.email),
      bcc: recipients.bcc.map((r) => r.email),
      fromAddress:
        process.env.NOTIFY_FROM_EMAIL ||
        process.env.SMTP_USER ||
        "noreply@localhost",
      fromName: company.name,
      subject,
      bodyHtml: html,
      bodyText: text,
      templateCode: eventKey,
      status: "SENDING",
      queuedAt: new Date(),
      sentBy: ctx.actor?._id,
      createdBy: ctx.actor?._id,
    });

    const attachments = [];
    if (event.attach) {
      const file = await buildAttachment(event.attach, doc);
      if (file) attachments.push(file);
    }

    const transport = await getTransport();
    const result = await transport.sendMail({
      from: `"${company.name}" <${log.fromAddress}>`,
      to: recipients.to
        .map((r) => (r.name ? `"${r.name}" <${r.email}>` : r.email))
        .join(", "),
      cc: recipients.cc.length
        ? recipients.cc.map((r) => r.email).join(", ")
        : undefined,
      bcc: recipients.bcc.length
        ? recipients.bcc.map((r) => r.email).join(", ")
        : undefined,
      subject,
      html,
      text,
      attachments,
    });

    await EmailLog.updateOne(
      { _id: log._id },
      {
        $set: {
          status: transport.mode === "console" ? "QUEUED" : "SENT",
          sentAt: new Date(),
          providerMessageId: result.messageId,
          providerResponse: String(result.response || "").slice(0, 500),
          attachments: attachments.map((a) => ({
            filename: a.filename,
            size: a.content?.length,
            source: "GENERATED_PDF",
          })),
        },
        $inc: { attempts: 1 },
      },
    );

    return log;
  } catch (err) {
    /* Swallowed on purpose. The document event already happened; failing the
       caller now would roll back real work because a mail server was down. */
    console.error(`[notify] ${eventKey} failed:`, err.message);
    if (log) {
      await EmailLog.updateOne(
        { _id: log._id },
        {
          $set: { status: "FAILED", error: err.message.slice(0, 500) },
          $inc: { attempts: 1 },
        },
      ).catch(() => {});
    }
    return log;
  }
}

/** Fire-and-forget, for call sites inside a transaction that must not wait on SMTP. */
export function notifyAsync(eventKey, doc, ctx = {}) {
  setImmediate(() => {
    notify(eventKey, doc, ctx).catch(() => {});
  });
}

export default { notify, notifyAsync };
