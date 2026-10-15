import mongoose from "mongoose";
import {
  MroIssue,
  GatePass,
  Item,
  Machine,
  Warehouse,
  GATE_PASS_REASONS,
} from "../models/index.js";
import { nextNumber } from "./numberSeries.js";
import { availableQty, postMovementLine } from "./stockService.js";
import { withTransaction } from "../config/db.js";
import { submitDocument, decideDocument } from "./documentFlow.js";
import { recordAudit } from "./audit.js";
import { round2 } from "../utils/totals.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";

/**
 * Store issues that are not against a BOM: MRO draws, and gate passes.
 *
 * Rules worth stating once, because they are what separates this from a generic
 * "move some stock" form:
 *
 *   Posting is transactional with the ledger. A document that claims material
 *   left the store while the balance still shows it is worse than no document.
 *
 *   Nothing posts without approval. These are exactly the movements that go
 *   unnoticed — a BOM issue is reconciled against production output, but a
 *   consumable drawn "for maintenance" is reconciled against nothing at all.
 *   The approval engine is the only check there is, so it is not optional here
 *   the way it might be elsewhere.
 *
 *   An RGP does not reduce inventory value. The plant still owns a fixture sent
 *   out for plating. It moves out of the stores balance as a GATE_PASS_OUT and
 *   comes back as a GATE_PASS_IN at the cost it left at, so a pass that is open
 *   over a year end does not quietly write the asset off.
 *
 *   An NRGP does reduce it, permanently, and is closed on posting.
 */

const asId = (v) => (v && v._id ? v._id : v);

/** Prices lines from the item master so the document carries a value. */
async function priceLines(lines) {
  const ids = [...new Set(lines.map((l) => String(asId(l.item))))];
  const items = await Item.find({ _id: { $in: ids } })
    .select("sku name uom movingAverageCost standardCost")
    .lean();
  const byId = new Map(items.map((i) => [String(i._id), i]));

  if (items.length !== ids.length)
    throw badRequest("One or more of those items is not on the item master.");

  return lines.map((l) => {
    const item = byId.get(String(asId(l.item)));
    const unitCost = round2(
      l.unitCost ?? item?.movingAverageCost ?? item?.standardCost ?? 0,
    );
    const quantity = round2(Number(l.quantity || 0));
    return {
      ...l,
      item: asId(l.item),
      description: l.description || item?.name,
      uom: asId(l.uom) || item?.uom,
      quantity,
      unitCost,
      value: round2(unitCost * quantity),
    };
  });
}

/** Refuses the whole document if any line cannot be covered by free stock. */
async function assertAvailable(lines, warehouse) {
  for (const line of lines) {
    const stock = await availableQty(asId(line.item), warehouse);
    if (line.quantity > stock.free) {
      throw conflict(
        `Not enough free stock for one of the lines: ${stock.free} available, ${line.quantity} requested.`,
        {
          itemId: String(asId(line.item)),
          available: stock.free,
          requested: line.quantity,
        },
      );
    }
  }
}

/* ========================================================================== *
 * MRO issue
 * ========================================================================== */

export async function createMroIssue({ payload = {}, actor }) {
  const lines = (payload.lines || []).filter(
    (l) => l.item && Number(l.quantity) > 0,
  );
  if (!lines.length)
    throw badRequest("An MRO issue needs at least one item with a quantity.");

  const warehouse = payload.warehouse;
  if (!warehouse)
    throw badRequest("Pick the store the material is drawn from.");

  /* Charged to something, always. An MRO issue against nothing becomes a hole in
     the stock account that nobody can explain at year end. */
  if (
    !payload.machine &&
    !payload.department &&
    !payload.breakdownTicket &&
    !payload.costCentre
  ) {
    throw badRequest(
      "Charge this to a machine, a department, a breakdown ticket or a cost centre — an MRO issue against nothing cannot be accounted for later.",
    );
  }

  if (payload.machine) {
    const machine = await Machine.findById(payload.machine)
      .select("code")
      .lean();
    if (!machine) throw badRequest("Machine not found.");
  }

  const priced = await priceLines(lines);

  const doc = await MroIssue.create({
    number: await nextNumber("MroIssue"),
    date: payload.date || new Date(),
    warehouse,
    purpose: payload.purpose || "CONSUMABLE",
    machine: payload.machine || undefined,
    department: payload.department || undefined,
    breakdownTicket: payload.breakdownTicket || undefined,
    costCentre: payload.costCentre,
    issuedTo: payload.issuedTo || undefined,
    issuedToName: payload.issuedToName,
    lines: priced,
    totalValue: round2(priced.reduce((s, l) => s + l.value, 0)),
    status: "DRAFT",
    remarks: payload.remarks,
    createdBy: actor?._id,
  });

  await recordAudit({
    action: "CREATE",
    module: "inventory",
    entityType: "MroIssue",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `${priced.length} line(s), ${doc.totalValue}`,
  });

  return doc;
}

