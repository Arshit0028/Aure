import mongoose from 'mongoose';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { recordAudit } from './audit.js';

/**
 * Order packages — one per customer sales-order line (models/orderPackage.js).
 *
 *   PKG/2026/00031-1
 *     BOM & Design package   which BOM(s) and drawing(s) this order is built to
 *     WO package             which work orders build it
 *
 * Every function here is additive to the workflows that already exist. Nothing
 * is approved, released or moved by this file: the same approval engine decides
 * BOMs and drawings, the same attach and release steps put them on work orders.
 * What changes is the answer to "which BOMs and drawings belong to this order",
 * which used to be "every approved one for the product" and is now "the ones
 * this order's package holds".
 *
 * Membership is read two ways and merged: the entries recorded on the package,
 * and whatever its work orders actually point at. A work order's BOM therefore
 * always shows in its package — even one that reached the work order by a path
 * that never told the package — and the package can never claim a work order is
 * on something it is not.
 */

const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const isId = (v) => mongoose.isValidObjectId(S(v)) && S(v).length === 24;
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const nameOf = (u) => u?.name || u?.email || '';

const LIVE_WO = { $nin: ['CANCELLED'] };
const BOM_USABLE = ['APPROVED'];

/* -------------------------------------------------------------------------- *
 * Reference
 * -------------------------------------------------------------------------- */

/**
 * PKG/2026/00031-1 for line 1 of SO/2026/00031 — the work orders of that order
 * are WO/2026/00031, WO/2026/00031-2 …, so the three read as one family. Pure.
 */
export function packageRef(salesOrderNumber, lineNo) {
  const son = String(salesOrderNumber || '').trim();
  const slash = son.indexOf('/');
  const base = slash >= 0 ? son.slice(slash + 1) : son;
  return `PKG/${base || 'ORDER'}-${Number(lineNo) > 0 ? Number(lineNo) : 1}`;
}

