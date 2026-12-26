import { withTransaction } from '../config/db.js';
import { assertEngineeringOpen } from './o2c/gates.js';
import { checkChange, applyComponents } from './woBomDecision.js';
import mongoose from 'mongoose';
import { lineValueOf } from './salesTotals.js';
import { WoBomChange } from '../models/workOrderBom.js';
import { recordAudit } from './audit.js';
import { fingerprint, bomNumberFor, ensureBomNumber, findIdenticalBom, designNumberFor } from './bomNumbering.js';
import { withLock } from './locks.js';

/**
 * Bills of material, the way an engineered-to-order plant needs them.
 *
 * ── Two kinds of BOM, two owners ──────────────────────────────────────────
 *
 *   STANDARD BOM   per product, versioned, approved, one default.
 *                  What a 630 kVA DT is normally made of. Engineering owns it.
 *                  Created here (blank, copied, or from Excel), approved and
 *                  activated through the existing BOM approval / revisions.
 *
 *   WORK-ORDER BOM the components on one work order. Copied from the standard
 *                  BOM when the work order is raised, then changed for that
 *                  customer's order only: proposed (by hand or from Excel),
 *                  applied by an approver, logged. The standard BOM does not
 *                  move. "Promote" makes a work order's BOM the next DRAFT
 *                  standard version when the change should stick.
 *
 * Why not upload a new product BOM version per order (what the workflow screen
 * did): every order then became a "version" of the product — the list fills
 * with near-duplicates (25 KVA v1, v2 …), nobody can tell the real standard,
 * and costing a product means picking one of them at random.
 */

const S = (v) => String(v?._id || v || '');
const isId = (v) => /^[a-f0-9]{24}$/i.test(String(v || ''));
const oid = (v) => new mongoose.Types.ObjectId(S(v));
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const name = (a) => a?.name || a?.email || 'system';
const E = (status, message, code) => Object.assign(new Error(message), { status, statusCode: status, expose: true, code });
const bad = (m) => E(400, m, 'BAD_REQUEST');
const conflict = (m) => E(409, m, 'CONFLICT');
const notFound = (m) => E(404, m, 'NOT_FOUND');
const M = (n) => mongoose.models[n];
const audit = (e) => recordAudit({ module: 'production', ...e }).catch(() => {});
const EDITABLE = ['DRAFT', 'REJECTED'];
const CLOSED_WO = ['COMPLETED', 'CLOSED', 'CANCELLED'];

/* ------------------------------------------------------------------------ *
 * Standard BOMs
 * ------------------------------------------------------------------------ */

/** Pure: validates and normalises components. Tested. */
export function cleanComponents(list = [], { productId } = {}) {
  if (!Array.isArray(list) || !list.length) throw bad('Add at least one component.');
  const seen = new Set();
  return list.map((c, i) => {
    const item = S(c.item);
    if (!isId(item)) throw bad(`Row ${i + 1}: choose the component item.`);
    if (productId && item === S(productId)) throw bad(`Row ${i + 1}: a product cannot be a component of itself.`);
    if (seen.has(item)) throw bad(`Row ${i + 1}: that item is already on the BOM — combine the quantities.`);
    seen.add(item);
    const quantity = Number(c.quantity);
    if (!(quantity > 0) || !Number.isFinite(quantity)) throw bad(`Row ${i + 1}: quantity must be more than zero.`);
    const scrapPct = Number(c.scrapPct || 0);
    if (!(scrapPct >= 0 && scrapPct < 100)) throw bad(`Row ${i + 1}: scrap % must be between 0 and 99.`);
    /* The BOM's own price, ₹ per the item's stock unit; empty means "use the item's rate". */
    const rate = c.rate === '' || c.rate == null ? undefined : Number(c.rate);
    if (rate !== undefined && !(Number.isFinite(rate) && rate >= 0)) throw bad(`Row ${i + 1}: rate must be zero or more.`);
    return {
      item: oid(item), quantity: r3(quantity), uom: isId(c.uom) ? oid(c.uom) : undefined, scrapPct,
      ...(rate !== undefined ? { rate: Math.round(rate * 10000) / 10000 } : {}),
      isCritical: Boolean(c.isCritical), remarks: c.remarks ? String(c.remarks).slice(0, 200) : undefined,
      operationSeq: Number.isFinite(Number(c.operationSeq)) && c.operationSeq !== '' && c.operationSeq != null ? Number(c.operationSeq) : undefined,
    };
  });
}

export function cleanOperations(list = []) {
  return (Array.isArray(list) ? list : []).filter((o) => String(o.name || '').trim()).map((o, i) => ({
    seq: Number(o.seq) || (i + 1) * 10,
    name: String(o.name).trim().slice(0, 120),
    setupMinutes: Math.max(0, Number(o.setupMinutes) || 0),
    runMinutesPerUnit: Math.max(0, Number(o.runMinutesPerUnit) || 0),
    costPerHour: Math.max(0, Number(o.costPerHour) || 0),
    inspectionRequired: Boolean(o.inspectionRequired),
    instructions: o.instructions ? String(o.instructions).slice(0, 1000) : undefined,
  }));
}

async function itemsExist(ids, session = null) {
  const found = await M('Item').find({ _id: { $in: ids } }).select('_id uom').session(session).lean();
  const map = new Map(found.map((i) => [S(i._id), i]));
  const missing = ids.filter((id) => !map.has(S(id)));
  if (missing.length) throw bad(`${missing.length} component(s) are not on the Item master.`);
  return map;
}

/** Product Master states a new BOM may not be started for. */
export const RETIRED_PRODUCT = ['DISCONTINUED', 'OBSOLETE'];

