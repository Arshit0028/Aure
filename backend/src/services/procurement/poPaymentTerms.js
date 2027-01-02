import mongoose from 'mongoose';
import { withTransaction } from '../../config/db.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { nextNumber } from '../numberSeries.js';
import { recordAudit } from '../audit.js';
import { splitTotals } from '../purchaseTax.js';
import { positionOf } from './poPosition.js';

/**
 * PO Payment Terms Tracker & PO-driven Vendor Billing.
 *
 * Tracks the payment terms of every issued Purchase Order (advance, partial/full
 * delivery, credit days, retention), calculates each milestone's exact ₹ value
 * and due date, and creates Vendor Bills directly from the PO — whether the PO is
 * newly approved (advance), partially received, or fully received — forwarding
 * straight to Finance and auto-emailing accounts@nemrgroup.com.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const paise = (n) => Math.round((Number(n) || 0) * 100);
const addDays = (date, days) => {
  const base = date ? new Date(date) : new Date();
  const d = Number.isFinite(base.getTime()) ? base : new Date();
  return new Date(d.getTime() + (Number(days) || 0) * 864e5);
};

const ISSUED_PO_STATUSES = ['APPROVED', 'RELEASED', 'PARTIAL', 'COMPLETED'];

function classifyTrigger(text = '') {
  const t = String(text || '').toLowerCase();
  if (/retention|pbg|warranty|commissioning|installation|handover|testing|completion/.test(t)) return 'RETENTION';
  if (/advance|with\s+po|along\s+with|order\s+confirm|against\s+pi|proforma|before\s+dispatch|prior\s+to\s+dispatch|immediate/.test(t)) return 'ADVANCE';
  if (/\d+\s*days?|net\s*\d+|credit|after\s+receipt|from\s+(?:date\s+of\s+)?(?:invoice|bill|delivery|grn|receipt)/.test(t)) return 'CREDIT';
  if (/delivery|receipt|grn|dispatch|supply|site|cod|material/.test(t)) return 'ON_RECEIPT';
  return 'ON_RECEIPT';
}

function extractDays(text = '', fallbackDays = null) {
  const m = String(text || '').match(/(?:within|net|after|credit\s*of)?\s*(\d{1,3})\s*days?/i);
  if (m) return Number(m[1]);
  if (/immediate|advance|cod|against\s+pi|before\s+dispatch/i.test(String(text || ''))) return 0;
  return fallbackDays != null && Number.isFinite(Number(fallbackDays)) ? Number(fallbackDays) : null;
}

function cleanLabel(raw, pct, trigger, days) {
  const cleaned = String(raw || '')
    .replace(/^(?:and|&|\+|balance|remaining|rest)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned && cleaned.length >= 4) {
    return cleaned.length > 90 ? `${cleaned.slice(0, 87)}…` : cleaned;
  }
  const suffix = trigger === 'ADVANCE' ? 'Advance with PO'
    : trigger === 'RETENTION' ? 'Retention / Commissioning'
      : trigger === 'CREDIT' && days ? `Credit (${days} days)`
        : 'Against delivery / receipt';
  return `${pct}% ${suffix}`;
}

/**
 * Pure: parses `po.paymentTerms` + `po.paymentTermDays` into an ordered list of
 * payment milestones whose amounts reconcile to `po.grandTotal` to the exact paise.
 */
