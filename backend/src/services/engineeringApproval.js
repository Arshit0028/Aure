import mongoose from 'mongoose';
import { submitDocument } from './documentFlow.js';
import { submitForApproval } from './approvalEngine.js';
import { recordAudit } from './audit.js';
import { announceAsync } from './notificationCentre.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/**
 * BOMs and drawings uploaded for a work order: tag, send for approval, attach
 * when approved.
 *
 *   upload on an accepted order / on the work order
 *     → the BOM (or design package + revision) is saved with the customer's
 *       name and code and the sales order, so the list says where it is used
 *     → it is submitted to the approval engine at once (the BOM / design
 *       revision approval policy decides who approves — admin and management)
 *     → the work order shows it as "sent for approval"
 *   approver approves (BOM screen, design screen or the Approvals inbox)
 *     → it attaches itself to every work order waiting for it
 *
 * Nothing about approval itself changes: the same engine, the same policies,
 * the same decision endpoints. This file only stops the upload ending as a
 * draft nobody was asked to look at, and closes the loop afterwards.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** The customer of a sales order as { customer, customerName, customerCode, salesOrder, salesOrderNumber }. */
export async function customerTag(salesOrderId) {
  if (!salesOrderId || !mongoose.isValidObjectId(S(salesOrderId))) return {};
  const so = await M('SalesOrder').findById(salesOrderId).select('number customer').lean();
  if (!so) return {};
  const cust = so.customer ? await M('Customer').findById(so.customer).select('name code').lean() : null;
  return {
    customer: cust?._id, customerName: cust?.name || undefined, customerCode: cust?.code || undefined,
    salesOrder: so._id, salesOrderNumber: so.number,
  };
}

async function estimate(bom) {
  const items = await M('Item').find({ _id: { $in: (bom.components || []).map((c) => c.item) } }).select('movingAverageCost standardCost').lean();
  const cost = new Map(items.map((i) => [S(i._id), i.movingAverageCost || i.standardCost || 0]));
  let material = 0;
  for (const c of bom.components || []) material = round2(material + (cost.get(S(c.item)) || 0) * (c.quantity || 0) * (1 + (c.scrapPct || 0) / 100));
  let operation = 0;
  for (const op of bom.operations || []) operation = round2(operation + (((op.setupMinutes || 0) + (op.runMinutesPerUnit || 0) * (bom.quantity || 1)) / 60) * (op.costPerHour || 0));
  return { material, operation };
}

/* -------------------------------------------------------------------------- *
 * BOM
 * -------------------------------------------------------------------------- */

/**
 * Tags the BOM with the order's customer, links it to the work order and sends
 * it for approval. An already-approved BOM attaches straight away.
 */
export async function sendBomForWorkOrder({ bomId, workOrderId, actor }) {
  const bom = await M('Bom').findById(bomId);
  if (!bom) throw notFound('BOM not found');
  const wo = await M('WorkOrder').findById(workOrderId).select('number salesOrder item pendingBom components').lean();
  if (!wo) throw notFound('Work order not found');
  if (S(bom.item) !== S(wo.item)) throw conflict('That BOM is for a different product than this work order.');

  const tag = await customerTag(wo.salesOrder);
  for (const [k, v] of Object.entries(tag)) if (v != null && bom[k] == null) bom[k] = v;
  if (!(bom.forWorkOrders || []).some((w) => S(w) === S(wo._id))) bom.forWorkOrders = [...(bom.forWorkOrders || []), wo._id];

  let approvalRequired = false;
  if (['DRAFT', 'REJECTED'].includes(bom.status)) {
    const est = await estimate(bom);
    bom.estimatedMaterialCost = est.material;
    bom.estimatedOperationCost = est.operation;
    await bom.save();
    const out = await submitDocument({ doc: bom, module: 'production', entityType: 'Bom', amountField: 'estimatedMaterialCost', user: actor });
    approvalRequired = out.required;
    announceAsync('Bom.submitted', out.doc, { actor });
  } else {
    await bom.save();
  }

  await M('WorkOrder').updateOne({ _id: wo._id }, { $set: { pendingBom: bom._id } });
  await recordAudit({
    action: 'SUBMIT', module: 'production', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor,
    message: `BOM ${bom.number || bom.code} v${bom.version}${tag.customerName ? ` (${tag.customerName}${tag.customerCode ? ` · ${tag.customerCode}` : ''})` : ''} ${approvalRequired ? 'sent for approval' : 'needs no approval'} — attaches when approved`,
  });

  if (bom.status === 'APPROVED') await afterBomApproved(bom._id, actor);
  return { bom: { _id: bom._id, number: bom.number, code: bom.code, version: bom.version, status: bom.status }, approvalRequired };
}