/**
 * Whether a new BOM may be started for this product: it is active, not retired on the
 * Product Master, and has no BOM still in progress (one open draft per product — a second
 * draft is how near-duplicate BOMs pile up). Used by every path that creates a BOM.
 */
export async function assertCanStartBom(product) {
  if (!product) throw bad('That product is not on the Item master.');
  if (product.isActive === false) throw bad(`${product.sku} is deactivated on the Item master — a BOM cannot be started for it.`);
  if (RETIRED_PRODUCT.includes(product.productStatus)) {
    throw bad(`${product.sku} is ${product.productStatus.toLowerCase()} on the Product Master — a new BOM cannot be started for it. Work orders already on its BOM keep it.`);
  }
  const open = await M('Bom').findOne({ item: product._id, status: { $in: ['DRAFT', 'PENDING_APPROVAL'] } }).select('number code version status').lean();
  if (open) {
    throw Object.assign(E(409, `${open.number || open.code} v${open.version} is still ${open.status === 'DRAFT' ? 'a draft' : 'waiting for approval'} for ${product.sku}. Edit that one instead of starting another.`, 'OPEN_DRAFT'), { details: { bomId: open._id } });
  }
}

/**
 * A product with a BOM is one production builds. A product imported without "Production
 * builds" set is marked when its first BOM is written — logged — so a work order can be
 * raised against it once the BOM is approved, without a second trip to the Product Master.
 */
export async function markBuilt(product, actor) {
  if (!product?.isProduct || product.isManufactured) return false;
  const r = await M('Item').updateOne({ _id: product._id, isManufactured: { $ne: true } }, { $set: { isManufactured: true } });
  if (r.modifiedCount) {
    await audit({ action: 'UPDATE', entityType: 'Item', entityId: product._id, entityNumber: product.sku, actor, message: `${product.sku} marked "Production builds" — a BOM was created for it` });
  }
  return Boolean(r.modifiedCount);
}

export async function createBom({ body = {}, actor }) {
  if (!isId(body.item)) throw bad('Choose the product this BOM makes.');
  /* One at a time per product: two people pressing Save together must not make two drafts. */
  return withLock(`bom:create:${S(body.item)}`, () => createBomUnlocked({ body, actor }), {
    busyMessage: 'A BOM for this product is being saved right now — open the BOM list in a moment.',
  });
}

async function createBomUnlocked({ body = {}, actor }) {
  const Bom = M('Bom');
  const product = await M('Item').findById(body.item).select('sku name uom isProduct isManufactured productStatus isActive').lean();
  if (!product) throw bad('That product is not on the Item master.');
  let components = body.components;
  let operations = body.operations;
  let copied = null;
  if (isId(body.copyFrom)) {
    copied = await Bom.findById(body.copyFrom).lean();
    if (!copied) throw bad('The BOM to copy from was not found.');
    components = components?.length ? components : copied.components;
    operations = operations?.length ? operations : copied.operations;
  }
  const clean = cleanComponents(components, { productId: product._id });
  const units = await itemsExist(clean.map((c) => c.item));
  clean.forEach((c) => { c.uom ||= units.get(S(c.item))?.uom; });
  /* No duplicates: one open draft per product, and never a copy of an existing version. */
  await assertCanStartBom(product);
  const same = await findIdenticalBom({ item: product._id, components: clean });
  if (same) {
    throw Object.assign(E(409, `These components are identical to ${same.number || same.code} v${same.version} (${String(same.status).toLowerCase().replace('_', ' ')}). Nothing new to save.`, 'DUPLICATE_BOM'), { details: { bomId: same._id } });
  }
  const last = await Bom.findOne({ item: product._id }).sort({ version: -1 }).select('version code number').lean();
  const doc = await Bom.create({
    code: String(body.code || last?.code || `BOM-${product.sku}`).toUpperCase().slice(0, 60),
    item: product._id, version: (last?.version || 0) + 1, kind: body.kind === 'ENGINEERING' ? 'ENGINEERING' : 'MANUFACTURING',
    quantity: Number(body.quantity) > 0 ? Number(body.quantity) : 1, uom: product.uom,
    components: clean, operations: cleanOperations(operations), isDefault: false, status: 'DRAFT',
    /* A new version keeps the other charges Design / costing set on the one it was copied from. */
    ...(copied?.costHeads?.length ? { costHeads: copied.costHeads } : {}),
    notes: body.notes ? String(body.notes).slice(0, 2000) : undefined,
    changeReason: body.changeReason || (copied ? `Copied from ${copied.code} v${copied.version}` : 'New BOM'),
    importSource: body.importSource || (copied ? 'COPY' : 'MANUAL'),
    fingerprint: fingerprint(clean),
    createdBy: actor?._id,
  }).catch((err) => {
    /* (item, version) is unique: a version taken in the same instant is a conflict, not a 500. */
    if (err?.code === 11000) throw conflict(`v${(last?.version || 0) + 1} of ${product.sku}'s BOM was saved a moment ago by someone else. Open the BOM list.`);
    throw err;
  });
  await markBuilt(product, actor);
  /* The family number: the product's existing BOM number, or the next of the plant. */
  const number = last?.number || await bomNumberFor({ item: product._id, plant: doc.plant });
  await Bom.collection.updateOne({ _id: doc._id }, { $set: { number } });
  doc.number = number;
  await audit({ action: 'CREATE', entityType: 'Bom', entityId: doc._id, entityNumber: `${number} v${doc.version}`, actor, message: `BOM created for ${product.sku} with ${clean.length} component(s)` });
  return { ...doc.toObject(), number };
}

