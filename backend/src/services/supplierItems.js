import mongoose from 'mongoose';
import { lastPurchases } from './purchasePriceHistory.js';
import { internalSupplierItemCode, leadDays } from './supplierCostPolicy.js';
import { recordAudit } from './audit.js';
import { AppError, badRequest, notFound } from '../utils/errors.js';
import { supplierOrderEligibility } from './supplierRegistrationPolicy.js';

/**
 * Which suppliers may supply which items (Item.approvedSuppliers).
 *
 *   RFQ        only suppliers mapped to at least one requested item are offered,
 *              and a supplier is asked only for the items it is mapped to;
 *   quotation  a supplier may quote only items it is mapped to;
 *   history    a GRN posted against a supplier's PO records the real rate and
 *              date on the mapping (lastRate, lastPurchasedAt).
 *
 * Item.preferredSupplier counts as a mapping, so existing data keeps working.
 * Nothing here invents a supplier or a price: mappings are added by a user or
 * from posted purchase history (seed/mapSuppliersFromHistory.js).
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');

const mappedIds = (item) => new Set([
  ...(item.approvedSuppliers || []).map((a) => S(a.supplier)),
  ...(item.preferredSupplier ? [S(item.preferredSupplier)] : []),
]);

/** Map itemId → Set(supplierId). */
export async function mappingFor(itemIds) {
  const items = await M('Item').find({ _id: { $in: itemIds.map(S).filter((x) => mongoose.isValidObjectId(x)) } })
    .select('sku name approvedSuppliers preferredSupplier').lean();
  return new Map(items.map((i) => [S(i._id), { sku: i.sku, name: i.name, suppliers: mappedIds(i) }]));
}

/**
 * Suppliers eligible for these items: mapped to at least one. Each comes with
 * the items it covers, so the RFQ screen can say "covers 3 of 5 lines".
 */
export async function eligibleSuppliers(itemIds, {includeBlocked=false}={}) {
  const map = await mappingFor(itemIds);
  const covers = new Map();
  for (const [itemId, m] of map) for (const sid of m.suppliers) covers.set(sid, [...(covers.get(sid) || []), itemId]);
  if (!covers.size) return [];
  const sups = await M('Supplier').find({ _id: { $in: [...covers.keys()] }, ...(includeBlocked?{}:(await import('./supplierRegistration.js')).eligibleSupplierFilter()) })
    .select('code name gstin city state stateCode rating onTimeDeliveryPct qualityRejectPct paymentTermDays registrationStatus isActive').lean();
  return sups.map((s) => ({
    ...s,
    ...supplierOrderEligibility(s),
    covers: covers.get(S(s._id)) || [],
    coversCount: (covers.get(S(s._id)) || []).length,
    totalItems: map.size,
  })).sort((a, b) => b.coversCount - a.coversCount || (b.rating || 0) - (a.rating || 0) || String(a.name).localeCompare(String(b.name)));
}

/**
 * Throws naming each (item, supplier) pair that is not mapped — code SUPPLIER_NOT_MAPPED,
 * details.items listing them, so a screen can mark the lines.
 */
export async function assertMapped(pairs) {
  const map = await mappingFor(pairs.map((p) => p.item));
  const bad = pairs.filter((p) => !map.get(S(p.item))?.suppliers.has(S(p.supplier)));
  if (bad.length) {
    const sup = await M('Supplier').find({ _id: { $in: [...new Set(bad.map((b) => S(b.supplier)))] } }).select('name').lean();
    const nameOf = new Map(sup.map((x) => [S(x._id), x.name]));
    const sku = (b) => map.get(S(b.item))?.sku || 'an item not on the Item Master';
    const list = (xs) => `${xs.slice(0, 6).join(', ')}${xs.length > 6 ? ` and ${xs.length - 6} more` : ''}`;
    const one = sup.length === 1 ? sup[0].name : null;
    throw new AppError(
      one
        ? `${one} is not an approved supplier for ${list(bad.map(sku))}. Only items mapped to ${one} can be ordered from it — map them on the supplier's page (Purchase › Suppliers › ${one} › Items), or order them from a supplier that is approved for them.`
        : `Not an approved supplier for: ${list(bad.map((b) => `${sku(b)} (${nameOf.get(S(b.supplier)) || 'supplier'})`))}. Map the supplier to the item on the supplier's page first.`,
      400, 'SUPPLIER_NOT_MAPPED',
      { items: bad.map((b) => ({ item: S(b.item), sku: map.get(S(b.item))?.sku || null, supplier: S(b.supplier) })) },
    );
  }
}

