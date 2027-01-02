import { saveArrival } from './gateBill.js';
import {
  GateEntry,
  PurchaseOrder,
  GatePass,
  Grn,
  Supplier,
} from "../models/index.js";
import { nextNumber } from "./numberSeries.js";
import { recordAudit } from "./audit.js";
import { round2 } from "../utils/totals.js";
import { badRequest, conflict, notFound } from "../utils/errors.js";

/**
 * The gate register.
 *
 * Deliberately writes no stock. The gate records that a vehicle arrived and what
 * its paperwork claimed; the goods receipt records what was actually counted,
 * and that is the document that touches the ledger. Keeping them apart is what
 * lets the register answer "what is on site that we have not taken into stock
 * yet" — the question it exists for.
 */

const asId = (v) => (v && v._id ? v._id : v);

/**
 * Purchase orders a vehicle could plausibly be arriving against.
 *
 * Approved and not yet fully received. A draft order has not been sent to
 * anybody, so material arriving against one means either the buyer ordered by
 * phone or the vehicle is at the wrong gate — both worth noticing rather than
 * quietly accepting.
 */
export async function openPurchaseOrders({
  supplier,
  search,
  limit = 50,
} = {}) {
  const filter = {
    status: { $in: ["APPROVED", "PARTIAL"] },
    receiptStatus: { $ne: "RECEIVED" },
  };
  if (supplier) filter.supplier = supplier;
  if (search)
    filter.number = new RegExp(
      String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );

  return PurchaseOrder.find(filter)
    .sort({ expectedDate: 1, date: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .select(
      "number date expectedDate supplier lines grandTotal receiptStatus warehouse",
    )
    .populate("supplier", "code name")
    .populate("lines.item", "sku name")
    .populate("lines.uom", "code")
    .lean()
    .then((rows) =>
      rows
        .map((po) => ({
          ...po,
          lines: (po.lines || [])
            .map((l) => ({
              ...l,
              outstandingQty: round2(
                Number(l.quantity || 0) - Number(l.receivedQty || 0),
              ),
            }))
            .filter((l) => l.outstandingQty > 0),
        }))
        .filter((po) => po.lines.length),
    );
}

export async function createGateEntry({ payload = {}, actor, bill }) {
  const sourceType = payload.sourceType || "PURCHASE_ORDER";

  if (!payload.vehicleNumber) {
    throw badRequest(
      "Record the vehicle number. It is the only thing that identifies the delivery once the paperwork is out of sight.",
    );
  }

  let po = null;
  let lines = [];
  let supplier = payload.supplier;
  let partyName = payload.partyName;

  if (sourceType === "PURCHASE_ORDER") {
    if (!payload.purchaseOrder)
      throw badRequest("Pick the purchase order this delivery is against.");

    po = await PurchaseOrder.findById(payload.purchaseOrder)
      .populate("supplier", "code name")
      .populate("lines.item", "sku name")
      .lean();
    if (!po) throw notFound("Purchase order not found");

    if (!["APPROVED", "RELEASED", "PARTIAL", "COMPLETED"].includes(po.status)) {
      throw conflict(
        `${po.number} is ${String(po.status).toLowerCase().replace(/_/g, " ")}. Material should not be accepted against an order that has not been approved — check with the buyer before letting the vehicle in.`,
      );
    }
    /* Services are completed on the PO by Purchase, not received at the gate. */
    if (po.poType === "SERVICE") {
      throw conflict(`${po.number} is a service PO — nothing is received at the gate for it. Purchase records the service completion on the PO.`);
    }

    supplier = asId(po.supplier);
    partyName = po.supplier?.name;

    /* Default to the receivable quantity when the caller omits lines (security quick entry),
       but when lines are explicitly provided (e.g. a partial vehicle bringing only some PO
       items), NEVER pull in omitted PO lines — otherwise those omitted lines get falsely
       reserved "at gate" and disappear from subsequent gate entries. */
    if (Array.isArray(payload.lines) && !payload.lines.length) {
      throw badRequest("Enter an invoice quantity for at least one PO line.");
    }
    const hasExplicitLines = Array.isArray(payload.lines);
    const declared = new Map(
      (payload.lines || []).map((l) => [
        String(l.purchaseOrderLine || l.item),
        l,
      ]),
    );
    let receivableByLine = null;
    try {
      const { positionOf } = await import("./procurement/poPosition.js");
      const { position } = await positionOf(po._id);
      receivableByLine = new Map((position?.lines || []).map((x) => [String(x._id), Number(x.receivable || 0)]));
      if (position && !position.lines.some((x) => Number(x.receivable || 0) > 0)) {
        throw conflict(
          `Everything on ${po.number} has already been received or is at the gate. This delivery is either a duplicate or against a different order.`,
        );
      }
    } catch (err) {
      if (err?.status === 409) throw err;
      if (po.receiptStatus === "RECEIVED") {
        throw conflict(
          `Everything on ${po.number} has already been received. This delivery is either a duplicate or against a different order.`,
        );
      }
      receivableByLine = null;
    }

    lines = (po.lines || [])
      .map((l) => {
        /* Quantity cancelled on the line (supplier refused) is not expected at the gate. */
        const fallbackOutstanding = round2(
          Number(l.quantity || 0) - Number(l.receivedQty || 0) - Number(l.cancelledQty || 0),
        );
        const outstanding = receivableByLine ? round2(receivableByLine.get(String(l._id)) ?? fallbackOutstanding) : fallbackOutstanding;
        const input =
          declared.get(String(l._id)) || declared.get(String(asId(l.item)));
        if (hasExplicitLines && !input) return null;
        const documentQty = input
          ? round2(Number(input.documentQty ?? input.quantity ?? outstanding))
          : outstanding;
        return {
          item: asId(l.item),
          description: l.description || l.item?.name,
          uom: asId(l.uom),
          purchaseOrderLine: l._id,
          orderedQty: round2(l.quantity),
          documentQty,
          packages: input?.packages,
          remarks: input?.remarks,
        };
      })
      .filter((l) => l && l.documentQty > 0);

    if (!lines.length)
      throw badRequest("Nothing on this order is still outstanding.");
  } else if (sourceType === "GATE_PASS_RETURN") {
    if (!payload.gatePass)
      throw badRequest(
        "Pick the gate pass this material is returning against.",
      );
    const gp = await GatePass.findById(payload.gatePass)
      .populate("lines.item", "sku name")
      .lean();
    if (!gp) throw notFound("Gate pass not found");
    if (gp.type !== "RGP")
      throw conflict("Only material sent out on a returnable pass comes back.");

    partyName = partyName || gp.party?.name;
    lines = (gp.lines || [])
      .map((l) => ({
        item: asId(l.item),
        description: l.description || l.item?.name,
        uom: asId(l.uom),
        documentQty: round2(Number(l.quantity) - Number(l.returnedQty || 0)),
      }))
      .filter((l) => l.documentQty > 0);
  } else {
    lines = (payload.lines || [])
      .map((l) => ({
        item: l.item || undefined,
        description: l.description,
        uom: l.uom || undefined,
        documentQty: round2(Number(l.documentQty ?? l.quantity ?? 0)),
        packages: l.packages,
        remarks: l.remarks,
      }))
      .filter((l) => l.documentQty > 0);
    if (!lines.length && !payload.packageCount) {
      throw badRequest("Record what arrived, or at least how many packages.");
    }
  }

  if (supplier) {
    const exists = await Supplier.exists({ _id: supplier });
    if (!exists) throw badRequest("Supplier not found.");
  }

  const fields = {
    number: await nextNumber("GateEntry"),
    entryDate: payload.entryDate || new Date(),
    entryTime: payload.entryTime,
    sourceType,
    purchaseOrder: po?._id,
    purchaseOrderNumber: po?.number,
    gatePass: payload.gatePass || undefined,
    salesOrder: payload.salesOrder || undefined,
    supplier: supplier || undefined,
    customer: payload.customer || undefined,
    partyName,
    supplierInvoiceNo: payload.supplierInvoiceNo,
    supplierInvoiceDate: payload.supplierInvoiceDate,
    supplierDcNumber: payload.supplierDcNumber,
    eWayBillNo: payload.eWayBillNo,
    lrNumber: payload.lrNumber,
    transporter: payload.transporter,
    vehicleNumber: String(payload.vehicleNumber)
      .toUpperCase()
      .replace(/\s+/g, ""),
    driverName: payload.driverName,
    driverPhone: payload.driverPhone,
    packageCount: payload.packageCount,
    grossWeight: payload.grossWeight,
    declaredValue: payload.declaredValue,
    warehouse: payload.warehouse || po?.warehouse,
    securityBy: actor?._id,
    securityName: payload.securityName,
    lines,
    gateStatus: "OPEN",
    status: "POSTED",
    remarks: payload.remarks,
    createdBy: actor?._id,
  };
  const doc = await saveArrival(GateEntry, fields, bill, actor);

  await recordAudit({
    action: "CREATE",
    module: "inventory",
    entityType: "GateEntry",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `Vehicle ${doc.vehicleNumber} in${po ? ` against ${po.number}` : ""}`,
  });

  return doc;
}

/** Material handed over to the store. Still no stock — that waits for the GRN. */
export async function markMaterialIn({ id, warehouse, actor }) {
  const doc = await GateEntry.findById(id);
  if (!doc) throw notFound("Gate entry not found");
  if (doc.gateStatus === "TURNED_AWAY")
    throw conflict("This vehicle was turned away at the gate.");
  if (doc.gateStatus !== "OPEN") return doc;

  doc.gateStatus = "RECEIVED";
  doc.materialInAt = new Date();
  if (warehouse) doc.warehouse = warehouse;
  await doc.save();

  await recordAudit({
    action: "UPDATE",
    module: "inventory",
    entityType: "GateEntry",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: "Material handed to the store — awaiting goods receipt",
  });

  return doc;
}

/**
 * Raises the goods receipt from the entry.
 *
 * Quantities default to what the paperwork claimed, which is the point: the
 * storekeeper counts, and any figure they change is a discrepancy against the
 * supplier's own document rather than a number they invented. The GRN itself
 * posts the stock — this only hands it the context.
 */
export async function createGrnFromEntry({ id, warehouse, lines, actor }) {
  const doc = await GateEntry.findById(id).populate(
    "purchaseOrder",
    "number supplier lines",
  );
  if (!doc) throw notFound("Gate entry not found");
  if (doc.gateStatus === "TURNED_AWAY")
    throw conflict(
      "This vehicle was turned away — there is nothing to receive.",
    );
  if (doc.gateStatus === "CLOSED")
    throw conflict(
      `${doc.number} is closed. Everything on it has been taken into stock.`,
    );
  if (!doc.supplier)
    throw conflict(
      "A goods receipt needs a supplier. This entry has none — raise the receipt directly instead.",
    );

  const store = warehouse || doc.warehouse;
  if (!store)
    throw badRequest("Pick the store the material is being taken into.");

  const declared = new Map(
    (lines || []).map((l) => [String(l.gateEntryLine || l.item), l]),
  );

  const grnLines = doc.lines
    .map((l) => {
      const input =
        declared.get(String(l._id)) || declared.get(String(asId(l.item)));
      const outstanding = round2(
        Number(l.documentQty) - Number(l.receivedQty || 0),
      );
      const receivedQty = round2(Number(input?.receivedQty ?? outstanding));
      if (!(receivedQty > 0)) return null;
      if (receivedQty > outstanding) {
        throw conflict(
          `Only ${outstanding} of that line is still outstanding on ${doc.number}.`,
        );
      }
      return {
        _sourceLine: l,
        item: asId(l.item),
        purchaseOrderLine: l.purchaseOrderLine,
        orderedQty: l.orderedQty,
        receivedQty,
        acceptedQty: receivedQty,
        rejectedQty: 0,
        remarks: input?.remarks,
      };
    })
    .filter(Boolean);

  if (!grnLines.length)
    throw badRequest("Enter a received quantity on at least one line.");

  const grn = await Grn.create({
    number: await nextNumber("Grn"),
    purchaseOrder: asId(doc.purchaseOrder),
    supplier: doc.supplier,
    date: new Date(),
    warehouse: store,
    supplierDcNumber: doc.supplierDcNumber || doc.supplierInvoiceNo,
    vehicleNumber: doc.vehicleNumber,
    lines: grnLines.map(({ _sourceLine, ...rest }) => rest),
    status: "DRAFT",
    remarks: `Against gate entry ${doc.number}`,
    createdBy: actor?._id,
  });

  for (const line of grnLines) {
    const source = doc.lines.id(line._sourceLine._id);
    if (source)
      source.receivedQty = round2(
        Number(source.receivedQty || 0) + line.receivedQty,
      );
  }

  doc.grns = [...new Set([...(doc.grns || []).map(String), String(grn._id)])];
  if (doc.gateStatus === "OPEN") {
    doc.gateStatus = "RECEIVED";
    doc.materialInAt = doc.materialInAt || new Date();
  }
  if (
    doc.lines.every((l) => Number(l.receivedQty || 0) >= Number(l.documentQty))
  ) {
    doc.gateStatus = "CLOSED";
  }
  await doc.save();

  await recordAudit({
    action: "CREATE",
    module: "purchase",
    entityType: "Grn",
    entityId: grn._id,
    entityNumber: grn.number,
    actor,
    message: `Raised from gate entry ${doc.number}`,
  });

  return { grn, gateEntry: doc };
}

/** Refused at the gate. Needs a reason — the supplier will ask. */
export async function turnAway({ id, reason, actor }) {
  const doc = await GateEntry.findById(id);
  if (!doc) throw notFound("Gate entry not found");
  if (doc.grns?.length)
    throw conflict(
      "A goods receipt has already been raised against this entry.",
    );
  if (!reason) throw badRequest("Record why the vehicle was turned away.");

  doc.gateStatus = "TURNED_AWAY";
  doc.turnedAwayReason = reason;
  doc.vehicleOutAt = new Date();
  await doc.save();

  await recordAudit({
    action: "CANCEL",
    module: "inventory",
    entityType: "GateEntry",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: `Turned away: ${reason}`,
  });

  return doc;
}

export async function recordVehicleOut({ id, actor }) {
  const doc = await GateEntry.findById(id);
  if (!doc) throw notFound("Gate entry not found");
  doc.vehicleOutAt = new Date();
  await doc.save();
  await recordAudit({
    action: "UPDATE",
    module: "inventory",
    entityType: "GateEntry",
    entityId: doc._id,
    entityNumber: doc.number,
    actor,
    message: "Vehicle out",
  });
  return doc;
}

export async function listGateEntries({
  gateStatus,
  sourceType,
  purchaseOrder,
  search,
  limit = 50,
} = {}) {
  const filter = {};
  if (gateStatus) filter.gateStatus = { $in: String(gateStatus).split(",") };
  if (sourceType) filter.sourceType = sourceType;
  if (purchaseOrder) filter.purchaseOrder = purchaseOrder;
  if (search) {
    const rx = new RegExp(
      String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      "i",
    );
    filter.$or = [
      { number: rx },
      { vehicleNumber: rx },
      { supplierInvoiceNo: rx },
      { purchaseOrderNumber: rx },
    ];
  }

  const rows = await GateEntry.find(filter)
    .sort({ entryDate: -1, createdAt: -1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .populate("supplier", "code name")
    .populate("warehouse", "code name")
    .populate("grns", "number status")
    .lean();

  const now = Date.now();
  const closedWithUnreceived = rows.filter(
    (r) =>
      r.gateStatus === "CLOSED" &&
      r.purchaseOrder &&
      (r.lines || []).some((l) => Number(l.documentQty || 0) - Number(l.receivedQty || 0) > 0.0005),
  );
  const posById = new Map();
  if (closedWithUnreceived.length) {
    try {
      const poIds = [...new Set(closedWithUnreceived.map((r) => String(r.purchaseOrder)))];
      const [{ computePosition, loadFactsMany, tolerancePct }, { computeGateReopenable }] = await Promise.all([
        import("./procurement/poPosition.js"),
        import("./procurement/receiving.js"),
      ]);
      const [pos, factsByPo] = await Promise.all([
        PurchaseOrder.find({ _id: { $in: poIds } }).select("number status supplier lines").lean(),
        loadFactsMany(poIds),
      ]);
      for (const po of pos) {
        const facts = factsByPo.get(String(po._id));
        posById.set(String(po._id), { position: computePosition({ po, ...facts, tolerance: tolerancePct() }), computeGateReopenable });
      }
    } catch { /* fallback to zero reopenable if procurement models unavailable */ }
  }

  return rows.map((r) => {
    const outstandingQty = round2(
      (r.lines || []).reduce(
        (s, l) =>
          s +
          (r.gateStatus === "CLOSED"
            ? 0
            : Math.max(0, Number(l.documentQty || 0) - Number(l.receivedQty || 0) - Number(l.discrepancyQty || 0))),
        0,
      ),
    );
    const shortQty = round2(
      (r.lines || []).reduce(
        (s, l) => s + Math.max(0, Number(l.discrepancyQty || 0)),
        0,
      ),
    );
    const poInfo = r.gateStatus === "CLOSED" && r.purchaseOrder ? posById.get(String(r.purchaseOrder)) : null;
    const reopenableQty = poInfo ? round2(poInfo.computeGateReopenable(r, poInfo.position).reopenableQty) : 0;
    return {
      ...r,
      /* How long the material has been on site without being taken into stock.
         The number this register exists to surface. */
      hoursOnSite: ["OPEN", "RECEIVED"].includes(r.gateStatus)
        ? Math.round((now - new Date(r.entryDate).getTime()) / 36e5)
        : null,
      outstandingQty,
      shortQty,
      reopenableQty,
    };
  });
}

export async function getGateEntry(id) {
  const doc = await GateEntry.findById(id)
    .populate("lines.item", "sku name type")
    .populate("lines.uom", "code")
    .populate("supplier", "code name gstin")
    .populate("purchaseOrder", "number date expectedDate status receiptStatus")
    .populate("gatePass", "number type")
    .populate("warehouse", "code name")
    .populate("grns", "number status date")
    .populate("securityBy", "name")
    .lean();
  if (!doc) throw notFound("Gate entry not found");
  return doc;
}

export default {
  openPurchaseOrders,
  createGateEntry,
  markMaterialIn,
  createGrnFromEntry,
  turnAway,
  recordVehicleOut,
  listGateEntries,
  getGateEntry,
};