export async function updateBom({ id, body = {}, actor }) {
  const Bom = M('Bom');
  if (!isId(id)) throw notFound('BOM not found.');
  const bom = await Bom.findById(id);
  if (!bom) throw notFound('BOM not found.');
  if (!EDITABLE.includes(bom.status)) throw conflict(`${bom.code} v${bom.version} is ${bom.status.toLowerCase().replace('_', ' ')}. An approved BOM is changed by making a new revision.`);
  if (body.components) {
    const clean = cleanComponents(body.components, { productId: bom.item });
    const units = await itemsExist(clean.map((c) => c.item));
    clean.forEach((c) => { c.uom ||= units.get(S(c.item))?.uom; });
    const same = await findIdenticalBom({ item: bom.item, components: clean, excludeId: bom._id });
    if (same) throw Object.assign(E(409, `These components are now identical to ${same.number || same.code} v${same.version}. Use that BOM instead of keeping two copies.`, 'DUPLICATE_BOM'), { details: { bomId: same._id } });
    bom.components = clean;
    bom.set('fingerprint', fingerprint(clean), { strict: false });
  }
  if (body.operations) bom.operations = cleanOperations(body.operations);
  if (body.quantity !== undefined) bom.quantity = Number(body.quantity) > 0 ? Number(body.quantity) : 1;
  if (body.notes !== undefined) bom.notes = String(body.notes || '').slice(0, 2000);
  if (body.code) bom.code = String(body.code).toUpperCase().slice(0, 60);
  if (bom.status === 'REJECTED') bom.status = 'DRAFT';
  bom.updatedBy = actor?._id;
  await bom.save();
  await ensureBomNumber(bom.toObject());
  await audit({ action: 'UPDATE', entityType: 'Bom', entityId: bom._id, entityNumber: `${bom.code} v${bom.version}`, actor, message: `BOM edited (${bom.components.length} components)` });
  return bom.toObject();
}

/**
 * Why a row of an uploaded BOM was not taken, in words a store person can act on.
 * The screens used to say "not found on the Item master" for every one of them,
 * which hid the two common causes: several items with the same name (one per
 * unit, as a stock register often has), and a unit that does not convert.
 */
export function whyUnmatched(l) {
  if (l.resolved) return null;
  if (l.costedSource && l.message) return l.message;
  if (l.match === 'AMBIGUOUS') {
    const list = (l.candidates || []).map((c) => `${c.sku} (${c.uom || 'no unit'})`).join(', ');
    return `${(l.candidates || []).length > 1 ? `${l.candidates.length} items` : 'several items'} have this name${list ? `: ${list}` : ''} — put the item code in the file`;
  }
  if (l.match === 'UOM_NO_CONVERSION') return `the file says ${l.rawUom || 'no unit'}, ${l.item?.sku || 'the item'} is in ${l.item?.uom || 'another unit'} — correct the unit or leave it empty`;
  if (l.match === 'INVALID_QTY') return 'no quantity';
  return 'not on the Item master';
}

/** Reads an Excel BOM through the existing matcher (bomIngest) — nothing is saved. */
export async function previewUpload({ buffer, filename, quantity = 1, sheet, mapping }) {
  const { parseTemplate, resolveTemplate } = await import('./bomExcel.js');
  const t = parseTemplate(buffer);
  if (t) {
    const lines = await resolveTemplate(t);
    /* A standard-BOM file used for an order: required = per-unit × order quantity. */
    if (t.kind === 'STANDARD') lines.forEach((l) => { l.requiredQty = r3(Number(l.quantity) * (1 + Number(l.scrapPct || 0) / 100) * Number(quantity || 1) / (t.makes || 1)); });
    return {
      template: { kind: t.kind, number: t.number, version: t.version, productSku: t.productSku, workOrder: t.workOrder, makes: t.makes || 1 },
      routing: t.routing,
      summary: { rows: lines.length, resolved: lines.filter((l) => l.resolved).length, unresolved: lines.filter((l) => !l.resolved).length },
      lines,
    };
  }
  const bi = (await import('./bomIngest.js')).default;
  const p = await bi.previewBom({ buffer, filename, sheet, quantity, mapping });
  return {
    summary: p.summary, sheetNames: p.file?.sheetNames || p.sheetNames || [],
    /* Which sheet and heading row were read, and the headings / totals set aside (round 113). */
    file: { sheet: p.file?.sheet, headerRow: p.file?.headerRow, columns: p.file?.columns, costedSource: p.file?.costedSource, productSku: p.file?.productSku, sourceTitle: p.file?.sourceTitle, sheetNames: p.file?.sheetNames || [] },
    skipped: p.skipped || [],
    lines: p.lines.map((l) => ({
      row: l.row, rawSku: l.rawSku, rawName: l.rawName, rawUom: l.rawUom, match: l.match, resolved: l.resolved, remarks: l.remarks,
      item: l.item ? { _id: l.item._id, sku: l.item.sku, name: l.item.name, uom: l.item.uom, decimals: l.item.decimals, standardCost: l.item.standardCost } : null,
      quantity: l.quantity, scrapPct: l.scrapPct || 0, requiredQty: l.requiredQty,
      /* The sheet's own price for the line (Rate / Production Std Cost column), if it has one. */
      rate: l.rate ?? null,
      candidates: l.candidates || [], message: l.message, invalidRate: l.invalidRate || false, invalidAmount: l.invalidAmount || false,
      problems: l.resolved ? [] : [whyUnmatched(l)],
    })),
  };
}

/* ------------------------------------------------------------------------ *
 * Work-order BOM
 * ------------------------------------------------------------------------ */