/**
 * A revision of the BOM attached to this work order: drafted from it (same
 * number, next version), tagged and linked to the work order, left as a draft
 * to edit. "Send for approval" then works as for any uploaded BOM.
 */
export async function reviseBomForWorkOrder({ workOrderId, changeReason, actor }) {
  const wo = await M('WorkOrder').findById(workOrderId).select('number bom pendingBom salesOrder components').lean();
  if (!wo) throw notFound('Work order not found');
  if (!wo.bom) throw conflict(`${wo.number} has no BOM attached yet — there is nothing to revise.`);
  if (wo.pendingBom) throw conflict(`${wo.number} already has a BOM revision in progress. Finish or send that one first.`);
  if ((wo.components || []).some((c) => Number(c.issuedQty || 0) > 0)) {
    throw conflict(`Material has already been issued against ${wo.number}. Use "Change for this order" on the BOM panel instead — a new version cannot replace a BOM that material was issued against.`);
  }
  const { createRevision } = await import('./bomRevision.js');
  /* The work order's own (possibly superseded) revision is the starting point here. */
  const revision = await createRevision({ bom: wo.bom, changeReason, actor, fromSuperseded: true });
  const source = await M('Bom').findById(wo.bom).select('customer customerName customerCode salesOrder salesOrderNumber').lean();
  const tag = source?.customerName ? source : await customerTag(wo.salesOrder);
  await M('Bom').updateOne({ _id: revision._id }, {
    $set: { customer: tag.customer, customerName: tag.customerName, customerCode: tag.customerCode, salesOrder: tag.salesOrder, salesOrderNumber: tag.salesOrderNumber },
    $addToSet: { forWorkOrders: wo._id },
  });
  await M('WorkOrder').updateOne({ _id: wo._id }, { $set: { pendingBom: revision._id } });
  await recordAudit({ action: 'CREATE', module: 'production', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor, message: `BOM revision v${revision.version} drafted — ${String(changeReason || '').trim()}` });
  return { _id: revision._id, number: revision.number, code: revision.code, version: revision.version, status: revision.status };
}

/** "Send for approval" on the work order, for a BOM that is still a draft or was rejected. */
export async function resendPendingBom({ workOrderId, actor }) {
  const wo = await M('WorkOrder').findById(workOrderId).select('pendingBom').lean();
  if (!wo) throw notFound('Work order not found');
  if (!wo.pendingBom) throw badRequest('No BOM is waiting on this work order. Upload one from the order first.');
  return sendBomForWorkOrder({ bomId: wo.pendingBom, workOrderId, actor });
}

/** Attaches an approved BOM to every work order waiting for it. Never throws: one bad work order must not undo an approval. */
export async function afterBomApproved(bomId, actor) {
  const bom = await M('Bom').findById(bomId).select('number code version status forWorkOrders').lean();
  if (!bom || bom.status !== 'APPROVED') return [];
  const ow = await import('./orderWorkflow.js');
  const wos = await M('WorkOrder').find({ $or: [{ pendingBom: bom._id }, { _id: { $in: bom.forWorkOrders || [] } }] }).select('_id number bom').lean();
  const attached = [];
  for (const wo of wos) {
    if (S(wo.bom) === S(bom._id)) { await M('WorkOrder').updateOne({ _id: wo._id }, { $unset: { pendingBom: 1 } }); continue; }
    try {
      await ow.attachEngineering({ workOrderId: wo._id, bomId: bom._id, actor });
      await M('WorkOrder').updateOne({ _id: wo._id }, { $unset: { pendingBom: 1 } });
      attached.push(wo.number);
      await recordAudit({ action: 'UPDATE', module: 'production', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor, message: `Approved BOM ${bom.number || bom.code} v${bom.version} attached automatically` });
    } catch (err) {
      console.warn(`[engineering] BOM ${bom.code} approved but not attached to ${wo.number}: ${err.message}`);
    }
  }
  return attached;
}