export function parsePaymentSchedule(po, { latestReceiptDate = null } = {}) {
  const grandTotal = r2(po?.grandTotal || 0);
  const termText = String(po?.paymentTerms || '').trim();
  const defaultDays = po?.paymentTermDays != null && Number.isFinite(Number(po.paymentTermDays))
    ? Math.max(0, Math.round(Number(po.paymentTermDays)))
    : null;
  const poBaseDate = po?.approvedAt || po?.date || po?.createdAt || new Date();
  const receiptBaseDate = latestReceiptDate || po?.expectedDate || poBaseDate;

  const rawClauses = termText
    ? termText
      .split(/(?:,|;|\band\b|&|\+|\n|\.(?=\s*(?:\d|balance|remaining|rest)))/i)
      .map((s) => s.trim())
      .filter(Boolean)
    : [];

  const parsed = [];
  let sumPct = 0;
  for (const clause of rawClauses) {
    const pctMatch = clause.match(/(\d{1,3}(?:\.\d{1,2})?)\s*%/);
    if (pctMatch) {
      const pct = r2(Number(pctMatch[1]));
      if (pct > 0 && pct <= 100) {
        const trigger = classifyTrigger(clause);
        const days = extractDays(clause, trigger === 'ADVANCE' ? 0 : defaultDays);
        parsed.push({
          percentage: pct,
          trigger,
          creditDays: days ?? 0,
          label: cleanLabel(clause, pct, trigger, days),
        });
        sumPct = r2(sumPct + pct);
      }
    } else if (/^(?:balance|remaining|rest)\b/i.test(clause) && parsed.length > 0 && sumPct < 100) {
      const remPct = r2(100 - sumPct);
      const trigger = classifyTrigger(clause);
      const days = extractDays(clause, trigger === 'ADVANCE' ? 0 : defaultDays);
      parsed.push({
        percentage: remPct,
        trigger,
        creditDays: days ?? 0,
        label: cleanLabel(`${remPct}% ${clause}`, remPct, trigger, days),
      });
      sumPct = 100;
    }
  }

  /* If text had e.g. "30% advance" without stating the balance, add the remaining 70%. */
  if (parsed.length > 0 && sumPct < 99.99) {
    const remPct = r2(100 - sumPct);
    const trigger = defaultDays && defaultDays > 0 ? 'CREDIT' : 'ON_RECEIPT';
    const days = defaultDays ?? 0;
    parsed.push({
      percentage: remPct,
      trigger,
      creditDays: days,
      label: cleanLabel('', remPct, trigger, days),
    });
    sumPct = 100;
  }

  /* Fallback: single 100% milestone when no % breakdown is present (or percentages exceeded 100%). */
  const milestones = parsed.length > 0 && sumPct <= 100.05
    ? parsed
    : (() => {
      const trigger = termText ? classifyTrigger(termText) : (defaultDays && defaultDays > 0 ? 'CREDIT' : 'ON_RECEIPT');
      const days = extractDays(termText, defaultDays) ?? 0;
      const label = termText
        ? (termText.length > 90 ? `${termText.slice(0, 87)}…` : termText)
        : (days > 0 ? `100% within ${days} days` : '100% against delivery / PO');
      return [{ percentage: 100, trigger, creditDays: days, label }];
    })();

  /* Allocate exact paise so milestone amounts always sum to grandTotal exactly. */
  const totalPaise = paise(grandTotal);
  let assignedPaise = 0;
  return milestones.map((m, idx) => {
    const isLast = idx === milestones.length - 1;
    const sharePaise = isLast ? Math.max(0, totalPaise - assignedPaise) : Math.round(totalPaise * (m.percentage / 100));
    assignedPaise += sharePaise;
    const base = m.trigger === 'ADVANCE' ? poBaseDate : receiptBaseDate;
    const dueDate = addDays(base, m.creditDays);
    return {
      index: idx,
      label: m.label,
      percentage: m.percentage,
      trigger: m.trigger,
      creditDays: m.creditDays,
      amount: r2(sharePaise / 100),
      dueDate: dueDate.toISOString(),
    };
  });
}