async function loadWo(id) {
  if (!isId(id)) throw notFound('Work order not found.');
  const wo = await M('WorkOrder').findById(id).populate('item', 'sku name').populate('components.item', 'sku name').lean();
  if (!wo) throw notFound('Work order not found.');
  return wo;
}

async function standardBomFor(itemId) {
  const byDefault = await M('Bom').findOne({ item: itemId, status: 'APPROVED', isDefault: true }).sort({ version: -1 }).populate('components.item', 'sku name').lean();
  if (byDefault) return byDefault;
  return M('Bom').findOne({ item: itemId, status: 'APPROVED' }).sort({ version: -1 }).populate('components.item', 'sku name').lean();
}

/** Pure: per item, the standard requirement for this WO vs what the WO carries. Tested. */
export function compareToStandard({ woComponents = [], standard, woQty = 1, planned = null }) {
  const rows = new Map();
  const bomQty = Number(standard?.quantity) || 1;
  for (const c of standard?.components || []) {
    /* `planned`: the exact requirement (services/bomRequirement.js — unit conversion and rounding),
       so a work order exploded from this BOM compares as planned, not "changed" by a rounding. */
    const need = planned?.has(S(c.item)) ? r3(planned.get(S(c.item)))
      : r3((Number(c.quantity) * (1 + Number(c.scrapPct || 0) / 100) * Number(woQty)) / bomQty);
    rows.set(S(c.item), { item: S(c.item), sku: c.item?.sku, name: c.item?.name, standardQty: need, woQty: 0 });
  }
  for (const c of woComponents) {
    const e = rows.get(S(c.item)) || { item: S(c.item), sku: c.item?.sku, name: c.item?.name, standardQty: 0 };
    e.woQty = r3(c.requiredQty);
    e.issuedQty = r3(Number(c.issuedQty || 0) - Number(c.returnedQty || 0));
    rows.set(S(c.item), e);
  }
  return [...rows.values()].map((r) => ({
    ...r,
    change: !r.standardQty ? 'ADDED' : !r.woQty ? 'REMOVED' : Math.abs(r.standardQty - r.woQty) > 0.0005 ? 'CHANGED' : 'SAME',
  })).sort((a, b) => ['ADDED', 'CHANGED', 'REMOVED', 'SAME'].indexOf(a.change) - ['ADDED', 'CHANGED', 'REMOVED', 'SAME'].indexOf(b.change));
}

/** Per item, what the BOM needs for this quantity by the same exact engine that built the work order. */
async function plannedQty(bom, qty) {
  if (!bom) return null;
  try {
    const { explodeBom } = await import('./bomRequirement.js');
    /* Unpopulated: the engine looks the items and units up itself. */
    const raw = await M('Bom').findById(bom._id).lean();
    const ex = raw ? await explodeBom(raw, qty) : null;
    if (!ex?.ok) return null;
    const m = new Map();
    for (const l of ex.lines || []) m.set(S(l.item?._id || l.item), (m.get(S(l.item?._id || l.item)) || 0) + Number(l.requiredQty || 0));
    return m;
  } catch { return null; }
}

export async function woBomView(woId) {
  const wo = await loadWo(woId);
  /*
   * The baseline is the BOM this work order was planned from — its own attached revision. It
   * used to be the product's default BOM, which for a work order on another (customer-specific)
   * BOM is somebody else's BOM: every line read as changed, and the screen named a BOM the order
   * has nothing to do with. Only before a BOM is attached is there nothing to compare with.
   */
  const standard = wo.bom
    ? await M('Bom').findById(wo.bom).populate('components.item', 'sku name').lean()
    : null;
  const changes = await WoBomChange.find({ workOrder: wo._id }).sort({ createdAt: -1 }).lean();
  const own = wo.bom ? await ensureBomNumber({ _id: wo.bom }) : null;
  const ownDoc = wo.bom ? await M('Bom').findById(wo.bom).select('version status code').lean() : null;
  const std = standard ? await ensureBomNumber(standard) : null;
  const applied = changes.filter((c) => c.status === 'APPLIED').length;
  /* The design the order is built to, by register number. */
  let design = null;
  if (wo.designPackage && M('DesignPackage')) {
    const pkg = await M('DesignPackage').findById(wo.designPackage).select('code number title').lean();
    if (pkg) design = { _id: pkg._id, number: pkg.number || await designNumberFor({ ...pkg, workOrder: wo._id, plant: wo.plant }).catch(() => null), code: pkg.code, revisionNo: wo.designRevisionNo || null };
    /* A newer approved revision the order is not on yet — shown with a "move to it" action. */
    const latest = pkg ? await M('DesignRevision').findOne({ package: pkg._id, status: 'APPROVED' }).sort({ sequence: -1 }).select('_id revisionNo').lean() : null;
    if (design && latest && S(latest._id) !== S(wo.designRevision)) design.newerApproved = { _id: latest._id, revisionNo: latest.revisionNo };
  }
  return {
    design,
    workOrder: { _id: wo._id, number: wo.number, status: wo.status, quantity: wo.quantity, item: wo.item, bomVersion: wo.bomVersion, customised: Boolean(wo.bomCustomised) },
    /* What this order is built to: the BOM by register number and version, plus order revisions. */
    bom: ownDoc ? { _id: wo.bom, number: own?.number, version: ownDoc.version, status: ownDoc.status, orderRevision: applied, label: `${own?.number || ownDoc.code} v${ownDoc.version}${applied ? ` · order rev ${applied}` : ''}` } : null,
    standard: standard ? { _id: standard._id, code: standard.code, number: std?.number, version: standard.version } : null,
    lines: compareToStandard({ woComponents: wo.components, standard, woQty: wo.quantity, planned: await plannedQty(standard, wo.quantity) }),
    changes,
    pending: changes.find((c) => c.status === 'PROPOSED') || null,
  };
}

