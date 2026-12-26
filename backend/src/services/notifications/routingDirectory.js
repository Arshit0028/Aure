import mongoose from "mongoose";
import { EVENTS } from "./events.js";
import { usersWithPermission } from "./recipients.js";
import { isPrivateOutcome, plantAllows } from "./audiencePolicy.js";
import { currentPlantScope, unrestrictedRoles } from "../../tenancy/plantScope.js";
import { expand, withImplied } from "../../utils/permissions.js";

/**
 * Transparent Notification Routing Directory ("Who gets which notification & why").
 *
 * One honest source of truth built directly on top of `EVENTS` and the same
 * permission + plant-access resolution used by `recipients.js`.
 *
 * - Every signed-in user sees every workflow notification rule in plain English
 *   and whether *they* receive it (and why).
 * - Admins / HR (`admin.read` or `hr.read`) also see the exact live list of
 *   people in the current plant who match each rule — eliminating all guesswork.
 */

export const DESK_LABELS = {
  approvals: "Approvals",
  purchase: "Purchase",
  inventory: "Store",
  gate: "Gate",
  sales: "Sales",
  production: "Production",
  quality: "Quality",
  design: "Design & Costing",
  costing: "Costing",
  dispatch: "Dispatch",
  accounts: "Finance",
  hr: "HR",
  projects: "Projects",
  maintenance: "Maintenance",
  admin: "Administration",
};

