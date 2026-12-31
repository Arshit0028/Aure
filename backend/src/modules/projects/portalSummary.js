import mongoose from 'mongoose';
import { NationalProject as Project, NationalProjectEvent as Event, NationalProjectDocument as Doc } from '../../models/nationalProject.js';
import { explicitFloorKey } from '../../tenancy/shopfloorPolicy.js';
import { recordAudit } from '../../services/audit.js';
import { conflict } from '../../utils/errors.js';
import { digest, extendedPaise, text, number, unit } from './policy.js';
import { nationalMailStatus } from './automation.js';

const M = name => mongoose.model(name);
const permit = (actor, key) => actor?.permissionSet?.has(key) || actor?.permissionSet?.has('*');
const isInternalProjectUser = actor => ['projects.update', 'projects.create', 'projects.approve', 'projects.post', 'projects.export', 'admin.read'].some(k => permit(actor, k));

function classifyItemDivision(item) {
  if (!item) return null;
  const specGroup = (item.specSheet || []).find(s => String(s?.label || '').toLowerCase() === 'group')?.value;
  const explicit = explicitFloorKey(specGroup || item.category);
  if (explicit) return explicit;
  const hay = `${item.category || ''} ${item.subCategory || ''} ${item.name || ''}`.toUpperCase();
  if (/CLEAN\s*ROOM|LAF|LAMINAR|PASS\s*BOX|AIR\s*SHOWER|BIOSAFETY|HEPA|AHU|MODULAR\s*PANEL|DISPENSING\s*BOOTH/.test(hay)) return 'CLEAN_ROOM';
  if (/\bSS\b|STAINLESS|SS\s*304|SS\s*316|SS304|SS316|GARMENT\s*CABINET|CROSS\s*OVER\s*BENCH/.test(hay)) return 'SS';
  return null;
}

function summarizeStage(label, state, link, count = 0) {
  return { label, state, link, count };
}

/**
 * Dual-pillar executive summary for National Enterprises (NILS):
 * 1) Turnkey Tender & BOQ Projects P&L + Commitments
 * 2) SS & Clean Room Equipment Sales → BOM → Production → Quality → Documents → Dispatch → Accounts Pipeline
 * Strictly scoped to National plant; never reads NEMR records.
 */