/**
 * The Item Master items a supplier may be ordered for — what a manual PO line can pick once the
 * supplier is chosen. Active stock items (not Product Master products) mapped to the supplier
 * (approvedSuppliers, or preferredSupplier), searchable and paged, with the group counts for the
 * chips and the mapping's last rate and supplier code.
 */
/* `type: 'SERVICE'` narrows to Service Item Master lines (what a service PO may carry). */
export async function orderableItems(supplier, { q, materialGroup, type, page = 1, limit = 30 } = {}) {
  if (!mongoose.isValidObjectId(S(supplier))) throw badRequest('Choose the supplier.');
  const sup = await M('Supplier').findById(supplier).select('code name isActive').lean();
  if (!sup) throw notFound('Supplier not found.');
  const sid = new mongoose.Types.ObjectId(S(supplier));
  const base = { isActive: { $ne: false }, isProduct: { $ne: true }, $or: [{ 'approvedSuppliers.supplier': sid }, { preferredSupplier: sid }] };
  if (String(type || '').toUpperCase() === 'SERVICE') base.type = 'SERVICE';
  const filter = { ...base };
  const text = String(q || '').trim().slice(0, 60);
  if (text) {
    const rx = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$and = [{ $or: [{ sku: rx }, { name: rx }] }];
  }
  if (materialGroup === 'none') filter.materialGroup = null;
  else if (mongoose.isValidObjectId(S(materialGroup))) filter.materialGroup = new mongoose.Types.ObjectId(S(materialGroup));
  const size = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const pg = Math.max(Number(page) || 1, 1);
  const [total, rows, byGroup] = await Promise.all([
    M('Item').countDocuments(filter),
    M('Item').find(filter).sort({ sku: 1 }).skip((pg - 1) * size).limit(size)
      .select('sku name type uom materialGroup movingAverageCost hsnSac approvedSuppliers preferredSupplier')
      .populate('uom', 'code name').populate('materialGroup', 'code name').lean(),
    M('Item').aggregate([{ $match: base }, { $group: { _id: '$materialGroup', count: { $sum: 1 } } }]),
  ]);
  const groupDocs = await M('MaterialGroup').find({ _id: { $in: byGroup.map((g) => g._id).filter(Boolean) } }).select('code name').lean();
  const gOf = new Map(groupDocs.map((g) => [S(g._id), g]));
  const groups = byGroup.filter((g) => g._id && gOf.has(S(g._id)))
    .map((g) => ({ _id: g._id, code: gOf.get(S(g._id)).code, name: gOf.get(S(g._id)).name, count: g.count }))
    .sort((a, b) => String(a.code).localeCompare(String(b.code)));
  const data = rows.map(({ approvedSuppliers, preferredSupplier, ...i }) => {
    const a = (approvedSuppliers || []).find((x) => S(x.supplier) === S(sid));
    return { ...i, mapping: { lastRate: a?.lastRate ?? null, supplierItemCode: a?.supplierItemCode || null, leadTimeDays: a?.leadTimeDays ?? null, isPreferred: Boolean(a?.isPreferred) || S(preferredSupplier) === S(sid) } };
  });
  return {
    data,
    meta: { total, page: pg, limit: size, groups, approvedItems: byGroup.reduce((t, g) => t + g.count, 0), supplier: { _id: sup._id, code: sup.code, name: sup.name } },
  };
}

