import mongoose from 'mongoose';
import {
  NationalOrderSop,
  PRODUCT_TRACKS,
  SS_GRADES,
  SS_FINISHES,
  SS_WELD_TYPES,
  CLEANROOM_CLASSES,
  HEPA_GRADES,
  NATIONAL_MANUFACTURING_FLOW,
  PRE_PRODUCTION_STEPS,
  PRODUCTION_STEPS,
  SUPERVISOR_DUTIES,
  buildDefaultPreSteps,
  buildDefaultProdSteps,
  computeSopMetrics,
} from '../../models/nationalOrderSop.js';
import { recordAudit } from '../../services/audit.js';
import { badRequest, notFound } from '../../utils/errors.js';
import { emitProjectHandoverAsync } from './automation.js';
import { text, number } from './policy.js';

const M = name => mongoose.model(name);
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;

function inferProductTrack(order) {
  const hay = (order?.lines || [])
    .map(l => `${l.item?.category || ''} ${l.item?.name || ''} ${l.description || ''}`)
    .join(' ')
    .toUpperCase();
  if (/CLEAN\s*ROOM|LAF|LAMINAR|PASS\s*BOX|AIR\s*SHOWER|BIOSAFETY|HEPA|MODULAR\s*PANEL/.test(hay)) return 'CLEAN_ROOM';
  if (/PANEL|MCC|PCC|VTPN|DB\b|BUS\s*BAR|CABLE\s*TRAY/.test(hay)) return 'MS_PANEL';
  if (/\bMS\b|MILD\s*STEEL|POWDER\s*COAT/.test(hay)) return 'MS_FURNITURE';
  return 'SS_FURNITURE';
}

function formatInr(n) {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(Number(n || 0));
}

async function loadNationalOrder(plant, salesOrderId) {
  if (!mongoose.isValidObjectId(String(salesOrderId))) throw badRequest('Invalid sales order.');
  const SalesOrder = M('SalesOrder');
  const order = await SalesOrder.findOne({ _id: salesOrderId, plant })
    .select('number customer customerPoNumber date promisedDate grandTotal subTotal status deliveryStatus billingStatus paymentTermDays lines.item lines.description lines.quantity lines.rate')
    .populate('customer', 'name code')
    .populate('lines.item', 'sku name category specSheet')
    .lean();
  if (!order) throw notFound('Sales order not found in National workspace.');
  return order;
}

async function ensureOrderSop(plant, order, actor = null) {
  let sop = await NationalOrderSop.findOne({ plant, salesOrder: order._id });
  if (!sop) {
    sop = await NationalOrderSop.create({
      plant,
      salesOrder: order._id,
      salesOrderNumber: order.number,
      customerName: order.customer?.name || '',
      productTrack: inferProductTrack(order),
      preSteps: buildDefaultPreSteps(),
      prodSteps: buildDefaultProdSteps(),
      createdBy: actor?._id,
      updatedBy: actor?._id,
    });
  }
  return sop;
}

function sendSopHandover({ plant, order, actor, type, kicker, title, body, facts = [], nextStep, toPermissions = [], toUsers = [], priority = 'NORMAL', linkPath }) {
  emitProjectHandoverAsync({
    plant,
    project: { _id: order._id, number: order.number, name: `${order.number} · ${order.customer?.name || 'Order'}`, clientName: order.customer?.name || '' },
    actor,
    type,
    kicker,
    title,
    body,
    facts: [
      ['Sales Order', order.number],
      ['Customer', order.customer?.name || '—'],
      ['Order Value', formatInr(order.grandTotal)],
      ...facts,
    ],
    nextStep,
    toPermissions,
    toUsers,
    priority,
    linkPath: linkPath || `/sop/release?order=${order._id}`,
    dedupeKey: `SOP:${order._id}:${type}:${Date.now()}`,
  });
}

