import mongoose from 'mongoose';
import { receiptProvenance } from './receiptProvenance.js';
import { explodeBom,problemText } from './bomRequirement.js';

/**
 * Cost analysis — standard against actual, everywhere money meets material.
 *
 *   standard price   the item's standard cost (what BOMs and costing are built on)
 *   purchase price   what was actually paid: the latest posted GRN line (its PO rate),
 *                    and the quantity-weighted average of posted GRNs in the period
 *   issue cost       what a work order actually consumed, from the stock ledger:
 *                    issues take the oldest batch first at that batch's own cost
 *                    (FIFO), returns come back at their cost
 *
 *   price variance   (actual rate − standard rate) × quantity   — adverse when positive
 *   usage variance   (issued − required) × standard rate         — adverse when positive
 *   labour           BOM routing: (setup + run × qty) ÷ 60 × cost / hour
 *   overhead         COST_OVERHEAD_PCT (or PROFIT_OVERHEAD_PCT) of material + labour
 *
 * Everything is read from posted documents; nothing here writes.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id || v || '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const overheadPct = () => Number(process.env.COST_OVERHEAD_PCT ?? process.env.PROFIT_OVERHEAD_PCT ?? 0) || 0;
const E = (status, message) => Object.assign(new Error(message), { status, statusCode: status, expose: true });

/** Pure: one variance, signed so that positive = adverse (costs more than standard). Tested. */
export function variance(standard, actual, qty = 1) {
  const s = Number(standard) || 0; const a = Number(actual) || 0;
  const perUnit = r2(a - s);
  const pct = s > 0 ? Math.round(((a - s) / s) * 10000) / 100 : null;
  return { standard: r2(s), actual: r2(a), perUnit, pct, impact: r2(perUnit * qty), kind: perUnit > 0.004 ? 'ADVERSE' : perUnit < -0.004 ? 'FAVOURABLE' : 'NONE' };
}

/** Latest and average purchase price per item, from posted GRNs. */
export async function purchasePrices(itemIds, { days = 365, plant } = {}) {
  const ids=[...new Set(itemIds.map(S).filter(x=>mongoose.isValidObjectId(x)))].map(x=>new mongoose.Types.ObjectId(x));
  if(!ids.length)return new Map();
  if(plant&&!mongoose.isValidObjectId(S(plant)))return new Map();
  const since = new Date(Date.now() - days * 864e5);
  const rows = await M('Grn').aggregate([
    { $match: { status: 'POSTED',kind:{$ne:'SERVICE'},'lines.item':{$in:ids},...(plant?{plant:new mongoose.Types.ObjectId(S(plant))}:{}) } },
    { $unwind: '$lines' },
    { $match: { 'lines.item': { $in: ids }, 'lines.rate': { $gt: 0 },$expr:{$gt:[{$ifNull:['$lines.acceptedQty','$lines.receivedQty']},0]} } },
    { $project: { number: 1, postedAt: 1, date: 1, purchaseOrder: 1, supplier: 1, item: '$lines.item', rate: '$lines.rate', qty: { $ifNull: ['$lines.acceptedQty', '$lines.receivedQty'] }, batchNo: '$lines.batchNo',purchaseOrderLine:'$lines.purchaseOrderLine',plant:1 } },
    { $sort: { postedAt: -1, date: -1 } },
  ]);
  const pos=new Map((await M('PurchaseOrder').find({_id:{$in:[...new Set(rows.map(r=>S(r.purchaseOrder)).filter(x=>mongoose.isValidObjectId(x)))]}}).select('number supplier plant lines._id lines.item lines.uom').lean()).map(p=>[S(p._id),p]));
  const units=new Map((await M('Item').find({_id:{$in:ids}}).select('uom').lean()).map(i=>[S(i._id),S(i.uom)]));
  const sups=new Map((await M('Supplier').find({_id:{$in:[...new Set(rows.map(r=>S(r.supplier||pos.get(S(r.purchaseOrder))?.supplier)).filter(x=>mongoose.isValidObjectId(x)))]}}).select('name').lean()).map(s=>[S(s._id),s.name]));
  const out = new Map();
  for (const r of rows) {
    const k = S(r.item);
    const e = out.get(k) || { latest: null, qty: 0, value: 0, receipts: 0 };
    const po=pos.get(S(r.purchaseOrder));
    const line=po?.lines?.find(l=>S(l._id)===S(r.purchaseOrderLine));
    // Do not apply an old purchase rate in an unknown/different unit to a stock-unit BOM.
    if(!units.get(k)||!po||!line||S(line.item)!==k||S(line.uom)!==units.get(k)||S(po.supplier)!==S(r.supplier)||!r.plant||S(po.plant)!==S(r.plant))continue;
    if (!e.latest) e.latest = { rate: Number(r.rate), grn: r.number, po: po?.number || null, supplier: sups.get(S(r.supplier || po?.supplier)) || null, date: r.postedAt || r.date, batchNo: r.batchNo || null };
    if (new Date(r.postedAt || r.date) >= since) { e.qty += Number(r.qty || 0); e.value += Number(r.qty || 0) * Number(r.rate); e.receipts += 1; }
    out.set(k, e);
  }
  for (const e of out.values()) e.average = e.qty > 0 ? r2(e.value / e.qty) : null;
  return out;
}