/** DSG/2026/00031-1 — the drawing made for that package carries the same reference. Pure. */
export function designCodeFor(ref) {
  return String(ref || '').replace(/^PKG\//, 'DSG/');
}

/* -------------------------------------------------------------------------- *
 * Finding or making the package
 * -------------------------------------------------------------------------- */

/**
 * The package of one sales-order line, created the first time anything asks.
 * Safe under concurrency: the (salesOrder, salesOrderLine) pair is unique, so a
 * second creator loses the insert and reads the winner's package.
 */
export async function ensurePackage({ salesOrder, lineId, actor }) {
  if (!isId(salesOrder) || !isId(lineId)) return null;
  const OP = M('OrderPackage');
  const found = await OP.findOne({ salesOrder: oid(salesOrder), salesOrderLine: oid(lineId) });
  if (found) return found;

  const so = await M('SalesOrder').findById(salesOrder).select('number customer lines plant').lean();
  if (!so) return null;
  const idx = (so.lines || []).findIndex((l) => S(l._id) === S(lineId));
  if (idx < 0) return null;
  const line = so.lines[idx];
  const [cust, item] = await Promise.all([
    so.customer ? M('Customer').findById(so.customer).select('name code').lean() : null,
    line.item ? M('Item').findById(line.item).select('sku name').lean() : null,
  ]);
  if (!item) return null;

  let ref = packageRef(so.number, idx + 1);
  /* A line moved or re-numbered after its first package can collide with another line's
     reference; the pair (order, line) is the identity, the reference only has to be unique. */
  for (let n = 2; await OP.exists({ ref }); n += 1) ref = `${packageRef(so.number, idx + 1)}.${n}`;

  try {
    const doc = await OP.create({
      ref, salesOrder: so._id, salesOrderNumber: so.number, salesOrderLine: line._id, lineNo: idx + 1,
      customer: cust?._id, customerName: cust?.name, customerCode: cust?.code,
      item: item._id, itemSku: item.sku, itemName: item.name, quantity: Number(line.quantity) || 0,
      plant: so.plant || undefined,
      createdBy: actor?._id,
      events: [{ by: actor?._id, byName: nameOf(actor), kind: 'CREATED', text: `Package ${ref} opened for ${so.number} line ${idx + 1} (${item.sku}${cust?.name ? ` · ${cust.name}` : ''})` }],
    });
    /* An order converted from an inquiry carries the BOM Design settled there. */
    if (line.bom) await noteBom(doc._id, line.bom, { source: 'INQUIRY', actor, silent: true });
    return OP.findById(doc._id);
  } catch (err) {
    if (err?.code === 11000) return OP.findOne({ salesOrder: so._id, salesOrderLine: line._id });
    throw err;
  }
}

/**
 * Which line of the order a work order builds, when it does not say: the only line
 * of that product. Two lines of the same product cannot be told apart, so nothing
 * is guessed. Pure.
 */
export function inferLine(lines = [], itemId) {
  const same = (lines || []).filter((l) => S(l.item) === S(itemId));
  return same.length === 1 ? same[0]._id : null;
}

/**
 * Puts a work order into its line's package (its WO package) and records the BOM and
 * drawing it already carries. Never throws to the caller's workflow: a work order that
 * could not be packaged is still a work order, and the next read packages it.
 */
export async function linkWorkOrder(workOrder, { actor, source = 'LIBRARY' } = {}) {
  const wo = isId(workOrder) && !workOrder?.item
    ? await M('WorkOrder').findById(workOrder).select('number salesOrder salesOrderLine item bom designPackage orderPackage packageRef').lean()
    : workOrder;
  if (!wo?.salesOrder) return null;

  let lineId = wo.salesOrderLine;
  if (!isId(lineId)) {
    const so = await M('SalesOrder').findById(wo.salesOrder).select('lines._id lines.item').lean();
    lineId = inferLine(so?.lines, wo.item);
    if (!lineId) return null;
    await M('WorkOrder').updateOne({ _id: wo._id, salesOrderLine: { $in: [null, undefined] } }, { $set: { salesOrderLine: lineId } });
  }
  const pkg = await ensurePackage({ salesOrder: wo.salesOrder, lineId, actor });
  if (!pkg) return null;
  if (S(pkg.item) !== S(wo.item)) return null; // a work order for another product is not this line's

  if (S(wo.orderPackage) !== S(pkg._id) || wo.packageRef !== pkg.ref) {
    await M('WorkOrder').updateOne({ _id: wo._id }, { $set: { orderPackage: pkg._id, packageRef: pkg.ref } });
  }
  const added = await M('OrderPackage').updateOne(
    { _id: pkg._id, workOrders: { $ne: wo._id } },
    { $push: { workOrders: wo._id, events: { by: actor?._id, byName: nameOf(actor), kind: 'WORK_ORDER', text: `${wo.number} joined the WO package` } } },
  );
  if (wo.bom) await noteBom(pkg._id, wo.bom, { source, actor, silent: !added.modifiedCount });
  if (wo.designPackage) await noteDesign(pkg._id, wo.designPackage, { source, actor, silent: !added.modifiedCount });
  return M('OrderPackage').findById(pkg._id).lean();
}

/** The same, swallowing failures — for the work-order paths that must not fail because of it. */
export async function linkWorkOrderSafe(workOrder, opts) {
  try { return await linkWorkOrder(workOrder, opts); } catch (err) {
    console.warn(`[orderPackages] work order ${S(workOrder?._id || workOrder)} not packaged: ${err.message}`);
    return null;
  }
}

/** Records a BOM in the package once. The first one is the package's primary BOM. */
export async function noteBom(packageId, bomId, { source = 'LIBRARY', derivedFrom, role, actor, note, silent = false } = {}) {
  if (!isId(packageId) || !isId(bomId)) return false;
  const OP = M('OrderPackage');
  const pkg = await OP.findById(packageId).select('boms ref').lean();
  if (!pkg || (pkg.boms || []).some((b) => S(b.bom) === S(bomId))) return false;
  const bom = await M('Bom').findById(bomId).select('number code version').lean();
  const label = bom ? `${bom.number || bom.code} v${bom.version}` : 'BOM';
  const entry = {
    bom: oid(bomId), role: role || ((pkg.boms || []).length ? 'ALTERNATE' : 'PRIMARY'), source,
    derivedFrom: isId(derivedFrom) ? oid(derivedFrom) : undefined, note,
    addedAt: new Date(), addedBy: actor?._id, addedByName: nameOf(actor),
  };
  const r = await OP.updateOne({ _id: pkg._id, 'boms.bom': { $ne: entry.bom } }, {
    $push: { boms: entry, ...(silent ? {} : { events: { by: actor?._id, byName: nameOf(actor), kind: 'BOM', text: `BOM ${label} added (${source.toLowerCase()})` } }) },
  });
  return r.modifiedCount > 0;
}

/** Records a design (a design package) in the order package once. */
export async function noteDesign(packageId, designPackageId, { source = 'LIBRARY', derivedFrom, role, actor, note, silent = false } = {}) {
  if (!isId(packageId) || !isId(designPackageId)) return false;
  const OP = M('OrderPackage');
  const pkg = await OP.findById(packageId).select('designs ref').lean();
  if (!pkg || (pkg.designs || []).some((d) => S(d.package) === S(designPackageId))) return false;
  const dp = await M('DesignPackage').findById(designPackageId).select('code number').lean();
  const entry = {
    package: oid(designPackageId), role: role || ((pkg.designs || []).length ? 'SUPPORTING' : 'PRIMARY'), source,
    derivedFrom: derivedFrom?.package ? { package: derivedFrom.package, revision: derivedFrom.revision, revisionNo: derivedFrom.revisionNo } : undefined,
    note, addedAt: new Date(), addedBy: actor?._id, addedByName: nameOf(actor),
  };
  const r = await OP.updateOne({ _id: pkg._id, 'designs.package': { $ne: entry.package } }, {
    $push: { designs: entry, ...(silent ? {} : { events: { by: actor?._id, byName: nameOf(actor), kind: 'DESIGN', text: `Design ${dp?.number || dp?.code || ''} added (${source.toLowerCase()})` } }) },
  });
  return r.modifiedCount > 0;
}

/* -------------------------------------------------------------------------- *
 * Compatibility
 * -------------------------------------------------------------------------- */

/**
 * A BOM or drawing made for another customer's order is that customer's: it is not offered to,
 * or attachable on, a different customer's order. The product library (made for no order) and
 * the same customer's earlier orders stay open. Pure — returns the reason, or null.
 */
export function foreignOrder(doc, { customerId, packageId } = {}) {
  if (!doc?.orderPackage) return null;
  if (packageId && S(doc.orderPackage) === S(packageId)) return null;
  if (!customerId || !doc.customer || S(doc.customer) === S(customerId)) return null;
  return `was made for another customer's order${doc.packageRef ? ` (${doc.packageRef})` : ''}.`;
}

/**
 * Whether a BOM can serve a package or work order for `itemId`: same product, approved,
 * something in it to plan against. Pure — returns the reason it cannot, or null.
 */
export function bomProblem(bom, itemId, { customerId, packageId } = {}) {
  if (!bom) return 'That BOM does not exist.';
  if (S(bom.item) !== S(itemId)) return `BOM ${bom.number || bom.code} v${bom.version} is for a different product.`;
  const foreign = foreignOrder(bom, { customerId, packageId });
  if (foreign) return `BOM ${bom.number || bom.code} v${bom.version} ${foreign}`;
  if (!BOM_USABLE.includes(bom.status)) return `BOM ${bom.number || bom.code} v${bom.version} is ${String(bom.status || '').toLowerCase().replace(/_/g, ' ')} — only an approved BOM can be used.`;
  if (!(bom.components || []).length && !(bom.componentCount > 0)) return `BOM ${bom.number || bom.code} v${bom.version} has no components.`;
  return null;
}

/**
 * Whether a design package can serve a work order: drawn for the same product (or pinned to
 * that very work order). Pure — returns the reason it cannot, or null. A design for another
 * product is never compatible, whatever its status.
 */
export function designProblem(pkg, { itemId, workOrderId, customerId, packageId } = {}) {
  if (!pkg) return 'That design does not exist.';
  if (pkg.status === 'SUPERSEDED') return `Design ${pkg.number || pkg.code} is superseded.`;
  const foreign = foreignOrder(pkg, { customerId, packageId });
  if (foreign) return `Design ${pkg.number || pkg.code} ${foreign}`;
  if (pkg.item) return S(pkg.item) === S(itemId) ? null : `Design ${pkg.number || pkg.code} is drawn for a different product.`;
  if (pkg.workOrder) return S(pkg.workOrder) === S(workOrderId) ? null : `Design ${pkg.number || pkg.code} belongs to another work order.`;
  return null; // free-standing, not yet tied to a product: adopting it ties it (workOrderDesign.linkPackage)
}

/* -------------------------------------------------------------------------- *
 * Reading a package
 * -------------------------------------------------------------------------- */

async function loadPackage(idOrRef) {
  const OP = M('OrderPackage');
  if (isId(idOrRef)) return OP.findById(idOrRef).lean();
  const ref = String(idOrRef || '').trim();
  return ref ? OP.findOne({ ref }).lean() : null;
}

/**
 * Everything about one package, live: its BOMs and drawings with their current status,
 * its work orders with where each one is, and the checks that say whether they agree.
 */
export async function packageView(idOrRef) {
  const pkg = await loadPackage(idOrRef);
  if (!pkg) throw notFound('Order package not found.');

  const wos = await M('WorkOrder').find({ $or: [{ _id: { $in: pkg.workOrders || [] } }, { orderPackage: pkg._id }] })
    .select('number quantity producedQty dispatchedQty status productionStage engineeringStatus materialStatus bom bomVersion pendingBom designPackage designRevision designRevisionNo pendingDesignRevision designUpdateAvailable requiredBy releasedToProductionAt qcApprovedAt engineeringFrozen bomCustomised')
    .sort({ createdAt: 1 }).lean();

  /* Membership: recorded entries ∪ what the work orders point at. */
  const bomIds = new Set((pkg.boms || []).map((b) => S(b.bom)));
  for (const w of wos) { if (w.bom) bomIds.add(S(w.bom)); if (w.pendingBom) bomIds.add(S(w.pendingBom)); }
  const designIds = new Set((pkg.designs || []).map((d) => S(d.package)));
  for (const w of wos) if (w.designPackage) designIds.add(S(w.designPackage));

  const [boms, designs] = await Promise.all([
    bomIds.size ? M('Bom').find({ _id: { $in: [...bomIds].map(oid) } }).select('number code version status item isDefault customerName customerCode salesOrderNumber orderPackage packageRef supersededBy supersedes components.item approval.approvedAt createdAt').lean() : [],
    designIds.size ? M('DesignPackage').find({ _id: { $in: [...designIds].map(oid) } }).select('code number title status item customerName customerCode salesOrderNumber orderPackage packageRef derivedFrom currentRevision').populate('currentRevision', 'revisionNo status sequence').lean() : [],
  ]);
  const revs = designs.length ? await M('DesignRevision').find({ package: { $in: designs.map((d) => d._id) } }).select('package revisionNo sequence status approval.approvedAt').sort({ sequence: -1 }).lean() : [];

  const bomEntry = new Map((pkg.boms || []).map((b) => [S(b.bom), b]));
  const designEntry = new Map((pkg.designs || []).map((d) => [S(d.package), d]));

  const bomRows = boms.map((b) => {
    const e = bomEntry.get(S(b._id));
    const usedBy = wos.filter((w) => S(w.bom) === S(b._id)).map((w) => w.number);
    const waiting = wos.filter((w) => S(w.pendingBom) === S(b._id)).map((w) => w.number);
    return {
      _id: b._id, number: b.number || b.code, code: b.code, version: b.version, status: b.status,
      label: `${b.number || b.code} v${b.version}`, components: (b.components || []).length,
      role: e?.role || (usedBy.length ? 'PRIMARY' : 'ALTERNATE'), source: e?.source || 'WORK_ORDER',
      orderSpecific: S(b.orderPackage) === S(pkg._id), library: !b.orderPackage,
      customerName: b.customerName || null, salesOrderNumber: b.salesOrderNumber || null,
      superseded: Boolean(b.supersededBy) || b.status === 'OBSOLETE',
      addedAt: e?.addedAt || null, addedByName: e?.addedByName || null,
      usedBy, waiting, recorded: Boolean(e),
    };
  }).sort((a, b) => (a.role === 'PRIMARY' ? -1 : 1) - (b.role === 'PRIMARY' ? -1 : 1) || b.version - a.version);

  const designRows = designs.map((d) => {
    const e = designEntry.get(S(d._id));
    const mine = revs.filter((r) => S(r.package) === S(d._id));
    const latestApproved = mine.find((r) => r.status === 'APPROVED') || null;
    return {
      _id: d._id, number: d.number || d.code, code: d.code, title: d.title, status: d.status,
      current: d.currentRevision ? { _id: d.currentRevision._id, revisionNo: d.currentRevision.revisionNo, status: d.currentRevision.status } : null,
      latestApproved: latestApproved ? { _id: latestApproved._id, revisionNo: latestApproved.revisionNo } : null,
      revisions: mine.map((r) => ({ _id: r._id, revisionNo: r.revisionNo, status: r.status })),
      role: e?.role || 'PRIMARY', source: e?.source || 'WORK_ORDER',
      orderSpecific: S(d.orderPackage) === S(pkg._id), library: !d.orderPackage,
      derivedFrom: d.derivedFrom?.package ? d.derivedFrom : (e?.derivedFrom?.package ? e.derivedFrom : null),
      customerName: d.customerName || null,
      usedBy: wos.filter((w) => S(w.designPackage) === S(d._id)).map((w) => `${w.number}${w.designRevisionNo ? ` (${w.designRevisionNo})` : ''}`),
      addedAt: e?.addedAt || null, addedByName: e?.addedByName || null, recorded: Boolean(e),
    };
  });

  const bomLabel = new Map(boms.map((b) => [S(b._id), `${b.number || b.code} v${b.version}`]));
  const designNo = new Map(designs.map((d) => [S(d._id), d.number || d.code]));
  const woRows = wos.map((w) => ({
    _id: w._id, number: w.number, quantity: w.quantity, producedQty: w.producedQty || 0, dispatchedQty: w.dispatchedQty || 0,
    status: w.status, productionStage: w.productionStage, engineeringStatus: w.engineeringStatus, materialStatus: w.materialStatus,
    bom: w.bom ? { _id: w.bom, label: bomLabel.get(S(w.bom)) || `v${w.bomVersion}` } : null,
    bomCustomised: Boolean(w.bomCustomised),
    pendingBom: w.pendingBom ? { _id: w.pendingBom, label: bomLabel.get(S(w.pendingBom)) || '' } : null,
    design: w.designPackage ? { _id: w.designPackage, number: designNo.get(S(w.designPackage)) || '', revisionNo: w.designRevisionNo || null } : null,
    designUpdateAvailable: w.designUpdateAvailable?.revisionNo || null,
    frozen: Boolean(w.engineeringFrozen?.at),
    requiredBy: w.requiredBy || null,
  }));

  return {
    _id: pkg._id, ref: pkg.ref, plant: pkg.plant,
    salesOrder: { _id: pkg.salesOrder, number: pkg.salesOrderNumber }, lineNo: pkg.lineNo, salesOrderLine: pkg.salesOrderLine,
    customer: { _id: pkg.customer, name: pkg.customerName, code: pkg.customerCode },
    item: { _id: pkg.item, sku: pkg.itemSku, name: pkg.itemName }, quantity: pkg.quantity,
    planned: woRows.filter((w) => !['CANCELLED'].includes(w.status)).reduce((t, w) => t + Number(w.quantity || 0), 0),
    boms: bomRows, designs: designRows, workOrders: woRows,
    checks: packageChecks({ boms: bomRows, designs: designRows, workOrders: woRows }),
    events: (pkg.events || []).slice().sort((a, b) => new Date(b.at) - new Date(a.at)),
    createdAt: pkg.createdAt,
  };
}

/**
 * What a manager should know about a package, from its rows. Pure — tested.
 * Each check says what is wrong and where, never just "inconsistent".
 */
export function packageChecks({ boms = [], designs = [], workOrders = [] }) {
  const out = [];
  const live = workOrders.filter((w) => w.status !== 'CANCELLED' && w.productionStage !== 'CANCELLED');
  for (const w of live) {
    if (!w.bom && !w.pendingBom && !['CLOSED', 'COMPLETED'].includes(w.productionStage)) out.push({ level: 'warn', code: 'NO_BOM', text: `${w.number} has no BOM yet.` });
    if (w.designUpdateAvailable) out.push({ level: 'info', code: 'DESIGN_UPDATE', text: `${w.number} is on its drawing; ${w.designUpdateAvailable} is approved and waiting to be adopted.` });
  }
  for (const b of boms) {
    if (b.superseded && b.usedBy.length) out.push({ level: 'info', code: 'BOM_SUPERSEDED', text: `${b.label} has been superseded; ${b.usedBy.join(', ')} stay on it (their revision is locked).` });
    if (b.status === 'REJECTED' && b.waiting.length) out.push({ level: 'warn', code: 'BOM_REJECTED', text: `${b.label} was rejected; ${b.waiting.join(', ')} are waiting on it.` });
  }
  const primaries = boms.filter((b) => b.role === 'PRIMARY');
  if (primaries.length > 1) out.push({ level: 'info', code: 'MANY_PRIMARY', text: `${primaries.length} BOMs are marked primary — ${primaries.map((b) => b.label).join(', ')}.` });
  const onDesigns = new Set(live.filter((w) => w.design).map((w) => S(w.design._id)));
  if (onDesigns.size > 1) out.push({ level: 'warn', code: 'DESIGNS_DIFFER', text: `Work orders of this line are on ${onDesigns.size} different drawings.` });
  if (!designs.length && live.length) out.push({ level: 'info', code: 'NO_DESIGN', text: 'No drawing is in the package yet.' });
  return out;
}

/** Packages, one row each, for the list screens and the control tower. */
export async function listPackages({ q, salesOrder, customer, item, limit = 50, page = 1 } = {}) {
  const filter = {};
  if (isId(salesOrder)) filter.salesOrder = oid(salesOrder);
  if (isId(customer)) filter.customer = oid(customer);
  if (isId(item)) filter.item = oid(item);
  if (q) {
    const rx = new RegExp(String(q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ ref: rx }, { salesOrderNumber: rx }, { customerName: rx }, { customerCode: rx }, { itemSku: rx }, { itemName: rx }];
  }
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const skip = (Math.max(Number(page) || 1, 1) - 1) * lim;
  const OP = M('OrderPackage');
  const [rows, total] = await Promise.all([
    OP.find(filter).sort({ createdAt: -1 }).skip(skip).limit(lim).select('-events').lean(),
    OP.countDocuments(filter),
  ]);
  const woIds = rows.flatMap((r) => r.workOrders || []);
  const wos = woIds.length ? await M('WorkOrder').find({ _id: { $in: woIds } }).select('number productionStage status quantity producedQty bom designRevisionNo orderPackage').lean() : [];
  const bomIds = [...new Set([...rows.flatMap((r) => (r.boms || []).map((b) => S(b.bom))), ...wos.filter((w) => w.bom).map((w) => S(w.bom))])];
  const bomStatus = new Map((bomIds.length ? await M('Bom').find({ _id: { $in: bomIds.map(oid) } }).select('status number code version').lean() : []).map((b) => [S(b._id), b]));
  return {
    data: rows.map((r) => {
      const mine = wos.filter((w) => (r.workOrders || []).some((x) => S(x) === S(w._id)));
      const bomSet = new Set([...(r.boms || []).map((b) => S(b.bom)), ...mine.filter((w) => w.bom).map((w) => S(w.bom))]);
      const bomsHere = [...bomSet].map((id) => bomStatus.get(id)).filter(Boolean);
      return {
        _id: r._id, ref: r.ref, salesOrder: { _id: r.salesOrder, number: r.salesOrderNumber }, lineNo: r.lineNo,
        customer: { _id: r.customer, name: r.customerName, code: r.customerCode }, item: { _id: r.item, sku: r.itemSku, name: r.itemName },
        quantity: r.quantity,
        boms: { count: bomsHere.length, approved: bomsHere.filter((b) => b.status === 'APPROVED').length },
        designs: { count: (r.designs || []).length },
        workOrders: mine.map((w) => ({ _id: w._id, number: w.number, stage: w.productionStage, quantity: w.quantity, producedQty: w.producedQty || 0, designRevisionNo: w.designRevisionNo || null })),
        createdAt: r.createdAt,
      };
    }),
    meta: { total, page: Math.max(Number(page) || 1, 1), limit: lim },
  };
}

/** The packages of one sales order, each as a full view — for the order's screens. */
export async function packagesForOrder(salesOrderId) {
  if (!isId(salesOrderId)) throw notFound('Sales order not found.');
  /* Work orders raised before packages existed are packaged on first read. */
  const wos = await M('WorkOrder').find({ salesOrder: oid(salesOrderId), orderPackage: { $in: [null, undefined] }, productionStage: LIVE_WO }).select('_id number salesOrder salesOrderLine item bom designPackage').lean();
  for (const w of wos) await linkWorkOrderSafe(w, { source: 'BACKFILL' });
  const pkgs = await M('OrderPackage').find({ salesOrder: oid(salesOrderId) }).sort({ lineNo: 1 }).select('_id').lean();
  return Promise.all(pkgs.map((p) => packageView(p._id)));
}

/* -------------------------------------------------------------------------- *
 * What a work order may attach
 * -------------------------------------------------------------------------- */

/**
 * The BOMs and drawings a work order may take, package first.
 *
 *   boms / designs     what the picker offers. The order's package when it holds any
 *                      approved one; otherwise the product's approved library, so the
 *                      first work order of an order can be started from any compatible
 *                      approved BOM and drawing. Each row says which (`scope`).
 *   package            the order package (reference and id), when there is one.
 *
 * Never another product's BOM or drawing, never one that is not approved, and never
 * another order's drawing presented as this order's.
 */
export async function engineeringOptions(workOrderId) {
  if (!isId(workOrderId)) throw notFound('Work order not found');
  let wo = await M('WorkOrder').findById(workOrderId).select('number item customer salesOrder salesOrderLine orderPackage packageRef bom designPackage').lean();
  if (!wo) throw notFound('Work order not found');
  if (!wo.orderPackage && wo.salesOrder) {
    const p = await linkWorkOrderSafe(wo, { source: 'BACKFILL' });
    if (p) wo = { ...wo, orderPackage: p._id, packageRef: p.ref };
  }
  const pkg = wo.orderPackage ? await M('OrderPackage').findById(wo.orderPackage).select('ref boms designs workOrders').lean() : null;
  return optionsFor({ wo, pkg });
}

/**
 * What may go into an order line's engineering: its package's approved BOMs and drawings, the
 * product's library (never another customer's order), and the ready-made BOM + drawing kits.
 * `wo` is the work order, or — for a line that has none yet (New full package, round 102) — just
 * { item, customer } with no _id.
 */
async function optionsFor({ wo, pkg }) {
  /* The package's own BOMs: recorded entries and its work orders' BOMs. */
  const pkgBomIds = new Set((pkg?.boms || []).map((b) => S(b.bom)));
  const pkgDesignIds = new Set((pkg?.designs || []).map((d) => S(d.package)));
  if (pkg) {
    const siblings = await M('WorkOrder').find({ orderPackage: pkg._id }).select('bom designPackage').lean();
    for (const s of siblings) { if (s.bom) pkgBomIds.add(S(s.bom)); if (s.designPackage) pkgDesignIds.add(S(s.designPackage)); }
  }

  /* Library: made for no order, or for this customer's own orders — never another customer's. */
  const notForeign = wo.customer
    ? { $or: [{ orderPackage: { $in: [null, undefined] } }, { customer: wo.customer }, ...(pkg ? [{ orderPackage: pkg._id }] : [])] }
    : { orderPackage: { $in: [null, undefined] } };
  const bomFields = 'code number version quantity kind isDefault estimatedMaterialCost components.item status item customer customerName customerCode salesOrderNumber orderPackage packageRef';
  const toBomRow = (b, scope) => ({
    _id: b._id, code: b.code, number: b.number || b.code, version: b.version, quantity: b.quantity, kind: b.kind,
    isDefault: b.isDefault, estimatedMaterialCost: b.estimatedMaterialCost, componentCount: (b.components || []).length,
    customerName: b.customerName || null, customerCode: b.customerCode || null, salesOrderNumber: b.salesOrderNumber || null,
    packageRef: b.packageRef || null, scope,
  });

  const pkgBoms = pkgBomIds.size
    ? (await M('Bom').find({ _id: { $in: [...pkgBomIds].map(oid) }, item: wo.item, status: 'APPROVED' }).select(bomFields).sort({ version: -1 }).lean())
      .filter((b) => (b.components || []).length).map((b) => toBomRow(b, 'PACKAGE'))
    : [];
  const libBoms = (await M('Bom').find({ item: wo.item, status: 'APPROVED', isActive: { $ne: false }, _id: { $nin: [...pkgBomIds].map(oid) }, ...notForeign })
    .select(bomFields).sort({ isDefault: -1, version: -1 }).lean())
    .filter((b) => (b.components || []).length).map((b) => toBomRow(b, 'LIBRARY'));

  /* Drawings: approved revisions of designs for this product (or pinned to this work order). */
  const designFilter = { status: { $ne: 'SUPERSEDED' }, $and: [{ $or: [{ item: wo.item }, ...(wo._id ? [{ workOrder: wo._id }] : [])] }, notForeign] };
  const allDesigns = await M('DesignPackage').find(designFilter).select('code number title status item workOrder currentRevision customer customerName customerCode salesOrderNumber orderPackage packageRef').lean();
  const approvedRevs = allDesigns.length ? await M('DesignRevision').find({ package: { $in: allDesigns.map((d) => d._id) }, status: 'APPROVED' }).select('package revisionNo sequence status effectiveDate').sort({ sequence: -1 }).lean() : [];
  const toDesignRow = (d, scope) => ({
    _id: d._id, code: d.code, number: d.number || d.code, title: d.title, status: d.status, currentRevision: d.currentRevision, item: d.item,
    customerName: d.customerName || null, customerCode: d.customerCode || null, salesOrderNumber: d.salesOrderNumber || null,
    packageRef: d.packageRef || null, orderSpecific: Boolean(d.orderPackage), scope,
    revisions: approvedRevs.filter((r) => S(r.package) === S(d._id)),
  });
  const withRevs = (rows) => rows.filter((d) => d.revisions.length);
  const pkgDesigns = withRevs(allDesigns.filter((d) => pkgDesignIds.has(S(d._id)) || (pkg && S(d.orderPackage) === S(pkg._id))).map((d) => toDesignRow(d, 'PACKAGE')));
  const libDesigns = withRevs(allDesigns.filter((d) => !pkgDesignIds.has(S(d._id)) && !(pkg && S(d.orderPackage) === S(pkg._id))).map((d) => toDesignRow(d, 'LIBRARY')));

  return {
    package: pkg ? { _id: pkg._id, ref: pkg.ref } : null,
    boms: pkgBoms.length ? pkgBoms : libBoms,
    designs: pkgDesigns.length ? pkgDesigns : libDesigns,
    library: { boms: libBoms, designs: libDesigns },
    fromPackage: { boms: pkgBoms.length > 0, designs: pkgDesigns.length > 0 },
    kits: await engineeringKits({ wo, pkg, pkgBoms, libBoms, pkgDesigns, libDesigns }),
  };
}

/**
 * Ready-made engineering packages — a BOM and a drawing that go on a work order together, in one
 * step (round 101). Built only from what the lists above already allow (approved, this product,
 * never another customer's order), most fitting first:
 *
 *   PACKAGE     this order's package: its primary BOM and its newest approved drawing (either
 *               half filled from the product standard when the package does not hold it yet)
 *   EARLIER     what an earlier order of the same customer for this product was built from
 *   STANDARD    the product's default BOM and its library drawing (made for no order)
 */
async function engineeringKits({ wo, pkg, pkgBoms, libBoms, pkgDesigns, libDesigns }) {
  const latest = (d) => (d ? { packageId: d._id, number: d.number, title: d.title, revisionId: d.revisions[0]._id, revisionNo: d.revisions[0].revisionNo, scope: d.scope, customerName: d.customerName, salesOrderNumber: d.salesOrderNumber } : null);
  const bomOf = (b) => (b ? { _id: b._id, number: b.number, version: b.version, componentCount: b.componentCount, scope: b.scope, isDefault: b.isDefault, customerName: b.customerName, salesOrderNumber: b.salesOrderNumber } : null);
  const primaryId = S((pkg?.boms || []).find((b) => b.role === 'PRIMARY')?.bom || '');
  const pkgBom = pkgBoms.find((b) => S(b._id) === primaryId) || pkgBoms[0] || null;
  const stdBom = libBoms.find((b) => b.isDefault && !b.packageRef && !b.salesOrderNumber) || libBoms.find((b) => !b.packageRef && !b.salesOrderNumber) || null;
  const stdDesign = libDesigns.find((d) => !d.orderSpecific && !d.customerName) || libDesigns.find((d) => !d.orderSpecific) || null;

  const kits = [];
  const seen = new Set();
  const push = (k) => {
    if (!k.bom) return;
    const key = `${S(k.bom._id)}:${S(k.design?.revisionId || '')}`;
    if (seen.has(key)) return;
    seen.add(key);
    kits.push({ ...k, key });
  };
  if (pkgBom || pkgDesigns.length) {
    push({ source: 'PACKAGE', label: `This order's package${pkg?.ref ? ` ${pkg.ref}` : ''}`, bom: bomOf(pkgBom || stdBom), design: latest(pkgDesigns[0] || stdDesign) });
  }

  /* Earlier orders of this customer for this product: what they were built from. */
  if (wo.customer) {
    const earlier = await M('OrderPackage').find({ item: wo.item, customer: wo.customer, ...(pkg ? { _id: { $ne: pkg._id } } : {}) })
      .select('ref salesOrderNumber boms designs').sort({ createdAt: -1 }).limit(8).lean();
    const bomById = new Map(libBoms.map((b) => [S(b._id), b]));
    const designById = new Map(libDesigns.map((d) => [S(d._id), d]));
    for (const e of earlier) {
      const b = bomById.get(S((e.boms || []).find((x) => x.role === 'PRIMARY')?.bom || '')) || (e.boms || []).map((x) => bomById.get(S(x.bom))).find(Boolean);
      const d = (e.designs || []).map((x) => designById.get(S(x.package))).find(Boolean);
      if (b) push({ source: 'EARLIER', label: `As built for ${e.salesOrderNumber || e.ref}`, bom: bomOf(b), design: latest(d || stdDesign) });
    }
  }
  if (stdBom) push({ source: 'STANDARD', label: 'Product standard', bom: bomOf(stdBom), design: latest(stdDesign) });
  return kits.slice(0, 8);
}

/* -------------------------------------------------------------------------- *
 * Adding to a package by hand
 * -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- *
 * New full package — BOM and drawing for an order line in one step (round 102)
 * -------------------------------------------------------------------------- */

const LIVE_ORDER = { status: { $nin: ['DRAFT', 'CANCELLED', 'CLOSED', 'REJECTED'] }, deletedAt: null };

/**
 * Order lines a full package can be made for: confirmed orders, lines whose package is missing or
 * lacks a BOM or a drawing. Newest orders first.
 */
export async function fullPackageCandidates({ q, limit = 40 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 40, 1), 100);
  const text = String(q || '').trim();
  const rx = text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const orders = await M('SalesOrder').find({ ...LIVE_ORDER, ...(rx ? { $or: [{ number: rx }, { customerPoNumber: rx }] } : {}) })
    .select('number customer lines.item lines._id lines.quantity status').sort({ createdAt: -1 }).limit(rx ? 60 : 120).lean();
  const custIds = [...new Set(orders.map((o) => S(o.customer)).filter(isId))];
  const itemIds = [...new Set(orders.flatMap((o) => (o.lines || []).map((l) => S(l.item))).filter(isId))];
  const [custs, items, pkgs] = await Promise.all([
    M('Customer').find({ _id: { $in: custIds.map(oid) } }).select('name code').lean(),
    M('Item').find({ _id: { $in: itemIds.map(oid) } }).select('sku name').lean(),
    M('OrderPackage').find({ salesOrder: { $in: orders.map((o) => o._id) } }).select('ref salesOrder salesOrderLine boms designs').lean(),
  ]);
  const cBy = new Map(custs.map((c) => [S(c._id), c]));
  const iBy = new Map(items.map((i) => [S(i._id), i]));
  const pBy = new Map(pkgs.map((p) => [`${S(p.salesOrder)}:${S(p.salesOrderLine)}`, p]));
  const rows = [];
  for (const o of orders) {
    (o.lines || []).forEach((l, i) => {
      const item = iBy.get(S(l.item));
      if (!item) return;
      const cust = cBy.get(S(o.customer));
      const pkg = pBy.get(`${S(o._id)}:${S(l._id)}`) || null;
      const needs = { bom: !(pkg?.boms || []).length, design: !(pkg?.designs || []).length };
      if (!needs.bom && !needs.design) return;
      const row = {
        salesOrder: { _id: o._id, number: o.number }, lineId: l._id, lineNo: i + 1, quantity: l.quantity,
        customer: cust ? { _id: cust._id, name: cust.name, code: cust.code } : null, item: { _id: item._id, sku: item.sku, name: item.name },
        package: pkg ? { _id: pkg._id, ref: pkg.ref } : null, needs,
      };
      if (!rx || rx.test(o.number) || rx.test(cust?.name || '') || rx.test(item.sku) || rx.test(item.name)) rows.push(row);
    });
  }
  return rows.slice(0, lim);
}