export async function mapSupplier({ item, supplier, supplierItemCode, leadTimeDays, isPreferred, actor }) {
  if (!mongoose.isValidObjectId(S(item)) || !mongoose.isValidObjectId(S(supplier))) throw badRequest('Choose the item and the supplier.');
  const [it, sup] = await Promise.all([M('Item').findById(item).select('sku approvedSuppliers').lean(), M('Supplier').findById(supplier).select('name isActive').lean()]);
  if (!it) throw notFound('Item not found.');
  if (!sup) throw notFound('Supplier not found.');
  const exists = (it.approvedSuppliers || []).some((a) => S(a.supplier) === S(supplier));
  const fields = {
    ...(supplierItemCode !== undefined ? { 'approvedSuppliers.$.supplierItemCode': String(supplierItemCode || '').slice(0, 60) } : {}),
    ...(leadTimeDays !== undefined ? { 'approvedSuppliers.$.leadTimeDays': Number(leadTimeDays) || 0 } : {}),
    ...(isPreferred !== undefined ? { 'approvedSuppliers.$.isPreferred': Boolean(isPreferred) } : {}),
  };
  if (exists) {
    if (Object.keys(fields).length) await M('Item').updateOne({ _id: item, 'approvedSuppliers.supplier': supplier }, { $set: fields });
  } else {
    await M('Item').updateOne({ _id: item }, { $push: { approvedSuppliers: {
      supplier, supplierItemCode: supplierItemCode || undefined, leadTimeDays: Number(leadTimeDays) || undefined,
      isPreferred: Boolean(isPreferred), source: 'MANUAL', addedBy: actor?._id, addedAt: new Date(),
    } } });
  }
  if (isPreferred) await M('Item').updateOne({ _id: item }, { $set: { preferredSupplier: supplier } });
  await recordAudit({ action: 'UPDATE', module: 'purchase', entityType: 'Item', entityId: item, entityNumber: it.sku, actor,
    message: `${exists ? 'Updated' : 'Approved'} ${sup.name} as a supplier${isPreferred ? ' (preferred)' : ''}` });
  return supplierItemsOf(supplier);
}

/**
 * Approves a supplier for several items at once — the requisition's "Add Selected Items to Supplier"
 * (round 111). The same approval step as one item on the supplier's page (supplierMap permission,
 * audited per item), with two guarantees:
 *
 *   an item already approved for the supplier keeps its mapping exactly as it is — source, rates,
 *   preferred flag, comparison, who approved it and when; nothing is re-approved or re-audited;
 *   no item gets the supplier twice — each item is added with one conditional update that only
 *   applies while the supplier is not on it, so two clicks at once add it once.
 *
 * Returns what was added and what was already approved (with its source and date).
 */