function labourOf(operations = [], qty = 1) {
  return r2((operations || []).reduce((s, o) => s + ((Number(o.setupMinutes || 0) + Number(o.runMinutesPerUnit || 0) * qty) / 60) * Number(o.costPerHour || 0), 0));
}

/** A BOM costed at standard and at today's purchase prices, component by component. */
export async function bomCost(bomId, { qty = 1 } = {}) {
  const bom = await M('Bom').findById(bomId).populate('item', 'sku name').populate('components.item', 'sku name standardCost movingAverageCost').populate('components.uom', 'code').lean();
  if (!bom) throw E(404, 'BOM not found.');
  const scaled=await explodeBom(bom,qty);
  if(scaled.problems?.length)throw E(400,problemText(scaled));
  const prices=bom.plant?await purchasePrices(bom.components.map(c=>c.item?._id).filter(Boolean),{plant:bom.plant}):new Map();
  const lines = bom.components.map((c,index) => {
    const row=scaled.lines?.[index];if(!row?.ok)throw E(400,'BOM unit conversion must be verified before pricing.');
    const need=row.requiredQty;
    const p = prices.get(S(c.item?._id));
    const std=Number(c.rate)>0?Number(c.rate):Number(c.item?.standardCost)>0?Number(c.item.standardCost):0;
    const act = p?.latest?.rate ?? std;
    const v = variance(std, act, need);
    return {
      item: { _id: c.item?._id, sku: c.item?.sku, name: c.item?.name, uom: row.stockUom?.code || '' }, qty: need, ...v,
      standardValue: r2(std * need), actualValue: r2(act * need), averagePrice: p?.average ?? null, latest: p?.latest || null,
      reason: !p?.latest ? 'No verified comparable posted receipt — standard estimate only' : v.kind === 'NONE' ? 'Bought at standard'
        : `${v.kind === 'ADVERSE' ? 'Bought above' : 'Bought below'} standard: ${p.latest.grn}${p.latest.po ? ` / ${p.latest.po}` : ''}${p.latest.supplier ? ` from ${p.latest.supplier}` : ''} at ₹${p.latest.rate} vs ₹${r2(std)}`,
    };
  });
  const material = { standard: r2(lines.reduce((s, l) => s + l.standardValue, 0)), actual: r2(lines.reduce((s, l) => s + l.actualValue, 0)) };
  const labour = labourOf(bom.operations, qty);
  const oh = overheadPct();
  const total = (m) => r2(m + labour + ((m + labour) * oh) / 100);
  return {
    bom: { _id: bom._id, number: bom.number || bom.code, version: bom.version, product: bom.item }, qty, overheadPct: oh,
    lines: lines.sort((a, b) => b.impact - a.impact),
    totals: { material, labour, overhead: { standard: r2(((material.standard + labour) * oh) / 100), actual: r2(((material.actual + labour) * oh) / 100) }, total: { standard: total(material.standard), actual: total(material.actual) }, variance: variance(total(material.standard), total(material.actual)) },
  };
}

