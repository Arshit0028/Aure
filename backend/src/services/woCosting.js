import mongoose from 'mongoose';
import { mergeRequired } from './supplierCostPolicy.js';
import { receiptProvenance } from './receiptProvenance.js';
import { WoCostSheet } from '../models/woCostSheet.js';
import { COST_HEADS, applyBasis } from './costing.js';
import { recordAudit } from './audit.js';
import { purchasePrices } from './costAnalysis.js';
import {netIssuedMovements} from './woIssueValuation.js';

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

/* -------------------------------------------------------------------------- *
 * Automatic material pricing
 *
 * Each material line prices itself from what the plant actually has, most
 * concrete first, so the cost moves with running batches and new purchases:
 *
 *   1. ISSUED     already issued to this work order — the ledger cost of the
 *                 batches the store issued (FIFO), less returns
 *   2. IN_STOCK   still to issue, covered by stock — the batches on hand,
 *                 oldest first, at each batch's own cost (the same rule the
 *                 store's issue uses)
 *   3. TO_BUY     still to issue, not in stock — the open purchase order's
 *                 rate, else the latest posted GRN price, else the item's
 *                 last purchase / average / standard rate
 *
 * A rate purchase types by hand overrides all of this for that material until
 * it is cleared. A finalised sheet is frozen; the live figure is shown beside it.
 * -------------------------------------------------------------------------- */

/** Pure: price one material line. Exported for tests. */
export function priceMaterial({ required = 0, issued = { qty: 0, value: 0 }, batches = [], toBuy = null }) {
  const parts = [];
  const iq = Math.max(0, Number(issued.qty) || 0);
  if (iq > 0) parts.push({ part: 'ISSUED', qty: r4(iq), rate: r4((Number(issued.value) || 0) / iq), value: r2(issued.value), source: 'Issued — batch cost' });
  let remaining = r4(Math.max(0, Number(required) - iq));
  let unpricedQty = 0;
  for (const b of batches) {
    if (remaining <= 0) break;
    const take = r4(Math.min(remaining, Number(b.qty) || 0));
    // An unvalued opening balance cannot establish a free material rate.
    // Keep its FIFO position and estimate those units from a verified fallback.
    if (take <= 0) continue;
    if (!(Number(b.cost) > 0) || !Number.isFinite(Number(b.cost))) {
      if (toBuy?.rate > 0) parts.push({
        part: 'IN_STOCK', qty: take, rate: r4(toBuy.rate), value: r2(take * toBuy.rate),
        batchNo: b.batchNo || '', source: 'Unvalued stock · ' + toBuy.source,
      });
      else unpricedQty = r4(unpricedQty + take);
      remaining = r4(remaining - take);
      continue;
    }
    parts.push({ part: 'IN_STOCK', qty: take, rate: r4(b.cost), value: r2(take * b.cost), source: `In stock — batch ${b.batchNo || '(unnamed)'}`, batchNo: b.batchNo || '' });
    remaining = r4(remaining - take);
  }
  if (remaining > 0) {
    if (toBuy && Number(toBuy.rate) > 0) parts.push({ part: 'TO_BUY', qty: remaining, rate: r4(toBuy.rate), value: r2(remaining * toBuy.rate), source: toBuy.source });
    else unpricedQty = r4(unpricedQty + remaining);
  }
  const value = r2(parts.reduce((s2, p) => s2 + p.value, 0));
  const pricedQty = r4(parts.reduce((s2, p) => s2 + p.qty, 0));
  return {
    priced: unpricedQty === 0 && (pricedQty > 0 || Number(required) === 0),
    value,
    rate: pricedQty > 0 ? r4(value / pricedQty) : null,
    unpricedQty,
    parts,
  };
}