export async function proposeWoBom({ woId, components = [], reason, source = 'MANUAL', actor }) {
  const wo = await loadWo(woId);
  if (CLOSED_WO.includes(wo.status)) throw conflict(`${wo.number} is ${wo.status.toLowerCase()}; its BOM can no longer change.`);
  await (await import('./o2c/gates.js')).assertEngineeringOpen(wo._id, { changeOrder: true });
  const why = String(reason || '').trim();
  if (why.length < 5) throw bad('Say why this work order needs a different BOM (at least 5 characters).');
  if (await WoBomChange.exists({ workOrder: wo._id, status: 'PROPOSED' })) throw conflict('A change to this work order\'s BOM is already waiting for approval. Approve or reject it first.');

  const seen = new Set();
  const after = components.map((c, i) => {
    const item = S(c.item?._id || c.item);
    if (!isId(item)) throw bad(`Row ${i + 1}: choose the item.`);
    if (seen.has(item)) throw bad(`Row ${i + 1}: that item is listed twice — combine the quantities.`);
    seen.add(item);
    const qty = Number(c.requiredQty);
    if (!(qty >= 0) || !Number.isFinite(qty)) throw bad(`Row ${i + 1}: quantity must be zero or more.`);
    return { item, requiredQty: r3(qty) };
  }).filter((c) => c.requiredQty > 0);
  if (!after.length) throw bad('A work order needs at least one component.');
  const items = await itemsExist(after.map((c) => oid(c.item)));

  /* Material already issued cannot be un-required. */
  checkChange(wo.components || [], after);
  const meta = new Map((await M('Item').find({ _id: { $in: after.map((c) => oid(c.item)) } }).select('sku name').lean()).map((i) => [S(i._id), i]));
  const before = (wo.components || []).map((c) => ({ item: c.item?._id || c.item, sku: c.item?.sku, name: c.item?.name, requiredQty: r3(c.requiredQty) }));
  const afterLines = after.map((c) => ({ item: oid(c.item), sku: meta.get(c.item)?.sku, name: meta.get(c.item)?.name, requiredQty: c.requiredQty }));
  const diff = [];
  for (const a of afterLines) {
    const b = before.find((x) => S(x.item) === S(a.item));
    if (!b) diff.push({ sku: a.sku, name: a.name, change: 'ADDED', from: 0, to: a.requiredQty });
    else if (Math.abs(b.requiredQty - a.requiredQty) > 0.0005) diff.push({ sku: a.sku, name: a.name, change: 'CHANGED', from: b.requiredQty, to: a.requiredQty });
  }
  for (const b of before) if (!afterLines.some((a) => S(a.item) === S(b.item))) diff.push({ sku: b.sku, name: b.name, change: 'REMOVED', from: b.requiredQty, to: 0 });
  if (!diff.length) throw conflict('That is the same as the work order\'s current BOM.');
  void items;

  const doc = await WoBomChange.create({
    workOrder: wo._id, woNumber: wo.number, plant: wo.plant || undefined, status: 'PROPOSED', source: source === 'UPLOAD' ? 'UPLOAD' : 'MANUAL',
    reason: why.slice(0, 1000), before, after: afterLines, diff, proposedBy: actor?._id, proposedByName: name(actor),
  });
  await audit({ action: 'CREATE', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor, message: `BOM change proposed (${diff.length} line(s)): ${why}` });
  return doc.toObject();
}

export async function decideWoBom({ changeId, approve, note, actor }) {
  if (!isId(changeId)) throw notFound('Change not found.');
  return withTransaction(async session => {
    const change = await WoBomChange.findById(changeId).session(session).lean();
    if (!change) throw notFound('Change not found.');
    if (change.status !== 'PROPOSED') throw conflict('This change has already been decided.');
    if (process.env.WO_BOM_SELF_APPROVAL !== 'allow' && S(change.proposedBy) === S(actor?._id)) {
      throw E(403, 'The person who proposed a BOM change cannot approve it. Ask the production manager or design approver.', 'MAKER_CHECKER');
    }
    const why = String(note || '').trim().slice(0, 500);
    if (!approve && why.length < 5) throw bad('Say why the change is rejected.');
    const WO = M('WorkOrder');
    const wo = await WO.findById(change.workOrder).session(session).lean();
    if (!wo) throw notFound('Work order not found.');
    let components;
    if (approve) {
      if (CLOSED_WO.includes(wo.status)) throw conflict(wo.number + ' is ' + wo.status.toLowerCase() + '.');
      await assertEngineeringOpen(wo._id, { changeOrder: true, session });
      const items = await itemsExist(change.after.map(line => line.item), session);
      components = applyComponents(wo.components || [], change, items);
      // A concurrent issue, return, freeze or decision conflicts with this
      // snapshot. A transaction retry must re-read the job and re-check it.
      const updated = await WO.collection.updateOne({ _id: wo._id }, {
        $set: { components, bomCustomised: true, bomChangedAt: new Date(), updatedAt: new Date() },
        $inc: { bomChangeCount: 1 },
      }, { session });
      if (!updated.matchedCount) throw conflict('The work order changed. Reload before approval.');
    }
    const status = approve ? 'APPLIED' : 'REJECTED';
    const result = await WoBomChange.updateOne({ _id: change._id, status: 'PROPOSED' }, {
      $set: { status, decidedAt: new Date(), decidedBy: actor._id, decidedByName: name(actor), decisionNote: why },
    }, { session });
    if (!result.matchedCount) throw conflict('The decision changed. Reload this proposal.');
    const logged = await recordAudit({
      action: 'UPDATE', module: 'production', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number,
      actor, message: 'BOM change ' + change._id + ' ' + status.toLowerCase(),
      before: { components: change.before }, after: { components: approve ? change.after : change.before, decision: status, note: why },
    }, session);
    if (!logged) throw conflict('Unable to record the decision. No changes were saved.');
    return { status, components: approve ? components.length : undefined, woId: wo._id, woNumber: wo.number, orderPackage: wo.orderPackage, salesOrder: wo.salesOrder, bom: wo.bom };
  }).then(async (out) => {
    if (out.status === 'APPLIED') {
      try {
        const opkg = await import('./orderPackages.js');
        const pkgId = out.orderPackage || (out.salesOrder ? (await opkg.linkWorkOrderSafe(out.woId, { actor }))?._id : null);
        if (pkgId) {
          if (out.bom) await opkg.noteBom(pkgId, out.bom, { source: 'WORK_ORDER', actor, silent: true });
          await M('OrderPackage')?.updateOne(
            { _id: pkgId },
            { $push: { events: { by: actor?._id, byName: name(actor), kind: 'BOM', text: `Work order ${out.woNumber} BOM updated (${out.components} component(s))` } } },
          );
        }
      } catch { /* non-blocking package sync */ }
    }
    return out.status === 'APPLIED' ? { status: out.status, components: out.components } : { status: out.status };
  });
}

