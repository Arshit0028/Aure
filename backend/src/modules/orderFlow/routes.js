import { panelWarning } from '../../services/panelChecks.js';
import express, { Router } from 'express';
import mongoose from 'mongoose';
import { authenticate } from '../../middleware/auth.js';
import { guard } from '../../middleware/authz.js';
import { TECHNICAL_CHECKLIST, COMMERCIAL_CHECKLIST } from '../../services/o2c/stages.js';
import life from '../../services/o2c/lifecycle.js';
import costing from '../../services/o2c/costing.js';
import { amendOrder } from '../../services/o2c/amend.js';
import quality from '../../services/o2c/quality.js';
import logistics from '../../services/o2c/logistics.js';
import finance from '../../services/o2c/finance.js';
import collections from '../../services/o2c/collections.js';
import { loadContext } from '../../services/o2c/derive.js';
import { tracker } from '../../services/o2c/tracker.js';
import { controlTower } from '../../services/o2c/journey.js';
import { designQueue, designStepOf, productionInbox } from '../../services/o2c/queues.js';
import { workspaceShopfloors, floorsFor as assignedFloorsFor } from '../../services/shopfloors.js';
import dw from '../../services/designWork.js';
import { installOrderInquiry } from '../orderInquiry/routes.js';
import { badRequest, forbidden, notFound } from '../../utils/errors.js';

/**
 * Each department's own work on a sales order — mounted under that department's path. The O2C
 * control tower (/api/o2c) only reads; every change to an order is made here, by its desk, and the
 * tower picks it up from the same records.
 *
 *   Sales       /api/sales/order-flow/:id/…      commercial review, clarifications, design handover,
 *                                                 amendment, closure                    O2C-106 … 110, 307, 707
 *   Design      /api/design/orders                the design desk (queue by step)
 *               /api/design/orders/:id            the design job: handover, review, BOM, drawings, cost
 *               /api/design/orders/:id/…          acknowledge, technical review, clarification, costing,
 *                                                 freeze, reopen, handover to Production O2C-110 … 309
 *               /api/design/orders/:id/costing/decision   management (approvals.approve)     O2C-304
 *   Production  /api/production/handovers         orders handed over, by shop floor
 *               /api/production/floor/work-orders  the shop-floor queue: handed-over work orders by floor
 *               /api/production/handovers/:id/acknowledge · PUT /:id/plan                     O2C-309, 401
 *   Quality     /api/quality/stage-queue · /stage-inspections · /rework…                      O2C-502 … 504
 *   Dispatch    /api/dispatch/shipments/:sid/packing | clearance | gate-out · /gate/shipments O2C-505 … 604
 *   Accounts    /api/accounts/receivables…        payment follow-up and reminders           O2C-703 … 705
 *
 * The rules themselves (gates, locks, audit, notifications) live in services/o2c and are the same
 * whichever screen calls them.
 */

const json = express.json({ limit: '256kb' });
const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const send = (res, data, meta = null) => res.json({ data, meta, error: null });
const id = (req) => { if (!mongoose.isValidObjectId(req.params.id)) throw notFound('Sales order not found.'); return req.params.id; };
const can = (req) => (p) => Boolean(req.user?.permissionSet?.has(p));
const thenTracker = (fn) => run(async (req, res) => { await fn(req); send(res, await tracker(id(req))); });
/** What this person may see of the order's money (profit and the design cost). */
export const seeOf = (req) => {
  const has = can(req);
  return {
    profit: has('profit.read') || has('approvals.approve'),
    /* As on costing requests: the costing desk (Design), management and finance — not Sales' costing.read. */
    designCost: has('profit.read') || has('approvals.approve') || has('costing.update') || has('costing.approve') || has('design.update'),
  };
};

/* ---------------------------------- Sales ---------------------------------- */

