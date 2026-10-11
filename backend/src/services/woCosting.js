import mongoose from 'mongoose';
import { WoCostSheet } from '../models/woCostSheet.js';
import { COST_HEADS, applyBasis } from './costing.js';
import { recordAudit } from './audit.js';

/**
 * Work-order cost sheet — who does what:
 *
 *   Production  decides the material (the work order's BOM). Not edited here.
 *   Purchase    states the rate of each material.
 *   Costing     states every other cost and finalises the sheet.
 *
 * Totals are computed the same way as the product cost sheet
 * (services/costing.js): amount and %-of-material heads first, works cost,
 * then %-of-works-cost heads. Quantities come live from the work order.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const E = (status, message, code) => Object.assign(new Error(message), { status, code, expose: true });

/** Every head except material, which is the line-by-line total. */
export const WO_HEADS = COST_HEADS.filter((h) => h.key !== 'material').map(({ key, label }) => ({ key, label }));
const HEAD_KEYS = new Set(WO_HEADS.map((h) => h.key));
const BASES = new Set(['AMOUNT', 'PCT_OF_MATERIAL', 'PCT_OF_WORKS_COST']);
const CLOSED = ['CANCELLED'];

const name = (u) => u?.name || u?.email || 'Unknown';

/** What the system already knows about a material's rate — shown as a hint, never used silently. */
function suggestion(item) {
  if (Number(item?.lastPurchaseRate) > 0) return { rate: Number(item.lastPurchaseRate), source: 'Last purchase rate' };
  if (Number(item?.movingAverageCost) > 0) return { rate: Number(item.movingAverageCost), source: 'Stock average cost' };
  if (Number(item?.standardCost) > 0) return { rate: Number(item.standardCost), source: 'Standard cost' };
  return null;
}

/**
 * Pure: lines + heads → totals. Exported for tests.
 * lines: [{ qty, rate|null }]   heads: [{ key, basis, value }]
 */
export function computeTotals({ lines = [], heads = [], quantity = 1 }) {
  const priced = lines.filter((l) => l.rate != null);
  const material = r2(priced.reduce((s, l) => s + Number(l.qty || 0) * Number(l.rate || 0), 0));
  const primary = heads.filter((h) => h.basis !== 'PCT_OF_WORKS_COST')
    .map((h) => ({ ...h, amount: applyBasis(h, { material, worksCost: 0 }) }));
  const worksCost = r2(material + primary.reduce((s, h) => s + h.amount, 0));
  const secondary = heads.filter((h) => h.basis === 'PCT_OF_WORKS_COST')
    .map((h) => ({ ...h, amount: applyBasis(h, { material, worksCost }) }));
  const amounts = new Map([...primary, ...secondary].map((h) => [h.key, h.amount]));
  const totalCost = r2(worksCost + secondary.reduce((s, h) => s + h.amount, 0));
  const q = Number(quantity) > 0 ? Number(quantity) : 1;
  return {
    material,
    heads: heads.map((h) => ({ ...h, amount: amounts.get(h.key) ?? 0 })),
    other: r2(totalCost - material),
    worksCost,
    totalCost,
    unitCost: r2(totalCost / q),
    pricedLines: priced.length,
    unpricedLines: lines.length - priced.length,
  };
}

/** The material the work order needs right now, as [{ item, qty }]. */
const liveMaterial = (wo) => (wo.components || [])
  .filter((c) => c.item && Number(c.requiredQty) > 0)
  .map((c) => ({ item: S(c.item), qty: r4(c.requiredQty) }));

const fingerprint = (rows) => rows.map((r) => `${r.item}:${r.qty}`).sort().join('|');

async function loadWo(woId) {
  if (!mongoose.isValidObjectId(String(woId || ''))) throw E(404, 'Work order not found.', 'NOT_FOUND');
  const wo = await M('WorkOrder').findById(woId)
    .select('number status quantity item components plant salesOrderNumber productionStage')
    .populate('item', 'sku name')
    .lean();
  if (!wo) throw E(404, 'Work order not found.', 'NOT_FOUND');
  return wo;
}