/** The work order's BOM becomes the next DRAFT standard version of the product. */
export async function promoteToStandard({ woId, reason, actor }) {
  const wo = await loadWo(woId);
  if (!wo.components?.length) throw conflict('This work order has no components.');
  const standard = await standardBomFor(wo.item?._id || wo.item);
  const qty = Number(wo.quantity) || 1;
  return createBom({
    body: {
      item: wo.item?._id || wo.item, code: standard?.code,
      quantity: 1,
      components: wo.components.map((c) => ({ item: c.item?._id || c.item, quantity: r3(Number(c.requiredQty) / qty), uom: c.uom, scrapPct: 0, isCritical: c.isCritical })),
      operations: standard?.operations || [],
      changeReason: `From work order ${wo.number}${reason ? `: ${String(reason).slice(0, 300)}` : ''}`,
      importSource: 'WORK_ORDER',
    },
    actor,
  });
}

/* ------------------------------------------------------------------------ *
 * Profit — admin and finance only (permission profit.read)
 * ------------------------------------------------------------------------ */

/** Pure: revenue, cost and profit. Tested. */
export function profitFigures({ revenue, invoiced, plannedMaterial, plannedLabour, actualMaterial, actualLabour, overheadPct = 0, plannedOverheadAmount = null, actualOverheadAmount = null, fullyInvoiced = true }) {
  const oh = (x) => r2((x * overheadPct) / 100);
  /* A finalised work-order cost states its own overheads, so the flat % is not added on top. */
  const plannedOh = plannedOverheadAmount != null ? r2(plannedOverheadAmount) : oh(plannedMaterial + plannedLabour);
  const planned = r2(plannedMaterial + plannedLabour + plannedOh);
  /* Likewise the actual: the cost sheet's heads applied to actual cost when it has them (services/orderCosting.js). */
  const actualOh = actualOverheadAmount != null ? r2(actualOverheadAmount) : oh(actualMaterial + actualLabour);
  const actual = r2(actualMaterial + actualLabour + actualOh);
  /* Invoiced value once the whole work order is billed; until then the order value —
     two units invoiced out of ten set against the cost of ten would read as a loss. */
  const onInvoice = invoiced > 0 && fullyInvoiced;
  const basis = onInvoice ? invoiced : revenue;
  const margin = (cost) => (basis > 0 ? r2(((basis - cost) / basis) * 100) : null);
  return {
    revenue: r2(revenue), invoiced: r2(invoiced), revenueBasis: onInvoice ? 'INVOICED' : 'ORDER', basis: r2(basis), fullyInvoiced: Boolean(fullyInvoiced && invoiced > 0),
    planned: { material: r2(plannedMaterial), labour: r2(plannedLabour), overhead: plannedOh, total: planned, profit: r2(basis - planned), marginPct: margin(planned) },
    /*
     * Until material is issued or labour booked there is no actual cost, and
     * "profit = revenue, margin 100%" would be read as a real result. Profit
     * and margin stay empty (started: false) until the first cost lands.
     */
    actual: { material: r2(actualMaterial), labour: r2(actualLabour), overhead: actualOh, total: actual, started: actual > 0, profit: actual > 0 ? r2(basis - actual) : null, marginPct: actual > 0 ? margin(actual) : null },
  };
}

const rateOf = (item) => Number(item?.movingAverageCost) || Number(item?.standardCost) || Number(item?.lastPurchaseRate) || 0;

/**
 * Pure: what invoices bill for one work order, before GST. Tested.
 *
 * A work order makes one sales-order line. An invoice raised from the work
 * order (woBilling) is all its own. An invoice raised from a shipment bills
 * sales-order lines (soBilling.lines, in the same order as its lines); this
 * work order's share of a line is the quantity the shipment allocated to it,
 * at the invoice's net rate. A shipment line without allocations counts only
 * when this is the one live work order on that line — otherwise it is left
 * unattributed rather than guessed.
 */