export const salesFlow = Router();
{
  const r = salesFlow;
  const read = guard('sales.read', { label: 'Sales order flow read' });
  const sales = guard('sales.update', { label: 'Sales order step' });
  const salesOrDesign = guard('sales.update', 'design.update', { label: 'Order clarification' });
  const shortCloser = guard('sales.approve', { label: 'Short-close order' });
  r.use(authenticate);
  r.get('/checklists', read, run(async (req, res) => send(res, { commercialChecklist: COMMERCIAL_CHECKLIST, technicalChecklist: TECHNICAL_CHECKLIST })));
  r.get('/:id', read, run(async (req, res) => send(res, await tracker(id(req)))));
  r.post('/:id/commercial-review', sales, json, thenTracker((req) => life.commercialReview({ soId: id(req), checklist: req.body?.checklist, remarks: req.body?.remarks, actor: req.user })));
  r.post('/:id/clarifications', salesOrDesign, json, thenTracker((req) => life.raiseClarification({ soId: id(req), type: req.body?.type, subject: req.body?.subject, question: req.body?.question, actor: req.user, can: can(req) })));
  r.post('/:id/clarifications/:cid/send', sales, json, thenTracker((req) => life.sendClarification({ soId: id(req), clarificationId: req.params.cid, via: req.body?.via, note: req.body?.note, actor: req.user })));
  r.post('/:id/clarifications/:cid/response', sales, json, thenTracker((req) => life.recordClarificationResponse({ soId: id(req), clarificationId: req.params.cid, response: req.body?.response, documentId: req.body?.documentId, actor: req.user })));
  r.post('/:id/clarifications/:cid/close', salesOrDesign, json, thenTracker((req) => life.closeClarification({ soId: id(req), clarificationId: req.params.cid, note: req.body?.note, withdraw: req.body?.withdraw === true, actor: req.user, can: can(req) })));
  r.post('/:id/design-handover', sales, json, thenTracker((req) => life.handOverToDesign({ soId: id(req), note: req.body?.note, actor: req.user })));
  /* The customer's decision on the drawings / GTP Design sent through Sales (designWork.js). */
  r.get('/:id/design-work', read, run(async (req, res) => send(res, await dw.orderDesignWork(id(req), req.user))));
  r.post('/:id/customer-decision', sales, json, run(async (req, res) => {
    await dw.customerDecision({ kind: 'order', id: id(req), decision: req.body?.decision, comments: req.body?.comments, documentId: req.body?.documentId, actor: req.user });
    send(res, await dw.orderDesignWork(id(req), req.user));
  }));
  r.post('/:id/amend', sales, json, run(async (req, res) => {
    if (!req.body || typeof req.body.changes !== 'object') throw badRequest('Send the changes to make: { changes: { lines:[{lineId, quantity, rate, discountPercent}], deliveryDate, paymentTerms, … }, reason }.');
    await amendOrder({ soId: id(req), changes: req.body.changes, reason: req.body.reason, customerReference: req.body.customerReference, actor: req.user });
    send(res, await tracker(id(req)));
  }));
  r.get('/:id/closure', read, run(async (req, res) => send(res, await finance.closureView(id(req)))));
  r.post('/:id/close', sales, json, run(async (req, res) => { await finance.closeOrder({ soId: id(req), mode: 'CLOSE', reason: req.body?.note, actor: req.user, can: can(req) }); send(res, await tracker(id(req))); }));
  r.post('/:id/short-close', shortCloser, json, run(async (req, res) => { await finance.closeOrder({ soId: id(req), mode: 'SHORT_CLOSE', reason: req.body?.reason, actor: req.user, can: can(req) }); send(res, await tracker(id(req))); }));
}

/* ---------------------------------- Design --------------------------------- */

