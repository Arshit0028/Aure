import { previousNumberSegment } from '../tenancy/plantCodes.js';
import { homePlant, getRequestStore, assertPlantAccess } from "../tenancy/plantScope.js";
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

// Operational records use the working plant. Tax, accounting, registered
// challans, civil, master and company-wide series retain their own policies.
const operational = new Set([
  'Lead','FollowUp','OrderInquiry','Quotation','ProformaInvoice','SalesOrder',
  'DesignPackage','DesignRequest','CostingRequest','Job','JobCard','Handoff',
  'MaterialRequirement','MaterialRequest','StoreRequisition','MaterialIssue',
  'PurchaseComparison','Rfq','SupplierQuotation','PurchaseOrder','Grn','GateEntry',
  'StockMovement','CycleCount','ProductionEntry','Inspection','Ncr','ReworkOrder',
  'PackingList','OutwardGatePass','ReturnableGatePass','NonReturnableGatePass',
  'OrderClarification','SalesOrderAmendment','DocumentTransmittal','Mro','MroIssue',
  'BreakdownTicket','Complaint','WorkOrder','Shipment'
]);

async function numberPlant(type, plant) {
  if (!operational.has(type)) return null;
  const id = plant?._id || plant || await homePlant();
  if (!id) return null;
  await assertPlantAccess(id, 'Plant');
  const store = getRequestStore();
  const codes = store ? (store.numberPlantCodes ??= new Map()) : new Map();
  if (!codes.has(String(id))) {
    codes.set(String(id), mongoose.model('Plant').findById(id).select('code').lean().then(row => {
      const code = String(row?.code || '').trim().toUpperCase();
      if (!/^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(code)) throw new Error('Invalid plant code for document numbering.');
      return code;
    }));
  }
  return codes.get(String(id));
}

// A unique Mongo _id per printed series and period prevents a backdated
// reservation from resetting an active counter. Never reuse cancelled numbers.
export async function reserveOperationalNumber(series, code, key, counters) {
  const period = key === 'ALL' ? '' : '/' + key;
  const stem = series.prefix + '/' + code + period;
  const id = JSON.stringify([stem,series.suffix || '']);
  const start = series.lastResetKey && series.lastResetKey !== key ? 1 : series.nextNumber;
  // Keep an already-used short-code sequence if it is ahead. The old
  // counter is a floor only, never rewritten. Each allocation remains atomic.
  const previous = previousNumberSegment(code);
  const old = previous && await counters.findOne(
    { _id: JSON.stringify([series.prefix + '/' + previous + period, series.suffix || '']) },
    { projection: { seq: 1 } },
  );
  if (old && !Number.isSafeInteger(old.seq)) throw new Error('Invalid previous plant counter.');
  const current = { $ifNull: ['$seq', start - 1] };
  const last = old ? { $max: [current, old.seq] } : current;
  const update = [{ $set: { seq: { $add: [last, 1] } } }];
  const take = () => counters.findOneAndUpdate({_id:id},update,{upsert:true,returnDocument:'after'});
  let result;
  try { result = await take(); }
  catch (error) {
    if (error.code !== 11000) throw error;
    result = await take();
  }
  const seq = result?.value?.seq ?? result?.seq;
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('Invalid document counter.');
  return stem + '/' + String(seq).padStart(series.padding,'0') + (series.suffix || '');
}

/**
 * Atomically reserves the next number for a document type.
 * Runs outside the caller's transaction on purpose: a rolled-back document
 * should not silently re-issue a number that another request already consumed.
 */
async function reserveNumber(documentType, { date = new Date(), plant } = {}) {
  const prefix =
    DEFAULTS[documentType] || documentType.slice(0, 3).toUpperCase();
  let [series, code] = await Promise.all([
    NumberSeries.findOne({ documentType }), numberPlant(documentType, plant)
  ]);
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
  if (code) {
    // Keep standalone work/dispatch counters disjoint from SO-derived numbers.
    const segment = ['WorkOrder','Shipment'].includes(documentType) ? code+'/DIRECT' : code;
    return reserveOperationalNumber(series, segment, key, mongoose.connection.db.collection('operational_number_counters'));
  }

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
  await R.init();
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
      if (!Model || !(await Model.collection.findOne({number:n},{projection:{_id:1}}))) return n;
    }
    return nextNumber(documentType, { date });
  };

  const son = String(salesOrderNumber || "");
  const slash = son.indexOf("/");
  const base = son.startsWith('SO-NILS002-CIV/') ? 'NILS002/CIV/'+son.slice(slash+1)
    : slash >= 0 ? son.slice(slash + 1) : null; // "2026/00031" from "SO/2026/00031"
  if (!base || !Model) return nextFree();

  const prefix = DEFAULTS[documentType] || documentType.slice(0, 3).toUpperCase();
  // Read occupied numbers in batches, including archived documents. The
  // atomic claim still decides races between concurrent readers of a free slot.
  const R = reservations();
  await R.init();
  const projection = { _id: 0, number: 1 };
  for (let start = 1; ; start += 32) {
    const candidates = Array.from({length:32}, (_,i) =>
      prefix + '/' + base + (start+i === 1 ? '' : '-' + (start+i)));
    const number = { $in: candidates };
    const [saved, pending] = await Promise.all([
      Model.collection.find({number},{projection}).toArray(),
      R.collection.find({documentType,number},{projection}).toArray(),
    ]);
    const occupied = new Set([...saved,...pending].map(row => row.number));
    for (const candidate of candidates) {
      if (occupied.has(candidate) || !(await claim(documentType,candidate))) continue;
      // A previous claim may have expired while this batch was being read.
      if (!await Model.collection.findOne({number:candidate},{projection:{_id:1}})) return candidate;
    }
  }
}
