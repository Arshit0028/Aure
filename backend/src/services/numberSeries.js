import dayjs from "dayjs";
import mongoose from "mongoose";
import { NumberSeries } from "../models/index.js";

const DEFAULTS = {
  SalesOrder: "SO",
  NationalCivilOrder: "SO-NILS002-CIV",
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
  Complaint: "CPL",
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
  DesignRequest: "DR",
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
async function reserveNumber(documentType, { date = new Date() } = {}) {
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

/** Quotations can predate a repaired/imported number series. Reserve atomically,
 * then test the candidate globally, including archived and other-plant quotations.
 * Never disclose the conflicting record or renumber an existing document. */
export async function nextNumber(documentType, options = {}) {
  if (documentType !== "Quotation") return reserveNumber(documentType,options);
  const Model=mongoose.model("Quotation");
  for(let attempt=0;attempt<1000;attempt++){
    const number=await reserveNumber(documentType,options);
    const taken=await Model.collection.findOne({number},{projection:{_id:1}});
    if(!taken)return number;
  }
  throw Object.assign(new Error("Quotation numbering needs reconciliation. Your entries have not been saved; contact support with the reference shown."),{status:503,code:"QUOTATION_NUMBER_EXHAUSTED"});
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

/**
 * A short-lived claim on a candidate number, so two requests cannot both be told the same one.
 *
 * Asking "is this number free?" and then handing it out is not atomic: two people creating a work
 * order for the same sales order at the same moment — or one person double-clicking — both saw the
 * number as free and both got it. The database's unique index still refused the second insert, so
 * no duplicate was ever stored, but the second person got a duplicate-key error instead of a
 * number. Claiming the number in its own collection, which has a unique index, makes the hand-out
 * itself atomic: exactly one caller wins each number and the others move to the next suffix.
 *
 * Claims expire, so a number reserved for a document that was never saved (a rolled-back
 * transaction, a cancelled form) returns to use rather than leaving a hole for ever.
 */
function reservations() {
  const m = mongoose.models.NumberReservation;
  if (m) return m;
  const schema = new mongoose.Schema({
    documentType: { type: String, required: true },
    number: { type: String, required: true },
    /* Long enough that the real document is saved well before the claim lapses. */
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 },
  }, { versionKey: false });
  schema.index({ documentType: 1, number: 1 }, { unique: true });
  return mongoose.model('NumberReservation', schema);
}

/** True when this caller — and only this caller — has taken the number. */
async function claim(documentType, number) {
  const R = reservations();
  /* The claim only means anything once its unique index exists; init() resolves when it does and
     is cached by mongoose, so this costs nothing after the first call. */
  await R.init().catch(() => {});
  try { await R.create({ documentType, number }); return true; }
  catch (err) { if (err?.code === 11000) return false; throw err; }
}

export async function numberFromSalesOrder(documentType, salesOrderNumber, { date = new Date() } = {}) {
  let Model;
  try { Model = mongoose.model(documentType); } catch { Model = null; }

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
    // eslint-disable-next-line no-await-in-loop
    if (!taken && await claim(documentType, candidate)) return candidate;
  }
  /* Improbable — 500 documents for one order — but never block on it. */
  return nextFree();
}
