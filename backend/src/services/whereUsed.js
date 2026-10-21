import mongoose from 'mongoose';

/**
 * Where a BOM version or a drawing revision has been used: every work order on it now or
 * before (its engineering history keeps that), with the customer, lead, accepted quotation and
 * sales order behind it, the production batches posted under that revision, who approved the
 * BOM / drawing on the work order and when, and who created and last changed the work order.
 *
 *   ?item=      every BOM version of a product (grouped by version)
 *   ?bom=       one BOM version
 *   ?designPackage= / ?designRevision=   the same for drawings
 *   ?q=         narrows to rows whose customer, lead, quotation, order or work order matches
 *
 * Read only. Built from what is stored — nothing here is estimated or invented: a work order
 * created before engineering history was kept shows its current revision only.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const isId = (v) => mongoose.isValidObjectId(S(v));
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const name = (u) => (u && typeof u === 'object' ? u.name || u.email || null : null);

export async function whereUsed({ item, bom, designPackage, designRevision, q } = {}) {
  /* The revisions asked about. */
  let boms = [];
  let revisions = [];
  if (isId(bom)) boms = await M('Bom').find({ _id: oid(bom) }).lean();
  else if (isId(item)) boms = await M('Bom').find({ item: oid(item) }).sort({ version: -1 }).lean();
  if (isId(designRevision)) revisions = await M('DesignRevision').find({ _id: oid(designRevision) }).lean();
  else if (isId(designPackage)) revisions = await M('DesignRevision').find({ package: oid(designPackage) }).sort({ sequence: -1 }).lean();
  if (!boms.length && !revisions.length) {
    throw Object.assign(new Error('Choose the product, BOM or design to look up.'), { status: 400, statusCode: 400, expose: true, code: 'BAD_REQUEST' });
  }
  const bomIds = boms.map((b) => b._id);
  const revIds = revisions.map((r) => r._id);

  const or = [];
  if (bomIds.length) or.push({ bom: { $in: bomIds } }, { pendingBom: { $in: bomIds } }, { engineeringHistory: { $elemMatch: { kind: 'BOM', ref: { $in: bomIds } } } });
  if (revIds.length) or.push({ designRevision: { $in: revIds } }, { pendingDesignRevision: { $in: revIds } }, { engineeringHistory: { $elemMatch: { kind: 'DESIGN', ref: { $in: revIds } } } });
  /* Work orders whose posted production was stamped with the revision, even if they moved on since. */
  const stampFilter = { $or: [...(bomIds.length ? [{ bom: { $in: bomIds } }] : []), ...(revIds.length ? [{ designRevision: { $in: revIds } }] : [])] };
  const stampedWos = await M('ProductionEntry').distinct('workOrder', stampFilter);
  if (stampedWos.length) or.push({ _id: { $in: stampedWos } });

  const wos = await M('WorkOrder').find({ $or: or })
    .select('number productionStage status quantity producedQty item bom bomVersion pendingBom designRevision designRevisionNo pendingDesignRevision salesOrder salesOrderNumber customer engineeringHistory designUpdateAvailable bomAttachedAt bomAttachedBy bomApprovedAt bomApprovedBy designAttachedAt designAttachedBy designApprovedAt designApprovedBy createdAt createdBy updatedAt updatedBy')
    .populate('customer', 'name code')
    .populate('item', 'sku name')
    .populate('createdBy updatedBy bomAttachedBy bomApprovedBy designAttachedBy designApprovedBy', 'name email')
    .sort({ createdAt: -1 })
    .limit(500)
    .lean();

  const soIds = [...new Set(wos.map((w) => S(w.salesOrder)).filter(isId))].map(oid);
  const sos = soIds.length ? await M('SalesOrder').find({ _id: { $in: soIds } }).select('number date status confirmedAt quotation lead customer').lean() : [];
  const qIds = [...new Set(sos.map((o) => S(o.quotation)).filter(isId))].map(oid);
  const leadIds = [...new Set(sos.map((o) => S(o.lead)).filter(isId))].map(oid);
  const [quotes, leads, entries] = await Promise.all([
    qIds.length ? M('Quotation').find({ _id: { $in: qIds } }).select('number revisionNo customerDecision decisionAt status').lean() : [],
    leadIds.length && M('Lead') ? M('Lead').find({ _id: { $in: leadIds } }).select('number companyName title').lean() : [],
    wos.length ? M('ProductionEntry').find({ workOrder: { $in: wos.map((w) => w._id) }, status: 'POSTED' })
      .select('number workOrder date okQty scrapQty batchNo bom bomVersion designRevision designRevisionNo postedAt').sort({ date: 1 }).lean() : [],
  ]);
  const soOf = new Map(sos.map((o) => [S(o._id), o]));
  const qOf = new Map(quotes.map((x) => [S(x._id), x]));
  const leadOf = new Map(leads.map((x) => [S(x._id), x]));
  const bomOf = new Map(boms.map((b) => [S(b._id), b]));
  const revOf = new Map(revisions.map((r) => [S(r._id), r]));
  const inBoms = (id) => bomOf.has(S(id));
  const inRevs = (id) => revOf.has(S(id));

  let rows = wos.map((w) => {
    const so = soOf.get(S(w.salesOrder));
    const quote = so ? qOf.get(S(so.quotation)) : null;
    const lead = so ? leadOf.get(S(so.lead)) : null;
    const history = (w.engineeringHistory || []).filter((h) => (h.kind === 'BOM' && inBoms(h.ref)) || (h.kind === 'DESIGN' && inRevs(h.ref)));
    const batches = entries.filter((e) => S(e.workOrder) === S(w._id) && (inBoms(e.bom) || inRevs(e.designRevision) || (!e.bom && !e.designRevision)))
      .map((e) => ({ number: e.number, date: e.date || e.postedAt, okQty: e.okQty, scrapQty: e.scrapQty, batchNo: e.batchNo || null, bomVersion: e.bomVersion ?? null, designRevisionNo: e.designRevisionNo || null, stamped: Boolean(e.bom || e.designRevision) }));
    const onBomNow = inBoms(w.bom);
    const onRevNow = inRevs(w.designRevision);
    return {
      workOrder: { _id: w._id, number: w.number, stage: w.productionStage, status: w.status, quantity: w.quantity, producedQty: w.producedQty || 0, product: w.item ? { sku: w.item.sku, name: w.item.name } : null, createdAt: w.createdAt, createdBy: name(w.createdBy), updatedAt: w.updatedAt, updatedBy: name(w.updatedBy) },
      usage: onBomNow || onRevNow ? 'CURRENT' : (S(w.pendingBom) && inBoms(w.pendingBom)) || (S(w.pendingDesignRevision) && inRevs(w.pendingDesignRevision)) ? 'AWAITING_APPROVAL' : 'EARLIER',
      bom: w.bom ? { version: w.bomVersion ?? bomOf.get(S(w.bom))?.version ?? null, attachedAt: w.bomAttachedAt || null, attachedBy: name(w.bomAttachedBy), approvedAt: w.bomApprovedAt || null, approvedBy: name(w.bomApprovedBy) } : null,
      design: w.designRevision ? { revisionNo: w.designRevisionNo || revOf.get(S(w.designRevision))?.revisionNo || null, attachedAt: w.designAttachedAt || null, attachedBy: name(w.designAttachedBy), approvedAt: w.designApprovedAt || null, approvedBy: name(w.designApprovedBy) } : null,
      newerDrawingWaiting: w.designUpdateAvailable?.revisionNo || null,
      history: history.map((h) => ({ kind: h.kind, label: h.label, at: h.at, reason: h.reason || null })),
      customer: w.customer ? { name: w.customer.name, code: w.customer.code } : null,
      lead: lead ? { _id: lead._id, number: lead.number, name: lead.companyName || lead.title } : null,
      quotation: quote ? { _id: quote._id, number: quote.number, revisionNo: quote.revisionNo, decision: quote.customerDecision, decidedAt: quote.decisionAt || null } : null,
      salesOrder: so ? { _id: so._id, number: so.number, date: so.date, confirmedAt: so.confirmedAt || null } : (w.salesOrderNumber ? { number: w.salesOrderNumber } : null),
      batches,
      producedUnderThis: batches.filter((b) => b.stamped).reduce((t, b) => t + Number(b.okQty || 0), 0),
    };
  });

  const text = String(q || '').trim().toLowerCase();
  if (text) {
    rows = rows.filter((r) => [r.workOrder.number, r.customer?.name, r.customer?.code, r.lead?.number, r.lead?.name, r.quotation?.number, r.salesOrder?.number, ...r.batches.map((b) => b.batchNo)]
      .filter(Boolean).some((v) => String(v).toLowerCase().includes(text)));
  }

  /* One line per version / revision asked about: how much rests on it. */
  const versions = [
    ...boms.map((b) => ({
      kind: 'BOM', _id: b._id, label: `v${b.version}`, number: b.number || b.code, status: b.status, isDefault: Boolean(b.isDefault),
      createdAt: b.createdAt, approvedAt: b.approval?.approvedAt || null, activatedAt: b.activatedAt || null, supersededAt: b.supersededAt || null,
      workOrders: rows.filter((r) => r.bom?.version === b.version && r.usage === 'CURRENT').length,
      earlier: rows.filter((r) => r.history.some((h) => h.kind === 'BOM' && h.label === `v${b.version}`) && r.bom?.version !== b.version).length,
    })),
    ...revisions.map((r) => ({
      kind: 'DESIGN', _id: r._id, label: r.revisionNo, status: r.status, createdAt: r.createdAt, approvedAt: r.approval?.approvedAt || null,
      workOrders: rows.filter((x) => x.design?.revisionNo === r.revisionNo && x.usage === 'CURRENT').length,
      earlier: rows.filter((x) => x.history.some((h) => h.kind === 'DESIGN' && h.label === r.revisionNo) && x.design?.revisionNo !== r.revisionNo).length,
    })),
  ];
  return { versions, rows, total: rows.length };
}

export default { whereUsed };
