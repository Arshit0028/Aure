import dayjs from "dayjs";
import { NumberSeries } from "../models/index.js";

const DEFAULTS = {
  SalesOrder: "SO",
  OrderInquiry: "INQ",
  DocumentTransmittal: "DTR",
  PurchaseComparison: "CMP",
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
  /* The keys the gate pass service actually asks for. Without them a new series fell back to the
     first three letters — RET/… and NON/… on a printed pass. An existing series keeps its prefix
     (Setup › Number series can rename it); numbering continues either way. */
  ReturnableGatePass: "RGP",
  NonReturnableGatePass: "NRGP",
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
  StoreRequisition: "SMR",
  OrderClarification: "CLR",
  SalesOrderAmendment: "SOA",
  ReworkOrder: "RWK",
  OutwardGatePass: "GPO",
  PackingList: "PKL",
  PaymentReminder: "RMD",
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
    try {
      series = await NumberSeries.create({
        documentType,
        prefix,
        padding: 5,
        nextNumber: 1,
        resetPolicy: "YEARLY",
      });
    } catch (err) {
      /* Two first-ever requests raced to create the series; use the winner's. */
      if (err?.code !== 11000) throw err;
      series = await NumberSeries.findOne({ documentType });
    }
  }
  const key = resetKey(series.resetPolicy, date);

  /*
   * Reserve atomically. The reset at a period boundary used to be a separate
   * read-then-write, so two requests arriving together on 1 April could both
   * reset the counter and both be issued .../00001. Now exactly one request
   * claims the reset (conditional on the old key) and everyone else increments.
   * A series with no key yet keeps counting from where it is, as before.
   */
  let updated = null;
  for (let attempt = 0; attempt < 5 && !updated; attempt += 1) {
    updated = await NumberSeries.findOneAndUpdate(
      { _id: series._id, $or: [{ lastResetKey: key }, { lastResetKey: null }] },
      { $inc: { nextNumber: 1 }, $set: { lastResetKey: key } },
      { new: false },
    );
    if (updated) break;
    const claimed = await NumberSeries.findOneAndUpdate(
      { _id: series._id, lastResetKey: { $nin: [key, null] } },
      { $set: { nextNumber: 2, lastResetKey: key } },
      { new: false },
    );
    if (claimed) updated = Object.assign(claimed.toObject ? claimed.toObject() : claimed, { nextNumber: 1 });
  }
  if (!updated) throw new Error(`Could not reserve a number for ${documentType}`);
  const seq = String(updated.nextNumber).padStart(updated.padding, "0");
  const scope = updated.resetPolicy === "NEVER" ? "" : `/${key}`;
  return `${updated.prefix}${scope}/${seq}${updated.suffix || ""}`;
}

/**
 * A document number that shares its sales order's running number, so the trail reads at a glance:
 * SO/2026/00031 → WO/2026/00031 → SHP/2026/00031 → INV/2026/00031. Each keeps its own prefix; only
 * the year-and-sequence part is shared.
 *
 * One sales order can spawn more than one of a thing — a second work order for another line, a
 * second dispatch for the batch that was left behind. The first takes the plain number; each
 * further one takes a "-2", "-3" suffix, so it is obviously the same order and still unique. That
 * suffix is what keeps the trail honest when production or dispatch happens again.
 *
 * Falls back to the ordinary running number when there is no sales order to borrow from (a work
 * order raised directly, a stock-transfer shipment), or when the sales order number is not in the
 * expected shape. Only new documents are affected; nothing already numbered changes.
 *
 * `documentType` is the mongoose model name (WorkOrder, Shipment, SalesInvoice). The existence
 * check runs unscoped so a number is never reused across plants.
 */
export async function numberFromSalesOrder(documentType, salesOrderNumber, { date = new Date() } = {}) {
  let Model;
  try { Model = (await import("mongoose")).default.model(documentType); } catch { Model = null; }

  /* The ordinary running number, but never one already taken by a shared-with-the-order number.
     Because the shared numbers do not advance the running counter, the counter can sit behind
     them; the counter advances each call, so this walks forward until it lands on a free one. */
  const nextFree = async () => {
    for (let i = 0; i < 100; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const n = await nextNumber(documentType, { date });
      // eslint-disable-next-line no-await-in-loop
      if (!Model || !(await Model.exists({ number: n }).setOptions({ skipPlantScope: true }).catch(() => null))) return n;
    }
    return nextNumber(documentType, { date });
  };

  const son = String(salesOrderNumber || "");
  const slash = son.indexOf("/");
  const base = slash >= 0 ? son.slice(slash + 1) : null; // "2026/00031" from "SO/2026/00031"
  if (!base || !Model) return nextFree();

  const prefix = DEFAULTS[documentType] || documentType.slice(0, 3).toUpperCase();
  for (let n = 1; n <= 500; n += 1) {
    const candidate = n === 1 ? `${prefix}/${base}` : `${prefix}/${base}-${n}`;
    // eslint-disable-next-line no-await-in-loop
    const taken = await Model.exists({ number: candidate }).setOptions({ skipPlantScope: true }).catch(() => null);
    if (!taken) return candidate;
  }
  /* Improbable — 500 documents for one order — but never block on it. */
  return nextFree();
}