export async function assignItemsToSupplier({ supplier, items = [], requisition = null, actor }) {
  if (!mongoose.isValidObjectId(S(supplier))) throw badRequest('Choose the supplier.');
  const ids = [...new Set((Array.isArray(items) ? items : []).map(S))];
  if (!ids.length) throw badRequest('Tick at least one item.');
  if (ids.some((x) => !mongoose.isValidObjectId(x))) throw badRequest('One of the ticked items is not an Item Master item.');
  if (ids.length > 300) throw badRequest('Add at most 300 items at a time.');
  const sup = await M('Supplier').findById(supplier).select('code name isActive registrationStatus').lean();
  if (!sup) throw notFound('Supplier not found.');
  if (sup.isActive === false) throw badRequest(`${sup.name} is inactive — it cannot be approved for items.`);
  const sid = new mongoose.Types.ObjectId(S(supplier));
  const found = await M('Item').find({ _id: { $in: ids.map((x) => new mongoose.Types.ObjectId(x)) } })
    .select('sku name approvedSuppliers preferredSupplier').lean();
  if (found.length !== ids.length) throw notFound('One of the ticked items is no longer on the Item Master.');
  const mr = requisition && mongoose.isValidObjectId(S(requisition)) ? await M('MaterialRequest').findById(requisition).select('number').lean() : null;
  const added = [];
  const already = [];
  for (const it of found) {
    const existing = (it.approvedSuppliers || []).find((a) => S(a.supplier) === S(sid));
    const viaPreferred = !existing && S(it.preferredSupplier) === S(sid);
    if (existing || viaPreferred) {
      already.push({ item: it._id, sku: it.sku, name: it.name, source: existing?.source || 'PREFERRED', since: existing?.addedAt || null, comparisonNumber: existing?.comparisonNumber || null });
      continue;
    }
    const res = await M('Item').updateOne(
      { _id: it._id, 'approvedSuppliers.supplier': { $ne: sid }, preferredSupplier: { $ne: sid } },
      { $push: { approvedSuppliers: { supplier: sid, isPreferred: false, source: 'MANUAL', addedBy: actor?._id, addedAt: new Date() } } },
    );
    if (res.modifiedCount !== 1) {
      /* Approved a moment ago by someone else: kept as it is. */
      already.push({ item: it._id, sku: it.sku, name: it.name, source: 'MANUAL', since: new Date() });
      continue;
    }
    added.push({ item: it._id, sku: it.sku, name: it.name });
    await recordAudit({ action: 'UPDATE', module: 'purchase', entityType: 'Item', entityId: it._id, entityNumber: it.sku, actor,
      message: `Approved ${sup.name} as a supplier${mr ? ` — from requisition ${mr.number}` : ''}` });
  }
  if (mr) {
    await recordAudit({ action: 'UPDATE', module: 'purchase', entityType: 'MaterialRequest', entityId: mr._id, entityNumber: mr.number, actor,
      message: `Items added to supplier ${sup.name}: ${added.length ? `approved ${added.map((a) => a.sku).join(', ')}` : 'none new'}${already.length ? `; already approved, kept as they were: ${already.map((a) => a.sku).join(', ')}` : ''}` });
  }
  return { supplier: { _id: sup._id, code: sup.code, name: sup.name, registrationStatus:sup.registrationStatus||null, ...supplierOrderEligibility(sup) }, added, alreadyApproved: already };
}

export async function unmapSupplier({ item, supplier, reason, actor }) {
  const it = await M('Item').findById(item).select('sku preferredSupplier').lean();
  if (!it) throw notFound('Item not found.');
  if (String(reason || '').trim().length < 3) throw badRequest('Say why the supplier is removed from this item.');
  await M('Item').updateOne({ _id: item }, { $pull: { approvedSuppliers: { supplier: new mongoose.Types.ObjectId(S(supplier)) } }, ...(S(it.preferredSupplier) === S(supplier) ? { $unset: { preferredSupplier: 1 } } : {}) });
  await recordAudit({ action: 'UPDATE', module: 'purchase', entityType: 'Item', entityId: item, entityNumber: it.sku, actor, message: `Supplier removed from approved list — ${reason}` });
  return supplierItemsOf(supplier);
}

