import {
  fmtMoneyPlain,
  fmtDatePlain,
} from "../../services/notifications/format.js";

/**
 * The event catalogue.
 *
 * One entry per thing that happens to a document, and each entry answers four
 * questions: who needs to know, what does the subject line say, what does the
 * body say, and does a PDF go with it.
 *
 * Keeping this as data rather than scattering `sendMail` calls through the
 * services has one practical payoff. When somebody asks "what does the system
 * email, and to whom?" — and in an audited plant somebody eventually does —
 * the answer is this file, not a grep.
 *
 * Subject lines lead with the document number because that is what people search
 * their inbox for six weeks later. They do not lead with the module name, which
 * is the same on every mail and so carries no information.
 *
 * `attach` names a PDF the notification layer generates. Where no meaningful
 * printed form exists — a rejection, say — it is omitted rather than attaching
 * a document the recipient has no use for.
 */

const line = (label, value) => (value ? `${label}: ${value}` : null);

/*
 * Management's copy.
 *
 * `admin.read` resolves to exactly ADMIN, PLANT_HEAD and MANAGEMENT — nobody
 * else holds it — so it is the audience this plant means by "management", and
 * it stays correct if those roles change without anyone editing this file.
 *
 * On the cc line, never the to line. The desk that has to act is the
 * addressee; management is being kept informed. Put them in `to` and the
 * person who actually has to do something is one of six names in a header.
 *
 * Used only on the milestones that matter to the business — a work order
 * reaching the floor, leaving it, passing quality, being invoiced, and
 * shipping. Not on every stage nudge: a management inbox that gets everything
 * is a management inbox nobody reads.
 */
const MANAGEMENT = ["admin.read"];

/* What is still out on an overdue returnable gate pass, for its reminders. */
const pendingText = (d) => (d.pending || []).slice(0, 6).map((l) => `${l.sku || l.name} × ${l.outstanding}${l.uom ? ` ${l.uom}` : ""}${l.returned ? ` (of ${l.quantity}, ${l.returned} back)` : ""}`).join("; ") + ((d.pending || []).length > 6 ? `; +${d.pending.length - 6} more` : "");
const gatePassOverdueText = (d) =>
  `${d.partyName} has not returned material sent on ${d.number}. Due back ${fmtDatePlain(d.dueDate)} — ${d.daysOverdue} day${d.daysOverdue === 1 ? "" : "s"} overdue. Still out: ${pendingText(d)}${d.pendingValue ? ` (book value ${fmtMoneyPlain(d.pendingValue)})` : ""}.`;
const gatePassOverdueFacts = (d) => [
  line("Gate pass", d.number),
  line("Party", d.partyName),
  line("Still out", pendingText(d)),
  line("Due date", fmtDatePlain(d.dueDate)),
  line("Overdue by", `${d.daysOverdue} day(s)`),
  line("Reminder", d.reminderNo ? `No. ${d.reminderNo}${d.escalated ? " — escalated" : ""}` : null),
];