async function loadLine(salesOrder, lineId) {
  if (!isId(salesOrder) || !isId(lineId)) throw badRequest('Choose the order line.');
  const so = await M('SalesOrder').findOne({ _id: oid(salesOrder), ...LIVE_ORDER }).select('number customer lines status').lean();
  if (!so) throw notFound('That order is not open (draft, cancelled or closed orders take no package).');
  const line = (so.lines || []).find((l) => S(l._id) === S(lineId));
  if (!line?.item) throw notFound('That order line was not found.');
  return { so, line };
}

/** BOMs, drawings and ready-made kits for an order line (with or without a work order yet). */
export async function fullPackageOptions({ salesOrder, lineId }) {
  const { so, line } = await loadLine(salesOrder, lineId);
  const pkg = await M('OrderPackage').findOne({ salesOrder: so._id, salesOrderLine: line._id }).select('ref boms designs workOrders').lean();
  const out = await optionsFor({ wo: { _id: null, item: line.item, customer: so.customer || null }, pkg });
  return { ...out, line: { salesOrder: { _id: so._id, number: so.number }, lineId: line._id, quantity: line.quantity } };
}

/**
 * Makes the order line's package whole: its BOM and its drawing, both checked before either is
 * recorded (both or neither). Production adds the BOM (it decides the material); design or
 * production adds the drawing — `may` says which this person can do. Optionally the pair is
 * attached to the line's work orders that have no BOM and no drawing yet (production only).
 */