/** Everything needed to price these items, in a handful of queries. */
// Orders arrive newest first. Combine split lines only within that PO and stock unit.
export function openPurchaseRates(orders, items) {
  const rates = new Map();
  for (const order of orders) {
    const totals = new Map();
    for (const line of order.lines || []) {
      const id = S(line.item);
      if (rates.has(id) || !line.uom || S(line.uom) !== S(items.get(id)?.uom)) continue;
      const qty = Number(line.quantity) - Number(line.receivedQty || 0) - Number(line.cancelledQty || 0);
      const discount = Number(line.discountPct || 0);
      const rate = Number(line.rate) * (1 - discount / 100);
      if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(rate) || rate <= 0 || discount < 0) continue;
      const total = totals.get(id) || { qty: 0, value: 0, count: 0 };
      total.qty += qty;
      total.value += qty * rate;
      total.count++;
      totals.set(id, total);
    }
    for (const [id, total] of totals) {
      rates.set(id, { rate: r4(total.value / total.qty), number: order.number,
        supplier: order.supplier?.name || null, weighted: total.count > 1 });
    }
  }
  return rates;
}

async function pricingContext(itemIds,plant) {
  const ids = [...new Set(itemIds.map(S))].filter((i) => mongoose.isValidObjectId(i)).map((i) => new mongoose.Types.ObjectId(i));
  if (!ids.length) return { items: new Map(), grn: new Map(), po: new Map(), batches: new Map() };
  const [items, grn, pos, balances, ages] = await Promise.all([
    M('Item').find({ _id: { $in: ids } }).select('sku name uom lastPurchaseRate movingAverageCost standardCost').populate('uom', 'code').lean(),
    plant?purchasePrices(ids,{plant}):new Map(),
    M('PurchaseOrder').find({plant:plant||null,isActive:{$ne:false},status: { $in: ['APPROVED', 'RELEASED', 'PARTIAL'] },poType:{$ne:'SERVICE'}, 'lines.item': { $in: ids } })
      .select('number date supplier lines.item lines.rate lines.discountPct lines.quantity lines.receivedQty lines.cancelledQty lines.uom').populate('supplier','name').sort({ date: -1, createdAt: -1, _id: -1 }).lean(),
    M('StockBalance').find({ isActive: { $ne: false }, item: { $in: ids }, quantity: { $gt: 0 } }).select('item warehouse batchNo quantity avgCost').populate('warehouse','plant').lean(),
    M('StockLedgerEntry').aggregate([
      { $match: { item: { $in: ids }, direction: 'IN' } },
      { $group: { _id: { item: '$item', warehouse: '$warehouse', batch: { $ifNull: ['$batchNo', ''] } }, firstAt: { $min: '$postedAt' } } },
    ]),
  ]);
  /* Latest open PO line still expecting quantity, per item — the price the next receipt arrives at. */
  const po = plant ? openPurchaseRates(pos, new Map(items.map(i => [S(i._id), i]))) : new Map();
  const ageOf = new Map(ages.map((a) => [`${S(a._id.item)}|${S(a._id.warehouse)}|${a._id.batch || ''}`, a.firstAt]));
  const batches = new Map();
  for (const b of balances) {
    if(!plant||!b.warehouse?.plant||S(b.warehouse.plant)!==S(plant))continue;
    const k = S(b.item);
    const list = batches.get(k) || [];
    list.push({ warehouse: S(b.warehouse), batchNo: b.batchNo || '', qty: Number(b.quantity), cost: Number(b.avgCost) || 0, receivedAt: ageOf.get(`${k}|${S(b.warehouse)}|${b.batchNo || ''}`) || null });
    batches.set(k, list);
  }
  for (const list of batches.values()) {
    list.sort((a, b) => (a.receivedAt && b.receivedAt ? new Date(a.receivedAt) - new Date(b.receivedAt) : a.receivedAt ? -1 : b.receivedAt ? 1 : a.batchNo.localeCompare(b.batchNo)));
  }
  return { items: new Map(items.map((i) => [S(i._id), i])), grn, po, batches };
}

/** Only the exact attached BOM revision may supply a standard estimate.
 * Never revalue already-issued stock, nor use another product's current BOM.
 * Ambiguous duplicate rates are deliberately ignored. */
export function attachedBomRates(wo, bom) {
  const rates = new Map();
  if (!bom || S(wo.bom) !== S(bom._id) || Number(wo.bomVersion) !== Number(bom.version) || !['APPROVED', 'OBSOLETE'].includes(bom.status)) return rates;
  const duplicates = new Set();
  for (const c of bom.components || []) {
    const key = S(c.item);
    if (!key) continue;
    if (rates.has(key)) duplicates.add(key);
    const rate = Number(c.rate);
    rates.set(key, Number.isFinite(rate) && rate > 0 ? rate : null);
  }
  for (const key of duplicates) rates.delete(key);
  return rates;
}