/** Lists all active National Sales Orders with their live 16+12 SOP & Supervisor progress. */
export async function listNationalSops({ plant }) {
  const plantOid = new mongoose.Types.ObjectId(String(plant));
  const SalesOrder = mongoose.models.SalesOrder;
  const ProformaInvoice = mongoose.models.ProformaInvoice;
  const WorkOrder = mongoose.models.WorkOrder;

  const orders = SalesOrder
    ? await SalesOrder.find({ plant: plantOid, status: { $nin: ['CANCELLED', 'REJECTED'] } })
        .select('number customer customerPoNumber date promisedDate grandTotal status deliveryStatus billingStatus lines.item lines.description lines.quantity')
        .populate('customer', 'name code')
        .populate('lines.item', 'sku name category')
        .sort({ date: -1, _id: -1 })
        .limit(80)
        .lean()
    : [];

  const soIds = orders.map(o => o._id);
  const [sops, proformas, workOrders] = soIds.length
    ? await Promise.all([
        NationalOrderSop.find({ plant: plantOid, salesOrder: { $in: soIds } }).lean(),
        ProformaInvoice ? ProformaInvoice.find({ plant: plantOid, salesOrder: { $in: soIds }, status: { $ne: 'CANCELLED' } }).select('salesOrder number status grandTotal').lean() : [],
        WorkOrder ? WorkOrder.find({ plant: plantOid, salesOrder: { $in: soIds }, status: { $ne: 'CANCELLED' } }).select('salesOrder number status productionStage').lean() : [],
      ])
    : [[], [], []];

  const sopBySo = new Map(sops.map(s => [String(s.salesOrder), s]));
  const piBySo = new Map();
  for (const pi of proformas) {
    const k = String(pi.salesOrder);
    if (!piBySo.has(k)) piBySo.set(k, []);
    piBySo.get(k).push(pi);
  }
  const woBySo = new Map();
  for (const wo of workOrders) {
    const k = String(wo.salesOrder);
    if (!woBySo.has(k)) woBySo.set(k, []);
    woBySo.get(k).push(wo);
  }

  const rows = orders.map(o => {
    const key = String(o._id);
    const sop = sopBySo.get(key) || {
      productTrack: inferProductTrack(o),
      supervisorName: '',
      materialAvailability: 'UNCHECKED',
      preSteps: buildDefaultPreSteps(),
      prodSteps: buildDefaultProdSteps(),
      qcSignoffs: {},
      dispatchGate: {},
      sheetWastage: [],
      dailyReports: [],
    };
    const metrics = computeSopMetrics(sop);
    const pis = piBySo.get(key) || [];
    const wos = woBySo.get(key) || [];
    return {
      salesOrderId: key,
      number: o.number,
      customerName: o.customer?.name || 'Customer',
      customerPoNumber: o.customerPoNumber || '',
      date: o.date,
      promisedDate: o.promisedDate,
      grandTotal: Number(o.grandTotal || 0),
      orderStatus: o.status,
      deliveryStatus: o.deliveryStatus,
      billingStatus: o.billingStatus,
      productTrack: sop.productTrack,
      supervisorName: sop.supervisorName || '',
      materialAvailability: sop.materialAvailability || 'UNCHECKED',
      ssSpec: sop.ssSpec || {},
      cleanRoomSpec: sop.cleanRoomSpec || {},
      proformaCount: pis.length,
      latestProforma: pis[0]?.number || '',
      workOrderCount: wos.length,
      lineSummary: (o.lines || []).slice(0, 2).map(l => `${l.item?.name || l.description || 'Item'} × ${l.quantity}`).join(', '),
      metrics,
    };
  });

  const kpis = {
    totalOrders: rows.length,
    preProductionPending: rows.filter(r => r.metrics.prePct < 100).length,
    inFabrication: rows.filter(r => r.metrics.prodDone > 0 || r.metrics.prodActive > 0).length,
    overduePurchaseFollowUp: rows.filter(r => r.metrics.followUpOverdue).length,
    qcSignoffPending: rows.filter(r => !r.metrics.qcAllSigned).length,
    dispatchReady: rows.filter(r => r.metrics.dispatchReady).length,
  };

  return {
    kpis,
    rows,
    catalogs: {
      productTracks: PRODUCT_TRACKS,
      ssGrades: SS_GRADES,
      ssFinishes: SS_FINISHES,
      ssWeldTypes: SS_WELD_TYPES,
      cleanRoomClasses: CLEANROOM_CLASSES,
      hepaGrades: HEPA_GRADES,
      manufacturingFlow: NATIONAL_MANUFACTURING_FLOW,
      preSteps: PRE_PRODUCTION_STEPS,
      prodSteps: PRODUCTION_STEPS,
      supervisorDuties: SUPERVISOR_DUTIES,
    },
  };
}