export async function getNationalPortalSummary({ plant, actor }) {
  const plantOid = new mongoose.Types.ObjectId(String(plant));
  const internal = isInternalProjectUser(actor);
  const projFilter = { plant: plantOid, ...(!internal ? { viewers: actor._id } : {}) };

  const SalesOrder = mongoose.models.SalesOrder;
  const Quotation = mongoose.models.Quotation;
  const WorkOrder = mongoose.models.WorkOrder;
  const Bom = mongoose.models.Bom;
  const Inspection = mongoose.models.Inspection;
  const Shipment = mongoose.models.Shipment;
  const SalesInvoice = mongoose.models.SalesInvoice;
  const DesignPackage = mongoose.models.DesignPackage;
  const PurchaseOrder = mongoose.models.PurchaseOrder;
  const Item = mongoose.models.Item;
  const Notification = mongoose.models.SalesNotification || mongoose.models.Notification;

  const [
    projects,
    projectPos,
    pendingEvents,
    pendingDocs,
    salesOrders,
    openQuotations,
    catalogueItems,
    mailStatus,
    unreadNotifications,
  ] = await Promise.all([
    Project.find(projFilter)
      .select('number name clientName status awardNo poNo tenderNo awardValue awardTaxBasis contractValue contractTax taxComplete totalBilled totalDiscount totalMaterial totalExpense cashIn cashOut updatedAt points.rate points.executed points.executionMode')
      .sort({ updatedAt: -1 })
      .limit(200)
      .lean(),
    internal && permit(actor, 'purchase.read') && PurchaseOrder
      ? PurchaseOrder.find({ plant: plantOid, nationalProject: { $exists: true, $ne: null }, status: { $nin: ['CANCELLED', 'REJECTED'] } })
          .select('nationalProject poType status billingStatus subTotal grandTotal')
          .lean()
      : [],
    internal ? Event.countDocuments({ plant: plantOid, status: 'PENDING' }) : 0,
    internal ? Doc.countDocuments({ plant: plantOid, status: 'SUBMITTED' }) : 0,
    internal && SalesOrder
      ? SalesOrder.find({ plant: plantOid, status: { $nin: ['CANCELLED', 'REJECTED'] } })
          .select('number customer customerPoNumber date promisedDate grandTotal subTotal status deliveryStatus billingStatus lines.item lines.description lines.quantity lines.rate')
          .populate('customer', 'name code')
          .populate('lines.item', 'sku name category subCategory specSheet')
          .sort({ date: -1, _id: -1 })
          .limit(80)
          .lean()
      : [],
    internal && Quotation
      ? Quotation.countDocuments({ plant: plantOid, status: { $nin: ['CANCELLED', 'REJECTED', 'CONVERTED', 'EXPIRED'] } })
      : 0,
    internal && Item
      ? Item.find({
          plant: plantOid,
          isActive: { $ne: false },
          isProduct: true,
          productStatus: { $in: ['ACTIVE', 'DRAFT'] },
        })
          .select('sku name category subCategory specSheet hsnSac sellingPrice uom productStatus isSaleable isManufactured')
          .populate('uom', 'code')
          .sort({ updatedAt: -1 })
          .limit(120)
          .lean()
      : [],
    nationalMailStatus(actor, plantOid),
    Notification && actor?._id
      ? Notification.countDocuments({ plant: plantOid, recipient: actor._id, isRead: false })
      : 0,
  ]);

  // 1) Projects Portfolio Aggregation
  const statusCounts = { TENDERING: 0, AWARDED: 0, IN_PROGRESS: 0, TESTING: 0, COMPLETED: 0, CLOSED: 0 };
  const poByProject = new Map();
  let poCommittedTotal = 0;
  let poServiceTotal = 0;
  let poMaterialTotal = 0;
  for (const po of projectPos) {
    const basic = Math.round(Number(po.subTotal ?? po.grandTotal ?? 0) * 100);
    poCommittedTotal += basic;
    if (po.poType === 'SERVICE') poServiceTotal += basic;
    else poMaterialTotal += basic;
    const key = String(po.nationalProject);
    poByProject.set(key, (poByProject.get(key) || 0) + basic);
  }

  let totalAwardValue = 0;
  let totalBoqBasic = 0;
  let totalBoqTax = 0;
  let totalExecuted = 0;
  let totalBilled = 0;
  let totalMaterial = 0;
  let totalExpense = 0;
  let totalCashIn = 0;
  let totalCashOut = 0;
  let subcontractPointsTotal = 0;
  let inHousePointsTotal = 0;

  const recentProjects = projects.map(p => {
    if (statusCounts[p.status] !== undefined) statusCounts[p.status]++;
    const boqBasic = p.contractValue || 0;
    const boqTax = p.taxComplete && Number.isSafeInteger(p.contractTax) ? p.contractTax : 0;
    const effectiveContract = Number.isSafeInteger(p.awardValue) ? p.awardValue : (boqBasic + boqTax);
    const executed = (p.points || []).reduce((s, x) => s + extendedPaise(x.executed || 0, x.rate || 0), 0);
    const subcontractCount = (p.points || []).filter(x => x.executionMode === 'SUBCONTRACT' || x.executionMode === 'MIXED').length;
    const inHouseCount = (p.points || []).length - subcontractCount;
    subcontractPointsTotal += subcontractCount;
    inHousePointsTotal += inHouseCount;

    totalAwardValue += effectiveContract;
    totalBoqBasic += boqBasic;
    totalBoqTax += boqTax;
    totalExecuted += executed;
    totalBilled += p.totalBilled || 0;
    totalMaterial += p.totalMaterial || 0;
    totalExpense += p.totalExpense || 0;
    totalCashIn += p.cashIn || 0;
    totalCashOut += p.cashOut || 0;

    const actualCost = (p.totalMaterial || 0) + (p.totalExpense || 0);
    const billed = p.totalBilled || 0;
    const profit = billed - actualCost;
    const marginPct = billed > 0 ? Number(((profit / billed) * 100).toFixed(1)) : null;

    return {
      _id: String(p._id),
      number: p.number,
      name: p.name,
      clientName: p.clientName,
      status: p.status,
      awardNo: p.awardNo || p.poNo || p.tenderNo || '',
      awardValue: Number.isSafeInteger(p.awardValue) ? p.awardValue : null,
      boqBasic,
      executed,
      billed,
      actualCost: internal ? actualCost : undefined,
      poCommitted: internal ? (poByProject.get(String(p._id)) || 0) : undefined,
      profit: internal ? profit : undefined,
      marginPct: internal ? marginPct : undefined,
      pointsCount: (p.points || []).length,
      subcontractCount,
      updatedAt: p.updatedAt,
    };
  });

  const totalActualCost = totalMaterial + totalExpense;
  const grossProfit = totalBilled - totalActualCost;
  const grossMarginPct = totalBilled > 0 ? Number(((grossProfit / totalBilled) * 100).toFixed(1)) : null;

  // 2) SS & Clean Room Equipment Pipeline Aggregation
  const soIds = salesOrders.map(so => so._id);
  const soNumbers = salesOrders.map(so => so.number).filter(Boolean);
  const itemIds = [...new Set([
    ...salesOrders.flatMap(so => (so.lines || []).map(l => l.item?._id || l.item).filter(Boolean).map(String)),
    ...catalogueItems.map(i => String(i._id)),
  ])].filter(id => mongoose.isValidObjectId(id));

  const [workOrders, activeBoms, shipments, invoices, designPackages] = internal && soIds.length
    ? await Promise.all([
        WorkOrder ? WorkOrder.find({ plant: plantOid, salesOrder: { $in: soIds }, status: { $ne: 'CANCELLED' } })
          .select('number salesOrder item bom status productionStage quantity producedQty requiredBy')
          .lean() : [],
        Bom && itemIds.length ? Bom.find({ plant: plantOid, item: { $in: itemIds }, status: { $in: ['APPROVED', 'ACTIVE', 'POSTED', 'DRAFT'] } })
          .select('item number status')
          .lean() : [],
        Shipment ? Shipment.find({ plant: plantOid, salesOrder: { $in: soIds }, status: { $ne: 'CANCELLED' } })
          .select('number salesOrder status transitStatus dispatchedAt deliveredAt')
          .lean() : [],
        SalesInvoice ? SalesInvoice.find({ plant: plantOid, salesOrder: { $in: soIds }, status: { $ne: 'CANCELLED' } })
          .select('number salesOrder status grandTotal amountPaid outstanding')
          .lean() : [],
        DesignPackage ? DesignPackage.find({
          plant: plantOid,
          $or: [
            ...(soNumbers.length ? [{ salesOrderNumber: { $in: soNumbers } }] : []),
            ...(itemIds.length ? [{ item: { $in: itemIds } }] : []),
          ],
        }).select('number code title item salesOrderNumber workOrder status').lean() : [],
      ])
    : [[], itemIds.length && Bom ? await Bom.find({ plant: plantOid, item: { $in: itemIds } }).select('item number status').lean() : [], [], [], []];

  const woIds = workOrders.map(w => w._id);
  const inspections = internal && woIds.length && Inspection
    ? await Inspection.find({ plant: plantOid, referenceType: 'WorkOrder', referenceId: { $in: woIds } })
        .select('number referenceId stage status acceptedQty rejectedQty')
        .lean()
    : [];

  const bomsByItem = new Map();
  for (const b of activeBoms) {
    const key = String(b.item);
    if (!bomsByItem.has(key)) bomsByItem.set(key, []);
    bomsByItem.get(key).push(b);
  }

  const wosBySo = new Map();
  for (const w of workOrders) {
    const key = String(w.salesOrder);
    if (!wosBySo.has(key)) wosBySo.set(key, []);
    wosBySo.get(key).push(w);
  }

  const qcByWo = new Map();
  for (const ins of inspections) {
    const key = String(ins.referenceId);
    if (!qcByWo.has(key)) qcByWo.set(key, []);
    qcByWo.get(key).push(ins);
  }

  const shipBySo = new Map();
  for (const s of shipments) {
    const key = String(s.salesOrder);
    if (!shipBySo.has(key)) shipBySo.set(key, []);
    shipBySo.get(key).push(s);
  }

  const invBySo = new Map();
  for (const inv of invoices) {
    const key = String(inv.salesOrder);
    if (!invBySo.has(key)) invBySo.set(key, []);
    invBySo.get(key).push(inv);
  }

  const stageCounts = {
    quotations: openQuotations,
    orders: salesOrders.length,
    bomPending: 0,
    inProduction: 0,
    qcPending: 0,
    docsPending: 0,
    readyForDispatch: 0,
    dispatched: 0,
    invoiced: 0,
  };

  let totalOrderValueInr = 0;
  let totalInvoicedInr = 0;

  const equipmentOrders = salesOrders.map(so => {
    const soKey = String(so._id);
    const divisions = new Set();
    const soItemIds = [];
    for (const line of so.lines || []) {
      const it = line.item;
      if (it?._id) soItemIds.push(String(it._id));
      const div = classifyItemDivision(it);
      if (div) divisions.add(div);
    }
    const division = divisions.size === 2 ? 'BOTH' : divisions.has('CLEAN_ROOM') ? 'CLEAN_ROOM' : divisions.has('SS') ? 'SS' : 'EQUIPMENT';

    const wos = wosBySo.get(soKey) || [];
    const ships = shipBySo.get(soKey) || [];
    const invs = invBySo.get(soKey) || [];
    const qcs = wos.flatMap(w => qcByWo.get(String(w._id)) || []);
    const docs = designPackages.filter(d =>
      (d.salesOrderNumber && d.salesOrderNumber === so.number) ||
      (d.workOrder && wos.some(w => String(w._id) === String(d.workOrder))) ||
      (d.item && soItemIds.includes(String(d.item)))
    );

    const hasAllBoms = soItemIds.length > 0 && soItemIds.every(id => (bomsByItem.get(id) || []).length > 0);
    const hasSomeBom = wos.some(w => w.bom) || soItemIds.some(id => (bomsByItem.get(id) || []).length > 0);
    const bomState = hasAllBoms || (wos.length > 0 && wos.every(w => w.bom)) ? 'DONE' : hasSomeBom ? 'IN_PROGRESS' : 'PENDING';

    const prodDone = wos.length > 0 && wos.every(w => ['COMPLETED', 'INSPECTION', 'QC_PASSED', 'INVOICING', 'CLOSED'].includes(w.productionStage) || w.status === 'COMPLETED');
    const prodActive = wos.length > 0 && wos.some(w => ['IN_PRODUCTION', 'MATERIAL_CHECK', 'MATERIAL_READY', 'READY_FOR_PRODUCTION', 'ENGINEERING'].includes(w.productionStage) || ['RELEASED', 'IN_PROGRESS'].includes(w.status));
    const prodState = prodDone ? 'DONE' : prodActive || wos.length > 0 ? 'IN_PROGRESS' : 'PENDING';

    const qcDone = (qcs.length > 0 && qcs.every(q => ['PASSED', 'APPROVED', 'POSTED', 'COMPLETED'].includes(q.status))) || (wos.length > 0 && wos.every(w => ['QC_PASSED', 'INVOICING', 'CLOSED'].includes(w.productionStage)));
    const qcPending = wos.some(w => w.productionStage === 'INSPECTION') || qcs.some(q => !['PASSED', 'APPROVED', 'POSTED', 'COMPLETED'].includes(q.status));
    const qcState = qcDone ? 'DONE' : qcPending ? 'IN_PROGRESS' : 'PENDING';

    const docsDone = docs.length > 0 && docs.every(d => ['APPROVED', 'FROZEN'].includes(d.status));
    const docsState = docsDone ? 'DONE' : docs.length > 0 ? 'IN_PROGRESS' : 'PENDING';

    const dispatched = so.deliveryStatus === 'DELIVERED' || ships.some(s => ['POSTED', 'COMPLETED'].includes(s.status));
    const dispatchPlanned = ships.length > 0;
    const dispatchState = dispatched ? 'DONE' : dispatchPlanned ? 'IN_PROGRESS' : 'PENDING';

    const invoiced = so.billingStatus === 'BILLED' || invs.some(i => ['POSTED', 'PAID', 'COMPLETED'].includes(i.status));
    const invDraft = invs.length > 0;
    const accountsState = invoiced ? 'DONE' : invDraft ? 'IN_PROGRESS' : 'PENDING';

    if (bomState !== 'DONE') stageCounts.bomPending++;
    if (prodState === 'IN_PROGRESS') stageCounts.inProduction++;
    if (qcPending || (prodDone && !qcDone)) stageCounts.qcPending++;
    if (docsState !== 'DONE') stageCounts.docsPending++;
    if (qcDone && !dispatched) stageCounts.readyForDispatch++;
    if (dispatched) stageCounts.dispatched++;
    if (invoiced) stageCounts.invoiced++;

    totalOrderValueInr += Number(so.grandTotal || 0);
    totalInvoicedInr += invs.filter(i => ['POSTED', 'PAID', 'COMPLETED'].includes(i.status)).reduce((s, i) => s + Number(i.grandTotal || 0), 0);

    return {
      _id: soKey,
      number: so.number,
      customerName: so.customer?.name || 'Customer',
      customerPoNumber: so.customerPoNumber || '',
      division,
      date: so.date,
      promisedDate: so.promisedDate,
      grandTotal: Number(so.grandTotal || 0),
      status: so.status,
      deliveryStatus: so.deliveryStatus,
      billingStatus: so.billingStatus,
      lineSummary: (so.lines || []).slice(0, 3).map(l => `${l.item?.name || l.description || 'Equipment'} × ${l.quantity}`).join(', '),
      lineCount: (so.lines || []).length,
      stages: {
        sales: summarizeStage(so.status, ['APPROVED', 'CONFIRMED', 'POSTED', 'COMPLETED'].includes(so.status) ? 'DONE' : 'IN_PROGRESS', `/sales/orders/${soKey}`, (so.lines || []).length),
        bom: summarizeStage(bomState === 'DONE' ? 'BOM ready' : bomState === 'IN_PROGRESS' ? 'Partial BOM' : 'Setup BOM', bomState, '/production/boms', wos.filter(w => w.bom).length),
        production: summarizeStage(prodDone ? 'Built' : wos.length ? `${wos.length} WO` : 'Plan WO', prodState, wos[0] ? `/production/work-orders/${wos[0]._id}` : '/production/work-orders', wos.length),
        quality: summarizeStage(qcDone ? 'QC Passed' : qcPending ? 'In QC' : 'Awaiting', qcState, '/quality', qcs.length),
        documents: summarizeStage(docsDone ? 'Approved' : docs.length ? `${docs.length} Pkg` : 'Upload', docsState, '/engineering/packages', docs.length),
        dispatch: summarizeStage(dispatched ? 'Dispatched' : dispatchPlanned ? 'Planned' : 'Pending', dispatchState, '/dispatch', ships.length),
        accounts: summarizeStage(invoiced ? 'Invoiced' : invDraft ? 'Draft Inv' : 'To Bill', accountsState, '/accounts/sales-invoices', invs.length),
      },
    };
  });

  const equipmentCatalogue = catalogueItems
    .map(item => {
      const div = classifyItemDivision(item);
      if (!div) return null;
      return {
        _id: String(item._id),
        sku: item.sku,
        name: item.name,
        division: div,
        category: item.category || (div === 'CLEAN_ROOM' ? 'Clean Room' : 'SS'),
        hsnSac: item.hsnSac || '',
        uom: item.uom?.code || 'NOS',
        sellingPrice: Number(item.sellingPrice || 0),
        status: item.productStatus,
        hasBom: (bomsByItem.get(String(item._id)) || []).length > 0,
      };
    })
    .filter(Boolean);

  const MaterialRequest = mongoose.models.MaterialRequest;
  const [openStoreReqs, openPlantPos] = internal
    ? await Promise.all([
        MaterialRequest
          ? MaterialRequest.countDocuments({ plant: plantOid, status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'ACCEPTED', 'PARTIAL'] } })
          : 0,
        PurchaseOrder
          ? PurchaseOrder.countDocuments({ plant: plantOid, status: { $in: ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PARTIAL'] } })
          : 0,
      ])
    : [0, 0];

  const departmentPipeline = [
    { step: 1, key: 'sales', dept: 'Sales', label: 'SS & Clean Room SOs', count: salesOrders.length, meta: `${openQuotations} open quotes`, route: '/sales/orders', perm: 'sales.read' },
    { step: 2, key: 'design', dept: 'Design', label: 'GA & 3D Packages', count: designPackages.length, meta: `${stageCounts.docsPending} pending freeze`, route: '/design/home', perm: 'design.read' },
    { step: 3, key: 'bom', dept: 'BOM', label: 'SS / CR BOMs', count: activeBoms.length, meta: `${stageCounts.bomPending} orders need BOM`, route: '/production/boms', perm: 'production.read' },
    { step: 4, key: 'store', dept: 'Store', label: 'Open Requisitions', count: openStoreReqs, meta: 'MIS & sheet scrap', route: '/inventory/balances', perm: 'inventory.read' },
    { step: 5, key: 'purchase', dept: 'Purchase', label: 'Active POs (3-Day SLA)', count: openPlantPos, meta: `${projectPos.length} project POs`, route: '/purchase/desk', perm: 'purchase.read' },
    { step: 6, key: 'production', dept: 'Production', label: 'Active Work Orders', count: workOrders.length, meta: `${stageCounts.inProduction} on shopfloor`, route: '/production/work-orders', perm: 'production.read' },
    { step: 7, key: 'quality', dept: 'Quality', label: 'ISO / 4-Way QC', count: inspections.length, meta: `${stageCounts.qcPending} awaiting QC`, route: '/sop/qc-dispatch', perm: 'quality.read' },
    { step: 8, key: 'dispatch', dept: 'Dispatch', label: 'Ready & Dispatched', count: stageCounts.dispatched, meta: `${stageCounts.readyForDispatch} ready to ship`, route: '/dispatch/desk', perm: 'dispatch.read' },
  ];

  return {
    internal,
    groqConfigured: Boolean(String(process.env.GROQ_API_KEY || '').trim()),
    mailStatus,
    unreadNotifications,
    projects: {
      totalCount: projects.length,
      activeCount: projects.filter(p => !['CLOSED'].includes(p.status)).length,
      statusCounts,
      totalAwardValue,
      totalBoqBasic,
      totalBoqTax,
      totalExecuted,
      totalBilled,
      totalMaterial: internal ? totalMaterial : 0,
      totalExpense: internal ? totalExpense : 0,
      totalActualCost: internal ? totalActualCost : 0,
      poCommittedTotal: internal ? poCommittedTotal : 0,
      poServiceTotal: internal ? poServiceTotal : 0,
      poMaterialTotal: internal ? poMaterialTotal : 0,
      poCount: projectPos.length,
      grossProfit: internal ? grossProfit : 0,
      grossMarginPct: internal ? grossMarginPct : null,
      cashIn: internal ? totalCashIn : 0,
      cashOut: internal ? totalCashOut : 0,
      pendingApprovals: pendingEvents + pendingDocs,
      pendingEvents,
      pendingDocs,
      inHousePointsTotal,
      subcontractPointsTotal,
      recent: recentProjects.slice(0, 8),
    },
    equipment: {
      stageCounts,
      departmentPipeline,
      totalOrderValueInr: Number(totalOrderValueInr.toFixed(2)),
      totalInvoicedInr: Number(totalInvoicedInr.toFixed(2)),
      ssCatalogueCount: equipmentCatalogue.filter(x => x.division === 'SS').length,
      cleanRoomCatalogueCount: equipmentCatalogue.filter(x => x.division === 'CLEAN_ROOM').length,
      orders: equipmentOrders,
      catalogue: equipmentCatalogue.slice(0, 60),
    },
  };
}

/**
 * Quick-creates an active SS or Clean Room FG product inside National Enterprises catalogue,
 * pre-classified for SS / CLEAN_ROOM shopfloor routing with auto-resolved UOM and GST Tax.
 */
export async function createEquipmentProduct({ plant, body, actor, session }) {
  const name = text(body?.name, 'Equipment name', 180);
  const rawGroup = String(body?.division || body?.group || 'SS').trim().toUpperCase();
  const division = rawGroup === 'CLEAN_ROOM' || rawGroup === 'CLEAN ROOM' ? 'CLEAN_ROOM' : 'SS';
  const groupLabel = division === 'CLEAN_ROOM' ? 'Clean Room' : 'SS';
  const subCategory = text(body?.subCategory || '', 'Sub-category', 100, false);
  const hsnSac = text(body?.hsnSac || (division === 'CLEAN_ROOM' ? '84213920' : '73269099'), 'HSN / SAC', 20, false);
  const specifications = text(body?.specifications || '', 'Technical specifications', 1000, false);
  const sellingPrice = body?.sellingPrice !== undefined && String(body.sellingPrice).trim() !== ''
    ? number(body.sellingPrice, 'Standard selling price', { zero: true, decimals: 2 })
    : 0;
  const gstRate = body?.gstRate !== undefined && String(body.gstRate).trim() !== ''
    ? number(body.gstRate, 'GST %', { zero: true, decimals: 2 })
    : 18;
  const uomCode = text(unit(body?.uom || 'NOS'), 'Unit', 30);

  // Resolve or auto-create UOM
  let uom = await M('Uom').findOne({ code: uomCode }).session(session);
  if (!uom) {
    const [made] = await M('Uom').create([{ code: uomCode, name: uomCode === 'NOS' ? 'Numbers' : uomCode === 'SET' ? 'Set' : uomCode, decimals: ['NOS', 'SET', 'PCS'].includes(uomCode) ? 0 : 2, isActive: true, createdBy: actor._id }], { session });
    uom = made;
  } else if (uom.isActive === false) {
    uom.isActive = true;
    await uom.save({ session });
  }

  // Resolve or auto-create GST Tax
  let tax = await M('Tax').findOne({ rate: gstRate, isActive: { $ne: false } }).session(session);
  if (!tax) {
    const taxCode = `GST${String(gstRate).replace(/\./g, '_')}`;
    tax = await M('Tax').findOne({ code: taxCode }).session(session);
    if (!tax) {
      const [madeTax] = await M('Tax').create([{ code: taxCode, name: `GST ${gstRate}%`, rate: gstRate, type: 'GST', isActive: true, createdBy: actor._id }], { session });
      tax = madeTax;
    }
  }

  const prefix = division === 'CLEAN_ROOM' ? 'NILS-CR-' : 'NILS-SS-';
  const requestedSku = String(body?.sku || '').trim().toUpperCase().replace(/[^A-Z0-9._-]+/g, '-').slice(0, 40);
  const baseSku = requestedSku || (prefix + digest([String(plant), groupLabel, name, hsnSac]).slice(0, 10).toUpperCase());

  const existing = await M('Item').collection.findOne({ sku: baseSku }, { projection: { _id: 1, plant: 1 }, ...(session ? { session } : {}) });
  if (existing) {
    if (requestedSku) throw conflict(`SKU ${baseSku} already exists. Choose a distinct SKU or leave blank to auto-generate.`);
  }
  const finalSku = existing ? (prefix + digest([String(plant), name, Date.now(), Math.random()]).slice(0, 10).toUpperCase()) : baseSku;

  const specSheet = [
    { label: 'Group', value: groupLabel, sortOrder: 1 },
    ...(body?.materialGrade ? [{ label: 'MOC / Grade', value: text(body.materialGrade, 'Material grade', 80), sortOrder: 2 }] : []),
    ...(body?.dimensions ? [{ label: 'Dimensions', value: text(body.dimensions, 'Dimensions', 120), sortOrder: 3 }] : []),
    ...(body?.cleanClass ? [{ label: 'Cleanroom Class', value: text(body.cleanClass, 'Cleanroom class', 80), sortOrder: 4 }] : []),
  ];

  const [item] = await M('Item').create([{
    plant,
    sku: finalSku,
    name,
    description: specifications || name,
    category: groupLabel,
    ...(subCategory ? { subCategory } : {}),
    type: 'FG',
    uom: uom._id,
    hsnSac,
    tax: tax?._id,
    sellingPrice,
    specifications,
    specSheet,
    isProduct: true,
    isSaleable: true,
    isManufactured: true,
    isSerialTracked: false,
    productStatus: 'ACTIVE',
    isActive: true,
    createdBy: actor._id,
  }], { session });

  await recordAudit({
    action: 'CREATE',
    module: 'sales',
    entityType: 'Item',
    entityId: item._id,
    entityNumber: item.sku,
    actor,
    message: `Created ${groupLabel} equipment product ${item.sku} — ${item.name}`,
  }, session);

  return {
    _id: String(item._id),
    sku: item.sku,
    name: item.name,
    division,
    category: groupLabel,
    hsnSac: item.hsnSac,
    uom: uom.code,
    gstRate,
    sellingPrice: item.sellingPrice,
    status: item.productStatus,
  };
}
