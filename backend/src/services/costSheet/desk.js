import mongoose from 'mongoose';
import { amountInWordsIN } from './engine.js';

/**
 * The costing desk's views over cost sheets (round 67):
 *
 *   sheetSources     earlier cost sheets to start a new one from (a similar panel costed before)
 *   inquiriesToCost  order inquiries with lines on the costing desk, open work first
 *   inquirySummary   one inquiry, every line's costing — the workbook's "Summary" sheet: raw
 *                    material, labour, cost, margin, price, total, gain and the total in words
 *
 * Cost figures: the routes give these to the costing desk only (costing.update / costing.approve /
 * profit.read) — Sales sees prices through the inquiry itself, never the cost.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const isId = (v) => /^[a-f0-9]{24}$/i.test(S(v));
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const notFound = (m) => Object.assign(new Error(m), { status: 404, statusCode: 404, expose: true, code: 'NOT_FOUND' });
const rx = (q) => new RegExp(String(q).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

const latestOf = (r) => (r.versions?.length ? r.versions[r.versions.length - 1] : null);

export async function sheetSources({ q, limit = 30 } = {}) {
  const f = { 'versions.basis': 'SHEET' };
  if (q) f.$or = [{ number: rx(q) }, { productName: rx(q) }, { productCode: rx(q) }, { customerName: rx(q) }, { 'versions.sheetSummary.title': rx(q) }];
  const rows = await M('CostingRequest').find(f).sort({ updatedAt: -1 }).limit(Math.min(Number(limit) || 30, 100))
    .select('number productName productCode customerName quantity status versions.version versions.basis versions.sheetSummary versions.preparedAt versions.preparedByName versions.sent').lean();
  return rows.map((r) => {
    const v = [...(r.versions || [])].reverse().find((x) => x.basis === 'SHEET');
    return v && {
      _id: r._id, number: r.number, productName: r.productName, productCode: r.productCode, customerName: r.customerName, status: r.status,
      version: v.version, sent: Boolean(v.sent), title: v.sheetSummary?.title || r.productName, rmCost: v.sheetSummary?.rmCost ?? null,
      sections: v.sheetSummary?.sections ?? null, lines: v.sheetSummary?.lines ?? null, preparedAt: v.preparedAt, preparedByName: v.preparedByName,
    };
  }).filter(Boolean);
}

/** The sheet of one version (for "start from this one"). */
export async function sheetOf({ id, version }) {
  if (!isId(id)) throw notFound('Costing request not found.');
  const r = await M('CostingRequest').findById(id).select('number productName versions').lean();
  if (!r) throw notFound('Costing request not found.');
  const v = version ? r.versions.find((x) => x.version === Number(version)) : [...r.versions].reverse().find((x) => x.basis === 'SHEET');
  if (!v?.sheet) throw notFound(`${r.number} has no cost sheet${version ? ` in v${version}` : ''}.`);
  return { number: r.number, version: v.version, sheet: v.sheet, markupPct: v.markupPct, roundTo: v.roundTo ?? 0, heads: v.heads, title: v.sheetSummary?.title || r.productName };
}

const OPEN = ['SUBMITTED', 'IN_PROGRESS', 'REVISION_REQUESTED'];

/** Inquiries with lines on the costing desk. */
export async function inquiriesToCost({ tab = 'OPEN', q } = {}) {
  const reqs = await M('CostingRequest').find({ inquiry: { $ne: null } }).select('inquiry status versions.version versions.sent').lean();
  const byInq = new Map();
  for (const r of reqs) {
    const k = S(r.inquiry);
    const e = byInq.get(k) || { open: 0, drafted: 0, sent: 0, closed: 0, total: 0 };
    e.total += 1;
    if (OPEN.includes(r.status)) { e.open += 1; if (latestOf(r) && !latestOf(r).sent) e.drafted += 1; } else if (['COSTED', 'ACCEPTED'].includes(r.status)) e.sent += 1; else e.closed += 1;
    byInq.set(k, e);
  }
  if (!byInq.size) return [];
  const f = { _id: { $in: [...byInq.keys()].map((x) => new mongoose.Types.ObjectId(x)) } };
  if (q) f.$or = [{ number: rx(q) }, { title: rx(q) }, { customerName: rx(q) }];
  const inqs = await M('OrderInquiry').find(f).select('number title customerName status requiredBy priority lines.description lines.quantity createdAt ownerName').sort({ createdAt: -1 }).limit(300).lean();
  return inqs.map((i) => ({ _id: i._id, number: i.number, title: i.title, customerName: i.customerName, status: i.status, requiredBy: i.requiredBy, priority: i.priority, ownerName: i.ownerName, lines: (i.lines || []).length, costing: byInq.get(S(i._id)) }))
    .filter((i) => (tab === 'OPEN' ? i.costing.open > 0 : tab === 'DONE' ? i.costing.open === 0 : true));
}