/** A work order's actual cost from its issues (FIFO batch costs) against its standard. */
export async function workOrderCost(woId) {
  const wo = await M('WorkOrder').findById(woId).populate('item', 'sku name').populate('components.item', 'sku name standardCost movingAverageCost').lean();
  if (!wo) throw E(404, 'Work order not found.');
  const issues=await M('MaterialIssue').find({workOrder:wo._id}).select('number').lean();
  const ledger=issues.length?await M('StockLedgerEntry').find({referenceType:'MaterialIssue',referenceId:{$in:issues.map(i=>i._id)}}).select('item warehouse direction quantity unitCost value batchNo referenceNumber postedAt').lean():[];
  const origins=await receiptProvenance(ledger);
  const byItem = new Map();
  for (const l of ledger) {
    const e = byItem.get(S(l.item)) || { qty: 0, value: 0, batches: [] };
    const sign = l.direction === 'OUT' ? 1 : -1;
    e.qty += sign * Number(l.quantity || 0); e.value += sign * Number(l.value ?? Number(l.quantity || 0) * Number(l.unitCost || 0));
    e.batches.push({ batchNo: l.batchNo || '—', qty: r3(sign * l.quantity), unitCost: r2(l.unitCost), issue: l.referenceNumber, at: l.postedAt,origin:origins.get(S(l._id))||{status:'UNKNOWN'} });
    byItem.set(S(l.item), e);
  }
  const merged = new Map();
  for (const c of wo.components || []) {
    const k = S(c.item?._id || c.item);
    const m = merged.get(k) || { item: c.item, required: 0 };
    m.required += Number(c.requiredQty || 0); merged.set(k, m);
  }
  const extra=[...byItem.keys()].filter(k=>!merged.has(k));
  if(extra.length)for(const i of await M('Item').find({_id:{$in:extra}}).select('sku name standardCost').lean())merged.set(S(i._id),{item:i,required:0});
  for(const k of extra)if(!merged.has(k))merged.set(k,{item:{_id:k},required:0});
  const lines = [...merged.entries()].map(([k, m]) => {
    const std = Number(m.item?.standardCost) > 1 ? Number(m.item.standardCost) : Number(m.item?.movingAverageCost) || 0;
    const a = byItem.get(k) || { qty: 0, value: 0, batches: [] };
    const issued = r3(a.qty);
    const actualRate = issued > 0 ? a.value / issued : null;
    const price = variance(std, actualRate, issued);
    const usage = { qty: r3(issued - m.required), impact: r2((issued - m.required) * std), kind: issued - m.required > 0.0005 ? 'ADVERSE' : issued - m.required < -0.0005 ? 'FAVOURABLE' : 'NONE' };
    return { item: { _id: m.item?._id, sku: m.item?.sku, name: m.item?.name }, required: r3(m.required), issued, standardRate: r2(std), actualRate: actualRate==null?null:r2(actualRate),
      standardValue: r2(m.required * std), actualValue: r2(a.value), price, usage, batches: a.batches };
  });
  const bom = wo.bom ? await M('Bom').findById(wo.bom).select('operations quantity').lean() : null;
  const labour = labourOf(bom?.operations, Number(wo.quantity) || 1);
  /* Posted entries only, and good output only from the final operation (an intermediate
     operation's "ok" units are the same units again). The field is okQty — there is no goodQty. */
  const entries = await M('ProductionEntry')?.collection.find({ workOrder: wo._id, status: 'POSTED' }).project({ okQty: 1, scrapQty: 1, operationSeq: 1, isFinalOperation: 1 }).toArray().catch(() => []) || [];
  const seqs = (wo.operations || []).map((o) => Number(o.seq)).filter(Number.isFinite);
  const isFinal = (e) => Boolean(e.isFinalOperation) || !seqs.length || Number(e.operationSeq) === Math.max(...seqs);
  const good = r3(entries.filter(isFinal).reduce((s, e) => s + Number(e.okQty || 0), 0));
  const scrap = r3(entries.reduce((s, e) => s + Number(e.scrapQty || 0), 0));
  const oh = overheadPct();
  const material = { standard: r2(lines.reduce((s, l) => s + l.standardValue, 0)), actual: r2(lines.reduce((s, l) => s + l.actualValue, 0)) };
  const total = { standard: r2((material.standard + labour) * (1 + oh / 100)), actual: r2((material.actual + labour) * (1 + oh / 100)) };
  const unitBase = good || Number(wo.quantity) || 1;
  return {
    workOrder: { _id: wo._id, number: wo.number, product: wo.item, quantity: wo.quantity, good, scrap },
    lines: lines.sort((a, b) => (b.price.impact + b.usage.impact) - (a.price.impact + a.usage.impact)),
    totals: {
      material, labour, overheadPct: oh, total,
      priceVariance: r2(lines.reduce((s, l) => s + l.price.impact, 0)), usageVariance: r2(lines.reduce((s, l) => s + l.usage.impact, 0)),
      variance: variance(total.standard, total.actual),
      perUnit: { standard: r2(total.standard / (Number(wo.quantity) || 1)), actual: r2(total.actual / unitBase) },
      wastage: { scrapUnits: scrap, materialOverUsed: r2(lines.filter((l) => l.usage.kind === 'ADVERSE').reduce((s, l) => s + l.usage.impact, 0)) },
    },
    note: 'Actual material = ledger cost of this order\'s issues (oldest batch first, at each batch\'s cost) less returns. Labour is the BOM routing standard until time is booked against the order.',
  };
}

