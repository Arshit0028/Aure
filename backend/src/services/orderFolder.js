import mongoose from 'mongoose';
import { badRequest, notFound } from '../utils/errors.js';
import { recordAudit } from './audit.js';
import { shopfloorOf } from './shopfloors.js';

/**
 * The order folder (round 113): one sales order opened like a folder, with a sub-folder per
 * product (order line) holding that product's BOMs, drawings and work orders — the order package
 * of the line — and, per product, its BOM against what the store has issued.
 *
 * An order of 90–100 products used to mean 90–100 flat rows on the Order packages list, the BOMs
 * squeezed into one cell each. The folder reads everything for the order in a handful of queries
 * (not one package view per line), and opens one product's material only when asked.
 *
 * Read-only apart from `saveLineBom`, which writes an uploaded BOM the same way every other BOM
 * upload does (services/bomIngest.js commitBom): a DRAFT, approved through the normal BOM approval,
 * an identical existing BOM reused rather than copied — and records it in the line's package.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const isId = (v) => mongoose.isValidObjectId(S(v)) && S(v).length === 24;
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

async function loadOrder(salesOrderId) {
  if (!isId(salesOrderId)) throw notFound('Sales order not found.');
  const so = await M('SalesOrder').findById(salesOrderId).select('number status customer lines._id lines.item lines.quantity lines.description').populate('customer', 'name code').lean();
  if (!so) throw notFound('Sales order not found.');
  return so;
}

export async function orderFolder(salesOrderId) {
  const so = await loadOrder(salesOrderId);
  /* Work orders raised before packages existed are packaged on first read (as the package screens do). */
  const loose = await M('WorkOrder').find({ salesOrder: so._id, orderPackage: { $in: [null, undefined] }, status: { $ne: 'CANCELLED' } }).select('_id number salesOrder salesOrderLine item bom designPackage').lean();
  if (loose.length) {
    const { linkWorkOrderSafe } = await import('./orderPackages.js');
    for (const w of loose) await linkWorkOrderSafe(w, { source: 'BACKFILL' });
  }
  const lines = so.lines || [];
  const [pkgs, wos, items] = await Promise.all([
    M('OrderPackage').find({ salesOrder: so._id }).select('ref salesOrderLine lineNo item quantity boms designs workOrders').lean(),
    M('WorkOrder').find({ salesOrder: so._id, status: { $ne: 'CANCELLED' } })
      .select('number item salesOrderLine orderPackage quantity producedQty status productionStage materialStatus bom pendingBom designPackage designRevisionNo pendingDesignRevision components.requiredQty components.issuedQty components.returnedQty')
      .sort({ createdAt: 1 }).lean(),
    M('Item').find({ _id: { $in: [...new Set(lines.map((l) => S(l.item)).filter(isId))].map(oid) } }).select('sku name category subCategory specSheet').lean(),
  ]);
  const itemOf = new Map(items.map((i) => [S(i._id), i]));
  const pkgOfLine = new Map(pkgs.map((p) => [S(p.salesOrderLine), p]));

  const bomIds = new Set(); const designIds = new Set();
  for (const p of pkgs) { (p.boms || []).forEach((b) => bomIds.add(S(b.bom))); (p.designs || []).forEach((d) => designIds.add(S(d.package))); }
  for (const w of wos) { if (w.bom) bomIds.add(S(w.bom)); if (w.pendingBom) bomIds.add(S(w.pendingBom)); if (w.designPackage) designIds.add(S(w.designPackage)); }
  const [boms, designs] = await Promise.all([
    bomIds.size ? M('Bom').aggregate([
      { $match: { _id: { $in: [...bomIds].map(oid) } } },
      { $project: { number: 1, code: 1, version: 1, status: 1, orderPackage: 1, components: { $size: { $ifNull: ['$components', []] } } } },
    ]) : [],
    designIds.size ? M('DesignPackage').find({ _id: { $in: [...designIds].map(oid) } }).select('number code title orderPackage currentRevision').populate('currentRevision', 'revisionNo status').lean() : [],
  ]);
  const bomOf = new Map(boms.map((b) => [S(b._id), b]));
  const designOf = new Map(designs.map((d) => [S(d._id), d]));

  const products = lines.map((l, i) => {
    const item = itemOf.get(S(l.item)) || null;
    const pkg = pkgOfLine.get(S(l._id)) || null;
    const mine = wos.filter((w) => (pkg && S(w.orderPackage) === S(pkg._id)) || S(w.salesOrderLine) === S(l._id));
    const bIds = new Set((pkg?.boms || []).map((b) => S(b.bom)));
    mine.forEach((w) => { if (w.bom) bIds.add(S(w.bom)); if (w.pendingBom) bIds.add(S(w.pendingBom)); });
    const dIds = new Set((pkg?.designs || []).map((d) => S(d.package)));
    mine.forEach((w) => { if (w.designPackage) dIds.add(S(w.designPackage)); });
    const roleOf = new Map((pkg?.boms || []).map((b) => [S(b.bom), b.role]));
    const bomRows = [...bIds].map((id) => bomOf.get(id)).filter(Boolean).map((b) => ({
      _id: b._id, label: `${b.number || b.code} v${b.version}`, status: b.status, components: b.components,
      primary: roleOf.get(S(b._id)) === 'PRIMARY' || mine.some((w) => S(w.bom) === S(b._id)),
      orderSpecific: Boolean(pkg && S(b.orderPackage) === S(pkg._id)),
      usedBy: mine.filter((w) => S(w.bom) === S(b._id)).map((w) => w.number),
      waiting: mine.filter((w) => S(w.pendingBom) === S(b._id)).map((w) => w.number),
    })).sort((a, b) => Number(b.primary) - Number(a.primary));
    const designRows = [...dIds].map((id) => designOf.get(id)).filter(Boolean).map((d) => ({
      _id: d._id, number: d.number || d.code, title: d.title || '', orderSpecific: Boolean(pkg && S(d.orderPackage) === S(pkg._id)),
      current: d.currentRevision ? { revisionNo: d.currentRevision.revisionNo, status: d.currentRevision.status } : null,
      usedBy: mine.filter((w) => S(w.designPackage) === S(d._id)).map((w) => `${w.number}${w.designRevisionNo ? ` (${w.designRevisionNo})` : ''}`),
    }));
    let compLines = 0; let issuedLines = 0;
    for (const w of mine) for (const c of w.components || []) {
      compLines += 1;
      if (r3(Number(c.requiredQty || 0) - Number(c.issuedQty || 0) + Number(c.returnedQty || 0)) <= 0) issuedLines += 1;
    }
    const floor = shopfloorOf(item);
    return {
      lineId: l._id, lineNo: i + 1, quantity: l.quantity, description: l.description || null,
      item: item ? { _id: item._id, sku: item.sku, name: item.name } : { _id: l.item, sku: '', name: l.description || '' },
      shopfloor: { key: floor.key, label: floor.label, named: floor.key !== 'OTHER' },
      package: pkg ? { _id: pkg._id, ref: pkg.ref } : null,
      boms: bomRows, designs: designRows,
      workOrders: mine.map((w) => ({ _id: w._id, number: w.number, quantity: w.quantity, producedQty: w.producedQty || 0, status: w.status, productionStage: w.productionStage, materialStatus: w.materialStatus })),
      material: { lines: compLines, issuedInFull: issuedLines },
      ready: { bom: bomRows.some((b) => b.status === 'APPROVED'), design: designRows.some((d) => d.current?.status === 'APPROVED' || d.current?.status === 'RELEASED') },
    };
  });
  return {
    salesOrder: { _id: so._id, number: so.number, status: so.status, customer: so.customer ? { _id: so.customer._id, name: so.customer.name, code: so.customer.code } : null },
    summary: {
      products: products.length,
      withApprovedBom: products.filter((p) => p.ready.bom).length,
      withDrawing: products.filter((p) => p.designs.length).length,
      workOrders: products.reduce((t, p) => t + p.workOrders.length, 0),
      offFloor: products.filter((p) => p.workOrders.length && !p.shopfloor.named).length,
    },
    products,
  };
}