/** Loads (or auto-initializes) the complete SOP & Supervisor tracker for one National Sales Order. */
export async function getOrderSop({ plant, salesOrderId, actor }) {
  const plantOid = new mongoose.Types.ObjectId(String(plant));
  const order = await loadNationalOrder(plantOid, salesOrderId);
  const sop = await ensureOrderSop(plantOid, order, actor);

  const ProformaInvoice = mongoose.models.ProformaInvoice;
  const WorkOrder = mongoose.models.WorkOrder;
  const Shipment = mongoose.models.Shipment;
  const SalesInvoice = mongoose.models.SalesInvoice;
  const UserPlantAccess = mongoose.models.UserPlantAccess;
  const User = mongoose.models.User;

  const [proformas, workOrders, shipments, invoices, plantUserIds] = await Promise.all([
    ProformaInvoice ? ProformaInvoice.find({ plant: plantOid, salesOrder: order._id, status: { $ne: 'CANCELLED' } }).select('number date grandTotal status').sort({ date: -1 }).lean() : [],
    WorkOrder ? WorkOrder.find({ plant: plantOid, salesOrder: order._id, status: { $ne: 'CANCELLED' } }).select('number status productionStage quantity producedQty').lean() : [],
    Shipment ? Shipment.find({ plant: plantOid, salesOrder: order._id, status: { $ne: 'CANCELLED' } }).select('number status dispatchedAt').lean() : [],
    SalesInvoice ? SalesInvoice.find({ plant: plantOid, salesOrder: order._id, status: { $ne: 'CANCELLED' } }).select('number status grandTotal amountPaid').lean() : [],
    UserPlantAccess ? UserPlantAccess.find({ $or: [{ plants: plantOid }, { allPlants: true }] }).distinct('user') : [],
  ]);

  const supervisors = User && plantUserIds.length
    ? await User.find({ _id: { $in: plantUserIds }, isActive: { $ne: false } }).select('name email roles').populate('roles', 'code name').sort({ name: 1 }).limit(80).lean()
    : [];

  const sopObj = sop.toObject();
  return {
    order,
    sop: sopObj,
    metrics: computeSopMetrics(sopObj),
    links: { proformas, workOrders, shipments, invoices },
    supervisors,
    catalogs: {
      productTracks: PRODUCT_TRACKS,
      ssGrades: SS_GRADES,
      ssFinishes: SS_FINISHES,
      ssWeldTypes: SS_WELD_TYPES,
      cleanRoomClasses: CLEANROOM_CLASSES,
      hepaGrades: HEPA_GRADES,
      manufacturingFlow: NATIONAL_MANUFACTURING_FLOW,
      preSteps: PRE_PRODUCTION_STEPS,
      prodSteps: PRODUCTION_STEPS,
      supervisorDuties: SUPERVISOR_DUTIES,
    },
  };
}

