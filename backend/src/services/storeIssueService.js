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
import { availableQty, postMovementLine, issueFifo, postOutbound } from "./stockService.js";
import { withTransaction } from "../config/db.js";
import { submitDocument, decideDocument } from "./documentFlow.js";
import { recordAudit } from "./audit.js";
import { announceAsync } from "./notificationCentre.js";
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
    const quantity = Number(Number(l.quantity || 0).toFixed(6));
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
  return withTransaction(async (session) => {
    const doc = await MroIssue.findById(id).session(session);
    if (!doc) throw notFound("MRO issue not found");
    if (doc.status === "POSTED") return doc;
    if (doc.status !== "APPROVED") throw conflict("Only an approved issue can be posted.");
    const claim = await MroIssue.updateOne({ _id: doc._id, status: "APPROVED" }, { $set: { postedAt: new Date(), postedBy: actor?._id } }, { session });
    if (claim.matchedCount !== 1) throw conflict("MRO posting state changed; retry.");
    for (const line of doc.lines) {
      const entries = await postOutbound({
        item: asId(line.item), warehouse: doc.warehouse, batchNo: line.batchNo,
        quantity: line.quantity, movementType: "MRO_ISSUE", referenceType: "MroIssue",
        referenceId: doc._id, referenceNumber: doc.number, user: actor,
        remarks: line.remarks || `MRO ${doc.purpose.toLowerCase()}`, allowNegative: false,
      }, session);
      line.value = round2(entries.reduce((sum,e)=>sum+Number(e.value||0),0));
      line.unitCost = line.quantity ? Number((line.value / line.quantity).toFixed(6)) : 0;
      line.allocations = entries.map(e => ({ batchNo: e.batchNo || "", quantity: e.quantity, unitCost: e.unitCost }));
    }
    doc.totalValue = round2(doc.lines.reduce((total, line) => total + line.value, 0));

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
 *
 * Stock is right at every step (round 50):
 *   create / submit   checked against free stock less what other passes waiting to post already
 *                     claim on the same item and store — two passes cannot both be promised the
 *                     last ten units. Same item on two lines is checked as one quantity.
 *   post              claimed with one atomic status change inside the transaction, then drawn
 *                     FIFO across batches (the batch named on the line first) — never below zero,
 *                     whatever ALLOW_NEGATIVE_STOCK says. Two clicks post once.
 *   return            re-read inside the transaction, so two returns at once cannot bring back
 *                     more than went out; goes back into the batches it left, at their cost.
 *   cancel            before posting: nothing moved, nothing to undo. Posted but not yet out of
 *                     the gate: the outward movement is reversed batch for batch. Out of the gate:
 *                     refused — receive it back, or write it off.
 *   one form, one pass  the screen sends a request key; the same key from the same person returns
 *                     the pass already created instead of a second one.
 * ========================================================================== */

const GP_WAITING = ["PENDING_APPROVAL", "APPROVED"];
const toId = (v) => new mongoose.Types.ObjectId(String(asId(v)));

/** Quantities other passes (submitted or approved, not yet posted) already claim, by item. */
async function claimedByOtherPasses(itemIds, warehouse, excludeId) {
  const rows = await GatePass.aggregate([
    { $match: { warehouse: toId(warehouse), status: { $in: GP_WAITING }, "lines.item": { $in: itemIds.map(toId) }, ...(excludeId ? { _id: { $ne: toId(excludeId) } } : {}) } },
    { $unwind: "$lines" },
    { $match: { "lines.item": { $in: itemIds.map(toId) } } },
    { $group: { _id: "$lines.item", qty: { $sum: "$lines.quantity" }, passes: { $addToSet: "$number" } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r]));
}

/** Pure: lines summed per item (and the batch, when one is named). Tested. */
export function demandByItem(lines = []) {
  const m = new Map();
  for (const l of lines) {
    const key = String(asId(l.item));
    const e = m.get(key) || { item: key, quantity: 0, batches: new Set() };
    e.quantity = round2(e.quantity + Number(l.quantity || 0));
    if (l.batchNo) e.batches.add(l.batchNo);
    m.set(key, e);
  }
  return [...m.values()];
}

/** Refuses a pass whose lines are not covered by free stock in that store, after other passes' claims. */
async function assertPassCovered(lines, warehouse, excludeId) {
  const demand = demandByItem(lines);
  const claimed = await claimedByOtherPasses(demand.map((d) => d.item), warehouse, excludeId);
  const items = new Map((await Item.find({ _id: { $in: demand.map((d) => d.item) } }).select("sku name").lean()).map((i) => [String(i._id), i]));
  for (const d of demand) {
    const stock = await availableQty(d.item, warehouse);
    const other = claimed.get(d.item);
    const free = round2(stock.free - Number(other?.qty || 0));
    if (d.quantity > free) {
      const it = items.get(d.item);
      throw conflict(
        `Not enough free stock of ${it?.sku || "an item"}${it?.name ? ` (${it.name})` : ""} in this store: ${round2(stock.free)} free${other ? `, ${round2(other.qty)} already on ${other.passes.join(", ")} waiting to post` : ""} — ${Math.max(0, free)} can go, ${d.quantity} asked.`,
        { itemId: d.item, sku: it?.sku, available: round2(stock.free), claimedByOthers: round2(other?.qty || 0), requested: d.quantity },
      );
    }
  }
}

export async function createGatePass({ payload = {}, actor }) {
  const type = payload.type;
  if (!GATE_PASS_REASONS[type])
    throw badRequest(
      "A gate pass must be RGP (returnable) or NRGP (non-returnable).",
    );

  /* One form, one pass: a retried or double-sent create returns the pass it already made. */
  const requestKey = payload.requestKey ? String(payload.requestKey).slice(0, 80) : undefined;
  if (requestKey && actor?._id) {
    const existing = await GatePass.findOne({ createdBy: actor._id, requestKey });
    if (existing) return existing;
  }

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

  const raw = payload.lines || [];
  if (raw.some((l) => l.item && (!Number.isFinite(Number(l.quantity)) || Number(l.quantity) < 0)))
    throw badRequest("Quantities must be numbers of zero or more.");
  const lines = raw.filter((l) => l.item && Number(l.quantity) > 0);
  if (!lines.length)
    throw badRequest("A gate pass needs at least one item with a quantity.");
  if (!payload.warehouse)
    throw badRequest("Pick the store the material leaves from.");
  const store = await Warehouse.findById(payload.warehouse).select("code type isActive").lean();
  if (!store) throw badRequest("That store does not exist.");

  const party = payload.party || {};
  if (!party.supplier && !party.customer && !party.name) {
    throw badRequest(
      "Say who the material is going to — the gate will not release it otherwise.",
    );
  }

  /* Services are not material: nothing of theirs can leave through the gate. */
  const masters = await Item.find({ _id: { $in: lines.map((l) => asId(l.item)) } }).select("sku type").lean();
  const service = masters.find((i) => i.type === "SERVICE");
  if (service) throw badRequest(`${service.sku} is a service — only material goes out on a gate pass.`);

  /* The return date: entered, or worked out from the reason's return days (settings). */
  const date = payload.date ? new Date(payload.date) : new Date();
  let expectedReturnDate;
  let returnDueSource;
  let returnDays;
  if (type === "RGP") {
    const { getSettings, defaultDueDate, startOfPlantDay } = await import("./gatePassReminders.js");
    if (payload.expectedReturnDate) {
      expectedReturnDate = new Date(payload.expectedReturnDate);
      if (Number.isNaN(expectedReturnDate.getTime())) throw badRequest("The expected return date is not a date.");
      if (expectedReturnDate < startOfPlantDay(date)) throw badRequest("The expected return date is before the pass date.");
      returnDueSource = "ENTERED";
      returnDays = Math.round((startOfPlantDay(expectedReturnDate) - startOfPlantDay(date)) / 86_400_000);
    } else {
      const due = defaultDueDate(date, reason, await getSettings());
      expectedReturnDate = due.date;
      returnDays = due.days;
      returnDueSource = "DEFAULT";
    }
  }

  await assertPassCovered(lines, payload.warehouse);
  const priced = await priceLines(lines);

  let doc;
  try {
    doc = await GatePass.create({
      number: await nextNumber(
        type === "RGP" ? "ReturnableGatePass" : "NonReturnableGatePass",
      ),
      type,
      date,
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
      expectedReturnDate,
      returnDueSource,
      returnDays,
      returnStatus: type === "RGP" ? "PENDING" : "NOT_APPLICABLE",
      status: "DRAFT",
      remarks: payload.remarks,
      requestKey,
      createdBy: actor?._id,
    });
  } catch (err) {
    /* The same form sent twice at the same instant: the second insert hits the request-key index. */
    if (err?.code === 11000 && requestKey) {
      const existing = await GatePass.findOne({ createdBy: actor?._id, requestKey });
      if (existing) return existing;
    }
    throw err;
  }

  await recordAudit({
    action: "CREATE",
    module: "inventory",
    entityType: "GatePass",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `${type} — ${reason.toLowerCase().replace(/_/g, " ")}, ${priced.length} line(s)${type === "RGP" ? `, due back ${expectedReturnDate.toISOString().slice(0, 10)}${returnDueSource === "DEFAULT" ? ` (${returnDays} days for ${reason.toLowerCase().replace(/_/g, " ")})` : ""}` : ""}`,
  });

  return doc;
}

export async function submitGatePass({ id, actor }) {
  const doc = await GatePass.findById(id);
  if (!doc) throw notFound("Gate pass not found");
  if (!doc.lines?.length)
    throw conflict("There is nothing on this pass to approve.");
  if (doc.status !== "DRAFT")
    throw conflict(`${doc.number} is ${String(doc.status).toLowerCase().replace(/_/g, " ")} — only a draft is sent for approval.`);

  await assertPassCovered(doc.lines, doc.warehouse, doc._id);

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

/**
 * The store releases the material, before anybody approves the pass.
 *
 * Sales can raise a pass for material it does not hold and cannot see. Signing
 * one off before the store has been to the racks authorises a quantity nobody
 * has confirmed is there, and the first anyone hears of it is the gate. So the
 * store goes first.
 *
 * No stock moves here. Releasing says "this is picked and staged against your
 * pass"; POST is still the only place material leaves and the only place the
 * ledger is touched. The coverage check runs anyway, so a release cannot be
 * recorded against stock that is not in the warehouse.
 */
export async function releaseGatePass({ id, note, actor }) {
  const doc = await GatePass.findById(id);
  if (!doc) throw notFound("Gate pass not found");
  if (doc.status === "CANCELLED") throw conflict(`${doc.number} is cancelled.`);
  if (doc.status === "DRAFT") {
    throw conflict(`${doc.number} has not been sent to the store yet.`);
  }
  /* Releasing twice is a second click, not an error — the first one stands. */
  if (doc.release?.status === "RELEASED") return doc;

  await assertPassCovered(doc.lines, doc.warehouse, doc._id);

  doc.release = {
    status: "RELEASED",
    by: actor?._id,
    at: new Date(),
    note: note || "",
  };
  doc.updatedBy = actor?._id;
  await doc.save();

  await recordAudit({
    action: "RELEASE",
    module: "inventory",
    entityType: "GatePass",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: note,
  });
  announceAsync("GatePass.released", doc.toObject(), { actor });

  return doc;
}

/**
 * Pure. Tested. May this decision be taken yet?
 *
 * Nothing is approved until the store has released the material. Rejecting and
 * asking for changes stay open — those are ways of saying no, and making
 * somebody pick material before they are allowed to refuse the request would be
 * exactly backwards.
 */
export function releaseBlocksDecision(doc, action) {
  if (String(action).toUpperCase() !== "APPROVE") return false;
  return doc?.release?.status !== "RELEASED";
}

export async function decideGatePass({ id, action, comment, actor }) {
  const doc = await GatePass.findById(id);
  if (!doc) throw notFound("Gate pass not found");
  if (releaseBlocksDecision(doc, action)) {
    throw conflict(
      `${doc.number} has not been released by the store yet. The material is released first, then the pass is approved.`,
    );
  }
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

/** Material physically leaves. Both types move it out; only NRGP consumes it. Posts once. */
export async function postGatePass({ id, actor }) {
  const first = await GatePass.findById(id).lean();
  if (!first) throw notFound("Gate pass not found");
  if (first.status === "POSTED" || first.postedAt) return GatePass.findById(id);
  if (first.status !== "APPROVED") {
    throw conflict(
      `${first.number} is ${String(first.status).toLowerCase().replace(/_/g, " ")}. Only an approved pass can be posted.`,
    );
  }
  /* A clear refusal before any write; the ledger checks again, inside the transaction. */
  await assertPassCovered(first.lines, first.warehouse, first._id);

  return withTransaction(async (session) => {
    const now = new Date();
    /* The claim: one atomic status change. A second click, a retry, or another process finds it
       already POSTED and gets the posted pass back without touching the ledger. */
    const claim = await GatePass.updateOne(
      { _id: first._id, status: "APPROVED", postedAt: null },
      { $set: { status: "POSTED", postedAt: now, postedBy: actor?._id } },
      { session },
    );
    const doc = await GatePass.findById(first._id).session(session);
    if (!claim.modifiedCount) return doc;

    for (const line of doc.lines) {
      /* FIFO across batches (the line's batch first). Never below zero for a gate pass. */
      const out = await issueFifo(
        {
          item: asId(line.item),
          warehouse: doc.warehouse,
          quantity: line.quantity,
          batchNo: line.batchNo || undefined,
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
          allowNegative: false,
        },
        session,
      );
      line.allocations = out.entries.map((e) => ({
        batchNo: e.batchNo || "",
        quantity: e.quantity,
        unitCost: e.unitCost,
        returnedQty: 0,
      }));
      /* The pass carries what actually left: its book value at issue cost. */
      line.value = round2(out.totalValue);
      line.unitCost = line.quantity > 0 ? round2(out.totalValue / line.quantity) : line.unitCost;
    }
    doc.totalValue = round2(doc.lines.reduce((s, l) => s + Number(l.value || 0), 0));
    if (doc.type === "NRGP") {
      doc.returnStatus = "NOT_APPLICABLE";
      doc.closedAt = now;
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
        message: `${doc.type} posted — ${doc.lines.length} line(s), value ${doc.totalValue}; stock out of ${doc.lines.map((l) => (l.allocations || []).map((a) => `${a.batchNo || "unbatched"} × ${a.quantity}`).join(" + ")).join("; ")}`,
      },
      session,
    );

    return doc;
  });
}

/** Pure: splits a returned quantity across the batches that left, oldest first. Tested. */
export function returnAllocation(allocations = [], quantity) {
  let remaining = round2(quantity);
  const out = [];
  for (const [i, a] of allocations.entries()) {
    if (remaining <= 0) break;
    const room = round2(Number(a.quantity || 0) - Number(a.returnedQty || 0));
    const take = round2(Math.min(room, remaining));
    if (take > 0) { out.push({ index: i, batchNo: a.batchNo || "", quantity: take, unitCost: a.unitCost }); remaining = round2(remaining - take); }
  }
  return { parts: out, unplaced: remaining };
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
  requestKey,
  actor,
}) {
  const requested = (lines || [])
    .map((l) => ({ ...l, quantity: round2(Number(l.quantity || 0)) }))
    .filter((l) => l.quantity > 0);
  if ((lines || []).some((l) => !Number.isFinite(Number(l.quantity || 0)) || Number(l.quantity || 0) < 0))
    throw badRequest("Returned quantities must be numbers of zero or more.");
  if (!requested.length)
    throw badRequest("Enter a quantity on at least one line.");
  const key = requestKey ? String(requestKey).slice(0, 80) : null;

  return withTransaction(async (session) => {
    /* Read inside the transaction: a second return running at the same moment conflicts here
       and retries against the quantities this one leaves — it cannot bring back more than went out. */
    const doc = await GatePass.findById(id).session(session);
    if (!doc) throw notFound("Gate pass not found");
    if (key && (doc.returns || []).some((r) => r.requestKey === key)) return doc; // the same return, sent again
    if (doc.type !== "RGP")
      throw conflict(
        "Only a returnable gate pass takes returns. An NRGP is closed when it is posted.",
      );
    if (doc.status !== "POSTED")
      throw conflict(
        doc.status === "CLOSED" ? `${doc.number} is closed — ${doc.returnStatus === "WRITTEN_OFF" ? "written off" : "everything on it is back"}.`
          : "This pass has not been posted, so nothing has left to come back.",
      );

    /* Per line, everything asked for on this return together. */
    const perLine = new Map();
    for (const line of requested) {
      const source =
        doc.lines.id(line.gatePassLine) ||
        doc.lines.find((l) => String(asId(l.item)) === String(line.item));
      if (!source)
        throw badRequest("One of the returned lines is not on this gate pass.");
      const e = perLine.get(String(source._id)) || { source, total: 0 };
      e.total = round2(e.total + line.quantity);
      perLine.set(String(source._id), e);
      line._source = source;
    }
    for (const { source, total } of perLine.values()) {
      const outstanding = round2(Number(source.quantity) - Number(source.returnedQty || 0));
      if (total > outstanding)
        throw conflict(`Only ${outstanding} of that line is still out on ${doc.number}; ${total} entered.`);
    }

    const now = new Date();
    for (const line of requested) {
      const source = line._source;
      /* Back into the batches it left from, at the cost it left at. Passes posted before
         allocations were recorded come back the way they went: the line's own batch and cost. */
      const allocs = source.allocations?.length ? source.allocations : [{ batchNo: source.batchNo || "", quantity: source.quantity, unitCost: source.unitCost, returnedQty: source.returnedQty || 0 }];
      const split = returnAllocation(allocs, line.quantity);
      for (const part of split.parts) {
        if (line.condition !== "SCRAPPED") {
          await postMovementLine(
            {
              item: asId(source.item),
              warehouse: doc.warehouse,
              batchNo: part.batchNo,
              direction: "IN",
              quantity: part.quantity,
              /* Back at the cost it left at. Revaluing on return would let a long
               plating job quietly restate the stock account. */
              unitCost: part.unitCost,
              movementType: "GATE_PASS_IN",
              referenceType: "GatePass",
              referenceId: doc._id,
              referenceNumber: doc.number,
              user: actor,
              remarks: `Returned against ${doc.number}${line.condition === "DAMAGED" ? " (damaged)" : ""}${documentNo ? ` · ${documentNo}` : ""}`,
            },
            session,
          );
        }
        if (source.allocations?.length) source.allocations[part.index].returnedQty = round2(Number(source.allocations[part.index].returnedQty || 0) + part.quantity);
      }

      source.returnedQty = round2(
        Number(source.returnedQty || 0) + line.quantity,
      );
    }

    doc.returns.push({
      date: now,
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
      requestKey: key || undefined,
    });

    const fullyBack = doc.lines.every(
      (l) => Number(l.returnedQty || 0) >= Number(l.quantity),
    );
    const anyBack = doc.lines.some((l) => Number(l.returnedQty || 0) > 0);
    doc.returnStatus = fullyBack ? "RETURNED" : anyBack ? "PARTIAL" : "PENDING";
    if (fullyBack) {
      doc.closedAt = now;
      doc.closedBy = actor?._id;
      doc.status = "CLOSED";
      /* Back in full: its overdue reminders stop. */
      doc.set("reminder.stoppedAt", now);
      doc.set("reminder.stopReason", "RETURNED");
      doc.set("reminder.nextAt", null);
    }
    doc.markModified("lines");
    await doc.save({ session });

    await recordAudit(
      {
        action: "POST",
        module: "inventory",
        entityType: "GatePass",
        entityId: doc._id,
        entityNumber: doc.number,
        actor,
        message: `Return received — ${requested.map((l) => `${l.quantity}${l.condition && l.condition !== "GOOD" ? ` ${l.condition.toLowerCase()}` : ""}`).join(", ")}; ${doc.returnStatus.toLowerCase()}`,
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
  if (doc.status !== "POSTED")
    throw conflict(`${doc.number} is ${String(doc.status).toLowerCase().replace(/_/g, " ")} — only a posted pass with material still out can be written off.`);
  if (doc.returnStatus === "RETURNED")
    throw conflict("Everything on this pass has already come back.");
  if (!reason || String(reason).trim().length < 5) throw badRequest("Record why this material is not coming back (at least 5 characters).");

  const now = new Date();
  const claim = await GatePass.updateOne(
    { _id: doc._id, status: "POSTED", returnStatus: { $in: ["PENDING", "PARTIAL"] } },
    { $set: { returnStatus: "WRITTEN_OFF", writeOffReason: String(reason).trim().slice(0, 500), closedAt: now, closedBy: actor?._id, status: "CLOSED", "reminder.stoppedAt": now, "reminder.stopReason": "WRITTEN_OFF", "reminder.nextAt": null } },
  );
  if (!claim.modifiedCount) throw conflict(`${doc.number} changed a moment ago — reload it.`);

  await recordAudit({
    action: "CANCEL",
    module: "inventory",
    entityType: "GatePass",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `Written off: ${reason}`,
  });

  return GatePass.findById(doc._id);
}

/**
 * Cancels a pass.
 *
 *   Draft, waiting for approval or approved   nothing has moved: the pass is cancelled (a pending
 *                                             approval request is withdrawn with it).
 *   Posted, still inside the gate             the outward movement is reversed — the same batches,
 *                                             quantities and costs back in — then cancelled.
 *   Left the gate, or anything returned       refused: the material is out there. Receive it back
 *                                             or write it off instead.
 */
export async function cancelGatePass({ id, reason, actor }) {
  const why = String(reason || "").trim().slice(0, 500);
  if (why.length < 5) throw badRequest("Say why the gate pass is cancelled (at least 5 characters).");
  const first = await GatePass.findById(id).lean();
  if (!first) throw notFound("Gate pass not found");
  if (first.status === "CANCELLED") return GatePass.findById(id);
  if (["CLOSED", "REJECTED"].includes(first.status))
    throw conflict(`${first.number} is ${first.status.toLowerCase()} — there is nothing left to cancel.`);
  if (first.exitedAt)
    throw conflict(`${first.number} left the gate on ${new Date(first.exitedAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} — it cannot be cancelled. ${first.type === "RGP" ? "Receive the material back, or write the pass off." : "The material has gone."}`);
  if ((first.lines || []).some((l) => Number(l.returnedQty || 0) > 0))
    throw conflict(`Material has already come back against ${first.number} — receive the rest, or write it off.`);

  const posted = first.status === "POSTED";
  const out = await withTransaction(async (session) => {
    const now = new Date();
    const claim = await GatePass.updateOne(
      { _id: first._id, status: first.status, exitedAt: null },
      { $set: { status: "CANCELLED", cancelledAt: now, cancelledBy: actor?._id, cancelReason: why, returnStatus: first.type === "RGP" ? first.returnStatus : "NOT_APPLICABLE", "reminder.stoppedAt": now, "reminder.stopReason": "CANCELLED", "reminder.nextAt": null, ...(posted ? { reversedAt: now } : {}) }, $unset: { deliveryChallan: "", deliveryChallanNumber: "" } },
      { session },
    );
    if (!claim.modifiedCount) throw conflict(`${first.number} changed a moment ago — reload it.`);
    const doc = await GatePass.findById(first._id).session(session);

    if (posted) {
      for (const line of doc.lines) {
        const allocs = line.allocations?.length ? line.allocations : [{ batchNo: line.batchNo || "", quantity: line.quantity, unitCost: line.unitCost }];
        for (const a of allocs) {
          if (!(Number(a.quantity) > 0)) continue;
          await postMovementLine(
            {
              item: asId(line.item),
              warehouse: doc.warehouse,
              batchNo: a.batchNo || "",
              direction: "IN",
              quantity: a.quantity,
              unitCost: a.unitCost,
              movementType: doc.type === "RGP" ? "GATE_PASS_IN" : "RETURN_IN",
              referenceType: "GatePass",
              referenceId: doc._id,
              referenceNumber: doc.number,
              user: actor,
              remarks: `Cancelled ${doc.number} before it left the gate — outward movement reversed: ${why}`,
            },
            session,
          );
        }
      }
    }
    if (first.status === "PENDING_APPROVAL" && first.approval?.requestId) {
      await mongoose.models.ApprovalRequest.updateOne({ _id: first.approval.requestId, status: "PENDING" }, { $set: { status: "CANCELLED", updatedBy: actor?._id } }, { session });
    }
    await recordAudit(
      {
        action: "CANCEL",
        module: "inventory",
        entityType: "GatePass",
        entityId: doc._id,
        entityNumber: doc.number,
        actor,
        message: `Cancelled${posted ? " — stock movement reversed" : ""}: ${why}`,
      },
      session,
    );
    return doc;
  });

  /* The challan issued for it (Finance) is cancelled with it — it described a movement that did not happen. */
  if (first.deliveryChallan) {
    await mongoose.models.DeliveryChallan?.updateOne({ _id: first.deliveryChallan, status: { $ne: "CANCELLED" } }, { $set: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: `Gate pass ${first.number} cancelled: ${why}` }, $unset: { activeKey: "" } }).catch(() => {});
  }
  return out;
}

/** Moves the expected return date (agreed with the party). Reminders start again from the new date. */
export async function extendReturnDate({ id, expectedReturnDate, reason, actor }) {
  const why = String(reason || "").trim().slice(0, 300);
  if (why.length < 5) throw badRequest("Say why the return date moves (at least 5 characters).");
  const doc = await GatePass.findById(id);
  if (!doc) throw notFound("Gate pass not found");
  if (doc.type !== "RGP") throw conflict("Only a returnable pass has a return date.");
  if (!["DRAFT", "PENDING_APPROVAL", "APPROVED", "POSTED"].includes(doc.status) || !["PENDING", "PARTIAL"].includes(doc.returnStatus))
    throw conflict(`${doc.number} is ${String(doc.status).toLowerCase()} — its return date no longer matters.`);
  const next = new Date(expectedReturnDate);
  if (Number.isNaN(next.getTime())) throw badRequest("The new return date is not a date.");
  const { startOfPlantDay } = await import("./gatePassReminders.js");
  if (next < startOfPlantDay(doc.date)) throw badRequest("The new return date is before the pass date.");
  const before = doc.expectedReturnDate;
  doc.expectedReturnDate = next;
  doc.returnDueSource = "ENTERED";
  /* A new date is a new promise: the reminder count starts again, the history stays. */
  doc.set("reminder.count", 0);
  doc.set("reminder.level", 0);
  doc.set("reminder.nextAt", null);
  doc.reminderLog.push({ at: new Date(), kind: "MANUAL", level: 0, escalated: false, by: actor?._id, byName: actor?.name || actor?.email, note: `Return date moved from ${before ? new Date(before).toISOString().slice(0, 10) : "—"} to ${next.toISOString().slice(0, 10)}: ${why}` });
  await doc.save();
  await recordAudit({ action: "UPDATE", module: "inventory", entityType: "GatePass", entityId: doc._id, entityNumber: doc.number, actor, message: `Return date ${before ? new Date(before).toISOString().slice(0, 10) : "—"} → ${next.toISOString().slice(0, 10)}: ${why}` });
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
  const { daysOverdue, isOverdue, startOfPlantDay } = await import("./gatePassReminders.js");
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

  /* The list this screen exists for: returnable passes past their date (plant days). */
  if (overdue === "true" || overdue === true) {
    filter.type = "RGP";
    filter.status = "POSTED";
    filter.returnStatus = { $in: ["PENDING", "PARTIAL"] };
    filter.expectedReturnDate = { $lt: startOfPlantDay(new Date()) };
  }

  const rows = await GatePass.find(filter)
    .sort({ date: -1, createdAt: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .populate("party.supplier", "code name")
    .populate("party.customer", "code name")
    .populate("warehouse", "code name")
    .populate("lines.item", "sku name")
    .populate("lines.uom", "code")
    .lean();

  const now = new Date();
  return rows.map((r) => ({
    ...r,
    reminderLog: undefined,
    isOverdue: isOverdue(r, now),
    daysOverdue: r.type === "RGP" && r.expectedReturnDate ? daysOverdue(r.expectedReturnDate, now) : null,
    outstandingQty: round2(
      (r.lines || []).reduce(
        (s, l) =>
          s + Math.max(0, Number(l.quantity || 0) - Number(l.returnedQty || 0)),
        0,
      ),
    ),
    /* What the screen may offer: cancel only while nothing is out of the gate or back. */
    cancellable: !["CANCELLED", "CLOSED", "REJECTED"].includes(r.status) && !r.exitedAt && !(r.lines || []).some((l) => Number(l.returnedQty || 0) > 0),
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
    .populate("cancelledBy", "name")
    .populate("returns.receivedBy", "name")
    .lean();
  if (!doc) throw notFound("Gate pass not found");
  const { daysOverdue, isOverdue } = await import("./gatePassReminders.js");
  return {
    ...doc,
    isOverdue: isOverdue(doc),
    daysOverdue: doc.type === "RGP" && doc.expectedReturnDate ? daysOverdue(doc.expectedReturnDate) : null,
    cancellable: !["CANCELLED", "CLOSED", "REJECTED"].includes(doc.status) && !doc.exitedAt && !(doc.lines || []).some((l) => Number(l.returnedQty || 0) > 0),
  };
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
  cancelGatePass,
  extendReturnDate,
  listGatePasses,
  getGatePass,
  demandByItem,
  returnAllocation,
};
