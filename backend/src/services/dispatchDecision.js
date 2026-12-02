import mongoose from "mongoose";
import { conflict, badRequest } from "../utils/errors.js";
import { notify, usersWithPermission } from "./salesNotifications.js";
import { audit } from "./salesAudit.js";
import fgs from "./finishedGoods.js";

/**
 * Whether goods actually leave, and on whose say-so.
 *
 * Production builds it, quality accepts it, the store releases it into finished
 * goods — and none of those three knows whether it should go out. The customer
 * may be holding the site. The advance may be unpaid. Three orders for the same
 * customer may be waiting to ship together. Only Sales knows, because Sales is
 * the one on the phone.
 *
 * So dispatch is a decision, recorded against the order, with a name and a
 * reason attached. Not a status that drifts into being true because stock
 * happened to arrive somewhere.
 *
 * ── Why PENDING is the default ────────────────────────────────────────────
 *
 * A decision nobody has made must not read as a decision to ship. Goods leaving
 * the plant is the one step in this workflow that cannot be undone by editing a
 * record — the lorry is gone. Defaulting to YES would mean the absence of a
 * decision looks identical to approval, which is how a held order ships on a
 * Friday afternoon because someone was on leave.
 *
 * ── Why the invoice is attached here ──────────────────────────────────────
 *
 * The decision and the paperwork justifying it belong together. An auditor
 * asking "on what basis did this leave the plant" should find the answer on the
 * order, not have to walk the challan chain backwards to reconstruct it.
 */

const DECISIONS = ["PENDING", "YES", "HOLD", "NO"];

const SalesOrder = () => mongoose.model("SalesOrder");

/**
 * Records what Sales decided.
 *
 * Reversible in both directions, and deliberately so: a hold placed on Monday
 * because the customer's site was flooded is released on Thursday, and forcing
 * a new order for that would be absurd. What is not reversible is a dispatch
 * that has already happened, and that is refused.
 */
export async function decideDispatch({
  order,
  decision,
  reason,
  plannedFor,
  invoice,
  invoiceNumber,
  attachments,
  actor,
  session,
}) {
  if (!DECISIONS.includes(decision)) {
    throw badRequest(`The dispatch decision must be one of: ${DECISIONS.join(", ")}.`);
  }
  if (order.status === "CANCELLED") {
    throw conflict(`${order.number} is cancelled — there is nothing to dispatch.`);
  }

  /*
   * Once something has physically left, the decision that let it leave is
   * history. Allowing it to be edited afterwards would let the record disagree
   * with the delivery challan, and the challan is the one the customer signed.
   */
  if (order.dispatchStatus === "DISPATCHED" && decision !== "YES") {
    throw conflict(
      `${order.number} has already been dispatched in full. The decision that released it cannot be changed after the fact — ` +
      "record a return or a credit note instead.",
    );
  }

  if (decision === "YES" && !order.confirmedAt) {
    throw conflict(
      `${order.number} has not been confirmed yet. Confirm the order first — releasing dispatch on an unconfirmed order ` +
      "means shipping against something production was never told to build.",
    );
  }

  /* A reason is required for anything other than a straightforward release.
     "Why is this on hold" is the question every follow-up starts with. */
  if (decision !== "YES" && !reason?.trim()) {
    throw badRequest(
      decision === "HOLD"
        ? "A hold needs a reason — it is the first thing anyone chasing this order will ask."
        : "Say why dispatch is not going ahead.",
    );
  }

  const previous = order.dispatchDecision || "PENDING";

  order.dispatchDecision = decision;
  order.dispatchDecisionAt = new Date();
  order.dispatchDecisionBy = actor?._id;
  order.dispatchDecisionReason = reason?.trim() || "";
  if (plannedFor) order.dispatchPlannedFor = new Date(plannedFor);
  if (invoice) order.dispatchInvoice = invoice;
  if (invoiceNumber) order.dispatchInvoiceNumber = invoiceNumber;
  if (attachments?.length) {
    order.dispatchAttachments = [...(order.dispatchAttachments || []), ...attachments];
  }

  order.statusHistory = order.statusHistory || [];
  order.statusHistory.push({
    from: `DISPATCH_${previous}`,
    to: `DISPATCH_${decision}`,
    at: new Date(),
    by: actor?._id,
    byName: actor?.name,
    reason: reason?.trim() || `Dispatch ${decision.toLowerCase()}`,
  });

  await order.save({ session });

  await audit({
    action: decision === "YES" ? "RELEASE" : "UPDATE",
    entityType: "SalesOrder",
    entityId: order._id,
    entityNumber: order.number,
    actor,
    message:
      decision === "YES"
        ? `Dispatch released${order.dispatchInvoiceNumber ? ` against invoice ${order.dispatchInvoiceNumber}` : ""}`
        : `Dispatch set to ${decision}${reason ? ` — ${reason}` : ""}`,
  });

  /*
   * The store is told, because the store is who acts on it. A release nobody is
   * told about is a release that sits until somebody happens to look, which is
   * the gap this whole decision exists to close.
   */
  const storeDesk = await usersWithPermission("inventory.update");
  await notify({
    recipients: [...storeDesk.map((u) => u._id), order.owner].filter(Boolean),
    type: `DISPATCH_${decision}`,
    severity: decision === "YES" ? "SUCCESS" : decision === "HOLD" ? "WARNING" : "INFO",
    title:
      decision === "YES"
        ? `${order.number} — cleared for dispatch`
        : `${order.number} — dispatch ${decision.toLowerCase()}`,
    body:
      decision === "YES"
        ? `${order.customerName || "Customer"}${order.dispatchInvoiceNumber ? ` · invoice ${order.dispatchInvoiceNumber}` : ""}` +
          `${order.dispatchPlannedFor ? ` · planned for ${new Date(order.dispatchPlannedFor).toLocaleDateString("en-IN")}` : ""}`
        : reason,
    entityType: "SalesOrder",
    entityId: order._id,
    entityNumber: order.number,
    link: `/sales/orders/${order._id}`,
    lead: order.lead,
    createdBy: actor,
  });

  return order;
}

