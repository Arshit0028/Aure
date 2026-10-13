import { WorkOrder, Bom } from "../models/index.js";
import { PRODUCTION_STAGES } from "../models/production.js";
import fgs from "./finishedGoods.js";
import { bomApprovalOf } from "./workOrderDesign.js";

/**
 * The plant, as one board.
 *
 * Every screen in this system answers a question about one document. This one
 * answers the question a plant head actually walks in with: where is everything,
 * and what is stuck.
 *
 * ── Why a stage board rather than a list ──────────────────────────────────
 *
 * A work order list sorted by date tells you what exists. It does not tell you
 * that eleven work orders have been sitting in MATERIAL_SHORTAGE for a fortnight
 * while the floor runs out of work — and that is the only thing anyone wants
 * from a production overview. Stages are columns because the shape of the
 * problem is a pipeline with a blockage in it, and a pipeline reads as columns.
 *
 * ── Why "stuck" is computed rather than filtered ──────────────────────────
 *
 * Nobody sets a "stuck" flag. A work order is stuck when it has been in one
 * stage longer than that stage normally takes, or when its required-by date is
 * closer than the work remaining — and both of those are derived. Asking people
 * to mark their own work as late has never produced an accurate board.
 */

/**
 * How long each stage should take before it is worth asking about.
 *
 * Deliberately generous and deliberately per-stage: engineering on a bespoke
 * transformer legitimately takes a fortnight, whereas a work order sitting in
 * MATERIAL_CHECK for three days means somebody has not opened the store queue.
 * These are conversation-starters, not SLAs.
 */
const STAGE_DAYS = {
  ORDER_RECEIVED: 2,
  ENGINEERING: 14,
  READY_FOR_PRODUCTION: 3,
  MATERIAL_CHECK: 3,
  MATERIAL_SHORTAGE: 7,
  MATERIAL_READY: 2,
  IN_PRODUCTION: 30,
  COMPLETED: 2,
  INSPECTION: 3,
  QC_PASSED: 2,
  INVOICING: 3,
};

/** The desk that has to act next, so a column says who as well as what. */
const OWNER_OF = {
  ORDER_RECEIVED: "Production planning",
  ENGINEERING: "Engineering",
  READY_FOR_PRODUCTION: "Production planning",
  MATERIAL_CHECK: "Store",
  MATERIAL_SHORTAGE: "Purchase",
  MATERIAL_READY: "Production planning",
  IN_PRODUCTION: "Shop floor",
  COMPLETED: "Production supervisor",
  INSPECTION: "Quality",
  QC_PASSED: "Store",
  INVOICING: "Accounts",
  CLOSED: "—",
  CANCELLED: "—",
};

/** What the next action is, in the words the person doing it would use. */
const NEXT_ACTION = {
  ORDER_RECEIVED: "Attach the BOM and drawing",
  ENGINEERING: "Finish the BOM and design, then approve",
  READY_FOR_PRODUCTION: "Release to the floor",
  MATERIAL_CHECK: "Check stock against the BOM",
  MATERIAL_SHORTAGE: "Raise or chase the requisition",
  MATERIAL_READY: "Issue material and start",
  IN_PRODUCTION: "Book production entries",
  COMPLETED: "Send to inspection",
  INSPECTION: "Record the final inspection",
  QC_PASSED: "Release into finished goods",
  INVOICING: "Raise the invoice",
};

const ACTIVE_STAGES = PRODUCTION_STAGES.filter((s) => !["CLOSED", "CANCELLED"].includes(s));

const daysSince = (d) => (d ? Math.floor((Date.now() - new Date(d).getTime()) / 86400000) : null);

/**
 * When this work order last moved.
 *
 * Reads the stage-specific timestamp where one exists and falls back to
 * `updatedAt`. The fallback is honest rather than precise: a work order whose
 * only timestamp is updatedAt has been touched, and "touched two weeks ago" is
 * still the answer to whether it is stuck.
 */
