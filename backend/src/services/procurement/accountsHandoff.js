import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import { envelope, isEmail, sendAndLog } from '../mail/mailCentre.js';
import { recordAudit } from '../audit.js';
import { conflict, notFound } from '../../utils/errors.js';
import { textToHtml } from '../salesEmail.js';
import { isNationalPlant, NATIONAL_NAME } from '../nationalIdentity.js';

export const DEFAULT_ACCOUNTS_EMAIL = 'accounts@nemrgroup.com';

const eligible = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'];
const model = () => mongoose.model('VendorBill');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fmtInr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Resolves the Accounts notification mailbox for a vendor bill:
 *   1. ACCOUNTS_EMAIL_<plantId> (per-plant explicit override)
 *   2. ACCOUNTS_EMAIL (deployment-wide override)
 *   3. accounts@nemrgroup.com (default Accounts inbox)
 */
export function accountsMailbox(bill, env = process.env) {
  const perPlant = bill?.plant ? String(env['ACCOUNTS_EMAIL_' + bill.plant] || '').trim() : '';
  if (isEmail(perPlant)) return perPlant;
  const globalAddr = String(env.ACCOUNTS_EMAIL || '').trim();
  if (isEmail(globalAddr)) return globalAddr;
  return DEFAULT_ACCOUNTS_EMAIL;
}