/**
 * One product of the order: its BOM against what the store has issued. From the line's work
 * orders (required, issued, returned per component, added up over its work orders); before any
 * work order exists, from the line's BOM scaled to the ordered quantity, nothing issued yet.
 */
export async function lineMaterial(salesOrderId, lineId) {
  const so = await loadOrder(salesOrderId);
  const line = (so.lines || []).find((l) => S(l._id) === S(lineId));
  if (!line) throw notFound('That order line was not found.');
  const pkg = await M('OrderPackage').findOne({ salesOrder: so._id, salesOrderLine: line._id }).select('ref boms').lean();
  const wos = await M('WorkOrder').find({ salesOrder: so._id, status: { $ne: 'CANCELLED' }, $or: [{ salesOrderLine: line._id }, ...(pkg ? [{ orderPackage: pkg._id }] : [])] })
    .select('number quantity bom components').populate('components.item', 'sku name').populate('components.uom', 'code').populate('bom', 'number code version').lean();
  const rows = new Map();
  let source = 'WORK_ORDERS';
  let bomLabel = null;
  if (wos.some((w) => (w.components || []).length)) {
    for (const w of wos) {
      if (w.bom && !bomLabel) bomLabel = `${w.bom.number || w.bom.code} v${w.bom.version}`;
      for (const c of w.components || []) {
        const k = S(c.item);
        const e = rows.get(k) || { item: c.item ? { _id: c.item._id, sku: c.item.sku, name: c.item.name } : null, uom: c.uom?.code || '', required: 0, issued: 0, returned: 0 };
        e.required = r3(e.required + Number(c.requiredQty || 0));
        e.issued = r3(e.issued + Number(c.issuedQty || 0));
        e.returned = r3(e.returned + Number(c.returnedQty || 0));
        rows.set(k, e);
      }
    }
  } else {
    source = 'BOM';
    const bomId = (pkg?.boms || []).find((b) => b.role === 'PRIMARY')?.bom || (pkg?.boms || [])[0]?.bom || null;
    const bom = bomId ? await M('Bom').findById(bomId).select('number code version quantity components').populate('components.item', 'sku name').populate('components.uom', 'code').lean() : null;
    if (bom) {
      bomLabel = `${bom.number || bom.code} v${bom.version}`;
      const per = Number(bom.quantity) || 1;
      for (const c of bom.components || []) {
        rows.set(S(c.item), {
          item: c.item ? { _id: c.item._id, sku: c.item.sku, name: c.item.name } : null, uom: c.uom?.code || '',
          required: r3((Number(c.quantity) * (1 + Number(c.scrapPct || 0) / 100) * Number(line.quantity || 1)) / per), issued: 0, returned: 0,
        });
      }
    }
  }
  const out = [...rows.values()].map((e) => {
    const net = r3(e.issued - e.returned);
    const balance = r3(Math.max(0, e.required - net));
    return { ...e, net, balance, state: balance <= 0 && e.required > 0 ? 'ISSUED' : net > 0 ? 'PART' : 'NOT_ISSUED' };
  }).sort((a, b) => String(a.item?.sku || '').localeCompare(String(b.item?.sku || '')));
  return {
    line: { lineId: line._id, quantity: line.quantity }, package: pkg ? { _id: pkg._id, ref: pkg.ref } : null,
    source, bom: bomLabel, workOrders: wos.map((w) => w.number), rows: out,
    totals: { lines: out.length, issuedInFull: out.filter((r) => r.state === 'ISSUED').length, partly: out.filter((r) => r.state === 'PART').length, notIssued: out.filter((r) => r.state === 'NOT_ISSUED').length },
  };
}

