import mongoose from 'mongoose';
import { makeSchema, model, attachmentRef, docStatusField, approvalStateField, money } from './base.js';

const { Schema } = mongoose;

/*
 * A sales line carries a snapshot of the product, not just a pointer to it.
 *
 * A line holding only an ObjectId describes whatever the Product Master says
 * today. Change a specification six months after the order and the order
 * silently describes something the customer never agreed to — and the first
 * anyone hears of it is a dispute about what was sold.
 *
 * So the commercial facts are frozen onto the line when it is added. The `item`
 * reference stays, because it is still how the order reaches production and
 * stock; the snapshot is what the *document* says, and documents do not change
 * after they are signed.
 */
const panelSchema = new Schema({
  title: String,
  feederDescription: String,
  feederRating: String,
  printBom: { type: Boolean, default: true },
  sheet: Schema.Types.Mixed,
  markupPct: Number,
  roundTo: Number,
  followCalculated: { type: Boolean, default: true },
  rmCost: Number,
  labour: Number,
  unitCost: Number,
  calculatedRate: Number,
  rateSource: { type: String, enum: ['CALCULATED', 'OVERRIDE'] },
  deviation: Number,
  deviationPct: Number,
  marginOnCostPct: Number,
  warnings: [{ _id: false, code: String, message: String }],
  calculatedAt: Date,
  /* A panel read from a BOQ workbook (round 114, services/panelBoq.js): the file and its sheet. */
  boq: { file: String, sheet: String, name: String, quantity: Number, components: Number, units: Number },
  /* A sales order line's BOQ sheet is kept in OrderPanelSheet under this key (round 117), so the order
     stays a normal-sized document; it travels with the line through an edit. */
  sheetKey: String,
  /* Where the line's rate came from (round 118, services/panelPrices.js): the customer's price list —
     its file, sheet and row, how the line was matched and the rate it printed — or typed by hand. A
     rate typed over the listed one is MANUAL with the listed rate kept beside it. */
  price: {
    source: { type: String, enum: ['PRICE_LIST', 'MANUAL'] },
    file: String, sheet: String, row: Number, name: String,
    how: { type: String, enum: ['SHEET', 'EXACT', 'CLOSE'] },
    listRate: Number,
    at: Date
  }
}, { _id: false, minimize: false });