function smtpConfigFor({ national = false } = {}) {
  const host = String((national ? process.env.NATIONAL_SMTP_HOST : '') || process.env.SMTP_HOST || '').trim();
  const user = String((national ? process.env.NATIONAL_SMTP_USER : '') || process.env.SMTP_USER || '').trim();
  const pass = String((national ? process.env.NATIONAL_SMTP_PASS : '') || process.env.SMTP_PASS || '').trim();
  if (!host || !user || !pass) return null;
  const port = Number((national ? process.env.NATIONAL_SMTP_PORT : '') || process.env.SMTP_PORT || 587);
  const secure = String((national ? process.env.NATIONAL_SMTP_SECURE : '') || process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
  const fromAddress = String((national ? process.env.NATIONAL_SMTP_FROM : '') || process.env.SMTP_FROM || user).trim();
  const fromName = national ? NATIONAL_NAME : (process.env.MAIL_COMPANY_NAME || 'NEMR Industries ERP');
  return { host, port, secure, user, pass, fromAddress, fromName };
}

function buildAccountsEmailContent(bill) {
  const grnNums = (bill.grns || []).map((g) => g?.number).filter(Boolean);
  const priceVar = r2(bill.match?.priceVariance ?? (bill.lines || []).reduce((s, l) => s + Number(l.rateVariance || 0), 0));
  const hasVar = Math.abs(priceVar) > 0.005 || (bill.match?.issues || []).some((i) => i.code === 'PRICE');
  const isPoTerm = bill.billingMode === 'PO_PAYMENT_TERM';
  const pt = bill.paymentTerm || null;
  const dueStr = bill.dueDate ? new Date(bill.dueDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
  const poTermsText = pt?.termText || bill.purchaseOrder?.paymentTerms || (bill.purchaseOrder?.paymentTermDays != null ? `${bill.purchaseOrder.paymentTermDays} days` : '—');
  const poReceipt = String(bill.purchaseOrder?.receiptStatus || '').replace(/_/g, ' ') || '—';
  const subject = isPoTerm
    ? `PO Payment Term Bill · ${bill.purchaseOrder?.number || bill.number} (${pt?.percentage ? `${pt.percentage}% · ` : ''}${fmtInr(bill.grandTotal)})`
    : `${hasVar ? 'Rate Variance · ' : ''}Accounts Review · ${bill.number}${bill.purchaseOrder?.number ? ` (${bill.purchaseOrder.number})` : ''}`;

  const textLines = [
    `Vendor Bill: ${bill.number}`,
    `Supplier: ${bill.supplier?.name || '—'}`,
    `Purchase Order: ${bill.purchaseOrder?.number || '—'}${bill.purchaseOrder?.grandTotal != null ? ` (PO Value: ${fmtInr(bill.purchaseOrder.grandTotal)}, Receipt: ${poReceipt})` : ''}`,
    ...(isPoTerm ? [
      `PO Payment Terms: ${poTermsText}`,
      `Payment Milestone: ${pt?.label || 'PO payment term'}${pt?.percentage ? ` (${pt.percentage}% of PO)` : ''}`,
      `Due Date: ${dueStr}`,
    ] : []),
    ...(grnNums.length ? [`GRN(s): ${grnNums.join(', ')}`] : []),
    `Supplier Invoice / Ref: ${bill.supplierBillNo || '—'}`,
    `Calculated Bill Total: ${fmtInr(bill.grandTotal)} (Taxable ${fmtInr(bill.subTotal)}, GST ${fmtInr(bill.taxTotal)})`,
    ...(bill.invoiceTotal != null && !isPoTerm ? [`Printed Invoice Total: ${fmtInr(bill.invoiceTotal)}`] : []),
    ...(Math.abs(priceVar) > 0.005 ? [`Rate Variance (Invoice vs PO): ${priceVar > 0 ? '+' : ''}${fmtInr(priceVar)}`] : []),
    ...(bill.match?.varianceReason ? [`Variance Note: ${bill.match.varianceReason}`] : []),
    `Match Status: ${bill.match?.status || 'NOT_CHECKED'}`,
    ...(bill.match?.issues || []).map((i) => `- [${i.code}] ${i.message}`),
    '',
    'Line Summary:',
    ...(bill.lines || []).map((l) => {
      const poRate = l.poRate != null ? ` (PO ${fmtInr(l.poRate)}, Var ${Number(l.rateVariance || 0) >= 0 ? '+' : ''}${fmtInr(l.rateVariance || 0)})` : '';
      return `• ${l.description || l.item?.name || 'Item'} · Qty ${l.quantity} × ${fmtInr(l.rate)}${poRate} · GST ${l.taxRate || 0}% · Total ${fmtInr(l.lineTotal)}`;
    }),
    '',
    'Open Finance → Vendor bills in the ERP to post, pay, and attach payment evidence (UTR / bank slip / invoice) for the Supplier Ledger.',
  ];
  const text = textLines.join('\n');

  const lineRowsHtml = (bill.lines || []).map((l) => {
    const rv = r2(l.rateVariance || 0);
    const rvColor = rv > 0.005 ? '#b91c1c' : rv < -0.005 ? '#15803d' : '#64748b';
    return `<tr>
      <td style="padding:7px 9px;border:1px solid #e2e8f0;font-size:13px">${esc(l.description || l.item?.name || 'Item')}</td>
      <td style="padding:7px 9px;border:1px solid #e2e8f0;font-size:13px;text-align:right">${esc(l.quantity)}</td>
      <td style="padding:7px 9px;border:1px solid #e2e8f0;font-size:13px;text-align:right">${l.poRate != null ? esc(fmtInr(l.poRate)) : '—'}</td>
      <td style="padding:7px 9px;border:1px solid #e2e8f0;font-size:13px;text-align:right">${esc(fmtInr(l.rate))}</td>
      <td style="padding:7px 9px;border:1px solid #e2e8f0;font-size:13px;text-align:right;color:${rvColor};font-weight:${Math.abs(rv) > 0.005 ? 600 : 400}">${Math.abs(rv) > 0.005 ? `${rv > 0 ? '+' : ''}${esc(fmtInr(rv))}` : '—'}</td>
      <td style="padding:7px 9px;border:1px solid #e2e8f0;font-size:13px;text-align:right">${esc(l.taxRate || 0)}%</td>
      <td style="padding:7px 9px;border:1px solid #e2e8f0;font-size:13px;text-align:right;font-weight:600">${esc(fmtInr(l.lineTotal))}</td>
    </tr>`;
  }).join('');

  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.55;color:#0f172a;max-width:760px">
    <h2 style="margin:0 0 8px;font-size:18px;color:#0f172a">${isPoTerm ? 'PO Payment Term Vendor Bill' : 'Vendor Bill Forwarded to Accounts'} · ${esc(bill.number)}</h2>
    <p style="margin:0 0 14px;color:#475569">${isPoTerm
      ? `A vendor bill has been auto-calculated from Purchase Order ${esc(bill.purchaseOrder?.number || '')} based on its payment terms and forwarded to Finance for payment and evidence upload.`
      : 'Purchase has forwarded a vendor bill for Finance review, acceptance, and payment.'}</p>
    <table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;margin-bottom:14px">
      <tr><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#f8fafc;width:34%;color:#64748b">Supplier</td><td style="padding:6px 10px;border:1px solid #e2e8f0;font-weight:600">${esc(bill.supplier?.name || '—')}</td></tr>
      <tr><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#f8fafc;color:#64748b">Purchase Order</td><td style="padding:6px 10px;border:1px solid #e2e8f0"><strong>${esc(bill.purchaseOrder?.number || '—')}</strong>${bill.purchaseOrder?.grandTotal != null ? ` · PO Total ${esc(fmtInr(bill.purchaseOrder.grandTotal))} · Receipt: ${esc(poReceipt)}` : ''}</td></tr>
      ${isPoTerm ? `<tr><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#eff6ff;color:#1d4ed8;font-weight:600">PO Payment Terms</td><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#eff6ff;color:#1e3a8a;font-weight:600">${esc(poTermsText)}</td></tr>` : ''}
      ${isPoTerm ? `<tr><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#eff6ff;color:#1d4ed8;font-weight:600">Payment Term Milestone</td><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#eff6ff;color:#1e3a8a;font-weight:700">${esc(pt?.label || 'PO payment term')}${pt?.percentage ? ` (${esc(pt.percentage)}% of PO)` : ''} · Due ${esc(dueStr)}</td></tr>` : ''}
      ${grnNums.length ? `<tr><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#f8fafc;color:#64748b">GRN(s)</td><td style="padding:6px 10px;border:1px solid #e2e8f0">${esc(grnNums.join(', '))}</td></tr>` : ''}
      <tr><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#f8fafc;color:#64748b">Supplier Invoice / Ref</td><td style="padding:6px 10px;border:1px solid #e2e8f0">${esc(bill.supplierBillNo || '—')}</td></tr>
      <tr><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#f8fafc;color:#64748b">Calculated Payable Total</td><td style="padding:6px 10px;border:1px solid #e2e8f0;font-weight:700">${esc(fmtInr(bill.grandTotal))} <span style="font-weight:400;color:#64748b">(Taxable ${esc(fmtInr(bill.subTotal))} + GST ${esc(fmtInr(bill.taxTotal))})</span></td></tr>
      ${bill.invoiceTotal != null && !isPoTerm ? `<tr><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#f8fafc;color:#64748b">Printed Invoice Total</td><td style="padding:6px 10px;border:1px solid #e2e8f0">${esc(fmtInr(bill.invoiceTotal))}</td></tr>` : ''}
      ${Math.abs(priceVar) > 0.005 ? `<tr><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#fef2f2;color:#991b1b;font-weight:600">Rate Variance (vs PO)</td><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#fef2f2;color:#991b1b;font-weight:700">${priceVar > 0 ? '+' : ''}${esc(fmtInr(priceVar))}${bill.match?.varianceReason ? ` — ${esc(bill.match.varianceReason)}` : ''}</td></tr>` : ''}
      <tr><td style="padding:6px 10px;border:1px solid #e2e8f0;background:#f8fafc;color:#64748b">Status</td><td style="padding:6px 10px;border:1px solid #e2e8f0;font-weight:600">${esc(bill.match?.status || 'NOT_CHECKED')}</td></tr>
    </table>
    ${(bill.match?.issues || []).length ? `<div style="margin:0 0 14px;padding:10px 12px;border-radius:6px;background:#fff7ed;border:1px solid #fed7aa;color:#9a3412"><strong>Exceptions / Variances to Review:</strong><ul style="margin:6px 0 0;padding-left:18px">${bill.match.issues.map((i) => `<li><strong>${esc(i.code)}</strong>: ${esc(i.message)}</li>`).join('')}</ul></div>` : ''}
    ${lineRowsHtml ? `<table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;margin-bottom:14px">
      <thead><tr style="background:#f8fafc">
        <th style="padding:7px 9px;border:1px solid #e2e8f0;font-size:11px;text-align:left;color:#475569">ITEM</th>
        <th style="padding:7px 9px;border:1px solid #e2e8f0;font-size:11px;text-align:right;color:#475569">QTY</th>
        <th style="padding:7px 9px;border:1px solid #e2e8f0;font-size:11px;text-align:right;color:#475569">PO RATE</th>
        <th style="padding:7px 9px;border:1px solid #e2e8f0;font-size:11px;text-align:right;color:#475569">INV RATE</th>
        <th style="padding:7px 9px;border:1px solid #e2e8f0;font-size:11px;text-align:right;color:#475569">RATE VAR</th>
        <th style="padding:7px 9px;border:1px solid #e2e8f0;font-size:11px;text-align:right;color:#475569">GST</th>
        <th style="padding:7px 9px;border:1px solid #e2e8f0;font-size:11px;text-align:right;color:#475569">TOTAL</th>
      </tr></thead>
      <tbody>${lineRowsHtml}</tbody>
    </table>` : ''}
    <p style="margin:12px 0 0;color:#475569;font-size:13px">Open <strong>Finance → Vendor bills</strong> in the ERP to post, pay, and attach payment evidence (UTR / bank slip / invoice) so the <strong>Supplier Ledger</strong> stays complete.</p>
  </div>`;

  return { subject, text, html: html || textToHtml(text) };
}

async function sendViaSmtp({ smtp, to, subject, text, html, bill, actor }) {
  const EmailLog = mongoose.models.EmailLog;
  const log = EmailLog ? await EmailLog.create({
    number: `EMA/${new Date().getFullYear()}/${String(Date.now()).slice(-6)}`,
    entityType: 'VendorBill',
    entityId: bill._id,
    entityNumber: bill.number,
    plant: bill.plant,
    to: [to],
    cc: [],
    bcc: [],
    replyTo: smtp.fromAddress,
    fromAddress: smtp.fromAddress,
    fromName: smtp.fromName,
    subject,
    templateCode: 'BILL_ACCOUNTS',
    status: 'SENDING',
    attempts: 1,
    sentBy: actor?._id,
    createdBy: actor?._id,
    attachments: [],
  }) : null;
  try {
    const transport = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: { user: smtp.user, pass: smtp.pass },
    });
    const info = await transport.sendMail({
      from: `"${smtp.fromName}" <${smtp.fromAddress}>`,
      to,
      subject,
      text,
      html,
    });
    if (log) await EmailLog.updateOne({ _id: log._id }, { $set: { status: 'SENT', sentAt: new Date(), providerMessageId: info.messageId, bodyHtml: html } });
    return { sent: true, mode: 'SMTP' };
  } catch (err) {
    if (log) await EmailLog.updateOne({ _id: log._id }, { $set: { status: 'FAILED', error: String(err.message || err).slice(0, 500) } });
    throw err;
  }
}

async function notifyAccountsInApp(bill, actor) {
  try {
    const Notification = mongoose.models.SalesNotification || mongoose.models.Notification;
    const User = mongoose.models.User;
    const Role = mongoose.models.Role;
    if (!Notification || !User || !Role) return;
    const roles = await Role.find({
      $or: [
        { code: { $in: ['ACCOUNTS', 'ACCOUNTS_MANAGER', 'FINANCE', 'ADMIN', 'MANAGEMENT'] } },
        { permissions: { $in: ['*', 'accounts.approve', 'accounts.post', 'accounts.read'] } },
      ],
    }).select('_id').lean();
    if (!roles.length) return;
    const users = await User.find({
      isActive: { $ne: false },
      roles: { $in: roles.map((r) => r._id) },
      _id: { $ne: actor?._id },
    }).select('_id').limit(50).lean();
    if (!users.length) return;
    const priceVar = r2(bill.match?.priceVariance ?? 0);
    const hasVar = Math.abs(priceVar) > 0.005 || (bill.match?.issues || []).some((i) => i.code === 'PRICE');
    const title = hasVar ? `Rate variance bill ${bill.number} awaits Finance` : `Vendor bill ${bill.number} forwarded to Accounts`;
    const body = `${bill.supplier?.name || 'Supplier'} · Invoice ${bill.supplierBillNo || '—'} · Total ${fmtInr(bill.grandTotal)}${Math.abs(priceVar) > 0.005 ? ` · Rate variance ${priceVar > 0 ? '+' : ''}${fmtInr(priceVar)}` : ''}`;
    const eventType = hasVar ? 'vendor_bill.rate_variance' : 'vendor_bill.accounts_handoff';
    await Notification.insertMany(users.map((u) => ({
      recipient: u._id,
      plant: bill.plant || undefined,
      module: 'accounts',
      type: eventType,
      eventKey: eventType,
      severity: hasVar ? 'WARNING' : 'INFO',
      title,
      body,
      entityType: 'VendorBill',
      entityId: bill._id,
      entityNumber: bill.number,
      link: `/purchase/bills/${bill._id}`,
      createdBy: actor?._id,
    })), { ordered: false }).catch(() => {});
  } catch { /* in-app bell is best-effort */ }
}

export async function handoffInfo(id) {
  const bill = await model().findById(id).select('plant status accountsSentAt accountsMailedAt').lean();
  if (!bill) throw notFound('Bill not found.');
  const address = accountsMailbox(bill);
  return { recipient: isEmail(address) ? address : null, sentAt: bill.accountsSentAt, mailedAt: bill.accountsMailedAt };
}

export async function handoffBill(id, actor, emailOrOpts = false) {
  const opts = typeof emailOrOpts === 'object' && emailOrOpts !== null
    ? { email: emailOrOpts.email === true, autoEmail: emailOrOpts.autoEmail === true, allowResend: emailOrOpts.allowResend === true }
    : { email: emailOrOpts === true, autoEmail: false, allowResend: false };
  const wantMail = opts.email || opts.autoEmail;

  const bill = await model().findById(id)
    .populate('supplier', 'name')
    .populate('purchaseOrder', 'number date grandTotal paymentTerms paymentTermDays receiptStatus status')
    .populate('grns', 'number')
    .populate('lines.item', 'sku name')
    .lean();
  if (!bill) throw notFound('Bill not found.');
  if (!bill.plant || !eligible.includes(bill.status)) throw conflict('Only an open bill with a plant can be sent to Accounts.');
  const address = accountsMailbox(bill);
  if (opts.email && !isEmail(address)) throw conflict('Configure the Accounts mailbox for this plant first.');

  let env = null;
  let smtp = null;
  let mailSkipReason = null;
  if (wantMail && isEmail(address)) {
    try {
      env = await envelope({ actor, to: [address], plant: bill.plant });
    } catch (err) {
      const national = await isNationalPlant(bill.plant).catch(() => false);
      smtp = smtpConfigFor({ national });
      if (!smtp) {
        if (opts.email && !opts.autoEmail) throw err;
        mailSkipReason = err?.message || 'Connect Gmail in My profile or configure SMTP to send automatic emails.';
      }
    }
  }

  const now = new Date();
  const gate = opts.allowResend
    ? { _id: bill._id, status: bill.status }
    : { _id: bill._id, status: bill.status, ...(opts.email ? { accountsMailedAt: null, accountsMailPending: null } : { accountsSentAt: null }) };
  const set = { accountsSentAt: bill.accountsSentAt || now, accountsSentBy: bill.accountsSentBy || actor._id };
  if (opts.allowResend) {
    set.accountsSentAt = now;
    set.accountsSentBy = actor._id;
  }
  if (wantMail && (env || smtp)) set.accountsMailPending = now;
  const locked = await model().updateOne(gate, { $set: set });
  if (!locked.modifiedCount) throw conflict('Already sent or the bill changed. Refresh before trying again.');

  await recordAudit({
    action: 'UPDATE',
    module: 'accounts',
    entityType: 'VendorBill',
    entityId: bill._id,
    entityNumber: bill.number,
    actor,
    message: opts.allowResend ? 'Updated vendor bill / rate variance forwarded to Accounts for review' : 'Forwarded to Accounts for review',
  });
  await notifyAccountsInApp(bill, actor);

  let mailStatus = wantMail ? 'SKIPPED' : 'NONE';
  let mailNote = mailSkipReason;
  if (wantMail && (env || smtp)) {
    const content = buildAccountsEmailContent(bill);
    try {
      if (env) {
        await sendAndLog({
          actor, env, plant: bill.plant, entityType: 'VendorBill', entityId: bill._id, entityNumber: bill.number,
          templateCode: 'BILL_ACCOUNTS', subject: content.subject, text: content.text, html: content.html,
        });
      } else {
        await sendViaSmtp({ smtp, to: address, subject: content.subject, text: content.text, html: content.html, bill, actor });
      }
      await model().updateOne({ _id: id, accountsMailPending: now }, { $set: { accountsMailedAt: new Date() }, $unset: { accountsMailPending: 1 } });
      mailStatus = 'SENT';
      mailNote = `Emailed ${address}`;
    } catch (error) {
      await model().updateOne({ _id: id, accountsMailPending: now }, { $unset: { accountsMailPending: 1 } });
      if (opts.email && !opts.autoEmail) {
        const detail = error?.expose && error?.message ? error.message : 'Email failed. Check Mail history before retrying.';
        throw conflict(`Bill forwarded in the ERP. ${detail}`);
      }
      mailStatus = 'FAILED';
      mailNote = error?.message || 'Automatic email failed — retry using Email Accounts.';
    }
  }

  const info = await handoffInfo(id);
  return { ...info, mailStatus, ...(mailNote ? { mailNote } : {}) };
}

export async function accountsInbox() {
  const rows = await model().find({ accountsSentAt: { $ne: null }, status: { $in: eligible } })
    .select('number supplierBillNo supplierBillDate date dueDate billingMode paymentTerm supplier purchaseOrder grns subTotal taxTotal grandTotal invoiceTotal match accountsSentAt accountsMailedAt createdBy status')
    .sort({ accountsSentAt: -1 }).limit(100)
    .populate('supplier', 'name')
    .populate('purchaseOrder', 'number paymentTerms paymentTermDays grandTotal receiptStatus')
    .populate('grns', 'number')
    .populate('createdBy', 'name')
    .lean();
  if (!rows.length || !mongoose.models.FileAsset) return rows;
  const counts = new Map();
  const agg = await mongoose.models.FileAsset.aggregate([
    { $match: { entityType: 'VendorBill', entityId: { $in: rows.map((r) => r._id) } } },
    { $group: { _id: '$entityId', n: { $sum: 1 } } },
  ]);
  for (const a of agg) counts.set(String(a._id), a.n);
  return rows.map((r) => ({ ...r, evidenceCount: counts.get(String(r._id)) || 0 }));
}