/** Updates SOP steps, supervisor assignment, material availability / 3-day Purchase SLA, 4-stakeholder QC, or dispatch clearance. */
export async function updateOrderSop({ plant, salesOrderId, body, actor }) {
  const plantOid = new mongoose.Types.ObjectId(String(plant));
  const order = await loadNationalOrder(plantOid, salesOrderId);
  const sop = await ensureOrderSop(plantOid, order, actor);
  const actorName = actor?.name || actor?.email || 'National User';

  const beforeMetrics = computeSopMetrics(sop.toObject());
  const prevPreDone = new Set((sop.preSteps || []).filter(s => s.done).map(s => s.code));
  const prevAvailability = sop.materialAvailability;

  if (body?.productTrack && PRODUCT_TRACKS.some(t => t.key === body.productTrack)) {
    sop.productTrack = body.productTrack;
  }
  if (body?.supervisor !== undefined) {
    if (!body.supervisor) {
      sop.supervisor = undefined;
      sop.supervisorName = text(body.supervisorName || '', 'Supervisor name', 140, false);
    } else if (mongoose.isValidObjectId(String(body.supervisor))) {
      const u = await M('User').findById(body.supervisor).select('name').lean();
      sop.supervisor = body.supervisor;
      sop.supervisorName = u?.name || text(body.supervisorName || '', 'Supervisor name', 140, false);
    }
  } else if (body?.supervisorName !== undefined) {
    sop.supervisorName = text(body.supervisorName || '', 'Supervisor name', 140, false);
  }

  if (body?.materialAvailability && ['UNCHECKED', 'AVAILABLE', 'SHORTAGE'].includes(body.materialAvailability)) {
    sop.materialAvailability = body.materialAvailability;
    if (body.materialAvailability === 'SHORTAGE' && !sop.indentRaisedAt) {
      sop.indentRaisedAt = new Date();
      sop.purchaseFollowUpDueAt = new Date(Date.now() + THREE_DAYS_MS);
    }
    if (body.materialAvailability === 'AVAILABLE') {
      sop.purchaseFollowUpCompletedAt = undefined;
    }
  }
  if (body?.purchaseFollowUpNote !== undefined) {
    sop.purchaseFollowUpNote = text(body.purchaseFollowUpNote || '', 'Purchase follow-up note', 500, false);
  }
  if (body?.markPurchaseFollowUpDone === true) {
    sop.purchaseFollowUpCompletedAt = new Date();
    const p16 = sop.preSteps.find(s => s.code === 'P16');
    if (p16 && !p16.done) {
      p16.done = true;
      p16.signedBy = actor?._id;
      p16.signedByName = actorName;
      p16.signedAt = new Date();
    }
  }

  // Update Pre-Production Step(s)
  if (body?.preStep && typeof body.preStep === 'object') {
    const { code, done, referenceNo, note } = body.preStep;
    const step = sop.preSteps.find(s => s.code === code);
    if (!step) throw badRequest('Unknown pre-production step.');
    step.done = Boolean(done);
    if (referenceNo !== undefined) step.referenceNo = text(referenceNo || '', 'Reference', 120, false);
    if (note !== undefined) step.note = text(note || '', 'Step note', 500, false);
    if (step.done) {
      step.signedBy = actor?._id;
      step.signedByName = actorName;
      step.signedAt = new Date();
    } else {
      step.signedBy = undefined;
      step.signedByName = '';
      step.signedAt = undefined;
    }
    if (code === 'P06' && step.done) sop.dispatchGate.advancePaymentVerified = true;
    if ((code === 'P13' || code === 'P14') && step.done) {
      sop.materialAvailability = 'SHORTAGE';
      if (!sop.indentRaisedAt) sop.indentRaisedAt = new Date();
      if (!sop.purchaseFollowUpDueAt) sop.purchaseFollowUpDueAt = new Date(Date.now() + THREE_DAYS_MS);
    }
    if (code === 'P16' && step.done) sop.purchaseFollowUpCompletedAt = new Date();
  }

  // Update Shopfloor Production Step(s)
  if (body?.prodStep && typeof body.prodStep === 'object') {
    const { code, status, note } = body.prodStep;
    const step = sop.prodSteps.find(s => s.code === code);
    if (!step) throw badRequest('Unknown production step.');
    if (!['PENDING', 'IN_PROGRESS', 'DONE'].includes(status)) throw badRequest('Invalid production step status.');
    step.status = status;
    if (note !== undefined) step.note = text(note || '', 'Production step note', 500, false);
    step.updatedBy = actor?._id;
    step.updatedByName = actorName;
    step.updatedAt = new Date();
  }

  // Update 4-Stakeholder QC Sign-Off
  if (body?.qcSignoff && typeof body.qcSignoff === 'object') {
    const { stakeholder, signed, signedByName, remarks } = body.qcSignoff;
    if (!['marketing', 'designer', 'customer', 'supervisor'].includes(stakeholder)) {
      throw badRequest('Choose marketing, designer, customer, or supervisor.');
    }
    const target = sop.qcSignoffs[stakeholder];
    target.signed = Boolean(signed);
    target.remarks = remarks !== undefined ? text(remarks || '', 'QC remarks', 400, false) : target.remarks;
    if (target.signed) {
      target.signedBy = actor?._id;
      target.signedByName = text(signedByName || actorName, 'Signatory name', 140);
      target.signedAt = new Date();
    } else {
      target.signedBy = undefined;
      target.signedByName = '';
      target.signedAt = undefined;
    }
    // Auto-sync shopfloor Step F09 when all 4 stakeholders have signed
    const f09 = sop.prodSteps.find(s => s.code === 'F09');
    if (f09) {
      const count = ['marketing', 'designer', 'customer', 'supervisor'].filter(k => sop.qcSignoffs[k]?.signed).length;
      f09.status = count === 4 ? 'DONE' : count > 0 ? 'IN_PROGRESS' : 'PENDING';
      f09.updatedBy = actor?._id;
      f09.updatedByName = actorName;
      f09.updatedAt = new Date();
    }
  }

  // Update SS Material Fabrication Engineering Spec & Checks
  if (body?.ssSpec && typeof body.ssSpec === 'object') {
    const s = body.ssSpec;
    if (!sop.ssSpec) sop.ssSpec = {};
    if (s.grade !== undefined) sop.ssSpec.grade = text(s.grade || '', 'SS material grade', 50, false);
    if (s.gaugeSwg !== undefined) sop.ssSpec.gaugeSwg = text(s.gaugeSwg || '', 'Sheet gauge / thickness', 60, false);
    if (s.finish !== undefined) sop.ssSpec.finish = text(s.finish || '', 'Surface finish', 90, false);
    if (s.weldType !== undefined) sop.ssSpec.weldType = text(s.weldType || '', 'Weld process', 80, false);
    if (s.surfaceRoughnessRa !== undefined) sop.ssSpec.surfaceRoughnessRa = text(s.surfaceRoughnessRa || '', 'Surface roughness Ra', 40, false);
    if (s.sheetNestingYieldPct !== undefined && String(s.sheetNestingYieldPct).trim() !== '') {
      const y = Number(s.sheetNestingYieldPct);
      if (Number.isFinite(y) && y >= 0 && y <= 100) sop.ssSpec.sheetNestingYieldPct = Number(y.toFixed(1));
    }
    if (s.passivationDone !== undefined) sop.ssSpec.passivationDone = Boolean(s.passivationDone);
    if (s.dimensionalCheckPassed !== undefined) sop.ssSpec.dimensionalCheckPassed = Boolean(s.dimensionalCheckPassed);
    if (s.inspectorNote !== undefined) sop.ssSpec.inspectorNote = text(s.inspectorNote || '', 'SS fabrication note', 400, false);
  }

  // Update Clean Room ISO/GMP Validation & FAT Specs
  if (body?.cleanRoomSpec && typeof body.cleanRoomSpec === 'object') {
    const c = body.cleanRoomSpec;
    if (!sop.cleanRoomSpec) sop.cleanRoomSpec = { validationPack: {} };
    if (!sop.cleanRoomSpec.validationPack) sop.cleanRoomSpec.validationPack = {};
    if (c.isoClass !== undefined) sop.cleanRoomSpec.isoClass = text(c.isoClass || '', 'ISO / GMP class', 80, false);
    if (c.hepaFilterGrade !== undefined) sop.cleanRoomSpec.hepaFilterGrade = text(c.hepaFilterGrade || '', 'HEPA filter grade', 90, false);
    if (c.hepaSerialNo !== undefined) sop.cleanRoomSpec.hepaSerialNo = text(c.hepaSerialNo || '', 'HEPA serial number', 80, false);
    if (c.airVelocityMs !== undefined) sop.cleanRoomSpec.airVelocityMs = text(c.airVelocityMs || '', 'Air velocity (m/s)', 40, false);
    if (c.dopPaoLeakPct !== undefined) sop.cleanRoomSpec.dopPaoLeakPct = text(c.dopPaoLeakPct || '', 'DOP / PAO leak %', 40, false);
    if (c.diffPressurePa !== undefined) sop.cleanRoomSpec.diffPressurePa = text(c.diffPressurePa || '', 'Differential pressure (Pa)', 40, false);
    if (c.noiseDb !== undefined) sop.cleanRoomSpec.noiseDb = text(c.noiseDb || '', 'Noise level (dB)', 40, false);
    if (c.luxLevel !== undefined) sop.cleanRoomSpec.luxLevel = text(c.luxLevel || '', 'Illumination (Lux)', 40, false);
    if (c.particleCountPassed !== undefined) sop.cleanRoomSpec.particleCountPassed = Boolean(c.particleCountPassed);
    if (c.validationPack && typeof c.validationPack === 'object') {
      for (const k of ['dq', 'iq', 'oq', 'pq', 'calibrationCerts']) {
        if (c.validationPack[k] !== undefined) sop.cleanRoomSpec.validationPack[k] = Boolean(c.validationPack[k]);
      }
    }
  }

  // Update Dispatch Gate & Packing List
  if (body?.dispatchGate && typeof body.dispatchGate === 'object') {
    const g = body.dispatchGate;
    if (g.advancePaymentVerified !== undefined) sop.dispatchGate.advancePaymentVerified = Boolean(g.advancePaymentVerified);
    if (g.againstPiPaymentVerified !== undefined) sop.dispatchGate.againstPiPaymentVerified = Boolean(g.againstPiPaymentVerified);
    if (g.packingListNo !== undefined) sop.dispatchGate.packingListNo = text(g.packingListNo || '', 'Packing list number', 100, false);
    if (g.packageCount !== undefined && String(g.packageCount).trim() !== '') {
      sop.dispatchGate.packageCount = Math.floor(number(g.packageCount, 'Package count', { zero: true, decimals: 0 }));
    }
    if (sop.dispatchGate.advancePaymentVerified && sop.dispatchGate.againstPiPaymentVerified) {
      sop.dispatchGate.dispatchClearedBy = actor?._id;
      sop.dispatchGate.dispatchClearedByName = actorName;
      sop.dispatchGate.dispatchClearedAt = new Date();
    }
  }

  sop.updatedBy = actor?._id;
  await sop.save();

  const afterObj = sop.toObject();
  const afterMetrics = computeSopMetrics(afterObj);

  await recordAudit({
    action: 'UPDATE',
    module: 'production',
    entityType: 'SalesOrder',
    entityId: order._id,
    entityNumber: order.number,
    actor,
    message: `Updated National SOP for ${order.number} (Pre ${afterMetrics.prePct}%, Prod ${afterMetrics.prodPct}%, QC ${afterMetrics.qcCount}/4${afterMetrics.dispatchReady ? ', DISPATCH READY' : ''})`,
  }).catch(() => {});

  // Automated cross-department handovers matching National's official SOP posters!
  const newlyDone = code => !prevPreDone.has(code) && afterObj.preSteps.some(s => s.code === code && s.done);
  if (newlyDone('P03')) {
    sendSopHandover({
      plant: plantOid, order, actor,
      type: 'SOP_MARKETING_SIGNED', kicker: 'Accounts PI Handover',
      title: `Marketing signed ${order.number} — Create PI & verify advance`,
      body: `Marketing completed sign-off on ${order.number} (${order.customer?.name || ''}). Accounts can now generate the Proforma Invoice (PI) and verify advance payment.`,
      nextStep: 'Open Stage 1 (Order Release & BOM) to record PI attachment and advance verification.',
      toPermissions: ['accounts.read'],
      linkPath: `/sop/release?order=${order._id}`,
    });
  } else if (newlyDone('P07')) {
    sendSopHandover({
      plant: plantOid, order, actor,
      type: 'SOP_ACCOUNTS_APPROVED', kicker: 'Plant Head Sign-Off',
      title: `Accounts verified advance on ${order.number} — Awaiting Plant Head sign`,
      body: `Advance payment and commercial terms are approved by Accounts on ${order.number}.`,
      nextStep: 'Management / Plant Head sign-off in Stage 1 unlocks BOM creation and Store check.',
      toPermissions: ['projects.approve', 'admin.read'],
      linkPath: `/sop/release?order=${order._id}`,
    });
  } else if (newlyDone('P08')) {
    sendSopHandover({
      plant: plantOid, order, actor,
      type: 'SOP_MANAGEMENT_APPROVED', kicker: 'Design & BOM Handover',
      title: `Management approved ${order.number} — Create BOM & Drawings`,
      body: `Plant Head approved ${order.number} for engineering and manufacturing.`,
      nextStep: 'Designer & Fabrication Head should finalize BOM and hand over to Stage 2 (Material & 3-Day SLA).',
      toPermissions: ['design.read', 'production.read'],
      linkPath: `/sop/release?order=${order._id}`,
    });
  } else if (newlyDone('P10')) {
    sendSopHandover({
      plant: plantOid, order, actor,
      type: 'SOP_BOM_RELEASED', kicker: 'Store Material Check Handover',
      title: `BOM signed off on ${order.number} — Check raw materials in Store`,
      body: `Stage 1 (Commercial, Advance & BOM) is complete for ${order.number}. Store can verify BOM stock availability now.`,
      nextStep: 'Open Stage 2 (Material & 3-Day SLA) to issue stock or trigger shortage Purchase SLA.',
      toPermissions: ['inventory.read', 'production.read'],
      linkPath: `/sop/materials?order=${order._id}`,
    });
  } else if (prevAvailability !== 'SHORTAGE' && afterObj.materialAvailability === 'SHORTAGE') {
    const dueStr = afterObj.purchaseFollowUpDueAt ? new Date(afterObj.purchaseFollowUpDueAt).toISOString().slice(0, 10) : '3 days';
    sendSopHandover({
      plant: plantOid, order, actor,
      type: 'SOP_MATERIAL_SHORTAGE', kicker: 'Purchase 3-Day Follow-Up SLA',
      title: `Material shortage raised on ${order.number} — Purchase 3-day follow-up due ${dueStr}`,
      body: `Store flagged material shortage on ${order.number}. Indent & Requisition triggered with a mandatory 3-day Purchase follow-up deadline (${dueStr}).`,
      facts: [['Follow-up Due Date', dueStr], ['Supervisor', afterObj.supervisorName || 'Assigned Supervisor']],
      nextStep: 'Purchase team must confirm vendor order / delivery within 3 days on Stage 2 (Material & 3-Day SLA).',
      toPermissions: ['purchase.read', 'inventory.read', 'production.read'],
      priority: 'HIGH',
      linkPath: `/sop/materials?order=${order._id}`,
    });
  } else if (!beforeMetrics.qcAllSigned && afterMetrics.qcAllSigned) {
    sendSopHandover({
      plant: plantOid, order, actor,
      type: 'SOP_QC_4WAY_COMPLETE', kicker: 'Final Payment Clearance',
      title: `4-Stakeholder QC passed on ${order.number} — Verify balance payment`,
      body: `Marketing, Designer, Customer, and Supervisor have all signed QC inspection on ${order.number}.`,
      nextStep: 'Accounts should confirm against-PI balance payment on Stage 4 to mark the order DISPATCH READY.',
      toPermissions: ['accounts.read', 'dispatch.read'],
      linkPath: `/sop/qc-dispatch?order=${order._id}`,
    });
  } else if (!beforeMetrics.dispatchReady && afterMetrics.dispatchReady) {
    sendSopHandover({
      plant: plantOid, order, actor,
      type: 'SOP_DISPATCH_READY', kicker: 'Dispatch Ready',
      title: `${order.number} is DISPATCH READY (Payments & 4-Way QC verified)`,
      body: `Advance payment, against-PI payment, 4-stakeholder QC, and Packing List (${afterObj.dispatchGate?.packingListNo || 'ready'}) are all verified for ${order.number}.`,
      facts: [['Packing List', afterObj.dispatchGate?.packingListNo || 'Prepared'], ['Packages', String(afterObj.dispatchGate?.packageCount || 0)]],
      nextStep: 'Open Stage 4 clearance or Dispatch Desk to schedule vehicle and raise delivery challan / tax invoice.',
      toPermissions: ['dispatch.read', 'sales.read'],
      priority: 'HIGH',
      linkPath: `/sop/qc-dispatch?order=${order._id}`,
    });
  }

  return { sop: afterObj, metrics: afterMetrics };
}