/**
 * A BOM uploaded in the folder for one product: written exactly like every BOM upload (a DRAFT,
 * identical BOMs reused), marked as this order's own, and recorded in the line's package. It is
 * approved through the normal BOM approval before any work order can use it.
 */
export async function saveLineBom({ salesOrderId, lineId, components = [], filename, actor }) {
  const so = await loadOrder(salesOrderId);
  const line = (so.lines || []).find((l) => S(l._id) === S(lineId));
  if (!line?.item) throw notFound('That order line was not found.');
  const rows = (Array.isArray(components) ? components : []).filter((c) => isId(c?.item) && Number(c.quantity) > 0);
  if (!rows.length) throw badRequest('The BOM has no lines with an item and a quantity.');
  if (rows.length !== components.length) throw badRequest('Every BOM line needs an item from the Item Master and a quantity above zero.');
  const seen = new Set();
  for (const c of rows) { if (seen.has(S(c.item))) throw badRequest('An item is listed twice — put it on one line.'); seen.add(S(c.item)); }
  const found = await M('Item').countDocuments({ _id: { $in: rows.map((c) => oid(c.item)) } });
  if (found !== rows.length) throw badRequest('One of the items is no longer on the Item Master.');

  const { commitBom } = await import('./bomIngest.js');
  const before = await M('Bom').countDocuments({ item: line.item });
  const bom = await commitBom({
    preview: { file: { name: filename || 'Order folder upload' }, lines: rows.map((c) => ({ resolved: true, item: { _id: c.item }, quantity: Number(c.quantity), scrapPct: Number(c.scrapPct) || 0, uom: isId(c.uom) ? c.uom : undefined, remarks: c.remarks || undefined })) },
    item: line.item, quantity: 1, notes: `Uploaded for ${so.number} line ${(so.lines || []).indexOf(line) + 1}${filename ? ` from ${filename}` : ''}`, actor,
  });
  const created = (await M('Bom').countDocuments({ item: line.item })) > before;
  const { ensurePackage, noteBom } = await import('./orderPackages.js');
  const pkg = await ensurePackage({ salesOrder: so._id, lineId: line._id, actor });
  if (created && pkg) {
    await M('Bom').updateOne({ _id: bom._id }, { $set: { customer: so.customer?._id || undefined, customerName: so.customer?.name, salesOrderNumber: so.number, orderPackage: pkg._id, packageRef: pkg.ref } });
  }
  if (pkg) await noteBom(pkg._id, bom._id, { source: created ? 'ORDER' : 'LIBRARY', actor, note: created ? 'Uploaded in the order folder' : 'Upload matched an existing BOM' });
  await recordAudit({ action: 'IMPORT', module: 'production', entityType: 'OrderPackage', entityId: pkg?._id, entityNumber: pkg?.ref, actor,
    message: created ? `BOM ${bom.number || bom.code} v${bom.version} uploaded for ${so.number} (${rows.length} components) — draft, to be approved` : `Uploaded BOM is identical to ${bom.number || bom.code} v${bom.version} — that BOM is used` }).catch(() => {});
  return { bom: { _id: bom._id, label: `${bom.number || bom.code} v${bom.version}`, status: bom.status, created }, package: pkg ? { _id: pkg._id, ref: pkg.ref } : null };
}