/**
 * Whether this order is actually ready to go, all three answers together.
 *
 * Sales asks "can I release this", and the honest answer has three parts: has
 * anyone decided, is there stock in the finished goods store, and is there an
 * invoice. Returning them separately rather than as one boolean means the
 * screen can say which one is missing instead of greying a button out.
 */
export async function dispatchReadiness(orderId) {
  const order = await SalesOrder()
    .findById(orderId)
    .select(
      "number customerName confirmedAt status workflowStatus dispatchDecision dispatchDecisionReason " +
      "dispatchDecisionAt dispatchPlannedFor dispatchStatus dispatchInvoice dispatchInvoiceNumber " +
      "lines._id lines.item lines.description lines.productName lines.quantity lines.deliveredQty",
    )
    .populate("dispatchDecisionBy", "name")
    .populate("dispatchInvoice", "number grandTotal date")
    .lean();

  if (!order) throw badRequest("That order no longer exists.");

  /* Stock, read per line from the finished goods store — the one the quarantine
     gate releases into. A line with nothing there is not dispatchable however
     confidently anyone has decided. */
  const { fg } = await fgs.resolveStores({});
  const lines = [];
  if (fg) {
    const StockBalance = mongoose.model("StockBalance");
    /* One read for every line (it was one query per line — 64 on a 64-panel order; round 117). Every
       batch of the item in the store counts, not only the first one found. */
    const items = [...new Set((order.lines || []).map((l) => l.item).filter((id) => mongoose.isValidObjectId(id)).map(String))];
    const inStore = new Map();
    for (const b of items.length ? await StockBalance.find({ item: { $in: items }, warehouse: fg._id }).select("item quantity").lean() : []) {
      inStore.set(String(b.item), (inStore.get(String(b.item)) || 0) + (Number(b.quantity) || 0));
    }
    for (const line of order.lines || []) {
      const available = inStore.get(String(line.item)) || 0;
      const outstanding = (line.quantity || 0) - (line.deliveredQty || 0);
      lines.push({
        item: line.item,
        description: line.description || line.productName,
        ordered: line.quantity,
        delivered: line.deliveredQty || 0,
        outstanding,
        inFgStore: available,
        short: Math.max(0, outstanding - available),
      });
    }
  }

  const shortLines = lines.filter((l) => l.short > 0);

  return {
    order: {
      _id: order._id,
      number: order.number,
      customerName: order.customerName,
      confirmed: Boolean(order.confirmedAt),
      dispatchStatus: order.dispatchStatus,
    },
    decision: {
      value: order.dispatchDecision || "PENDING",
      reason: order.dispatchDecisionReason,
      at: order.dispatchDecisionAt,
      by: order.dispatchDecisionBy?.name,
      plannedFor: order.dispatchPlannedFor,
    },
    invoice: order.dispatchInvoice
      ? {
          _id: order.dispatchInvoice._id,
          number: order.dispatchInvoice.number || order.dispatchInvoiceNumber,
          amount: order.dispatchInvoice.grandTotal,
        }
      : order.dispatchInvoiceNumber
        ? { number: order.dispatchInvoiceNumber }
        : null,
    stock: {
      fgStoreConfigured: Boolean(fg),
      lines,
      shortLines: shortLines.length,
    },
    /* The three gates, named. A screen showing "not ready" teaches nobody
       anything; "waiting on the finished goods store" sends them somewhere. */
    blockers: [
      !order.confirmedAt && "The order has not been confirmed yet.",
      (order.dispatchDecision || "PENDING") === "PENDING" && "Nobody has decided whether to dispatch.",
      order.dispatchDecision === "HOLD" && `On hold — ${order.dispatchDecisionReason}`,
      order.dispatchDecision === "NO" && `Dispatch declined — ${order.dispatchDecisionReason}`,
      !fg && "No finished goods warehouse is configured for this plant.",
      shortLines.length > 0 &&
        `${shortLines.length} line(s) have nothing in the finished goods store yet — production or inspection is still to finish.`,
      !order.dispatchInvoice && !order.dispatchInvoiceNumber && "No invoice attached to the dispatch.",
    ].filter(Boolean),
  };
}

/** Orders Sales has cleared, for the store's dispatch queue. */
export async function dispatchQueue({ decision = "YES", limit = 50 } = {}) {
  return SalesOrder()
    .find({
      dispatchDecision: decision,
      dispatchStatus: { $ne: "DISPATCHED" },
      status: { $ne: "CANCELLED" },
    })
    .select("number customerName grandTotal dispatchDecision dispatchDecisionReason dispatchPlannedFor dispatchInvoiceNumber dispatchStatus confirmedAt")
    .sort({ dispatchPlannedFor: 1, confirmedAt: 1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .lean();
}

export default { decideDispatch, dispatchReadiness, dispatchQueue };