/** The sheet as a screen shows it. Read-only. */
export async function view(woId) {
  const wo = await loadWo(woId);
  const sheet = await WoCostSheet.findOne({ workOrder: wo._id }).lean();
  const rows = liveMaterial(wo);
  const items = new Map((await M('Item').find({ _id: { $in: rows.map((r) => r.item) } })
    .select('sku name uom lastPurchaseRate movingAverageCost standardCost').populate('uom', 'code').lean())
    .map((i) => [S(i._id), i]));
  const rateOf = new Map((sheet?.materialRates || []).map((r) => [S(r.item), r]));

  const lines = rows.map((r) => {
    const it = items.get(r.item);
    const set = rateOf.get(r.item);
    const rate = set ? Number(set.rate) : null;
    return {
      item: r.item, sku: it?.sku || '', name: it?.name || '', uom: it?.uom?.code || '',
      qty: r.qty, rate, amount: rate == null ? null : r2(r.qty * rate),
      ratedBy: set?.byName || null, ratedAt: set?.at || null, note: set?.note || '',
      suggested: suggestion(it),
    };
  });
  const headOf = new Map((sheet?.heads || []).map((h) => [h.key, h]));
  const heads = WO_HEADS.map((h) => {
    const set = headOf.get(h.key);
    return { key: h.key, label: h.label, basis: set?.basis || 'AMOUNT', value: Number(set?.value || 0), note: set?.note || '', by: set?.byName || null, at: set?.at || null };
  });
  const live = computeTotals({ lines, heads, quantity: wo.quantity });

  const isFinal = sheet?.status === 'FINAL';
  const stale = isFinal && sheet.snapshot?.fingerprint !== fingerprint(rows);
  return {
    workOrder: { _id: wo._id, number: wo.number, status: wo.status, quantity: wo.quantity, item: wo.item, salesOrderNumber: wo.salesOrderNumber || null },
    status: sheet?.status || 'NOT_STARTED',
    lines,
    heads,
    summary: isFinal ? sheet.snapshot.summary : live,
    live,
    final: isFinal ? { by: sheet.finalisedByName, at: sheet.finalisedAt, summary: sheet.snapshot.summary } : null,
    stale,
    staleNote: stale ? 'Production changed the material on this work order after the cost was finalised. Reopen and re-price it.' : null,
    canFinalise: !isFinal && lines.length > 0 && live.unpricedLines === 0,
    history: sheet?.history || [],
  };
}

async function openSheet(wo) {
  if (CLOSED.includes(wo.status)) throw E(409, `${wo.number} is ${wo.status.toLowerCase()} — it is not costed.`, 'WO_CLOSED');
  let sheet = await WoCostSheet.findOne({ workOrder: wo._id });
  if (!sheet) {
    try {
      sheet = await WoCostSheet.create({ workOrder: wo._id, woNumber: wo.number, plant: wo.plant || undefined });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      sheet = await WoCostSheet.findOne({ workOrder: wo._id });
    }
  }
  if (sheet.status === 'FINAL') throw E(409, `The cost of ${wo.number} is finalised. Costing has to reopen it before anything changes.`, 'FINAL');
  return sheet;
}

const audit = (wo, actor, message, extra = {}) => recordAudit({
  action: 'UPDATE', module: 'costing', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor, message, ...extra,
});

/** Purchase (or costing): material rates. rates: [{ item, rate, note }] — rate null clears it. */
export async function setMaterialRates({ woId, rates, actor }) {
  if (!Array.isArray(rates) || !rates.length) throw E(400, 'Send at least one material rate.', 'NO_RATES');
  const wo = await loadWo(woId);
  const onWo = new Set(liveMaterial(wo).map((r) => r.item));
  const sheet = await openSheet(wo);
  const byItem = new Map(sheet.materialRates.map((r) => [S(r.item), r]));
  const changed = [];
  for (const r of rates) {
    const item = S(r?.item);
    if (!onWo.has(item)) throw E(400, 'One of the rates is for a material that is not on this work order\'s BOM.', 'NOT_ON_BOM');
    if (r.rate === null || r.rate === '') { if (byItem.delete(item)) changed.push(`${item} cleared`); continue; }
    const rate = Number(r.rate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 1e12) throw E(400, 'A rate must be a number of zero or more.', 'BAD_RATE');
    const before = byItem.get(item)?.rate;
    byItem.set(item, { item, rate: r4(rate), note: String(r.note || '').slice(0, 300), by: actor?._id, byName: name(actor), at: new Date() });
    if (before !== r4(rate)) changed.push(`${item}: ${before ?? '—'} → ${r4(rate)}`);
  }
  sheet.materialRates = [...byItem.values()];
  sheet.history.push({ action: 'RATES', by: actor?._id, byName: name(actor), at: new Date(), note: `${changed.length} material rate(s) set` });
  await sheet.save();
  if (changed.length) await audit(wo, actor, `Material rates: ${changed.slice(0, 20).join('; ')}`);
  return view(wo._id);
}

/** Costing: the other cost heads. heads: [{ key, basis, value, note }] */
export async function setHeads({ woId, heads, actor }) {
  if (!Array.isArray(heads) || !heads.length) throw E(400, 'Send at least one cost head.', 'NO_HEADS');
  const wo = await loadWo(woId);
  const sheet = await openSheet(wo);
  const byKey = new Map(sheet.heads.map((h) => [h.key, h]));
  const labelOf = new Map(WO_HEADS.map((h) => [h.key, h.label]));
  for (const h of heads) {
    if (!HEAD_KEYS.has(h?.key)) throw E(400, `"${h?.key}" is not a cost head. Use one of: ${[...HEAD_KEYS].join(', ')}.`, 'BAD_HEAD');
    const basis = h.basis || 'AMOUNT';
    if (!BASES.has(basis)) throw E(400, 'Basis must be AMOUNT, PCT_OF_MATERIAL or PCT_OF_WORKS_COST.', 'BAD_BASIS');
    const value = Number(h.value || 0);
    if (!Number.isFinite(value) || value < 0 || (basis !== 'AMOUNT' && value > 1000)) throw E(400, `${labelOf.get(h.key)}: enter an amount or percentage of zero or more.`, 'BAD_VALUE');
    byKey.set(h.key, { key: h.key, label: labelOf.get(h.key), basis, value: r4(value), note: String(h.note || '').slice(0, 300), by: actor?._id, byName: name(actor), at: new Date() });
  }
  sheet.heads = [...byKey.values()];
  sheet.history.push({ action: 'HEADS', by: actor?._id, byName: name(actor), at: new Date(), note: heads.map((h) => h.key).join(', ') });
  await sheet.save();
  await audit(wo, actor, `Cost heads: ${heads.map((h) => `${h.key} ${h.basis || 'AMOUNT'} ${h.value}`).join('; ')}`);
  return view(wo._id);
}

