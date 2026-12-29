import mongoose from 'mongoose';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { nextNumber } from '../../services/numberSeries.js';
import { recordAudit } from '../../services/audit.js';
import { digest, identity, MAX_POINTS, text } from './policy.js';

const M = name => mongoose.model(name);
const key = (point, item) => String(point) + '/' + String(item);
const id = value => {
  if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) throw badRequest('Invalid BOQ point or material.');
  return value.toLowerCase();
};
const stockable = new Set(['RAW','CONSUMABLE','SPARE','FG','WIP','ASSET']);
const stages = new Set(['AWARDED','IN_PROGRESS','TESTING']);

export function allowedPoints(project, actor) {
  if (!actor?._id) return [];
  const can = k => actor.permissionSet?.has(k) || actor.permissionSet?.has('*');
  if (!can('projects.read') || !can('inventory.read') || !(can('inventory.create') || can('inventory.update'))
      || !['projects.create','projects.post','projects.update','projects.approve','projects.export','admin.read'].some(can)) return [];
  if (can('admin.update') || String(project.manager) === String(actor._id)) return project.points;
  return project.points.filter(point => String(point.manager) === String(actor._id));
}

export function selection(body) {
  if (!Array.isArray(body?.lines) || !body.lines.length || body.lines.length > MAX_POINTS)
    throw badRequest('Choose between 1 and ' + MAX_POINTS + ' materials.');
  if (typeof body.requestKey !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(body.requestKey))
    throw badRequest('Missing or invalid submission reference.');
  const seen = new Set();
  const lines = body.lines.map(line => {
    const point = id(line?.point), item = id(line?.item);
    if (seen.has(key(point,item))) throw badRequest('Select each material only once per BOQ point.');
    seen.add(key(point,item));
    const quantity = line.quantity;
    if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0 ||
        quantity > 1e9 || Number(quantity.toFixed(2)) !== quantity)
      throw badRequest('Enter positive quantities with at most two decimal places.');
    return { point, item, quantity };
  });
  const requiredBy = body.requiredBy;
  if (typeof requiredBy !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(requiredBy) ||
      !Number.isFinite(Date.parse(requiredBy)) || new Date(requiredBy).toISOString().slice(0,10) !== requiredBy)
    throw badRequest('Enter a valid required-by date.');
  const priority = body.priority ?? 'NORMAL';
  if (!['LOW','NORMAL','HIGH','URGENT'].includes(priority)) throw badRequest('Choose a valid priority.');
  const remarks = text(body.remarks ?? '', 'Requisition note', 500, false);
  return { lines, requiredBy, priority, remarks };
}

// Only persisted, approved takeoffs count. Imports already include the material
// point itself in materials. Older BOQs may lack that self-reference.
export function requirements(points, totals = new Map()) {
  const rows = [];
  for (const point of points) {
    const materials = [...(point.materials || [])];
    if (point.kind === 'MATERIAL' && !materials.some(m => String(m.item) === String(point.item))) {
      materials.push({ item: point.item, name: point.description, sku: point.sku, uom: point.uom });
    }
    for (const m of materials) {
      const own = point.kind === 'MATERIAL' && String(m.item) === String(point.item);
      const planned = Number(own ? point.quantity : m.planned);
      const limit = Math.max(planned, Number(m.approvedLimit || 0));
      const { requested = 0, received = 0, ordered = 0 } = totals.get(key(point._id,m.item)) || {};
      const issued = Number(m.issued || 0);
      // A receipt followed by an issue must not consume the same allowance twice.
      const fromStock = Math.max(0, issued - received);
      const used = requested + fromStock;
      const open = Math.max(0, Math.floor(Number((limit - used).toFixed(6)) * 100 + 1e-6) / 100);
      rows.push({ point: String(point._id), code: point.code, item: String(m.item),
        name: m.name, sku: m.sku, uom: m.uom, limit, issued, requested, open,
        orderCapacity: Math.max(0, limit - ordered - fromStock) });
    }
  }
  return rows;
}

// Posted receipts live on PO lines. Follow the same allocation order as the
// work-order shortage calculation, including prior releases to the PR.
export function applyOrderCoverage(totals, po, pointIds) {
  for (const line of po.lines) {
    let left = Number(line.receivedQty || 0);
    if (!po.materialRequest && pointIds.has(String(po.projectPoint))) {
      const k = key(po.projectPoint, line.item);
      const row = totals.get(k) || { requested:0, ordered:0, received:0 };
      const active = Math.max(0, line.quantity - (line.cancelledQty || 0));
      row.requested += active;
      row.ordered += active;
      row.received = (row.received || 0) + Math.min(active, left);
      totals.set(k, row);
      continue;
    }
    for (const a of line.allocations || []) {
      if (left <= 0) break;
      const take = Math.min(left, Math.max(0, a.quantity - (a.releasedQty || 0)));
      const row = totals.get(key(a.projectPoint, line.item));
      if (row) row.received = (row.received || 0) + take;
      left -= take;
    }
  }
}

