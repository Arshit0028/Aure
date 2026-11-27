import mongoose from "mongoose";

/**
 * Dispatch — the step between "sales released it" and "closed".
 *
 * Until now the work order went from released straight to "Close": the goods
 * left the gate with no dispatch record — no vehicle, LR, e-way bill, packages
 * or checklist in the ERP, and nothing for the invoice's transport block.
 *
 * dispatchWorkOrder():
 *   1. the same four gates as before (quality + PDI, stock released to FG,
 *      invoice raised, sales released) — refused with the reasons otherwise;
 *   2. checks the transport details (vehicle, transporter or own vehicle /
 *      customer pickup, LR number and date together, 12-digit e-way bill above
 *      the threshold or a reason) and that every checklist item is ticked;
 *   3. records a Shipment linked to the work order, sales order and invoice;
 *   4. completes the invoice's transport details where they are still blank
 *      (dispatch is the owner of the LR);
 *   5. closes the work order.
 */
const M = (n) => mongoose.models[n];
const E = (status, message, code, details) =>
  Object.assign(new Error(message), {
    status,
    statusCode: status,
    expose: true,
    code,
    details,
  });
const clean = (v, max = 120) =>
  String(v ?? "")
    .replace(/[\u0000-\u001f]/g, " ")
    .trim()
    .slice(0, max);
const EWAY_THRESHOLD = () => Number(process.env.EWAY_BILL_THRESHOLD || 50000);

export const DEFAULT_CHECKLIST = [
  "Tax invoice copies with the goods",
  "PDI / routine test report attached",
  "Packing list and nameplate checked against the order",
  "Accessories and loose items packed",
  "Goods secured on the vehicle; vehicle inspected",
  "Gate pass / security check-out done",
];

/** Pure: the transport details a dispatch needs. Tested. */
export function validateDispatch(
  body = {},
  { invoiceTotal = 0, checklist = DEFAULT_CHECKLIST } = {},
) {
  const mode = ["TRANSPORTER", "OWN_VEHICLE", "CUSTOMER_PICKUP"].includes(
    body.mode,
  )
    ? body.mode
    : "TRANSPORTER";
  const vehicleNumber = clean(body.vehicleNumber, 20)
    .toUpperCase()
    .replace(/\s+/g, "");
  if (!vehicleNumber) throw E(400, "Enter the vehicle number.", "VEHICLE");
  const transporter = clean(body.transporter);
  if (mode === "TRANSPORTER" && !transporter)
    throw E(
      400,
      "Enter the transporter, or choose own vehicle / customer pickup.",
      "TRANSPORTER",
    );
  const lrNumber = clean(body.lrNumber, 40);
  const lrDate = body.lrDate ? new Date(body.lrDate) : null;
  if (lrDate && Number.isNaN(lrDate.getTime()))
    throw E(400, "The LR date is not a date.", "LR");
  if (Boolean(lrNumber) !== Boolean(lrDate))
    throw E(400, "Enter the LR number and LR date together, or neither.", "LR");
  if (mode === "TRANSPORTER" && !lrNumber)
    throw E(400, "A transporter dispatch needs the LR number and date.", "LR");
  const eway = String(body.ewayBillNumber || "").replace(/\s+/g, "");
  if (eway && !/^\d{12}$/.test(eway))
    throw E(400, "An e-way bill number has 12 digits.", "EWAY");
  const ewayReason = clean(body.ewayExemptReason, 200);
  if (!eway && invoiceTotal > EWAY_THRESHOLD() && ewayReason.length < 5) {
    throw E(
      400,
      `The consignment is worth ₹${Number(invoiceTotal).toLocaleString("en-IN")} with GST, above ₹${EWAY_THRESHOLD().toLocaleString("en-IN")} — enter the e-way bill number, or the reason none is needed.`,
      "EWAY",
    );
  }
  const ticked = new Set(
    (body.checklist || []).filter((c) => c && c.done).map((c) => c.label),
  );
  const missing = checklist.filter((l) => !ticked.has(l));
  if (missing.length)
    throw E(
      400,
      `Tick every dispatch check first: ${missing.join("; ")}.`,
      "CHECKLIST",
      { missing },
    );
  const packages = (Array.isArray(body.packages) ? body.packages : [])
    .filter((p) => clean(p.packageNo || p.contents))
    .slice(0, 50)
    .map((p, i) => ({
      packageNo: clean(p.packageNo, 30) || String(i + 1),
      weightKg: Number(p.weightKg) || undefined,
      dimensions: clean(p.dimensions, 60),
      contents: clean(p.contents, 200),
    }));
  return {
    mode,
    vehicleNumber,
    transporter:
      mode === "TRANSPORTER"
        ? transporter
        : transporter ||
          (mode === "OWN_VEHICLE" ? "Own vehicle" : "Customer pickup"),
    driverName: clean(body.driverName, 80),
    driverPhone: clean(body.driverPhone, 20),
    lrNumber: lrNumber || null,
    lrDate,
    ewayBillNumber: eway || null,
    ewayExemptReason: eway ? null : ewayReason || null,
    freightCost: Math.max(0, Number(body.freightCost) || 0),
    packages,
    remarks: clean(body.remarks, 500),
    checklistLabels: checklist,
  };
}