export const designFlow = Router();
{
  const r = designFlow;
  /* design.read: Design, the costing desk, management, the floor reading drawings — not Sales' costing.read. */
  const read = guard('design.read', { label: 'Design desk read' });
  const design = guard('design.update', { label: 'Design step' });
  const designApprover = guard('design.approve', 'approvals.approve', { label: 'Reopen engineering' });
  /* Design does the costing: design.update brings costing.update (utils/permissions.js › IMPLIED). */
  const costingDesk = guard('costing.update', { label: 'Costing submit' });
  const management = guard('approvals.approve', { label: 'Management approval of the order cost' });
  const designOrSales = guard('sales.update', 'design.update', { label: 'Order clarification' });
  r.use(authenticate);
  r.get('/', read, run(async (req, res) => {
    const out = await designQueue({ tab: req.query.tab || undefined, search: req.query.search, limit: req.query.limit, see: seeOf(req), user: req.user, engineer: req.query.engineer || undefined });
    send(res, out.rows, { counts: out.counts, tabs: out.tabs, scope: out.scope, count: out.rows.length });
  }));
  r.get('/:id', read, run(async (req, res) => {
    await dw.assertCanSee({ kind: 'order', id: id(req), actor: req.user });
    const context = await loadContext([id(req)]);
    const t = await tracker(id(req), { context });
    const tower = await controlTower(id(req), { see: seeOf(req), designOnly: true, context });
    send(res, {
      order: tower.order, design: tower.design, documents: t.documents, lifecycle: t.lifecycle, enforced: t.enforced,
      step: designStepOf(t, t.lifecycle), current: t.current, attention: t.attention,
      stages: t.stages.filter((s) => { const n = Number(s.code.slice(4)); return n >= 110 && n <= 309; }),
      technicalChecklist: TECHNICAL_CHECKLIST, sees: tower.sees,
      work: await dw.orderDesignWork(id(req), req.user),
    });
  }));
  const head = guard('design.approve', 'approvals.approve', 'admin.update', { label: 'Design Head' });
  const managementOnly = guard('approvals.approve', 'admin.update', { label: 'Forward an order to Production' });
  const workThen = (fn) => run(async (req, res) => { await fn(req); send(res, await dw.orderDesignWork(id(req), req.user)); });
  r.post('/:id/assign', (req,res,next)=>dw.canAssignDesign(req.user)?next():head(req,res,next), json, workThen((req) => dw.assign({ kind: 'order', id: id(req), engineerId: req.body?.engineer, dueDate: req.body?.dueDate, note: req.body?.note, actor: req.user })));
  r.post('/:id/start', design, json, workThen((req) => dw.start({ kind: 'order', id: id(req), actor: req.user })));
  r.post('/:id/send-for-approval', design, json, workThen((req) => dw.sendForApproval({ kind: 'order', id: id(req), documentIds: req.body?.documentIds, note: req.body?.note, actor: req.user })));
  r.post('/:id/waive', head, json, workThen((req) => dw.waiveApproval({ kind: 'order', id: id(req), reason: req.body?.reason, actor: req.user })));
  r.post('/:id/work-orders/:woId/drawings-from-documents', design, json, run(async (req, res) => send(res, await dw.drawingsToWorkOrder({ soId: id(req), workOrderId: req.params.woId, documentIds: req.body?.documentIds, actor: req.user }))));
  r.post('/:id/direct-forward', managementOnly, json, thenTracker((req) => dw.directForwardOrder({ soId: id(req), reason: req.body?.reason, actor: req.user })));
  /* Once the Design Head has assigned an order, another engineer does not work it (designWork.js). */
  const assignedOnly = (req, res, next) => (async () => {
    const { OrderLifecycle } = await import('../../models/orderLifecycle.js');
    const lc = await OrderLifecycle.findOne({ salesOrder: id(req) }).select('designWork.engineer designWork.engineerName').lean();
    if (req.user?.permissionSet?.has?.('design.update')) dw.assertCanWork(lc?.designWork, req.user);
  })().then(() => next(), next);
  r.post('/:id/acknowledge', design, assignedOnly, json, thenTracker((req) => life.acknowledgeDesignHandover({ soId: id(req), note: req.body?.note, actor: req.user })));
  r.post('/:id/technical-review', design, assignedOnly, json, thenTracker((req) => life.technicalReview({ soId: id(req), checklist: req.body?.checklist, remarks: req.body?.remarks, actor: req.user })));
  r.post('/:id/clarifications', designOrSales, json, thenTracker((req) => life.raiseClarification({ soId: id(req), type: 'TECHNICAL', subject: req.body?.subject, question: req.body?.question, actor: req.user, can: can(req) })));
  r.post('/:id/clarifications/:cid/close', designOrSales, json, thenTracker((req) => life.closeClarification({ soId: id(req), clarificationId: req.params.cid, note: req.body?.note, withdraw: req.body?.withdraw === true, actor: req.user, can: can(req) })));
  r.get('/:id/costing', read, run(async (req, res) => send(res, await costing.preview(id(req)))));
  r.post('/:id/costing/submit', costingDesk, assignedOnly, json, run(async (req, res) => send(res, await costing.submit({ soId: id(req), note: req.body?.note, manualCosts: req.body?.manualCosts, actor: req.user }))));
  r.post('/:id/costing/decision', management, json, run(async (req, res) => send(res, await costing.decide({ soId: id(req), decision: req.body?.decision, note: req.body?.note, nextStep: req.body?.nextStep, actor: req.user }))));
  r.post('/:id/freeze', design, assignedOnly, json, thenTracker((req) => life.freezeEngineering({ soId: id(req), note: req.body?.note, actor: req.user })));
  r.post('/:id/reopen', designApprover, json, thenTracker((req) => life.reopenEngineering({ soId: id(req), reason: req.body?.reason, actor: req.user })));
  r.post('/:id/production-handover', design, assignedOnly, json, thenTracker((req) => life.handOverToProduction({ soId: id(req), note: req.body?.note, actor: req.user })));
}

/* -------------------------------- Production ------------------------------- */

