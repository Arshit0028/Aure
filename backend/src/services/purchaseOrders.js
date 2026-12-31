import { orderOrigin, validateOrderPlan } from '../modules/projects/boqRequisitions.js';
import { snapshot as termsSnapshot } from './termsLibrary.js';
import mongoose from 'mongoose';
import {choosePurchaseUnit} from './purchaseUnitPolicy.js';
import { withTransaction } from '../config/db.js';
import { recordAudit } from './audit.js';
import { nextNumber } from './numberSeries.js';
import { resolvePurchaseTax, splitTotals } from './purchaseTax.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { assertMapped } from './supplierItems.js';
import { withLock } from './locks.js';
import { requireNationalPlant } from './civilBoq.js';
import { derivePlant, homePlant, solePlant } from '../tenancy/plantScope.js';

/**
 * Purchase orders — consolidated, traceable, taxed from the Item Master.
 *
 * One PO can buy for several accepted purchase requisitions. Each PO line is
 * one item; its `allocations` say how much of the line is for which
 * requisition line ("MR/0008 line 2 × 6, MR/0011 line 1 × 4"), so the same item
 * on three PRs becomes one line of 10 without losing where it came from.
 * A buyer may take part of a requisition line (partial allocation); the rest
 * stays open on the PR.
 *
 * A manual PO (no requisition) needs a reason and is marked manual.
 *
 * Integrity, all in one transaction:
 *   - every requisition is accepted (APPROVED) and the allocated quantity is
 *     still open on its line — claimed with a conditional update, so two buyers
 *     ordering the same line cannot both succeed;
 *   - tax comes from the Item Master (services/purchaseTax.js), GST split by
 *     supplier vs delivery state; overrides need purchase.approve and a reason;
 *   - a `requestKey` makes a double click return the same PO.
 *
 * Round 111: `dryRun` builds the same order — lines, units, tax, totals, terms — without saving it,
 * taking a number or claiming any quantity: the Review & Confirm screen shows it, the buyer corrects
 * it, and the confirmed version is created through the same checks. Supplier defaults are hints only. Payment terms stay
 * blank unless supplied on the order, each line keeps its requisition
 * line's unit, and requisition lines in different units are never added up on one line.
 */
const M = (n) => mongoose.models[n];
const S = (v) => String(v?._id ?? v ?? '');
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const oid = (v) => new mongoose.Types.ObjectId(S(v));