export async function submitMroIssue({ id, actor }) {
  const doc = await MroIssue.findById(id);
  if (!doc) throw notFound("MRO issue not found");
  if (!doc.lines?.length)
    throw conflict("There is nothing on this issue to approve.");

  await assertAvailable(doc.lines, doc.warehouse);

  const out = await submitDocument({
    doc,
    module: "inventory",
    entityType: "MroIssue",
    amountField: "totalValue",
    user: actor,
  });

  await recordAudit({
    action: "SUBMIT",
    module: "inventory",
    entityType: "MroIssue",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
  });

  return { mroIssue: out.doc, approvalRequired: out.required };
}

export async function decideMroIssue({ id, action, comment, actor }) {
  const doc = await MroIssue.findById(id);
  if (!doc) throw notFound("MRO issue not found");
  const out = await decideDocument({
    doc,
    module: "inventory",
    entityType: "MroIssue",
    action,
    comment,
    user: actor,
  });

  await recordAudit({
    action: String(action).toUpperCase(),
    module: "inventory",
    entityType: "MroIssue",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: comment,
  });

  return { mroIssue: out.doc, approvalStatus: out.request.status };
}

/** Commits the draw to the ledger. Irreversible: correct it with a return, not an edit. */
export async function postMroIssue({ id, actor }) {
  const doc = await MroIssue.findById(id);
  if (!doc) throw notFound("MRO issue not found");
  if (doc.status === "POSTED") return doc;
  if (doc.status !== "APPROVED") {
    throw conflict(
      `${doc.number} is ${String(doc.status).toLowerCase().replace(/_/g, " ")}. Only an approved issue can be posted to the ledger.`,
    );
  }

  await assertAvailable(doc.lines, doc.warehouse);

  return withTransaction(async (session) => {
    for (const line of doc.lines) {
      await postMovementLine(
        {
          item: asId(line.item),
          warehouse: doc.warehouse,
          batchNo: line.batchNo,
          direction: "OUT",
          quantity: line.quantity,
          unitCost: line.unitCost,
          movementType: "MRO_ISSUE",
          referenceType: "MroIssue",
          referenceId: doc._id,
          referenceNumber: doc.number,
          user: actor,
          remarks: line.remarks || `MRO ${doc.purpose.toLowerCase()}`,
        },
        session,
      );
    }

    doc.status = "POSTED";
    doc.postedAt = new Date();
    doc.postedBy = actor?._id;
    await doc.save({ session });

    await recordAudit(
      {
        action: "POST",
        module: "inventory",
        entityType: "MroIssue",
        entityId: doc._id,
        entityNumber: doc.number,
        actor,
        message: `${doc.lines.length} line(s) issued, value ${doc.totalValue}`,
      },
      session,
    );

    return doc;
  });
}