export async function createFullPackage({ salesOrder, lineId, bomId, designPackageId, designRevisionId, applyToWorkOrders = false, actor, may = {} }) {
  const { so, line } = await loadLine(salesOrder, lineId);
  if (!bomId && !designPackageId) throw badRequest('Choose the BOM and the drawing of the package.');
  if (bomId && !may.bom) throw Object.assign(new Error('Production adds the BOM — it decides the material. Add the drawing now; production adds the BOM.'), { status: 403, expose: true, code: 'FORBIDDEN' });
  if (designPackageId && !may.drawing) throw Object.assign(new Error('You may not add drawings to a package.'), { status: 403, expose: true, code: 'FORBIDDEN' });
  if (applyToWorkOrders && !may.bom) throw Object.assign(new Error('Attaching to work orders is production\'s step.'), { status: 403, expose: true, code: 'FORBIDDEN' });

  const existing = await M('OrderPackage').findOne({ salesOrder: so._id, salesOrderLine: line._id }).select('_id customer').lean();
  const ctx = { customerId: so.customer || null, packageId: existing?._id || null };

  /* Both halves checked before anything is written. */
  let bom = null;
  if (bomId) {
    if (!isId(bomId)) throw badRequest('Choose the BOM.');
    bom = await M('Bom').findById(bomId).select('number code version status item components.item customer orderPackage packageRef').lean();
    const problem = bomProblem(bom, line.item, ctx);
    if (problem) throw conflict(problem);
  }
  let dp = null; let rev = null;
  if (designPackageId) {
    if (!isId(designPackageId)) throw badRequest('Choose the drawing.');
    dp = await M('DesignPackage').findById(designPackageId).select('code number status item workOrder customer orderPackage packageRef').lean();
    const problem = designProblem(dp, { itemId: line.item, ...ctx });
    if (problem) throw conflict(problem);
    rev = designRevisionId && isId(designRevisionId)
      ? await M('DesignRevision').findOne({ _id: oid(designRevisionId), package: dp._id, status: 'APPROVED' }).select('revisionNo').lean()
      : await M('DesignRevision').findOne({ package: dp._id, status: 'APPROVED' }).sort({ sequence: -1 }).select('revisionNo').lean();
    if (!rev) throw conflict(`Drawing ${dp.number || dp.code} has no approved revision${designRevisionId ? ' with that id' : ''} yet.`);
  }

  const pkg = await ensurePackage({ salesOrder: so._id, lineId: line._id, actor });
  if (!pkg) throw conflict('The package for that order line could not be opened.');
  if (bom) {
    await noteBom(pkg._id, bom._id, { source: 'LIBRARY', role: 'PRIMARY', actor, silent: true });
    await setPrimaryBom({ packageId: pkg._id, bomId: bom._id, actor, silent: true });
  }
  if (dp) await noteDesign(pkg._id, dp._id, { source: 'LIBRARY', actor, silent: true });
  const text = `Full package: ${[bom && `BOM ${bom.number || bom.code} v${bom.version}`, dp && `drawing ${dp.number || dp.code} ${rev.revisionNo}`].filter(Boolean).join(' + ')}`;
  await M('OrderPackage').updateOne({ _id: pkg._id }, { $push: { events: { by: actor?._id, byName: nameOf(actor), kind: 'NOTE', text } } });
  await recordAudit({ action: 'UPDATE', module: 'production', entityType: 'OrderPackage', entityId: pkg._id, entityNumber: pkg.ref, actor, message: text }).catch(() => {});

  /* The line's work orders that have nothing yet take the pair, each both-or-neither. */
  const applied = [];
  if (applyToWorkOrders && bom) {
    const ow = await import('./orderWorkflow.js');
    const wos = await M('WorkOrder').find({ orderPackage: pkg._id, bom: null, designRevision: null, pendingBom: null, pendingDesignRevision: null, status: { $nin: ['CANCELLED', 'COMPLETED', 'CLOSED'] } })
      .select('number designApprovalRequired').lean();
    for (const w of wos) {
      try {
        if (w.designApprovalRequired !== false && !dp) { applied.push({ workOrder: w.number, ok: false, reason: 'needs a drawing' }); continue; }
        await ow.attachPackage({ workOrderId: w._id, bomId: bom._id, designPackageId: dp?._id, designRevisionId: rev?._id, actor });
        applied.push({ workOrder: w.number, ok: true });
      } catch (err) {
        applied.push({ workOrder: w.number, ok: false, reason: err.message });
      }
    }
  }
  return { package: await packageView(pkg._id), applied };
}