/**
 * The inquiry's costing summary (the workbook's Summary sheet): each line at its latest costing
 * version — the one being worked on, or the one sent — with what it is built from.
 */
export async function inquirySummary(inquiryId) {
  if (!isId(inquiryId)) throw notFound('Order inquiry not found.');
  const inq = await M('OrderInquiry').findById(inquiryId).select('number title customerName status lines requiredBy priority ownerName').lean();
  if (!inq) throw notFound('Order inquiry not found.');
  const ids = (inq.lines || []).map((l) => l.costingRequest).filter(Boolean);
  const reqs = new Map((ids.length ? await M('CostingRequest').find({ _id: { $in: ids } }).select('number status quantity assignedToName sentVersion versions.version versions.basis versions.heads versions.unitCost versions.markupPct versions.unitPrice versions.minimumPrice versions.roundTo versions.sent versions.sheetSummary versions.preparedAt versions.preparedByName').lean() : [])
    .map((r) => [S(r._id), r]));
  const lines = (inq.lines || []).map((l) => {
    const r = l.costingRequest ? reqs.get(S(l.costingRequest)) : null;
    const v = r ? latestOf(r) : null;
    const head = (k) => r2(v?.heads?.find((h) => h.key === k)?.amount || 0);
    const qty = Number(l.quantity) || 0;
    const row = {
      lineId: l._id, description: l.description, productCode: l.productCode || null, product: l.product || null, quantity: qty, uom: l.uom,
      costing: r ? { _id: r._id, number: r.number, status: r.status, assignedToName: r.assignedToName || null, version: v?.version ?? null, sent: Boolean(v?.sent), basis: v?.basis || null, preparedAt: v?.preparedAt || null } : null,
    };
    if (!v) return row;
    const material = head('material'); const labour = head('labour');
    const other = r2(v.unitCost - material - labour);
    const total = r2(v.unitPrice * qty); const cost = r2(v.unitCost * qty);
    return {
      ...row,
      title: v.sheetSummary?.title || l.description,
      material, labour, other, unitCost: r2(v.unitCost), markupPct: v.markupPct, roundTo: v.roundTo ?? 0,
      unitPrice: r2(v.unitPrice), minimumPrice: r2(v.minimumPrice), total, cost, gain: r2(total - cost),
      gainPctOnPrice: total > 0 ? r2(((total - cost) / total) * 100) : 0,
      labourDays: v.sheetSummary?.labourDays ?? null, labourRate: v.sheetSummary?.labourRate ?? null, warnings: v.sheetSummary?.warnings ?? 0,
    };
  });
  const costed = lines.filter((l) => l.unitPrice != null);
  const sum = (k) => r2(costed.reduce((t, l) => t + (k === 'material' || k === 'labour' || k === 'other' ? l[k] * l.quantity : l[k]), 0));
  const totals = { material: sum('material'), labour: sum('labour'), other: sum('other'), cost: sum('cost'), total: sum('total'), gain: sum('gain') };
  totals.gainPctOnPrice = totals.total > 0 ? r2((totals.gain / totals.total) * 100) : 0;
  totals.labourDays = r2(costed.reduce((t, l) => t + (Number(l.labourDays) || 0) * l.quantity, 0));
  return {
    inquiry: { _id: inq._id, number: inq.number, title: inq.title, customerName: inq.customerName, status: inq.status, requiredBy: inq.requiredBy, priority: inq.priority, ownerName: inq.ownerName },
    lines, totals,
    complete: lines.length > 0 && costed.length === lines.length,
    allSent: lines.length > 0 && lines.every((l) => l.costing?.sent),
    totalInWords: amountInWordsIN(totals.total),
  };
}

export default { sheetSources, sheetOf, inquiriesToCost, inquirySummary };
