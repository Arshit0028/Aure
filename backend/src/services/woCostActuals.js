import mongoose from 'mongoose';
import { applyBasis } from './costing.js';
import woCosting, { postedCostInputs } from './woCosting.js';
import { componentFigures } from './woMaterialCost.js';
import { absorbedSoFar } from './woOutputCost.js';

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


async function labourByOrder(orders) {
  const entries = await M('ProductionEntry').find({ workOrder: { $in: orders.map(w => w._id) }, status: 'POSTED' })
    .select('workOrder number date operationSeq machine operator runMinutes downtimeMinutes okQty scrapQty runRate runRateSource runCost outputValue')
    .populate('machine', 'code name hourlyRate workCenter').populate('operator', 'name').sort({ date: 1 }).lean();
  const wcIds = new Set();
  for (const e of entries) if (e.machine?.workCenter) wcIds.add(S(e.machine.workCenter));
  for (const wo of orders) for (const op of wo.operations || []) if (op.workCenter) wcIds.add(S(op.workCenter));
  const wcs = wcIds.size ? await M('WorkCenter').find({ _id: { $in: [...wcIds] } }).select('code costPerHour').lean() : [];
  const wcRate = new Map(wcs.map((w) => [S(w._id), Number(w.costPerHour || 0)]));
  const byOrder = new Map(orders.map(wo => [S(wo._id), []]));
  for (const entry of entries) byOrder.get(S(entry.workOrder)).push(entry);
  return orders.map(wo => priceLabour(wo, byOrder.get(S(wo._id)), wcRate));
}

function priceLabour(wo, entries, wcRate) {
  const opWc = new Map((wo.operations || []).map((op) => [Number(op.seq), S(op.workCenter)]));
  return entries.map((e) => {
    const hours = r4(Number(e.runMinutes || 0) / 60);
    /* Entries posted since the rate was fixed at posting carry it; older ones are rated from today's masters. */
    const stamped = e.runRate != null;
    const rate = stamped ? Number(e.runRate) : Number(e.machine?.hourlyRate || 0) || wcRate.get(S(e.machine?.workCenter)) || wcRate.get(opWc.get(Number(e.operationSeq))) || 0;
    const source = stamped ? (e.runRateSource || null) : e.machine?.hourlyRate ? 'machine' : wcRate.get(S(e.machine?.workCenter)) ? 'work centre' : wcRate.get(opWc.get(Number(e.operationSeq))) ? 'operation work centre' : null;
    return {
      stamped, outputValue: e.outputValue ?? null,
      entry: e.number, date: e.date, operationSeq: e.operationSeq, machine: e.machine ? `${e.machine.code} — ${e.machine.name}` : null,
      operator: e.operator?.name || null, minutes: Number(e.runMinutes || 0), hours, rate: rate || null, rateSource: source,
      amount: stamped ? r2(e.runCost) : r2(hours * rate), okQty: e.okQty || 0, scrapQty: e.scrapQty || 0,
    };
  });
}

function postedCharges(material, labourLines, heads) {
  const labour = r2(labourLines.reduce((a, l) => a + l.amount, 0));
  const otherHeads = (heads || []).filter((h) => !LABOUR_HEADS.has(h.key));
  const primary = otherHeads.filter((h) => h.basis !== 'PCT_OF_WORKS_COST').map((h) => ({ ...h, amount: applyBasis(h, { material, worksCost: 0 }) }));
  const works = r2(material + labour + primary.reduce((a, h) => a + h.amount, 0));
  const secondary = otherHeads.filter((h) => h.basis === 'PCT_OF_WORKS_COST').map((h) => ({ ...h, amount: applyBasis(h, { material, worksCost: works }) }));
  const overheadLines = [...primary, ...secondary].map((h) => ({ key: h.key, label: h.label, basis: h.basis, value: h.value, amount: r2(h.amount) }));
  return { labour, overheadLines };
}