async function coverage(project, points, session) {
  // Count across buyers and divisions so a hidden request cannot be duplicated.
  // Native aggregation is restricted to this authenticated plant, project and
  // assigned points. It returns anonymous totals only, never other users' PRs.
  const scope = { plant: project.plant, nationalProject: project._id };
  const ids = points.map(p => p._id);
  const sums = await M('MaterialRequest').collection.aggregate([
    { $match: { ...scope, source: 'PROJECT_BOQ', status: { $ne: 'CANCELLED' } } },
    { $unwind: '$lines' },
    { $match: { 'lines.projectPoint': { $in: ids }, 'lines.status': { $ne: 'CANCELLED' } } },
    { $group: { _id: { point: '$lines.projectPoint', item: '$lines.item' },
      requested: { $sum: '$lines.quantity' }, ordered: { $sum: '$lines.orderedQty' } } },
  ], { session }).toArray();
  const totals = new Map(sums.map(s => [key(s._id.point,s._id.item), s]));
  const orders = M('PurchaseOrder').collection.find({
    ...scope, poType:'MATERIAL', status:{ $nin:['CANCELLED','REJECTED'] },
    $or: [{ projectPoint:{ $in:ids }, materialRequest:null },
      { 'lines.allocations.projectPoint':{ $in:ids }, 'lines.receivedQty':{ $gt:0 } }],
  }, { session, projection:{ projectPoint:1, materialRequest:1, 'lines.item':1, 'lines.quantity':1,
    'lines.receivedQty':1, 'lines.cancelledQty':1, 'lines.allocations.projectPoint':1,
    'lines.allocations.quantity':1, 'lines.allocations.releasedQty':1 } });
  const pointIds = new Set(ids.map(String));
  for await (const po of orders) applyOrderCoverage(totals, po, pointIds);
  return totals;
}

async function materials(project, points, session) {
  const rows = requirements(points, await coverage(project, points, session));
  const ids = [...new Set(rows.map(r => r.item))];
  const items = await M('Item').find({ plant: project.plant, _id: { $in: ids }, isActive: { $ne: false },
    isProduct: { $ne: true }, type: { $in: [...stockable] } }).select('sku name uom')
    .session(session).populate('uom','code decimals isActive').lean();
  const byId = new Map(items.map(m => [String(m._id), m]));
  for (const row of rows) {
    const item = byId.get(row.item);
    if (!item?.uom?.code || item.uom.isActive === false || identity(item.uom.code) !== identity(row.uom)) {
      row.blocked = 'Check active material and unit in Item Master';
      continue;
    }
    row.unit = item.uom._id;
    row.sku = item.sku;
    row.name = item.name;
    row.decimals = Math.min(2, Math.max(0, item.uom.decimals ?? 2));
    const scale = 10 ** row.decimals;
    row.open = Math.floor(row.open * scale + 1e-6) / scale;
  }
  return rows;
}