/** Net (after discount, before GST) price of one unit on a sales / invoice line — the rule of services/salesTotals.js. */
function unitNetOf(l) {
  if (!l) return 0;
  const q = Number(l.quantity || 0);
  if (q > 0) return lineValueOf(l) / q;
  const p = Number(l.discountPercent ?? l.discountPct) || 0;
  return Number(l.rate || 0) * (1 - p / 100);
}

export function woInvoiceShare({ woId, itemId, soLineId, soLines = [], invoices = [], shipments = new Map(), soleWoOnLine = false }) {
  let amount = 0; let quantity = 0; let unattributed = 0;
  const refs = new Set();
  for (const inv of invoices) {
    if (inv.woBilling?.workOrder) {
      if (S(inv.woBilling.workOrder) !== S(woId)) continue;
      const lineSum = (inv.lines || []).reduce((t, l) => t + lineValueOf(l), 0);
      amount += Number(inv.taxableValue ?? inv.woBilling?.taxableValue ?? inv.subTotal ?? (lineSum || (Number(inv.grandTotal || 0) - Number(inv.taxTotal || 0))));
      const own = (inv.lines || []).filter((l) => !itemId || S(l.item) === S(itemId));
      quantity += (own.length ? own : inv.lines || []).reduce((t, l) => t + Number(l.quantity || 0), 0);
      refs.add(inv.number);
      continue;
    }
    if (!soLineId) continue;
    const ship = inv.soBilling?.shipment ? shipments.get(S(inv.soBilling.shipment)) : null;
    (inv.soBilling?.lines || []).forEach((b, i) => {
      if (S(b.soLine) !== S(soLineId)) return;
      const sl = soLines.find((l) => S(l._id) === S(b.soLine));
      const il = inv.lines?.[i];
      const src = il && (!sl || S(il.item) === S(sl.item)) ? il : sl;
      const net = unitNetOf(src);
      const shipLines = (ship?.lines || []).filter((x) => S(x.salesOrderLine) === S(b.soLine));
      let q = null;
      if (shipLines.some((x) => x.allocations?.length)) {
        q = shipLines.reduce((t, x) => t + (x.allocations || []).filter((a) => S(a.workOrder) === S(woId)).reduce((u, a) => u + Number(a.quantity || 0), 0), 0);
      } else if (soleWoOnLine) q = Number(b.quantity || 0);
      if (q == null) { unattributed += Number(b.quantity || 0) * net; return; }
      if (q > 0) { amount += q * net; quantity += q; refs.add(inv.number); }
    });
  }
  return { amount: r2(amount), quantity: r3(quantity), invoices: [...refs], unattributed: r2(unattributed) };
}

/** Loads a work order's invoices and shipments, and returns its share (woInvoiceShare). */
async function woInvoices(wo, soLine) {
  if (!M('SalesInvoice')) return { amount: 0, quantity: 0, invoices: [], unattributed: 0 };
  /* Through the collection: woBilling / soBilling are written there and are not in the
     schema, so a model query with strictQuery would drop the filter and match every invoice. */
  const or = [{ 'woBilling.workOrder': oid(wo._id) }];
  if (wo.salesOrder && soLine) or.push({ salesOrder: oid(wo.salesOrder), 'soBilling.lines.soLine': oid(soLine._id) });
  const invoices = await M('SalesInvoice').collection.find({ $or: or, status: { $nin: ['CANCELLED', 'VOID'] } })
    .project({ number: 1, lines: 1, subTotal: 1, taxableValue: 1, grandTotal: 1, taxTotal: 1, 'woBilling.workOrder': 1, 'woBilling.taxableValue': 1, 'soBilling.lines': 1, 'soBilling.shipment': 1 }).toArray();
  const shipIds = [...new Set(invoices.map((i) => i.soBilling?.shipment).filter(Boolean).map(S))];
  const shipments = new Map(shipIds.length
    ? (await M('Shipment').collection.find({ _id: { $in: shipIds.map(oid) } }).project({ lines: 1 }).toArray()).map((x) => [S(x._id), x])
    : []);
  let soleWoOnLine = false;
  if (wo.salesOrder && soLine) {
    const siblings = await M('WorkOrder').collection.countDocuments({
      salesOrder: oid(wo.salesOrder), status: { $ne: 'CANCELLED' }, _id: { $ne: oid(wo._id) },
      $or: [{ salesOrderLine: oid(soLine._id) }, { salesOrderLine: { $exists: false }, item: oid(soLine.item) }, { salesOrderLine: null, item: oid(soLine.item) }],
    });
    soleWoOnLine = siblings === 0;
  }
  const so = wo.salesOrder ? await M('SalesOrder').findById(wo.salesOrder).select('lines').lean() : null;
  return woInvoiceShare({ woId: wo._id, itemId: wo.item?._id || wo.item, soLineId: soLine?._id, soLines: so?.lines || [], invoices, shipments, soleWoOnLine });
}

/*
 * `actual`: the work order's actual buckets when the caller already has them (order costing reads
 * every work order of a sales order once). Without it they are read here, the same way.
 */