/** Posted receipts priced against standard (the purchase price variance register). */
export async function purchaseVariances({ days = 90 } = {}) {
  const since = new Date(Date.now() - Number(days) * 864e5);
  const grns = await M('Grn').collection.find({ status: 'POSTED', $or: [{ postedAt: { $gte: since } }, { date: { $gte: since } }] }).project({ number: 1, postedAt: 1, date: 1, purchaseOrder: 1, supplier: 1, lines: 1 }).sort({ postedAt: -1 }).limit(500).toArray();
  const itemIds = [...new Set(grns.flatMap((g) => (g.lines || []).map((l) => S(l.item))))];
  const items = new Map((await M('Item').collection.find({ _id: { $in: itemIds.map((i) => new mongoose.Types.ObjectId(i)) } }).project({ sku: 1, name: 1, standardCost: 1, movingAverageCost: 1 }).toArray()).map((i) => [S(i._id), i]));
  const pos = new Map((await M('PurchaseOrder').collection.find({ _id: { $in: grns.map((g) => g.purchaseOrder).filter(Boolean) } }).project({ number: 1, supplier: 1 }).toArray()).map((p) => [S(p._id), p]));
  const sups = new Map((await M('Supplier').collection.find({}).project({ name: 1 }).toArray()).map((s) => [S(s._id), s.name]));
  const rows = [];
  for (const g of grns) for (const l of g.lines || []) {
    const it = items.get(S(l.item)); const qty = Number(l.acceptedQty ?? l.receivedQty ?? 0);
    if (!it || !(qty > 0) || !(Number(l.rate) > 0)) continue;
    const std = Number(it.standardCost) > 1 ? Number(it.standardCost) : null;
    if (!std) continue;
    const po = pos.get(S(g.purchaseOrder));
    rows.push({ grn: g.number, date: g.postedAt || g.date, po: po?.number || null, supplier: sups.get(S(g.supplier || po?.supplier)) || null, batchNo: l.batchNo || null,
      item: { _id: it._id, sku: it.sku, name: it.name }, qty: r3(qty), ...variance(std, l.rate, qty) });
  }
  const adverse = rows.filter((r) => r.kind === 'ADVERSE'); const favourable = rows.filter((r) => r.kind === 'FAVOURABLE');
  return { days: Number(days), rows: rows.sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact)), summary: { adverse: r2(adverse.reduce((s, r) => s + r.impact, 0)), favourable: r2(favourable.reduce((s, r) => s + r.impact, 0)), net: r2(rows.reduce((s, r) => s + r.impact, 0)), lines: rows.length } };
}

/** Where a batch came from and where it went. */
export async function batchTrace({ batchNo, item }) {
  const f = {};
  if (batchNo) f.batchNo = String(batchNo).trim();
  if (item && mongoose.isValidObjectId(String(item))) f.item = new mongoose.Types.ObjectId(String(item));
  if (!f.batchNo && !f.item) throw E(400, 'Give a batch number or an item.');
  const rows = await M('StockLedgerEntry').collection.find(f).project({ item: 1, warehouse: 1, batchNo: 1, direction: 1, quantity: 1, unitCost: 1, movementType: 1, referenceType: 1, referenceId: 1, referenceNumber: 1, postedAt: 1, balanceAfter: 1 }).sort({ postedAt: 1 }).limit(1000).toArray();
  const issueIds = rows.filter((r) => r.referenceType === 'MaterialIssue').map((r) => r.referenceId);
  const issues = new Map((issueIds.length ? await M('MaterialIssue').collection.find({ _id: { $in: issueIds } }).project({ workOrder: 1 }).toArray() : []).map((i) => [S(i._id), i]));
  const wos = new Map((await M('WorkOrder').collection.find({ _id: { $in: [...issues.values()].map((i) => i.workOrder).filter(Boolean) } }).project({ number: 1 }).toArray()).map((w) => [S(w._id), w.number]));
  const items = new Map((await M('Item').collection.find({ _id: { $in: [...new Set(rows.map((r) => S(r.item)))].map((i) => new mongoose.Types.ObjectId(i)) } }).project({ sku: 1, name: 1 }).toArray()).map((i) => [S(i._id), i]));
  return rows.map((r) => ({ at: r.postedAt, item: items.get(S(r.item))?.sku, batchNo: r.batchNo || '—', direction: r.direction, qty: r3(r.quantity), unitCost: r2(r.unitCost), movement: r.movementType,
    document: r.referenceNumber, workOrder: r.referenceType === 'MaterialIssue' ? wos.get(S(issues.get(S(r.referenceId))?.workOrder)) || null : null, balanceAfter: r3(r.balanceAfter) }));
}

export async function workOrders({ limit = 50 } = {}) {
  const rows = await M('WorkOrder').find({}).select('number item quantity status productionStage').populate('item', 'sku name').sort({ createdAt: -1 }).limit(Number(limit)).lean();
  return rows.map((w) => ({ _id: w._id, number: w.number, product: w.item?.name, quantity: w.quantity, stage: w.productionStage || w.status }));
}

export default { variance, purchasePrices, bomCost, workOrderCost, purchaseVariances, batchTrace, workOrders };