export async function projectRequisitions({ plant, projectId, actor, body, session = null }) {
  const project = await M('NationalProject').findOne({ _id: id(projectId), plant })
    .select('plant manager status number revision version points').session(session).lean();
  if (!project) throw notFound('Project not found.');
  const points = allowedPoints(project, actor);
  if (!points.length) throw forbidden('Project and Store access to the selected BOQ points is required.');
  const scope = { plant: project.plant, nationalProject: project._id, source: 'PROJECT_BOQ' };
  const Request = M('MaterialRequest');
  if (body === undefined) {
    const visible = points.length === project.points.length ? scope : {
      ...scope, lines:{ $not:{ $elemMatch:{ projectPoint:{ $nin:points.map(p => p._id) } } } },
    };
    const recent = await Request.find(visible).select('number status procurementStatus').sort({createdAt:-1}).limit(20).lean();
    return { revision: project.revision, version: project.version, recent,
      open: stages.has(project.status), rows: stages.has(project.status) ? await materials(project, points, session) : [] };
  }
  if (!session) throw conflict('A transaction is required to raise a project requisition.');
  const draft = selection(body);
  const fingerprint = digest([String(actor._id), body.revision, draft]);
  const existing = await Request.findOne({ ...scope, boqRequestKey: body.requestKey })
    .select('number boqFingerprint').session(session).lean();
  if (existing) {
    if (existing.boqFingerprint !== fingerprint) throw conflict('That submission reference is already in use.');
    return { _id: existing._id, number: existing.number };
  }
  if (!stages.has(project.status)) throw conflict('Request materials after award and before project completion.');
  if (project.version !== body.version || project.revision !== body.revision)
    throw conflict('The project has changed. Refresh the available quantities and try again.');

  const rows = await materials(project, points, session);
  const options = new Map(rows.map(row => [key(row.point,row.item), row]));
  const lines = draft.lines.map(({point,item,quantity}) => {
    const row = options.get(key(point,item));
    if (!row) throw forbidden('Choose a material from an assigned BOQ point.');
    if (row.blocked) throw conflict(row.sku + ' · ' + row.blocked);
    if (quantity > row.open || quantity !== Number(quantity.toFixed(row.decimals)))
      throw conflict('Point ' + row.code + ' · check ' + row.sku + ' quantity and unit. Available ' + row.open + ' ' + row.uom + '.');
    return { item, quantity, uom: row.unit, description: row.name, projectPoint: point,
      projectPointCode: row.code, requiredBy: draft.requiredBy, remarks: 'BOQ ' + row.code };
  });
  // The project version serializes competing requests, revisions, manual POs
  // and project closure. Mongo retries the entire transaction on write conflict.
  const change = await M('NationalProject').updateOne({ _id: project._id, plant, version: project.version,
    deletedAt: null, status: project.status }, { $inc: { version: 1 } }, { session });
  if (!change.modifiedCount) throw conflict('BOQ changed. Refresh and retry.');
  const [mr] = await Request.create([{ ...scope, ...draft, lines, number: await nextNumber('MaterialRequest', {plant}),
    projectNumber: project.number, projectRevision: project.revision, boqRequestKey: body.requestKey,
    boqFingerprint: fingerprint, createdBy: actor._id, status: 'DRAFT', procurementStatus: 'NOT_STARTED' }], { session });
  await recordAudit({ action:'CREATE', module:'purchase', actor, entityType:'MaterialRequest',
    entityId:mr._id, entityNumber:mr.number, message:'From ' + project.number + ' BOQ revision ' + project.revision + ' · ' + lines.length + ' lines' }, session);
  return { _id:mr._id, number:mr.number };
}

// The order may consolidate the same item from different BOQ points. Only
// persisted PR allocations decide the project and point links, never a PO form.
export function orderOrigin(requests, lines) {
  const linked = requests.filter(r => r.source === 'PROJECT_BOQ');
  if (!linked.length) return null;
  const project = linked[0].nationalProject;
  if (!project || requests.some(r => r.source !== 'PROJECT_BOQ' || String(r.nationalProject) !== String(project)))
    throw badRequest('Order BOQ materials separately for each project.');
  const byRequest = new Map(linked.map(r => [String(r._id), new Map(r.lines.map(l => [String(l._id), l]))]));
  const selected = [], seen = new Set();
  for (const line of lines) {
    if (!line.allocations?.length) throw badRequest('Order manual items separately from BOQ materials.');
    for (const allocation of line.allocations) {
      const source = byRequest.get(String(allocation.materialRequest))?.get(String(allocation.materialRequestLine));
      if (!source?.projectPoint || String(source.item) !== String(line.item) || seen.has(String(source._id)))
        throw badRequest('Select each matching BOQ requisition line once.');
      const qty = Number(allocation.quantity);
      if (!Number.isFinite(qty) || qty <= 0 || qty !== Number(qty.toFixed(2)))
        throw badRequest('Check the BOQ allocation quantity.');
      seen.add(String(source._id));
      selected.push({ source, qty });
    }
  }
  const ids = new Set(selected.map(({source}) => String(source.projectPoint)));
  return { project, point: ids.size === 1 ? selected[0].source.projectPoint : undefined, selected };
}

export async function validateOrderPlan(project, origin, session) {
  if (!stages.has(project.status)) throw conflict('The project is no longer open for material orders.');
  const ids = new Set(origin.selected.map(a => String(a.source.projectPoint)));
  const rows = await materials(project, project.points.filter(p => ids.has(String(p._id))), session);
  const map = new Map(rows.map(row => [key(row.point, row.item), row]));
  for (const { source, qty } of origin.selected) {
    const row = map.get(key(source.projectPoint, source.item));
    if (!row || row.blocked || String(row.unit) !== String(source.uom) || row.requested > row.limit + 1e-6)
      throw conflict('The BOQ plan, item or unit has changed. Recheck the project before ordering.');
    if (qty !== Number(qty.toFixed(row.decimals))) throw badRequest('Check the quantity precision for ' + row.sku + '.');
    // Other issues can consume stock after acceptance. Check all allocations
    // together, including several requests against the same point and item.
    row.orderCapacity -= qty;
    if (row.orderCapacity < -1e-6)
      throw conflict('Point ' + row.code + ' · ' + row.sku + ' exceeds the current plan after issues and orders. Check the remaining quantity.');
  }
}