// Keep the batches small even on a large contract. The summary and drill-down
// use identical labour rates, posted material valuation and overhead bases.
export async function postedActuals(orders) {
  const out = [];
  for (let i = 0; i < orders.length; i += 40) {
    const batch = orders.slice(i, i + 40);
    const [inputs, lines] = await Promise.all([
      postedCostInputs(batch.map(wo => wo._id)),
      labourByOrder(batch),
    ]);
    inputs.forEach(({ material, heads }, index) => {
      out.push({ material, ...postedCharges(material, lines[index], heads) });
    });
  }
  return out;
}

/* `brief`: the figures only (no attachments or history) — for order costing over many work orders. */
export async function actuals(woId, { brief = false } = {}) {
  const est = await woCosting.view(woId, { trace: !brief });
  const wo = await M('WorkOrder').findById(est.workOrder._id).select('number quantity producedQty scrapQty operations attachments productionStage status components wastage materialCost operationCost fgValueAbsorbed shortClosedAt').lean();
  const issued=new Map(est.lines.map(l=>[S(l.item),{qty:l.actualIssuedQty,value:l.actualIssuedValue,movements:l.issuedMovements||[]} ]));
  const [labourLines] = await labourByOrder([wo]);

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
  for (const c of wo.components || []) items.add(S(c.item));
  const itemRows = await M('Item').find({ _id: { $in: [...items] } }).select('sku name lastPurchaseRate').lean();
  const itemOf = new Map(itemRows.map((i) => [S(i._id), i]));
  const materialLines = [...items].map((id) => {
    const e = est.lines.find((l) => S(l.item) === id);
    const a = issued.get(id) || { qty: 0, value: 0 };
    const estAmount = e?.amount ?? null;
    /* The work order's own movement counts for this item (summed over duplicate BOM lines). */
    const comps = (wo.components || []).filter((c) => S(c.item) === id);
    const sum = (k) => r4(comps.reduce((t, c) => t + componentFigures(c)[k], 0));
    const wasted = (wo.wastage || []).filter((w) => S(w.item) === id);
    return {
      issuedQty: sum('issued'), returnedQty: sum('returned'), wastedQty: sum('wasted'), consumedQty: sum('consumed'), remainingQty: sum('remaining'),
      wastedValue: r2(wasted.reduce((t, w) => t + Number(w.value || 0), 0)),
      lastPurchaseRate: itemOf.get(id)?.lastPurchaseRate ?? null,
      components: comps.map((c) => ({ _id: c._id, ...componentFigures(c) })),
      item: id, sku: e?.sku || itemOf.get(id)?.sku || '', name: e?.name || itemOf.get(id)?.name || '', uom: e?.uom || '',
      estQty: e?.qty ?? 0, estRate: e?.rate ?? null, estAmount,
      actualQty: a.qty, actualValue: a.value, actualRate: a.qty>0 ? r4(a.value / a.qty) : null, issuedMovements:brief?[]:a.movements||[],
      qtyVariance: r4(a.qty - (e?.qty ?? 0)), valueVariance: estAmount == null ? null : r2(a.value - estAmount),
      notOnBom: !e,
    };
  }).sort((x, y) => Math.abs(y.valueVariance ?? y.actualValue) - Math.abs(x.valueVariance ?? x.actualValue));
  const material = r2(materialLines.reduce((a, l) => a + l.actualValue, 0));
  const { labour, overheadLines } = postedCharges(material, labourLines, est.usingDefaults ? [] : est.heads);
  const overhead = r2(overheadLines.reduce((a, h) => a + h.amount, 0));
  const actual = { material, labour, overhead, total: r2(material + labour + overhead) };

  const qty = Number(wo.quantity) > 0 ? Number(wo.quantity) : 1;
  const produced = Number(wo.producedQty || 0);
  const bucket = (k) => {
    const v = r2(actual[k] - estimated[k]);
    return { estimated: estimated[k], actual: actual[k], variance: v, variancePct: estimated[k] ? r2((v / estimated[k]) * 100) : null };
  };

  /* Attachments: the work order's own and those filed against its costing. */
  const files = brief ? [] : await M('FileAsset').find({ $or: [{ entityType: 'WorkOrder', entityId: wo._id }, { entityType: 'WoCost', entityId: wo._id }] })
    .select('originalName secureUrl mimeType bytes entityType createdAt uploadedBy').populate('uploadedBy', 'name').sort({ createdAt: -1 }).lean();

  /* History: the sheet's own steps plus the audit trail of costing actions on this work order. */
  const audit = !brief && M('AuditEvent') ? await M('AuditEvent').find({ entityId: wo._id, $or: [{ module: 'costing' }, { entityType: 'WoCostSheet' }, { message: /cost/i }] })
    .sort({ createdAt: -1 }).limit(60).select('action message actorName createdAt').lean() : [];
  const history = [
    ...(est.history || []).map((h) => ({ at: h.at, by: h.byName, action: h.action, note: h.note, source: 'sheet' })),
    ...audit.map((a) => ({ at: a.createdAt, by: a.actorName, action: a.action, note: a.message, source: 'audit' })),
  ].sort((a, b) => new Date(b.at) - new Date(a.at));

  /*
   * Reconciliation: the same money seen from each side. The work order's running cost (written by each posting)
   * against the ledger, and what output has put into finished-goods stock against that cost. Differences are
   * shown, never netted away.
   */
  const absorbed = await absorbedSoFar(wo);
  const runningCost = r2(Number(wo.materialCost || 0) + Number(wo.operationCost || 0));
  const reconciliation = {
    material: { workOrder: r2(wo.materialCost), ledger: material, difference: r2(Number(wo.materialCost || 0) - material) },
    labour: { workOrder: r2(wo.operationCost), entries: labour, difference: r2(Number(wo.operationCost || 0) - labour),
      note: labourLines.some((l) => !l.stamped) ? 'Entries posted before rates were fixed at posting are rated from today\'s machine / work-centre masters here; the work order itself recorded what was sent at the time.' : null },
    finishedGoods: {
      cost: runningCost, absorbed, unabsorbed: r2(runningCost - absorbed),
      perUnit: produced > 0 ? r2(absorbed / produced) : null,
      note: produced >= qty || wo.shortClosedAt ? null : `${produced} of ${qty} built — the rest of the cost goes into stock with the units still to come.`,
    },
    wastage: { qty: r4((wo.wastage || []).reduce((t, w) => t + Number(w.quantity || 0), 0)), value: r2((wo.wastage || []).reduce((t, w) => t + Number(w.value || 0), 0)), entries: (wo.wastage || []).length },
    valuation: 'FIFO by batch: each issue draws the oldest batch first at that batch\'s own cost (a moving average within the batch). Returns are credited at what the work order was charged.',
  };

  return {
    reconciliation,
    wastage: (wo.wastage || []).map((w) => ({ _id: w._id, item: S(w.item), sku: itemOf.get(S(w.item))?.sku || '', quantity: w.quantity, unitCost: w.unitCost, value: w.value, reason: w.reason, by: w.byName, at: w.at })).sort((a, b) => new Date(b.at) - new Date(a.at)),
    workOrder: { ...est.workOrder, producedQty: produced, scrapQty: wo.scrapQty || 0, stage: wo.productionStage, status: wo.status, shortClosed: Boolean(wo.shortClosedAt) },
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
      est.ledgerCheck?.ok===false && 'Posted Store ledger value differs from the WO recorded material cost; reconcile before approving costing.',
      !labourLines.length && 'No posted production entries yet — actual labour is zero until the floor books time.',
      !wo.components?.length && 'No BOM attached. Material estimate is unavailable. You can still set labour and overheads.',
      est.live.unpricedLines > 0 && !est.final && est.live.unpricedLines + ' material lines need rates. Estimated totals are partial.',
      est.usingDefaults && 'Plant defaults are included in the estimate only. Save costs to apply them to this work order.',
    ].filter(Boolean),
  };
}

export default { actuals };