const salesLine = new Schema({
  item: { type: Schema.Types.ObjectId, ref: 'Item', required: true },
  /* --- frozen from the Product Master at add-time --- */
  productCode: String,
  productName: String,
  specifications: String,
  specSheet: [{ label: String, value: String }],
  /**
   * The voltage ratio of this line, written by the salesperson (round 105): free text, any value
   * ("11/0.433 kV", "33/11 kV", "11kV/√3 / 110V/√3"). A product no longer carries one — the same
   * 1000 kVA transformer is quoted at whatever voltage the customer needs. Copied with the line onto
   * revisions, proformas and the sales order, and read by the work order raised from that line.
   */
  voltageRatio: { type: String, trim: true, maxlength: 80 },
  hsnCode: String,
  productImage: { type: Schema.Types.ObjectId, ref: 'FileAsset' },
  /** Which revision of the product row this was copied from. */
  productVersion: Number,
  productSnapshotAt: Date,
  description: String,
  quantity: { type: Number, required: true, min: 0 },
  deliveredQty: { type: Number, default: 0 },
  invoicedQty: { type: Number, default: 0 },
  uom: { type: Schema.Types.ObjectId, ref: 'Uom' },
  rate: { type: Number, required: true, min: 0 },
  discountPct: { type: Number, default: 0 },
  /* The fields the v2 sales screens and services/salesTotals.js use. Without them on the line
     schema, strict mode dropped a quotation or order line's discount on save: the form showed
     it, the saved document and PDF did not. discountPct stays for older documents. */
  discountPercent: { type: Number, min: 0, max: 100 },
  discountAmount: { type: Number, default: 0 },
  tax: { type: Schema.Types.ObjectId, ref: 'Tax' },
  taxRate: { type: Number, default: 0 },
  taxAmount: { type: Number, default: 0 },
  lineTotal: { type: Number, default: 0 },
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
  deliveryDate: Date,
  remarks: String,
  /* The costing this line's price came from (Costing & pricing). Copied with
     the line onto revisions, proformas and the sales order. */
  costingRequest: { type: Schema.Types.ObjectId, ref: 'CostingRequest' },
  costingNumber: String,
  costingVersion: Number,
  /* On a sales order: the quotation line it was ordered from, so a quotation can be ordered
     in parts and its balance worked out (services/quotationOrders.js). */
  quotationLine: { type: Schema.Types.ObjectId },
  /* On an order converted from an order inquiry: the inquiry line, and the BOM Design settled for
     it there — a work order opened on the line takes that BOM while it is still approved. */
  inquiryLine: { type: Schema.Types.ObjectId },
  bom: { type: Schema.Types.ObjectId, ref: 'Bom' },
  bomVersion: Number,
  // Contract takeoff snapshot only. Not an approved production BOM or a stock requirement.
  civilSourceCode: { type: String, immutable: true },
  civilTakeoff: { type: [{ _id: false, item: { type: Schema.Types.ObjectId, ref: 'Item' }, material: String, name: String, quantityPerUnit: Number, uom: String, sourceReference: String }], default: undefined, immutable: true },
  /* An HT / LT panel line's cost sheet (services/quotationPanels.js): the workbook's panel sheet,
     the price it calculates and the rate quoted beside it. Printed as the line's bill of material
     on the panel quotation format; carried with the line onto revisions and the order. */
  panel: { type: panelSchema, default: undefined }
}, { _id: true });

const totals = {
  subTotal: money(0),
  discountTotal: money(0),
  taxTotal: money(0),
  roundOff: money(0),
  grandTotal: money(0)
};

export const Lead = model('Lead', makeSchema({
  number: { type: String, unique: true, required: true },
  title: String,
  customer: { type: Schema.Types.ObjectId, ref: 'Customer' },
  companyName: String,
  contactName: String,
  email: String,
  phone: String,
  source: { type: String, enum: ['WEB', 'REFERRAL', 'EXHIBITION', 'COLD_CALL', 'EXISTING', 'OTHER'], default: 'OTHER' },
  stage: { type: String, enum: ['NEW', 'QUALIFIED', 'QUOTED', 'WON', 'LOST'], default: 'NEW', index: true },
  expectedValue: money(0),
  owner: { type: Schema.Types.ObjectId, ref: 'User' },
  nextFollowUp: Date,
  notes: String,
  attachments: attachmentRef()
}));

export const Quotation = model('Quotation', makeSchema({
  number: { type: String, unique: true, required: true },
  revision: { type: Number, default: 0 },
  parentQuotation: { type: Schema.Types.ObjectId, ref: 'Quotation' },
  lead: { type: Schema.Types.ObjectId, ref: 'Lead' },
  customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
  date: { type: Date, default: Date.now },
  validUntil: Date,
  lines: { type: [salesLine], default: [] },
  ...totals,
  paymentTerms: String,
  deliveryTerms: String,
  status: docStatusField('DRAFT'),
  approval: approvalStateField(),
  attachments: attachmentRef(),
  remarks: String
}));