export async function listMroIssues({
  status,
  purpose,
  machine,
  search,
  limit = 50,
} = {}) {
  const filter = {};
  if (status) filter.status = { $in: String(status).split(",") };
  if (purpose) filter.purpose = purpose;
  if (machine) filter.machine = machine;
  if (search) {
    /* Slip number, who it was issued to, cost centre, remarks — or any item on it, by name or code. */
    const rx = new RegExp(String(search).trim().slice(0, 60).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const items = await mongoose.models.Item.find({ $or: [{ sku: rx }, { name: rx }] }).select("_id").limit(200).lean();
    filter.$or = [{ number: rx }, { issuedToName: rx }, { costCentre: rx }, { remarks: rx }, { "lines.description": rx }, ...(items.length ? [{ "lines.item": { $in: items.map((i) => i._id) } }] : [])];
  }

  return MroIssue.find(filter)
    .sort({ date: -1, createdAt: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .populate("machine", "code name")
    .populate("department", "code name")
    .populate("warehouse", "code name")
    .populate("issuedTo", "name")
    .populate({ path: "lines.item", select: "sku name materialGroup", populate: { path: "materialGroup", select: "code name" } })
    .populate("lines.uom", "code")
    .lean();
}

export async function getMroIssue(id) {
  const doc = await MroIssue.findById(id)
    .populate("lines.item", "sku name type")
    .populate("lines.uom", "code")
    .populate("machine", "code name")
    .populate("department", "code name")
    .populate("breakdownTicket", "number symptom")
    .populate("warehouse", "code name")
    .populate("issuedTo", "name email")
    .populate("postedBy", "name")
    .lean();
  if (!doc) throw notFound("MRO issue not found");
  return doc;
}

/* ========================================================================== *
 * Gate pass
 * ========================================================================== */

export async function createGatePass({ payload = {}, actor }) {
  const type = payload.type;
  if (!GATE_PASS_REASONS[type])
    throw badRequest(
      "A gate pass must be RGP (returnable) or NRGP (non-returnable).",
    );

  const reason = payload.reason;
  if (!GATE_PASS_REASONS[type].includes(reason)) {
    throw badRequest(
      `"${reason}" is not a reason for an ${type}. ${
        type === "RGP"
          ? "A returnable pass covers job work, repair, calibration and the like."
          : "A non-returnable pass covers scrap sale, samples and free replacements."
      }`,
    );
  }

  const lines = (payload.lines || []).filter(
    (l) => l.item && Number(l.quantity) > 0,
  );
  if (!lines.length)
    throw badRequest("A gate pass needs at least one item with a quantity.");
  if (!payload.warehouse)
    throw badRequest("Pick the store the material leaves from.");

  const party = payload.party || {};
  if (!party.supplier && !party.customer && !party.name) {
    throw badRequest(
      "Say who the material is going to — the gate will not release it otherwise.",
    );
  }

  /* An RGP with no date to chase is how a fixture ends up living at a job
     worker's premises for two years and surfacing in a stock count as missing. */
  if (type === "RGP" && !payload.expectedReturnDate) {
    throw badRequest(
      "A returnable gate pass needs an expected return date. Somebody has to chase it.",
    );
  }

  const priced = await priceLines(lines);

  const doc = await GatePass.create({
    number: await nextNumber(
      type === "RGP" ? "ReturnableGatePass" : "NonReturnableGatePass",
    ),
    type,
    date: payload.date || new Date(),
    warehouse: payload.warehouse,
    party: {
      supplier: party.supplier || undefined,
      customer: party.customer || undefined,
      name: party.name,
      address: party.address,
      gstin: party.gstin,
      contact: party.contact,
    },
    reason,
    purposeNote: payload.purposeNote,
    workOrder: payload.workOrder || undefined,
    salesOrder: payload.salesOrder || undefined,
    purchaseOrder: payload.purchaseOrder || undefined,
    ncr: payload.ncr || undefined,
    vehicleNumber: payload.vehicleNumber,
    driverName: payload.driverName,
    transporter: payload.transporter,
    lines: priced.map((l) => ({
      ...l,
      declaredValue: round2(l.declaredValue ?? l.value),
    })),
    totalValue: round2(priced.reduce((s, l) => s + l.value, 0)),
    totalDeclaredValue: round2(
      priced.reduce((s, l) => s + Number(l.declaredValue ?? l.value), 0),
    ),
    expectedReturnDate: type === "RGP" ? payload.expectedReturnDate : undefined,
    returnStatus: type === "RGP" ? "PENDING" : "NOT_APPLICABLE",
    status: "DRAFT",
    remarks: payload.remarks,
    createdBy: actor?._id,
  });

  await recordAudit({
    action: "CREATE",
    module: "inventory",
    entityType: "GatePass",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `${type} — ${reason.toLowerCase().replace(/_/g, " ")}, ${priced.length} line(s)`,
  });

  return doc;
}

export async function submitGatePass({ id, actor }) {
  const doc = await GatePass.findById(id);
  if (!doc) throw notFound("Gate pass not found");
  if (!doc.lines?.length)
    throw conflict("There is nothing on this pass to approve.");

  await assertAvailable(doc.lines, doc.warehouse);

  const out = await submitDocument({
    doc,
    module: "inventory",
    entityType: "GatePass",
    amountField: "totalValue",
    user: actor,
  });

  await recordAudit({
    action: "SUBMIT",
    module: "inventory",
    entityType: "GatePass",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
  });

  return { gatePass: out.doc, approvalRequired: out.required };
}

export async function decideGatePass({ id, action, comment, actor }) {
  const doc = await GatePass.findById(id);
  if (!doc) throw notFound("Gate pass not found");
  const out = await decideDocument({
    doc,
    module: "inventory",
    entityType: "GatePass",
    action,
    comment,
    user: actor,
  });

  await recordAudit({
    action: String(action).toUpperCase(),
    module: "inventory",
    entityType: "GatePass",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: comment,
  });

  return { gatePass: out.doc, approvalStatus: out.request.status };
}

/** Material physically leaves. Both types move it out; only NRGP consumes it. */
export async function postGatePass({ id, actor }) {
  const doc = await GatePass.findById(id);
  if (!doc) throw notFound("Gate pass not found");
  if (doc.status === "POSTED") return doc;
  if (doc.status !== "APPROVED") {
    throw conflict(
      `${doc.number} is ${String(doc.status).toLowerCase().replace(/_/g, " ")}. Only an approved pass can be posted.`,
    );
  }

  await assertAvailable(doc.lines, doc.warehouse);

  return withTransaction(async (session) => {
    for (const line of doc.lines) {
      await postMovementLine(
        {
          item: asId(line.item),
          warehouse: doc.warehouse,
          batchNo: line.batchNo,
          direction: "OUT",
          quantity: line.quantity,
          unitCost: line.unitCost,
          /* An RGP is a transfer out — the plant still owns it. An NRGP is a real
           issue, and never comes back. Different movement types so the stock
           report can tell "out on a pass" from "gone". */
          movementType: doc.type === "RGP" ? "GATE_PASS_OUT" : "ISSUE",
          referenceType: "GatePass",
          referenceId: doc._id,
          referenceNumber: doc.number,
          user: actor,
          remarks:
            `${doc.type} ${doc.reason.toLowerCase().replace(/_/g, " ")} — ${doc.party?.name || ""}`.trim(),
        },
        session,
      );
    }

    doc.status = "POSTED";
    doc.postedAt = new Date();
    doc.postedBy = actor?._id;
    if (doc.type === "NRGP") {
      doc.returnStatus = "NOT_APPLICABLE";
      doc.closedAt = new Date();
      doc.closedBy = actor?._id;
    }
    await doc.save({ session });

    await recordAudit(
      {
        action: "POST",
        module: "inventory",
        entityType: "GatePass",
        entityId: doc._id,
        entityNumber: doc.number,
        actor,
        message: `${doc.type} posted — material has left the premises`,
      },
      session,
    );

    return doc;
  });
}

/**
 * Material coming back against an RGP.
 *
 * Partial returns are the norm — three of five fixtures come back from plating
 * and two are still in the tank — so this is additive and can be called
 * repeatedly until the pass closes.
 *
 * Scrapped items are recorded as returned so the pass can close, but no stock
 * comes back for them. The material was consumed elsewhere; pretending it
 * re-entered the store and then issuing it again would put two movements in the
 * ledger where one thing happened.
 */
export async function receiveGatePassReturn({
  id,
  lines,
  documentNo,
  remarks,
  actor,
}) {
  const doc = await GatePass.findById(id);
  if (!doc) throw notFound("Gate pass not found");
  if (doc.type !== "RGP")
    throw conflict(
      "Only a returnable gate pass takes returns. An NRGP is closed when it is posted.",
    );
  if (doc.status !== "POSTED")
    throw conflict(
      "This pass has not been posted, so nothing has left to come back.",
    );
  if (doc.returnStatus === "RETURNED")
    throw conflict(`${doc.number} is already fully returned.`);

  const requested = (lines || [])
    .map((l) => ({ ...l, quantity: round2(Number(l.quantity || 0)) }))
    .filter((l) => l.quantity > 0);
  if (!requested.length)
    throw badRequest("Enter a quantity on at least one line.");

  for (const line of requested) {
    const source =
      doc.lines.id(line.gatePassLine) ||
      doc.lines.find((l) => String(asId(l.item)) === String(line.item));
    if (!source)
      throw badRequest("One of the returned lines is not on this gate pass.");

    const outstanding = round2(
      Number(source.quantity) - Number(source.returnedQty || 0),
    );
    if (line.quantity > outstanding) {
      throw conflict(
        `Only ${outstanding} of that line is still out on ${doc.number}.`,
      );
    }
    line._source = source;
  }

  return withTransaction(async (session) => {
    for (const line of requested) {
      const source = line._source;

      if (line.condition !== "SCRAPPED") {
        await postMovementLine(
          {
            item: asId(source.item),
            warehouse: doc.warehouse,
            batchNo: source.batchNo,
            direction: "IN",
            quantity: line.quantity,
            /* Back at the cost it left at. Revaluing on return would let a long
             plating job quietly restate the stock account. */
            unitCost: source.unitCost,
            movementType: "GATE_PASS_IN",
            referenceType: "GatePass",
            referenceId: doc._id,
            referenceNumber: doc.number,
            user: actor,
            remarks: `Returned against ${doc.number}${line.condition === "DAMAGED" ? " (damaged)" : ""}`,
          },
          session,
        );
      }

      source.returnedQty = round2(
        Number(source.returnedQty || 0) + line.quantity,
      );
    }

    doc.returns.push({
      date: new Date(),
      lines: requested.map((l) => ({
        gatePassLine: l._source._id,
        item: asId(l._source.item),
        quantity: l.quantity,
        condition: l.condition || "GOOD",
        remarks: l.remarks,
      })),
      receivedBy: actor?._id,
      documentNo,
      remarks,
    });

    const fullyBack = doc.lines.every(
      (l) => Number(l.returnedQty || 0) >= Number(l.quantity),
    );
    const anyBack = doc.lines.some((l) => Number(l.returnedQty || 0) > 0);
    doc.returnStatus = fullyBack ? "RETURNED" : anyBack ? "PARTIAL" : "PENDING";
    if (fullyBack) {
      doc.closedAt = new Date();
      doc.closedBy = actor?._id;
      doc.status = "CLOSED";
    }
    await doc.save({ session });

    await recordAudit(
      {
        action: "POST",
        module: "inventory",
        entityType: "GatePass",
        entityId: doc._id,
        entityNumber: doc.number,
        actor,
        message: `Return received — ${doc.returnStatus.toLowerCase()}`,
      },
      session,
    );

    return doc;
  });
}

/**
 * Gives up on an RGP that is never coming back.
 *
 * The stock already left on the outward movement, so nothing further posts —
 * this only closes the pass and records why. It requires a reason because an
 * unreturned pass written off silently is indistinguishable from theft.
 */
export async function writeOffGatePass({ id, reason, actor }) {
  const doc = await GatePass.findById(id);
  if (!doc) throw notFound("Gate pass not found");
  if (doc.type !== "RGP")
    throw conflict("Only a returnable pass can be written off.");
  if (doc.returnStatus === "RETURNED")
    throw conflict("Everything on this pass has already come back.");
  if (!reason) throw badRequest("Record why this material is not coming back.");

  doc.returnStatus = "WRITTEN_OFF";
  doc.writeOffReason = reason;
  doc.closedAt = new Date();
  doc.closedBy = actor?._id;
  doc.status = "CLOSED";
  await doc.save();

  await recordAudit({
    action: "CANCEL",
    module: "inventory",
    entityType: "GatePass",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `Written off: ${reason}`,
  });

  return doc;
}

export async function listGatePasses({
  type,
  status,
  returnStatus,
  overdue,
  search,
  limit = 50,
} = {}) {
  const filter = {};
  if (type) filter.type = type;
  if (status) filter.status = { $in: String(status).split(",") };
  if (returnStatus)
    filter.returnStatus = { $in: String(returnStatus).split(",") };
  if (search)
    filter.number = new RegExp(
      String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );

  /* The list this screen exists for: returnable passes past their date. */
  if (overdue === "true" || overdue === true) {
    filter.type = "RGP";
    filter.returnStatus = { $in: ["PENDING", "PARTIAL"] };
    filter.expectedReturnDate = { $lt: new Date() };
  }

  const rows = await GatePass.find(filter)
    .sort({ date: -1, createdAt: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .populate("party.supplier", "code name")
    .populate("party.customer", "code name")
    .populate("warehouse", "code name")
    .lean();

  const now = Date.now();
  return rows.map((r) => ({
    ...r,
    isOverdue:
      r.type === "RGP" &&
      ["PENDING", "PARTIAL"].includes(r.returnStatus) &&
      r.expectedReturnDate &&
      new Date(r.expectedReturnDate).getTime() < now,
    outstandingQty: round2(
      (r.lines || []).reduce(
        (s, l) =>
          s + Math.max(0, Number(l.quantity || 0) - Number(l.returnedQty || 0)),
        0,
      ),
    ),
  }));
}

export async function getGatePass(id) {
  const doc = await GatePass.findById(id)
    .populate("lines.item", "sku name type")
    .populate("lines.uom", "code")
    .populate("party.supplier", "code name gstin billingAddress")
    .populate("party.customer", "code name gstin billingAddress")
    .populate("warehouse", "code name")
    .populate("workOrder", "number")
    .populate("postedBy", "name")
    .populate("returns.receivedBy", "name")
    .lean();
  if (!doc) throw notFound("Gate pass not found");
  return doc;
}

export default {
  createMroIssue,
  submitMroIssue,
  decideMroIssue,
  postMroIssue,
  listMroIssues,
  getMroIssue,
  createGatePass,
  submitGatePass,
  decideGatePass,
  postGatePass,
  receiveGatePassReturn,
  writeOffGatePass,
  listGatePasses,
  getGatePass,
};