async function lockedBoms(wos) {
  const ids = [...new Set(wos.map(w => S(w.bom)).filter(id => mongoose.isValidObjectId(id)))];
  const docs = ids.length ? await M('Bom').find({ _id: { $in: ids } }).select('version status components.item components.rate').lean() : [];
  return new Map(docs.map(b => [S(b._id), b]));
}

/** The price for quantity not yet in stock. */
function toBuyRate(itemId, ctx, bomRates = new Map()) {
  const k = S(itemId);
  const po = ctx.po.get(k);
  if (po) return { rate: po.rate, source: `Open PO ${po.number}${po.weighted ? ' · weighted' : ''}${po.supplier?` · ${po.supplier}`:''} (estimate)` };
  const g = ctx.grn.get(k)?.latest;
  if (g?.rate > 0) return { rate: g.rate, source: `Last purchase ${g.grn}${g.supplier ? ` · ${g.supplier}` : ''}` };
  const it = ctx.items.get(k);

  if (Number(bomRates.get(k)) > 0) return { rate: bomRates.get(k), source: 'Attached BOM standard rate (estimate)' };
  if (Number(it?.standardCost) > 0) return { rate: Number(it.standardCost), source: 'Item standard cost' };
  return null;
}

// A recipe may repeat a SKU. Price its combined demand once, then allocate
// the pennies cumulatively so the component amounts reconcile to the same total.
export function allocateBomEstimates(lines, ctx) {
  const groups = new Map();
  for (const l of lines) {
    if (!l.item || l.problem || !(l.effectiveQty > 0)) continue;
    const id = S(l.item);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(l);
  }
  for (const [id, rows] of groups) {
    const qty = rows.reduce((sum, row) => sum + row.effectiveQty, 0);
    const standards = new Set(rows.map(l => l.bomRate));
    const rates = standards.size === 1 ? new Map([[id, rows[0].bomRate]]) : new Map();
    const fallback = toBuyRate(id, ctx, rates);
    const estimate = priceMaterial({ required: qty, batches: ctx.batches.get(id), toBuy: fallback });
    if (!estimate.priced) continue;
    const sources = [...new Set(estimate.parts.map(p => p.source))];
    const stock = estimate.parts.some(p => p.part === 'IN_STOCK' && p.source.startsWith('In stock'));
    const source = stock ? 'FIFO' : ctx.po.has(id) ? 'OPEN_PO' :
      ctx.grn.get(id)?.latest?.rate > 0 ? 'GRN' : rates.get(id) > 0 ? 'BOM' : 'STANDARD';
    let running = 0, allocated = 0;
    for (const row of rows) {
      running += row.effectiveQty;
      const through = r2(estimate.value * running / qty);
      row.amount = r2(through - allocated);
      row.rate = estimate.rate;
      row.rateSource = source;
      row.rateDetail = sources.join(' + ');
      allocated = through;
    }
  }
}

export async function priceBomEstimate(lines, plant) {
  const ctx = await pricingContext(lines.map(l => l.item), plant);
  allocateBomEstimates(lines, ctx);
  return ctx;
}

/** What has actually been issued to each work order, per item, at ledger (batch) cost. */
async function issuedTo(woIds,{trace=true}={}) {
  if(!woIds.length)return new Map();
  const refs=await Promise.all(['MaterialIssue','StoreRequisition'].map(async referenceType=>{
    if(!M(referenceType))return [];
    return (await M(referenceType).find({workOrder:{$in:woIds}}).select('workOrder').lean()).map(r=>({...r,referenceType}));
  }));
  const references=refs.flat();
  const clauses=['MaterialIssue','StoreRequisition'].map(referenceType=>({referenceType,referenceId:{$in:references.filter(r=>r.referenceType===referenceType).map(r=>r._id)}})).filter(q=>q.referenceId.$in.length);
  const entries=clauses.length?await M('StockLedgerEntry').find({$or:clauses}).select('item warehouse batchNo postedAt direction quantity value unitCost referenceType referenceId referenceNumber').sort({postedAt:1,_id:1}).lean():[];
  const origins=trace&&entries.length?await receiptProvenance(entries):new Map();
  return netIssuedMovements(woIds,references,entries,origins);
}