export const SalesOrder = model('SalesOrder', makeSchema({
  number: { type: String, unique: true, required: true },
  customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
  quotation: { type: Schema.Types.ObjectId, ref: 'Quotation' },
  customerPoNumber: String,
  customerPoDate: Date,
  civilImportKey: { type: String, unique: true, sparse: true, immutable: true },
  civilCompanyState: { type: String, immutable: true },
  civilImportSource: { type: String, immutable: true },
  civilScheduleReference: { type: String, immutable: true },
  civilContractSubtotal: { type: Number, immutable: true },
  civilContractTax: { type: Number, immutable: true },
  civilContractTotal: { type: Number, immutable: true },
  date: { type: Date, default: Date.now },
  promisedDate: Date,
  lines: { type: [salesLine], default: [] },
  ...totals,
  paymentTermDays: { type: Number, default: 30 },
  status: docStatusField('DRAFT'),
  approval: approvalStateField(),
  deliveryStatus: { type: String, enum: ['NOT_DELIVERED', 'PARTIAL', 'DELIVERED'], default: 'NOT_DELIVERED' },
  billingStatus: { type: String, enum: ['NOT_BILLED', 'PARTIAL', 'BILLED'], default: 'NOT_BILLED' },
  attachments: attachmentRef(),
  remarks: String
}));

/**
 * Delivery challan raised in Finance (services/deliveryChallans.js).
 *
 * The dispatch desk's challan is the posted shipment itself (Shipment.challanNumber, same DC
 * number series), so this document is for everything else: a challan for material leaving on a
 * returnable / non-returnable gate pass (job work, repair), one for an invoice or a sales order,
 * or a manual one. It never moves stock — the gate pass or the shipment did that — and it links to
 * its source rather than copying it into a second record:
 *   - one live challan per gate pass and per invoice (`activeKey`, unique while not cancelled);
 *   - a shipment or an invoice that already carries a dispatch challan is pointed at, not re-issued;
 *   - a sales order's lines cannot be challaned beyond what is ordered less dispatched and less
 *     other live challans.
 * The model existed unused (customer and store were required); nothing was ever written to it.
 */
export const DC_SOURCES = ['MANUAL', 'SALES_ORDER', 'SHIPMENT', 'SALES_INVOICE', 'GATE_PASS'];
export const DC_PURPOSES = ['SUPPLY', 'JOB_WORK', 'REPAIR', 'SUPPLY_ON_APPROVAL', 'STOCK_TRANSFER', 'SAMPLE', 'EXHIBITION', 'RETURN_TO_PARTY', 'OTHER'];
export const DeliveryChallan = model('DeliveryChallan', makeSchema({
  number: { type: String, unique: true, required: true },
  date: { type: Date, default: Date.now },
  source: { type: String, enum: DC_SOURCES, default: 'MANUAL', index: true },
  purpose: { type: String, enum: DC_PURPOSES, default: 'SUPPLY' },
  returnable: { type: Boolean, default: false },
  expectedReturnDate: Date,

  /* Consignee. A customer or supplier from the masters where there is one. */
  customer: { type: Schema.Types.ObjectId, ref: 'Customer' },
  supplier: { type: Schema.Types.ObjectId, ref: 'Supplier' },
  party: { name: String, address: String, gstin: String, stateCode: String, contact: String },

  /* Links — the documents this challan is for. */
  salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', index: true },
  salesOrderNumber: String,
  shipment: { type: Schema.Types.ObjectId, ref: 'Shipment' },
  shipmentNumber: String,
  salesInvoice: { type: Schema.Types.ObjectId, ref: 'SalesInvoice', index: true },
  salesInvoiceNumber: String,
  gatePass: { type: Schema.Types.ObjectId, ref: 'GatePass', index: true },
  gatePassNumber: String,
  /** "GP:<id>" / "INV:<id>" while the challan is live: one live challan per gate pass or invoice. */
  activeKey: String,

  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse' },
  lines: [{
    item: { type: Schema.Types.ObjectId, ref: 'Item' },
    sku: String,
    description: String,
    hsn: String,
    uom: String,
    salesOrderLine: Schema.Types.ObjectId,
    gatePassLine: Schema.Types.ObjectId,
    quantity: Number,
    batchNo: String,
    serialNo: String,
    rate: Number,
    value: Number,
  }],
  totalValue: { type: Number, default: 0 },
  vehicleNumber: String,
  transporter: String,
  lrNumber: String,
  lrDate: Date,
  ewayBillNumber: String,
  packingSlipNo: String,
  checklist: [{ label: String, done: Boolean, remarks: String }],
  acknowledgedBy: String,
  acknowledgedAt: Date,
  status: docStatusField('DRAFT'),
  postedAt: Date,
  postedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  cancelledAt: Date,
  cancelledBy: { type: Schema.Types.ObjectId, ref: 'User' },
  cancelReason: String,
  /** The screen's key for this challan: the same form sent twice creates one challan. */
  requestKey: String,
  attachments: attachmentRef(),
  remarks: String
}));
DeliveryChallan.schema.index({ activeKey: 1 }, { unique: true, partialFilterExpression: { activeKey: { $type: 'string' } }, name: 'one_live_dc_per_source' });
DeliveryChallan.schema.index({ createdBy: 1, requestKey: 1 }, { unique: true, partialFilterExpression: { requestKey: { $type: 'string' } }, name: 'uniq_dc_request' });

