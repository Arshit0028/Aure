import mongoose from 'mongoose';
import { applyBasis } from './costing.js';
import woCosting from './woCosting.js';

/**
 * Estimated vs actual cost of one work order — read-only.
 *
 *   Estimated   the work-order cost sheet (services/woCosting.js): BOM
 *               material at its rates plus the costing heads — the finalised
 *               snapshot when there is one, else the live sheet.
 *
 *   Actual
 *     material  what the store actually issued to the work order, at the cost
 *               the stock ledger posted it at (FIFO batch cost) — material
 *               issues and store requisitions, net of returns.
 *     labour /  run minutes on POSTED production entries × the machine's
 *     machine   hourly rate, else its work centre's cost per hour, else the
 *               work centre of the operation. Entries with no rate anywhere
 *               are listed and counted as unrated, not silently zero.
 *     overhead  the sheet's other heads (overhead, packing, testing,
 *               transport, other) applied on the same basis as the estimate,
 *               but to the actual material / works cost.
 *
 *   Variance    actual − estimated, per bucket, per unit and per material.
 *
 * Nothing here writes; finalising and reopening stay on the cost sheet.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const LABOUR_HEADS = new Set(['labour', 'manufacturing']);

async function actualMaterial(wo) {
  const issues = M('MaterialIssue') ? await M('MaterialIssue').find({ workOrder: wo._id }).select('_id').lean() : [];
  const reqs = M('StoreRequisition') ? await M('StoreRequisition').find({ workOrder: wo._id }).select('_id').lean() : [];
  const refs = [...issues.map((i) => i._id), ...reqs.map((r) => r._id)];
  if (!refs.length) return new Map();
  const entries = await M('StockLedgerEntry').find({ referenceId: { $in: refs }, referenceType: { $in: ['MaterialIssue', 'StoreRequisition'] } })
    .select('item direction quantity value unitCost').lean();
  const out = new Map();
  for (const e of entries) {
    const sign = e.direction === 'OUT' ? 1 : -1;
    const cur = out.get(S(e.item)) || { qty: 0, value: 0 };
    cur.qty = r4(cur.qty + sign * Number(e.quantity || 0));
    cur.value = r2(cur.value + sign * Number(e.value ?? Number(e.quantity || 0) * Number(e.unitCost || 0)));
    out.set(S(e.item), cur);
  }
  return out;
}

async function actualLabour(wo) {
  const entries = await M('ProductionEntry').find({ workOrder: wo._id, status: 'POSTED' })
    .select('number date operationSeq machine operator runMinutes downtimeMinutes okQty scrapQty')
    .populate('machine', 'code name hourlyRate workCenter').populate('operator', 'name').sort({ date: 1 }).lean();
  const wcIds = new Set();
  for (const e of entries) if (e.machine?.workCenter) wcIds.add(S(e.machine.workCenter));
  for (const op of wo.operations || []) if (op.workCenter) wcIds.add(S(op.workCenter));
  const wcs = wcIds.size ? await M('WorkCenter').find({ _id: { $in: [...wcIds] } }).select('code costPerHour').lean() : [];
  const wcRate = new Map(wcs.map((w) => [S(w._id), Number(w.costPerHour || 0)]));
  const opWc = new Map((wo.operations || []).map((op) => [Number(op.seq), S(op.workCenter)]));
  return entries.map((e) => {
    const hours = r4(Number(e.runMinutes || 0) / 60);
    const rate = Number(e.machine?.hourlyRate || 0) || wcRate.get(S(e.machine?.workCenter)) || wcRate.get(opWc.get(Number(e.operationSeq))) || 0;
    const source = e.machine?.hourlyRate ? 'machine' : wcRate.get(S(e.machine?.workCenter)) ? 'work centre' : wcRate.get(opWc.get(Number(e.operationSeq))) ? 'operation work centre' : null;
    return {
      entry: e.number, date: e.date, operationSeq: e.operationSeq, machine: e.machine ? `${e.machine.code} — ${e.machine.name}` : null,
      operator: e.operator?.name || null, minutes: Number(e.runMinutes || 0), hours, rate: rate || null, rateSource: source,
      amount: r2(hours * rate), okQty: e.okQty || 0, scrapQty: e.scrapQty || 0,
    };
  });
}

export async function actuals(woId) {
  const est = await woCosting.view(woId);
  const wo = await M('WorkOrder').findById(est.workOrder._id).select('number quantity producedQty operations attachments productionStage').lean();
  const [issued, labourLines] = await Promise.all([actualMaterial(wo), actualLabour(wo)]);

  /* Estimated buckets from the sheet. */
  const s = est.summary || {};
  const headAmt = (pred) => r2((s.heads || []).filter(pred).reduce((a, h) => a + Number(h.amount || 0), 0));
  const estimated = {
    material: r2(s.material),
    labour: headAmt((h) => LABOUR_HEADS.has(h.key)),
    overhead: headAmt((h) => !LABOUR_HEADS.has(h.key)),
    total: r2(s.totalCost),
  };

  /* Actual buckets. */
  const items = new Set([...issued.keys(), ...est.lines.map((l) => S(l.item))]);
  const itemRows = await M('Item').find({ _id: { $in: [...items] } }).select('sku name').lean();
  const itemOf = new Map(itemRows.map((i) => [S(i._id), i]));
  const materialLines = [...items].map((id) => {
    const e = est.lines.find((l) => S(l.item) === id);
    const a = issued.get(id) || { qty: 0, value: 0 };
    const estAmount = e?.amount ?? null;
    return {
      item: id, sku: e?.sku || itemOf.get(id)?.sku || '', name: e?.name || itemOf.get(id)?.name || '', uom: e?.uom || '',
      estQty: e?.qty ?? 0, estRate: e?.rate ?? null, estAmount,
      actualQty: a.qty, actualValue: a.value, actualRate: a.qty ? r2(a.value / a.qty) : null,
      qtyVariance: r4(a.qty - (e?.qty ?? 0)), valueVariance: estAmount == null ? null : r2(a.value - estAmount),
      notOnBom: !e,
    };
  }).sort((x, y) => Math.abs(y.valueVariance ?? y.actualValue) - Math.abs(x.valueVariance ?? x.actualValue));
  const material = r2(materialLines.reduce((a, l) => a + l.actualValue, 0));
  const labour = r2(labourLines.reduce((a, l) => a + l.amount, 0));
  const otherHeads = (est.heads || []).filter((h) => !LABOUR_HEADS.has(h.key));
  const primary = otherHeads.filter((h) => h.basis !== 'PCT_OF_WORKS_COST').map((h) => ({ ...h, amount: applyBasis(h, { material, worksCost: 0 }) }));
  const works = r2(material + labour + primary.reduce((a, h) => a + h.amount, 0));
  const secondary = otherHeads.filter((h) => h.basis === 'PCT_OF_WORKS_COST').map((h) => ({ ...h, amount: applyBasis(h, { material, worksCost: works }) }));
  const overheadLines = [...primary, ...secondary].map((h) => ({ key: h.key, label: h.label, basis: h.basis, value: h.value, amount: r2(h.amount) }));
  const overhead = r2(overheadLines.reduce((a, h) => a + h.amount, 0));
  const actual = { material, labour, overhead, total: r2(material + labour + overhead) };

  const qty = Number(wo.quantity) > 0 ? Number(wo.quantity) : 1;
  const produced = Number(wo.producedQty || 0);
  const bucket = (k) => {
    const v = r2(actual[k] - estimated[k]);
    return { estimated: estimated[k], actual: actual[k], variance: v, variancePct: estimated[k] ? r2((v / estimated[k]) * 100) : null };
  };

  /* Attachments: the work order's own and those filed against its costing. */
  const files = await M('FileAsset').find({ $or: [{ entityType: 'WorkOrder', entityId: wo._id }, { entityType: 'WoCost', entityId: wo._id }] })
    .select('originalName secureUrl mimeType bytes entityType createdAt uploadedBy').populate('uploadedBy', 'name').sort({ createdAt: -1 }).lean();

  /* History: the sheet's own steps plus the audit trail of costing actions on this work order. */
  const audit = M('AuditEvent') ? await M('AuditEvent').find({ entityId: wo._id, $or: [{ module: 'costing' }, { entityType: 'WoCostSheet' }, { message: /cost/i }] })
    .sort({ createdAt: -1 }).limit(60).select('action message actorName createdAt').lean() : [];
  const history = [
    ...(est.history || []).map((h) => ({ at: h.at, by: h.byName, action: h.action, note: h.note, source: 'sheet' })),
    ...audit.map((a) => ({ at: a.createdAt, by: a.actorName, action: a.action, note: a.message, source: 'audit' })),
  ].sort((a, b) => new Date(b.at) - new Date(a.at));

  return {
    workOrder: { ...est.workOrder, producedQty: produced, stage: wo.productionStage },
    sheetStatus: est.status,
    estimatedSource: est.final ? 'FINALISED' : 'LIVE',
    buckets: { material: bucket('material'), labour: bucket('labour'), overhead: bucket('overhead'), total: bucket('total') },
    perUnit: {
      estimated: r2(estimated.total / qty),
      /* Actual per unit is over what was built so far, not the order quantity. */
      actual: produced > 0 ? r2(actual.total / produced) : null,
      basisQty: { planned: qty, produced },
    },
    materialLines,
    labourLines,
    unratedLabourEntries: labourLines.filter((l) => !l.rate && l.minutes > 0).length,
    overheadLines,
    attachments: files,
    history,
    notes: [
      est.stale && est.staleNote,
      !labourLines.length && 'No posted production entries yet — actual labour is zero until the floor books time.',
      est.status === 'NOT_STARTED' && 'The cost sheet has not been started — the estimate uses automatic material rates and no other heads.',
    ].filter(Boolean),
  };
}

export default { actuals };