export const productionFlow = Router();
{
  const r = productionFlow;
  const read = guard('production.read', { label: 'Production handovers read' });
  /* Planning is the planner's and the production manager's (production.create) — not the floor operator's, nor management's, who approve (round 99). */
  const planner = guard('production.create', { label: 'Production planning' });
  r.use(authenticate);
  r.get('/', read, run(async (req, res) => {
    const visibleFloors = await workspaceShopfloors({ includeLegacy: true });
    const mine = assignedFloorsFor(req.user);
    const floor = req.query.floor || undefined;
    if (floor && !visibleFloors.some(f => f.key === floor)) throw badRequest('Unknown shop floor.');
    if (floor && mine && !mine.includes(floor)) throw forbidden('That shop floor is not assigned to you.');
    const out = await productionInbox({ tab: req.query.tab || 'NEW', floor, search: req.query.search, user: req.user });
    send(res, out.rows, { counts: out.counts, tabs: out.tabs, floors: mine, shopfloors: visibleFloors.filter(f => !mine || mine.includes(f.key)).map(({ key, label }) => ({ key, label })), count: out.rows.length });
  }));
  r.post('/:id/acknowledge', planner, json, thenTracker((req) => life.acknowledgeProductionHandover({ soId: id(req), note: req.body?.note, actor: req.user })));
  r.put('/:id/plan', planner, json, thenTracker((req) => life.planProduction({ soId: id(req), workOrders: req.body?.workOrders, note: req.body?.note, actor: req.user })));
  r.put('/:id/shared-plan', planner, json, run(async(req,res)=>send(res,await life.planSharedProduction({soId:id(req),workOrderIds:req.body?.workOrderIds,plannedStart:req.body?.plannedStart,plannedEnd:req.body?.plannedEnd,note:req.body?.note,actor:req.user}))));
}

/**
 * The shop-floor work-order queue (/api/production/floor/work-orders?floor=&status=open|done|all&limit=&skip=).
 *
 * Production sees a sales order's work orders once Design has handed the order over (O2C-309).
 * Work orders already released or on the floor stay visible whatever the handover (they were
 * there before the gate), and so do work orders for stock, orders confirmed before the workflow
 * went live and every order when the release gate is switched off (Setup › Order workflow).
 * Each person sees their own shop floors (Setup › Access); managers see every floor.
 */