/**
 * Dispatch from the work order screen.
 *
 * The work order's own gates (quality + PDI, released to FG, invoice, sales
 * release) are checked as before; the shipment itself now goes through the
 * sales-order dispatch (services/soDispatch.js), so the quantity is checked
 * against what is released and not yet shipped, finished goods are issued out
 * of the FG store, and a second dispatch of the same output is refused. If a
 * dispatch approval policy applies, the shipment waits in the Dispatch desk
 * for its approver instead of leaving at once.
 */
export async function dispatchWorkOrder({ workOrderId, body, actor }) {
  if (!mongoose.isValidObjectId(String(workOrderId)))
    throw E(400, "That is not a work order id.", "BAD_ID");
  const woh = await import("./workOrderHandoff.js");
  const readiness = await woh.dispatchReadiness(workOrderId);
  if (!readiness.canDispatch)
    throw E(
      409,
      `${readiness.workOrder.number} cannot be dispatched yet: ${readiness.blockers.join(" ")}`,
      "NOT_READY",
      { blockers: readiness.blockers },
    );
  const wo = await M("WorkOrder")
    .findById(workOrderId)
    .select("number item quantity salesOrder invoice invoiceNumber")
    .lean();
  const sod = await import("./soDispatch.js");
  const position = await sod.orderPosition(wo.salesOrder);
  const line = position.lines.find((l) =>
    l.workOrders.some((w) => String(w._id) === String(wo._id)),
  );
  const open =
    line?.woOpen.find((w) => String(w._id) === String(wo._id))?.open || 0;
  if (!line || !(open > 0))
    throw E(
      409,
      `${wo.number} has nothing released to finished goods that is not already dispatched or planned.`,
      "ALREADY",
    );
  const quantity = Math.min(open, line.available);
  if (!(quantity > 0))
    throw E(
      409,
      `${wo.number}: ${open} is released but only ${line.available} can go — the FG store holds ${line.fgFree} free.`,
      "NO_STOCK",
    );

  /* The work order's own invoice covers this output — no plan invoice; it submits and posts below. */
  const plan = await sod.planShipment({
    salesOrder: wo.salesOrder,
    actor,
    invoiceDraft: false,
    autoSubmit: false,
    body: {
      ...body,
      preferWorkOrder: wo._id,
      lines: [{ salesOrderLine: line._id, quantity }],
    },
  });
  const submitted = await sod.submitShipment({ id: plan._id, actor });
  if (submitted.status !== "APPROVED") {
    return {
      shipment: { _id: plan._id, number: plan.number },
      workOrder: wo.number,
      pendingApproval: true,
      closed: false,
    };
  }
  const posted = await sod.postShipment({ id: plan._id, body, actor });

  /* The invoice's transport block, where it is still blank (dispatch owns the LR). */
  const inv = wo.invoice
    ? await M("SalesInvoice")
        .findById(wo.invoice)
        .select("soBilling woBilling")
        .lean()
    : wo.invoiceNumber
      ? await M("SalesInvoice")
          .findOne({ number: wo.invoiceNumber })
          .select("soBilling woBilling")
          .lean()
      : null;
  const v = validateDispatch(body, {
    invoiceTotal: 0,
    checklist: (body.checklist || []).map((c) => c.label),
  });
  if (inv) {
    const key = inv.soBilling
      ? "soBilling"
      : inv.woBilling
        ? "woBilling"
        : null;
    if (key) {
      const b = inv[key] || {};
      const $set = {};
      if (!b.lrNumber && v.lrNumber) {
        $set[`${key}.lrNumber`] = v.lrNumber;
        $set[`${key}.lrDate`] = v.lrDate;
      }
      if (!b.vehicleNumber) $set[`${key}.vehicleNumber`] = v.vehicleNumber;
      if (!b.transporter) $set[`${key}.transporter`] = v.transporter;
      if (!b.ewayBillNumber && v.ewayBillNumber)
        $set[`${key}.ewayBillNumber`] = v.ewayBillNumber;
      if (Object.keys($set).length)
        await M("SalesInvoice").collection.updateOne(
          { _id: inv._id },
          { $set: { ...$set, [`${key}.transportUpdatedAt`]: new Date() } },
        );
    }
  }
  return {
    shipment: posted.shipment,
    workOrder: wo.number,
    quantity,
    closed: posted.closedWorkOrders.includes(wo.number),
  };
}

/** The latest shipment carrying this work order's output (null when none). */
export async function shipmentFor(workOrderId) {
  if (!mongoose.isValidObjectId(String(workOrderId)))
    throw E(400, "That is not a work order id.", "BAD_ID");
  const wo = await M("WorkOrder")
    .findById(workOrderId)
    .select("shipment")
    .lean();
  if (!wo) throw E(404, "Work order not found", "NOT_FOUND");
  const id = new mongoose.Types.ObjectId(String(workOrderId));
  const filter = {
    status: { $nin: ["CANCELLED", "REJECTED"] },
    $or: [
      { workOrder: id },
      { "lines.allocations.workOrder": id },
      ...(wo.shipment ? [{ _id: wo.shipment }] : []),
    ],
  };
  return M("Shipment").findOne(filter).sort({ createdAt: -1 }).lean();
}

export default {
  DEFAULT_CHECKLIST,
  validateDispatch,
  dispatchWorkOrder,
  shipmentFor,
};