export async function woProfit(woId, { actual = null, salesOrder = null } = {}) {
  const wo = await M('WorkOrder').findById(woId).populate('item', 'sku name').lean();
  if (!wo) throw notFound('Work order not found.');
  const overheadPct = Math.max(0, Number(process.env.PROFIT_OVERHEAD_PCT) || 0);

  /* Revenue: the sales-order line this work order makes, net of discount, before GST. */
  let revenue = 0;
  let soLine = null;
  if (wo.salesOrder && M('SalesOrder')) {
    const so = salesOrder && S(salesOrder._id) === S(wo.salesOrder)
      ? salesOrder
      : await M('SalesOrder').findById(wo.salesOrder).select('number lines customer').lean();
    soLine = so?.lines?.find((l) => S(l._id) === S(wo.salesOrderLine)) || so?.lines?.find((l) => S(l.item) === S(wo.item?._id || wo.item));
    if (soLine) revenue = unitNetOf(soLine) * Number(wo.quantity);
  }
  /* Invoiced: what this work order's invoices bill, before GST (woInvoices). */
  const billing = await woInvoices(wo, soLine);
  const invoiced = billing.amount;

  /* Planned: the work order's own BOM at today's rates + routing. */
  const items = new Map((await M('Item').find({ _id: { $in: (wo.components || []).map((c) => c.item) } }).select('movingAverageCost standardCost lastPurchaseRate').lean()).map((i) => [S(i._id), i]));
  const plannedMaterial = (wo.components || []).reduce((s, c) => s + Number(c.requiredQty || 0) * rateOf(items.get(S(c.item))), 0);
  const bom = wo.bom ? await M('Bom').findById(wo.bom).select('operations').lean() : null;
  const opRate = (seq) => Number(bom?.operations?.find((o) => o.seq === seq)?.costPerHour || 0);
  const plannedLabour = (wo.operations || []).reduce((s, o) => s + (Number(o.plannedMinutes || 0) / 60) * opRate(o.seq), 0);

  /*
   * Actual cost: the WO costing page's own figures — material issued (material issues and store
   * requisitions) at the ledger's batch cost net of returns; labour as posted on production entries
   * (the rate fixed at posting — what the work order and finished goods carry); overheads from the
   * cost sheet's heads, else the flat PROFIT_OVERHEAD_PCT. It used to re-rate routing minutes at the
   * BOM's operation rate and leave store requisitions out, so this panel and the costing page could
   * disagree on the same work order.
   */
  const act = actual || (await (async () => {
    const [{ actuals }, { woBuckets, freightOnOrder }] = await Promise.all([import('./woCostActuals.js'), import('./orderCosting.js')]);
    return woBuckets(await actuals(wo._id, { brief: true }), { overheadPct, freightOn: await freightOnOrder(wo.salesOrder, [wo._id]) }).actual;
  })());
  const actualMaterial = act.material;
  const actualLabour = act.labour;
  /* Planned cost from the costing desk when it has finalised this work order's cost. */
  const { finalCost } = await import('./woCosting.js');
  const fc = await finalCost(wo._id);
  const headAmt = (key) => Number(fc?.heads?.find((h) => h.key === key)?.amount || 0);
  const costed = fc ? {
    plannedMaterial: fc.material,
    plannedLabour: r2(headAmt('labour') + headAmt('manufacturing')),
    plannedOverheadAmount: r2(fc.totalCost - fc.material - headAmt('labour') - headAmt('manufacturing')),
  } : {};
  return {
    workOrder: { _id: wo._id, number: wo.number, status: wo.status, quantity: wo.quantity, producedQty: wo.producedQty, item: wo.item, salesOrderNumber: wo.salesOrderNumber },
    plannedSource: fc ? 'WO_COST_SHEET' : 'ITEM_RATES',
    soLine: soLine ? { rate: soLine.rate, discountPct: soLine.discountPct || 0, costingNumber: soLine.costingNumber || null } : null,
    overheadPct,
    invoicing: { quantity: billing.quantity, invoices: billing.invoices, ofQuantity: Number(wo.quantity) || 0 },
    ...profitFigures({ revenue, invoiced, plannedMaterial, plannedLabour, actualMaterial, actualLabour, actualOverheadAmount: act.overhead, overheadPct, ...costed, fullyInvoiced: billing.quantity >= (Number(wo.quantity) || 0) - 0.0005 }),
    materialIssuedPct: (costed.plannedMaterial ?? plannedMaterial) > 0 ? r2((actualMaterial / (costed.plannedMaterial ?? plannedMaterial)) * 100) : null,
  };
}

export async function profitReport({ status, limit = 200 } = {}) {
  const f = {};
  if (status === 'OPEN') f.status = { $nin: CLOSED_WO };
  else if (status === 'DONE') f.status = { $in: ['COMPLETED', 'CLOSED'] };
  else f.status = { $ne: 'CANCELLED' };
  const wos = await M('WorkOrder').find(f).sort({ createdAt: -1 }).limit(Math.min(Number(limit) || 200, 500)).select('_id').lean();
  const rows = [];
  for (const w of wos) rows.push(await woProfit(w._id));
  const sum = (k) => r2(rows.reduce((s, r) => s + (k(r) || 0), 0));
  const basis = sum((r) => r.basis);
  const actual = sum((r) => r.actual.total);
  /* Actual profit and margin cover only work orders that have booked cost; the others would count as 100% profit. */
  const costed = rows.filter((r) => r.actual.started);
  const costedBasis = r2(costed.reduce((s, r) => s + r.basis, 0));
  return {
    rows,
    totals: {
      revenue: basis, invoiced: sum((r) => r.invoiced), actualCost: actual,
      profit: costed.length ? r2(costedBasis - actual) : null,
      marginPct: costedBasis > 0 ? r2(((costedBasis - actual) / costedBasis) * 100) : null,
      costedCount: costed.length, notStartedCount: rows.length - costed.length,
      plannedProfit: sum((r) => r.planned.profit),
    },
  };
}

export default { cleanComponents, cleanOperations, assertCanStartBom, markBuilt, createBom, updateBom, previewUpload, compareToStandard, woBomView, proposeWoBom, decideWoBom, promoteToStandard, profitFigures, woInvoiceShare, woProfit, profitReport };