export const SalesInvoice = model('SalesInvoice', makeSchema({
  number: { type: String, unique: true, required: true },
  customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
  salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder' },
  deliveryChallan: { type: Schema.Types.ObjectId, ref: 'DeliveryChallan' },
  date: { type: Date, default: Date.now },
  dueDate: Date,
  lines: { type: [salesLine], default: [] },
  ...totals,
  amountPaid: money(0),
  outstanding: money(0),
  placeOfSupply: String,
  status: docStatusField('DRAFT'),
  approval: approvalStateField(),
  journalEntry: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  attachments: attachmentRef(),
  remarks: String,

  /* ---- Raised from a dispatch plan (services/shipmentInvoice.js, round 107) ----
     Dispatch posts the plan; the invoice is generated with it, attached to the shipment, and
     stays a DRAFT (no lines, no amounts, no tax-invoice number) while Sales enters the dispatch
     details. Posting it issues the goods and numbers the invoice. */
  origin: { type: String, enum: ['DISPATCH_PLAN', 'FINANCE', 'WORK_ORDER'] },
  shipment: { type: Schema.Types.ObjectId, ref: 'Shipment', index: true },
  shipmentNumber: String,
  /* One live invoice per shipment: the shipment's id while the invoice is not cancelled. */
  shipmentKey: String,
  /* Invoice-specific delivery party, frozen at posting. */
  invoiceShipTo: { type: new Schema({ siteAddress: Boolean, name: String, addressLines: [String], stateCode: String, stateName: String }, { _id: false }), default: undefined },
  /* What Accounts enters on the draft — printed on every copy of the invoice. */
  dispatchDetails: {
    mode: { type: String, enum: ['TRANSPORTER', 'OWN_VEHICLE', 'CUSTOMER_PICKUP'] },
    transporter: String,
    transporterGstin: String,
    vehicleNumber: String,
    driverName: String,
    driverPhone: String,
    lrNumber: String,
    lrDate: Date,
    ewayBillNumber: String,
    ewayBillDate: Date,
    ewayExemptReason: String,
    freightCost: Number,
    freightTerms: { type: String, enum: ['PAID', 'TO_PAY', 'INCLUDED'] },
    destination: String,
    customerPoNumber: String,
    customerPoDate: Date,
    placeOfSupplyCode: String,
    remarks: String,
    shipToAddress: String,
    shipToStateCode: String,
    shipToPincode: String,
    /* The invoice the transporter / freight / destination were first taken from (round 109). */
    prefilledFrom: String,
    updatedAt: Date,
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedByName: String,
  },
  postingError: String,
}));
SalesInvoice.schema.index({ shipmentKey: 1 }, { unique: true, partialFilterExpression: { shipmentKey: { $type: 'string' } }, name: 'one_live_invoice_per_shipment' });