function enteredStageAt(wo) {
  const byStage = {
    ENGINEERING: wo.bomAttachedAt || wo.createdAt,
    READY_FOR_PRODUCTION: wo.releasedToProductionAt,
    MATERIAL_CHECK: wo.materialCheckedAt,
    IN_PRODUCTION: wo.actualStart,
    COMPLETED: wo.actualEnd,
    INSPECTION: wo.sentToInspectionAt,
    QC_PASSED: wo.qcApprovedAt,
    INVOICING: wo.sentToAccountsAt,
  };
  return byStage[wo.productionStage] || wo.updatedAt || wo.createdAt;
}

/**
 * The whole plant, grouped by stage.
 *
 * One query and one pass. The alternative — a count query per stage — is
 * thirteen round trips for a board somebody refreshes every few minutes.
 */
export async function plantFlow({ plant, search, limit = 400 } = {}) {
  const filter = { productionStage: { $in: ACTIVE_STAGES } };
  if (plant) filter.plant = plant;
  if (search) {
    const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ number: rx }, { itemName: rx }, { customerName: rx }];
  }

  const rows = await WorkOrder.find(filter)
    .select(
      "number item itemName quantity producedQty customerName salesOrder requiredBy priority " +
      "productionStage engineeringStatus materialStatus components designRevisionNo " +
      "designApprovedAt bomApprovedAt bom bomVersion releasedToProductionAt materialCheckedAt actualStart " +
      "actualEnd sentToInspectionAt qcApprovedAt sentToAccountsAt invoiceNumber " +
      "releasedToFgQty materialRequests createdAt updatedAt",
    )
    .populate("item", "sku name")
    .populate("bom", "version status approval.approvedAt activatedAt")
    .populate("salesOrder", "number dispatchDecision")
    .sort({ requiredBy: 1, priority: -1 })
    .limit(Math.min(Number(limit) || 400, 1000))
    .lean();

  const columns = ACTIVE_STAGES.map((stage) => ({
    stage,
    label: stage.toLowerCase().replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()),
    owner: OWNER_OF[stage],
    nextAction: NEXT_ACTION[stage],
    expectedDays: STAGE_DAYS[stage] ?? null,
    cards: [],
    stuck: 0,
    overdue: 0,
  }));
  const byStage = new Map(columns.map((c) => [c.stage, c]));

  for (const wo of rows) {
    const column = byStage.get(wo.productionStage);
    if (!column) continue;

    const inStage = daysSince(enteredStageAt(wo));
    const expected = STAGE_DAYS[wo.productionStage] ?? null;
    const isStuck = expected != null && inStage != null && inStage > expected;

    /* Overdue is about the customer's date, stuck is about ours. A work order
       can be neither, either, or both, and they are acted on differently:
       stuck means chase a desk, overdue means tell the customer. */
    const isOverdue = wo.requiredBy && new Date(wo.requiredBy) < new Date();

    const shortLines = (wo.components || []).filter(
      (c) => (c.requiredQty || 0) - (c.issuedQty || 0) > (c.availableQty || 0),
    ).length;

    column.cards.push({
      _id: wo._id,
      number: wo.number,
      itemName: wo.itemName || wo.item?.name || "",
      sku: wo.item?.sku,
      customerName: wo.customerName,
      salesOrderNumber: wo.salesOrder?.number,
      quantity: wo.quantity,
      producedQty: wo.producedQty || 0,
      requiredBy: wo.requiredBy,
      priority: wo.priority,
      daysInStage: inStage,
      expectedDays: expected,
      stuck: isStuck,
      overdue: Boolean(isOverdue),
      shortLines,
      designRevisionNo: wo.designRevisionNo,
      bomApproved: bomApprovalOf(wo).approved,
      designApproved: Boolean(wo.designApprovedAt),
      invoiceNumber: wo.invoiceNumber,
      salesRelease: wo.salesOrder?.dispatchDecision || null,
      openRequisitions: (wo.materialRequests || []).length,
    });

    if (isStuck) column.stuck += 1;
    if (isOverdue) column.overdue += 1;
  }

  const total = rows.length;
  const stuck = columns.reduce((s, c) => s + c.stuck, 0);
  const overdue = columns.reduce((s, c) => s + c.overdue, 0);

  return {
    columns,
    summary: {
      total,
      stuck,
      overdue,
      /* Where the plant is actually blocked, named. A board showing thirteen
         columns of numbers still leaves the reader to find the bottleneck;
         this says it. */
      bottleneck: columns
        .filter((c) => c.cards.length > 0)
        .sort((a, b) => b.stuck - a.stuck || b.cards.length - a.cards.length)[0]?.stage || null,
    },
  };
}