function summarizePoTerms({ po, bills = [], grns = [], evidenceCounts = new Map(), position = null }) {
  const activeBills = bills.filter((b) => !['CANCELLED', 'REJECTED'].includes(b.status));
  const postedGrns = grns.filter((g) => g.status === 'POSTED');
  const latestReceiptDate = postedGrns.length
    ? postedGrns.reduce((max, g) => {
      const t = new Date(g.postedAt || g.date || g.createdAt || 0).getTime();
      return t > max ? t : max;
    }, 0)
    : null;

  const schedule = parsePaymentSchedule(po, { latestReceiptDate: latestReceiptDate ? new Date(latestReceiptDate) : null });
  const grandTotal = r2(po.grandTotal || 0);
  const totalOrderedQty = (po.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0);
  const totalReceivedQty = position
    ? (position.lines || []).reduce((s, l) => s + Number(l.accepted || 0), 0)
    : (po.lines || []).reduce((s, l) => s + Number(l.receivedQty || 0), 0);
  const receivedPct = totalOrderedQty > 0 ? Math.min(100, r2((totalReceivedQty / totalOrderedQty) * 100)) : 0;
  const receiptState = position?.receiptState || (po.receiptStatus === 'RECEIVED' ? 'RECEIVED' : po.receiptStatus === 'PARTIAL' ? 'PARTIAL' : 'OPEN');

  const totalBilled = r2(activeBills.reduce((s, b) => s + Number(b.grandTotal || 0), 0));
  const totalPostedBilled = r2(activeBills.filter((b) => ['POSTED', 'PARTIAL', 'CLOSED', 'COMPLETED'].includes(b.status)).reduce((s, b) => s + Number(b.grandTotal || 0), 0));
  const totalPaid = r2(activeBills.reduce((s, b) => s + Number(b.amountPaid || 0), 0));
  const totalOutstanding = r2(activeBills.filter((b) => ['POSTED', 'PARTIAL'].includes(b.status)).reduce((s, b) => s + Number(b.outstanding || 0), 0));
  const balanceToBill = r2(Math.max(0, grandTotal - totalBilled));
  const now = Date.now();

  /* Match milestones to linked VendorBills (by explicit milestoneIndex first, else cumulative billed). */
  const usedBillIds = new Set();
  let remainingBilledPool = totalBilled;
  const milestones = schedule.map((m) => {
    const direct = activeBills.find((b) => b.paymentTerm?.milestoneIndex === m.index && !usedBillIds.has(S(b._id)));
    if (direct) usedBillIds.add(S(direct._id));

    let status = 'UPCOMING';
    let billedAmount = 0;
    let paidAmount = 0;
    if (direct) {
      billedAmount = r2(direct.grandTotal || 0);
      paidAmount = r2(direct.amountPaid || 0);
      remainingBilledPool = r2(Math.max(0, remainingBilledPool - billedAmount));
      status = direct.status === 'CLOSED' || (['POSTED', 'PARTIAL'].includes(direct.status) && Number(direct.outstanding || 0) <= 0.01)
        ? 'PAID'
        : 'BILLED';
    } else if (remainingBilledPool >= m.amount - 1 && m.amount > 0) {
      billedAmount = m.amount;
      remainingBilledPool = r2(Math.max(0, remainingBilledPool - m.amount));
      status = totalPaid >= totalBilled - 1 && totalBilled > 0 ? 'PAID' : 'BILLED';
    } else {
      const isDueNow =
        m.trigger === 'ADVANCE'
        || (m.trigger === 'ON_RECEIPT' && (receivedPct > 0 || receiptState !== 'OPEN'))
        || (m.trigger === 'CREDIT' && (receivedPct > 0 || new Date(m.dueDate).getTime() <= now))
        || (m.trigger === 'RETENTION' && receiptState === 'RECEIVED')
        || new Date(m.dueDate).getTime() <= now;
      status = isDueNow ? 'DUE' : 'UPCOMING';
    }
    const overdue = (status === 'DUE' || (status === 'BILLED' && direct && Number(direct.outstanding || 0) > 0.01))
      && m.dueDate && new Date(m.dueDate).getTime() < now;

    return {
      ...m,
      status,
      overdue,
      billedAmount,
      paidAmount,
      bill: direct ? {
        _id: direct._id,
        number: direct.number,
        supplierBillNo: direct.supplierBillNo || null,
        status: direct.status,
        grandTotal: r2(direct.grandTotal || 0),
        amountPaid: r2(direct.amountPaid || 0),
        outstanding: r2(direct.outstanding || 0),
        accountsSentAt: direct.accountsSentAt || null,
        accountsMailedAt: direct.accountsMailedAt || null,
        evidenceCount: evidenceCounts.get(S(direct._id)) || 0,
      } : null,
    };
  });

  const nextDue = milestones.find((m) => m.status === 'DUE') || milestones.find((m) => m.status === 'UPCOMING') || null;
  const hasOverdue = milestones.some((m) => m.overdue) || activeBills.some((b) => ['POSTED', 'PARTIAL'].includes(b.status) && Number(b.outstanding || 0) > 0.01 && b.dueDate && new Date(b.dueDate).getTime() < now);

  return {
    purchaseOrder: {
      _id: po._id,
      number: po.number,
      date: po.date,
      approvedAt: po.approvedAt || null,
      expectedDate: po.expectedDate || null,
      status: po.status,
      receiptStatus: po.receiptStatus || 'NOT_RECEIVED',
      receiptState,
      receivedPct,
      billingStatus: po.billingStatus || 'NOT_BILLED',
      paymentTerms: po.paymentTerms || '',
      paymentTermDays: po.paymentTermDays ?? null,
      supplier: po.supplier,
      grandTotal,
      subTotal: r2(po.subTotal || 0),
      taxTotal: r2(po.taxTotal || 0),
    },
    totals: {
      poGrandTotal: grandTotal,
      totalBilled,
      totalPostedBilled,
      totalPaid,
      totalOutstanding,
      balanceToBill,
      receivedPct,
    },
    milestones,
    nextDue,
    hasOverdue,
    bills: activeBills.map((b) => ({
      _id: b._id,
      number: b.number,
      supplierBillNo: b.supplierBillNo || null,
      date: b.date,
      dueDate: b.dueDate || null,
      status: b.status,
      billingMode: b.billingMode || 'GRN_MATCH',
      paymentTerm: b.paymentTerm || null,
      grandTotal: r2(b.grandTotal || 0),
      amountPaid: r2(b.amountPaid || 0),
      outstanding: r2(b.outstanding || 0),
      accountsSentAt: b.accountsSentAt || null,
      accountsMailedAt: b.accountsMailedAt || null,
      evidenceCount: evidenceCounts.get(S(b._id)) || 0,
    })),
  };
}

