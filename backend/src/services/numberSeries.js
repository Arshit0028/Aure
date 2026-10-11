import dayjs from "dayjs";
import { NumberSeries } from "../models/index.js";

const DEFAULTS = {
  SalesOrder: "SO",
  Quotation: "QT",
  Lead: "LD",
  SalesInvoice: "INV",
  DeliveryChallan: "DC",
  GateEntry: "GE",
  CustomerReceipt: "RCP",
  CreditNote: "CN",
  SalesReturn: "SR",
  PurchaseOrder: "PO",
  Rfq: "RFQ",
  SupplierQuotation: "SQ",
  Grn: "GRN",
  VendorBill: "VB",
  SupplierPayment: "PAY",
  PurchaseReturn: "PR",
  MaterialRequest: "MR",
  Mro: "MRO",
  Rgp: "RGP",
  Nrgp: "NRGP",
  StockMovement: "STK",
  CycleCount: "CC",
  JournalEntry: "JV",
  Expense: "EXP",
  WorkOrder: "WO",
  MaterialIssue: "MI",
  ProductionEntry: "PE",
  JobCard: "JC",
  Inspection: "QC",
  Ncr: "NCR",
  BreakdownTicket: "BD",
  Shipment: "SHP",
  DesignPackage: "DSG",
};

function resetKey(policy, date) {
  if (policy === "YEARLY") return dayjs(date).format("YYYY");
  if (policy === "MONTHLY") return dayjs(date).format("YYYYMM");
  return "ALL";
}

/**
 * Atomically reserves the next number for a document type.
 * Runs outside the caller's transaction on purpose: a rolled-back document
 * should not silently re-issue a number that another request already consumed.
 */
export async function nextNumber(documentType, { date = new Date() } = {}) {
  const prefix =
    DEFAULTS[documentType] || documentType.slice(0, 3).toUpperCase();
  let series = await NumberSeries.findOne({ documentType });
  if (!series) {
    series = await NumberSeries.create({
      documentType,
      prefix,
      padding: 5,
      nextNumber: 1,
      resetPolicy: "YEARLY",
    });
  }
  const key = resetKey(series.resetPolicy, date);
  if (series.lastResetKey && series.lastResetKey !== key) {
    await NumberSeries.updateOne(
      { _id: series._id },
      { $set: { nextNumber: 1, lastResetKey: key } },
    );
    series.nextNumber = 1;
  }
  const updated = await NumberSeries.findOneAndUpdate(
    { _id: series._id },
    { $inc: { nextNumber: 1 }, $set: { lastResetKey: key } },
    { new: false },
  );
  const seq = String(updated.nextNumber).padStart(updated.padding, "0");
  const scope = updated.resetPolicy === "NEVER" ? "" : `/${key}`;
  return `${updated.prefix}${scope}/${seq}${updated.suffix || ""}`;
}