/**
 * One work order's journey, stage by stage, with dates.
 *
 * The other half of the board: a plant head clicks a stuck card and wants to
 * know how it got there, not just where it is.
 */
export async function workOrderJourney(workOrderId) {
  const wo = await WorkOrder.findById(workOrderId)
    .select(
      "number productionStage createdAt bomAttachedAt bomApprovedAt bom bomVersion designAttachedAt designApprovedAt " +
      "designApprovedRevisionNo releasedToProductionAt materialCheckedAt actualStart actualEnd " +
      "sentToInspectionAt qcApprovedAt sentToAccountsAt invoicedAt invoiceNumber closedAt " +
      "releasedToFgQty statusHistory",
    )
    .populate("bomApprovedBy designApprovedBy releasedToProductionBy qcApprovedBy", "name")
    .populate("bom", "number code version status approval.approvedAt activatedAt")
    .lean();
  if (!wo) return null;
  const bomApproval = bomApprovalOf(wo);

  const fg = await fgs.quarantineStatus(workOrderId).catch(() => null);

  const milestones = [
    { key: "raised", label: "Work order raised", at: wo.createdAt },
    { key: "bom", label: "BOM attached", at: wo.bomAttachedAt },
    { key: "bomApproved", label: bomApproval.via === "BOM_APPROVAL" ? `BOM approved (${wo.bom?.number || wo.bom?.code || "BOM"} v${wo.bom?.version})` : "BOM approved", at: bomApproval.approved ? (bomApproval.at || wo.bomAttachedAt) : null, by: wo.bomApprovedBy?.name },
    { key: "design", label: "Design attached", at: wo.designAttachedAt },
    {
      key: "designApproved",
      label: `Design approved${wo.designApprovedRevisionNo ? ` (${wo.designApprovedRevisionNo})` : ""}`,
      at: wo.designApprovedAt,
      by: wo.designApprovedBy?.name,
    },
    { key: "released", label: "Released to production", at: wo.releasedToProductionAt, by: wo.releasedToProductionBy?.name },
    { key: "materialChecked", label: "Material checked", at: wo.materialCheckedAt },
    { key: "started", label: "Production started", at: wo.actualStart },
    { key: "finished", label: "Production finished", at: wo.actualEnd },
    { key: "inspection", label: "Sent to inspection", at: wo.sentToInspectionAt },
    { key: "qc", label: "Quality passed", at: wo.qcApprovedAt, by: wo.qcApprovedBy?.name },
    { key: "fg", label: `Released to finished goods${fg?.releasedQty ? ` (${fg.releasedQty})` : ""}`, at: wo.releasedToFgQty > 0 ? wo.lastFgReleaseAt : null },
    { key: "accounts", label: "Sent to accounts", at: wo.sentToAccountsAt },
    { key: "invoiced", label: `Invoiced${wo.invoiceNumber ? ` — ${wo.invoiceNumber}` : ""}`, at: wo.invoicedAt },
    { key: "closed", label: "Closed", at: wo.closedAt },
  ];

  /* Gaps are where the time went, and where the time went is the answer to why
     it is late. Computed against the previous milestone that actually happened,
     so a skipped step does not swallow the one after it. */
  let previous = null;
  for (const m of milestones) {
    m.done = Boolean(m.at);
    m.daysFromPrevious = m.at && previous ? Math.round((new Date(m.at) - new Date(previous)) / 86400000) : null;
    if (m.at) previous = m.at;
  }

  return { workOrder: { _id: wo._id, number: wo.number, stage: wo.productionStage }, milestones };
}

export default { plantFlow, workOrderJourney, PRODUCTION_STAGES: ACTIVE_STAGES };