export async function poPaymentSchedule(poId) {
  if (!isId(poId)) throw notFound('Purchase order not found.');
  const { po, facts, position } = await positionOf(poId);
  const bills = await M('VendorBill').find({ purchaseOrder: po._id, status: { $nin: ['CANCELLED', 'REJECTED'] } })
    .select('number supplierBillNo date dueDate status billingMode paymentTerm grandTotal amountPaid outstanding accountsSentAt accountsMailedAt match')
    .sort({ date: 1, _id: 1 })
    .lean();
  const billIds = bills.map((b) => b._id);
  const evidenceCounts = new Map();
  if (billIds.length && M('FileAsset')) {
    const rows = await M('FileAsset').aggregate([
      { $match: { entityType: 'VendorBill', entityId: { $in: billIds } } },
      { $group: { _id: '$entityId', count: { $sum: 1 } } },
    ]);
    for (const r of rows) evidenceCounts.set(S(r._id), r.count);
  }
  return summarizePoTerms({ po, bills, grns: facts.grns || [], evidenceCounts, position });
}

export async function listPoPaymentTerms({ view = 'all', supplier, search, limit = 100 } = {}) {
  const PO = M('PurchaseOrder');
  const filter = { status: { $in: ISSUED_PO_STATUSES } };
  if (supplier && isId(supplier)) filter.supplier = new mongoose.Types.ObjectId(supplier);
  const term = String(search || '').trim().slice(0, 60);
  if (term) {
    const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const supIds = M('Supplier')
      ? (await M('Supplier').find({ $or: [{ name: rx }, { code: rx }] }).select('_id').limit(50).lean()).map((s) => s._id)
      : [];
    filter.$or = [{ number: rx }, { paymentTerms: rx }, ...(supIds.length ? [{ supplier: { $in: supIds } }] : [])];
  }
  const max = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
  const pos = await PO.find(filter)
    .sort({ date: -1, createdAt: -1 })
    .limit(max)
    .select('number date approvedAt expectedDate status receiptStatus billingStatus paymentTerms paymentTermDays supplier subTotal taxTotal grandTotal lines.quantity lines.receivedQty')
    .populate('supplier', 'code name paymentTerms paymentTermDays')
    .lean();

  if (!pos.length) {
    return { rows: [], summary: { totalPos: 0, dueMilestones: 0, overduePos: 0, totalPoValue: 0, totalBilled: 0, totalPaid: 0, balanceToBill: 0 } };
  }
  const poIds = pos.map((p) => p._id);
  const [bills, grns] = await Promise.all([
    M('VendorBill').find({ purchaseOrder: { $in: poIds }, status: { $nin: ['CANCELLED', 'REJECTED'] } })
      .select('purchaseOrder number supplierBillNo date dueDate status billingMode paymentTerm grandTotal amountPaid outstanding accountsSentAt accountsMailedAt')
      .lean(),
    M('Grn').find({ purchaseOrder: { $in: poIds }, status: 'POSTED' })
      .select('purchaseOrder date postedAt status')
      .lean(),
  ]);
  const billIds = bills.map((b) => b._id);
  const evidenceCounts = new Map();
  if (billIds.length && M('FileAsset')) {
    const agg = await M('FileAsset').aggregate([
      { $match: { entityType: 'VendorBill', entityId: { $in: billIds } } },
      { $group: { _id: '$entityId', count: { $sum: 1 } } },
    ]);
    for (const r of agg) evidenceCounts.set(S(r._id), r.count);
  }
  const billsByPo = new Map();
  for (const b of bills) {
    const k = S(b.purchaseOrder);
    if (!billsByPo.has(k)) billsByPo.set(k, []);
    billsByPo.get(k).push(b);
  }
  const grnsByPo = new Map();
  for (const g of grns) {
    const k = S(g.purchaseOrder);
    if (!grnsByPo.has(k)) grnsByPo.set(k, []);
    grnsByPo.get(k).push(g);
  }

  let rows = pos.map((po) => summarizePoTerms({
    po,
    bills: billsByPo.get(S(po._id)) || [],
    grns: grnsByPo.get(S(po._id)) || [],
    evidenceCounts,
  }));

  const summary = {
    totalPos: rows.length,
    dueMilestones: rows.reduce((s, r) => s + r.milestones.filter((m) => m.status === 'DUE').length, 0),
    overduePos: rows.filter((r) => r.hasOverdue).length,
    totalPoValue: r2(rows.reduce((s, r) => s + r.totals.poGrandTotal, 0)),
    totalBilled: r2(rows.reduce((s, r) => s + r.totals.totalBilled, 0)),
    totalPaid: r2(rows.reduce((s, r) => s + r.totals.totalPaid, 0)),
    balanceToBill: r2(rows.reduce((s, r) => s + r.totals.balanceToBill, 0)),
  };

  if (view === 'due') rows = rows.filter((r) => r.milestones.some((m) => m.status === 'DUE') || r.hasOverdue);
  else if (view === 'unbilled') rows = rows.filter((r) => r.totals.balanceToBill > 1);
  else if (view === 'overdue') rows = rows.filter((r) => r.hasOverdue);
  else if (view === 'partial') rows = rows.filter((r) => r.purchaseOrder.receiptState === 'PARTIAL' && r.totals.balanceToBill > 1);

  return { rows, summary };
}