export const productionFloor = Router();
{
  const r = productionFloor;
  const read = guard('production.read', { label: 'Shop-floor queue read' });
  r.use(authenticate);
  r.get('/work-orders', read, run(async (req, res) => {
    const { shopfloorOf, floorsFor, SHOPFLOOR_KEYS, shopfloorPlantIds } = await import('../../services/shopfloors.js');
    const { OrderLifecycle } = await import('../../models/orderLifecycle.js');
    const { getPolicy } = await import('../../services/o2c/policy.js');
    const WorkOrder = mongoose.model('WorkOrder');
    const visibleFloors = await workspaceShopfloors({ includeLegacy: true });
    const nationalPlant = await shopfloorPlantIds();
    const mine = floorsFor(req.user);
    const floor = req.query.floor && visibleFloors.some(f => f.key === req.query.floor) ? req.query.floor : null;
    if (req.query.floor && !floor) throw Object.assign(new Error('Unknown shop floor.'), { status:400,statusCode:400,expose:true });
    if (floor && mine && !mine.includes(floor)) throw Object.assign(new Error('That shop floor is not one of yours — ask an administrator to add it on Setup › Access.'), { status: 403, statusCode: 403, expose: true, code: 'FORBIDDEN' });
    /* view=waiting lists the work orders still with Design instead of the floor queue, so they can
       be seen and chased rather than only counted. */
    const waiting = req.query.view === 'waiting';
    const status = ['open', 'done', 'all'].includes(req.query.status) ? req.query.status : 'open';
    const pageInt = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isSafeInteger(n) ? Math.max(min, Math.min(max, n)) : fallback;
    };
    const take = pageInt(req.query.limit, 25, 1, 300);
    const from = pageInt(req.query.skip, 0, 0, Number.MAX_SAFE_INTEGER);
    if (Array.isArray(mine) && mine.length === 0) {
      return send(res, [], { counts: { ALL: 0 }, floors: [], floorScopeMode: 'UNASSIGNED', shopfloors: [], waitingOnDesign: 0, offMyFloors: 0, view: waiting ? 'waiting' : 'floor', count: 0, total: 0, page: { limit: take, skip: from } });
    }

    const base = { status: status === 'open' ? { $nin: ['CANCELLED', 'COMPLETED', 'CLOSED'] } : status === 'done' ? { $in: ['COMPLETED', 'CLOSED'] } : { $ne: 'CANCELLED' } };
    if (req.query.search) {
      const rx = new RegExp(String(req.query.search).trim().replace(/^SO\/(\d{4})\/(\d{1,4})$/i, (_, y, n) => 'SO/' + y + '/' + n.padStart(5, '0')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      base.$or = [{ number: rx }, { salesOrderNumber: rx }, { customerPoNumber: rx }];
    }

    /*
     * A shop floor is a property of the product, not of the work order, so filtering by floor is an
     * item-id list. Products are read once and bucketed; "Other" is every item on no named floor,
     * which is where an item with no category lands too — so a work order can never fall out of
     * every floor and vanish from the screen.
     */
    /* Every item a work order is raised for — not only Product Master items (round 113): a work
       order for an FG or sub-assembly item off the Product Master used to be counted under
       "Other" while its row said "Transformer", so a Transformer-only user never saw it. */
    const { workOrderItemFloors } = await import('../../services/shopfloors.js');
    const idsByFloor = await workOrderItemFloors();
    const namedIds = SHOPFLOOR_KEYS.filter((k) => k !== 'OTHER').flatMap((k) => idsByFloor[k]);
    const condFor = (k) => (k === 'OTHER' ? { item: { $nin: namedIds } } : { item: { $in: idsByFloor[k] } });
    const floorsIMaySee = visibleFloors.map(f=>f.key).filter(k=>!mine || mine.includes(k));
    const onFloors = (keys) => (keys.length === 0 ? { _id: null } : keys.length >= SHOPFLOOR_KEYS.length ? null : { $or: keys.map(condFor) });

    /*
     * Production sees a sales order's work orders once Design has handed the order over (O2C-309).
     * Anything already released or on the floor stays visible whatever the handover, and so do work
     * orders for stock and every order when the release gate is switched off.
     */
    const policy = await getPolicy();
    let blocked = policy.managementApprovalBeforeRelease
      ? (await OrderLifecycle.find({ enforced: true, 'productionHandover.at': null }).select('salesOrder').lean()).map((l) => l.salesOrder)
      : [];
    if (policy.parallelDesignActive && blocked.length) {
      const confirmed = await mongoose.model('SalesOrder').find({ _id: { $in: blocked }, confirmedAt: { $ne: null }, deletedAt: null, status: { $nin: ['CANCELLED','CLOSED'] } }).select('_id confirmedAt').lean();
      const eligible = new Set(confirmed.filter(o => o.confirmedAt).map(o => String(o._id)));
      blocked = blocked.filter(id => !eligible.has(String(id)));
    }
    const ON_FLOOR = ['RELEASED', 'IN_PROGRESS', 'PARTIAL', 'COMPLETED', 'CLOSED'];
    const BUILT_OR_BUILDING = ['IN_PRODUCTION', 'COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];
    const started = { $or: [{ status: { $in: ON_FLOOR } }, { productionStage: { $in: BUILT_OR_BUILDING } }] };
    /* $nin also matches a work order with no sales order at all, which is what we want. */
    const handedOver = blocked.length ? { $or: [{ salesOrder: { $nin: blocked } }, started] } : null;
    const withDesign = blocked.length
      ? { salesOrder: { $in: blocked }, status: { $nin: ON_FLOOR }, productionStage: { $nin: BUILT_OR_BUILDING } }
      : { _id: null };
    // Opt-in preview for confirmed orders. Keep the legacy queue and release policy intact.
    const pending = new Set(blocked.map(String));
    let gate = waiting ? withDesign : handedOver;
    if (!waiting && blocked.length && req.query.includeDesign === '1') {
      const confirmed = await mongoose.model('SalesOrder').find({
        _id: { $in: blocked }, confirmedAt: { $ne: null }, deletedAt: null,
        status: { $nin: ['CANCELLED', 'CLOSED'] },
      }).select('_id').lean();
      gate = { $or: [handedOver, { salesOrder: { $in: confirmed.map(o => o._id) } }] };
    }
    const and = (...parts) => { const xs = parts.filter(Boolean); return xs.length ? { $and: [base, ...xs] } : base; };

    /*
     * The counts come from the database, over every work order this person may see. They used to be
     * worked out in JavaScript over a find() capped at 600, so a plant past that cap silently lost
     * rows AND showed wrong totals on the floor tabs, with nothing to say so.
     */
    const [countPairs, waitingOnDesign] = await Promise.all([
      Promise.all(floorsIMaySee.map((k) => WorkOrder.countDocuments(and(gate, condFor(k))).then((n) => [k, n]))),
      WorkOrder.countDocuments(and(withDesign, onFloors(floorsIMaySee))),
    ]);
    const counts = Object.fromEntries(countPairs);
    counts.ALL = floorsIMaySee.reduce((t, k) => t + (counts[k] || 0), 0);
    /* Work orders held on a floor this person was not given — reported rather than silently gone. */
    const offMyFloors = 0; // Never disclose the size of another floor's queue.
    const total = floor ? (counts[floor] || 0) : counts.ALL;

    const wos = await WorkOrder.find(and(gate, onFloors(floor ? [floor] : floorsIMaySee)))
      .select('salesOrderLine number item quantity producedQty scrapQty status productionStage materialStatus priority plannedStart plannedEnd requiredBy salesOrder salesOrderNumber customer actualStart sentToInspectionAt')
      .populate('item', 'sku name plant category subCategory specSheet').populate('customer', 'name')
      .sort({ priority: -1, requiredBy: 1, createdAt: -1, _id: 1 }).skip(from).limit(take).lean();

    const soIds = [...new Set(wos.map((w) => String(w.salesOrder || '')).filter(Boolean))];
    const lcs = new Map((soIds.length ? await OrderLifecycle.find({ salesOrder: { $in: soIds } }).select('salesOrder productionHandover').lean() : []).map((l) => [String(l.salesOrder), l]));
    const confirmedOrders = new Map((soIds.length ? await mongoose.model('SalesOrder').find({ _id: { $in: soIds }, confirmedAt: { $ne: null }, deletedAt: null, status: { $nin: ['CANCELLED','CLOSED'] } }).select('lines._id lines.panel.title lines.description').lean() : []).map(o=>[String(o._id), o.lines || []]));
    const rows = wos.map((w) => {
      const f = shopfloorOf(w.item,nationalPlant);
      return {
        _id: w._id, number: w.number, item: w.item ? { _id: w.item._id, sku: w.item.sku, name: w.item.name } : null, shopfloor: f.key, shopfloorLabel: f.label,
        salesOrder: w.salesOrder || null, salesOrderNumber: w.salesOrderNumber || null, customer: w.customer?.name || null,
        quantity: w.quantity, producedQty: w.producedQty || 0, scrapQty: w.scrapQty || 0, status: w.status, productionStage: w.productionStage, materialStatus: w.materialStatus,
        priority: w.priority, plannedStart: w.plannedStart || null, plannedEnd: w.plannedEnd || null, requiredBy: w.requiredBy || null, actualStart: w.actualStart || null, sentToQualityAt: w.sentToInspectionAt || null,
        handedOverAt: w.salesOrder ? lcs.get(String(w.salesOrder))?.productionHandover?.at || null : null,
        planningAvailable: !waiting && confirmedOrders.has(String(w.salesOrder)) && Boolean(lcs.get(String(w.salesOrder))?.productionHandover?.at || policy.parallelDesignActive || !policy.managementApprovalBeforeRelease),
        withDesign: pending.has(String(w.salesOrder)) && !ON_FLOOR.includes(w.status) && !BUILT_OR_BUILDING.includes(w.productionStage),
        productWarning: ['HT_PANEL','LT_PANEL'].includes(f.key) ? panelWarning(confirmedOrders.get(String(w.salesOrder))?.find(l => String(l._id) === String(w.salesOrderLine)), w.item) : null,
      };
    });
    send(res, rows, { counts, floors: mine, floorScopeMode: mine===null?'ALL':mine.length?'ASSIGNED':'UNASSIGNED', shopfloors: visibleFloors.filter(f => !mine || mine.includes(f.key)).map(({ key, label }) => ({ key, label })), waitingOnDesign, offMyFloors, parallelDesignActive: policy.parallelDesignActive, parallelDesignUntil: policy.parallelDesignUntil, view: waiting ? 'waiting' : 'floor', count: rows.length, total, page: { limit: take, skip: from } });
  }));
}

/** A person kept to some shop floors cannot open another floor's work order by its address. */
async function floorGuard(req, res, next) {
  try {
    const { floorsFor, shopfloorOf, shopfloorPlantIds } = await import('../../services/shopfloors.js');
    const mine = floorsFor(req.user);
    if (!mine || !mongoose.isValidObjectId(req.params.id)) return next();
    const wo = await mongoose.model('WorkOrder').findById(req.params.id).select('item').populate('item', 'plant category subCategory specSheet').lean();
    if (!wo) return next(notFound('Work order not found.'));
    if (mine.includes(shopfloorOf(wo.item,await shopfloorPlantIds()).key)) return next();
    return res.status(403).json({ data: null, meta: null, error: { code: 'FORBIDDEN', message: 'This work order is on another shop floor. Ask an administrator to add that floor to your access on Setup › Access.' } });
  } catch (err) { return next(err); }
}

/* ---------------------------------- Quality -------------------------------- */

export const qualityFlow = Router();
{
  const r = qualityFlow;
  const qualityRead = guard('quality.read', 'production.read', { label: 'Stage inspection read' });
  const qualityDesk = guard('quality.update', { label: 'Stage inspection' });
  const qualityApprover = guard('quality.approve', { label: 'Rework disposition' });
  const floor = guard('production.update', { label: 'Rework' });
  const rid = (req) => { if (!mongoose.isValidObjectId(req.params.rid)) throw notFound('Rework order not found.'); return req.params.rid; };
  /* Shares /api/quality (/api/dispatch) with the module router: authenticate per route, not for the whole prefix. */
  r.get('/stage-queue', authenticate, qualityRead, run(async (req, res) => send(res, await quality.stageQueue({ limit: Math.min(Number(req.query.limit) || 100, 300) }))));
  r.post('/stage-inspections', authenticate, qualityDesk, json, run(async (req, res) => {
    const out = await quality.openStageInspection({ workOrderId: req.body?.workOrderId, operationSeq: req.body?.operationSeq, actor: req.user });
    res.status(out.created ? 201 : 200);
    send(res, { _id: out.inspection._id, number: out.inspection.number, created: out.created, alreadyPassed: Boolean(out.alreadyPassed) });
  }));
  r.get('/rework', authenticate, qualityRead, run(async (req, res) => {
    const rows = await quality.reworkList({ status: req.query.status || 'OPEN', search: req.query.search, limit: req.query.limit });
    send(res, rows, { count: rows.length });
  }));
  r.get('/rework/:rid', authenticate, qualityRead, run(async (req, res) => {
    const rw = await mongoose.model('ReworkOrder').findById(rid(req)).populate('item', 'sku name').lean();
    if (!rw) throw notFound('Rework order not found.');
    send(res, rw);
  }));
  r.post('/rework/:rid/start', authenticate, floor, json, run(async (req, res) => send(res, await quality.startRework({ id: rid(req), actor: req.user }))));
  r.post('/rework/:rid/complete', authenticate, floor, json, run(async (req, res) => send(res, await quality.completeRework({ id: rid(req), actionTaken: req.body?.actionTaken, rootCause: req.body?.rootCause, actor: req.user }))));
  r.post('/rework/:rid/cancel', authenticate, qualityApprover, json, run(async (req, res) => send(res, await quality.cancelRework({ id: rid(req), reason: req.body?.reason, disposition: req.body?.disposition, actor: req.user }))));
}

/* --------------------------------- Dispatch -------------------------------- */

export const dispatchFlow = Router();
{
  const r = dispatchFlow;
  const dispatchRead = guard('dispatch.read', 'sales.read', 'gate.read', 'accounts.read', { label: 'Dispatch read' });
  const dispatchDesk = guard('dispatch.update', { label: 'Dispatch step' });
  const gateDesk = guard('gate.update', 'dispatch.update', { label: 'Gate-out' });
  const sid = (req) => { if (!mongoose.isValidObjectId(req.params.sid)) throw notFound('Shipment not found.'); return req.params.sid; };
  /* Shares /api/quality (/api/dispatch) with the module router: authenticate per route, not for the whole prefix. */
  r.post('/shipments/:sid/packing', authenticate, dispatchDesk, json, run(async (req, res) => send(res, await logistics.recordPacking({ shipmentId: sid(req), packages: req.body?.packages, note: req.body?.note, actor: req.user }))));
  r.get('/shipments/:sid/clearance', authenticate, dispatchRead, run(async (req, res) => send(res, await logistics.clearanceView(sid(req)))));
  r.post('/shipments/:sid/clearance', authenticate, dispatchDesk, json, run(async (req, res) => send(res, await logistics.clearShipment({ shipmentId: sid(req), checks: req.body?.checks, note: req.body?.note, actor: req.user }))));
  r.get('/gate/shipments', authenticate, guard('gate.read', 'dispatch.read', { label: 'Gate read' }), run(async (req, res) => {
    const rows = await logistics.gateQueue({ limit: req.query.limit });
    send(res, rows, { count: rows.length });
  }));
  r.post('/shipments/:sid/gate-out', authenticate, gateDesk, json, run(async (req, res) => send(res, await logistics.gateOut({ shipmentId: sid(req), vehicleNumber: req.body?.vehicleNumber, ewayBillNumber: req.body?.ewayBillNumber, ewayExemptReason: req.body?.ewayExemptReason, remarks: req.body?.remarks, actor: req.user }))));
}

/* --------------------------------- Accounts -------------------------------- */

export const receivablesFlow = Router();
{
  const r = receivablesFlow;
  const receivablesRead = guard('accounts.read', 'sales.read', { label: 'Receivables' });
  const followUpDesk = guard('accounts.update', 'sales.update', { label: 'Payment follow-up' });
  const reminderDesk = guard('accounts.update', { label: 'Payment reminder' });
  const iid = (req) => { if (!mongoose.isValidObjectId(req.params.iid)) throw notFound('Invoice not found.'); return req.params.iid; };
  r.use(authenticate);
  r.get('/', receivablesRead, run(async (req, res) => {
    const out = await finance.followUpQueue({ bucket: req.query.bucket, customer: req.query.customer, search: req.query.search, due: req.query.due, limit: req.query.limit });
    send(res, out.rows, { count: out.rows.length, totals: out.totals, buckets: out.buckets, outstanding: out.outstanding, dueToday: out.dueToday });
  }));
  r.get('/invoices/:iid', receivablesRead, run(async (req, res) => send(res, await finance.invoiceFollowUps(iid(req)))));
  r.post('/invoices/:iid/follow-ups', followUpDesk, json, run(async (req, res) => { res.status(201); send(res, await finance.recordFollowUp({ invoiceId: iid(req), body: req.body || {}, actor: req.user })); }));
  r.post('/invoices/:iid/reminder', reminderDesk, json, run(async (req, res) => { res.status(201); send(res, await finance.sendReminder({ invoiceId: iid(req), body: req.body || {}, actor: req.user })); }));
}

/* ---------------------------------- Sales: payment follow-up ---------------------------------- */

/**
 * /api/sales/payment-follow-ups — the receivables desk's invoices and follow-up log, arranged for
 * the salesperson who chases them (services/o2c/collections.js). Reading takes sales.read or
 * accounts.read; recording a follow-up takes sales.update or accounts.update, as on the desk.
 * Formal reminders stay on the Accounts route.
 *   GET  /                              the desk: tiles, customers to chase, invoices, promises  (?search, ?mine=true, ?limit, ?skip)
 *   GET  /customers/:cid                one customer: position, open invoices, history, money not applied
 *   POST /customers/:cid/follow-ups     one conversation against the invoices it covered
 *   GET  /invoices/:iid                 one invoice's follow-up history
 *   POST /invoices/:iid/follow-ups      a follow-up on one invoice
 */
export const collectionsFlow = Router();
{
  const r = collectionsFlow;
  const read = guard('sales.read', 'accounts.read', { label: 'Payment follow-up' });
  const write = guard('sales.update', 'accounts.update', { label: 'Payment follow-up' });
  const cid = (req) => { if (!mongoose.isValidObjectId(req.params.cid)) throw notFound('Customer not found.'); return req.params.cid; };
  const iid = (req) => { if (!mongoose.isValidObjectId(req.params.iid)) throw notFound('Invoice not found.'); return req.params.iid; };
  /*
   * sales.read is held across desks on purpose — the store and the floor read the orders they
   * work on. What customers owe, and what they said about paying, is not theirs to read: the desk
   * is for people who work in Sales (they raise or change sales documents, or approve them) and
   * for Accounts.
   */
  const desk = (req, res, next) => {
    const p = req.user?.permissionSet;
    if (['accounts.read', 'sales.create', 'sales.update', 'sales.approve'].some((k) => p?.has?.(k))) return next();
    return next(forbidden('Payment follow-up is for Sales and Accounts.'));
  };
  r.use(authenticate);
  r.use(desk);
  r.get('/', read, run(async (req, res) => {
    const out = await collections.salesCollections({ search: req.query.search, mine: req.query.mine, limit: req.query.limit, skip: req.query.skip, actor: req.user });
    /* The tiles and the customer list cover every invoice; `rows` is the page of the invoice view
       that was asked for, and rowCount says how many there are altogether. */
    send(res, { customers: out.customers, rows: out.rows, promises: out.promises },
      { summary: out.summary, buckets: out.buckets, totals: out.totals, rowCount: out.rowCount, page: out.page });
  }));
  r.get('/customers/:cid', read, run(async (req, res) => send(res, await collections.customerCollections({ customerId: cid(req), actor: req.user }))));
  r.post('/customers/:cid/follow-ups', write, json, run(async (req, res) => { res.status(201); send(res, await collections.recordConversation({ customerId: cid(req), body: req.body || {}, actor: req.user })); }));
  r.get('/invoices/:iid', read, run(async (req, res) => send(res, await finance.invoiceFollowUps(iid(req)))));
  r.post('/invoices/:iid/follow-ups', write, json, run(async (req, res) => { res.status(201); send(res, await finance.recordFollowUp({ invoiceId: iid(req), body: req.body || {}, actor: req.user })); }));
}

/** Mount every department's order work at its own path (before the module routers). */
export function installOrderFlow(app) {
  /* Order inquiries (pre-sales, with Design) and the design workbench — modules/orderInquiry. */
  installOrderInquiry(app);
  app.use('/api/sales/order-flow', salesFlow);
  app.use('/api/design/orders', designFlow);
  app.use('/api/production/handovers', productionFlow);
  app.use('/api/production/floor', productionFloor);
  app.get('/api/production/work-orders/:id', authenticate, floorGuard);
  /* "Steps completed" (round 113): every step of the work order, done / now / waiting, who and where.
     Read-only; the same floor rule as opening the work order. */
  app.get('/api/production/work-orders/:id/steps', authenticate, floorGuard,
    guard('production.read', 'design.read', 'inventory.read', 'quality.read', { label: 'Work order steps' }),
    run(async (req, res) => send(res, await (await import('../../services/woSteps.js')).workOrderSteps(req.params.id))));
  app.use('/api/quality', qualityFlow);
  app.use('/api/dispatch', dispatchFlow);
  app.use('/api/accounts/receivables', receivablesFlow);
  /* Before the Sales module's own router, which has no such path. */
  app.use('/api/sales/payment-follow-ups', collectionsFlow);
}

export default { installOrderFlow, salesFlow, designFlow, productionFlow, productionFloor, qualityFlow, dispatchFlow, receivablesFlow, collectionsFlow, seeOf };