/** Items a supplier is approved for. */
export async function supplierItemsOf(supplier){
 const sid=new mongoose.Types.ObjectId(S(supplier));
 const items=await M('Item').find({$or:[{'approvedSuppliers.supplier':sid},{preferredSupplier:sid}]})
 .select('sku name hsnSac tax uom approvedSuppliers preferredSupplier').populate('tax','code rate').lean();
 const ids=items.map(i=>i._id),uoms=new Map(items.map(i=>[S(i._id),i.uom]));
 const [last,receipts]=await Promise.all([
 lastPurchases({items:ids,supplier:sid,uoms}),
 ids.length?M('Grn').aggregate([{$match:{supplier:sid,status:'POSTED',kind:{$ne:'SERVICE'},'lines.item':{$in:ids}}},{$unwind:'$lines'},{$match:{'lines.item':{$in:ids},'lines.rate':{$gt:0},$expr:{$gt:[{$ifNull:['$lines.acceptedQty','$lines.receivedQty']},0]}}},{$sort:{postedAt:-1,date:-1,_id:-1,'lines._id':1}},{$group:{_id:'$lines.item',row:{$first:{number:'$number',date:'$date',postedAt:'$postedAt',rate:'$lines.rate',purchaseOrder:'$purchaseOrder',purchaseOrderLine:'$lines.purchaseOrderLine',plant:'$plant'}}}}]):[]
 ]);
 const pos=await M('PurchaseOrder').find({_id:{$in:receipts.map(x=>x.row.purchaseOrder).filter(Boolean)},supplier:sid}).select('number approvedAt date plant lines._id lines.item lines.uom').lean();
 const byPo=new Map(pos.map(x=>[S(x._id),x])),byReceipt=new Map(receipts.map(x=>[S(x._id),x.row]));
 return items.map(i=>{
 const a=(i.approvedSuppliers||[]).find(x=>S(x.supplier)===S(sid)),order=last.get(S(i._id)),receipt=byReceipt.get(S(i._id)),po=byPo.get(S(receipt?.purchaseOrder));
 const line=po?.lines?.find(x=>S(x._id)===S(receipt?.purchaseOrderLine));
 const comparable=receipt&&(!receipt.purchaseOrder||(po&&line&&S(line.item)===S(i._id)&&S(line.uom)===S(i.uom)));
 return {_id:i._id,sku:i.sku,name:i.name,hsnSac:i.hsnSac,taxRate:i.tax?.rate??null,
 supplierItemCode:a?.supplierItemCode||null,internalSupplierItemCode:internalSupplierItemCode(sid,i._id),
 leadTimeDays:a?.leadTimeDays??null,actualLeadTimeDays:comparable?leadDays(po?.approvedAt,receipt.date):null,
 lastOrderedRate:order?.rate??null,lastOrderedAt:order?.date??null,lastOrderNumber:order?.poNumber??null,
 lastRate:comparable?receipt.rate:null,lastPurchasedAt:comparable?(receipt.postedAt||receipt.date):null,lastReceiptNumber:comparable?receipt.number:null,
 receiptHistoryUnverified:Boolean(receipt&&!comparable),isPreferred:Boolean(a?.isPreferred)||S(i.preferredSupplier)===S(sid),source:a?.source||'PREFERRED'};
 }).sort((x,y)=>String(x.sku).localeCompare(String(y.sku)));
}

/** Records a real purchase (posted GRN) on the mapping: rate and date. Adds the mapping if missing. */
export async function recordPurchase({ item, supplier, rate, date = new Date() }, session = null) {
  if(!mongoose.isValidObjectId(S(supplier))||!Number.isFinite(Number(rate))||Number(rate)<0)return;
  const opts = session ? { session } : {};
  const res = await M('Item').updateOne({ _id: item, 'approvedSuppliers.supplier': supplier },
    { $set: { 'approvedSuppliers.$.lastRate': Number(rate) || 0, 'approvedSuppliers.$.lastPurchasedAt': date } }, opts);
  if (!res.matchedCount) {
    await M('Item').updateOne({ _id: item,'approvedSuppliers.supplier':{$ne:supplier} }, { $push: { approvedSuppliers: { supplier, lastRate: Number(rate) || 0, lastPurchasedAt: date, source: 'PO_HISTORY', addedAt: date } } }, opts);
  }
}

export default { mappingFor, eligibleSuppliers, assertMapped, orderableItems, mapSupplier, assignItemsToSupplier, unmapSupplier, supplierItemsOf, recordPurchase };