/** Orders as folders, for the Order packages screen: one row per sales order with its packages. */
export async function orderList({ q, limit = 60 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 60, 1), 200);
  const text = String(q || '').trim();
  const rx = text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const match = rx ? { $or: [{ ref: rx }, { salesOrderNumber: rx }, { customerName: rx }, { itemSku: rx }, { itemName: rx }] } : {};
  const groups = await M('OrderPackage').aggregate([
    { $match: match },
    { $group: { _id: '$salesOrder', number: { $first: '$salesOrderNumber' }, customerName: { $first: '$customerName' }, packages: { $sum: 1 },
      withBom: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ['$boms', []] } }, 0] }, 1, 0] } },
      withDesign: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ['$designs', []] } }, 0] }, 1, 0] } },
      workOrders: { $sum: { $size: { $ifNull: ['$workOrders', []] } } }, last: { $max: '$updatedAt' } } },
    { $sort: { last: -1 } }, { $limit: lim },
  ]);
  const sos = await M('SalesOrder').find({ _id: { $in: groups.map((g) => g._id) } }).select('number status lines._id').lean();
  const soOf = new Map(sos.map((s) => [S(s._id), s]));
  return groups.map((g) => ({
    salesOrder: { _id: g._id, number: g.number || soOf.get(S(g._id))?.number, status: soOf.get(S(g._id))?.status || null },
    customerName: g.customerName || null, products: (soOf.get(S(g._id))?.lines || []).length || g.packages,
    packages: g.packages, withBom: g.withBom, withDesign: g.withDesign, workOrders: g.workOrders, updatedAt: g.last,
  }));
}

export default { orderFolder, lineMaterial, saveLineBom, orderList };