/** Logs Punching Step 04 sheet waste returned to Store with a Store receipt number. */
export async function addSheetWastageReceipt({ plant, salesOrderId, body, actor }) {
  const plantOid = new mongoose.Types.ObjectId(String(plant));
  const order = await loadNationalOrder(plantOid, salesOrderId);
  const sop = await ensureOrderSop(plantOid, order, actor);

  const entry = {
    material: text(body?.material, 'Sheet / material name', 180),
    sheetGrade: text(body?.sheetGrade || '', 'Sheet grade (e.g. SS 304 / MS)', 80, false),
    wasteQty: number(body?.wasteQty, 'Waste quantity', { zero: false, decimals: 3 }),
    uom: text(body?.uom || 'KG', 'Unit', 20).toUpperCase(),
    storeReceiptNo: text(body?.storeReceiptNo, 'Store receipt number', 100),
    returnedBy: actor?._id,
    returnedByName: actor?.name || actor?.email || 'Supervisor',
    returnedAt: new Date(),
    remarks: text(body?.remarks || '', 'Remarks', 400, false),
  };

  sop.sheetWastage.push(entry);
  sop.updatedBy = actor?._id;
  await sop.save();

  await recordAudit({
    action: 'CREATE',
    module: 'inventory',
    entityType: 'SalesOrder',
    entityId: order._id,
    entityNumber: order.number,
    actor,
    message: `Recorded punching sheet waste return (${entry.wasteQty} ${entry.uom} ${entry.material}, receipt ${entry.storeReceiptNo}) for ${order.number}`,
  }).catch(() => {});

  sendSopHandover({
    plant: plantOid, order, actor,
    type: 'SOP_WASTAGE_RETURN', kicker: 'Store Sheet Waste Receipt',
    title: `Punching sheet waste returned to Store: ${entry.wasteQty} ${entry.uom} (${order.number})`,
    body: `${entry.material}${entry.sheetGrade ? ' (' + entry.sheetGrade + ')' : ''} waste returned with Store Receipt ${entry.storeReceiptNo}.`,
    facts: [['Store Receipt No.', entry.storeReceiptNo], ['Waste Qty', `${entry.wasteQty} ${entry.uom}`]],
    nextStep: 'Store team verifies physical scrap / reusable offcut receipt in stock records.',
    toPermissions: ['inventory.read'],
    linkPath: `/sop/fabrication?order=${order._id}`,
  });

  const obj = sop.toObject();
  return { sop: obj, metrics: computeSopMetrics(obj) };
}