const CATALOGUE = [
  /* Approvals */
  { key: "Approval.requested", desk: "approvals", title: "Approval requested", trigger: "A document enters an approval step", audienceKind: "ASSIGNED", permissions: [], whoSummary: "Configured step approver(s) for that policy", channel: "In-app bell · Phone push (Urgent/High)" },
  { key: "Approval.stepPassed", desk: "approvals", title: "Moved to next approval step", trigger: "An earlier approver approved and forwarded to the next step", audienceKind: "ASSIGNED", permissions: [], whoSummary: "Next-step approver(s) on the approval policy", channel: "In-app bell" },
  { key: "Approval.decided", desk: "approvals", title: "Approval decision (Approved / Rejected)", trigger: "Final approval decision is made on a submitted document", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Only the person who submitted the request (private)", channel: "In-app bell" },

  /* Purchase */
  { key: "MaterialRequest.submitted", desk: "purchase", title: "Purchase requisition submitted", trigger: "Store or production submits a Material Request", audienceKind: "ACTION", permissions: ["purchase.approve", "purchase.update"], whoSummary: "Assigned buyer (if picked), else Purchase desk (`purchase.approve`, `purchase.update`)", channel: "In-app bell" },
  { key: "MaterialRequest.assigned", desk: "purchase", title: "Purchase requisition assigned", trigger: "A requisition is assigned to a specific buyer", audienceKind: "ASSIGNED", permissions: [], whoSummary: "Assigned buyer + requisition creator", channel: "In-app bell" },
  { key: "MaterialRequest.approved", desk: "purchase", title: "Requisition approved", trigger: "Purchase requisition is approved", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Only the person who submitted the requisition (private)", channel: "In-app bell" },
  { key: "MaterialRequest.rejected", desk: "purchase", title: "Requisition rejected", trigger: "Purchase requisition is rejected", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Only the person who submitted the requisition (private)", channel: "In-app bell" },
  { key: "MaterialRequest.returned", desk: "purchase", title: "Requisition returned to store", trigger: "Purchase sends a requisition back for correction", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Only the person who submitted the requisition (private)", channel: "In-app bell" },
  { key: "Rfq.raised", desk: "purchase", title: "RFQ raised", trigger: "A new Request for Quotation is created", audienceKind: "FYI", permissions: ["purchase.read"], whoSummary: "Purchase team (`purchase.read`)", channel: "In-app bell" },
  { key: "PurchaseOrder.submitted", desk: "purchase", title: "Purchase Order submitted for approval", trigger: "Buyer submits a draft Purchase Order", audienceKind: "ACTION", permissions: ["purchase.approve"], whoSummary: "Purchase approvers (`purchase.approve`)", channel: "In-app bell" },
  { key: "PurchaseOrder.approved", desk: "purchase", title: "Purchase Order approved", trigger: "Purchase Order receives final approval", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Only the buyer who submitted the PO (private)", channel: "In-app bell" },
  { key: "PurchaseOrder.amended", desk: "purchase", title: "Purchase Order amended", trigger: "An approved PO is revised (quantities, rates, or terms)", audienceKind: "FYI", permissions: ["purchase.approve", "inventory.read"], whoSummary: "Purchase approvers & Store (`purchase.approve`, `inventory.read`)", channel: "In-app bell" },
  { key: "PurchaseOrder.cancelled", desk: "purchase", title: "Purchase Order cancelled", trigger: "An open PO is cancelled", audienceKind: "ALERT", permissions: ["purchase.read", "inventory.read"], whoSummary: "Purchase & Store (`purchase.read`, `inventory.read`)", channel: "In-app bell" },

  /* Store & Gate */
  { key: "Grn.received", desk: "inventory", title: "Goods received (GRN pending QC)", trigger: "Store creates a GRN requiring incoming inspection", audienceKind: "ACTION", permissions: ["quality.update"], whoSummary: "Quality inspectors (`quality.update`)", channel: "In-app bell" },
  { key: "Grn.qcDecided", desk: "inventory", title: "GRN QC completed", trigger: "Quality approves or partially accepts a GRN", audienceKind: "ACTION", permissions: ["inventory.post"], whoSummary: "Store keepers who post GRNs (`inventory.post`)", channel: "In-app bell" },
  { key: "Grn.posted", desk: "inventory", title: "GRN posted into stock", trigger: "Store posts received material into warehouse stock", audienceKind: "FYI", permissions: ["purchase.read", "production.read"], whoSummary: "Purchase & Production (`purchase.read`, `production.read`)", channel: "In-app bell" },
  { key: "Grn.serviceCompleted", desk: "accounts", title: "Service PO work completed", trigger: "Service completion is recorded on a Service PO", audienceKind: "ACTION", permissions: ["accounts.create", "accounts.post"], whoSummary: "Finance billing team (`accounts.create`, `accounts.post`)", channel: "In-app bell" },
  { key: "StoreRequisition.toIssue", desk: "inventory", title: "Store requisition ready to issue", trigger: "Shop floor submits a material issue requisition", audienceKind: "ACTION", permissions: ["inventory.post", "inventory.approve"], whoSummary: "Store approvers / issuers (`inventory.approve` or `inventory.post`)", channel: "In-app bell" },
  { key: "StoreRequisition.issued", desk: "inventory", title: "Material issued from store", trigger: "Store issues requested stock", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Person who raised the store requisition", channel: "In-app bell" },
  { key: "Item.belowReorder", desk: "inventory", title: "Low stock alert (below reorder level)", trigger: "Stock movement drops available qty at or below reorder level", audienceKind: "ALERT", permissions: ["purchase.create"], whoSummary: "Purchase buyers (`purchase.create`)", channel: "In-app bell · Phone push" },
  { key: "Stock.discrepancy", desk: "inventory", title: "Stock discrepancy detected", trigger: "Physical count or stock check finds variance", audienceKind: "ALERT", permissions: ["inventory.approve", "inventory.post"], whoSummary: "Store leads (`inventory.approve`, `inventory.post`)", channel: "In-app bell · Phone push" },
  { key: "GatePass.released", desk: "gate", title: "Gate pass released by store", trigger: "Store releases outward RGP/NRGP material for approval", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Gate pass creator (plus configured approval policy approvers)", channel: "In-app bell" },
  { key: "GatePass.returnOverdue", desk: "gate", title: "Returnable gate pass (RGP) overdue", trigger: "Returnable material passes its due-back date", audienceKind: "ALERT", permissions: ["inventory.post"], whoSummary: "Store keepers (`inventory.post`)", channel: "In-app bell · Phone push" },
  { key: "GatePass.returnEscalated", desk: "gate", title: "Overdue RGP escalated", trigger: "Repeatedly overdue returnable material escalates", audienceKind: "ALERT", permissions: ["inventory.approve"], whoSummary: "Store approvers (`inventory.approve`)", channel: "In-app bell · Phone push" },
  { key: "GatePass.returnOverdueAccounts", desk: "accounts", title: "Overdue RGP flagged to Finance", trigger: "High-value overdue returnable gate pass alerts Accounts", audienceKind: "ALERT", permissions: ["accounts.post"], whoSummary: "Finance accountants (`accounts.post`)", channel: "In-app bell" },
  { key: "GatePass.returnEscalatedAccounts", desk: "accounts", title: "Overdue RGP escalated to Finance Head", trigger: "Escalated overdue returnable gate pass", audienceKind: "ALERT", permissions: ["accounts.approve"], whoSummary: "Finance approvers (`accounts.approve`)", channel: "In-app bell · Phone push" },

  /* Sales & Complaints */
  { key: "Quotation.submitted", desk: "sales", title: "Quotation submitted for approval", trigger: "Sales submits a customer quotation", audienceKind: "ACTION", permissions: ["sales.approve"], whoSummary: "Sales approvers (`sales.approve`)", channel: "In-app bell" },
  { key: "Quotation.approved", desk: "sales", title: "Quotation approved", trigger: "Quotation clears approval", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Only the salesperson who submitted it (private)", channel: "In-app bell" },
  { key: "Quotation.accepted", desk: "sales", title: "Customer accepted quotation", trigger: "Customer approves quotation to convert to order", audienceKind: "ASSIGNED", permissions: [], whoSummary: "Quotation owner & creator", channel: "In-app bell" },
  { key: "SalesOrder.confirmed", desk: "sales", title: "Sales Order confirmed", trigger: "Sales Order is confirmed for execution", audienceKind: "ACTION", permissions: ["production.create", "inventory.read"], whoSummary: "Production planners & Store (`production.create`, `inventory.read`)", channel: "In-app bell" },
  { key: "Complaint.raised", desk: "sales", title: "Customer complaint logged", trigger: "A new customer complaint is filed", audienceKind: "ACTION", permissions: ["sales.update"], whoSummary: "Sales team (`sales.update`)", channel: "In-app bell · Phone push" },
  { key: "Complaint.assigned", desk: "sales", title: "Complaint assigned", trigger: "Complaint is assigned to an owner", audienceKind: "ASSIGNED", permissions: [], whoSummary: "Assigned complaint owner + creator", channel: "In-app bell" },
  { key: "Complaint.resolved", desk: "sales", title: "Complaint resolved", trigger: "Resolution is recorded on a complaint", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Complaint creator", channel: "In-app bell" },
  { key: "Complaint.reopened", desk: "sales", title: "Complaint reopened", trigger: "Customer returns on a resolved complaint", audienceKind: "ALERT", permissions: [], whoSummary: "Assigned owner + complaint creator", channel: "In-app bell · Phone push" },

  /* Production, Design & Costing */
  { key: "WorkOrder.movedToProduction", desk: "production", title: "Work Order moved to production", trigger: "Work order needs material staging from Store", audienceKind: "ACTION", permissions: ["inventory.update"], whoSummary: "Store team (`inventory.update`)", channel: "In-app bell" },
  { key: "WorkOrder.releasedToProduction", desk: "production", title: "Work Order released to shop floor", trigger: "Work order is cleared to start manufacturing", audienceKind: "FYI", permissions: ["production.read", "inventory.read"], whoSummary: "Production & Store (`production.read`, `inventory.read`)", channel: "In-app bell" },
  { key: "WorkOrder.materialShortage", desk: "production", title: "Work Order material shortage", trigger: "Required BOM material is short in stock", audienceKind: "ALERT", permissions: ["purchase.create", "inventory.update"], whoSummary: "Purchase & Store (`purchase.create`, `inventory.update`)", channel: "In-app bell · Phone push" },
  { key: "WorkOrder.materialIssued", desk: "production", title: "Work Order material issued", trigger: "Store completes issuing BOM components", audienceKind: "FYI", permissions: ["production.update"], whoSummary: "Production supervisors (`production.update`)", channel: "In-app bell" },
  { key: "WorkOrder.productionComplete", desk: "production", title: "Production completed", trigger: "Shop floor completes all work order output", audienceKind: "ACTION", permissions: ["quality.update", "production.approve"], whoSummary: "Quality & Production leads (`quality.update`, `production.approve`)", channel: "In-app bell" },
  { key: "WorkOrder.sentToInspection", desk: "quality", title: "Work Order sent to QC inspection", trigger: "Finished assembly is handed over for final QC", audienceKind: "ACTION", permissions: ["quality.update", "quality.approve"], whoSummary: "Quality team (`quality.update`, `quality.approve`)", channel: "In-app bell" },
  { key: "WorkOrder.qcPassed", desk: "quality", title: "Work Order passed QC", trigger: "Final inspection passes", audienceKind: "ACTION", permissions: ["inventory.post", "accounts.create"], whoSummary: "Store FG receipt & Finance invoicing (`inventory.post`, `accounts.create`)", channel: "In-app bell" },
  { key: "WorkOrder.sentToAccounts", desk: "accounts", title: "Work Order sent to Accounts for invoicing", trigger: "Completed order is ready to bill customer", audienceKind: "ACTION", permissions: ["accounts.create", "accounts.update"], whoSummary: "Finance billing team (`accounts.create`, `accounts.update`)", channel: "In-app bell" },
  { key: "WorkOrder.releasedToFg", desk: "dispatch", title: "Finished goods released to Dispatch", trigger: "FG stock is released for customer shipment", audienceKind: "ACTION", permissions: ["dispatch.create", "sales.read"], whoSummary: "Dispatch & Sales (`dispatch.create`, `sales.read`)", channel: "In-app bell" },
  { key: "Bom.submitted", desk: "design", title: "BOM submitted for approval", trigger: "Engineering submits a Bill of Materials", audienceKind: "ACTION", permissions: ["production.approve", "design.update"], whoSummary: "Production approvers & Design (`production.approve`, `design.update`)", channel: "In-app bell" },
  { key: "Bom.activated", desk: "design", title: "BOM activated", trigger: "Approved BOM becomes active for production", audienceKind: "FYI", permissions: ["production.create", "inventory.read", "purchase.read"], whoSummary: "Production, Store & Purchase", channel: "In-app bell" },
  { key: "CostingRequest.submitted", desk: "design", title: "Costing request submitted", trigger: "Sales requests engineering/costing estimate", audienceKind: "ACTION", permissions: ["costing.update"], whoSummary: "Costing team (`costing.update`)", channel: "In-app bell" },
  { key: "CostingRequest.sent", desk: "design", title: "Costing estimate sent back", trigger: "Costing finishes and returns pricing to Sales", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Salesperson who requested the costing", channel: "In-app bell" },

  /* Quality */
  { key: "Inspection.failed", desk: "quality", title: "QC inspection failed", trigger: "Incoming or final inspection records rejection", audienceKind: "ALERT", permissions: ["quality.approve", "production.update"], whoSummary: "Quality approvers & Production (`quality.approve`, `production.update`)", channel: "In-app bell · Phone push" },
  { key: "Inspection.passed", desk: "quality", title: "QC inspection passed", trigger: "Inspection clears material for stock", audienceKind: "ACTION", permissions: ["inventory.post"], whoSummary: "Store keepers (`inventory.post`)", channel: "In-app bell" },
  { key: "Ncr.raised", desk: "quality", title: "Non-Conformance Report (NCR) raised", trigger: "Quality opens a formal NCR", audienceKind: "ALERT", permissions: ["quality.approve", "production.update"], whoSummary: "Quality approvers & Production (`quality.approve`, `production.update`)", channel: "In-app bell · Phone push" },

  /* Dispatch & Finance */
  { key: "DeliveryChallan.posted", desk: "dispatch", title: "Delivery challan posted", trigger: "Dispatch issues a delivery challan", audienceKind: "ACTION", permissions: ["accounts.create", "sales.read"], whoSummary: "Finance invoicing & Sales (`accounts.create`, `sales.read`)", channel: "In-app bell" },
  { key: "SalesInvoice.posted", desk: "accounts", title: "Sales invoice posted", trigger: "Finance posts customer tax invoice", audienceKind: "ACTION", permissions: ["dispatch.create", "accounts.read"], whoSummary: "Dispatch (clears gate-out) & Finance (`dispatch.create`, `accounts.read`)", channel: "In-app bell" },
  { key: "SalesInvoice.overdue", desk: "accounts", title: "Customer invoice overdue", trigger: "Unpaid sales invoice crosses its due date", audienceKind: "ALERT", permissions: ["accounts.read", "sales.read"], whoSummary: "Finance & Sales (`accounts.read`, `sales.read`)", channel: "In-app bell · Phone push" },
  { key: "Shipment.dispatched", desk: "dispatch", title: "Shipment dispatched out of gate", trigger: "Vehicle exits gate with customer goods", audienceKind: "FYI", permissions: ["sales.read", "accounts.read"], whoSummary: "Sales & Finance (`sales.read`, `accounts.read`)", channel: "In-app bell" },
  { key: "VendorBill.accountsHandoff", desk: "accounts", title: "PO payment-term / Vendor Bill sent to Accounts", trigger: "PO milestone bill or rate-variance bill is forwarded to Accounts", audienceKind: "ACTION", permissions: ["accounts.read", "accounts.post"], whoSummary: "Finance Accounts Inbox (`accounts.read`, `accounts.post`) + auto-email to accounts@nemrgroup.com", channel: "In-app inbox · Auto-email (accounts@nemrgroup.com)" },

  /* HR */
  { key: "LeaveRequest.applied", desk: "hr", title: "Leave request submitted", trigger: "An employee submits a leave application", audienceKind: "ACTION", permissions: ["hr.approve"], whoSummary: "Reporting manager + HR approvers (`hr.approve`)", channel: "In-app bell" },
  { key: "LeaveRequest.decided", desk: "hr", title: "Leave approved or rejected", trigger: "HR or manager decides a leave request", audienceKind: "PRIVATE_OUTCOME", permissions: [], whoSummary: "Only the employee who applied (private)", channel: "In-app bell" },

  /* Administration */
  { key: "User.accessChanged", desk: "admin", title: "User role or plant access changed", trigger: "Administrator updates a user's roles or plant assignment", audienceKind: "ALERT", permissions: ["admin.read"], whoSummary: "Administrators (`admin.read`, excluding actor)", channel: "In-app bell" },
  { key: "User.googleSignInRequested", desk: "admin", title: "Google sign-in access requested", trigger: "New user requests Google Workspace sign-in approval", audienceKind: "ACTION", permissions: ["admin.update"], whoSummary: "System administrators (`admin.update`)", channel: "In-app bell" },
];

const BY_KEY = new Map(CATALOGUE.map((c) => [c.key, c]));

/**
 * Computes a short, plain-English "Why you received this" label for any inbox row.
 */
export function reasonForNotification(row = {}) {
  const type = String(row.type || "");
  const entry = BY_KEY.get(type);
  if (entry) {
    if (entry.audienceKind === "PRIVATE_OUTCOME") return { audienceKind: "PRIVATE_OUTCOME", reasonLabel: "Your request" };
    if (entry.audienceKind === "ASSIGNED") return { audienceKind: "ASSIGNED", reasonLabel: "Assigned to you" };
    if (entry.audienceKind === "ACTION") return { audienceKind: "ACTION", reasonLabel: "Action needed" };
    if (entry.audienceKind === "ALERT") return { audienceKind: "ALERT", reasonLabel: "Alert" };
    return { audienceKind: "FYI", reasonLabel: "Update" };
  }
  if (isPrivateOutcome(type) || /decided|approved|rejected|returned/i.test(type)) {
    return { audienceKind: "PRIVATE_OUTCOME", reasonLabel: "Your request" };
  }
  if (/assign|handoff/i.test(type)) {
    return { audienceKind: "ASSIGNED", reasonLabel: "Assigned / Handoff" };
  }
  if (row.severity === "CRITICAL" || row.severity === "WARNING" || /overdue|shortage|fail|breach/i.test(type)) {
    return { audienceKind: "ALERT", reasonLabel: "Alert" };
  }
  if (/submitted|requested|toIssue|received|qcDecided/i.test(type)) {
    return { audienceKind: "ACTION", reasonLabel: "Action needed" };
  }
  return { audienceKind: "FYI", reasonLabel: "Update" };
}

/**
 * Builds the live Notification Routing Directory for the signed-in user.
 * Includes exact live plant users per event ONLY when the caller holds `admin.read` or `hr.read`.
 */
export async function buildRoutingDirectory(user, { desk } = {}) {
  const userPerms = user?.permissionSet instanceof Set ? user.permissionSet : new Set();
  const canSeeRoster = userPerms.has("admin.read") || userPerms.has("hr.read");
  const scope = await currentPlantScope().catch(() => null);
  const scopePlantIds = scope?.ids?.length ? scope.ids.map(String) : null;

  /* Include any EVENTS key not listed explicitly in CATALOGUE so the directory never goes stale. */
  const allEntries = [...CATALOGUE];
  for (const key of Object.keys(EVENTS)) {
    if (BY_KEY.has(key)) continue;
    const entity = EVENTS[key]?.entityType || key.split(".")[0];
    allEntries.push({
      key,
      desk: String(entity).toLowerCase().includes("sales") || String(entity).toLowerCase().includes("order") ? "sales" : "admin",
      title: key.replace(".", " · ").replace(/([A-Z])/g, " $1").trim(),
      trigger: `Triggered when ${key} occurs`,
      audienceKind: isPrivateOutcome(key) ? "PRIVATE_OUTCOME" : "FYI",
      permissions: [],
      whoSummary: isPrivateOutcome(key) ? "Only the requester (private)" : "Dynamic record participants",
      channel: "In-app bell",
    });
  }

  const filtered = desk ? allEntries.filter((e) => e.desk === desk) : allEntries;

  /* Batch-resolve unique permissions once for Admins/HR to show real live people in this plant. */
  const permUsers = new Map();
  if (canSeeRoster) {
    const uniquePerms = [...new Set(filtered.flatMap((e) => e.permissions || []))];
    const Access = mongoose.models.UserPlantAccess;
    const Role = mongoose.models.Role;
    const [rawLists, allAccess, allRoles] = await Promise.all([
      Promise.all(uniquePerms.map(async (p) => [p, await usersWithPermission(p).catch(() => [])])),
      Access ? Access.find({}).select("user allPlants plants").lean() : [],
      Role ? Role.find({}).select("_id code name permissions").lean() : [],
    ]);
    const accessByUser = new Map(allAccess.map((a) => [String(a.user), a]));
    const roleById = new Map(allRoles.map((r) => [String(r._id), r]));
    const unrestricted = unrestrictedRoles();

    for (const [perm, users] of rawLists) {
      const eligible = [];
      for (const u of users) {
        const assigned = (u.roles || []).map((id) => roleById.get(String(id))).filter(Boolean);
        const roleCodes = assigned.map((r) => r.code);
        const pset = withImplied(expand([...(u.extraPermissions || []), ...assigned.flatMap((r) => r.permissions || [])]));
        for (const d of u.deniedPermissions || []) pset.delete(d);
        if (scopePlantIds && !pset.has("admin.update")) {
          const acc = accessByUser.get(String(u._id));
          const allowedHere = scopePlantIds.some((pid) => plantAllows(acc, roleCodes, pid, unrestricted));
          if (!allowedHere) continue;
        }
        eligible.push({
          id: String(u._id),
          name: u.name,
          email: /\.invalid$/i.test(u.email || "") ? null : u.email,
          roles: assigned.map((r) => r.name || r.code),
        });
      }
      permUsers.set(perm, eligible);
    }
  }

  const rows = filtered.map((e) => {
    const matchedPerms = (e.permissions || []).filter((p) => userPerms.has(p));
    let youReceive = "NO";
    let whyYouReceive = "Not assigned to your role";
    if (e.audienceKind === "PRIVATE_OUTCOME") {
      youReceive = "WHEN_REQUESTER";
      whyYouReceive = "Only when you submit or raise the document";
    } else if (e.audienceKind === "ASSIGNED" && !(e.permissions || []).length) {
      youReceive = "WHEN_ASSIGNED";
      whyYouReceive = "Only when assigned to you or you are the step approver";
    } else if (matchedPerms.length > 0) {
      youReceive = "YES";
      whyYouReceive = `You have ${matchedPerms.join(", ")}`;
    } else if (!(e.permissions || []).length) {
      youReceive = "WHEN_ASSIGNED";
      whyYouReceive = "Only when you are directly linked to the record";
    }

    let liveRecipients = undefined;
    if (canSeeRoster && (e.permissions || []).length) {
      const seen = new Map();
      for (const p of e.permissions) {
        for (const u of permUsers.get(p) || []) {
          if (!seen.has(u.id)) seen.set(u.id, u);
        }
      }
      liveRecipients = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
    }

    return {
      key: e.key,
      desk: e.desk,
      deskLabel: DESK_LABELS[e.desk] || e.desk,
      title: e.title,
      trigger: e.trigger,
      audienceKind: e.audienceKind,
      whoSummary: e.whoSummary,
      permissions: e.permissions || [],
      channel: e.channel,
      youReceive,
      whyYouReceive,
      ...(canSeeRoster ? { liveRecipients: liveRecipients || [] } : {}),
    };
  });

  const summary = {
    totalRules: rows.length,
    alwaysForYou: rows.filter((r) => r.youReceive === "YES").length,
    conditionalForYou: rows.filter((r) => r.youReceive === "WHEN_REQUESTER" || r.youReceive === "WHEN_ASSIGNED").length,
    canSeeRoster,
  };

  return {
    summary,
    principles: [
      "Role-driven: Notifications go strictly to people holding the permission to act (e.g. purchase.approve, inventory.post), filtered to the document's plant and shopfloor.",
      "Private outcomes: Approvals, rejections, and returns go ONLY to the person who submitted the request — never broadcast to everyone.",
      "Zero self-noise: You are never notified for an action you just performed yourself.",
    ],
    rows,
  };
}

export default { DESK_LABELS, reasonForNotification, buildRoutingDirectory };