/** Live-priced material lines for one work order. Batches are filtered to its source warehouse when it has one. */
function priceLines(wo, ctx, issued, manualRates, bomRates = new Map()) {
  const manual = new Map((manualRates || []).map((r) => [S(r.item), r]));
  const requirements=liveMaterial(wo);
  const known=new Set(requirements.map(r=>r.item));
  for(const item of issued?.keys()||[])if(!known.has(item))requirements.push({item,qty:0});
  return requirements.map((r) => {
    const it = ctx.items.get(r.item);
    const src = S(wo.warehouseSource);
    const batches = (ctx.batches.get(r.item) || []).filter((b) => !src || b.warehouse === src);
    const auto = priceMaterial({ required: r.qty, issued: issued?.get(r.item) || { qty: 0, value: 0 }, batches, toBuy: toBuyRate(r.item, ctx, bomRates) });
    const m = manual.get(r.item);
    const rate = m ? Number(m.rate) : auto.rate;
    const booked=issued?.get(r.item)||{qty:0,value:0,movements:[]};
    const remaining=Math.max(0,r.qty-booked.qty);
    const amount=m?r2(booked.value+remaining*Number(m.rate)):auto.priced?auto.value:null;
    return {
      item: r.item, sku: it?.sku || '', name: it?.name || '', uom: it?.uom?.code || '', qty: r.qty,
      rate: amount == null ? null : (m&&r.qty>0?r4(amount/Math.max(r.qty,issued?.get(r.item)?.qty||0)):rate), amount,
      actualIssuedQty:booked.qty,actualIssuedValue:r2(booked.value),actualIssuedRate:booked.qty>0?r4(booked.value/booked.qty):null,issuedMovements:booked.movements||[],
      source: m ? 'MANUAL' : auto.priced ? 'AUTO' : 'UNPRICED',
      auto: { rate: auto.rate, amount: auto.priced ? auto.value : null, parts: auto.parts, unpricedQty: auto.unpricedQty },
      manualRate: m ? Number(m.rate) : null,
      ratedBy: m?.byName || null, ratedAt: m?.at || null, note: m?.note || '',
    };
  });
}

/**
 * Pure: lines + heads → totals. Exported for tests.
 * lines: [{ qty, rate|null }]   heads: [{ key, basis, value }]
 */