/** Logs a Supervisor Daily Production Report (DPR) with Safety PPE checks (gloves, helmet, safety shoes). */
export async function addDailyProductionReport({ plant, salesOrderId, body, actor }) {
  const plantOid = new mongoose.Types.ObjectId(String(plant));
  const order = await loadNationalOrder(plantOid, salesOrderId);
  const sop = await ensureOrderSop(plantOid, order, actor);

  const report = {
    date: text(body?.date || new Date().toISOString().slice(0, 10), 'Report date', 20),
    supervisorName: text(body?.supervisorName || sop.supervisorName || actor?.name || 'Supervisor', 'Supervisor name', 140),
    assignedTeam: text(body?.assignedTeam || '', 'Assigned workers / team', 300, false),
    stageSummary: text(body?.stageSummary, 'Daily production progress', 1000),
    materialUsed: text(body?.materialUsed || '', 'Material usage', 500, false),
    wastageRecorded: text(body?.wastageRecorded || '', 'Wastage recorded', 400, false),
    correctiveAction: text(body?.correctiveAction || '', 'Quality / corrective action', 500, false),
    safetyChecks: {
      gloves: body?.safetyChecks?.gloves !== false,
      helmet: body?.safetyChecks?.helmet !== false,
      shoes: body?.safetyChecks?.shoes !== false,
      safePractices: body?.safetyChecks?.safePractices !== false,
    },
    createdBy: actor?._id,
    createdByName: actor?.name || actor?.email || 'Supervisor',
    createdAt: new Date(),
  };

  sop.dailyReports.unshift(report);
  if (sop.dailyReports.length > 120) sop.dailyReports = sop.dailyReports.slice(0, 120);
  sop.updatedBy = actor?._id;
  await sop.save();

  await recordAudit({
    action: 'CREATE',
    module: 'production',
    entityType: 'SalesOrder',
    entityId: order._id,
    entityNumber: order.number,
    actor,
    message: `Logged Supervisor Daily Production Report (${report.date}) for ${order.number}`,
  }).catch(() => {});

  const obj = sop.toObject();
  return { sop: obj, metrics: computeSopMetrics(obj) };
}