/**
 * Auto-creates a Vendor Bill directly from a Purchase Order based on its payment terms
 * (advance, partial delivery, full delivery, credit milestone, or custom %), calculates
 * exact line taxable/GST totals, forwards to Finance Accounts Inbox, and auto-emails
 * accounts@nemrgroup.com.
 */
export async function createBillFromPoTerm({
  poId,
  milestoneIndex = null,
  percentage = null,
  amount = null,
  supplierBillNo = '',
  supplierBillDate = null,
  dueDate = null,
  remarks = '',
  sendToAccounts = true,
  actor,
  tx = withTransaction,
}) {
  if (!isId(poId)) throw notFound('Purchase order not found.');
  const bill = await tx(async (session) => {
    const po = await M('PurchaseOrder').findById(poId)
      .populate('supplier', 'name paymentTermDays paymentTerms')
      .populate('lines.item', 'sku name hsnSac')
      .session(session)
      .lean();
    if (!po) throw notFound('Purchase order not found.');
    if (!ISSUED_PO_STATUSES.includes(po.status)) {
      throw conflict(`${po.number} is ${String(po.status).toLowerCase().replace(/_/g, ' ')} — only approved/issued POs can generate a payment-term vendor bill.`);
    }
    const poTotal = r2(po.grandTotal || 0);
    if (!(poTotal > 0)) throw badRequest(`${po.number} has zero total value.`);

    const existingBills = await M('VendorBill').find({
      purchaseOrder: po._id,
      status: { $nin: ['CANCELLED', 'REJECTED'] },
    }).select('number grandTotal paymentTerm').session(session).lean();
    const alreadyBilled = r2(existingBills.reduce((s, b) => s + Number(b.grandTotal || 0), 0));
    const remainingPo = r2(Math.max(0, poTotal - alreadyBilled));

    const schedule = parsePaymentSchedule(po);
    let chosen = null;
    if (milestoneIndex != null && milestoneIndex !== '') {
      const idx = Number(milestoneIndex);
      chosen = schedule.find((m) => m.index === idx) || null;
      if (!chosen) throw badRequest(`Milestone #${idx + 1} does not exist on ${po.number}.`);
      const dupMilestone = existingBills.find((b) => b.paymentTerm?.milestoneIndex === idx);
      if (dupMilestone) {
        throw conflict(`Payment term milestone "${chosen.label}" is already billed as ${dupMilestone.number}.`);
      }
    }

    let targetPct = null;
    let targetAmount = null;
    if (amount != null && amount !== '' && Number(amount) > 0) {
      targetAmount = r2(Number(amount));
      targetPct = r2((targetAmount / poTotal) * 100);
    } else if (percentage != null && percentage !== '' && Number(percentage) > 0) {
      targetPct = r2(Number(percentage));
      if (targetPct > 100.01) throw badRequest('Percentage cannot exceed 100% of the PO total.');
      targetAmount = r2(poTotal * (targetPct / 100));
    } else if (chosen) {
      targetPct = chosen.percentage;
      targetAmount = chosen.amount;
    } else {
      if (!(remainingPo > 0.01)) {
        throw conflict(`${po.number} is already fully billed (₹${alreadyBilled} of ₹${poTotal}).`);
      }
      targetAmount = remainingPo;
      targetPct = r2((remainingPo / poTotal) * 100);
    }

    if (!(targetAmount > 0)) throw badRequest('Bill amount must be greater than zero.');
    if (targetAmount > remainingPo + 1) {
      throw conflict(`Bill amount ₹${targetAmount} exceeds remaining unbilled PO balance ₹${remainingPo} (PO total ₹${poTotal}, already billed ₹${alreadyBilled}).`);
    }

    const billNoRaw = String(supplierBillNo || '').trim();
    const suffix = chosen ? `M${chosen.index + 1}` : `B${existingBills.length + 1}`;
    const resolvedBillNo = billNoRaw || `PO-TERM/${po.number}/${suffix}`;
    const rx = new RegExp(`^\\s*${resolvedBillNo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
    const dupNo = await M('VendorBill').findOne({
      supplier: po.supplier?._id || po.supplier,
      supplierBillNo: rx,
      status: { $nin: ['CANCELLED', 'REJECTED'] },
    }).select('number').session(session).lean();
    if (dupNo) throw conflict(`Supplier invoice / reference ${resolvedBillNo} is already booked as ${dupNo.number}.`);

    const ratio = targetAmount / poTotal;
    const termLabel = chosen?.label || `${targetPct}% against PO ${po.number}`;
    const termTrigger = chosen?.trigger || 'CUSTOM';
    const termDays = chosen?.creditDays ?? (po.paymentTermDays ?? po.supplier?.paymentTermDays ?? 0);

    const rawLines = (po.lines || []).map((pl) => {
      const scaledQty = r3(Math.max(0.001, Number(pl.quantity || 0) * ratio));
      return {
        item: pl.item?._id || pl.item,
        description: pl.description || pl.item?.name || 'PO Item',
        hsnSac: pl.hsnSac || pl.item?.hsnSac || undefined,
        uom: pl.uom || undefined,
        quantity: scaledQty,
        rate: Number(pl.rate || 0),
        poRate: Number(pl.rate || 0),
        rateVariance: 0,
        discountPct: Number(pl.discountPct || 0),
        taxRate: Number(pl.taxRate || 0),
        remarks: `${termLabel} (${targetPct}% of ${po.number})`,
      };
    });
    const scaledFreight = r2(Number(po.freight || 0) * ratio);
    const scaledOther = r2(Number(po.otherCharges || 0) * ratio);
    const totals = splitTotals(rawLines, po.supplyType || null, { freight: scaledFreight, otherCharges: scaledOther });
    const diffToTarget = r2(targetAmount - totals.grandTotal);
    const adjustedRoundOff = r2(totals.roundOff + diffToTarget);
    const finalGrandTotal = r2(totals.grandTotal + diffToTarget);

    const invDate = supplierBillDate ? new Date(supplierBillDate) : new Date();
    const computedDue = dueDate
      ? new Date(dueDate)
      : chosen?.dueDate
        ? new Date(chosen.dueDate)
        : addDays(invDate, termDays);

    const [created] = await M('VendorBill').create([{
      number: await nextNumber('VendorBill'),
      ...(po.plant ? { plant: po.plant?._id || po.plant } : {}),
      supplier: po.supplier?._id || po.supplier,
      purchaseOrder: po._id,
      billingMode: 'PO_PAYMENT_TERM',
      paymentTerm: {
        milestoneIndex: chosen ? chosen.index : null,
        label: termLabel,
        percentage: targetPct,
        trigger: termTrigger,
        termText: po.paymentTerms || '',
        termDays,
        poGrandTotal: poTotal,
      },
      grns: [],
      supplierBillNo: resolvedBillNo,
      supplierBillDate: invDate,
      date: new Date(),
      dueDate: computedDue,
      lines: totals.lines,
      subTotal: totals.subTotal,
      discountTotal: totals.discountTotal,
      taxTotal: totals.taxTotal,
      cgstTotal: totals.cgstTotal,
      sgstTotal: totals.sgstTotal,
      igstTotal: totals.igstTotal,
      supplyType: totals.supplyType || po.supplyType,
      placeOfSupplyCode: po.placeOfSupplyCode,
      freight: scaledFreight,
      otherCharges: scaledOther,
      roundOff: adjustedRoundOff,
      grandTotal: finalGrandTotal,
      invoiceTotal: finalGrandTotal,
      amountPaid: 0,
      outstanding: finalGrandTotal,
      status: 'DRAFT',
      match: {
        status: 'MATCHED',
        checkedAt: new Date(),
        issues: [],
        priceVariance: 0,
      },
      remarks: [
        `Auto-created from ${po.number} (${termLabel})`,
        po.paymentTerms ? `PO Terms: ${po.paymentTerms}` : null,
        String(remarks || '').trim() || null,
      ].filter(Boolean).join(' · ').slice(0, 500),
      createdBy: actor?._id,
    }], { session });

    return created.toObject();
  });

  await recordAudit({
    action: 'CREATE',
    module: 'accounts',
    entityType: 'VendorBill',
    entityId: bill._id,
    entityNumber: bill.number,
    actor,
    message: `PO payment-term vendor bill ${bill.number} created (${bill.paymentTerm?.label || ''} · ₹${bill.grandTotal})`,
  });

  if (sendToAccounts !== false) {
    const { handoffBill } = await import('./accountsHandoff.js');
    const handoff = await handoffBill(bill._id, actor, { autoEmail: true });
    const fresh = await M('VendorBill').findById(bill._id).lean();
    return { ...(fresh || bill), handoff };
  }
  return bill;
}

export default { parsePaymentSchedule, poPaymentSchedule, listPoPaymentTerms, createBillFromPoTerm };