/** An approved, compatible BOM from the product's library joins the order's package. */
export async function addBom({ packageId, bomId, role, note, actor }) {
  const pkg = await loadPackage(packageId);
  if (!pkg) throw notFound('Order package not found.');
  if (!isId(bomId)) throw badRequest('Choose the BOM.');
  const bom = await M('Bom').findById(bomId).select('number code version status item components.item customer orderPackage packageRef').lean();
  const problem = bomProblem(bom, pkg.item, { customerId: pkg.customer, packageId: pkg._id });
  if (problem) throw conflict(problem);
  const added = await noteBom(pkg._id, bom._id, { source: 'LIBRARY', role: role === 'PRIMARY' ? 'PRIMARY' : undefined, note, actor });
  if (!added) throw conflict(`BOM ${bom.number || bom.code} v${bom.version} is already in ${pkg.ref}.`);
  if (role === 'PRIMARY') await setPrimaryBom({ packageId: pkg._id, bomId: bom._id, actor, silent: true });
  await recordAudit({ action: 'UPDATE', module: 'production', entityType: 'OrderPackage', entityId: pkg._id, entityNumber: pkg.ref, actor, message: `BOM ${bom.number || bom.code} v${bom.version} added to the package` }).catch(() => {});
  return packageView(pkg._id);
}