export const EVENTS = {
  'OrderInquiry.statusChanged':{entityType:'OrderInquiry',subject:d=>d.notificationTitle,intro:d=>d.notificationBody,recipients:d=>({to:d.notificationRecipients||[]}),action:d=>({label:'Open request',path:d.notificationLink})},
  'SalesOrder.designStatusChanged':{entityType:'SalesOrder',subject:d=>d.notificationTitle,intro:d=>d.notificationBody,recipients:d=>({to:d.notificationRecipients||[]}),action:d=>({label:'Open design work',path:d.notificationLink})},
  /* ------------------------------ Complaints ------------------------------ */

  "Complaint.raised": {
    entityType: "Complaint",
    subject: (d) => `${d.number} — complaint from ${d.customerName || "a customer"}`,
    /* The sales desk owns the response; quality is told so a repeat fault is
       visible outside sales without anyone having to forward an email. */
    recipients: (d, ctx) => ({ to: ["sales.update"], cc: ["quality.read", ctx.actor?._id], exclude: [] }),
    intro: (d) => `A customer complaint has been logged. Nobody owns it until it is assigned.`,
    facts: (d) => [
      line("Complaint", d.number),
      line("Severity", d.severity),
      line("Category", String(d.category || "").replace(/_/g, " ").toLowerCase()),
      line("About", d.title),
      line("Order", d.salesOrderNumber),
    ],
    action: (d) => ({ label: "Open the complaint", path: `/sales/complaints/${d._id}` }),
  },

  "Complaint.assigned": {
    entityType: "Complaint",
    subject: (d) => `${d.number} — complaint assigned to you`,
    recipients: (d) => ({ to: [String(d.assignedTo || "")].filter(Boolean), cc: [d.createdBy] }),
    intro: () => `This complaint is yours to answer.`,
    facts: (d) => [
      line("Complaint", d.number),
      line("About", d.title),
      line("Severity", d.severity),
      line("Answer by", fmtDatePlain(d.dueOn)),
    ],
    action: (d) => ({ label: "Open the complaint", path: `/sales/complaints/${d._id}` }),
  },

  "Complaint.resolved": {
    entityType: "Complaint",
    subject: (d) => `${d.number} resolved — ${String(d.resolution?.action || "").replace(/_/g, " ").toLowerCase()}`,
    recipients: (d, ctx) => ({ to: [d.createdBy].filter(Boolean), cc: ["sales.update", ctx.actor?._id] }),
    intro: () => `A resolution has been recorded. The complaint is not closed until somebody confirms the customer accepted it.`,
    facts: (d) => [
      line("Complaint", d.number),
      line("What was done", String(d.resolution?.action || "").replace(/_/g, " ").toLowerCase()),
      line("Root cause", d.resolution?.rootCause),
    ],
    action: (d) => ({ label: "Open the complaint", path: `/sales/complaints/${d._id}` }),
  },

  "Complaint.reopened": {
    entityType: "Complaint",
    subject: (d) => `${d.number} reopened — the customer came back`,
    recipients: (d, ctx) => ({ to: [d.assignedTo, d.createdBy].filter(Boolean), cc: ["sales.update", "quality.read"] }),
    intro: () => `This complaint was resolved and has been reopened.`,
    facts: (d) => [line("Complaint", d.number), line("About", d.title), line("Severity", d.severity)],
    action: (d) => ({ label: "Open the complaint", path: `/sales/complaints/${d._id}` }),
  },

  "Complaint.closed": {
    entityType: "Complaint",
    subject: (d) => `${d.number} closed`,
    recipients: (d, ctx) => ({ to: [d.createdBy].filter(Boolean), cc: [ctx.actor?._id] }),
    intro: () => `The complaint is closed.`,
    facts: (d) => [
      line("Complaint", d.number),
      line("Customer satisfied", d.customerSatisfied === null ? "" : d.customerSatisfied ? "Yes" : "No"),
    ],
    action: (d) => ({ label: "Open the complaint", path: `/sales/complaints/${d._id}` }),
  },

  "Complaint.rejected": {
    entityType: "Complaint",
    subject: (d) => `${d.number} not accepted`,
    recipients: (d) => ({ to: [d.createdBy, d.assignedTo].filter(Boolean), cc: [] }),
    intro: (d) => `This complaint was not accepted: ${d.rejectedReason || ""}`,
    facts: (d) => [line("Complaint", d.number), line("Reason", d.rejectedReason)],
    action: (d) => ({ label: "Open the complaint", path: `/sales/complaints/${d._id}` }),
  },

  /* ------------------------------ Gate passes ----------------------------- */

  "GatePass.released": {
    entityType: "GatePass",
    subject: (d) => `${d.number} — material released, awaiting approval`,
    /* The approver decided by the approval policy is told by the approval
       engine itself; this tells the person who raised it that the store has
       done its part, which is what they are waiting on. */
    recipients: (d, ctx) => ({ to: [d.createdBy].filter(Boolean), cc: ["inventory.approve", ctx.actor?._id] }),
    intro: () => `The store has released the material on this gate pass. It can now be approved, and nothing leaves the gate until it is.`,
    facts: (d) => [
      line("Gate pass", d.number),
      line("Type", d.type),
      line("Going to", d.party?.name),
      line("Lines", String(d.lines?.length || 0)),
    ],
    action: (d) => ({ label: "Open the gate pass", path: `/store/gate-passes/${d._id}` }),
  },


  /* ----------------------------- Requisition ----------------------------- */

  "MaterialRequest.submitted": {
    entityType: "MaterialRequest",
    subject: (d) => (d.assignment?.to
      ? `${d.number} — purchase requisition assigned to you for review`
      : `${d.number} — purchase requisition awaiting your approval`),
    /* Everyone who can decide it: the purchase desk reviews with purchase.update when no approval
       policy applies (the decision route takes purchase.approve or purchase.update). Sending it to
       purchase.approve alone left the purchase team untold, so submitted PRs sat unanswered. */
    /* Assigned to a buyer: that buyer acts, the purchase manager is kept informed. Unassigned: the
       whole desk (the manager assigns it). */
    recipients: (d, ctx) => (d.assignment?.to
      ? { to: [String(d.assignment.to?._id || d.assignment.to)], cc: ["purchase.approve", d.createdBy, ctx.actor?._id], exclude: [] }
      : { to: ["purchase.approve", "purchase.update"], cc: [d.createdBy, ctx.actor?._id], exclude: [] }),
    attach: "MaterialRequest",
    intro: (d) => (d.assignment?.to
      ? `The store has sent a purchase requisition to ${d.assignment.toName || "a buyer"}. It is in My assigned requisitions; nothing can be ordered against it until it is reviewed.`
      : `A purchase requisition has been sent for approval. Nothing can be ordered against it until it clears.`),
    facts: (d) => [
      line("Requisition", d.number),
      line("Assigned to", d.assignment?.toName),
      line("Raised against", d.workOrderNumber),
      line("For sales order", d.salesOrder?.number),
      line("Lines", String(d.lines?.length || 0)),
      line("Needed by", fmtDatePlain(d.requiredBy)),
      line("Priority", d.priority),
    ],
    action: (d) => ({
      label: "Review the requisition",
      path: `/workflow/requisitions/${d._id}`, // opens each reader's own desk (store or purchase)
    }),
  },

  "MaterialRequest.assigned": {
    entityType: "MaterialRequest",
    subject: (d) => `${d.number} — purchase requisition assigned to you`,
    recipients: (d) => ({ to: [String(d.assignment?.to?._id || d.assignment?.to || "")].filter(Boolean), cc: [d.createdBy] }),
    attach: "MaterialRequest",
    intro: (d) => `${d.assignment?.byName || "The store"} assigned this purchase requisition to you. It is in My assigned requisitions on the purchase desk.`,
    facts: (d) => [
      line("Requisition", d.number),
      line("Raised against", d.workOrderNumber),
      line("Needed by", fmtDatePlain(d.requiredBy)),
      line("Note", d.assignment?.note),
    ],
  },
  "MaterialRequest.approved": {
    entityType: "MaterialRequest",
    subject: (d) => `${d.number} approved — ready to purchase`,
    recipients: (d) => ({ to: [d.submittedBy || d.requestedBy].filter(Boolean), cc: [], privateOutcome: true }),
    attach: "MaterialRequest",
    intro: () =>
      "The requisition below has been approved. An enquiry or a purchase order can now be raised against it.",
    facts: (d) => [
      line("Requisition", d.number),
      line("Raised against", d.workOrderNumber),
      line("Needed by", fmtDatePlain(d.requiredBy)),
    ],
    action: (d) => ({
      label: "Open the requisition",
      path: `/workflow/requisitions/${d._id}`, // opens each reader's own desk (store or purchase)
    }),
  },

  "MaterialRequest.rejected": {
    entityType: "MaterialRequest",
    subject: (d) => `${d.number} was not approved`,
    recipients: (d) => ({ to: [d.submittedBy || d.requestedBy].filter(Boolean), cc: [], privateOutcome: true }),
    intro: (d, ctx) =>
      `The requisition was rejected${ctx.comment ? `: ${ctx.comment}` : "."} Revise it and resubmit rather than raising a new one, so the history stays in one place.`,
    facts: (d) => [
      line("Requisition", d.number),
      line("Raised against", d.workOrderNumber),
    ],
    action: (d) => ({
      label: "Open the requisition",
      path: `/inventory/purchase-requisitions/${d._id}`,
    }),
  },

  /* Purchase sent the PR back to the store to correct (Return to store). */
  "MaterialRequest.returned": {
    entityType: "MaterialRequest",
    subject: (d) => `${d.number} was returned to the store`,
    recipients: (d) => ({ to: [d.submittedBy || d.requestedBy].filter(Boolean), cc: [], privateOutcome: true }),
    intro: (d, ctx) => `Purchase returned the requisition for changes${ctx.comment ? `: ${ctx.comment}` : "."} Correct it and submit it again.`,
    facts: (d) => [line("Requisition", d.number), line("Raised against", d.workOrderNumber)],
    action: (d) => ({ label: "Open the requisition", path: `/inventory/purchase-requisitions/${d._id}` }),
  },

  /* -------------------------------- Enquiry ------------------------------- */

  "Rfq.raised": {
    entityType: "Rfq",
    subject: (d) =>
      `${d.number} — enquiry raised to ${d.suppliers?.length || 0} supplier(s)`,
    recipients: (d) => ({ to: ["purchase.read"], cc: [d.createdBy] }),
    intro: () =>
      "An enquiry has gone out. Record each quotation as it arrives; the comparison sheet builds itself as they come in.",
    facts: (d) => [
      line("Enquiry", d.number),
      line("Suppliers invited", String(d.suppliers?.length || 0)),
      line("Replies due", fmtDatePlain(d.dueDate)),
    ],
    action: (d) => ({
      label: "Open the comparison sheet",
      path: `/workflow/rfqs/${d._id}/comparison`,
    }),
  },

  /* ---------------------------- Purchase order ---------------------------- */

  "PurchaseOrder.submitted": {
    entityType: "PurchaseOrder",
    subject: (d) =>
      `${d.number} — purchase order awaiting approval (${fmtMoneyPlain(d.grandTotal)})`,
    recipients: (d, ctx) => ({
      to: ["purchase.approve"],
      cc: [d.createdBy],
      exclude: [ctx.actor?._id],
    }),
    attach: "PurchaseOrder",
    intro: () =>
      "A purchase order is waiting on final approval. The attached copy is watermarked until it clears.",
    facts: (d) => [
      line("Order", d.number),
      line("Supplier", d.supplier?.name),
      line("Value", fmtMoneyPlain(d.grandTotal)),
      line("Against requisition", d.materialRequest?.number),
      line("Expected delivery", fmtDatePlain(d.expectedDate)),
    ],
    action: (d) => ({
      label: "Review the order",
      path: `/purchase/orders/${d._id}`,
    }),
  },

  "PurchaseOrder.approved": {
    entityType: "PurchaseOrder",
    subject: (d) =>
      `${d.number} approved — ready to send to ${d.supplier?.name || "the supplier"}`,
    recipients: (d) => ({ to: [d.submittedBy || d.requestedBy].filter(Boolean), cc: [], privateOutcome: true }),
    attach: "PurchaseOrder",
    intro: () =>
      "The purchase order is approved. The attached PDF is the clean copy — it can go to the supplier as it stands.",
    facts: (d) => [
      line("Order", d.number),
      line("Supplier", d.supplier?.name),
      line("Value", fmtMoneyPlain(d.grandTotal)),
      line("Expected delivery", fmtDatePlain(d.expectedDate)),
      line("Deliver to", d.warehouse?.name),
    ],
    action: (d) => ({
      label: "Open the order",
      path: `/purchase/orders/${d._id}`,
    }),
  },

  /* ------------------------------ Work order ------------------------------ */

  "WorkOrder.movedToProduction": {
    entityType: "WorkOrder",
    subject: (d) => `${d.number} moved to production — material check due`,
    recipients: (d) => ({ to: ["inventory.update"], cc: ["production.read"] }),
    attach: "WorkOrder",
    intro: () =>
      "Engineering has finished with this work order. The store needs to check the BOM against free stock and raise a requisition for anything short.",
    facts: (d) => [
      line("Work order", d.number),
      line("Product", d.item?.sku),
      line("Quantity", String(d.quantity ?? "")),
      line("BOM", d.bomVersion ? `v${d.bomVersion}` : null),
      line("Drawing", d.designRevisionNo),
      line("For sales order", d.salesOrderNumber),
      line("Needed by", fmtDatePlain(d.requiredBy)),
    ],
    action: (d) => ({
      label: "Run the material check",
      path: `/workflow/work-orders/${d._id}/material`,
    }),
  },

  /* ---------------------------------------------------------------------- *
   * Production milestones
   *
   * Five of these were already being announced by the services and had no
   * entry here, so notify() logged "unknown event" and sent nothing. The
   * calls looked right in the code and produced silence in the plant, which
   * is the worst combination — nobody reports a notification they never knew
   * to expect.
   *
   * Each one names the desk that has to act next rather than broadcasting:
   * a work order reaching quality is quality's business, and copying the
   * whole plant on it is how people learn to ignore the bell.
   * ---------------------------------------------------------------------- */

  /* ---------------------------------------------------------------------- *
   * Approvals
   *
   * The engine recorded every decision in the audit trail and told nobody, so
   * an approver acted and the person held up found out by refreshing. This is
   * the one place in the system where work stops until a named person does
   * something, which makes it where silence costs most.
   * ---------------------------------------------------------------------- */

  "Approval.requested": {
    entityType: "ApprovalRequest",
    subject: (d) => `${d.entityNumber || d.entityType} needs your approval`,
    /*
     * The step's own approver, resolved by the module's approve permission.
     * Management is NOT copied here: a request being raised is routine, and a
     * plant head copied on every one stops reading any of them.
     */
    /* The current step's assigned approvers (Setup › Approval configuration). When nobody holds
       the step (a role with no active user), the administrator is told instead. */
    recipients: (d, ctx) => ({ to: ctx.approvers || [], cc: [], exclude: [ctx.actor?._id] }),
    intro: (d) =>
      `This is waiting on a decision at step ${d.currentStep || 1} of ${d.steps?.length || 1}. ` +
      `Nothing moves on it until somebody approves or rejects it.`,
    facts: (d, ctx) => [
      line("Document", d.entityNumber),
      line("Type", d.entityType),
      line("Raised by", ctx.actor?.name),
      line("Amount", d.amount),
    ],
  },

  "Approval.stepPassed": {
    entityType: "ApprovalRequest",
    subject: (d) => `${d.entityNumber} — step ${d.currentStep} approved, more to go`,
    /* The next approver, and whoever raised it. Not management: a middle step
       of a three-step chain is not an outcome. */
    recipients: (d, ctx) => ({ to: ctx.approvers || [], cc: [], exclude: [ctx.actor?._id] }),
    intro: (d) => `One step is through. It now sits at step ${d.currentStep} of ${d.steps?.length || 1}.`,
    facts: (d, ctx) => [
      line("Document", d.entityNumber),
      line("Approved by", ctx.actor?.name),
      line("Comment", ctx.comment),
    ],
  },

  "Approval.decided": {
    entityType: "ApprovalRequest",
    subject: (d) => `${d.entityNumber} — ${String(d.status || "").toLowerCase().replace(/_/g, " ")}`,
    /* The outcome. The requester is the addressee — they are the one held up —
       and management is copied, because this is the point at which something
       was actually decided. */
    recipients: (d) => ({ to: [d.requestedBy].filter(Boolean), cc: [], privateOutcome: true }),
    intro: (d) =>
      d.status === "APPROVED"
        ? "Approved. Whatever was waiting on this can go ahead."
        : d.status === "REJECTED"
          ? "Rejected. It will not proceed as it stands."
          : "A change has been asked for before this can proceed.",
    facts: (d, ctx) => [
      line("Document", d.entityNumber),
      line("Decision", d.status),
      line("By", ctx.actor?.name),
      line("Comment", ctx.comment),
    ],
  },

  "WorkOrder.productionStarted": {
    entityType: "WorkOrder",
    subject: (d) => `${d.number} — production started`,
    recipients: (d, ctx) => ({ to: ["production.read"], cc: [...MANAGEMENT, ctx.actor?._id], exclude: [] }),
    intro: () => "The floor has started building this work order. Material is issued and reserved.",
    facts: (d) => [
      line("Work order", d.number),
      line("Product", d.itemName),
      line("Quantity", d.quantity),
      line("Needed by", d.requiredBy),
    ],
  },

  "WorkOrder.productionComplete": {
    entityType: "WorkOrder",
    subject: (d, ctx) =>
      `${d.number} — built${ctx?.short > 0 ? `, ${ctx.short} short` : ""}`,
    recipients: () => ({ to: ["quality.update", "production.approve"], cc: MANAGEMENT, exclude: [] }),
    intro: (d, ctx) =>
      ctx?.short > 0
        ? `The floor has finished this work order ${ctx.short} short of the order. Quality can inspect what was built.`
        : "The floor has finished this work order. It is ready for inspection.",
    facts: (d, ctx) => [
      line("Work order", d.number),
      line("Product", d.itemName),
      line("Built", `${ctx?.producedQty ?? d.producedQty} of ${d.quantity}`),
      line("Customer", d.customerName),
    ],
  },

  "WorkOrder.sentToInspection": {
    entityType: "WorkOrder",
    subject: (d) => `${d.number} — with quality`,
    recipients: () => ({ to: ["quality.update", "quality.approve"], cc: [], exclude: [] }),
    intro: () =>
      "This work order is waiting on a final inspection. Nothing can be released into finished goods until it passes.",
    facts: (d) => [
      line("Work order", d.number),
      line("Product", d.itemName),
      line("Built", d.producedQty),
      line("Customer", d.customerName),
    ],
  },

  "WorkOrder.qcPassed": {
    entityType: "WorkOrder",
    subject: (d) => `${d.number} — quality passed`,
    recipients: () => ({ to: ["inventory.post", "accounts.create"], cc: MANAGEMENT, exclude: [] }),
    intro: () =>
      "Quality has accepted this work order. The store can release it into finished goods, and accounts can raise the invoice.",
    facts: (d, ctx) => [
      line("Work order", d.number),
      line("Accepted", ctx?.acceptedQty),
      line("Product", d.itemName),
      line("Customer", d.customerName),
    ],
  },

  "WorkOrder.sentToAccounts": {
    entityType: "WorkOrder",
    subject: (d) => `${d.number} — ready to invoice`,
    recipients: () => ({ to: ["accounts.create", "accounts.update"], cc: [], exclude: [] }),
    intro: () =>
      "Quality has passed this and the goods are in the finished goods store. It is waiting on an invoice before it can be dispatched.",
    facts: (d) => [
      line("Work order", d.number),
      line("Sales order", d.salesOrderNumber),
      line("Customer", d.customerName),
      line("Quantity", d.producedQty),
    ],
  },

  "WorkOrder.invoiced": {
    entityType: "WorkOrder",
    subject: (d) => `${d.number} — invoiced as ${d.invoiceNumber || "(no number)"}`,
    recipients: () => ({ to: ["sales.update", "dispatch.update"], cc: MANAGEMENT, exclude: [] }),
    intro: () =>
      "The invoice is raised. Dispatch is waiting on the sales release before anything leaves the plant.",
    facts: (d) => [
      line("Work order", d.number),
      line("Invoice", d.invoiceNumber),
      line("Sales order", d.salesOrderNumber),
      line("Customer", d.customerName),
    ],
  },

  "WorkOrder.designApproved": {
    entityType: "WorkOrder",
    subject: (d, ctx) => `${d.number} — design ${ctx?.revision || ""} approved`,
    recipients: (d,ctx) => ({ to: [ctx.requestedBy || d.submittedBy || d.requestedBy].filter(Boolean), cc: [], privateOutcome: true }),
    intro: () =>
      "The drawing is approved. The store can now check material against the BOM — until this point the bill could still have changed.",
    facts: (d, ctx) => [
      line("Work order", d.number),
      line("Revision", ctx?.revision),
      line("Product", d.itemName),
    ],
  },

  "WorkOrder.releasedToProduction": {
    entityType: "WorkOrder",
    subject: (d) => `${d.number} — released to the floor`,
    recipients: () => ({ to: ["production.read", "inventory.read"], cc: MANAGEMENT, exclude: [] }),
    intro: () => "BOM and design are both approved and this work order is cleared to start.",
    facts: (d) => [
      line("Work order", d.number),
      line("Product", d.itemName),
      line("Quantity", d.quantity),
      line("Needed by", d.requiredBy),
    ],
  },

  "WorkOrder.materialShortage": {
    entityType: "WorkOrder",
    subject: (d) => `${d.number} is short of material`,
    recipients: (d) => ({
      to: ["purchase.create", "inventory.update"],
      cc: ["production.read"],
    }),
    intro: () =>
      "The store has checked this work order against stock and cannot cover it. A requisition is due.",
    facts: (d) => [
      line("Work order", d.number),
      line("Product", d.item?.sku),
      line("Short components", String(d.shortageCount ?? "")),
      line("Needed by", fmtDatePlain(d.requiredBy)),
    ],
    action: (d) => ({
      label: "Open the material check",
      path: `/workflow/work-orders/${d._id}/material`,
    }),
  },
};