export function computeTotals({ lines = [], heads = [], quantity = 1 }) {
  const priced = lines.filter((l) => l.amount != null || l.rate != null);
  const material=r2(priced.reduce((s,l)=>s+(l.amount!=null?Number(l.amount):Number(l.qty||0)*Number(l.rate||0)),0)+lines.filter(l=>l.amount==null&&l.rate==null).reduce((s,l)=>s+Number(l.actualIssuedValue||0),0));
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
const liveMaterial=wo=>mergeRequired(wo.components);

const fingerprint = (rows) => rows.map((r) => `${r.item}:${r.qty}`).sort().join('|');

async function loadWo(woId) {
  if (!mongoose.isValidObjectId(String(woId || ''))) throw E(404, 'Work order not found.', 'NOT_FOUND');
  const wo = await M('WorkOrder').findById(woId)
    .select('number status quantity item components bom bomVersion plant salesOrderNumber productionStage warehouseSource materialCost')
    .populate('item', 'sku name')
    .lean();
  if (!wo) throw E(404, 'Work order not found.', 'NOT_FOUND');
  return wo;
}

// A plant preset is an estimate only. Actual overheads still use saved WO heads.
const PlantDefaults = mongoose.models.WoCostDefaults || mongoose.model('WoCostDefaults',
  new mongoose.Schema({
    _id: mongoose.Schema.Types.ObjectId, // one per plant
    plant: { type: mongoose.Schema.Types.ObjectId, required: true },
    heads: [{ _id: false, key: String, basis: String, value: Number }],
    updatedBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  }, { timestamps: true, collection: 'wo_cost_defaults' }));

export async function saveDefaults({ woId, actor }) {
  const wo = await loadWo(woId);
  if (!wo.plant || CLOSED.includes(wo.status)) throw E(409, 'An active plant work order is required.', 'NO_PLANT');
  const sheet = await WoCostSheet.findOne({ workOrder: wo._id, plant: wo.plant, status: 'OPEN' }).lean();
  if (!sheet?.heads?.length) throw E(409, 'Save the costs on this work order first.', 'NO_HEADS');
  const heads = sheetHeads(sheet).map(({ key, basis, value }) => ({ key, basis, value }));
  await PlantDefaults.updateOne({ _id: wo.plant, plant: wo.plant },
    { $set: { heads, updatedBy: actor._id } }, { upsert: true, runValidators: true });
  await audit(wo, actor, 'Plant estimate defaults updated from ' + wo.number + ' ' + JSON.stringify(heads));
  return { saved: true };
}

function sheetHeads(sheet) {
  const headOf = new Map((sheet?.heads || []).map((h) => [h.key, h]));
  return WO_HEADS.map((h) => {
    const set = headOf.get(h.key);
    return { key: h.key, label: h.label, basis: set?.basis || 'AMOUNT', value: Number(set?.value || 0), note: set?.note || '', by: set?.byName || null, at: set?.at || null };
  });
}

// Actual profit needs posted issues and overhead rules only. Skip pricing,
// receipt history and snapshots. Retain the normal scoped model queries.
export async function postedCostInputs(ids) {
  const [issued, sheets] = await Promise.all([
    issuedTo(ids, { trace: false }),
    WoCostSheet.find({ workOrder: { $in: ids } }).select('workOrder heads').lean(),
  ]);
  const byOrder = new Map(sheets.map(sheet => [S(sheet.workOrder), sheet]));
  return ids.map(id => ({
    material: r2([...issued.get(S(id)).values()].reduce((sum, item) => sum + r2(item.value), 0)),
    heads: sheetHeads(byOrder.get(S(id))),
  }));
}

/** The sheet as a screen shows it. Read-only. */
export async function view(woId, { trace = true } = {}) {
  const wo = await loadWo(woId);
  const sheet = await WoCostSheet.findOne({ workOrder: wo._id }).lean();
  const rows = liveMaterial(wo);
  const issued=await issuedTo([wo._id], { trace });
  const ctx=await pricingContext([...rows.map(r=>r.item),...issued.get(S(wo._id)).keys()],wo.plant);
  const boms = await lockedBoms([wo]);
  const lines = priceLines(wo, ctx, issued.get(S(wo._id)), sheet?.materialRates, attachedBomRates(wo, boms.get(S(wo.bom))));
  const preset = !sheet?.heads?.length && sheet?.status !== 'FINAL' && wo.plant
    ? await PlantDefaults.findOne({ _id: wo.plant, plant: wo.plant }).lean() : null;
  const heads = sheetHeads(preset || sheet);
  const live = computeTotals({ lines, heads, quantity: wo.quantity });

  const actual=r2([...issued.get(S(wo._id)).values()].reduce((s,r)=>s+r.value,0));
  const ledgerDifference=r2(actual-Number(wo.materialCost||0));
  const ledgerCheck={actual,recorded:Number(wo.materialCost||0),difference:ledgerDifference,ok:ledgerDifference===0};
  const isFinal = sheet?.status === 'FINAL';
  const stale = isFinal && sheet.snapshot?.fingerprint !== fingerprint(rows);
  const drift = isFinal ? r2(live.totalCost - Number(sheet.snapshot?.summary?.totalCost || 0)) : 0;
  return {
    workOrder: { _id: wo._id, number: wo.number, status: wo.status, quantity: wo.quantity, item: wo.item, salesOrderNumber: wo.salesOrderNumber || null },
    status: sheet?.status || 'NOT_STARTED',
    lines,
    heads,
    summary: isFinal ? sheet.snapshot.summary : live,
    live, ledgerCheck, usingDefaults: Boolean(preset), hasSavedHeads: Boolean(sheet?.heads?.length),
    final: isFinal ? { by: sheet.finalisedByName, at: sheet.finalisedAt, summary: sheet.snapshot.summary, liveTotal: live.totalCost, drift } : null,
    pricedAt: new Date(),
    stale,
    staleNote: stale ? 'Production changed the material on this work order after the cost was finalised. Reopen and re-price it.' : null,
    canFinalise: !isFinal && lines.length > 0 && live.unpricedLines === 0 && ledgerCheck.ok,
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
  if(!v.ledgerCheck.ok)throw E(409,'Posted material issue ledger differs from the WO recorded material cost. Reconcile before finalising.','COST_LEDGER_MISMATCH');
  if (v.live.unpricedLines) {
    throw E(409, `${v.live.unpricedLines} material(s) have no rate yet: ${v.lines.filter((l) => l.rate == null).slice(0, 5).map((l) => l.sku).join(', ')}. No stock, open PO or purchase history prices them — purchase enters a rate first.`, 'UNPRICED');
  }
  if (v.usingDefaults) sheet.heads = v.heads.map(({ key, label, basis, value }) => ({ key, label, basis, value }));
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
  const f = { isActive: { $ne: false }, status: { $nin: CLOSED }, productionStage: { $nin: CLOSED } };
  if (search) {
    const rx = new RegExp(String(search).slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    f.$or = [{ number: rx }, { salesOrderNumber: rx }];
  }
  const wos = await M('WorkOrder').find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 200, 500))
    .select('number status quantity item components bom bomVersion plant salesOrderNumber requiredBy warehouseSource').populate('item', 'sku name').lean();
  const sheets = new Map((await WoCostSheet.find({ workOrder: { $in: wos.map((w) => w._id) } })
    .select('workOrder status materialRates heads finalisedAt snapshot.summary.totalCost snapshot.fingerprint').lean()).map((x) => [S(x.workOrder), x]));
  const issued=await issuedTo(wos.map(w=>w._id),{trace:false});
  const perPlant=new Map();for(const w of wos){const k=S(w.plant);if(!perPlant.has(k))perPlant.set(k,[]);perPlant.get(k).push(...liveMaterial(w).map(m=>m.item),...(issued.get(S(w._id))?.keys()||[]));}
  const contexts=await Promise.all([...perPlant].map(async([plant,items])=>[plant,await pricingContext(items,plant||null)]));
  const ctxByPlant=new Map(contexts);
  const boms = await lockedBoms(wos);
  const plants = [...perPlant.keys()].filter(id => mongoose.isValidObjectId(id));
  const presets = new Map((await PlantDefaults.find({ plant: { $in: plants } }).lean())
    .map(p => [S(p.plant), p]));
  const rows = wos.map((wo) => {
    const sh = sheets.get(S(wo._id));
    const mat = liveMaterial(wo);
    const lines = priceLines(wo,ctxByPlant.get(S(wo.plant)),issued.get(S(wo._id)),sh?.materialRates, attachedBomRates(wo, boms.get(S(wo.bom))));
    const live = computeTotals({ lines, heads: sheetHeads(sh?.heads?.length || sh?.status === 'FINAL' ? sh : presets.get(S(wo.plant))), quantity: wo.quantity });
    const state = sh?.status || 'NOT_STARTED';
    const finalTotal = state === 'FINAL' ? sh.snapshot?.summary?.totalCost ?? null : null;
    return {
      _id: wo._id, number: wo.number, woStatus: wo.status, item: wo.item, quantity: wo.quantity,
      salesOrderNumber: wo.salesOrderNumber || null, requiredBy: wo.requiredBy || null,
      costStatus: state, materials: lines.length, priced: live.pricedLines,
      manual: lines.filter((l) => l.source === 'MANUAL').length,
      actualMaterial:r2(lines.reduce((n,l)=>n+l.actualIssuedValue,0)),
      liveTotal: live.totalCost, finalTotal,
      totalCost: finalTotal ?? live.totalCost,
      drift: finalTotal == null ? null : r2(live.totalCost - finalTotal),
      stale: state === 'FINAL' && sh.snapshot?.fingerprint !== fingerprint(mat),
    };
  });
  return status && status !== 'ALL' ? rows.filter((r) => r.costStatus === status) : rows;
}

/** For the profit report: the finalised cost, or null. */
export async function finalCost(woId) {
  const s = await WoCostSheet.findOne({ workOrder: woId, status: 'FINAL' }).select('snapshot.summary').lean();
  return s?.snapshot?.summary || null;
}

export default { WO_HEADS, computeTotals, priceMaterial, view, setMaterialRates, setHeads, finalise, reopen, queue, finalCost };
