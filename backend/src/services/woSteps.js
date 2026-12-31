import mongoose from 'mongoose';
import { notFound } from '../utils/errors.js';
import { shopfloorOf } from './shopfloors.js';

/**
 * "Steps completed" for one work order (round 113): every step from the order reaching Production
 * to dispatch, each marked done / now / waiting / not needed, with when, by whom, which desk owns
 * it, and where it is done. Read-only — built from what the work order already records (its stage
 * history, its engineering, release, material, quality, FG and accounts dates), so it cannot
 * disagree with the work order and changes nothing about how a step is done or who may do it.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

const STAGES = ['ORDER_RECEIVED', 'ENGINEERING', 'READY_FOR_PRODUCTION', 'MATERIAL_CHECK', 'MATERIAL_SHORTAGE', 'MATERIAL_READY',
  'IN_PRODUCTION', 'COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'];
const idx = (s) => STAGES.indexOf(s);

export async function workOrderSteps(id) {
  if (!mongoose.isValidObjectId(String(id))) throw notFound('Work order not found.');
  const wo = await M('WorkOrder').findById(id)
    .select('number item quantity producedQty status productionStage materialStatus salesOrder salesOrderNumber orderPackage packageRef bom pendingBom components designApprovalRequired designRevision designRevisionNo pendingDesignRevision designUpdateAvailable bomAttachedAt bomAttachedBy designAttachedAt designAttachedBy releasedToProductionAt releasedToProductionBy movedToProductionAt movedToProductionBy materialCheckedAt materialCheckedBy materialRequests releasedAt releasedBy actualStart actualEnd sentToInspectionAt qcApprovedAt qcApprovedBy releasedToFgQty lastFgReleaseAt lastFgReleaseBy sentToAccountsAt invoiceNumber invoicedAt dispatchedQty stageHistory createdAt createdBy')
    .populate('item', 'sku name category subCategory specSheet').lean();
  if (!wo) throw notFound('Work order not found.');

  const [lc, mrs] = await Promise.all([
    wo.salesOrder && M('OrderLifecycle') ? M('OrderLifecycle').findOne({ salesOrder: wo.salesOrder }).select('enforced productionHandover').lean() : null,
    (wo.materialRequests || []).length ? M('MaterialRequest').find({ _id: { $in: wo.materialRequests } }).select('number status').lean() : [],
  ]);
  const hist = wo.stageHistory || [];
  const firstTo = (stage) => hist.find((h) => h.to === stage) || null;
  const userIds = [wo.bomAttachedBy, wo.designAttachedBy, wo.releasedToProductionBy, wo.movedToProductionBy, wo.materialCheckedBy, wo.releasedBy,
    wo.qcApprovedBy, wo.lastFgReleaseBy, wo.createdBy, ...hist.map((h) => h.by)].filter((x) => mongoose.isValidObjectId(S(x)));
  const users = new Map((userIds.length ? await M('User').find({ _id: { $in: [...new Set(userIds.map(S))] } }).select('name').lean() : []).map((u) => [S(u._id), u.name]));
  const who = (x) => (x ? users.get(S(x)) || null : null);

  const stage = wo.productionStage || 'ORDER_RECEIVED';
  const at = idx(stage);
  const past = (s) => at >= idx(s);
  const woPage = `/production/work-orders/${wo._id}`;
  const engPage = `/workflow/work-orders/${wo._id}`;
  const comps = wo.components || [];
  const owed = comps.filter((c) => r3(Number(c.requiredQty || 0) - Number(c.issuedQty || 0) + Number(c.returnedQty || 0)) > 0).length;
  const issuedAny = comps.some((c) => Number(c.issuedQty || 0) > 0);
  const qty = Number(wo.quantity || 0);
  const floor = shopfloorOf(wo.item);

  const steps = [];
  const add = (s) => steps.push({ state: 'waiting', at: null, by: null, detail: null, action: null, ...s });

  /* 1 — the order reaches Production (Design's hand-over), when the order workflow gates it. */
  if (wo.salesOrder && lc?.enforced) {
    add({ key: 'handover', label: 'Order handed to Production', owner: 'Design',
      state: lc.productionHandover?.at || past('READY_FOR_PRODUCTION') ? 'done' : 'waiting',
      at: lc.productionHandover?.at || null, by: lc.productionHandover?.byName || null,
      detail: lc.productionHandover?.at ? null : 'Design freezes the drawings and BOM and hands the order over.',
      action: { label: 'Open the sales order', to: `/sales/orders/${S(wo.salesOrder)}` } });
  }
  /* 2 — the BOM. */
  const bomDone = Boolean(wo.bom && comps.length);
  add({ key: 'bom', label: 'BOM attached', owner: 'Production planning',
    state: bomDone ? 'done' : wo.pendingBom ? 'approval' : 'waiting',
    at: wo.bomAttachedAt || null, by: who(wo.bomAttachedBy),
    detail: bomDone ? `${comps.length} components` : wo.pendingBom ? 'A BOM is attached and waiting for approval (production manager / design head).' : 'Attach the BOM from the order package or the library, or upload it.',
    action: { label: bomDone ? 'View the order package' : 'Attach the BOM', to: bomDone && wo.orderPackage ? `/engineering/packages/order/${S(wo.salesOrder)}?pkg=${S(wo.orderPackage)}` : engPage } });
  /* 3 — the drawing. */
  const designNeeded = wo.designApprovalRequired !== false;
  add({ key: 'drawing', label: 'Approved drawing attached', owner: 'Design / Production planning',
    state: !designNeeded ? 'skipped' : wo.designRevision ? 'done' : wo.pendingDesignRevision ? 'approval' : 'waiting',
    at: wo.designAttachedAt || null, by: who(wo.designAttachedBy),
    detail: !designNeeded ? 'Not required for this work order.' : wo.designRevision ? `Rev ${wo.designRevisionNo || ''}${wo.designUpdateAvailable ? ` — Rev ${wo.designUpdateAvailable} is approved and waiting to be adopted` : ''}`.trim()
      : wo.pendingDesignRevision ? 'A drawing is attached and waiting for Design approval.' : 'Attach the approved drawing (or upload it for approval).',
    action: { label: wo.designRevision ? 'Open the engineering' : 'Attach the drawing', to: engPage } });
  /* 4 — engineering released to production (BOM + drawing approved). */
  add({ key: 'release-production', label: 'Released to production', owner: 'Production planning',
    state: wo.releasedToProductionAt || past('READY_FOR_PRODUCTION') ? 'done' : 'waiting',
    at: wo.releasedToProductionAt || firstTo('READY_FOR_PRODUCTION')?.at || null, by: who(wo.releasedToProductionBy) || who(firstTo('READY_FOR_PRODUCTION')?.by),
    detail: 'BOM and drawing approved — “Release to production” on the work order.', action: { label: 'Release to production', to: woPage } });
  /* 5 — the BOM goes to the store. */
  add({ key: 'move', label: 'Moved to production — BOM sent to the store', owner: 'Production planning',
    state: wo.movedToProductionAt || past('MATERIAL_CHECK') ? 'done' : 'waiting',
    at: wo.movedToProductionAt || firstTo('MATERIAL_CHECK')?.at || null, by: who(wo.movedToProductionBy),
    detail: '“Move to production” sends the BOM to the store for a material check.', action: { label: 'Move to production', to: engPage } });
  /* 6 — the store checks the material. */
  add({ key: 'material-check', label: 'Material checked by the store', owner: 'Store',
    state: wo.materialCheckedAt ? 'done' : 'waiting', at: wo.materialCheckedAt || null, by: who(wo.materialCheckedBy),
    detail: wo.materialCheckedAt ? `Result: ${String(wo.materialStatus || '').toLowerCase().replace(/_/g, ' ') || '—'}` : 'The store checks the BOM against stock.',
    action: { label: 'Store check', to: `${engPage}/material` } });
  /* 7 — a shortage bought in (only when there was one). */
  if (mrs.length || wo.materialStatus === 'SHORTAGE') {
    const open = mrs.filter((m) => !['CLOSED', 'FULFILLED', 'CANCELLED', 'REJECTED'].includes(m.status));
    const covered = ['AVAILABLE', 'ISSUED'].includes(wo.materialStatus) || (mrs.length > 0 && !open.length);
    add({ key: 'purchase', label: 'Shortage bought in', owner: 'Purchase / Store',
      state: covered ? 'done' : 'waiting',
      detail: mrs.length ? mrs.map((m) => `${m.number} ${String(m.status).toLowerCase().replace(/_/g, ' ')}`).join(' · ') : 'A requisition for the short material is due.',
      action: mrs.length ? { label: `Open ${mrs[0].number}`, to: `/workflow/requisitions/${S(mrs[0]._id)}` } : { label: 'Store check', to: `${engPage}/material` } });
  }
  /* 8 — released to the shop floor (stock reserved) — on this floor. */
  const onFloor = ['RELEASED', 'IN_PROGRESS', 'PARTIAL', 'COMPLETED', 'CLOSED'].includes(wo.status);
  add({ key: 'release-floor', label: `Released to the shop floor — ${floor.label}`, owner: 'Production manager',
    state: onFloor ? 'done' : 'waiting', at: wo.releasedAt || null, by: who(wo.releasedBy),
    detail: onFloor ? `On the ${floor.label} floor's work-order list.` : wo.status === 'DRAFT' ? 'Submit the work order for approval, then release it.' : wo.status === 'APPROVED' ? '“Release” on the work order reserves the stock and puts it on the floor.' : `Work order is ${String(wo.status).toLowerCase().replace(/_/g, ' ')}.`,
    action: { label: 'Open the work order', to: woPage } });
  /* 9 — material issued. */
  add({ key: 'issue', label: 'Material issued to the floor', owner: 'Store',
    state: (comps.length && !owed) || (!comps.length && past('IN_PRODUCTION')) ? 'done' : issuedAny ? 'partial' : 'waiting',
    detail: comps.length ? `${comps.length - owed} of ${comps.length} lines issued in full` : 'No BOM yet.',
    action: { label: 'Store issue', to: `${engPage}/material` } });
  /* 10 — production starts. */
  add({ key: 'start', label: 'Production started', owner: 'Production floor',
    state: wo.actualStart || past('IN_PRODUCTION') ? 'done' : 'waiting', at: wo.actualStart || firstTo('IN_PRODUCTION')?.at || null, by: who(firstTo('IN_PRODUCTION')?.by),
    detail: 'Starts once the store has issued material.', action: { label: 'Start production', to: woPage } });
  /* 11 — built. */
  add({ key: 'built', label: 'Production complete', owner: 'Production floor',
    state: past('COMPLETED') ? 'done' : Number(wo.producedQty || 0) > 0 ? 'partial' : 'waiting',
    at: wo.actualEnd || firstTo('COMPLETED')?.at || null, by: who(firstTo('COMPLETED')?.by),
    detail: `${Number(wo.producedQty || 0)} of ${qty} built`, action: { label: 'Record output', to: woPage } });
  /* 12 — quality. */
  add({ key: 'to-quality', label: 'Sent to quality', owner: 'Production floor',
    state: wo.sentToInspectionAt || past('INSPECTION') ? 'done' : 'waiting', at: wo.sentToInspectionAt || firstTo('INSPECTION')?.at || null, by: who(firstTo('INSPECTION')?.by),
    action: { label: 'Send to quality', to: woPage } });
  add({ key: 'quality', label: 'Quality passed', owner: 'Quality',
    state: wo.qcApprovedAt || past('QC_PASSED') ? 'done' : 'waiting', at: wo.qcApprovedAt || firstTo('QC_PASSED')?.at || null, by: who(wo.qcApprovedBy),
    detail: 'Final inspection recorded and approved.', action: { label: 'Quality approval', to: woPage } });
  /* 13 — finished goods. */
  const fg = Number(wo.releasedToFgQty || 0);
  add({ key: 'fg', label: 'Received into finished goods', owner: 'Store / Quality',
    state: qty && fg >= qty ? 'done' : fg > 0 ? 'partial' : 'waiting', at: wo.lastFgReleaseAt || null, by: who(wo.lastFgReleaseBy),
    detail: `${fg} of ${qty} in finished goods`, action: { label: 'Open the work order', to: woPage } });
  add({ key: 'accounts', label: 'Sent to accounts', owner: 'Quality / Production',
    state: wo.sentToAccountsAt || past('INVOICING') ? 'done' : 'waiting', at: wo.sentToAccountsAt || firstTo('INVOICING')?.at || null, by: who(firstTo('INVOICING')?.by),
    detail: wo.invoiceNumber ? `Invoice ${wo.invoiceNumber}` : null, action: { label: 'Send to accounts', to: woPage } });
  /* 14 — out of the plant. */
  add({ key: 'dispatch', label: 'Dispatched and closed', owner: 'Dispatch',
    state: wo.status === 'CLOSED' || past('CLOSED') ? 'done' : Number(wo.dispatchedQty || 0) > 0 ? 'partial' : 'waiting',
    at: firstTo('CLOSED')?.at || null, by: who(firstTo('CLOSED')?.by),
    detail: `${Number(wo.dispatchedQty || 0)} of ${qty} dispatched`, action: wo.salesOrder ? { label: 'Open the sales order', to: `/sales/orders/${S(wo.salesOrder)}` } : { label: 'Open the work order', to: woPage } });

  /* A later stage reached means the stage steps before it are behind it, whatever was or was not
     recorded (work orders from before a date was kept). Only the stage track counts: the floor
     release, the issue, the purchase and FG run alongside it and never mark anything done. */
  const TRACK = ['handover', 'bom', 'drawing', 'release-production', 'move', 'material-check', 'start', 'built', 'to-quality', 'quality', 'accounts', 'dispatch'];
  const DRIVERS = ['release-production', 'move', 'start', 'built', 'to-quality', 'quality', 'accounts', 'dispatch'];
  const lastDone = steps.reduce((m, s, i) => (DRIVERS.includes(s.key) && s.state === 'done' ? i : m), -1);
  steps.forEach((s, i) => { if (i < lastDone && TRACK.includes(s.key) && ['waiting', 'partial', 'approval'].includes(s.state)) s.state = 'done'; });
  /* "Do now" is on the stage track: a side step (purchase, floor release, issue, FG) left part-done
     behind a later stage is shown as it is, but is not what to do next. */
  const current = steps.find((s, i) => !['done', 'skipped'].includes(s.state) && (TRACK.includes(s.key) || i > lastDone)) || null;
  if (current) current.current = true;
  const counted = steps.filter((s) => s.state !== 'skipped');
  return {
    workOrder: { _id: wo._id, number: wo.number, status: wo.status, productionStage: stage, salesOrderNumber: wo.salesOrderNumber || null, packageRef: wo.packageRef || null },
    shopfloor: { key: floor.key, label: floor.label, named: floor.key !== 'OTHER' },
    summary: { done: counted.filter((s) => s.state === 'done').length, total: counted.length, current: current ? { key: current.key, label: current.label, owner: current.owner } : null },
    steps,
  };
}

export default { workOrderSteps };