/** Costing: freeze the cost. Every material must be priced. */
export async function finalise({ woId, actor, note }) {
  const wo = await loadWo(woId);
  const sheet = await openSheet(wo);
  const v = await view(wo._id);
  if (!v.lines.length) throw E(409, `${wo.number} has no BOM yet — production attaches it first.`, 'NO_BOM');
  if (v.live.unpricedLines) {
    throw E(409, `${v.live.unpricedLines} material(s) have no rate yet: ${v.lines.filter((l) => l.rate == null).slice(0, 5).map((l) => l.sku).join(', ')}. Purchase gives the rates first.`, 'UNPRICED');
  }
  sheet.status = 'FINAL';
  sheet.finalisedBy = actor?._id;
  sheet.finalisedByName = name(actor);
  sheet.finalisedAt = new Date();
  sheet.snapshot = { fingerprint: fingerprint(liveMaterial(wo)), lines: v.lines, heads: v.heads, summary: v.live };
  sheet.history.push({ action: 'FINALISED', by: actor?._id, byName: name(actor), at: new Date(), note: String(note || '').slice(0, 300) });
  await sheet.save();
  await audit(wo, actor, `WO cost finalised: total ${v.live.totalCost} (unit ${v.live.unitCost})${note ? ` — ${note}` : ''}`);
  return view(wo._id);
}

/** Costing approver: reopen a finalised cost, with a reason. */
export async function reopen({ woId, actor, reason }) {
  const why = String(reason || '').trim();
  if (why.length < 5) throw E(400, 'Say why the cost is being reopened (at least 5 characters).', 'REASON');
  const wo = await loadWo(woId);
  const sheet = await WoCostSheet.findOne({ workOrder: wo._id });
  if (!sheet || sheet.status !== 'FINAL') throw E(409, `The cost of ${wo.number} is not finalised.`, 'NOT_FINAL');
  sheet.status = 'OPEN';
  sheet.history.push({ action: 'REOPENED', by: actor?._id, byName: name(actor), at: new Date(), note: why.slice(0, 300) });
  await sheet.save();
  await audit(wo, actor, `WO cost reopened — ${why}`);
  return view(wo._id);
}

/** The desk's queue: work orders with a BOM, and where their cost stands. */
export async function queue({ status, search, limit = 200 } = {}) {
  const f = { status: { $nin: CLOSED }, 'components.0': { $exists: true } };
  if (search) {
    const rx = new RegExp(String(search).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ number: rx }, { salesOrderNumber: rx }];
  }
  const wos = await M('WorkOrder').find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 200, 500))
    .select('number status quantity item components salesOrderNumber requiredBy').populate('item', 'sku name').lean();
  const sheets = new Map((await WoCostSheet.find({ workOrder: { $in: wos.map((w) => w._id) } })
    .select('workOrder status materialRates finalisedAt snapshot.summary.totalCost snapshot.fingerprint').lean()).map((s) => [S(s.workOrder), s]));
  const rows = wos.map((wo) => {
    const s = sheets.get(S(wo._id));
    const mat = liveMaterial(wo);
    const rated = new Set((s?.materialRates || []).map((r) => S(r.item)));
    const priced = mat.filter((m) => rated.has(m.item)).length;
    const state = s?.status || 'NOT_STARTED';
    return {
      _id: wo._id, number: wo.number, woStatus: wo.status, item: wo.item, quantity: wo.quantity,
      salesOrderNumber: wo.salesOrderNumber || null, requiredBy: wo.requiredBy || null,
      costStatus: state, materials: mat.length, priced,
      totalCost: state === 'FINAL' ? s.snapshot?.summary?.totalCost ?? null : null,
      stale: state === 'FINAL' && s.snapshot?.fingerprint !== fingerprint(mat),
    };
  });
  return status && status !== 'ALL' ? rows.filter((r) => r.costStatus === status) : rows;
}

/** For the profit report: the finalised cost, or null. */
export async function finalCost(woId) {
  const s = await WoCostSheet.findOne({ workOrder: woId, status: 'FINAL' }).select('snapshot.summary').lean();
  return s?.snapshot?.summary || null;
}

export default { WO_HEADS, computeTotals, view, setMaterialRates, setHeads, finalise, reopen, queue, finalCost };