export const CustomerReceipt = model('CustomerReceipt', makeSchema({
  number: { type: String, unique: true, required: true },
  customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
  date: { type: Date, default: Date.now },
  mode: { type: String, enum: ['CASH', 'BANK', 'UPI', 'CHEQUE', 'NEFT', 'RTGS'], default: 'BANK' },
  referenceNo: String,
  amount: money(0),
  /* auto: an advance set against an invoice when the invoice posted. adjustmentJournal: the
     Dr Advances from customers · Cr receivable entry that made that adjustment. */
  allocations: [{ invoice: { type: Schema.Types.ObjectId, ref: 'SalesInvoice' }, amount: Number, appliedAt: Date, reversedAt: Date, auto: Boolean,
    adjustmentJournal: { type: Schema.Types.ObjectId, ref: 'JournalEntry' }, reversalJournal: { type: Schema.Types.ObjectId, ref: 'JournalEntry' } }],
  bankAccount: { type: Schema.Types.ObjectId, ref: 'Account' },
  status: docStatusField('DRAFT'),
  journalEntry: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  attachments: attachmentRef(),
  remarks: String,
  /* An advance against a sales order (recorded by Sales, posted by Finance).
     The unallocated part is applied to that order's invoices as they post. */
  salesOrder: { type: Schema.Types.ObjectId, ref: 'SalesOrder', index: true },
  salesOrderNumber: String,
  purpose: { type: String, enum: ['ADVANCE', 'AGAINST_INVOICE', 'ON_ACCOUNT'], default: 'AGAINST_INVOICE' },
  /* Quotation first: the customer's accepted quotation is where money is recorded. It stays
     the originating reference for good; salesOrder is stamped when the order is punched from
     it (or at once, when the order already exists), and the order's invoices take the
     advance as they post. */
  quotation: { type: Schema.Types.ObjectId, ref: 'Quotation', index: true },
  quotationNumber: String,
  rootQuotation: { type: Schema.Types.ObjectId, ref: 'Quotation', index: true },
  lead: { type: Schema.Types.ObjectId, ref: 'Lead', index: true },
  leadNumber: String,
  /* The proforma invoice (PI) the customer paid against, when there is one. */
  proformaInvoice: { type: Schema.Types.ObjectId, ref: 'ProformaInvoice', index: true },
  proformaNumber: String,
  /* Where the part not set against an invoice was credited when posted (2600 Advances from
     customers). Absent on receipts posted before quotation-first receipts: those credited 1200. */
  advanceAccount: { type: Schema.Types.ObjectId, ref: 'Account' },
  advanceBooked: Number,
  postedAt: Date,
  postedBy: { type: Schema.Types.ObjectId, ref: 'User' }
}));

export const CreditNote = model('CreditNote', makeSchema({
  number: { type: String, unique: true, required: true },
  type: { type: String, enum: ['CREDIT', 'DEBIT'], default: 'CREDIT' },
  customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true },
  invoice: { type: Schema.Types.ObjectId, ref: 'SalesInvoice' },
  date: { type: Date, default: Date.now },
  reason: String,
  lines: { type: [salesLine], default: [] },
  ...totals,
  status: docStatusField('DRAFT'),
  journalEntry: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
  attachments: attachmentRef()
}));

export const SalesReturn = model('SalesReturn', makeSchema({
  number: { type: String, unique: true, required: true },
  customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true },
  invoice: { type: Schema.Types.ObjectId, ref: 'SalesInvoice' },
  date: { type: Date, default: Date.now },
  warehouse: { type: Schema.Types.ObjectId, ref: 'Warehouse', required: true },
  lines: [{ item: { type: Schema.Types.ObjectId, ref: 'Item' }, quantity: Number, rate: Number, batchNo: String, reason: String }],
  status: docStatusField('DRAFT'),
  attachments: attachmentRef()
}));