/* -------------------------------------------------------------------------- *
 * Drawings
 * -------------------------------------------------------------------------- */

/** Files uploaded to a work order → design package revision (customer-tagged) → sent for approval. */
export async function sendDesignForWorkOrder({ workOrderId, files, changeReason, actor }) {
  const wod = await import('./workOrderDesign.js');
  const { workOrder, package: pkg, revision } = await wod.attachDesign({ workOrder: workOrderId, files, changeReason, actor });

  const tag = await customerTag(workOrder.salesOrder);
  const pkgSet = {};
  if (tag.customer && !pkg.customer) pkgSet.customer = tag.customer;
  if (tag.customerName && !pkg.customerName) pkgSet.customerName = tag.customerName;
  if (tag.customerCode && !pkg.customerCode) pkgSet.customerCode = tag.customerCode;
  if (tag.salesOrderNumber && !pkg.salesOrderNumber) pkgSet.salesOrderNumber = tag.salesOrderNumber;
  if (Object.keys(pkgSet).length) await M('DesignPackage').updateOne({ _id: pkg._id }, { $set: pkgSet });

  let approvalRequired = false;
  const rev = await M('DesignRevision').findById(revision._id);
  if (['DRAFT', 'REJECTED', 'CHANGES_REQUESTED'].includes(rev.status)) {
    const { required, state } = await submitForApproval({
      module: 'design', entityType: 'DesignRevision', entityId: rev._id,
      entityNumber: `${pkg.code}/${rev.revisionNo}`, amount: 0, requester: actor,
      attachments: [...(rev.drawings || []), ...(rev.cadFiles || [])].map((f) => f?.file || f).filter(Boolean),
    });
    approvalRequired = required;
    rev.approval = { ...(rev.approval || {}), ...state };
    rev.status = required ? 'PENDING_APPROVAL' : 'APPROVED';
    if (!required) { rev.frozenAt = new Date(); rev.approval.approvedBy = actor?._id; rev.approval.approvedAt = new Date(); }
    await rev.save();
    await M('DesignPackage').updateOne({ _id: pkg._id }, { $set: { status: required ? 'IN_REVIEW' : 'APPROVED' } });
  }
  /* PENDING_APPROVAL already: the new files ride on the request that is open. */

  await M('WorkOrder').updateOne({ _id: workOrder._id }, { $set: { pendingDesignRevision: rev._id } });
  await recordAudit({
    action: 'SUBMIT', module: 'design', entityType: 'WorkOrder', entityId: workOrder._id, entityNumber: workOrder.number, actor,
    message: `Drawing ${pkg.code} ${rev.revisionNo}${tag.customerName ? ` (${tag.customerName}${tag.customerCode ? ` · ${tag.customerCode}` : ''})` : ''} ${approvalRequired ? 'sent for approval' : 'needs no approval'} — attaches when approved`,
  });

  if (rev.status === 'APPROVED') await afterDesignApproved(rev._id, actor);
  return { package: pkg.code, revision: rev.revisionNo, status: rev.status, approvalRequired };
}

const LIVE_STAGES = { $nin: ['COMPLETED', 'CLOSED', 'CANCELLED'] };

/**
 * An approved revision becomes the drawing of every live work order on its
 * design, and the package points at it. Safe to call more than once.
 *
 * Whichever screen approved it — Design packages, the Approvals inbox, or a
 * drawing sent from the work order — the result is the same. The inbox used to
 * clear only work orders that had asked for this revision, so a revision R02
 * raised on the design itself and approved from the inbox left its work orders
 * on R01 ("still showing Rev R01"), while the same approval from the Design
 * screen moved them. The revision it supersedes is marked SUPERSEDED here too.
 */