/* ==========================================================================
 * The rest of the plant
 *
 * The seven events above covered purchase, store and production — the chain
 * that was built first. Everything else ran silently: a quotation could be
 * approved, a batch could fail inspection, a delivery could go out and an
 * opening balance could be posted with nobody told.
 *
 * Recipients are permission keys, never names. "Everyone who can approve a
 * quotation" survives somebody leaving; a list of user ids does not, and the
 * way it fails is that the notification quietly goes to nobody.
 * ========================================================================== */

Object.assign(EVENTS, {
  /* -------------------------------- Sales -------------------------------- */

  "Quotation.submitted": {
    entityType: "Quotation",
    subject: (d) => `${d.number} — quotation awaiting your approval`,
    recipients: (d, ctx) => ({ to: ["sales.approve"], cc: [d.createdBy, ctx.actor?._id] }),
    attach: "Quotation",
    intro: () => "A quotation is waiting for approval. It cannot be sent to the customer until it clears.",
    facts: (d) => [
      line("Quotation", d.number),
      line("Customer", d.customer?.name || d.customerName),
      line("Value", fmtMoneyPlain(d.grandTotal)),
      line("Valid till", fmtDatePlain(d.validUntil)),
    ],
    action: (d) => ({ label: "Review the quotation", path: `/sales/quotations/${d._id}` }),
  },

  "Quotation.approved": {
    entityType: "Quotation",
    subject: (d) => `${d.number} approved — ready to send`,
    recipients: (d) => ({ to: [d.submittedBy || d.requestedBy].filter(Boolean), cc: [], privateOutcome: true }),
    intro: () => "The quotation has been approved and can go to the customer.",
    facts: (d) => [line("Quotation", d.number), line("Value", fmtMoneyPlain(d.grandTotal))],
    action: (d) => ({ label: "Open the quotation", path: `/sales/quotations/${d._id}` }),
  },

  "Quotation.accepted": {
    entityType: "Quotation",
    subject: (d) => `${d.number} accepted by ${d.customer?.name || "the customer"}`,
    recipients: (d) => ({ to: [d.owner, d.createdBy], cc: ["sales.approve", "production.read"] }),
    intro: () => "The customer has accepted. An order can be raised, and production should know what is coming.",
    facts: (d) => [
      line("Quotation", d.number),
      line("Customer", d.customer?.name),
      line("Value", fmtMoneyPlain(d.grandTotal)),
    ],
    action: (d) => ({ label: "Open the quotation", path: `/sales/quotations/${d._id}` }),
  },

  "SalesOrder.confirmed": {
    entityType: "SalesOrder",
    subject: (d) => `${d.number} confirmed — production to plan`,
    recipients: () => ({ to: ["production.create", "inventory.read"], cc: ["sales.read"] }),
    attach: "SalesOrder",
    intro: () => "An order has been confirmed. Work orders can be raised against any line whose product has an approved BOM.",
    facts: (d) => [
      line("Order", d.number),
      line("Customer", d.customer?.name || d.customerName),
      line("Value", fmtMoneyPlain(d.grandTotal)),
      line("Delivery by", fmtDatePlain(d.deliveryDate)),
    ],
    action: (d) => ({ label: "Open the order", path: `/sales/orders/${d._id}` }),
  },

  /* ------------------------------ Engineering ----------------------------- */

  "Bom.submitted": {
    entityType: "Bom",
    subject: (d) => `${d.code} v${d.version} — BOM revision awaiting management approval`,
    recipients: (d, ctx) => ({ to: ["production.approve", "design.update"], cc: [d.createdBy, ctx.actor?._id] }),
    intro: (d) =>
      `A BOM revision is waiting for approval. Until it clears, the previous version stays active and work orders keep using it.`,
    facts: (d) => [
      line("BOM", `${d.code} v${d.version}`),
      line("Supersedes", d.supersedesVersion ? `v${d.supersedesVersion}` : null),
      line("Reason", d.changeReason),
      line("Components", String(d.components?.length || 0)),
    ],
    action: (d) => ({ label: "Review the revision", path: `/production/boms/${d._id}` }),
  },

  "Bom.downloadRequested": {
    entityType: "Bom",
    subject: (d) => `${d.code} — BOM export requested, awaiting release`,
    recipients: (d, ctx) => ({
      to: ["production.approve", "admin.approve"],
      cc: [ctx.actor?._id],
      exclude: [],
    }),
    intro: () =>
      `Somebody has asked to export a bill of materials. A BOM is the complete recipe for a product, ` +
      `so the export is held until management releases it.`,
    facts: (d, ctx) => [
      line("BOM", `${d.code} v${d.version}`),
      line("Product", d.item?.sku || d.item?.name),
      line("Components", d.components?.length),
      line("Requested by", ctx.actor?.name),
      line("Reason given", ctx.reason),
    ],
  },

  "Bom.activated": {
    entityType: "Bom",
    subject: (d) => `${d.code} v${d.version} is now the active standard BOM`,
    recipients: () => ({ to: ["production.create", "inventory.read", "purchase.read"] }),
    intro: () =>
      "A new standard BOM is active. New work orders will copy this version; existing ones keep the version they were raised against.",
    facts: (d) => [
      line("BOM", `${d.code} v${d.version}`),
      line("Replaces", d.supersedesVersion ? `v${d.supersedesVersion}` : null),
      line("Reason", d.changeReason),
      line("Effective", fmtDatePlain(d.effectiveFrom)),
    ],
    action: (d) => ({ label: "Open the BOM", path: `/production/boms/${d._id}` }),
  },

  /* -------------------------------- Quality ------------------------------- */

  "Inspection.failed": {
    entityType: "Inspection",
    subject: (d) => `${d.number} — inspection rejected ${d.rejectedQty} of ${d.inspectedQty}`,
    recipients: () => ({ to: ["quality.approve", "production.update"], cc: ["inventory.read"] }),
    intro: () => "An inspection has rejected material. Nothing is released to the finished goods store until this is resolved.",
    facts: (d) => [
      line("Inspection", d.number),
      line("Stage", d.stage),
      line("Against", d.referenceNumber),
      line("Rejected", String(d.rejectedQty)),
      line("For rework", String(d.reworkQty)),
    ],
    action: (d) => ({ label: "Open the inspection", path: `/quality/inspections/${d._id}` }),
  },

  "Inspection.passed": {
    entityType: "Inspection",
    subject: (d) => `${d.number} passed — ${d.acceptedQty} ready to release`,
    recipients: () => ({ to: ["inventory.post"], cc: ["production.read", "dispatch.read"] }),
    intro: () =>
      "Final inspection has accepted this output. It can now be released from quarantine into the finished goods store.",
    facts: (d) => [
      line("Inspection", d.number),
      line("Against", d.referenceNumber),
      line("Accepted", String(d.acceptedQty)),
    ],
    action: () => ({ label: "Release to finished goods", path: `/inventory/finished-goods` }),
  },

  /* ------------------------------- Inventory ------------------------------ */

  "WorkOrder.releasedToFg": {
    entityType: "WorkOrder",
    subject: (d) => `${d.number} — output released to finished goods`,
    recipients: () => ({ to: ["dispatch.create", "sales.read"], cc: ["production.read"] }),
    intro: () => "Inspected output has entered the finished goods store and can be dispatched and invoiced.",
    facts: (d) => [
      line("Work order", d.number),
      line("For order", d.salesOrderNumber),
      line("Released", String(d.releasedToFgQty)),
    ],
    action: (d) => ({ label: "Open the work order", path: `/production/work-orders/${d._id}` }),
  },

  /* ---------------------------------------------------------------------- *
   * Bell-only workflow alerts (workflowAlerts.js raises them from the audit
   * trail once the write has committed). In-app only: the desks that act on
   * them work in the ERP, and these are too frequent to be worth an email.
   * ---------------------------------------------------------------------- */

  "Grn.received": {
    entityType: "Grn", inAppOnly: true,
    subject: (d) => `${d.number} — material received${d.supplierName ? ` from ${d.supplierName}` : ""}, waiting for QC`,
    recipients: () => ({ to: ["quality.update"], cc: ["inventory.read"] }),
    intro: () => "Material has arrived at the gate and is held for incoming inspection.",
    action: (d) => ({ label: "Inspect", path: `/purchase/grns/${d._id}` }),
  },

  "Grn.qcDecided": {
    entityType: "Grn", inAppOnly: true,
    subject: (d) => `${d.number} — incoming QC done`,
    recipients: (d) => ({ to: ["inventory.post"], cc: ["purchase.read", d.createdBy] }),
    intro: (d, ctx) => ctx?.message || "Incoming inspection is complete. Accepted material can be posted to stock.",
    action: (d) => ({ label: "Open the GRN", path: `/purchase/grns/${d._id}` }),
  },

  "Grn.posted": {
    entityType: "Grn", inAppOnly: true,
    subject: (d) => `${d.number} posted — material is in stock`,
    recipients: (d) => ({ to: ["purchase.read", "production.read"], cc: [d.createdBy] }),
    intro: () => "Received material has been posted to stock and can be issued.",
    action: (d) => ({ label: "Open the GRN", path: `/purchase/grns/${d._id}` }),
  },

  /* Purchase recorded the work done on a service PO — billable by accounts (services/procurement/serviceCompletion.js). */
  "Grn.serviceCompleted": {
    entityType: "Grn", inAppOnly: true,
    subject: (d) => `${d.number} — service completed on ${d.poNumber || "a service PO"}, ready to bill`,
    recipients: (d) => ({ to: ["accounts.create", "accounts.post"], cc: ["purchase.approve", d.createdBy] }),
    intro: (d) => `Work accepted${d.serviceReference ? ` (supplier reference ${d.serviceReference})` : ""}. Bill it from the PO's receipts; nothing goes into stock.`,
    action: (d) => ({ label: "Open the PO", path: `/purchase/orders/${d.purchaseOrder}` }),
  },

  "PurchaseOrder.cancelled": {
    entityType: "PurchaseOrder", inAppOnly: true,
    subject: (d) => `${d.number} cancelled`,
    recipients: (d) => ({ to: ["purchase.read", "inventory.read"], cc: [d.createdBy] }),
    intro: () => "The purchase order was cancelled. Anything still needed must be ordered again.",
    action: (d) => ({ label: "Open the order", path: `/purchase/orders/${d._id}` }),
  },

  /* A management user amended an approved PO (services/procurement/poAmendment.js). The buyer and
     the purchase managers act on it with the supplier; Finance is told because bills are matched
     against the amended order; the other authorised amenders are kept informed. */
  "PurchaseOrder.amended": {
    entityType: "PurchaseOrder", inAppOnly: true, priority: "HIGH",
    subject: (d) => `${d.amendment?.label || d.number} — purchase order amended (${(d.amendment?.impact?.grandTotal || 0) >= 0 ? "+" : ""}${fmtMoneyPlain(d.amendment?.impact?.grandTotal || 0)})`,
    recipients: (d, ctx) => ({
      to: [d.createdBy, "purchase.approve"].filter(Boolean),
      cc: ["accounts.approve", "accounts.post", ...(ctx.authorised || [])],
      exclude: [],
    }),
    intro: (d, ctx) => `Amended by ${ctx.actor?.name || "management"}: total ${fmtMoneyPlain(d.amendment?.before?.grandTotal)} → ${fmtMoneyPlain(d.amendment?.after?.grandTotal)}. Reason: ${ctx.comment || d.amendment?.reason || "—"}. Bills are matched against the amended order; the original is kept in its history.`,
    action: (d) => ({ label: "Open the order", path: `/purchase/orders/${d._id}?tab=amendments` }),
  },

  "Bom.revised": {
    entityType: "Bom", inAppOnly: true,
    subject: (d) => `${d.code} — revision v${d.version} drafted${d.customerName ? ` (${d.customerName})` : ""}`,
    recipients: (d) => ({ to: ["production.approve"], cc: ["design.read", d.createdBy] }),
    intro: (d) => `A BOM revision was created${d.changeReason ? `: ${d.changeReason}` : ""}. It takes effect only after approval.`,
    action: (d) => ({ label: "Open the BOM", path: `/production/boms/${d._id}` }),
  },

  "Ncr.raised": {
    entityType: "Ncr", inAppOnly: true, priority: "HIGH",
    subject: (d) => `${d.number} — non-conformance raised`,
    recipients: (d) => ({ to: ["quality.approve", "production.update"], cc: ["purchase.read", d.createdBy] }),
    intro: (d) => [d.severity && `${d.severity} —`, d.defect || "A non-conformance report was raised.", d.quantity ? `Qty ${d.quantity}.` : ""].filter(Boolean).join(" "),
    action: () => ({ label: "Open NCRs", path: `/quality/ncrs` }),
  },

  "Shipment.dispatched": {
    entityType: "Shipment", inAppOnly: true,
    subject: (d) => `${d.number} dispatched${d.workOrderNumber ? ` — ${d.workOrderNumber}` : ""}${d.vehicleNumber ? ` on ${d.vehicleNumber}` : ""}`,
    recipients: (d) => ({ to: ["sales.read", "accounts.read"], cc: ["admin.read", d.createdBy] }),
    intro: () => "The goods have left the plant.",
    action: () => ({ label: "Open shipments", path: `/dispatch/shipments` }),
  },

  "SalesInvoice.posted": {
    entityType: "SalesInvoice", inAppOnly: true,
    subject: (d) => `${d.number} — tax invoice posted (${fmtMoneyPlain(d.grandTotal)})`,
    recipients: (d) => ({ to: ["dispatch.create", "accounts.read"], cc: ["sales.read", d.createdBy] }),
    intro: () => "A tax invoice is posted. Dispatch can go ahead where the order is ready.",
    action: () => ({ label: "Open invoices", path: `/sales/invoices` }),
  },

  "WorkOrder.materialIssued": {
    entityType: "WorkOrder", inAppOnly: true,
    subject: (d) => `${d.number} — material ${d.direction === "RETURN" ? "returned to store" : d.fullyIssued ? "issued in full" : "issued in part"} (${d.issueNumber})`,
    recipients: () => ({ to: ["production.update"], cc: [] }),
    intro: (d) => d.direction === "RETURN"
      ? `${d.lines} line(s) came back to the store.`
      : d.fullyIssued
        ? `${d.lines} line(s) issued — every BOM line is now with the floor.`
        : `${d.lines} line(s) issued; ${d.owedLines} BOM line(s) still owed.`,
    action: (d) => ({ label: "Open the material check", path: `/workflow/work-orders/${d._id}/material` }),
  },

  "StoreRequisition.toIssue": {
    entityType: "StoreRequisition", inAppOnly: true,
    subject: (d) => `${d.number} — material requested for ${d.workOrderNumber || d.departmentName || d.chargeTo || "the store"}${d.status === "PENDING_APPROVAL" ? " (awaiting approval)" : ""}`,
    recipients: (d) => ({ to: d.status === "PENDING_APPROVAL" ? ["inventory.approve"] : ["inventory.post"], cc: [d.createdBy] }),
    intro: (d) => `${(d.lines || []).length} line(s) requested${d.workOrderNumber ? ` against ${d.workOrderNumber}` : ` for ${d.departmentName || d.chargeTo || "a department"}`}.`,
    action: (d) => ({ label: "Open the requisition", path: `/inventory/requisitions/${d._id}` }),
  },

  "StoreRequisition.issued": {
    entityType: "StoreRequisition", inAppOnly: true,
    subject: (d) => `${d.number} — material issued${d.status === "COMPLETED" ? " in full" : " in part"} for ${d.workOrderNumber || d.departmentName || d.chargeTo || "the store"}`,
    recipients: (d) => ({ to: [d.createdBy], cc: ["production.update"] }),
    intro: (d) => `Issue slip(s): ${(d.issueNumbers || []).join(", ") || "—"}.`,
    action: (d) => ({ label: "Open the requisition", path: `/inventory/requisitions/${d._id}` }),
  },

  /* Raised after an issue takes available stock below the level (services/stockAlerts.js). */
  "Item.belowReorder": {
    entityType: "Item", inAppOnly: true,
    subject: (d) => `${d.sku} is ${d.onHand <= 0 ? "out of stock" : "below its reorder level"}`,
    /* Purchase raises the requisition; the store desk (who post stock) is copied — not everyone who can read stock. */
    recipients: () => ({ to: ["purchase.create"], cc: ["inventory.post"] }),
    intro: () => "Stock has fallen to the reorder level. A requisition may be needed before it affects a work order.",
    facts: (d) => [
      line("Item", `${d.sku} — ${d.name}`),
      line("On hand", String(d.onHand)),
      line("Reorder at", String(d.reorderLevel)),
    ],
    action: () => ({ label: "Open low stock", path: "/inventory/balances?filter=low" }),
  },

  /* The stock check (Store › Stock on hand) found something the ledger does not support. */
  "Stock.discrepancy": {
    entityType: "StockCheck", inAppOnly: true,
    subject: () => "Stock check: balances need attention",
    recipients: () => ({ to: ["inventory.approve", "inventory.post"], cc: ["admin.read"] }),
    intro: (d) => `${d.summary || `${d.issues} difference(s)`}. Nothing was changed — review and correct with a posted, reasoned adjustment.`,
    action: () => ({ label: "Open the stock check", path: "/inventory/balances?check=1" }),
  },

  /* --------------------------- Costing requests ---------------------------
     Sales asks, the costing desk (Design) answers, Sales receives it back. Each hand-off tells
     the other side; the link opens the reader's own screen — the desk's under /costing, the
     salesperson's under /sales — so nobody is moved into another department's module.
     In-app (bell + live push) only: EmailLog does not accept internal document types yet, so
     an e-mail here would be refused like the requisition / work-order ones (AUDIT_REPORT §49). */

  "CostingRequest.submitted": {
    entityType: "CostingRequest", inAppOnly: true,
    subject: (d) => `${d.number} — costing asked for ${d.quantity} × ${d.productName}${d.priority === "URGENT" ? " (urgent)" : ""}`,
    recipients: (d) => ({ to: ["costing.update"], cc: d.assignedTo ? [d.assignedTo] : [] }),
    intro: (d) => `${d.requestedByName || "Sales"} needs the cost and a price${d.customerName ? ` for ${d.customerName}` : ""}${d.requiredBy ? ` by ${fmtDatePlain(d.requiredBy)}` : ""}.`,
    facts: (d) => [
      line("Request", d.number),
      line("Product", [d.productCode, d.productName].filter(Boolean).join(" — ")),
      line("Quantity", `${d.quantity} ${d.uom || ""}`.trim()),
      line("Customer", d.customerName),
      line("Customer's target price", d.targetPrice ? fmtMoneyPlain(d.targetPrice) : null),
      line("Needed by", fmtDatePlain(d.requiredBy)),
      line("Priority", d.priority),
    ],
    action: (d) => ({ label: "Cost it", path: `/costing/requests/${d._id}` }),
  },

  "CostingRequest.revisionRequested": {
    entityType: "CostingRequest", inAppOnly: true,
    subject: (d) => `${d.number} — sales asked for a revised costing`,
    recipients: (d) => ({ to: d.assignedTo ? [d.assignedTo] : ["costing.update"], cc: d.assignedTo ? ["costing.approve"] : [] }),
    intro: (d, ctx) => `${ctx.actor?.name || d.requestedByName || "Sales"} sent the costing back${ctx.comment ? `: ${ctx.comment}` : "."}`,
    facts: (d) => [line("Request", d.number), line("Product", d.productName), line("Quantity", `${d.quantity} ${d.uom || ""}`.trim()), line("Customer", d.customerName)],
    action: (d) => ({ label: "Revise the costing", path: `/costing/requests/${d._id}` }),
  },

  "CostingRequest.taken": {
    entityType: "CostingRequest", inAppOnly: true,
    subject: (d) => `${d.number} — ${d.assignedToName || "the costing desk"} is costing it`,
    recipients: (d) => ({ to: [d.requestedBy] }),
    intro: (d) => `${d.quantity} × ${d.productName}${d.customerName ? ` for ${d.customerName}` : ""} is being costed. You will be told when the price comes back.`,
    action: (d) => ({ label: "Open the request", path: `/sales/costing-requests/${d._id}` }),
  },

  "CostingRequest.sent": {
    entityType: "CostingRequest", inAppOnly: true,
    subject: (d) => `${d.number} costed — recommended ${fmtMoneyPlain(d.sent?.unitPrice)} per unit`,
    recipients: (d) => ({ to: [d.requestedBy] }),
    intro: (d) => `The costing desk has sent back ${d.quantity} × ${d.productName}${d.customerName ? ` for ${d.customerName}` : ""}. Quote from it: on the quotation line choose this product, then Costing → ${d.number}.`,
    facts: (d) => [
      line("Request", d.number),
      line("Recommended price", fmtMoneyPlain(d.sent?.unitPrice)),
      line("Floor price (lowest to quote)", fmtMoneyPlain(d.sent?.minimumPrice)),
      line("Valid until", fmtDatePlain(d.sent?.validUntil)),
      line("Approved by", d.sent?.approvedByName),
    ],
    action: (d) => ({ label: "Open the costing", path: `/sales/costing-requests/${d._id}` }),
  },

  "CostingRequest.rejected": {
    entityType: "CostingRequest", inAppOnly: true,
    subject: (d) => `${d.number} could not be costed`,
    recipients: (d) => ({ to: [d.requestedBy] }),
    intro: (d) => `The costing desk rejected the request: ${d.closedReason || "no reason given"}.`,
    facts: (d) => [line("Request", d.number), line("Product", d.productName), line("Quantity", `${d.quantity} ${d.uom || ""}`.trim())],
    action: (d) => ({ label: "Open the request", path: `/sales/costing-requests/${d._id}` }),
  },

  /* ---------------------- Returnable gate passes overdue ----------------------
     Sent by services/gatePassReminders.js at the configured interval. Store and Accounts each get
     the link to their own screen; after the configured number of reminders the managers and
     management are told as well. One unread row per pass per reader: a later reminder refreshes
     it (days overdue, what is still out) rather than stacking copies. In-app only, like the other
     internal hand-offs (EmailLog does not take internal document types — AUDIT_REPORT §49). */

  "GatePass.returnOverdue": {
    entityType: "GatePass", inAppOnly: true,
    subject: (d) => `${d.number} — return overdue by ${d.daysOverdue} day${d.daysOverdue === 1 ? "" : "s"} · ${d.partyName}`,
    recipients: () => ({ to: ["inventory.post"] }),
    intro: (d) => gatePassOverdueText(d),
    facts: (d) => gatePassOverdueFacts(d),
    action: (d) => ({ label: "Open overdue returns", path: `/inventory/overdue-returns?pass=${d._id}` }),
  },
  "GatePass.returnOverdueAccounts": {
    entityType: "GatePass", inAppOnly: true,
    subject: (d) => `${d.number} — returnable material overdue by ${d.daysOverdue} day${d.daysOverdue === 1 ? "" : "s"} · ${d.partyName}`,
    recipients: () => ({ to: ["accounts.post"] }),
    intro: (d) => gatePassOverdueText(d),
    facts: (d) => gatePassOverdueFacts(d),
    action: (d) => ({ label: "Open overdue returns", path: `/accounts/overdue-returns?pass=${d._id}` }),
  },
  "GatePass.returnEscalated": {
    entityType: "GatePass", inAppOnly: true, priority: "HIGH",
    subject: (d) => `Escalated: ${d.number} still not back — ${d.daysOverdue} days overdue, reminder ${d.reminderNo}`,
    recipients: () => ({ to: ["inventory.approve"], cc: ["admin.read"] }),
    intro: (d) => `${gatePassOverdueText(d)} ${d.reminderNo - 1} reminder(s) have gone to the store and accounts without the return being received.`,
    facts: (d) => gatePassOverdueFacts(d),
    action: (d) => ({ label: "Open overdue returns", path: `/inventory/overdue-returns?pass=${d._id}` }),
  },
  "GatePass.returnEscalatedAccounts": {
    entityType: "GatePass", inAppOnly: true, priority: "HIGH",
    subject: (d) => `Escalated: ${d.number} still not back — ${d.daysOverdue} days overdue, reminder ${d.reminderNo}`,
    recipients: () => ({ to: ["accounts.approve"] }),
    intro: (d) => `${gatePassOverdueText(d)} ${d.reminderNo - 1} reminder(s) have gone to the store and accounts without the return being received.`,
    facts: (d) => gatePassOverdueFacts(d),
    action: (d) => ({ label: "Open overdue returns", path: `/accounts/overdue-returns?pass=${d._id}` }),
  },

  /* ------------------------------- Dispatch ------------------------------- */

  "DeliveryChallan.posted": {
    entityType: "DeliveryChallan",
    subject: (d) => `${d.number} dispatched to ${d.customer?.name || "customer"}`,
    recipients: (d) => ({ to: ["accounts.create", "sales.read"], cc: [d.createdBy] }),
    attach: "DeliveryChallan",
    intro: () => "Goods have left the plant. The invoice can be raised against this challan.",
    facts: (d) => [
      line("Challan", d.number),
      line("Customer", d.customer?.name),
      line("Against order", d.salesOrderNumber),
      line("Vehicle", d.vehicleNumber),
    ],
    action: (d) => ({ label: "Open the challan", path: `/dispatch/challans/${d._id}` }),
  },

  /* ------------------------------- Accounts ------------------------------- */

  "SalesInvoice.overdue": {
    entityType: "SalesInvoice",
    subject: (d) => `${d.number} is overdue — ${fmtMoneyPlain(d.balanceDue)} outstanding`,
    recipients: (d) => ({ to: ["accounts.read", "sales.read"], cc: [d.owner] }),
    intro: () => "This invoice has passed its due date. Payment has not been recorded against it.",
    facts: (d) => [
      line("Invoice", d.number),
      line("Customer", d.customer?.name),
      line("Due", fmtDatePlain(d.dueDate)),
      line("Outstanding", fmtMoneyPlain(d.balanceDue)),
    ],
    action: (d) => ({ label: "Open the invoice", path: `/accounts/invoices/${d._id}` }),
  },

  /* ----------------------------- Administration --------------------------- */

  "User.accessChanged": {
    entityType: "User",
    subject: (d) => `Access changed for ${d.name}`,
    recipients: (d, ctx) => ({ to: ["admin.read"], exclude: [ctx.actor?._id] }),
    intro: () => "Somebody's permissions were changed. Access changes are worth a second pair of eyes.",
    facts: (d) => [line("User", d.name), line("Roles", (d.roles || []).join(", "))],
    action: () => ({ label: "Open access control", path: "/admin/access" }),
  },

  /* Round 121: someone tried "Sign in with Google" (or to connect Gmail) before an administrator
     verified their address. Bell only; mailCentre.noteGoogleRequest raises it at most twice a day. */
  "User.googleSignInRequested": {
    entityType: "User", inAppOnly: true,
    subject: (d) => `${d.name || d.number} wants to sign in with Google — verify ${d.number}`,
    recipients: () => ({ to: ["admin.update"] }),
    intro: (d) => `${d.number} has not been verified yet. Until an administrator verifies it, Google sign-in and sending mail from that Gmail are refused.`,
    action: () => ({ label: "Verify the address", path: "/admin/mail?tab=google" }),
  },
});

export const eventKeys = () => Object.keys(EVENTS);

export default EVENTS;