/** Exactly one primary BOM: the one new work orders of the line start from. */
export async function setPrimaryBom({ packageId, bomId, actor, silent = false }) {
  const pkg = await loadPackage(packageId);
  if (!pkg) throw notFound('Order package not found.');
  if (!(pkg.boms || []).some((b) => S(b.bom) === S(bomId))) throw conflict('That BOM is not in this package. Add it first.');
  const boms = (pkg.boms || []).map((b) => ({ ...b, role: S(b.bom) === S(bomId) ? 'PRIMARY' : 'ALTERNATE' }));
  await M('OrderPackage').updateOne({ _id: pkg._id }, {
    $set: { boms },
    ...(silent ? {} : { $push: { events: { by: actor?._id, byName: nameOf(actor), kind: 'BOM', text: 'Primary BOM changed' } } }),
  });
  return packageView(pkg._id);
}

/** An approved drawing for the same product joins the order's package (to start from, or alongside). */
export async function addDesign({ packageId, designPackageId, note, actor }) {
  const pkg = await loadPackage(packageId);
  if (!pkg) throw notFound('Order package not found.');
  if (!isId(designPackageId)) throw badRequest('Choose the design.');
  const dp = await M('DesignPackage').findById(designPackageId).select('code number status item workOrder customer orderPackage packageRef').lean();
  const problem = designProblem(dp, { itemId: pkg.item, customerId: pkg.customer, packageId: pkg._id });
  if (problem) throw conflict(problem);
  const approved = await M('DesignRevision').exists({ package: dp._id, status: 'APPROVED' });
  if (!approved) throw conflict(`Design ${dp.number || dp.code} has no approved revision yet.`);
  const added = await noteDesign(pkg._id, dp._id, { source: 'LIBRARY', note, actor });
  if (!added) throw conflict(`Design ${dp.number || dp.code} is already in ${pkg.ref}.`);
  await recordAudit({ action: 'UPDATE', module: 'design', entityType: 'OrderPackage', entityId: pkg._id, entityNumber: pkg.ref, actor, message: `Design ${dp.number || dp.code} added to the package` }).catch(() => {});
  return packageView(pkg._id);
}

export default {
  packageRef, designCodeFor, ensurePackage, inferLine, linkWorkOrder, linkWorkOrderSafe, noteBom, noteDesign,
  bomProblem, designProblem, foreignOrder, packageView, packageChecks, listPackages, packagesForOrder, engineeringOptions,
  addBom, setPrimaryBom, addDesign, fullPackageCandidates, fullPackageOptions, createFullPackage,
};