export async function afterDesignApproved(revisionId, actor) {
  const rev = await M('DesignRevision').findById(revisionId).select('package revisionNo status supersedes sequence').lean();
  if (!rev || rev.status !== 'APPROVED') return [];
  /* Only the newest approved revision governs: approving an older one late must not move work orders back. */
  const newer = await M('DesignRevision').exists({ package: rev.package, status: 'APPROVED', sequence: { $gt: rev.sequence ?? 0 } });
  if (newer) return [];
  await M('DesignPackage').updateOne({ _id: rev.package }, { $set: { status: 'APPROVED', currentRevision: rev._id } });
  if (rev.supersedes) await M('DesignRevision').updateOne({ _id: rev.supersedes, status: { $nin: ['SUPERSEDED'] } }, { $set: { status: 'SUPERSEDED', supersededBy: rev._id } });
  const siblings = (await M('DesignRevision').find({ package: rev.package }).select('_id').lean()).map((r) => r._id);
  const wos = await M('WorkOrder').find({
    $or: [{ pendingDesignRevision: rev._id }, { designPackage: rev.package }, { designRevision: { $in: siblings } }],
    productionStage: LIVE_STAGES,
  }).select('_id number designRevisionNo designApprovedRevisionNo').lean();
  const cleared = [];
  for (const wo of wos) {
    await M('WorkOrder').updateOne({ _id: wo._id }, {
      $set: {
        designPackage: rev.package, designRevision: rev._id, designRevisionNo: rev.revisionNo,
        designApprovedAt: new Date(), designApprovedBy: actor?._id, designApprovedRevisionNo: rev.revisionNo,
      },
      $unset: { pendingDesignRevision: 1 },
    });
    if (wo.designApprovedRevisionNo !== rev.revisionNo || wo.designRevisionNo !== rev.revisionNo) {
      cleared.push(wo.number);
      await recordAudit({ action: 'UPDATE', module: 'design', entityType: 'WorkOrder', entityId: wo._id, entityNumber: wo.number, actor, message: `Drawing ${wo.designRevisionNo ? `${wo.designRevisionNo} → ` : ''}${rev.revisionNo} (approved revision attached automatically)` });
    }
  }
  return cleared;
}

/**
 * Puts a work order on its design's newest approved revision — for work orders
 * left on an older one before afterDesignApproved covered every approval path.
 */
export async function adoptApprovedRevision({ workOrder, actor }) {
  const wo = await M('WorkOrder').findById(workOrder).select('number designPackage designRevision designRevisionNo productionStage').lean();
  if (!wo) throw Object.assign(new Error('Work order not found.'), { status: 404, statusCode: 404, expose: true });
  if (['COMPLETED', 'CLOSED', 'CANCELLED'].includes(wo.productionStage)) throw Object.assign(new Error(`${wo.number} is ${String(wo.productionStage).toLowerCase()} — its drawing no longer changes.`), { status: 409, statusCode: 409, expose: true });
  let pkgId = wo.designPackage;
  if (!pkgId && wo.designRevision) pkgId = (await M('DesignRevision').findById(wo.designRevision).select('package').lean())?.package;
  if (!pkgId) throw Object.assign(new Error(`${wo.number} has no design attached.`), { status: 409, statusCode: 409, expose: true });
  const latest = await M('DesignRevision').findOne({ package: pkgId, status: 'APPROVED' }).sort({ sequence: -1 }).select('_id revisionNo').lean();
  if (!latest) throw Object.assign(new Error('This design has no approved revision yet.'), { status: 409, statusCode: 409, expose: true });
  if (String(latest._id) === String(wo.designRevision)) return { workOrder: wo.number, revisionNo: latest.revisionNo, moved: false };
  await afterDesignApproved(latest._id, actor);
  return { workOrder: wo.number, from: wo.designRevisionNo, revisionNo: latest.revisionNo, moved: true };
}

/** One entry point for any approval decision, wherever it was taken. */
export async function afterApproval({ entityType, entityId, actor }) {
  try {
    if (entityType === 'Bom') return await afterBomApproved(entityId, actor);
    if (entityType === 'DesignRevision') return await afterDesignApproved(entityId, actor);
  } catch (err) {
    console.warn(`[engineering] follow-up after ${entityType} approval failed: ${err.message}`);
  }
  return [];
}

export default { customerTag, sendBomForWorkOrder, reviseBomForWorkOrder, resendPendingBom, afterBomApproved, sendDesignForWorkOrder, afterDesignApproved, adoptApprovedRevision, afterApproval };