/** Accepted requisitions' open lines, for the "build a PO" screen. Grouped by item. */
export async function openRequisitionLines({ item, q } = {}) {
  const filter = { status: 'APPROVED', procurementStatus: { $ne: 'CLOSED' } };
  if (q) filter.number = { $regex: String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const mrs = await M('MaterialRequest').find(filter).select('number date requiredBy workOrderNumber priority lines warehouse').sort({ date: 1 }).limit(300).lean();
  const rows = [];
  for (const mr of mrs) {
    for (const l of mr.lines || []) {
      if (l.status === 'CANCELLED') continue;
      if (item && S(l.item) !== S(item)) continue;
      const open = r3(Number(l.quantity || 0) - Number(l.orderedQty || 0));
      if (!(open > 0)) continue;
      rows.push({
        materialRequest: mr._id, materialRequestNumber: mr.number, materialRequestLine: l._id,
        /* The line's own unit (round 111): the item's base unit is not always what was requisitioned. */
        uom: l.uom || null,
        item: l.item, description: l.description, quantity: l.quantity, orderedQty: l.orderedQty || 0, open,
        estimatedRate: l.estimatedRate || 0, requiredBy: l.requiredBy || mr.requiredBy, workOrderNumber: mr.workOrderNumber || null,
        priority: mr.priority, warehouse: mr.warehouse,
      });
    }
  }
  const items = await M('Item').find({ _id: { $in: [...new Set(rows.map((r) => S(r.item)))] } })
    .select('sku name uom hsnSac tax lastPurchaseRate movingAverageCost approvedSuppliers preferredSupplier')
    .populate('uom', 'code').populate('tax', 'code rate type').lean();
  const itemOf = new Map(items.map((i) => [S(i._id), i]));
  const uoms = await M('Uom').find({ _id: { $in: [...new Set(rows.map((r) => S(r.uom)).filter((x) => mongoose.isValidObjectId(x)))] } }).select('code').lean();
  const uomCode = new Map(uoms.map((u) => [S(u._id), u.code]));
  for (const r of rows) r.uomCode = r.uom ? uomCode.get(S(r.uom)) || null : null;
  const groups = new Map();
  for (const r of rows) {
    const i = itemOf.get(S(r.item));
    const g = groups.get(S(r.item)) || {
      item: { _id: r.item, sku: i?.sku, name: i?.name, uom: i?.uom?.code, hsnSac: i?.hsnSac || null },
      taxRate: i?.tax ? (i.tax.type === 'NONE' ? 0 : i.tax.rate) : null,
      lastPurchaseRate: i?.lastPurchaseRate || 0,
      approvedSuppliers: (i?.approvedSuppliers || []).map((a) => S(a.supplier)),
      open: 0, lines: [],
    };
    g.open = r3(g.open + r.open);
    g.lines.push(r);
    groups.set(S(r.item), g);
  }
  return [...groups.values()].sort((a, b) => String(a.item.sku).localeCompare(String(b.item.sku)));
}

/**
 * Creates a PO. lines: [{
 *   item, rate, discountPct?, description?, taxOverride?: { rate, reason },
 *   allocations?: [{ materialRequest, materialRequestLine, quantity }],   // from PRs
 *   quantity?                                                            // manual line
 * }]
 */
// Second argument is internal only: HTTP routes pass the first body argument.
// A comparison carries the terms copied at its authenticated award, even if
// a setup template is subsequently edited or retired.
export async function createPurchaseOrder(args = {}, options = {}) {
  /* The same request (requestKey) saved twice at once — a double click, a retry — makes one PO:
     the second waits, then finds the first. The key check alone ran outside any lock. */
  if (!args.requestKey) return createPurchaseOrderUnlocked(args, options);
  return withLock(`po:create:${String(args.requestKey).slice(0, 80)}`, () => createPurchaseOrderUnlocked(args, options), {
    busyMessage: 'This purchase order is already being saved — wait a moment and reload.',
  });
}

export async function orderTerms(service, template, version) {
  if (template != null && (typeof template !== 'string' || !mongoose.isObjectIdOrHexString(template))) {
    throw badRequest('Choose a valid terms template.');
  }
  const terms = await termsSnapshot(service ? 'SERVICE_PURCHASE_ORDER' : 'PURCHASE_ORDER', template);
  if (version !== undefined && version !== (terms?.version ?? 0)) {
    throw conflict('Terms changed in Setup. Reopen the order review and check the latest clauses.');
  }
  return terms;
}

function requireProjectAccess(actor) {
  const has = permission => actor?.permissionSet?.has(permission);
  if (!has('*') && (!has('projects.read') || !['projects.update','projects.create','projects.approve','projects.post','projects.export','admin.read'].some(has)))
    throw Object.assign(new Error('Operational National project access is required.'), { status:403, statusCode:403, expose:true });
}

async function createPurchaseOrderUnlocked({ supplier, lines = [], manualReason, expectedDate, warehouse, plant, remarks, paymentTermDays, paymentTerms, deliveryTerms, termsTemplate, termsVersion, freight = 0,
  supplierQuotation, rfq, requestKey, actor, session: outer, poType = 'MATERIAL', salesOrder, workOrder, nationalProject, projectPoint, dryRun = false }, { comparisonTerms, comparisonAward = false, includedScope = [] } = {}) {
  const national= nationalProject ? await requireNationalPlant() : null;
  if (national) requireProjectAccess(actor);
  if(projectPoint&&!nationalProject)throw badRequest('Choose the National project before its BOQ point.');
  if(national&&plant&&S(plant)!==S(national._id))throw conflict('Project purchase order must belong to National.');
  if(national&&(salesOrder||workOrder))throw badRequest('A project PO must use the project link, not a separate SO/WO cost target.');
  if(national&&Array.isArray(lines)&&lines.some(l=>(l.allocations||[]).length))throw badRequest('Project purchases use manual PO lines. Existing requisitions retain their original cost links.');
  if (requestKey && !dryRun) {
    const again = await M('PurchaseOrder').findOne({ requestKey: String(requestKey) }).lean();
    if (again?.nationalProject && again.materialRequest && !nationalProject) {
      const scope = await requireNationalPlant();
      requireProjectAccess(actor);
      const allocations = rows => rows.flatMap(l => (l.allocations || []).map(a =>
        [S(a.materialRequest), S(a.materialRequestLine), S(l.item), Number(a.quantity)].join('/'))).sort().join('|');
      if (S(again.plant) !== S(scope._id) || S(again.createdBy) !== S(actor?._id) || S(again.supplier) !== S(supplier)
          || !Array.isArray(lines) || lines.some(l => !l.allocations?.length) || allocations(again.lines) !== allocations(lines))
        throw conflict('This request was already used for another purchase order.');
      return again;
    }
    if (again) {if(S(again.nationalProject)!==S(nationalProject)||S(again.projectPoint)!==S(projectPoint)||(national&&S(again.plant)!==S(national._id)))throw conflict('This request was already used for another purchase order.');return again;}
  }
  if (!mongoose.isValidObjectId(S(supplier))) throw badRequest('Choose the supplier.');
  await (await import('./supplierRegistration.js')).assertRegistered([supplier]);
  const sup = await M('Supplier').findById(supplier).select('code name gstin stateCode paymentTermDays paymentTerms isActive').lean();
  if (!sup) throw notFound('Supplier not found.');
  if (sup.isActive === false) throw conflict(`${sup.name} is inactive.`);
  if (!Array.isArray(lines) || !lines.length) throw badRequest('Add at least one line.');

  // Only the internal award service supplies this option. Never infer it from a
  // user-supplied request key, lot heading or PO body.
  const separateQuotes = comparisonAward && poType === 'MATERIAL' &&
    lines.every(line => !line.allocations?.length);
  const seen = new Set();
  for (const l of lines) {
    if (!mongoose.isValidObjectId(S(l.item))) throw badRequest('Every line needs an item from the Item Master.');
    if (!separateQuotes && seen.has(S(l.item))) throw badRequest('An item appears on two lines — put it on one line; its requisitions stay listed as allocations.');
    seen.add(S(l.item));
  }
  /* Every line, requisition or manual: only items approved for (mapped to) this supplier. */
  await assertMapped(lines.map((l) => ({ item: l.item, supplier: sup._id })));
  const service = String(poType || 'MATERIAL').toUpperCase() === 'SERVICE';
  if (!['MATERIAL', 'SERVICE'].includes(String(poType || 'MATERIAL').toUpperCase())) throw badRequest('A purchase order is MATERIAL or SERVICE.');
  const serviceFor = service ? await serviceTarget({ salesOrder, workOrder }) : {};
  const hasAllocations = lines.some((l) => (l.allocations || []).length > 0);
  if (service) await assertServiceLines(lines, { allowProjectBoq: hasAllocations });
  const anyManual = lines.some((l) => !(l.allocations || []).length);
  if (anyManual && String(manualReason || '').trim().length < 5 && !dryRun) {
    throw badRequest('A line without a purchase requisition makes this a manual PO — give the reason (at least 5 characters).');
  }
  /* Keep zero distinct from blank. Supplier credit defaults are for accounting. */
  const givenDays = paymentTermDays !== undefined && paymentTermDays !== null && String(paymentTermDays).trim() !== '';
  const days = givenDays ? Number(paymentTermDays) : undefined;
  if (givenDays && (!Number.isInteger(days) || days < 0 || days > 365)) throw badRequest('Payment terms (days) must be a whole number from 0 to 365.');
  const termsText = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const payText = paymentTerms !== undefined ? termsText(paymentTerms) : '';
  const deliveryText = deliveryTerms !== undefined ? termsText(deliveryTerms) : '';
  const freightAmt = Number(freight || 0);
  if (!Number.isFinite(freightAmt) || freightAmt < 0) throw badRequest('Freight must be zero or more.');
  /* A manual line is in the item's own unit (round 111): it used to carry none at all. */
  const itemIds=lines.map(l=>oid(l.item));
  const materials=await M('Item').find({_id:{$in:itemIds}}).select('uom catalogueNo').lean();
  const unitOf=new Map(materials.map(i=>[S(i._id),i.uom||null]));
  const catOf=new Map(materials.map(i=>[S(i._id),i.catalogueNo]));

  const run = async (session) => {
    const mrIds = [...new Set(lines.flatMap((l) => (l.allocations || []).map((a) => S(a.materialRequest))))];
    const mrs = mrIds.length ? await M('MaterialRequest').find({ _id: { $in: mrIds.map(oid) } }).session(session).lean() : [];
    const mrOf = new Map(mrs.map((m) => [S(m._id), m]));

    const origin = orderOrigin(mrs, lines);
    if (service && hasAllocations && !origin) {
      throw badRequest('A service PO is raised by hand, like a manual PO — it does not take requisition lines.');
    }
    const purchasePlant = origin ? await requireNationalPlant() : national;
    if (origin) {
      requireProjectAccess(actor);
      if (salesOrder || workOrder || (plant && S(plant) !== S(purchasePlant._id))
          || mrs.some(m => S(m.plant) !== S(purchasePlant._id)))
        throw conflict('BOQ requisitions must stay with the original National project and plant.');
    }
    let projectLink={};
    if (purchasePlant) {
      const projectId = origin?.project || nationalProject;
      const pointId = origin?.point || projectPoint;
      if(!mongoose.isValidObjectId(projectId)||pointId&&!mongoose.isValidObjectId(pointId))throw badRequest('Invalid National project or BOQ point.');
      const project=await M('NationalProject').findOne({_id:projectId,plant:purchasePlant._id}).select(origin ? 'plant number status points' : 'number status points._id points.code').session(session).lean();
      if(!project)throw notFound('Project not found in the working plant.');
      if(project.status==='CLOSED')throw conflict('Closed project cannot receive a new purchase order.');
      const point=pointId&&project.points.find(p=>S(p._id)===S(pointId));
      if(pointId&&!point)throw badRequest('Choose a BOQ point belonging to this project.');
      if (origin) await validateOrderPlan(project, origin, session);
      const owned=await M('Item').countDocuments({_id:{$in:itemIds},plant:purchasePlant._id,isActive:{$ne:false},type:service?'SERVICE':{$in:['RAW','CONSUMABLE','SPARE','FG','WIP','ASSET']}}).session(session);
      if(owned!==itemIds.length)throw badRequest('Every project purchase item must belong to the National catalogue and match the material/service PO type.');
      if(warehouse&&(!mongoose.isValidObjectId(warehouse)||!await M('Warehouse').exists({_id:warehouse,plant:purchasePlant._id,isActive:{$ne:false}}).session(session)))throw badRequest('Choose a National warehouse.');
      projectLink={nationalProject:project._id,projectNumber:project.number,...(point?{projectPoint:point._id,projectPointCode:point.code}:{})};
      // Serialize creation with project closure/revision. No cost or stock is posted here.
      if(!dryRun){const changed=await M('NationalProject').updateOne({_id:project._id,plant:purchasePlant._id,status:{$ne:'CLOSED'}},{$inc:{version:1}},{session});if(changed.modifiedCount!==1)throw conflict('Project changed. Refresh and retry.');}
    }
    const built = lines.map((l) => {
      const allocations = (l.allocations || []).filter((a) => Number(a.quantity) > 0).map((a) => {
        const mr = mrOf.get(S(a.materialRequest));
        if (!mr) throw notFound('A requisition on this PO no longer exists.');
        if (mr.status !== 'APPROVED') throw conflict(`${mr.number} is ${String(mr.status).toLowerCase().replace(/_/g, ' ')} — only an accepted requisition can be ordered.`);
        const ml = (mr.lines || []).find((x) => S(x._id) === S(a.materialRequestLine));
        if (!ml || ml.status === 'CANCELLED') throw badRequest(`A line of ${mr.number} is not open.`);
        if (S(ml.item) !== S(l.item)) throw badRequest(`${mr.number}: that requisition line is for a different item.`);
        const open = r3(Number(ml.quantity || 0) - Number(ml.orderedQty || 0));
        if (!(open > 0)) throw conflict(`${mr.number}: nothing left open on that line — it has already been ordered.`, { code: 'OVER_ORDER' });
        const qty = r3(a.quantity);
        const overQty = qty > open + 1e-9 ? r3(qty - open) : 0;
        return { materialRequest: mr._id, materialRequestNumber: mr.number, materialRequestLine: ml._id, quantity: qty, releasedQty: 0,
          ...(origin ? { projectPoint: ml.projectPoint, projectPointCode: ml.projectPointCode } : {}),
          _ml: ml, _mr: mr, _open: open, _overQty: overQty };
      });
      const quantity = allocations.length ? r3(allocations.reduce((t, a) => t + a.quantity, 0)) : r3(l.quantity);
      if (!(quantity > 0)) throw badRequest('Every line needs a quantity above zero.');
      const rate = Number(l.rate);
      if (!(rate > 0) && !dryRun) throw badRequest('Every line needs a rate above zero.');
      /* One PO line, one unit: requisition lines of the same item in different units are not added up. */
      const selectedUnit=choosePurchaseUnit(unitOf.get(S(l.item)),allocations.map(a=>a._ml.uom));
      if(!selectedUnit.ok)throw badRequest((l.description||allocations[0]?._ml?.description||'Material')+': '+selectedUnit.reason,{code:'UOM_MISMATCH'});
      if(!mongoose.isValidObjectId(selectedUnit.unit))throw badRequest('A valid unit is required for each PO line.',{code:'UOM_REQUIRED'});
      return {
        catalogueNo: (comparisonAward && l.catalogueNo) || catOf.get(S(l.item)),
        item: l.item, description: l.description || allocations[0]?._ml?.description, ...(l.lotHeading ? { lotHeading: String(l.lotHeading).trim().slice(0, 160) } : {}), quantity, rate: rate > 0 ? rate : 0,
        discountPct: Math.min(100, Math.max(0, Number(l.discountPct || 0))), taxOverride: l.taxOverride,
        uom:selectedUnit.unit, requiredBy: allocations[0]?._ml?.requiredBy || allocations[0]?._mr?.requiredBy,
        warehouse: warehouse || allocations[0]?._mr?.warehouse,
        materialRequestLine: allocations.length === 1 ? allocations[0].materialRequestLine : undefined,
        allocations,
      };
    });

    const unitIds=[...new Set(built.map(l=>String(l.uom)))];
    const units=await M('Uom').find({_id:{$in:unitIds}}).select('code').session(session).lean();
    if(units.length!==unitIds.length||units.some(u=>!String(u.code||'').trim()))throw badRequest('One or more PO units are missing from the Unit Master. Correct the unit before creating the order.',{code:'UOM_REQUIRED'});
    const whId=warehouse||built.find(b=>b.warehouse)?.warehouse;
    const firstMr = mrs[0];
    /*
     * Which plant takes delivery — decided once, before the GST split and before the record is
     * written, so the two cannot disagree.
     *
     * The order works this out for itself when it saves: from what it points at, then the buyer's
     * own plant, then the only plant there is. The GST split ran before that and asked nothing, so
     * an order with no store (the one a comparison sheet raises) was refused the moment a second
     * plant had a document profile — for a missing GSTIN that both plants had (round 70).
     */
    const deliveringPlant = purchasePlant?._id || plant || (await derivePlant('PurchaseOrder', {
      warehouse: whId,
      materialRequest: firstMr?._id,
      workOrder: (mrs.length === 1 ? firstMr.workOrder : undefined) || serviceFor.workOrder,
      salesOrder: (mrs.length === 1 ? firstMr.salesOrder : undefined) || serviceFor.salesOrder,
      job: serviceFor.job,
    })) || (await homePlant()) || (await solePlant()) || undefined;
    const tax = await resolvePurchaseTax({ lines: built, supplier: sup, plant: deliveringPlant, warehouse: whId, actor, freight: freightAmt });
    // Freeze material and service terms alike, including the absence of a default.
    const terms = comparisonTerms !== undefined ? comparisonTerms : await orderTerms(service, termsTemplate, termsVersion);
    const doc = {
      /* A preview takes no number: nothing is saved. */
      number: dryRun ? null : await nextNumber('PurchaseOrder', {plant:deliveringPlant}),
      supplier: sup._id, supplierQuotation, rfq, ...projectLink,
      ...(separateQuotes && includedScope.length ? { includedScope } : {}),
      materialRequest: firstMr?._id, materialRequests: mrs.map((m) => m._id),
      manual: !mrs.length, manualReason: anyManual ? String(manualReason || '').trim().slice(0, 300) : undefined,
      workOrder: mrs.length === 1 ? firstMr.workOrder : undefined, salesOrder: mrs.length === 1 ? firstMr.salesOrder : undefined,
      date: new Date(), expectedDate: expectedDate ? new Date(expectedDate) : firstMr?.requiredBy, warehouse: whId,
      ...(deliveringPlant ? { plant: deliveringPlant } : {}),
      paymentTermDays: days,
      ...(payText ? { paymentTerms: payText } : {}),
      ...(deliveryText ? { deliveryTerms: deliveryText } : {}),
      lines: tax.lines.map(({ taxOverride, ...l }) => ({ ...l, allocations: (l.allocations || []).map(({ _ml, _mr, _open, _overQty, ...a }) => a) })), // eslint-disable-line no-unused-vars
      subTotal: tax.subTotal, discountTotal: tax.discountTotal, taxTotal: tax.taxTotal, roundOff: tax.roundOff, grandTotal: tax.grandTotal, freight: freightAmt,
      supplyType: tax.supplyType, supplierStateCode: tax.supplierStateCode, deliveryStateCode: tax.deliveryStateCode,
      cgstTotal: tax.cgstTotal, sgstTotal: tax.sgstTotal, igstTotal: tax.igstTotal,
      status: 'DRAFT', requestKey: requestKey ? String(requestKey).slice(0, 80) : undefined,
      remarks: remarks || (service ? `Service PO — ${String(manualReason || '').trim()}` : mrs.length ? `Against ${mrs.map((m) => m.number).join(', ')}` : `Manual PO — ${String(manualReason || '').trim()}`),
      createdBy: actor?._id,
      ...(terms ? { terms: terms.clauses.map((c, i) => ({ heading: c.heading, body: c.text, sortOrder: i + 1 })), termsTitle: terms.title, termsTemplate: terms.template, termsVersion: terms.version } : { termsVersion: 0 }),
      ...(service ? {
        poType: 'SERVICE', manual: true,
        salesOrder: serviceFor.salesOrder || undefined, workOrder: serviceFor.workOrder || undefined, job: serviceFor.job || undefined,
      } : {}),
    };
    if (dryRun) return previewOf(doc, built, sup, { manualReasonNeeded: anyManual && String(manualReason || '').trim().length < 5 });
    const [po] = await M('PurchaseOrder').create([doc], { session });

    /* Claim each allocation on its requisition line: atomic optimistic guard prevents concurrent
       double-ordering while allowing the purchaser to increase PO quantity above the PR open qty. */
    const increasedAllocations = [];
    for (const b of built) {
      for (const a of b.allocations) {
        const seenOrdered = r3(Number(a._ml.orderedQty || 0));
        const maxBefore = a.quantity > a._open + 1e-9
          ? seenOrdered
          : r3(Number(a._ml.quantity || 0) - a.quantity);
        const res = await M('MaterialRequest').updateOne(
          { _id: a.materialRequest, status: 'APPROVED' },
          { $inc: { 'lines.$[l].orderedQty': a.quantity } },
          { session, arrayFilters: [{ 'l._id': a.materialRequestLine, 'l.status': { $ne: 'CANCELLED' }, 'l.orderedQty': { $lte: maxBefore + 1e-9 } }] },
        );
        if (res.modifiedCount !== 1) throw conflict(`${a.materialRequestNumber} was ordered by someone else a moment ago — reload.`, { code: 'OVER_ORDER' });
        if (a._overQty > 0) {
          increasedAllocations.push(`${a.materialRequestNumber} (${b.description || 'item'}: requested open ${a._open} → ordered ${a.quantity}, +${a._overQty})`);
        }
      }
    }
    for (const mrId of mrIds) await refreshRequisition(mrId, { addPo: po._id, session });
    for (const m of mrs) if (m.workOrder) await M('WorkOrder').updateOne({ _id: m.workOrder }, { $addToSet: { materialRequests: m._id } }, { session });

    const overrides = tax.lines.filter((l) => l.taxSource === 'OVERRIDE');
    await recordAudit({
      action: 'CREATE', module: 'purchase', entityType: 'PurchaseOrder', entityId: po._id, entityNumber: po.number, actor,
      message: `${service ? `Service PO (${doc.manualReason})${serviceFor.label ? ` for ${serviceFor.label}` : ''}${terms ? `, terms ${terms.code} v${terms.version}` : ', no Service PO terms set up'}` : po.manual ? `Manual PO (${doc.manualReason})` : `Against ${mrs.map((m) => m.number).join(', ')}`} — ${po.lines.length} line(s), ${tax.supplyType === 'INTRA' ? 'CGST+SGST' : tax.supplyType === 'INTER' ? 'IGST' : 'GST'} ${tax.taxTotal}, total ${tax.grandTotal}`
        + (increasedAllocations.length ? `. Qty increased above PR: ${increasedAllocations.join('; ')}` : '')
        + (overrides.length ? `. Tax overridden: ${overrides.map((o) => `${o.hsnSac || ''} ${o.itemTaxRate ?? '—'}% → ${o.taxRate}% (${o.taxOverrideReason})`).join('; ')}` : ''),
    }, session);
    return po.toObject();
  };
  if (dryRun) return run(outer || null);
  return outer ? run(outer) : withTransaction(run);
}

/**
 * What the Review & Confirm screen shows (round 111): the order as it would be created — supplier and
 * its terms, every line with item code, description, unit, quantity (with the requisition's open
 * quantity shown as reference; buyers may increase above requested), rate, discount, GST and amounts — plus the totals.
 */
async function previewOf(doc, built, sup, { manualReasonNeeded = false } = {}) {
  const itemIds = doc.lines.map((l) => oid(l.item));
  const uomIds = doc.lines.map((l) => S(l.uom)).filter((x) => mongoose.isValidObjectId(x));
  const [items, uoms, wh] = await Promise.all([
    M('Item').find({ _id: { $in: itemIds } }).select('sku name uom').populate('uom', 'code').lean(),
    M('Uom').find({ _id: { $in: uomIds } }).select('code').lean(),
    doc.warehouse ? M('Warehouse').findById(doc.warehouse).select('code name').lean() : null,
  ]);
  const itemOf = new Map(items.map((i) => [S(i._id), i]));
  const uomOf = new Map(uoms.map((u) => [S(u._id), u.code]));
  const lines = doc.lines.map((l, i) => {
    const it = itemOf.get(S(l.item)) || {};
    const b = built[i] || {};
    const requestedOpen = (b.allocations || []).length
      ? r3(b.allocations.reduce((t, a) => t + Math.max(0, r3(Number(a._ml.quantity || 0) - Number(a._ml.orderedQty || 0))), 0))
      : null;
    return {
      item: l.item, sku: it.sku || null, name: it.name || null, description: l.description || it.name || null, lotHeading: l.lotHeading,
      uom: l.uom || null, uomCode: (l.uom && uomOf.get(S(l.uom))) || null,
      quantity: l.quantity, requestedOpen, maxQuantity: null, rate: l.rate, discountPct: l.discountPct,
      taxRate: l.taxRate, hsnSac: l.hsnSac || null, taxSource: l.taxSource, taxOverrideReason: l.taxOverrideReason || null,
      taxableValue: l.taxableValue, cgstAmount: l.cgstAmount, sgstAmount: l.sgstAmount, igstAmount: l.igstAmount, taxAmount: l.taxAmount, lineTotal: l.lineTotal,
      allocations: (l.allocations || []).map((a) => ({ materialRequest: a.materialRequest, materialRequestNumber: a.materialRequestNumber, materialRequestLine: a.materialRequestLine, projectPointCode: a.projectPointCode, quantity: a.quantity })),
    };
  });
  return {
    preview: true, poType: doc.poType || 'MATERIAL', termsTemplate: doc.termsTemplate, termsVersion: doc.termsVersion, nationalProject:doc.nationalProject,projectNumber:doc.projectNumber,projectPointCode:doc.projectPointCode,
    supplier: { _id: sup._id, code: sup.code, name: sup.name, gstin: sup.gstin || null, stateCode: sup.stateCode || null, paymentTerms: sup.paymentTerms || null, paymentTermDays: sup.paymentTermDays ?? null },
    warehouse: wh ? { _id: wh._id, code: wh.code, name: wh.name } : null,
    expectedDate: doc.expectedDate || null, paymentTermDays: doc.paymentTermDays, paymentTerms: doc.paymentTerms || '', deliveryTerms: doc.deliveryTerms || '',
    freight: doc.freight, remarks: doc.remarks, manual: doc.manual, manualReasonNeeded,
    supplyType: doc.supplyType, supplierStateCode: doc.supplierStateCode, deliveryStateCode: doc.deliveryStateCode,
    subTotal: doc.subTotal, discountTotal: doc.discountTotal, taxTotal: doc.taxTotal, cgstTotal: doc.cgstTotal, sgstTotal: doc.sgstTotal, igstTotal: doc.igstTotal, roundOff: doc.roundOff, grandTotal: doc.grandTotal,
    lines,
    warnings: lines.filter((l) => !(Number(l.rate) > 0)).map((l) => `${l.sku || l.description}: no rate yet — enter it before confirming.`),
  };
}

/* ------------------------------------------------------------------------ *
 * Service purchase orders
 * ------------------------------------------------------------------------ */

/** Service PO lines are Item Master items of type SERVICE (job work, installation, testing, transport …). */
export async function assertServiceLines(lines = [], { allowProjectBoq = false } = {}) {
  if (!allowProjectBoq && lines.some((l) => (l.allocations || []).length)) throw badRequest('A service PO is raised by hand, like a manual PO — it does not take requisition lines.');
  const items = await M('Item').find({ _id: { $in: lines.map((l) => oid(l.item)) } }).select('sku name type').lean();
  const bad = items.filter((i) => i.type !== 'SERVICE');
  if (bad.length) throw badRequest(`A service PO is for services only — ${bad.map((i) => `${i.sku} ${i.name} is ${String(i.type || 'not a service').toLowerCase()}`).join('; ')}. Raise goods on a material PO, or set the item type to Service in the Item Master.`, { code: 'NOT_SERVICE' });
}

/** The sales order / work order a service PO is for (optional); a work order brings its sales order. */
export async function serviceTarget({ salesOrder, workOrder } = {}) {
  const out = {};
  if (workOrder) {
    if (!mongoose.isValidObjectId(S(workOrder))) throw badRequest('Choose the work order from the list.');
    const wo = await M('WorkOrder').findById(workOrder).select('number status salesOrder job').lean();
    if (!wo) throw notFound('That work order does not exist.');
    if (wo.status === 'CANCELLED') throw conflict(`${wo.number} is cancelled.`);
    out.workOrder = wo._id; out.job = wo.job || undefined; out.label = wo.number;
    if (wo.salesOrder) out.salesOrder = wo.salesOrder;
  }
  if (salesOrder) {
    if (!mongoose.isValidObjectId(S(salesOrder))) throw badRequest('Choose the sales order from the list.');
    const so = await M('SalesOrder').findById(salesOrder).select('number status').lean();
    if (!so) throw notFound('That sales order does not exist.');
    if (['CANCELLED', 'REJECTED'].includes(so.status)) throw conflict(`${so.number} is ${so.status.toLowerCase()}.`);
    if (out.salesOrder && S(out.salesOrder) !== S(so._id)) throw badRequest(`That work order is for another sales order, not ${so.number}.`);
    out.salesOrder = so._id; out.label = out.label ? `${so.number} / ${out.label}` : so.number;
  }
  return out;
}

/**
 * Sales orders and work orders a service PO can be raised for (by number, customer or product),
 * so the buyer can link it without Sales or Production access. Open orders only.
 */
export async function serviceTargets({ q } = {}) {
  const text = String(q || '').trim().slice(0, 40);
  const rx = text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
  const [customers, items] = rx ? await Promise.all([
    M('Customer').find({ name: rx }).select('_id').limit(50).lean(),
    M('Item').find({ $or: [{ sku: rx }, { name: rx }] }).select('_id').limit(50).lean(),
  ]) : [[], []];
  const soFilter = { status: { $nin: ['CANCELLED', 'REJECTED', 'CLOSED'] } };
  if (rx) soFilter.$or = [{ number: rx }, { customer: { $in: customers.map((c) => c._id) } }];
  const sos = await M('SalesOrder').find(soFilter).select('number status customer date').populate('customer', 'name').sort({ _id: -1 }).limit(15).lean();
  const woFilter = { status: { $nin: ['CANCELLED', 'CLOSED'] } };
  if (rx) woFilter.$or = [{ number: rx }, { item: { $in: items.map((i) => i._id) } }, { salesOrder: { $in: sos.map((o) => o._id) } }];
  const wos = await M('WorkOrder').find(woFilter).select('number status item quantity salesOrder').populate('item', 'sku name').populate('salesOrder', 'number').sort({ _id: -1 }).limit(15).lean();
  return {
    salesOrders: sos.map((o) => ({ _id: o._id, number: o.number, status: o.status, customer: o.customer?.name || null, date: o.date })),
    workOrders: wos.map((w) => ({ _id: w._id, number: w.number, status: w.status, item: w.item ? { sku: w.item.sku, name: w.item.name } : null, quantity: w.quantity, salesOrder: w.salesOrder ? { _id: w.salesOrder._id, number: w.salesOrder.number } : null })),
  };
}

/** The default Service PO terms from Setup › Terms templates, or null when none is set up. */
export async function serviceTerms() {
  const { snapshot } = await import('./termsLibrary.js');
  return snapshot('SERVICE_PURCHASE_ORDER').catch(() => null);
}

/** Re-derives a requisition's line statuses and procurement status from its quantities. */
export async function refreshRequisition(mrId, { addPo, removePo, session } = {}) {
  const read = M('MaterialRequest').findById(mrId);
  const mr = await (session ? read.session(session) : read);
  if (!mr) return null;
  for (const l of mr.lines) {
    if (l.status === 'CANCELLED') continue;
    const o = Number(l.orderedQty || 0);
    l.status = o <= 0 ? 'OPEN' : o >= Number(l.quantity || 0) ? 'ORDERED' : 'PARTIAL';
  }
  if (addPo) mr.purchaseOrders = [...new Set([...(mr.purchaseOrders || []).map(String), S(addPo)])];
  if (removePo) mr.purchaseOrders = (mr.purchaseOrders || []).filter((x) => S(x) !== S(removePo));
  const active = mr.lines.filter((l) => l.status !== 'CANCELLED');
  mr.procurementStatus = active.length && active.every((l) => l.status === 'ORDERED') ? 'ORDERED'
    : active.some((l) => Number(l.orderedQty || 0) > 0) ? 'PARTIALLY_ORDERED' : (mr.rfqs?.length ? 'RFQ_SENT' : 'NOT_STARTED');
  await mr.save({ session });
  return mr;
}

/**
 * Gives open (unreceived, uncancelled) quantity of a PO line back to the
 * requisitions it was allocated from — latest allocation first — so the store's
 * need is open again and can be ordered from another supplier.
 * Returns what was released per requisition.
 */
export async function releaseLineToRequisitions(po, line, qty, session) {
  let left = r3(qty);
  const released = [];
  const allocs = (line.allocations || []).length
    ? line.allocations
    : (line.materialRequestLine && po.materialRequest ? [{ materialRequest: po.materialRequest, materialRequestLine: line.materialRequestLine, quantity: line.quantity, releasedQty: 0 }] : []);
  for (let i = allocs.length - 1; i >= 0 && left > 0; i -= 1) {
    const a = allocs[i];
    const room = r3(Number(a.quantity || 0) - Number(a.releasedQty || 0));
    const take = r3(Math.min(room, left));
    if (!(take > 0)) continue;
    await M('MaterialRequest').updateOne({ _id: a.materialRequest }, { $inc: { 'lines.$[l].orderedQty': -take } }, { session, arrayFilters: [{ 'l._id': a.materialRequestLine }] });
    a.releasedQty = r3(Number(a.releasedQty || 0) + take);
    left = r3(left - take);
    released.push({ materialRequest: a.materialRequest, materialRequestNumber: a.materialRequestNumber, quantity: take });
  }
  for (const id of new Set(released.map((r) => S(r.materialRequest)))) await refreshRequisition(id, { session });
  return released;
}

/**
 * The reverse of releaseLineToRequisitions, for a re-opened cancellation:
 * takes the quantity back onto the requisitions it was released from — only
 * where the requisition line still has it open (it may have been ordered from
 * another supplier meanwhile, which is refused rather than double-ordered).
 */
export async function reclaimLineFromRequisitions(po, line, qty, session) {
  let left = r3(qty);
  const allocs = line.allocations || [];
  for (const a of allocs) {
    if (!(left > 0)) break;
    const take = r3(Math.min(Number(a.releasedQty || 0), left));
    if (!(take > 0)) continue;
    const mr = await M('MaterialRequest').findById(a.materialRequest).select('number lines').session(session || null).lean();
    const ml = (mr?.lines || []).find((x) => S(x._id) === S(a.materialRequestLine));
    const cap = Math.max(Number(ml?.quantity || 0), Number(a.quantity || 0));
    const maxBefore = r3(cap - take);
    const res = await M('MaterialRequest').updateOne({ _id: a.materialRequest }, { $inc: { 'lines.$[l].orderedQty': take } },
      { session, arrayFilters: [{ 'l._id': a.materialRequestLine, 'l.orderedQty': { $lte: maxBefore + 1e-9 } }] });
    if (res.modifiedCount !== 1) throw conflict(`${mr?.number || 'The requisition'} has since been ordered elsewhere — the cancelled quantity cannot be re-opened on this PO.`);
    a.releasedQty = r3(Number(a.releasedQty) - take);
    left = r3(left - take);
    await refreshRequisition(a.materialRequest, { session });
  }
  return r3(qty - left);
}

/**
 * Appends one or more items to a Purchase Order while it is strictly in DRAFT state.
 * Preserves existing lines (and any requisition allocations on them), validates supplier
 * mapping, service/National constraints, Item Master UOM and tax, and recomputes header totals.
 */
export async function addDraftPurchaseOrderLines({ id, lines = [], manualReason, actor } = {}) {
  if (!mongoose.isValidObjectId(S(id))) throw notFound('Purchase order not found.');
  return withLock(`po:draft-lines:${S(id)}`, () => addDraftPurchaseOrderLinesUnlocked({ id, lines, manualReason, actor }), {
    busyMessage: 'This draft purchase order is being updated — wait a moment and reload.',
  });
}

async function addDraftPurchaseOrderLinesUnlocked({ id, lines = [], manualReason, actor }) {
  if (!Array.isArray(lines) || !lines.length) throw badRequest('Add at least one item line.');
  if (lines.length > 200) throw badRequest('Add up to 200 lines at a time.');

  const poPreview = await M('PurchaseOrder').findById(id).lean();
  if (!poPreview) throw notFound('Purchase order not found.');
  if (poPreview.nationalProject && poPreview.materialRequest)
    throw conflict('Order extra materials through the BOQ requisition. Manual items need a separate PO.');
  if (poPreview.status !== 'DRAFT') {
    throw conflict(`${poPreview.number} is ${String(poPreview.status).toLowerCase().replace(/_/g, ' ')} — items can only be added while a purchase order is in Draft state.`);
  }
  const sup = await M('Supplier').findById(poPreview.supplier).select('code name gstin stateCode isActive').lean();
  if (!sup) throw notFound('Supplier not found.');
  if (sup.isActive === false) throw conflict(`${sup.name} is inactive.`);

  const service = String(poPreview.poType || 'MATERIAL').toUpperCase() === 'SERVICE';
  const existingItemIds = new Set((poPreview.lines || []).map((l) => S(l.item)));
  const incomingSeen = new Set();
  for (const l of lines) {
    if (!mongoose.isValidObjectId(S(l?.item))) throw badRequest('Every line needs an item from the Item Master.');
    const itemId = S(l.item);
    if (incomingSeen.has(itemId)) throw badRequest('An item appears twice in the lines being added.');
    if (existingItemIds.has(itemId)) throw badRequest('That item is already on this draft purchase order.');
    incomingSeen.add(itemId);
  }

  await assertMapped(lines.map((l) => ({ item: l.item, supplier: sup._id })));
  if (service) await assertServiceLines(lines);

  const itemIds = lines.map((l) => oid(l.item));
  const materials = await M('Item').find({ _id: { $in: itemIds } }).select('sku name uom catalogueNo type plant isActive').lean();
  const matOf = new Map(materials.map((m) => [S(m._id), m]));

  const builtNew = lines.map((l) => {
    const mat = matOf.get(S(l.item));
    if (!mat) throw badRequest('One of the selected items does not exist in the Item Master.');
    const quantity = r3(l.quantity);
    if (!(quantity > 0)) throw badRequest(`${mat.sku || mat.name}: quantity must be greater than zero.`);
    const rate = Number(l.rate);
    if (!Number.isFinite(rate) || !(rate > 0)) throw badRequest(`${mat.sku || mat.name}: rate must be greater than zero.`);
    const discountPct = Math.min(100, Math.max(0, Number(l.discountPct || 0)));
    if (!Number.isFinite(discountPct)) throw badRequest(`${mat.sku || mat.name}: invalid discount percentage.`);
    const selectedUnit = choosePurchaseUnit(mat.uom || null, []);
    if (!selectedUnit.ok) throw badRequest(`${mat.sku || mat.name}: ${selectedUnit.reason}`, { code: 'UOM_MISMATCH' });
    if (!mongoose.isValidObjectId(selectedUnit.unit)) throw badRequest(`${mat.sku || mat.name}: set a valid unit in the Item Master before adding it.`, { code: 'UOM_REQUIRED' });
    return {
      item: mat._id,
      description: String(l.description || mat.name || '').trim().slice(0, 500) || mat.name,
      catalogueNo: String(l.catalogueNo ?? mat.catalogueNo ?? '').trim().slice(0, 120) || undefined,
      ...(l.lotHeading ? { lotHeading: String(l.lotHeading).trim().slice(0, 160) } : {}),
      quantity,
      rate,
      discountPct,
      taxOverride: l.taxOverride,
      uom: selectedUnit.unit,
      warehouse: poPreview.warehouse || undefined,
      remarks: l.remarks ? String(l.remarks).trim().slice(0, 300) : undefined,
      allocations: [],
    };
  });

  return withTransaction(async (session) => {
    const po = await M('PurchaseOrder').findById(id).session(session);
    if (!po) throw notFound('Purchase order not found.');
    if (po.status !== 'DRAFT') {
      throw conflict(`${po.number} is ${String(po.status).toLowerCase().replace(/_/g, ' ')} — items can only be added while a purchase order is in Draft state.`);
    }
    const freshExisting = new Set((po.lines || []).map((l) => S(l.item)));
    for (const l of builtNew) {
      if (freshExisting.has(S(l.item))) throw conflict('One of those items was just added to this draft PO. Reload and check.');
    }

    if (po.nationalProject) {
      const national = await requireNationalPlant();
      const project = await M('NationalProject').findOne({ _id: po.nationalProject, plant: national._id }).select('status').session(session).lean();
      if (!project) throw notFound('Linked project not found in the working plant.');
      if (project.status === 'CLOSED') throw conflict('Closed project cannot be modified.');
      const owned = await M('Item').countDocuments({
        _id: { $in: itemIds }, plant: national._id, isActive: { $ne: false },
        type: service ? 'SERVICE' : { $in: ['RAW', 'CONSUMABLE', 'SPARE', 'FG', 'WIP', 'ASSET'] },
      }).session(session);
      if (owned !== itemIds.length) throw badRequest('Every project purchase item must belong to the National catalogue and match the material/service PO type.');
    }

    const unitIds = [...new Set(builtNew.map((l) => String(l.uom)))];
    const units = await M('Uom').find({ _id: { $in: unitIds } }).select('code').session(session).lean();
    if (units.length !== unitIds.length || units.some((u) => !String(u.code || '').trim())) {
      throw badRequest('One or more units are missing from the Unit Master.', { code: 'UOM_REQUIRED' });
    }

    const taxNew = await resolvePurchaseTax({
      lines: builtNew,
      supplier: sup,
      plant: po.plant,
      warehouse: po.warehouse,
      actor,
      freight: Number(po.freight || 0),
      otherCharges: Number(po.otherCharges || 0),
    });

    const supplyType = po.supplyType || taxNew.supplyType || null;
    const cleanedNew = taxNew.lines.map(({ taxOverride, ...l }) => l); // eslint-disable-line no-unused-vars
    for (const nl of cleanedNew) po.lines.push(nl);

    const combined = splitTotals(
      po.lines.map((l) => (typeof l.toObject === 'function' ? l.toObject() : l)),
      supplyType,
      { freight: Number(po.freight || 0), otherCharges: Number(po.otherCharges || 0) },
    );
    po.lines.forEach((l, idx) => {
      const c = combined.lines[idx];
      if (!c) return;
      l.taxableValue = c.taxableValue;
      l.taxAmount = c.taxAmount;
      l.cgstAmount = c.cgstAmount;
      l.sgstAmount = c.sgstAmount;
      l.igstAmount = c.igstAmount;
      l.lineTotal = c.lineTotal;
    });
    po.subTotal = combined.subTotal;
    po.discountTotal = combined.discountTotal;
    po.taxTotal = combined.taxTotal;
    po.cgstTotal = combined.cgstTotal;
    po.sgstTotal = combined.sgstTotal;
    po.igstTotal = combined.igstTotal;
    po.roundOff = combined.roundOff;
    po.grandTotal = combined.grandTotal;
    if (!po.supplyType && taxNew.supplyType) po.supplyType = taxNew.supplyType;
    if (!po.supplierStateCode && taxNew.supplierStateCode) po.supplierStateCode = taxNew.supplierStateCode;
    if (!po.deliveryStateCode && taxNew.deliveryStateCode) po.deliveryStateCode = taxNew.deliveryStateCode;
    if (manualReason && !po.manualReason) po.manualReason = String(manualReason).trim().slice(0, 300);

    await po.save({ session });
    await recordAudit({
      action: 'UPDATE',
      module: 'purchase',
      entityType: 'PurchaseOrder',
      entityId: po._id,
      entityNumber: po.number,
      actor,
      message: `Added ${cleanedNew.length} item line(s) to draft PO (${cleanedNew.map((l) => `${l.description || 'Item'} × ${l.quantity}`).join(', ')}) — new grand total ₹${po.grandTotal}`,
    }, session);
    return po.toObject();
  });
}

export default { openRequisitionLines, createPurchaseOrder, addDraftPurchaseOrderLines, refreshRequisition, releaseLineToRequisitions, reclaimLineFromRequisitions, assertServiceLines, serviceTarget, serviceTargets, serviceTerms };



